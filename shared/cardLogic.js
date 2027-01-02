import {
  GAME_CONFIG,
  getBaseEffectiveRadius,
  getMaxNormalRingRadius,
} from './config.js';

export const TOWER_CARD_TO_TYPE = {
  GUN_TOWER: 'GUN',
  SHOCKWAVE_TOWER: 'SHOCKWAVE',
  FIRE_TOWER: 'FIRE',
  SLOW_TOWER: 'SLOW',
};

/**
 * Helper for rotating an angle toward targetAngle by at most maxDelta radians.
 */
function rotateAngleTowards(current, target, maxDelta) {
  let diff = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  if (Math.abs(diff) <= maxDelta) return target;
  return current + Math.sign(diff) * maxDelta;
}

/**
 * Normalizes angle difference into [-PI, PI].
 */
function angleDiff(a, b) {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}

/**
 * Applies start-of-battle one-time card effects (Half/Full Ring Start, Base HP Boost, Tower Init Roll).
 * Called once all players finish their 8-choose-3 card draft.
 */
export function applyBattleStartCards(engine) {
  // 0. Apply start-of-battle base maxLevel ceiling boosts (+1 and/or +2, separate additive cards, capped at MAX_LEVEL)
  for (const f of engine.factions.values()) {
    const plus1 = f.cards.includes('HOME_MAX_LEVEL_PLUS_1') ? 1 : 0;
    const plus2 = f.cards.includes('HOME_MAX_LEVEL_PLUS_2') ? 2 : 0;
    const bonus = plus1 + plus2;
    if (bonus <= 0) continue;

    for (const base of engine.bases.values()) {
      if (base.ownerId !== f.id) continue;
      const prevMax = base.maxLevel;
      base.maxLevel = Math.min(GAME_CONFIG.MAX_LEVEL, base.maxLevel + bonus);
      engine.logEvent('CARD_HOME_MAX_LEVEL_BOOST', {
        factionId: f.id,
        baseId: base.id,
        bonus,
        prevMaxLevel: prevMax,
        newMaxLevel: base.maxLevel,
      });
    }
  }

  // 1. Update base HP ceilings for BASE_HP_BOOST holders (initial bases start at full boosted HP)
  for (const base of engine.bases.values()) {
    if (base.ownerId) {
      const f = engine.factions.get(base.ownerId);
      if (f && f.cards.includes('BASE_HP_BOOST')) {
        base.maxHp = Math.floor(GAME_CONFIG.LEVELS[base.level].maxHp * GAME_CONFIG.BASE_HP_BOOST_MULTIPLIER);
        base.hp = base.maxHp;
      }
    }
  }

  // 2. Half-ring & Full-ring starting troop cards (0 troops if neither selected; additive if both)
  for (const f of engine.factions.values()) {
    const hasHalf = f.cards.includes('HALF_RING_START');
    const hasFull = f.cards.includes('FULL_RING_START');
    if (!hasHalf && !hasFull) continue;

    for (const base of engine.bases.values()) {
      if (base.ownerId !== f.id) continue;
      const minRingCap = GAME_CONFIG.LEVELS[base.level].rings[0] || 0;
      let count = 0;
      if (hasHalf) count += Math.floor(minRingCap / 2);
      if (hasFull) count += minRingCap;
      for (let k = 0; k < count; k++) {
        engine.spawnGarrisonSoldier(base, true);
      }
    }
  }

  // 3. Tower opening probability check (1 roll per tower card held; if success, pick 1 random owned base)
  for (const f of engine.factions.values()) {
    for (const cardId of f.cards) {
      const towerType = TOWER_CARD_TO_TYPE[cardId];
      if (!towerType) continue;
      const chance = engine.getCardTowerSpawnChance(cardId);
      if (engine.rng.next() < chance) {
        const owned = [];
        for (const b of engine.bases.values()) {
          if (b.ownerId === f.id) owned.push(b);
        }
        if (owned.length > 0) {
          const picked = owned[engine.rng.nextInt(0, owned.length)];
          trySpawnTowerOnBase(engine, picked, towerType);
        }
      }
    }
  }
}

/**
 * Independent tower spawn roll when a base completes an upgrade.
 */
export function rollTowersOnBaseUpgrade(engine, base) {
  if (!base.ownerId) return;
  const f = engine.factions.get(base.ownerId);
  if (!f) return;

  for (const cardId of f.cards) {
    const towerType = TOWER_CARD_TO_TYPE[cardId];
    if (!towerType) continue;
    const chance = engine.getCardTowerSpawnChance(cardId);
    if (engine.rng.next() < chance) {
      trySpawnTowerOnBase(engine, base, towerType);
    }
  }
}

