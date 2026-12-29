import { GAME_CONFIG } from './config.js';

const BASE_R = 36; // Canonical base radius unit (R) in world space

/**
 * Atomic Strategy Pool definitions.
 * Category A: Attack & Expansion target selection
 * Category B: Troop staging, rallying & formation
 * Category C: Base upgrade & defensive posture
 */
export const STRATEGY_POOL = {
  A: [
    { id: 'P-01', name: '最近無主優先', baseWeight: 10 },
    { id: 'P-02', name: '軟柿子鄰居獵殺', baseWeight: 10 },
    { id: 'P-03', name: '避開中央邊界切角', baseWeight: 9 },
    { id: 'P-04', name: '撿漏殘血收割機', baseWeight: 9 },
    { id: 'P-05', name: '沿邊單向平推', baseWeight: 8 },
    { id: 'P-13', name: '高上限空點搶佔', baseWeight: 8 },
  ],
  B: [
    { id: 'P-06', name: '防停產空地矩形集結', baseWeight: 11 },
    { id: 'P-07', name: '整點 XX:58 爆發總攻', baseWeight: 5 },
    { id: 'P-08', name: '雙翼鉗形分流切入', baseWeight: 8 },
    { id: 'P-09', name: '直線援軍野外截擊', baseWeight: 8 },
    { id: 'P-14', name: '前線集結點匯流', baseWeight: 9 },
  ],
  C: [
    { id: 'P-10', name: '後方核心極限升級', baseWeight: 10 },
    { id: 'P-11', name: '二線立盾一線放生', baseWeight: 8 },
    { id: 'P-12', name: '樞紐留守防偷襲', baseWeight: 9 },
    { id: 'P-15', name: '多線低階優先升級', baseWeight: 9 },
  ],
};

function getLocalCap(base) {
  if (!base.ringSlots) return 0;
  let cap = 0;
  for (let i = 0; i < base.ringSlots.length; i++) {
    cap += base.ringSlots[i].length;
  }
  return cap;
}

function getLocalUnits(base) {
  let count = base.outerRing ? base.outerRing.length : 0;
  if (base.ringSlots) {
    for (let i = 0; i < base.ringSlots.length; i++) {
      const ring = base.ringSlots[i];
      for (let j = 0; j < ring.length; j++) {
        if (ring[j] !== null) count++;
      }
    }
  }
  return count;
}

function weightedPick(items, rngNext) {
  let total = 0;
  for (let i = 0; i < items.length; i++) total += Math.max(0, items[i].weight);
  if (total <= 0) return items[0].item;
  let roll = rngNext() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= Math.max(0, items[i].weight);
    if (roll <= 0) return items[i].item;
  }
  return items[items.length - 1].item;
}

/**
 * Tactical AI controller using an O(N) Atomic Strategy Pool architecture.
 * Uses only the public authoritative engine.issueCommand() interface.
 */
export class AIController {
  constructor(engine, options = {}) {
    this.engine = engine;
    this.decisionInterval = options.decisionInterval ?? 1.0;
    this.timer = 0;

    // Per-faction strategy profile: factionId -> { A, B, C, flankPhase }
    this.factionProfiles = new Map();
    // Base HP history for P-04 (vulture opportunism): baseId -> { hp, dropTime }
    this.baseHpTracker = new Map();
    // Base ownership tracker for P-12 (hub garrison): baseId -> { ownerId, capturedAt }
    this.baseOwnerTracker = new Map();
    // Pending two-pronged flank state for P-08: factionId -> { targetBaseId, leftIds, rightIds, pLeft, pRight, stageAt }
    this.flankPlans = new Map();
    // Static map base adjacency degree cache (recomputed only if base count changes)
    this.baseDegreeMap = null;
    this.baseDegreeCount = -1;
  }

  rngNext() {
    return this.engine.rng ? this.engine.rng.next() : Math.random();
  }

  ensureProfile(faction) {
    let profile = this.factionProfiles.get(faction.id);
    if (profile && profile.cardsSynced) return profile;

    // Wait until card draft is done (if enabled) before locking card-biased strategy weights
    const cardsReady = !this.engine.enableCards || faction.draftReady;
    if (profile && !cardsReady) return profile;

    const cards = new Set(Array.isArray(faction.cards) ? faction.cards : []);
    const hasBurst = cards.has('BURST_SPEED');
    const hasTurtleCards =
      cards.has('GUN_TOWER') ||
      cards.has('FIRE_TOWER') ||
      cards.has('SHOCKWAVE_TOWER') ||
      cards.has('EXTRA_TROOP_RING');
    const hasRushCards = cards.has('PERMANENT_SPEED') || cards.has('CAPTURE_REWARD');
    const hasArcher = cards.has('ARCHER_CONVERSION');
    const hasEcon = cards.has('BASE_PROD_BOOST') || cards.has('BASE_HP_BOOST');

    const pickFrom = (cat) => {
      const candidates = STRATEGY_POOL[cat].map((item) => {
        let w = item.baseWeight;
        if (item.id === 'P-07' && hasBurst) w *= 5;
        if ((item.id === 'P-10' || item.id === 'P-03') && hasTurtleCards) w *= 4;
        if ((item.id === 'P-01' || item.id === 'P-02' || item.id === 'P-04') && hasRushCards) {
          w *= 4;
        }
        if ((item.id === 'P-06' || item.id === 'P-08') && hasArcher) w *= 2.5;
        if ((item.id === 'P-10' || item.id === 'P-15') && hasEcon) w *= 3;
        return { item: item.id, weight: w };
      });
      return weightedPick(candidates, () => this.rngNext());
    };

    profile = {
      A: pickFrom('A'),
      B: pickFrom('B'),
      C: pickFrom('C'),
      cardsSynced: cardsReady,
    };
    this.factionProfiles.set(faction.id, profile);
    return profile;
  }

