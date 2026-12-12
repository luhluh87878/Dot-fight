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
 * - Active online SLOW_TOWERs within 3 * effectiveRadius (each multiplies speed by 0.5, unlimited stacking)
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
  if (engine._activeSlowTowers) {
    const slowTowers = engine._activeSlowTowers;
    for (let i = 0; i < slowTowers.length; i++) {
      const st = slowTowers[i];
      if (st.ownerId === soldier.factionId) continue;
      const dx = soldier.x - st.x;
      const dy = soldier.y - st.y;
      const maxD = st.range + soldier.radius;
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

      const range = getBaseEffectiveRadius(base) * GAME_CONFIG.SLOW_TOWER_RADIUS_MULT;
      const dx = soldier.x - base.x;
      const dy = soldier.y - base.y;
      const maxD = range + soldier.radius;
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

  engine.rebalanceBaseGarrison(targetBase, false);
  engine.updateFactionProduction(oldOwnerId);
  engine.updateFactionProduction(factionId);

  engine.logEvent('CARD_ENEMY_CONVERSION', {
    factionId,
    targetBaseId: targetBase.id,
    convertedCount: toConvert.length,
  });
}

function findNearestEnemySoldierWithin(engine, factionId, cx, cy, range) {
  let best = null;
  let bestDist = range;
  let tied = [];

  for (const s of engine.soldiers.values()) {
    if (s.factionId === factionId) continue;
    const d = Math.hypot(s.x - cx, s.y - cy);
    if (d <= bestDist - 1e-4) {
      bestDist = d;
      best = s;
      tied = [s];
    } else if (Math.abs(d - bestDist) <= 1e-4 && d <= range) {
      tied.push(s);
    }
  }

  if (tied.length > 1) {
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
export function stepTowersAndBullets(engine, dt) {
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

    const rBase = getBaseEffectiveRadius(base);

    if (t.type === 'GUN') {
      t.cooldownTimer = Math.max(0, t.cooldownTimer - dt);
      const detectRange = rBase * GAME_CONFIG.GUN_TOWER_DETECT_MULT;
      const attackRange = rBase * GAME_CONFIG.GUN_TOWER_ATTACK_MULT;
      const target = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange);

      if (target) {
        const targetAngle = Math.atan2(target.y - base.y, target.x - base.x);
        const tx = base.x + Math.cos(t.angle) * rBase;
        const ty = base.y + Math.sin(t.angle) * rBase;
        const distFromTower = Math.hypot(target.x - tx, target.y - ty);

        if (distFromTower > attackRange) {
          t.angle = rotateAngleTowards(t.angle, targetAngle, GAME_CONFIG.TOWER_ORBIT_SPEED * dt);
        }

        const ntx = base.x + Math.cos(t.angle) * rBase;
        const nty = base.y + Math.sin(t.angle) * rBase;
        const nDist = Math.hypot(target.x - ntx, target.y - nty);
        if (nDist <= attackRange + target.radius && t.cooldownTimer <= 0) {
          t.cooldownTimer = GAME_CONFIG.GUN_TOWER_INTERVAL;
          const bAngle = Math.atan2(target.y - nty, target.x - ntx);
          engine.bullets.set(`BL${engine.nextBulletId++}`, {
            factionId: t.ownerId,
            x: ntx,
            y: nty,
            vx: Math.cos(bAngle) * GAME_CONFIG.GUN_BULLET_SPEED,
            vy: Math.sin(bAngle) * GAME_CONFIG.GUN_BULLET_SPEED,
            life: 1.5,
          });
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
        for (const s of engine.soldiers.values()) {
          if (s.factionId === t.ownerId) continue;
          if (Math.hypot(s.x - base.x, s.y - base.y) <= waveRadius + s.radius) {
            victims.push(s);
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
      const tx = base.x + Math.cos(t.angle) * rBase;
      const ty = base.y + Math.sin(t.angle) * rBase;

      if (t.fireState === 'COOLDOWN') {
        t.fireTimer -= dt;
        if (t.fireTimer <= 0) {
          t.fireState = 'IDLE';
          t.fireTimer = 0;
        }
      } else if (t.fireState === 'IDLE') {
        const target = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange);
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
        // Re-check closest enemy inside 2R detectRange (Rule: switch immediately if closer; stop & wait 0.5s if lost)
        const nearest = findNearestEnemySoldierWithin(engine, t.ownerId, base.x, base.y, detectRange);
        if (!nearest) {
          // Leaving cone due to stop? Trigger exit mark on currently inside survivors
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

        // Scan soldiers against the 1/5 circle (72°) cone
        const currentlyInside = new Set();
        for (const s of engine.soldiers.values()) {
          if (s.factionId === t.ownerId) continue;
          const dx = s.x - ntx;
          const dy = s.y - nty;
          const dist = Math.hypot(dx, dy);
          if (dist <= flameRadius + s.radius) {
            const ang = Math.atan2(dy, dx);
            if (Math.abs(angleDiff(ang, t.fireDir)) <= halfCone) {
              currentlyInside.add(s.id);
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
          // Flame cycle ends -> any soldier still inside leaves the flame (+1 mark)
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
    for (const s of engine.soldiers.values()) {
      if (s.factionId === b.factionId) continue;
      const hitDist = s.radius + GAME_CONFIG.GUN_BULLET_RADIUS;
      if ((s.x - b.x) ** 2 + (s.y - b.y) ** 2 <= hitDist * hitDist) {
        hitSoldier = s;
        break;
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