export function trySpawnTowerOnBase(engine, base, type) {
  if (!base.ownerId) return null;
  // Each base can hold at most 1 of each tower type (GUN, SHOCKWAVE, FIRE, SLOW)
  for (const t of engine.towers.values()) {
    if (t.baseId === base.id && t.type === type) return null;
  }

  const id = `T${engine.nextTowerId++}`;
  const angle = engine.rng.next() * Math.PI * 2;
  const tower = {
    id,
    baseId: base.id,
    ownerId: base.ownerId,
    type, // 'GUN' | 'SHOCKWAVE' | 'FIRE' | 'SLOW'
    angle,
    cooldownTimer: 0,
    // Fire tower state machine: 'IDLE' | 'BURNING' | 'COOLDOWN'
    fireState: 'IDLE',
    fireTimer: 0,
    fireTargetId: null,
    fireDir: angle,
    burnedSoldiers: new Set(), // soldier IDs currently inside this fire tower's cone
  };
  engine.towers.set(id, tower);
  engine.logEvent('TOWER_SPAWN', {
    towerId: id,
    baseId: base.id,
    factionId: base.ownerId,
    towerType: type,
  });
  return tower;
}

export function removeTowersOnBase(engine, baseId) {
  for (const [tId, t] of engine.towers.entries()) {
    if (t.baseId === baseId) {
      engine.towers.delete(tId);
    }
  }
}

export function transferTowersOnBase(engine, baseId, newOwnerId) {
  for (const t of engine.towers.values()) {
    if (t.baseId === baseId) {
      t.ownerId = newOwnerId;
      t.cooldownTimer = 0;
      t.fireState = 'IDLE';
      t.fireTimer = 0;
      t.fireTargetId = null;
      if (t.burnedSoldiers) t.burnedSoldiers.clear();
    }
  }
}

export function removeTowersOfFaction(engine, factionId) {
  for (const [tId, t] of engine.towers.entries()) {
    if (t.ownerId === factionId) {
      engine.towers.delete(tId);
    }
  }
}

/**
 * Computes effective movement speed for a soldier considering:
 * - PERMANENT_SPEED (x2)
 * - BURST_SPEED (x4 while burstRemaining > 0)
 * - Active online SLOW_TOWERs within 3.5 * effectiveRadius (each multiplies speed by 0.7, unlimited stacking)
 */
export function getSoldierMoveSpeed(engine, soldier) {
  const faction = engine.factions.get(soldier.factionId);
  let speed = GAME_CONFIG.SOLDIER_SPEED;

  if (faction) {
    if (faction.cards.includes('PERMANENT_SPEED')) {
      speed *= GAME_CONFIG.PERMANENT_SPEED_MULTIPLIER;
    }
    if (faction.burstRemaining > 0) {
      speed *= GAME_CONFIG.BURST_SPEED_MULTIPLIER;
    }
  }

  // Slow tower check (Rule T1(b): frozen offline factions' slow towers are paused)
  const sr = soldier.radius;
  if (engine._slowGrid) {
    const { cells, cols, rows, cellSize, maxRange } = engine._slowGrid;
    const reach = maxRange + sr;
    const minX = Math.max(0, ((soldier.x - reach) / cellSize) | 0);
    const maxX = Math.min(cols - 1, ((soldier.x + reach) / cellSize) | 0);
    const minY = Math.max(0, ((soldier.y - reach) / cellSize) | 0);
    const maxY = Math.min(rows - 1, ((soldier.y + reach) / cellSize) | 0);
    for (let cy = minY; cy <= maxY; cy++) {
      const rowOff = cy * cols;
      for (let cx = minX; cx <= maxX; cx++) {
        const bucket = cells[rowOff + cx];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const st = bucket[i];
          if (st.ownerId === soldier.factionId) continue;
          const dx = soldier.x - st.x;
          const dy = soldier.y - st.y;
          const maxD = st.range + sr;
          if (dx * dx + dy * dy <= maxD * maxD) {
            speed *= GAME_CONFIG.SLOW_TOWER_SPEED_MULT;
          }
        }
      }
    }
  } else if (engine._activeSlowTowers) {
    const slowTowers = engine._activeSlowTowers;
    for (let i = 0; i < slowTowers.length; i++) {
      const st = slowTowers[i];
      if (st.ownerId === soldier.factionId) continue;
      const dx = soldier.x - st.x;
      const dy = soldier.y - st.y;
      const maxD = st.range + sr;
      if (dx * dx + dy * dy <= maxD * maxD) {
        speed *= GAME_CONFIG.SLOW_TOWER_SPEED_MULT;
      }
    }
  } else {
    for (const t of engine.towers.values()) {
      if (t.type !== 'SLOW' || t.ownerId === soldier.factionId) continue;
      const owner = engine.factions.get(t.ownerId);
      if (!owner || owner.eliminated || !owner.online) continue;
      const base = engine.bases.get(t.baseId);
      if (!base || base.ownerId !== t.ownerId) continue;

      const range = (base._effRadius ?? getBaseEffectiveRadius(base)) * GAME_CONFIG.SLOW_TOWER_RADIUS_MULT;
      const dx = soldier.x - base.x;
      const dy = soldier.y - base.y;
      const maxD = range + sr;
      if (dx * dx + dy * dy <= maxD * maxD) {
        speed *= GAME_CONFIG.SLOW_TOWER_SPEED_MULT;
      }
    }
  }

  return speed;
}