  /**
   * Single O(N) pass per decision cycle to cache all battlefield metrics
   * shared across all AI factions.
   */
  buildWorldCache() {
    const engine = this.engine;
    const now = engine.time || 0;

    // 1. Tower threat & tower count per base
    const towerThreat = new Map();
    const towerCount = new Map();
    for (const t of engine.towers.values()) {
      let score = 0;
      if (t.type === 'GUN') score = 50;
      else if (t.type === 'FIRE' || t.type === 'SHOCKWAVE') score = 80;
      else if (t.type === 'SLOW') score = 30;
      towerThreat.set(t.baseId, (towerThreat.get(t.baseId) || 0) + score);
      towerCount.set(t.baseId, (towerCount.get(t.baseId) || 0) + 1);
    }

    // 2. Base list, HP drop tracking, ownership flip tracking
    const allBases = [];
    for (const b of engine.bases.values()) {
      const prevHp = this.baseHpTracker.get(b.id);
      let recentlyDamaged = false;
      if (prevHp) {
        if (b.hp < prevHp.hp) {
          prevHp.dropTime = now;
          recentlyDamaged = true;
        } else {
          recentlyDamaged = now - prevHp.dropTime <= 3.0 && b.hp < b.maxHp;
        }
        prevHp.hp = b.hp;
      } else {
        this.baseHpTracker.set(b.id, { hp: b.hp, dropTime: -999 });
      }

      const prevOwner = this.baseOwnerTracker.get(b.id);
      if (!prevOwner) {
        this.baseOwnerTracker.set(b.id, { ownerId: b.ownerId, capturedAt: -999 });
      } else if (prevOwner.ownerId !== b.ownerId) {
        prevOwner.ownerId = b.ownerId;
        prevOwner.capturedAt = now;
      }

      allBases.push({
        base: b,
        id: b.id,
        x: b.x,
        y: b.y,
        ownerId: b.ownerId,
        level: b.level,
        maxLevel: b.maxLevel ?? GAME_CONFIG.MAX_LEVEL,
        hp: b.hp,
        maxHp: b.maxHp,
        upgradeProgress: b.upgradeProgress || 0,
        localUnits: getLocalUnits(b),
        localCap: getLocalCap(b),
        threatScore: towerThreat.get(b.id) || 0,
        towerCount: towerCount.get(b.id) || 0,
        recentlyDamaged,
        capturedAt: this.baseOwnerTracker.get(b.id).capturedAt,
        degree: 0,
      });
    }

    // Precompute static base adjacency degree (neighbors within 240 units) once per map
    if (!this.baseDegreeMap || this.baseDegreeCount !== allBases.length) {
      const degMap = new Map();
      for (let i = 0; i < allBases.length; i++) degMap.set(allBases[i].id, 0);
      const hubRadiusSq = 240 * 240;
      for (let i = 0; i < allBases.length; i++) {
        const bi = allBases[i];
        for (let j = i + 1; j < allBases.length; j++) {
          const bj = allBases[j];
          const dx = bi.x - bj.x;
          const dy = bi.y - bj.y;
          if (dx * dx + dy * dy <= hubRadiusSq) {
            degMap.set(bi.id, degMap.get(bi.id) + 1);
            degMap.set(bj.id, degMap.get(bj.id) + 1);
          }
        }
      }
      this.baseDegreeMap = degMap;
      this.baseDegreeCount = allBases.length;
    }
    for (let i = 0; i < allBases.length; i++) {
      allBases[i].degree = this.baseDegreeMap.get(allBases[i].id) || 0;
    }

    // 3. Single pass over soldiers: group IDLE soldiers per faction & moving vectors
    const idleByFaction = new Map();
    const stagingByFaction = new Map();
    const movingVectors = new Map(); // factionId -> { count, sumX, sumY, sumVx, sumVy }

    for (const s of engine.soldiers.values()) {
      if (s.state === 'IDLE') {
        let arr = idleByFaction.get(s.factionId);
        if (!arr) {
          arr = [];
          idleByFaction.set(s.factionId, arr);
        }
        arr.push(s);
        if (!s.garrison) {
          let st = stagingByFaction.get(s.factionId);
          if (!st) {
            st = [];
            stagingByFaction.set(s.factionId, st);
          }
          st.push(s);
        }
      } else if (s.state === 'MOVING' && s.command) {
        let tx = null;
        let ty = null;
        if (s.command.type === 'MOVE_TO_BASE') {
          const tb = engine.bases.get(s.command.targetBaseId);
          if (tb) {
            tx = tb.x;
            ty = tb.y;
          }
        } else if (s.command.type === 'MOVE_TO_POS') {
          tx = s.command.x;
          ty = s.command.y;
        }
        if (tx !== null) {
          const dx = tx - s.x;
          const dy = ty - s.y;
          const len = Math.hypot(dx, dy);
          if (len > 1) {
            let mv = movingVectors.get(s.factionId);
            if (!mv) {
              mv = { count: 0, sumX: 0, sumY: 0, sumVx: 0, sumVy: 0 };
              movingVectors.set(s.factionId, mv);
            }
            mv.count++;
            mv.sumX += s.x;
            mv.sumY += s.y;
            mv.sumVx += dx / len;
            mv.sumVy += dy / len;
          }
        }
      }
    }

    return {
      now,
      cx: (engine.mapWidth || 1200) * 0.5,
      cy: (engine.mapHeight || 900) * 0.5,
      allBases,
      idleByFaction,
      stagingByFaction,
      movingVectors,
    };
  }