/**
 * Processes 60-second interval card triggers & burst timers for all online factions.
 */
export function stepIntervalCards(engine, dt) {
  const intervalFactions = [];
  for (const f of engine.factions.values()) {
    if (f.eliminated || !f.online) continue;

    if (f.burstRemaining > 0) {
      f.burstRemaining = Math.max(0, f.burstRemaining - dt);
    }

    f.intervalCardTimer += dt;
    if (f.intervalCardTimer >= GAME_CONFIG.CARD_INTERVAL - 1e-9) {
      f.intervalCardTimer -= GAME_CONFIG.CARD_INTERVAL;
      intervalFactions.push(f);
    }
  }

  if (intervalFactions.length > 1) {
    engine.rng.shuffle(intervalFactions);
  }

  for (const f of intervalFactions) {
    if (f.eliminated || !f.online) continue;

    if (f.cards.includes('BURST_SPEED')) {
      f.burstRemaining = GAME_CONFIG.BURST_SPEED_DURATION;
      engine.logEvent('CARD_BURST_SPEED', { factionId: f.id });
    }

    if (f.cards.includes('OUTER_RING_SUMMON')) {
      triggerOuterRingSummon(engine, f.id);
    }

    if (f.cards.includes('ENEMY_SURROUND_SUMMON')) {
      triggerEnemySurroundSummon(engine, f.id);
    }

    if (f.cards.includes('EXTRA_TROOP_RING')) {
      triggerExtraTroopRing(engine, f.id);
    }

    if (f.cards.includes('ENEMY_CONVERSION')) {
      triggerEnemyConversion(engine, f.id);
    }
  }
}

function triggerOuterRingSummon(engine, factionId) {
  const count = 40;
  const pad = GAME_CONFIG.SOLDIER_RADIUS + 4;
  const w = Math.max(20, engine.mapWidth - pad * 2);
  const h = Math.max(20, engine.mapHeight - pad * 2);
  const perim = 2 * (w + h);

  for (let i = 0; i < count; i++) {
    const s = (i / count) * perim;
    let x;
    let y;
    if (s < w) {
      x = pad + s;
      y = pad;
    } else if (s < w + h) {
      x = pad + w;
      y = pad + (s - w);
    } else if (s < 2 * w + h) {
      x = pad + w - (s - w - h);
      y = pad + h;
    } else {
      x = pad;
      y = pad + h - (s - 2 * w - h);
    }

    engine.addSoldier({
      factionId,
      x,
      y,
      state: 'IDLE',
      command: { type: 'NONE' },
      garrison: null,
    });
  }
  engine.updateFactionProduction(factionId);
  engine.logEvent('CARD_OUTER_RING_SUMMON', { factionId, count });
}

function triggerEnemySurroundSummon(engine, factionId) {
  // Rule K5: Only enemy player bases (excludes neutral gray bases)
  const enemies = [];
  for (const b of engine.bases.values()) {
    if (b.ownerId && b.ownerId !== factionId) {
      enemies.push(b);
    }
  }
  if (enemies.length === 0) return;

  engine.rng.shuffle(enemies);
  const picked = enemies.slice(0, Math.min(5, enemies.length));

  let totalSpawned = 0;
  for (const targetBase of picked) {
    const summonCount = Math.min(10, Math.floor(targetBase.maxHp / 2));
    if (summonCount <= 0) continue;
    const ringRadius = getMaxNormalRingRadius(targetBase.level);
    for (let i = 0; i < summonCount; i++) {
      const ang = (2 * Math.PI * i) / summonCount;
      const sx = Math.max(
        GAME_CONFIG.SOLDIER_RADIUS,
        Math.min(engine.mapWidth - GAME_CONFIG.SOLDIER_RADIUS, targetBase.x + Math.cos(ang) * ringRadius)
      );
      const sy = Math.max(
        GAME_CONFIG.SOLDIER_RADIUS,
        Math.min(engine.mapHeight - GAME_CONFIG.SOLDIER_RADIUS, targetBase.y + Math.sin(ang) * ringRadius)
      );
      engine.addSoldier({
        factionId,
        x: sx,
        y: sy,
        state: 'IDLE',
        command: { type: 'NONE' },
        garrison: null,
      });
      totalSpawned++;
    }
  }

  engine.updateFactionProduction(factionId);
  engine.logEvent('CARD_ENEMY_SURROUND_SUMMON', {
    factionId,
    targets: picked.map((b) => b.id),
    totalSpawned,
  });
}