  update(dt) {
    if (this.engine.gameOver || this.engine.phase === 'CARD_DRAFT') return;
    this.timer += dt;
    if (this.timer < this.decisionInterval) return;
    this.timer = 0;

    const cache = this.buildWorldCache();
    for (const faction of this.engine.factions.values()) {
      if (!faction.isAI || faction.eliminated || !faction.online) continue;
      this.decideForFaction(faction.id, cache);
    }
  }

  decideForFaction(factionId, externalCache = null) {
    const engine = this.engine;
    const faction = engine.factions.get(factionId);
    if (!faction || faction.eliminated || !faction.online) return;

    const cache = externalCache || this.buildWorldCache();
    const profile = this.ensureProfile(faction);

    const myNodes = [];
    const enemyNodes = [];
    const neutralNodes = [];
    for (let i = 0; i < cache.allBases.length; i++) {
      const n = cache.allBases[i];
      if (n.ownerId === factionId) myNodes.push(n);
      else if (!n.ownerId) neutralNodes.push(n);
      else enemyNodes.push(n);
    }
    if (myNodes.length === 0) return;

    const idleSoldiers = cache.idleByFaction.get(factionId) || [];
    if (idleSoldiers.length < 4) return;
    const stagingSoldiers = cache.stagingByFaction.get(factionId) || [];

    const totalNodes = cache.allBases.length || 1;
    const ratio = myNodes.length / totalNodes;
    const mapPhase = ratio < 0.15 ? 'EARLY' : ratio < 0.3 ? 'MID' : 'LATE';
    const totalUnits = faction.soldierCount || idleSoldiers.length;
    const maxCap = faction.populationCap || 999;

    const ctx = {
      factionId,
      faction,
      profile,
      cache,
      myNodes,
      enemyNodes,
      neutralNodes,
      idleSoldiers,
      stagingSoldiers,
      mapPhase,
      totalUnits,
      maxCap,
      now: cache.now,
    };

    // -----------------------------------------------------------------------
    // Step 0: Continue active P-08 Two-Pronged Flank convergence if staged
    // -----------------------------------------------------------------------
    if (this.tryFinishFlank(ctx)) return;

    // -----------------------------------------------------------------------
    // Mandatory Safeguard 1: Anti-Cap Deadlock (TotalUnits > 0.9 * MaxCap)
    // -----------------------------------------------------------------------
    if (totalUnits > 0.9 * maxCap && enemyNodes.length > 0 && idleSoldiers.length >= 12) {
      const hasAffordableNeutral = neutralNodes.some(
        (n) => idleSoldiers.length >= n.hp + 2
      );
      if (!hasAffordableNeutral) {
        if (this.executeAntiCapAllIn(ctx)) return;
      }
    }

    // -----------------------------------------------------------------------
    // Category B (Time-Critical): P-07 Clock-Synced Surge at t % 60 >= 58
    // -----------------------------------------------------------------------
    if (profile.B === 'P-07' && Math.floor(ctx.now) % 60 >= 58) {
      if (this.executeP07ClockSurge(ctx)) return;
    }

    // -----------------------------------------------------------------------
    // Mandatory Safeguard 2: Emergency repair of damaged owned bases
    // (P-11 abandons frontline buffer base when under attack)
    // -----------------------------------------------------------------------
    if (this.tryEmergencyRepair(ctx)) return;

    // -----------------------------------------------------------------------
    // Category B: P-09 Line-of-Sight Intercept
    // -----------------------------------------------------------------------
    if (profile.B === 'P-09' && this.executeP09Intercept(ctx)) return;

    // -----------------------------------------------------------------------
    // Category C: P-12 Hub Garrison
    // -----------------------------------------------------------------------
    if (profile.C === 'P-12' && this.executeP12HubGarrison(ctx)) return;

    // -----------------------------------------------------------------------
    // Category A: Attack & Expansion module
    // -----------------------------------------------------------------------
    if (this.executeCategoryA(ctx)) return;

    // -----------------------------------------------------------------------
    // Category B: Anti-cap staging / Rally
    // -----------------------------------------------------------------------
    if (this.executeCategoryB(ctx)) return;

    // -----------------------------------------------------------------------
    // Category C: Base Upgrades / Second-line anchor
    // -----------------------------------------------------------------------
    this.executeCategoryC(ctx);
  }

  // =========================================================================
  // Mandatory Helpers & Anti-Suicide Guard
  // =========================================================================
  canSafelyAttackEnemy(attackCount, enemyNode) {
    // 禁止送頭算式: 出動兵力 > 敵方守軍 + (敵方塔數 * 15)
    return attackCount > enemyNode.localUnits + enemyNode.towerCount * 15;
  }

  pickNearestSoldiers(soldiers, x, y, count) {
    const n = soldiers.length;
    if (count <= 0) return [];
    if (n <= count) return soldiers.slice();

    // Fixed-capacity max-heap of size `count` -> O(S log K) without full O(S log S) sort
    const heapS = new Array(count);
    const heapD = new Float64Array(count);
    const heapI = new Int32Array(count);

    const siftDown = (idx) => {
      while (true) {
        const l = idx * 2 + 1;
        const r = l + 1;
        let largest = idx;
        if (l < count && (heapD[l] > heapD[largest] || (heapD[l] === heapD[largest] && heapI[l] > heapI[largest]))) {
          largest = l;
        }
        if (r < count && (heapD[r] > heapD[largest] || (heapD[r] === heapD[largest] && heapI[r] > heapI[largest]))) {
          largest = r;
        }
        if (largest === idx) break;
        const tmpS = heapS[idx];
        heapS[idx] = heapS[largest];
        heapS[largest] = tmpS;
        const tmpD = heapD[idx];
        heapD[idx] = heapD[largest];
        heapD[largest] = tmpD;
        const tmpI = heapI[idx];
        heapI[idx] = heapI[largest];
        heapI[largest] = tmpI;
        idx = largest;
      }
    };

    for (let i = 0; i < count; i++) {
      const s = soldiers[i];
      const dx = s.x - x;
      const dy = s.y - y;
      heapS[i] = s;
      heapD[i] = dx * dx + dy * dy;
      heapI[i] = i;
    }
    for (let i = (count >> 1) - 1; i >= 0; i--) {
      siftDown(i);
    }

    for (let i = count; i < n; i++) {
      const s = soldiers[i];
      const dx = s.x - x;
      const dy = s.y - y;
      const dSq = dx * dx + dy * dy;
      if (dSq < heapD[0]) {
        heapS[0] = s;
        heapD[0] = dSq;
        heapI[0] = i;
        siftDown(0);
      }
    }

    return heapS;
  }