function triggerExtraTroopRing(engine, factionId) {
  const owned = [];
  for (const b of engine.bases.values()) {
    if (b.ownerId === factionId) owned.push(b);
  }
  if (owned.length === 0) return;

  const picked = owned[engine.rng.nextInt(0, owned.length)];
  const count = GAME_CONFIG.LEVELS[picked.level].rings[0] || 0;
  for (let i = 0; i < count; i++) {
    engine.spawnGarrisonSoldier(picked, true);
  }
  engine.logEvent('CARD_EXTRA_TROOP_RING', { factionId, baseId: picked.id, count });
}

function triggerEnemyConversion(engine, factionId) {
  // Rule K5: Only enemy player bases level >= 2 (excludes neutral)
  const candidates = [];
  for (const b of engine.bases.values()) {
    if (b.ownerId && b.ownerId !== factionId && b.level >= 2) {
      candidates.push(b);
    }
  }
  if (candidates.length === 0) return;

  const targetBase = candidates[engine.rng.nextInt(0, candidates.length)];
  const garrisonSoldiers = [];
  for (const s of engine.soldiers.values()) {
    if (s.garrison && s.garrison.baseId === targetBase.id && s.factionId === targetBase.ownerId) {
      garrisonSoldiers.push(s);
    }
  }
  if (garrisonSoldiers.length === 0) return;

  garrisonSoldiers.sort(
    (a, b) =>
      (a.x - targetBase.x) ** 2 +
      (a.y - targetBase.y) ** 2 -
      ((b.x - targetBase.x) ** 2 + (b.y - targetBase.y) ** 2)
  );

  const toConvert = garrisonSoldiers.slice(0, 10);
  const oldOwnerId = targetBase.ownerId;
  for (const s of toConvert) {
    engine.removeSoldierFromGarrison(s, true);
    s.factionId = factionId;
    s.command = { type: 'NONE' };
    s.autoTarget = null;
    s.state = 'IDLE';
    s.ignoreBaseCapacity = false;
  }
  engine._countsDirty = true;

  engine.rebalanceBaseGarrison(targetBase, false);
  engine.updateFactionProduction(oldOwnerId);
  engine.updateFactionProduction(factionId);

  engine.logEvent('CARD_ENEMY_CONVERSION', {
    factionId,
    targetBaseId: targetBase.id,
    convertedCount: toConvert.length,
  });
}

function findNearestEnemySoldierWithin(
  engine,
  factionId,
  cx,
  cy,
  range,
  spatialGrid = null,
  filterFn = null
) {
  let best = null;
  let bestDist = range;
  let tied = null;
  let cutoffSq = (range + 1e-3) * (range + 1e-3);

  if (spatialGrid) {
    const { cells, cols, rows, cellSize } = spatialGrid;
    const minX = Math.max(0, ((cx - range) / cellSize) | 0);
    const maxX = Math.min(cols - 1, ((cx + range) / cellSize) | 0);
    const minY = Math.max(0, ((cy - range) / cellSize) | 0);
    const maxY = Math.min(rows - 1, ((cy + range) / cellSize) | 0);

    for (let gy = minY; gy <= maxY; gy++) {
      const rowOff = gy * cols;
      for (let gx = minX; gx <= maxX; gx++) {
        const bucket = cells[rowOff + gx];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          if (s.factionId === factionId || !engine.soldiers.has(s.id)) continue;
          if (filterFn && !filterFn(s)) continue;
          const dx = s.x - cx;
          const dy = s.y - cy;
          const dSq = dx * dx + dy * dy;
          if (dSq > cutoffSq) continue;
          const d = Math.sqrt(dSq);
          if (d <= bestDist - 1e-4) {
            bestDist = d;
            best = s;
            tied = null;
            const c = bestDist + 1e-4;
            cutoffSq = c * c;
          } else if (Math.abs(d - bestDist) <= 1e-4 && d <= range) {
            if (!tied) tied = [best, s];
            else tied.push(s);
          }
        }
      }
    }
  } else {
    for (const s of engine.soldiers.values()) {
      if (s.factionId === factionId) continue;
      if (filterFn && !filterFn(s)) continue;
      const dx = s.x - cx;
      const dy = s.y - cy;
      const dSq = dx * dx + dy * dy;
      if (dSq > cutoffSq) continue;
      const d = Math.sqrt(dSq);
      if (d <= bestDist - 1e-4) {
        bestDist = d;
        best = s;
        tied = null;
        const c = bestDist + 1e-4;
        cutoffSq = c * c;
      } else if (Math.abs(d - bestDist) <= 1e-4 && d <= range) {
        if (!tied) tied = [best, s];
        else tied.push(s);
      }
    }
  }

  if (tied && tied.length > 1) {
    return tied[engine.rng.nextInt(0, tied.length)];
  }
  return best;
}

function applyTowerMarkAndCheckKill(engine, soldier, markField, attackerFactionId) {
  if (!soldier || !engine.soldiers.has(soldier.id)) return false;
  if (!soldier[markField]) soldier[markField] = {};
  soldier[markField][attackerFactionId] = (soldier[markField][attackerFactionId] || 0) + 1;

  if (soldier[markField][attackerFactionId] >= 2) {
    const victimFaction = soldier.factionId;
    engine.destroySoldier(soldier);
    engine.updateFactionProduction(victimFaction);
    return true;
  }
  return false;
}