  getMyCentroid(myNodes) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < myNodes.length; i++) {
      sx += myNodes[i].x;
      sy += myNodes[i].y;
    }
    return { x: sx / myNodes.length, y: sy / myNodes.length };
  }

  nearestEnemyDist(node, enemyNodes) {
    let minSq = Infinity;
    for (let i = 0; i < enemyNodes.length; i++) {
      const dx = enemyNodes[i].x - node.x;
      const dy = enemyNodes[i].y - node.y;
      const dSq = dx * dx + dy * dy;
      if (dSq < minSq) minSq = dSq;
    }
    return minSq === Infinity ? Infinity : Math.sqrt(minSq);
  }

  executeAntiCapAllIn(ctx) {
    const centroid = this.getMyCentroid(ctx.myNodes);
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < ctx.enemyNodes.length; i++) {
      const e = ctx.enemyNodes[i];
      const d = Math.hypot(e.x - centroid.x, e.y - centroid.y);
      const score = e.localUnits + e.hp + e.towerCount * 15 + d * 0.15;
      if (score < bestScore) {
        bestScore = score;
        best = e;
      }
    }
    if (!best) return false;
    const send = Math.max(8, Math.floor(ctx.idleSoldiers.length * 0.8));
    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, best.x, best.y, send);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: best.id }
    );
    return true;
  }

  tryEmergencyRepair(ctx) {
    let frontlineId = null;
    if (ctx.profile.C === 'P-11' && ctx.myNodes.length >= 8 && ctx.enemyNodes.length > 0) {
      let minD = Infinity;
      for (const m of ctx.myNodes) {
        const d = this.nearestEnemyDist(m, ctx.enemyNodes);
        if (d < minD) {
          minD = d;
          frontlineId = m.id;
        }
      }
    }

    let needy = null;
    for (let i = 0; i < ctx.myNodes.length; i++) {
      const b = ctx.myNodes[i];
      if (b.id !== frontlineId && b.hp < b.maxHp * 0.72) {
        if (!needy || b.hp < needy.hp) needy = b;
      }
    }
    if (!needy) return false;
    const missing = Math.max(2, needy.maxHp - needy.hp);
    const sendCount = Math.min(missing, Math.max(2, Math.floor(ctx.idleSoldiers.length * 0.5)));
    if (sendCount <= 0) return false;
    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, needy.x, needy.y, sendCount);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: needy.id }
    );
    return true;
  }

  // =========================================================================
  // Category A Implementations (P-01, P-02, P-03, P-04, P-05, P-13)
  // =========================================================================
  executeCategoryA(ctx) {
    const strat = ctx.profile.A;
    if (strat === 'P-01' && this.executeP01NearestNeutral(ctx)) return true;
    if (strat === 'P-02' && this.executeP02WeakestNeighbor(ctx)) return true;
    if (strat === 'P-03' && this.executeP03EdgeHugging(ctx)) return true;
    if (strat === 'P-04' && this.executeP04Vulture(ctx)) return true;
    if (strat === 'P-05' && this.executeP05PerimeterSweep(ctx)) return true;
    if (strat === 'P-13' && this.executeP13HighCapPoacher(ctx)) return true;

    // Universal fallback when chosen A-strategy condition isn't currently met
    return this.executeFallbackAttack(ctx);
  }

  executeP01NearestNeutral(ctx) {
    if (ctx.neutralNodes.length === 0) return false;

    let bestSrc = null;
    let bestDst = null;
    let bestDistSq = Infinity;
    for (let i = 0; i < ctx.myNodes.length; i++) {
      const src = ctx.myNodes[i];
      if (src.localUnits < 8) continue;
      for (let j = 0; j < ctx.neutralNodes.length; j++) {
        const dst = ctx.neutralNodes[j];
        const dx = dst.x - src.x;
        const dy = dst.y - src.y;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestSrc = src;
          bestDst = dst;
        }
      }
    }
    if (!bestSrc || !bestDst) return false;

    const needed = Math.max(8, bestDst.hp + 1);
    const local = [];
    const rSq = 190 * 190;
    for (let i = 0; i < ctx.idleSoldiers.length; i++) {
      const s = ctx.idleSoldiers[i];
      const dx = s.x - bestSrc.x;
      const dy = s.y - bestSrc.y;
      if (dx * dx + dy * dy < rSq) local.push(s);
    }
    if (local.length < needed) return false;

    const batch = this.pickNearestSoldiers(local, bestDst.x, bestDst.y, needed);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: bestDst.id }
    );
    return true;
  }

  executeP02WeakestNeighbor(ctx) {
    if (ctx.mapPhase !== 'EARLY' || ctx.enemyNodes.length === 0) return false;
    const centroid = this.getMyCentroid(ctx.myNodes);
    const maxSearchSq = 420 * 420;
    let best = null;
    let bestDef = Infinity;
    for (let i = 0; i < ctx.enemyNodes.length; i++) {
      const e = ctx.enemyNodes[i];
      if (e.threatScore !== 0) continue;
      const def = e.localUnits + e.hp;
      if (def >= bestDef) continue;
      const dx = e.x - centroid.x;
      const dy = e.y - centroid.y;
      if (dx * dx + dy * dy < maxSearchSq) {
        bestDef = def;
        best = e;
      }
    }
    if (!best) return false;

    const nearby = [];
    const nearSq = 380 * 380;
    for (let i = 0; i < ctx.idleSoldiers.length; i++) {
      const s = ctx.idleSoldiers[i];
      const dx = s.x - best.x;
      const dy = s.y - best.y;
      if (dx * dx + dy * dy < nearSq) nearby.push(s);
    }
    if (
      nearby.length > 1.4 * bestDef &&
      this.canSafelyAttackEnemy(nearby.length, best)
    ) {
      const send = Math.min(nearby.length, Math.ceil(bestDef * 1.45) + 2);
      const batch = this.pickNearestSoldiers(nearby, best.x, best.y, send);
      this.engine.issueCommand(
        ctx.factionId,
        batch.map((s) => s.id),
        { type: 'BASE', baseId: best.id }
      );
      return true;
    }
    return false;
  }

  executeP03EdgeHugging(ctx) {
    if (ctx.mapPhase === 'LATE') return false;
    const centroid = this.getMyCentroid(ctx.myNodes);
    const { cx, cy } = ctx.cache;
    let best = null;
    let bestScore = -Infinity;

    const scanList = (list) => {
      for (let i = 0; i < list.length; i++) {
        const dst = list[i];
        const cost = dst.hp + dst.localUnits + dst.towerCount * 15 + 1;
        if (ctx.idleSoldiers.length < cost + 2) continue;
        if (dst.ownerId && !this.canSafelyAttackEnemy(ctx.idleSoldiers.length, dst)) continue;
        const dCenter = Math.hypot(dst.x - cx, dst.y - cy);
        const dMove = Math.max(40, Math.hypot(dst.x - centroid.x, dst.y - centroid.y));
        const score = dCenter / dMove;
        if (score > bestScore) {
          bestScore = score;
          best = dst;
        }
      }
    };
    scanList(ctx.neutralNodes);
    scanList(ctx.enemyNodes);
    if (!best) return false;

    if (ctx.profile.B === 'P-08' && best.threatScore > 0 && ctx.idleSoldiers.length > 60) {
      return this.startP08Flank(ctx, best);
    }

    const need = Math.min(
      ctx.idleSoldiers.length - 1,
      best.hp + best.localUnits + best.towerCount * 15 + 3
    );
    if (need < 4) return false;
    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, best.x, best.y, need);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: best.id }
    );
    return true;
  }

  executeP04Vulture(ctx) {
    if (ctx.enemyNodes.length === 0) return false;
    const centroid = this.getMyCentroid(ctx.myNodes);
    const maxDistSq = (5.0 * BASE_R * 2.2) ** 2;

    let target = null;
    let bestDef = Infinity;
    for (let i = 0; i < ctx.enemyNodes.length; i++) {
      const e = ctx.enemyNodes[i];
      if (!e.recentlyDamaged && e.localUnits >= 3) continue;
      const dx = e.x - centroid.x;
      const dy = e.y - centroid.y;
      if (dx * dx + dy * dy <= maxDistSq) {
        const def = e.hp + e.localUnits;
        if (def < bestDef) {
          bestDef = def;
          target = e;
        }
      }
    }
    if (!target) return false;

    const sendCount = Math.min(20, Math.max(12, target.hp + target.localUnits + 4));
    if (ctx.idleSoldiers.length < sendCount) return false;
    if (!this.canSafelyAttackEnemy(sendCount, target)) return false;

    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, target.x, target.y, sendCount);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: target.id }
    );
    return true;
  }

  executeP05PerimeterSweep(ctx) {
    if (ctx.mapPhase !== 'LATE' || ctx.enemyNodes.length === 0) return false;
    const { cx, cy } = ctx.cache;
    const centroid = this.getMyCentroid(ctx.myNodes);
    const myAngle = (Math.atan2(centroid.y - cy, centroid.x - cx) + Math.PI * 2) % (Math.PI * 2);

    let target = null;
    let bestDelta = Infinity;
    for (let i = 0; i < ctx.enemyNodes.length; i++) {
      const e = ctx.enemyNodes[i];
      const ang = (Math.atan2(e.y - cy, e.x - cx) + Math.PI * 2) % (Math.PI * 2);
      const cwDelta = (ang - myAngle + Math.PI * 2) % (Math.PI * 2);
      if (cwDelta < bestDelta) {
        bestDelta = cwDelta;
        target = e;
      }
    }
    if (!target) return false;

    const available = ctx.idleSoldiers.length;
    if (!this.canSafelyAttackEnemy(available, target)) return false;

    const send = Math.max(10, Math.floor(available * 0.72));
    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, target.x, target.y, send);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: target.id }
    );
    return true;
  }

  executeP13HighCapPoacher(ctx) {
    const centroid = this.getMyCentroid(ctx.myNodes);
    let target = null;
    let bestDistSq = Infinity;

    const scanList = (list) => {
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.maxLevel < 5 || n.threatScore !== 0) continue;
        const dx = n.x - centroid.x;
        const dy = n.y - centroid.y;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          target = n;
        }
      }
    };
    scanList(ctx.neutralNodes);
    scanList(ctx.enemyNodes);
    if (!target) return false;

    const need = target.hp + target.localUnits + 3;
    if (ctx.idleSoldiers.length < need) return false;
    if (target.ownerId && !this.canSafelyAttackEnemy(need, target)) return false;

    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, target.x, target.y, need);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: target.id }
    );
    return true;
  }

  executeFallbackAttack(ctx) {
    if (ctx.neutralNodes.length === 0 && ctx.enemyNodes.length === 0) return false;

    const localSq = 190 * 190;
    let bestPlan = null;
    for (let i = 0; i < ctx.myNodes.length; i++) {
      const src = ctx.myNodes[i];
      const local = [];
      for (let sIdx = 0; sIdx < ctx.idleSoldiers.length; sIdx++) {
        const s = ctx.idleSoldiers[sIdx];
        const dx = s.x - src.x;
        const dy = s.y - src.y;
        if (dx * dx + dy * dy < localSq) local.push(s);
      }
      if (local.length < 6) continue;

      const evalTargetList = (list) => {
        for (let tIdx = 0; tIdx < list.length; tIdx++) {
          const dst = list[tIdx];
          const effectiveCost = dst.hp + dst.localUnits + dst.towerCount * 15 + 2;
          if (local.length < effectiveCost) continue;
          if (dst.ownerId && !this.canSafelyAttackEnemy(local.length, dst)) continue;

          const dist = Math.hypot(dst.x - src.x, dst.y - src.y);
          const score = effectiveCost * 11 + dist * 0.48 - dst.level * 15 - dst.maxLevel * 12;
          if (!bestPlan || score < bestPlan.score) {
            bestPlan = {
              score,
              soldiers: local,
              dst,
              needed: Math.min(local.length - 1, effectiveCost + 2),
            };
          }
        }
      };
      evalTargetList(ctx.neutralNodes);
      evalTargetList(ctx.enemyNodes);
    }

    if (!bestPlan || bestPlan.needed < 2) return false;

    if (
      ctx.profile.B === 'P-08' &&
      bestPlan.dst.threatScore > 0 &&
      ctx.idleSoldiers.length > 60
    ) {
      return this.startP08Flank(ctx, bestPlan.dst);
    }

    const batch = this.pickNearestSoldiers(
      bestPlan.soldiers,
      bestPlan.dst.x,
      bestPlan.dst.y,
      bestPlan.needed
    );
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: bestPlan.dst.id }
    );
    return true;
  }

  // =========================================================================
  // Category B Implementations (P-06, P-07, P-08, P-09, P-14)
  // =========================================================================
  executeCategoryB(ctx) {
    const strat = ctx.profile.B;
    if (strat === 'P-06') return this.executeP06AntiCapStaging(ctx);
    if (strat === 'P-14') return this.executeP14CentralRally(ctx);
    // P-07, P-08, P-09 fall back to P-06 anti-cap staging when bases are near full
    return this.executeP06AntiCapStaging(ctx);
  }

  executeP06AntiCapStaging(ctx) {
    const fullNode = ctx.myNodes.find(
      (b) => b.localCap > 0 && b.localUnits >= 0.85 * b.localCap
    );
    if (!fullNode) return false;

    const dx = ctx.cache.cx - fullNode.x;
    const dy = ctx.cache.cy - fullNode.y;
    const len = Math.hypot(dx, dy) || 1;
    const rallyX = fullNode.x + (dx / len) * (1.5 * BASE_R);
    const rallyY = fullNode.y + (dy / len) * (1.5 * BASE_R);

    const garrisoned = ctx.idleSoldiers.filter(
      (s) => s.garrison && s.garrison.baseId === fullNode.id
    );
    const moveCount = Math.floor(garrisoned.length * 0.7);
    if (moveCount < 4) return false;

    this.engine.issueCommand(
      ctx.factionId,
      garrisoned.slice(0, moveCount).map((s) => s.id),
      { type: 'POS', x: rallyX, y: rallyY }
    );
    return true;
  }

  executeP07ClockSurge(ctx) {
    if (ctx.enemyNodes.length === 0) return false;
    const force =
      ctx.stagingSoldiers.length >= 10 ? ctx.stagingSoldiers : ctx.idleSoldiers;
    if (force.length < 10) return false;

    const centroid = this.getMyCentroid(ctx.myNodes);
    let best = null;
    let bestDist = Infinity;
    for (const e of ctx.enemyNodes) {
      const totalDef = e.hp + e.localUnits + e.towerCount * 15;
      if (force.length > 1.5 * totalDef && this.canSafelyAttackEnemy(force.length, e)) {
        const d = Math.hypot(e.x - centroid.x, e.y - centroid.y);
        if (d < bestDist) {
          bestDist = d;
          best = e;
        }
      }
    }
    if (!best) return false;

    this.engine.issueCommand(
      ctx.factionId,
      force.map((s) => s.id),
      { type: 'BASE', baseId: best.id }
    );
    return true;
  }

  startP08Flank(ctx, targetNode) {
    const force =
      ctx.stagingSoldiers.length >= 50 ? ctx.stagingSoldiers : ctx.idleSoldiers;
    if (force.length <= 60) return false;

    const centroid = this.getMyCentroid(ctx.myNodes);
    const baseAngle = Math.atan2(centroid.y - targetNode.y, centroid.x - targetNode.x);
    const offset = 4.0 * BASE_R;
    const spread = Math.PI / 3; // +-60 deg => 120 deg separation

    const pLeft = {
      x: targetNode.x + Math.cos(baseAngle - spread) * offset,
      y: targetNode.y + Math.sin(baseAngle - spread) * offset,
    };
    const pRight = {
      x: targetNode.x + Math.cos(baseAngle + spread) * offset,
      y: targetNode.y + Math.sin(baseAngle + spread) * offset,
    };

    const half = Math.floor(force.length / 2);
    const leftIds = force.slice(0, half).map((s) => s.id);
    const rightIds = force.slice(half).map((s) => s.id);

    this.engine.issueCommand(ctx.factionId, leftIds, { type: 'POS', x: pLeft.x, y: pLeft.y });
    this.engine.issueCommand(ctx.factionId, rightIds, { type: 'POS', x: pRight.x, y: pRight.y });

    this.flankPlans.set(ctx.factionId, {
      targetBaseId: targetNode.id,
      leftIds,
      rightIds,
      pLeft,
      pRight,
      stageAt: ctx.now,
    });
    return true;
  }

  tryFinishFlank(ctx) {
    const plan = this.flankPlans.get(ctx.factionId);
    if (!plan) return false;

    const target = this.engine.bases.get(plan.targetBaseId);
    if (!target || target.ownerId === ctx.factionId || ctx.now - plan.stageAt > 9.0) {
      this.flankPlans.delete(ctx.factionId);
      return false;
    }

    const leftReady = plan.leftIds.filter((id) => {
      const s = this.engine.soldiers.get(id);
      return s && s.factionId === ctx.factionId && s.state === 'IDLE';
    });
    const rightReady = plan.rightIds.filter((id) => {
      const s = this.engine.soldiers.get(id);
      return s && s.factionId === ctx.factionId && s.state === 'IDLE';
    });

    if (ctx.now - plan.stageAt >= 2.0 && leftReady.length + rightReady.length >= 20) {
      const allIds = leftReady.concat(rightReady);
      this.engine.issueCommand(ctx.factionId, allIds, {
        type: 'BASE',
        baseId: plan.targetBaseId,
      });
      this.flankPlans.delete(ctx.factionId);
      return true;
    }
    return false;
  }

  executeP09Intercept(ctx) {
    let bestEnemy = null;
    for (const [fId, mv] of ctx.cache.movingVectors.entries()) {
      if (fId === ctx.factionId || mv.count < 15) continue;
      if (!bestEnemy || mv.count > bestEnemy.count) {
        bestEnemy = mv;
      }
    }
    if (!bestEnemy) return false;

    const avgX = bestEnemy.sumX / bestEnemy.count;
    const avgY = bestEnemy.sumY / bestEnemy.count;
    const vLen = Math.hypot(bestEnemy.sumVx, bestEnemy.sumVy) || 1;
    const pInterceptX = avgX + (bestEnemy.sumVx / vLen) * (2.5 * BASE_R);
    const pInterceptY = avgY + (bestEnemy.sumVy / vLen) * (2.5 * BASE_R);

    const needed = Math.ceil(bestEnemy.count * 1.1);
    const pool =
      ctx.stagingSoldiers.length >= needed ? ctx.stagingSoldiers : ctx.idleSoldiers;
    if (pool.length < needed) return false;

    const batch = this.pickNearestSoldiers(pool, pInterceptX, pInterceptY, needed);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'POS', x: pInterceptX, y: pInterceptY }
    );
    return true;
  }

  executeP14CentralRally(ctx) {
    if (ctx.myNodes.length < 3 || ctx.idleSoldiers.length < 18) return false;
    if (ctx.stagingSoldiers.length >= 24) return false;

    const centroid = this.getMyCentroid(ctx.myNodes);
    let targetX = ctx.cache.cx;
    let targetY = ctx.cache.cy;
    if (ctx.enemyNodes.length > 0) {
      let nearest = ctx.enemyNodes[0];
      let minSq = Infinity;
      for (let i = 0; i < ctx.enemyNodes.length; i++) {
        const e = ctx.enemyNodes[i];
        const dx = e.x - centroid.x;
        const dy = e.y - centroid.y;
        const dSq = dx * dx + dy * dy;
        if (dSq < minSq) {
          minSq = dSq;
          nearest = e;
        }
      }
      targetX = nearest.x;
      targetY = nearest.y;
    }
    const dx = targetX - centroid.x;
    const dy = targetY - centroid.y;
    const len = Math.hypot(dx, dy) || 1;
    const rallyX = centroid.x + (dx / len) * (2.5 * BASE_R);
    const rallyY = centroid.y + (dy / len) * (2.5 * BASE_R);

    const send = Math.floor(ctx.idleSoldiers.length * 0.45);
    if (send < 8) return false;
    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, rallyX, rallyY, send);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'POS', x: rallyX, y: rallyY }
    );
    return true;
  }

  // =========================================================================
  // Category C Implementations (P-10, P-11, P-12, P-15)
  // =========================================================================
  executeP12HubGarrison(ctx) {
    if (ctx.faction.cards?.includes('CAPTURE_REWARD')) return false;
    const hub = ctx.myNodes.find(
      (b) =>
        b.degree >= 3 &&
        b.capturedAt > 0 &&
        ctx.now - b.capturedAt >= 1.5 &&
        ctx.now - b.capturedAt <= 4.0 &&
        b.localUnits < 6
    );
    if (!hub || ctx.idleSoldiers.length < 10) return false;

    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, hub.x, hub.y, 8);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: hub.id }
    );
    return true;
  }

  executeCategoryC(ctx) {
    const strat = ctx.profile.C;

    if (strat === 'P-11' && ctx.myNodes.length >= 8 && ctx.enemyNodes.length > 0) {
      let frontline = ctx.myNodes[0];
      let minD = Infinity;
      for (let i = 0; i < ctx.myNodes.length; i++) {
        const m = ctx.myNodes[i];
        const d = this.nearestEnemyDist(m, ctx.enemyNodes);
        if (d < minD) {
          minD = d;
          frontline = m;
        }
      }

      const minSq = (2.0 * BASE_R) ** 2;
      const maxSq = (4.5 * BASE_R) ** 2;
      let anchor = null;
      for (let i = 0; i < ctx.myNodes.length; i++) {
        const m = ctx.myNodes[i];
        if (m.id === frontline.id) continue;
        const dx = m.x - frontline.x;
        const dy = m.y - frontline.y;
        const dSq = dx * dx + dy * dy;
        if (dSq >= minSq && dSq <= maxSq) {
          if (!anchor || m.localUnits < anchor.localUnits) anchor = m;
        }
      }

      if (anchor && ctx.idleSoldiers.length >= 12) {
        const backSq = (2.5 * BASE_R) ** 2;
        const backlineSoldiers = [];
        for (let i = 0; i < ctx.idleSoldiers.length; i++) {
          const s = ctx.idleSoldiers[i];
          const dx = s.x - frontline.x;
          const dy = s.y - frontline.y;
          if (dx * dx + dy * dy > backSq) backlineSoldiers.push(s);
        }
        if (backlineSoldiers.length >= 6) {
          const batch = this.pickNearestSoldiers(
            backlineSoldiers,
            anchor.x,
            anchor.y,
            Math.floor(backlineSoldiers.length * 0.5)
          );
          this.engine.issueCommand(
            ctx.factionId,
            batch.map((s) => s.id),
            { type: 'BASE', baseId: anchor.id }
          );
          return true;
        }
      }
    }

    if (ctx.idleSoldiers.length < 10) return false;

    // P-10 Backline Core Upgrade OR P-15 Wide Economy Upgrade (also fallback)
    let upBase = null;
    let bestVal = strat === 'P-10' && ctx.enemyNodes.length > 0 ? -Infinity : Infinity;
    const safeMinDist = 6.0 * BASE_R;

    for (let i = 0; i < ctx.myNodes.length; i++) {
      const b = ctx.myNodes[i];
      if (b.hp !== b.maxHp || b.level >= b.maxLevel) continue;
      if (strat === 'P-10' && ctx.enemyNodes.length > 0) {
        const d = this.nearestEnemyDist(b, ctx.enemyNodes);
        if (d > safeMinDist && d > bestVal) {
          bestVal = d;
          upBase = b;
        }
      } else {
        if (b.level < bestVal) {
          bestVal = b.level;
          upBase = b;
        }
      }
    }

    if (!upBase) return false;
    const remainingCost = GAME_CONFIG.LEVELS[upBase.level].upgradeCost - upBase.upgradeProgress;
    const sendCount = Math.min(
      remainingCost,
      Math.max(4, Math.floor(ctx.idleSoldiers.length * 0.55))
    );
    if (sendCount < 3) return false;

    const batch = this.pickNearestSoldiers(ctx.idleSoldiers, upBase.x, upBase.y, sendCount);
    this.engine.issueCommand(
      ctx.factionId,
      batch.map((s) => s.id),
      { type: 'BASE', baseId: upBase.id }
    );
    return true;
  }
}