/**
 * Advances all towers (GUN, SHOCKWAVE, FIRE) and flying gun-tower bullets.
 */
export function stepTowersAndBullets(engine, dt, spatialGrid = null) {
  engine.shockwavePulses = [];

  // 1. Update Towers
  const towerList = Array.from(engine.towers.values());
  if (towerList.length > 1) engine.rng.shuffle(towerList);

  for (const t of towerList) {
    const base = engine.bases.get(t.baseId);
    const owner = engine.factions.get(t.ownerId);
    if (!base || base.ownerId !== t.ownerId || !owner || owner.eliminated) {
      engine.towers.delete(t.id);
      continue;
    }

    // Rule T1(b): Frozen offline players' towers pause all active behavior
    if (!owner.online) {
      if (t.type === 'FIRE' && t.fireState === 'BURNING') {
        t.burnedSoldiers.clear();
        t.fireState = 'IDLE';
        t.fireTimer = 0;
      }
      continue;
    }

    const rBase = base._effRadius ?? getBaseEffectiveRadius(base);

    if (t.type === 'GUN') {
      t.cooldownTimer = Math.max(0, t.cooldownTimer - dt);
      const detectRange = rBase * GAME_CONFIG.GUN_TOWER_DETECT_MULT;
      const attackRange = rBase * GAME_CONFIG.GUN_TOWER_ATTACK_MULT;
      const target = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange, spatialGrid);

      if (target) {
        const targetAngle = Math.atan2(target.y - base.y, target.x - base.x);
        const tx = base.x + Math.cos(t.angle) * rBase;
        const ty = base.y + Math.sin(t.angle) * rBase;
        const dx1 = target.x - tx;
        const dy1 = target.y - ty;

        if (dx1 * dx1 + dy1 * dy1 > attackRange * attackRange) {
          t.angle = rotateAngleTowards(t.angle, targetAngle, GAME_CONFIG.TOWER_ORBIT_SPEED * dt);
        }

        const ntx = base.x + Math.cos(t.angle) * rBase;
        const nty = base.y + Math.sin(t.angle) * rBase;
        const dx2 = target.x - ntx;
        const dy2 = target.y - nty;
        const fireReach = attackRange + target.radius;
        if (dx2 * dx2 + dy2 * dy2 <= fireReach * fireReach && t.cooldownTimer <= 0) {
          t.cooldownTimer = GAME_CONFIG.GUN_TOWER_INTERVAL;
          const bAngle = Math.atan2(dy2, dx2);
          const spreadRad = Math.PI / 4;
          for (const offset of [-spreadRad, 0, spreadRad]) {
            const angle = bAngle + offset;
            engine.bullets.set(`BL${engine.nextBulletId++}`, {
              factionId: t.ownerId,
              x: ntx,
              y: nty,
              vx: Math.cos(angle) * GAME_CONFIG.GUN_BULLET_SPEED,
              vy: Math.sin(angle) * GAME_CONFIG.GUN_BULLET_SPEED,
              life: 1.5,
            });
          }
        }
      }
    } else if (t.type === 'SHOCKWAVE') {
      t.cooldownTimer += dt;
      if (t.cooldownTimer >= GAME_CONFIG.SHOCKWAVE_INTERVAL - 1e-9) {
        t.cooldownTimer -= GAME_CONFIG.SHOCKWAVE_INTERVAL;
        const waveRadius = rBase * GAME_CONFIG.SHOCKWAVE_RADIUS_MULT;
        engine.shockwavePulses.push({
          x: base.x,
          y: base.y,
          radius: waveRadius,
          factionId: t.ownerId,
        });

        const victims = [];
        const reach = waveRadius + GAME_CONFIG.SOLDIER_RADIUS;
        const reachSq = reach * reach;
        if (spatialGrid) {
          const { cells, cols, rows, cellSize } = spatialGrid;
          const minX = Math.max(0, ((base.x - reach) / cellSize) | 0);
          const maxX = Math.min(cols - 1, ((base.x + reach) / cellSize) | 0);
          const minY = Math.max(0, ((base.y - reach) / cellSize) | 0);
          const maxY = Math.min(rows - 1, ((base.y + reach) / cellSize) | 0);
          for (let gy = minY; gy <= maxY; gy++) {
            const rowOff = gy * cols;
            for (let gx = minX; gx <= maxX; gx++) {
              const bucket = cells[rowOff + gx];
              if (!bucket) continue;
              for (let i = 0; i < bucket.length; i++) {
                const s = bucket[i];
                if (s.factionId === t.ownerId || !engine.soldiers.has(s.id)) continue;
                const dx = s.x - base.x;
                const dy = s.y - base.y;
                const hitR = waveRadius + s.radius;
                if (dx * dx + dy * dy <= hitR * hitR) {
                  victims.push(s);
                }
              }
            }
          }
        } else {
          for (const s of engine.soldiers.values()) {
            if (s.factionId === t.ownerId) continue;
            const dx = s.x - base.x;
            const dy = s.y - base.y;
            const hitR = waveRadius + s.radius;
            if (dx * dx + dy * dy <= hitR * hitR) {
              victims.push(s);
            }
          }
        }
        for (const v of victims) {
          applyTowerMarkAndCheckKill(engine, v, 'shockMarks', t.ownerId);
        }
      }
    } else if (t.type === 'FIRE') {
      const detectRange = rBase * GAME_CONFIG.FIRE_TOWER_DETECT_MULT;
      const flameRadius = rBase * GAME_CONFIG.FIRE_TOWER_FLAME_MULT;
      const halfCone = GAME_CONFIG.FIRE_TOWER_CONE_ANGLE / 2;

      if (t.fireState === 'COOLDOWN') {
        t.fireTimer -= dt;
        if (t.fireTimer <= 0) {
          t.fireState = 'IDLE';
          t.fireTimer = 0;
        }
      } else if (t.fireState === 'IDLE') {
        const target = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange, spatialGrid);
        if (target) {
          const targetAngle = Math.atan2(target.y - base.y, target.x - base.x);
          t.angle = rotateAngleTowards(t.angle, targetAngle, GAME_CONFIG.TOWER_ORBIT_SPEED * dt);
          const ntx = base.x + Math.cos(t.angle) * rBase;
          const nty = base.y + Math.sin(t.angle) * rBase;
          t.fireDir = Math.atan2(target.y - nty, target.x - ntx);
          t.fireState = 'BURNING';
          t.fireTimer = GAME_CONFIG.FIRE_TOWER_BURN_DURATION;
          t.fireTargetId = target.id;
          t.burnedSoldiers.clear();
        }
      }

      if (t.fireState === 'BURNING') {
        const nearest = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange, spatialGrid);
        if (!nearest) {
          for (const sId of t.burnedSoldiers) {
            const s = engine.soldiers.get(sId);
            if (s) applyTowerMarkAndCheckKill(engine, s, 'fireMarks', t.ownerId);
          }
          t.burnedSoldiers.clear();
          t.fireState = 'COOLDOWN';
          t.fireTimer = GAME_CONFIG.FIRE_TOWER_COOLDOWN;
          t.fireTargetId = null;
          continue;
        }

        t.fireTargetId = nearest.id;
        const targetAngle = Math.atan2(nearest.y - base.y, nearest.x - base.x);
        t.angle = rotateAngleTowards(t.angle, targetAngle, GAME_CONFIG.TOWER_ORBIT_SPEED * dt);
        const ntx = base.x + Math.cos(t.angle) * rBase;
        const nty = base.y + Math.sin(t.angle) * rBase;
        t.fireDir = Math.atan2(nearest.y - nty, nearest.x - ntx);

        const currentlyInside = t._insideScratch || (t._insideScratch = new Set());
        currentlyInside.clear();
        const flameReach = flameRadius + GAME_CONFIG.SOLDIER_RADIUS;
        const flameReachSq = flameReach * flameReach;
        if (spatialGrid) {
          const { cells, cols, rows, cellSize } = spatialGrid;
          const minX = Math.max(0, ((ntx - flameReach) / cellSize) | 0);
          const maxX = Math.min(cols - 1, ((ntx + flameReach) / cellSize) | 0);
          const minY = Math.max(0, ((nty - flameReach) / cellSize) | 0);
          const maxY = Math.min(rows - 1, ((nty + flameReach) / cellSize) | 0);
          for (let gy = minY; gy <= maxY; gy++) {
            const rowOff = gy * cols;
            for (let gx = minX; gx <= maxX; gx++) {
              const bucket = cells[rowOff + gx];
              if (!bucket) continue;
              for (let i = 0; i < bucket.length; i++) {
                const s = bucket[i];
                if (s.factionId === t.ownerId || !engine.soldiers.has(s.id)) continue;
                const dx = s.x - ntx;
                const dy = s.y - nty;
                if (dx * dx + dy * dy <= flameReachSq) {
                  const ang = Math.atan2(dy, dx);
                  if (Math.abs(angleDiff(ang, t.fireDir)) <= halfCone) {
                    currentlyInside.add(s.id);
                  }
                }
              }
            }
          }
        } else {
          for (const s of engine.soldiers.values()) {
            if (s.factionId === t.ownerId) continue;
            const dx = s.x - ntx;
            const dy = s.y - nty;
            if (dx * dx + dy * dy <= flameReachSq) {
              const ang = Math.atan2(dy, dx);
              if (Math.abs(angleDiff(ang, t.fireDir)) <= halfCone) {
                currentlyInside.add(s.id);
              }
            }
          }
        }

        // Entering cone -> +1 mark
        for (const sId of currentlyInside) {
          if (!t.burnedSoldiers.has(sId)) {
            const s = engine.soldiers.get(sId);
            const killed = applyTowerMarkAndCheckKill(engine, s, 'fireMarks', t.ownerId);
            if (!killed) {
              t.burnedSoldiers.add(sId);
            }
          }
        }

        // Leaving cone -> +1 mark
        for (const sId of Array.from(t.burnedSoldiers)) {
          if (!currentlyInside.has(sId)) {
            t.burnedSoldiers.delete(sId);
            const s = engine.soldiers.get(sId);
            if (s) {
              applyTowerMarkAndCheckKill(engine, s, 'fireMarks', t.ownerId);
            }
          }
        }

        t.fireTimer -= dt;
        if (t.fireTimer <= 0) {
          for (const sId of t.burnedSoldiers) {
            const s = engine.soldiers.get(sId);
            if (s) applyTowerMarkAndCheckKill(engine, s, 'fireMarks', t.ownerId);
          }
          t.burnedSoldiers.clear();
          t.fireState = 'COOLDOWN';
          t.fireTimer = GAME_CONFIG.FIRE_TOWER_COOLDOWN;
          t.fireTargetId = null;
        }
      }
    }
  }

  // 2. Advance Gun-Tower Bullets (Real geometric projectile hitting first enemy soldier)
  for (const [bId, b] of engine.bullets.entries()) {
    const owner = engine.factions.get(b.factionId);
    if (!owner || owner.eliminated) {
      engine.bullets.delete(bId);
      continue;
    }

    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.life -= dt;

    if (
      b.life <= 0 ||
      b.x < -20 ||
      b.y < -20 ||
      b.x > engine.mapWidth + 20 ||
      b.y > engine.mapHeight + 20
    ) {
      engine.bullets.delete(bId);
      continue;
    }

    let hitSoldier = null;
    const hitDist = GAME_CONFIG.SOLDIER_RADIUS + GAME_CONFIG.GUN_BULLET_RADIUS;
    const hitDistSq = hitDist * hitDist;

    if (spatialGrid) {
      const { cells, cols, rows, cellSize } = spatialGrid;
      const minX = Math.max(0, ((b.x - hitDist) / cellSize) | 0);
      const maxX = Math.min(cols - 1, ((b.x + hitDist) / cellSize) | 0);
      const minY = Math.max(0, ((b.y - hitDist) / cellSize) | 0);
      const maxY = Math.min(rows - 1, ((b.y + hitDist) / cellSize) | 0);
      outerBulletSearch: for (let gy = minY; gy <= maxY; gy++) {
        const rowOff = gy * cols;
        for (let gx = minX; gx <= maxX; gx++) {
          const bucket = cells[rowOff + gx];
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const s = bucket[i];
            if (s.factionId === b.factionId || !engine.soldiers.has(s.id)) continue;
            const dx = s.x - b.x;
            const dy = s.y - b.y;
            if (dx * dx + dy * dy <= hitDistSq) {
              hitSoldier = s;
              break outerBulletSearch;
            }
          }
        }
      }
    } else {
      for (const s of engine.soldiers.values()) {
        if (s.factionId === b.factionId) continue;
        const dx = s.x - b.x;
        const dy = s.y - b.y;
        if (dx * dx + dy * dy <= hitDistSq) {
          hitSoldier = s;
          break;
        }
      }
    }

    if (hitSoldier) {
      const victimFaction = hitSoldier.factionId;
      engine.destroySoldier(hitSoldier);
      engine.updateFactionProduction(victimFaction);
      engine.bullets.delete(bId);
    }
  }
}

/**
 * Advances ARCHER_CONVERSION 0.5s conversion timers, archer ranged firing (10 * SOLDIER_RADIUS, 1.0s cooldown),
 * and fast locked-target arrows (3 shared cross-faction arrow hits -> soldier death).
 */
export function stepArchersAndArrows(engine, dt, spatialGrid = null) {
  // 1. 0.5-Second Archer Conversion for factions holding ARCHER_CONVERSION
  const convertFactions = [];
  for (const f of engine.factions.values()) {
    if (f.eliminated || !f.online || !f.cards.includes('ARCHER_CONVERSION')) continue;
    f.archerConvertTimer = (f.archerConvertTimer || 0) + dt;
    if (f.archerConvertTimer >= GAME_CONFIG.ARCHER_CONVERT_INTERVAL - 1e-9) {
      convertFactions.push(f);
    }
  }

  if (convertFactions.length > 0) {
    // Partition normal soldiers by faction in one linear pass
    const normalByFaction = new Map();
    for (const f of convertFactions) normalByFaction.set(f.id, []);
    for (const s of engine.soldiers.values()) {
      if (!s.isArcher && normalByFaction.has(s.factionId)) {
        normalByFaction.get(s.factionId).push(s);
      }
    }

    for (const f of convertFactions) {
      const pool = normalByFaction.get(f.id);
      while (f.archerConvertTimer >= GAME_CONFIG.ARCHER_CONVERT_INTERVAL - 1e-9) {
        f.archerConvertTimer -= GAME_CONFIG.ARCHER_CONVERT_INTERVAL;
        if (pool && pool.length > 0) {
          const pickIdx = engine.rng.nextInt(0, pool.length);
          const picked = pool[pickIdx];
          pool.splice(pickIdx, 1);
          // Convert in-place without changing soldier count, garrison slot, state, or movement command!
          picked.isArcher = true;
          picked.archerCooldown = 0;
          engine.logEvent('CARD_ARCHER_CONVERT', {
            factionId: f.id,
            soldierId: picked.id,
          });
        }
      }
    }
  }

  // 2. Archer Ranged Firing (Radius = 10 * SOLDIER_RADIUS = 45, Cooldown = 1.0s)
  const archerRange = GAME_CONFIG.SOLDIER_RADIUS * GAME_CONFIG.ARCHER_RANGE_MULT;
  const archers = [];
  for (const s of engine.soldiers.values()) {
    if (!s.isArcher || s.state === 'FROZEN') continue;
    const owner = engine.factions.get(s.factionId);
    if (!owner || owner.eliminated || !owner.online) continue;
    archers.push(s);
  }

  if (archers.length > 1) {
    engine.rng.shuffle(archers);
  }

  // Track in-flight arrows per (factionId, targetId) so teammates never waste > 3 simultaneous arrows on one target
  const inFlightByFaction = new Map();
  for (const arrow of engine.arrows.values()) {
    let fMap = inFlightByFaction.get(arrow.factionId);
    if (!fMap) {
      fMap = new Map();
      inFlightByFaction.set(arrow.factionId, fMap);
    }
    fMap.set(arrow.targetId, (fMap.get(arrow.targetId) || 0) + 1);
  }

  const hitsToKill = GAME_CONFIG.ARCHER_HITS_TO_KILL;
  for (let i = 0; i < archers.length; i++) {
    const archer = archers[i];
    if (!engine.soldiers.has(archer.id)) continue;
    archer.archerCooldown = Math.max(0, (archer.archerCooldown || 0) - dt);
    if (archer.archerCooldown > 0) continue;

    const teamMap = inFlightByFaction.get(archer.factionId);
    const target = findNearestEnemySoldierWithin(
      engine,
      archer.factionId,
      archer.x,
      archer.y,
      archerRange,
      spatialGrid,
      (s) => {
        const curInFlight = teamMap ? teamMap.get(s.id) || 0 : 0;
        const needed = hitsToKill - (s.arrowHits || 0);
        return curInFlight < Math.min(3, needed);
      }
    );
    if (target) {
      archer.archerCooldown = GAME_CONFIG.ARCHER_ATTACK_INTERVAL;
      engine.arrows.set(`AR${engine.nextArrowId++}`, {
        factionId: archer.factionId,
        x: archer.x,
        y: archer.y,
        targetId: target.id,
      });
      let fMap = teamMap;
      if (!fMap) {
        fMap = new Map();
        inFlightByFaction.set(archer.factionId, fMap);
      }
      fMap.set(target.id, (fMap.get(target.id) || 0) + 1);
    }
  }

  // 3. Advance Locked-Target Arrows (only hits the target locked at firing; 3 hits across ANY faction -> death)
  const arrowSpeed = GAME_CONFIG.ARCHER_ARROW_SPEED;
  const maxStep = arrowSpeed * dt;
  for (const [aId, arrow] of engine.arrows.entries()) {
    const owner = engine.factions.get(arrow.factionId);
    const target = engine.soldiers.get(arrow.targetId);
    if (!owner || owner.eliminated || !target || target.factionId === arrow.factionId) {
      engine.arrows.delete(aId);
      continue;
    }

    const dx = target.x - arrow.x;
    const dy = target.y - arrow.y;
    const dSq = dx * dx + dy * dy;
    const hitReach = maxStep + target.radius * 0.55;

    if (dSq <= hitReach * hitReach) {
      engine.arrows.delete(aId);
      target.arrowHits = (target.arrowHits || 0) + 1;
      if (target.arrowHits >= GAME_CONFIG.ARCHER_HITS_TO_KILL) {
        const victimFaction = target.factionId;
        engine.destroySoldier(target);
        engine.updateFactionProduction(victimFaction);
        engine.logEvent('ARCHER_ARROW_KILL', {
          attackerFactionId: arrow.factionId,
          victimSoldierId: target.id,
          victimFactionId: victimFaction,
          arrowHits: target.arrowHits,
        });
      }
    } else {
      const dist = Math.sqrt(dSq);
      arrow.x += (dx / dist) * maxStep;
      arrow.y += (dy / dist) * maxStep;
    }
  }
}

