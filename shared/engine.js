import {
  applyBattleStartCards,
  getSoldierMoveSpeed,
  removeTowersOfFaction,
  rollTowersOnBaseUpgrade,
  stepArchersAndArrows,
  stepIntervalCards,
  stepTowersAndBullets,
  transferTowersOnBase,
} from './cardLogic.js';
import {
  CARD_BY_ID,
  DRAFT_OFFER_COUNT,
  DRAFT_PICK_COUNT,
  drawWeightedCards,
} from './cards.js';
import {
  GAME_CONFIG,
  getBaseEffectiveRadius,
  getFactionCapMultiplier,
  getFactionColor,
  getNormalRingRadius,
  getOuterRingRadius,
  indexToFactionCode,
} from './config.js';
import { generateMap } from './mapGen.js';
import { SeededRNG } from './prng.js';

/**
 * Authoritative Real-Time Strategy Engine.
 * Enforces every rule and all 30 special edge cases from the baseline specification:
 * - Independent soldiers & bases (ownership change never converts existing soldiers)
 * - Separated soldier state, command, garrison slot, and auto-attack target
 * - Individual base garrison capacity + faction total population cap C_faction = B * K(P)
 * - Strict chronological event ordering + seeded PRNG shuffling of simultaneous events
 * - Live state re-validation prior to executing every single queued event
 */
export function computeRectFormation(x1, y1, x2, y2, mapWidth, mapHeight) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const cx1 = clamp(Number(x1) || 0, 0, mapWidth);
  const cy1 = clamp(Number(y1) || 0, 0, mapHeight);
  const cx2 = clamp(Number(x2) || 0, 0, mapWidth);
  const cy2 = clamp(Number(y2) || 0, 0, mapHeight);

  const minX = Math.min(cx1, cx2);
  const maxX = Math.max(cx1, cx2);
  const minY = Math.min(cy1, cy2);
  const maxY = Math.max(cy1, cy2);
  const w = maxX - minX;
  const h = maxY - minY;
  const step = GAME_CONFIG.SQUARE_FORMATION_SPACING;

  if (w < step * 0.45 && h < step * 0.45) {
    return [{ x: (minX + maxX) / 2, y: (minY + maxY) / 2 }];
  }

  const cols = Math.max(1, Math.floor(w / step) + 1);
  const rows = Math.max(1, Math.floor(h / step) + 1);

  const startX = minX + (w - (cols - 1) * step) / 2;
  const startY = minY + (h - (rows - 1) * step) / 2;
  const pts = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pts.push({
        x: clamp(startX + c * step, 0, mapWidth),
        y: clamp(startY + r * step, 0, mapHeight),
      });
    }
  }
  return pts;
}

export class GameEngine {
  constructor(options = {}) {
    const seed = options.seed !== undefined ? options.seed : Date.now();
    this.rng = new SeededRNG(seed);
    this.tick = 0;
    this.time = 0;
    this.gameOver = false;
    this.winnerFactionId = null;

    // Internal event record kept strictly on server/engine for debugging & tests (Rule D4)
    this.maxEventLog = options.maxEventLog ?? 4000;
    this.eventLog = [];

    this.factions = new Map(); // factionId ('A', 'B', ...) -> Faction
    this.bases = new Map(); // baseId -> Base
    this.soldiers = new Map(); // soldierId -> Soldier
    this.towers = new Map(); // towerId -> Tower
    this.bullets = new Map(); // bulletId -> Bullet
    this.arrows = new Map(); // arrowId -> Locked-target archer arrow
    this.shockwavePulses = []; // Transient visual shockwave rings per tick

    this.nextSoldierId = 1;
    this.nextTowerId = 1;
    this.nextBulletId = 1;
    this.nextArrowId = 1;
    this.commandSeq = 0;

    // Performance caches & reusable spatial grid scratch buffers
    this._baseGrid = null;
    this._baseGridDirty = true;
    this._preGridScratch = {};
    this._postGridScratch = {};
    this._slowGridScratch = {};
    this._soldierSetVersion = 0;
    this._countsDirty = true;

    // Lightweight match statistics (no replay is stored): per-second series + counters.
    this.matchStats = {
      baseTransfers: 0,
      eliminationOrder: [], // faction ids in elimination order
      sampleTimes: [],
      soldierSeries: {},
      baseSeries: {},
      nextSampleAt: 0,
    };
    this.notices = []; // transient in-battle notices (elimination only)
    this.nextNoticeId = 1;

    this.enableCards = Boolean(options.enableCards);
    this.phase = this.enableCards ? 'CARD_DRAFT' : 'PLAYING';
    this.draftTimeLimit =
      options.draftTimeLimit !== undefined && options.draftTimeLimit !== null
        ? Number(options.draftTimeLimit)
        : null;
    this.draftRemaining =
      this.enableCards && this.draftTimeLimit !== null ? this.draftTimeLimit : null;
    this.openingShieldDuration =
      options.openingShieldDuration !== undefined
        ? Number(options.openingShieldDuration)
        : GAME_CONFIG.OPENING_SHIELD_DURATION;
    this.cardTowerChances = options.towerChances || {};

    if (!options.empty) {
      this.initMatch(options);
    }
  }

  recordKill(killerFactionId, victimFactionId) {
    if (!killerFactionId || killerFactionId === victimFactionId) return;
    const f = this.factions.get(killerFactionId);
    if (f && f.stats) f.stats.kills++;
  }

  sampleMatchStats(force = false) {
    const ms = this.matchStats;
    if (!force && this.time + 1e-9 < ms.nextSampleAt) return;
    ms.nextSampleAt = Math.floor(this.time + 1e-9) + 1;
    const soldierCounts = new Map();
    for (const s of this.soldiers.values()) {
      soldierCounts.set(s.factionId, (soldierCounts.get(s.factionId) || 0) + 1);
    }
    const baseCounts = new Map();
    for (const b of this.bases.values()) {
      if (b.ownerId) baseCounts.set(b.ownerId, (baseCounts.get(b.ownerId) || 0) + 1);
    }
    ms.sampleTimes.push(Math.round(this.time));
    for (const f of this.factions.values()) {
      if (!ms.soldierSeries[f.id]) {
        ms.soldierSeries[f.id] = [];
        ms.baseSeries[f.id] = [];
      }
      const sc = soldierCounts.get(f.id) || 0;
      if (f.stats && sc > f.stats.peakSoldiers) f.stats.peakSoldiers = sc;
      ms.soldierSeries[f.id].push(sc);
      ms.baseSeries[f.id].push(baseCounts.get(f.id) || 0);
    }
  }

  /**
   * Compact end-of-match summary used by the results screen and the global statistics aggregator.
   */
  getMatchSummary() {
    const order = this.matchStats.eliminationOrder;
    const total = this.factions.size;
    const rankOf = new Map();
    if (this.winnerFactionId) rankOf.set(this.winnerFactionId, 1);
    let r = this.winnerFactionId ? 2 : 1;
    for (let i = order.length - 1; i >= 0; i--) {
      if (!rankOf.has(order[i])) rankOf.set(order[i], r++);
    }
    for (const f of this.factions.values()) {
      if (!rankOf.has(f.id)) rankOf.set(f.id, Math.min(total, r++));
    }

    const ms = this.matchStats;
    const n = ms.sampleTimes.length;
    const stride = Math.max(1, Math.ceil(n / 120));
    const pick = (arr) => arr.filter((_, i) => i % stride === 0 || i === n - 1);

    const factions = [];
    for (const f of this.factions.values()) {
      factions.push({
        id: f.id,
        color: f.color,
        isAI: f.isAI,
        userId: f.userId || null,
        displayName: f.displayName || '',
        rank: rankOf.get(f.id),
        kills: f.stats.kills,
        peakSoldiers: f.stats.peakSoldiers,
        upgrades: f.stats.upgrades,
        captures: f.stats.captures,
        openingCaptures: f.stats.openingCaptures,
        firstCaptureTime: f.stats.firstCaptureTime,
        eliminatedAt: f.eliminatedAt !== null ? Math.round(f.eliminatedAt * 10) / 10 : null,
        eliminatedBy: f.stats.eliminatedBy,
        cards: f.cards.slice(),
        draftChoices: f.draftChoices.slice(),
      });
    }
    return {
      playerCount: total,
      duration: Math.round(this.time * 10) / 10,
      winnerFactionId: this.winnerFactionId,
      baseTransfers: ms.baseTransfers,
      winnerSoldiers: this.winnerFactionId
        ? (this.factions.get(this.winnerFactionId)?.soldierCount ?? 0)
        : 0,
      times: pick(ms.sampleTimes),
      soldierSeries: Object.fromEntries(
        Object.entries(ms.soldierSeries).map(([k, v]) => [k, pick(v)])
      ),
      baseSeries: Object.fromEntries(Object.entries(ms.baseSeries).map(([k, v]) => [k, pick(v)])),
      factions,
    };
  }

  getCardTowerSpawnChance(cardId) {
    if (this.cardTowerChances && this.cardTowerChances[cardId] !== undefined) {
      return this.cardTowerChances[cardId];
    }
    return CARD_BY_ID[cardId]?.spawnChance ?? 0.55;
  }

  initMatch(options = {}) {
    const playerDefs = options.players || [
      { isAI: false },
      { isAI: true },
      { isAI: true },
      { isAI: true },
    ];
    const playerCount = playerDefs.length;
    this.initialPlayerCount = playerCount;

    for (let i = 0; i < playerCount; i++) {
      const def = playerDefs[i] || {};
      const id = def.id || indexToFactionCode(i);
      const color = def.color || getFactionColor(i);
      const draftChoices = this.enableCards
        ? def.draftChoices || drawWeightedCards(this.rng, DRAFT_OFFER_COUNT)
        : [];
      const presetCards = Array.isArray(def.cards) ? def.cards.slice(0, DRAFT_PICK_COUNT) : [];
      this.factions.set(id, {
        id,
        index: i,
        color,
        isAI: Boolean(def.isAI),
        userId: def.userId || null,
        displayName: def.displayName || '',
        online: def.online !== undefined ? Boolean(def.online) : true,
        eliminated: false,
        eliminatedAt: null,
        reconnectToken: def.reconnectToken || `tok_${id}_${Math.random().toString(36).slice(2, 10)}`,
        baseCount: 0,
        maxBaseCount: 0,
        soldierCount: 0,
        populationCap: 0,
        // Card system state
        draftChoices,
        draftPartial: [],
        cards: presetCards,
        draftReady: !this.enableCards || presetCards.length === DRAFT_PICK_COUNT,
        intervalCardTimer: 0,
        archerConvertTimer: 0,
        burstRemaining: 0,
        usedFirstNeutralInstant: false,
        usedFirstCaptureMaxBoost: false,
        stats: {
          kills: 0,
          peakSoldiers: 0,
          upgrades: 0,
          captures: 0,
          openingCaptures: 0,
          firstCaptureTime: null,
          eliminatedBy: null,
        },
      });
    }

    const mapData = options.customMap || generateMap(playerCount, this.rng, options.mapOptions);
    this.mapWidth = mapData.width;
    this.mapHeight = mapData.height;

    const factionIds = Array.from(this.factions.keys());
    for (const bDef of mapData.bases) {
      const ownerId =
        bDef.ownerId !== undefined
          ? bDef.ownerId
          : bDef.factionIndex !== null && bDef.factionIndex !== undefined
            ? factionIds[bDef.factionIndex] ?? null
            : null;
      this.addBase({
        id: bDef.id,
        x: bDef.x,
        y: bDef.y,
        ownerId,
        level: bDef.level ?? 1,
        maxLevel: bDef.maxLevel ?? GAME_CONFIG.MAX_LEVEL,
        hp: bDef.hp ?? GAME_CONFIG.LEVELS[bDef.level ?? 1].maxHp,
        upgradeProgress: bDef.upgradeProgress ?? 0,
      });
    }

    if (this.enableCards) {
      // Auto-pick 3 strategic cards for AI factions right away
      for (const f of this.factions.values()) {
        if (f.isAI && !f.draftReady) {
          this.autoPickDraftForFaction(f.id);
        }
      }
      this.checkAllDraftsReady();
    } else if (options.startingSoldiersPerPlayer) {
      // Legacy non-card mode support
      for (const base of this.bases.values()) {
        if (base.ownerId) {
          for (let k = 0; k < options.startingSoldiersPerPlayer; k++) {
            this.spawnGarrisonSoldier(base, true);
          }
        }
      }
    }

    this.recalculateAllFactions();
  }

  autoPickDraftForFaction(factionId) {
    const f = this.factions.get(factionId);
    if (!f || f.draftReady || f.draftChoices.length === 0) return;
    // AI prefers balanced mix of economy/towers/combat from its 8 offered cards
    const shuffled = f.draftChoices.slice();
    this.rng.shuffle(shuffled);
    this.submitCardDraft(factionId, shuffled.slice(0, DRAFT_PICK_COUNT));
  }

  updateDraftPartial(factionId, partialIds) {
    if (!this.enableCards || this.phase !== 'CARD_DRAFT') return { ok: false, reason: 'NOT_IN_DRAFT' };
    const f = this.factions.get(factionId);
    if (!f) return { ok: false, reason: 'INVALID_FACTION' };
    if (f.draftReady) return { ok: false, reason: 'ALREADY_LOCKED' };

    const unique = [];
    const allowed = new Set(f.draftChoices);
    for (const id of Array.isArray(partialIds) ? partialIds : []) {
      if (allowed.has(id) && !unique.includes(id)) {
        unique.push(id);
      }
      if (unique.length === DRAFT_PICK_COUNT) break;
    }
    f.draftPartial = unique;
    return { ok: true, draftPartial: unique };
  }

  stepDraftTimer(dt) {
    if (!this.enableCards || this.phase !== 'CARD_DRAFT' || this.draftRemaining === null) {
      return false;
    }
    this.draftRemaining = Math.max(0, this.draftRemaining - dt);
    if (this.draftRemaining <= 1e-6) {
      this.draftRemaining = 0;
      this.finalizeDraftOnTimeout();
      return true;
    }
    return false;
  }

  finalizeDraftOnTimeout() {
    if (!this.enableCards || this.phase !== 'CARD_DRAFT') return;
    for (const f of this.factions.values()) {
      if (f.draftReady) continue;
      const allowed = new Set(f.draftChoices);
      const chosen = [];
      for (const id of Array.isArray(f.draftPartial) ? f.draftPartial : []) {
        if (allowed.has(id) && !chosen.includes(id)) {
          chosen.push(id);
        }
        if (chosen.length === DRAFT_PICK_COUNT) break;
      }
      const remaining = f.draftChoices.filter((id) => !chosen.includes(id));
      this.rng.shuffle(remaining);
      while (chosen.length < DRAFT_PICK_COUNT && remaining.length > 0) {
        chosen.push(remaining.shift());
      }
      this.logEvent('CARD_DRAFT_TIMEOUT_AUTO', {
        factionId: f.id,
        keptPartialCount: f.draftPartial.length,
        cards: chosen,
      });
      this.submitCardDraft(f.id, chosen);
    }
  }

  submitCardDraft(factionId, selectedIds) {
    if (!this.enableCards || this.phase !== 'CARD_DRAFT') return { ok: false, reason: 'NOT_IN_DRAFT' };
    const f = this.factions.get(factionId);
    if (!f) return { ok: false, reason: 'INVALID_FACTION' };
    if (f.draftReady) return { ok: true, alreadyReady: true };

    const unique = [];
    const allowed = new Set(f.draftChoices);
    for (const id of Array.isArray(selectedIds) ? selectedIds : []) {
      if (allowed.has(id) && !unique.includes(id)) {
        unique.push(id);
      }
      if (unique.length === DRAFT_PICK_COUNT) break;
    }

    if (unique.length !== DRAFT_PICK_COUNT) {
      return { ok: false, reason: 'MUST_PICK_3' };
    }

    f.cards = unique;
    f.draftPartial = unique.slice();
    f.draftReady = true;
    this.logEvent('CARD_DRAFT_PICK', { factionId, cards: unique });
    this.checkAllDraftsReady();
    return { ok: true };
  }

  checkAllDraftsReady() {
    if (!this.enableCards || this.phase !== 'CARD_DRAFT') return;
    for (const f of this.factions.values()) {
      if (!f.draftReady) return;
    }
    this.phase = 'PLAYING';
    this.draftRemaining = 0;
    applyBattleStartCards(this);
    this.recalculateAllFactions();
    this.logEvent('BATTLE_START', { phase: 'PLAYING' });
  }

  getBaseMaxHp(level, ownerId) {
    const raw = GAME_CONFIG.LEVELS[level].maxHp;
    if (!ownerId) return raw;
    const f = this.factions.get(ownerId);
    if (f && f.cards.includes('BASE_HP_BOOST')) {
      return Math.floor(raw * GAME_CONFIG.BASE_HP_BOOST_MULTIPLIER);
    }
    return raw;
  }

  getBaseProdInterval(level, ownerId) {
    const raw = GAME_CONFIG.LEVELS[level].prodInterval;
    if (!ownerId) return raw;
    const f = this.factions.get(ownerId);
    if (f && f.cards.includes('BASE_PROD_BOOST')) {
      return raw * GAME_CONFIG.BASE_PROD_BOOST_MULTIPLIER;
    }
    return raw;
  }

  logEvent(type, payload, status = 'EXECUTED') {
    if (this.maxEventLog <= 0) return;
    if (this.eventLog.length >= this.maxEventLog) {
      this.eventLog.shift();
    }
    this.eventLog.push({
      tick: this.tick,
      time: Number(this.time.toFixed(4)),
      type,
      status,
      ...payload,
    });
  }

  createEmptyRings(level) {
    const ringCounts = GAME_CONFIG.LEVELS[level].rings;
    return ringCounts.map((count) => new Array(count).fill(null));
  }

  addBase({
    id,
    x,
    y,
    ownerId = null,
    level = 1,
    maxLevel = GAME_CONFIG.MAX_LEVEL,
    hp,
    upgradeProgress = 0,
  }) {
    const ceiling = Math.max(1, Math.min(GAME_CONFIG.MAX_LEVEL, maxLevel));
    const lv = Math.max(1, Math.min(ceiling, level));
    const maxHp = GAME_CONFIG.LEVELS[lv].maxHp;
    const clampedHp = hp !== undefined ? Math.max(0, Math.min(maxHp, hp)) : maxHp;
    // Rule 2.8: If HP is not full or base has reached its own maxLevel ceiling, upgradeProgress MUST be 0
    const validUpgrade =
      clampedHp < maxHp || lv >= ceiling
        ? 0
        : Math.max(0, Math.min(GAME_CONFIG.LEVELS[lv].upgradeCost - 1, upgradeProgress));

    const base = {
      id,
      x,
      y,
      ownerId,
      level: lv,
      maxLevel: ceiling,
      hp: clampedHp,
      maxHp,
      upgradeProgress: validUpgrade,
      requireUpgradeOrderAfter: 0,
      isProducing: false,
      productionTimer: 0,
      ringSlots: this.createEmptyRings(lv),
      outerRing: [], // Array of { soldierId, angle }
    };
    this.bases.set(id, base);
    this._baseGridDirty = true;
    this._countsDirty = true;
    this.recalculateAllFactions();
    return base;
  }

  addSoldier({
    id,
    factionId,
    x,
    y,
    state = 'IDLE',
    command = { type: 'NONE' },
    garrison = null,
    ignoreBaseCapacity = false,
    isArcher = false,
    skipRecalc = false,
  }) {
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated) return null;

    const sId = id !== undefined ? id : this.nextSoldierId++;
    if (typeof sId === 'number' && sId >= this.nextSoldierId) {
      this.nextSoldierId = sId + 1;
    }

    const effectiveState = !faction.online ? 'FROZEN' : state;
    let effectiveCommand = !faction.online ? { type: 'NONE' } : { ...command };
    if (effectiveCommand.type === 'MOVE_TO_BASE' && effectiveCommand.orderSeq === undefined) {
      effectiveCommand.orderSeq = ++this.commandSeq;
    }

    const soldier = {
      id: sId,
      factionId,
      x,
      y,
      radius: GAME_CONFIG.SOLDIER_RADIUS,
      state: effectiveState,
      command: effectiveCommand,
      garrison,
      autoTarget: null,
      ignoreBaseCapacity: Boolean(ignoreBaseCapacity),
      isArcher: Boolean(isArcher),
      archerCooldown: 0,
      arrowHits: 0,
      shockMarks: {},
      fireMarks: {},
    };
    const isReplace = this.soldiers.has(sId);
    this.soldiers.set(sId, soldier);
    this._soldierSetVersion++;
    if (isReplace) {
      this._countsDirty = true;
    } else if (!this._countsDirty) {
      faction.soldierCount++;
    }
    if (!skipRecalc && this._countsDirty) {
      this.recalculateFactionCounts();
    }
    return soldier;
  }

  /**
   * Sandbox drop: spawns a square-formation grid inside the rectangle defined by (x1, y1)-(x2, y2).
   * Overlapping at the same coordinates is allowed.
   */
  spawnSandboxFormation(factionId, x1, y1, x2, y2, isArcher = false) {
    if (this.gameOver || this.phase !== 'PLAYING') return { ok: false, count: 0 };
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated) return { ok: false, count: 0 };

    const pts = computeRectFormation(x1, y1, x2, y2, this.mapWidth, this.mapHeight);
    let count = 0;
    for (const pt of pts) {
      const s = this.addSoldier({
        factionId,
        x: pt.x,
        y: pt.y,
        state: 'IDLE',
        isArcher: Boolean(isArcher),
        skipRecalc: true,
      });
      if (s) count++;
    }
    this.recalculateFactionCounts();
    this.updateFactionProduction(factionId);
    this.logEvent('SANDBOX_DROP_SOLDIERS', {
      factionId,
      count,
      isArcher: Boolean(isArcher),
    });
    return { ok: true, count };
  }

  /**
   * Sandbox clear: removes all soldiers (any faction) inside the rectangle defined by (x1, y1)-(x2, y2).
   */
  clearSandboxRect(x1, y1, x2, y2) {
    if (this.gameOver || this.phase !== 'PLAYING') return { ok: false, count: 0 };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const cx1 = clamp(Number(x1) || 0, 0, this.mapWidth);
    const cy1 = clamp(Number(y1) || 0, 0, this.mapHeight);
    const cx2 = clamp(Number(x2) || 0, 0, this.mapWidth);
    const cy2 = clamp(Number(y2) || 0, 0, this.mapHeight);

    let minX = Math.min(cx1, cx2);
    let maxX = Math.max(cx1, cx2);
    let minY = Math.min(cy1, cy2);
    let maxY = Math.max(cy1, cy2);

    if (maxX - minX < 6 && maxY - minY < 6) {
      const pad = GAME_CONFIG.SOLDIER_RADIUS * 2;
      minX -= pad;
      maxX += pad;
      minY -= pad;
      maxY += pad;
    }

    const toRemove = [];
    for (const s of this.soldiers.values()) {
      const r = s.radius || GAME_CONFIG.SOLDIER_RADIUS;
      if (s.x >= minX - r && s.x <= maxX + r && s.y >= minY - r && s.y <= maxY + r) {
        toRemove.push(s);
      }
    }

    if (toRemove.length === 0) return { ok: true, count: 0 };

    const affectedFactions = new Set();
    for (const s of toRemove) {
      affectedFactions.add(s.factionId);
      this.destroySoldier(s);
    }
    this.recalculateFactionCounts();
    for (const fId of affectedFactions) {
      this.updateFactionProduction(fId);
    }
    this.logEvent('SANDBOX_CLEAR_SOLDIERS', { count: toRemove.length });
    return { ok: true, count: toRemove.length };
  }

  getRingSlotWorldPos(base, ringIdx, slotIdx) {
    const ringCounts = GAME_CONFIG.LEVELS[base.level].rings;
    const count = ringCounts[ringIdx] || 1;
    const radius = getNormalRingRadius(base.level, ringIdx);
    const angle = (2 * Math.PI * slotIdx) / count + ringIdx * 0.28;
    return {
      x: base.x + Math.cos(angle) * radius,
      y: base.y + Math.sin(angle) * radius,
      angle,
    };
  }

  getOuterRingWorldPos(base, angle) {
    const radius = getOuterRingRadius(base.level);
    return {
      x: base.x + Math.cos(angle) * radius,
      y: base.y + Math.sin(angle) * radius,
    };
  }

  getBaseGarrisonCount(base, excludeNonCapacity = false) {
    let count = 0;
    for (const ring of base.ringSlots) {
      for (const sId of ring) {
        if (sId !== null) {
          const s = this.soldiers.get(sId);
          if (s && (!excludeNonCapacity || !s.ignoreBaseCapacity)) count++;
        }
      }
    }
    for (const entry of base.outerRing) {
      const s = this.soldiers.get(entry.soldierId);
      if (s && (!excludeNonCapacity || !s.ignoreBaseCapacity)) count++;
    }
    return count;
  }

  /**
   * Spawns a new soldier at the base's center (or directly on its ring slot if placeAtSlot=true)
   * and registers it in the base's concentric formation.
   */
  spawnGarrisonSoldier(base, placeAtSlot = false, ignoreBaseCapacity = false) {
    if (!base.ownerId) return null;
    const faction = this.factions.get(base.ownerId);
    if (!faction || faction.eliminated) return null;

    const soldier = this.addSoldier({
      factionId: base.ownerId,
      x: base.x,
      y: base.y,
      state: faction.online ? 'IDLE' : 'FROZEN',
      command: { type: 'NONE' },
      garrison: null,
      ignoreBaseCapacity,
    });
    if (!soldier) return null;

    this.assignSoldierToBaseGarrison(soldier, base);

    if (placeAtSlot && soldier.garrison) {
      const pos = this.getSoldierGarrisonTargetPos(soldier, base);
      soldier.x = pos.x;
      soldier.y = pos.y;
    }

    this.updateFactionProduction(base.ownerId);
    return soldier;
  }

  getSoldierGarrisonTargetPos(soldier, base) {
    if (!soldier.garrison) return { x: soldier.x, y: soldier.y };
    if (soldier.garrison.zone === 'INNER') {
      return this.getRingSlotWorldPos(base, soldier.garrison.ringIdx, soldier.garrison.slotIdx);
    }
    return this.getOuterRingWorldPos(base, soldier.garrison.angle);
  }

  assignSoldierToBaseGarrison(soldier, base) {
    // Inner ring priority: scan rings 0 .. L-1 for the closest open slot
    const sAngle = Math.atan2(soldier.y - base.y, soldier.x - base.x);
    for (let r = 0; r < base.ringSlots.length; r++) {
      const ring = base.ringSlots[r];
      let bestSlot = -1;
      let bestAngleDiff = Infinity;
      for (let idx = 0; idx < ring.length; idx++) {
        if (ring[idx] === null || !this.soldiers.has(ring[idx])) {
          const slotAngle = (2 * Math.PI * idx) / ring.length + r * 0.28;
          let diff = Math.abs(Math.atan2(Math.sin(sAngle - slotAngle), Math.cos(sAngle - slotAngle)));
          if (diff < bestAngleDiff) {
            bestAngleDiff = diff;
            bestSlot = idx;
          }
        }
      }
      if (bestSlot !== -1) {
        ring[bestSlot] = soldier.id;
        soldier.garrison = {
          baseId: base.id,
          zone: 'INNER',
          ringIdx: r,
          slotIdx: bestSlot,
        };
        return;
      }
    }

    // All normal concentric rings are full -> enter the single extra outer ring at random angle
    const angle = this.rng.next() * Math.PI * 2;
    base.outerRing.push({ soldierId: soldier.id, angle });
    soldier.garrison = {
      baseId: base.id,
      zone: 'OUTER',
      angle,
    };
  }

  removeSoldierFromGarrison(soldier, skipRebalance = false) {
    if (!soldier.garrison) return;
    const base = this.bases.get(soldier.garrison.baseId);
    const oldGarrison = soldier.garrison;
    soldier.garrison = null;
    if (!base) return;

    if (oldGarrison.zone === 'INNER') {
      const ring = base.ringSlots[oldGarrison.ringIdx];
      if (ring && ring[oldGarrison.slotIdx] === soldier.id) {
        ring[oldGarrison.slotIdx] = null;
      }
    } else {
      base.outerRing = base.outerRing.filter((e) => e.soldierId !== soldier.id);
    }

    if (!skipRebalance) {
      this.rebalanceBaseGarrison(base, false);
      if (base.ownerId) {
        this.updateFactionProduction(base.ownerId);
      }
    }
  }

  /**
   * Ensures inner concentric rings are always filled first (Rule 7.3 & 2.9).
   * - If forceRebuild=true (e.g. after base upgrade), rebuilds all concentric ring assignments
   *   for the new level while expanding existing soldiers radially outward without changing count/faction.
   * - If forceRebuild=false, pulls outer-ring (and higher normal-ring) soldiers inward to fill
   *   any vacant inner-ring slots smoothly.
   */
  rebalanceBaseGarrison(base, forceRebuild = false) {
    if (!base.ownerId) {
      for (const ring of base.ringSlots) ring.fill(null);
      base.outerRing = [];
      return;
    }

    if (forceRebuild) {
      // Collect all living garrisoned soldiers belonging to base.ownerId
      const garrisonSoldiers = [];
      for (const s of this.soldiers.values()) {
        if (s.garrison && s.garrison.baseId === base.id) {
          if (s.factionId === base.ownerId) {
            garrisonSoldiers.push(s);
          } else {
            s.garrison = null;
          }
        }
      }

      // Sort by current distance from base center so inner soldiers take inner rings
      garrisonSoldiers.sort((a, b) => {
        const da = (a.x - base.x) ** 2 + (a.y - base.y) ** 2;
        const db = (b.x - base.x) ** 2 + (b.y - base.y) ** 2;
        return da - db;
      });

      base.ringSlots = this.createEmptyRings(base.level);
      base.outerRing = [];

      for (const s of garrisonSoldiers) {
        s.garrison = null;
        this.assignSoldierToBaseGarrison(s, base);
      }
      return;
    }

    // Clean any stale dead references first
    for (let r = 0; r < base.ringSlots.length; r++) {
      const ring = base.ringSlots[r];
      for (let i = 0; i < ring.length; i++) {
        const sId = ring[i];
        if (sId !== null) {
          const s = this.soldiers.get(sId);
          if (!s || s.factionId !== base.ownerId || !s.garrison || s.garrison.baseId !== base.id) {
            ring[i] = null;
          }
        }
      }
    }
    base.outerRing = base.outerRing.filter((entry) => {
      const s = this.soldiers.get(entry.soldierId);
      return s && s.factionId === base.ownerId && s.garrison && s.garrison.baseId === base.id;
    });

    // Fill any empty inner-ring slots by pulling first from outerRing, then from outermost normal rings
    for (let r = 0; r < base.ringSlots.length; r++) {
      const ring = base.ringSlots[r];
      for (let slotIdx = 0; slotIdx < ring.length; slotIdx++) {
        if (ring[slotIdx] !== null) continue;

        const targetAngle = (2 * Math.PI * slotIdx) / ring.length + r * 0.28;
        let candidateSoldier = null;

        if (base.outerRing.length > 0) {
          // Pick angularly closest soldier from outerRing
          let bestIdx = 0;
          let bestDiff = Infinity;
          for (let j = 0; j < base.outerRing.length; j++) {
            const s = this.soldiers.get(base.outerRing[j].soldierId);
            const sAngle = Math.atan2(s.y - base.y, s.x - base.x);
            const diff = Math.abs(
              Math.atan2(Math.sin(sAngle - targetAngle), Math.cos(sAngle - targetAngle))
            );
            if (diff < bestDiff) {
              bestDiff = diff;
              bestIdx = j;
            }
          }
          const picked = base.outerRing.splice(bestIdx, 1)[0];
          candidateSoldier = this.soldiers.get(picked.soldierId);
        } else {
          // Otherwise check if any outer normal ring (r2 > r) has a soldier to move inward
          for (let r2 = base.ringSlots.length - 1; r2 > r; r2--) {
            const outerNormal = base.ringSlots[r2];
            let bestSlot2 = -1;
            let bestDiff = Infinity;
            for (let j = 0; j < outerNormal.length; j++) {
              if (outerNormal[j] === null) continue;
              const s = this.soldiers.get(outerNormal[j]);
              const sAngle = Math.atan2(s.y - base.y, s.x - base.x);
              const diff = Math.abs(
                Math.atan2(Math.sin(sAngle - targetAngle), Math.cos(sAngle - targetAngle))
              );
              if (diff < bestDiff) {
                bestDiff = diff;
                bestSlot2 = j;
              }
            }
            if (bestSlot2 !== -1) {
              candidateSoldier = this.soldiers.get(outerNormal[bestSlot2]);
              outerNormal[bestSlot2] = null;
              break;
            }
          }
        }

        if (candidateSoldier) {
          ring[slotIdx] = candidateSoldier.id;
          candidateSoldier.garrison = {
            baseId: base.id,
            zone: 'INNER',
            ringIdx: r,
            slotIdx,
          };
        }
      }
    }
  }

  getActivePlayerCount() {
    // Spec 8.3: P is the player count in the game (using initial or remaining players;
    // keeping K(P) consistent across the match or alive players). Let's use initialPlayerCount.
    return this.initialPlayerCount || Math.max(2, this.factions.size);
  }

  recalculateFactionCounts() {
    for (const f of this.factions.values()) {
      f.baseCount = 0;
      f.soldierCount = 0;
    }
    for (const b of this.bases.values()) {
      if (b.ownerId && this.factions.has(b.ownerId)) {
        this.factions.get(b.ownerId).baseCount++;
      }
    }
    for (const s of this.soldiers.values()) {
      if (this.factions.has(s.factionId)) {
        this.factions.get(s.factionId).soldierCount++;
      }
    }
    const kP = getFactionCapMultiplier(this.getActivePlayerCount());
    for (const f of this.factions.values()) {
      if (f.baseCount > f.maxBaseCount) {
        f.maxBaseCount = f.baseCount;
      }
      f.populationCap = f.baseCount * kP;
    }
  }

  canBaseProduce(base) {
    if (!base.ownerId) return false; // Neutral gray bases never produce
    const faction = this.factions.get(base.ownerId);
    if (!faction || faction.eliminated || !faction.online) return false;
    if (faction.soldierCount >= faction.populationCap) return false;

    const baseCap = GAME_CONFIG.LEVELS[base.level].capacity;
    const garrisonCount = this.getBaseGarrisonCount(base, true);
    const hasRegularOuter = base.outerRing.some((e) => {
      const s = this.soldiers.get(e.soldierId);
      return s && !s.ignoreBaseCapacity;
    });
    if (garrisonCount >= baseCap || hasRegularOuter) return false;

    return true;
  }

  updateFactionProduction(factionId) {
    if (!factionId) return;
    this.recalculateFactionCounts();
    for (const base of this.bases.values()) {
      if (base.ownerId !== factionId) continue;
      if (this.canBaseProduce(base)) {
        base.isProducing = true;
      } else {
        // Rule A3: Reset production timer to 0 whenever production stops/freezes
        base.isProducing = false;
        base.productionTimer = 0;
      }
    }
  }

  recalculateAllFactions() {
    this.recalculateFactionCounts();
    for (const base of this.bases.values()) {
      if (this.canBaseProduce(base)) {
        base.isProducing = true;
      } else {
        base.isProducing = false;
        base.productionTimer = 0;
      }
    }
  }

  /**
   * Circular selection helper (Rule C3):
   * Diameter is the segment between (x1, y1) and (x2, y2).
   * Note: Selecting soldiers NEVER modifies their state, command, or formation (Rule 4.2).
   */
  selectSoldiersInDiameterCircle(factionId, x1, y1, x2, y2) {
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated || !faction.online) return [];

    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const radius = Math.hypot(x2 - x1, y2 - y1) / 2;
    const selected = [];

    for (const s of this.soldiers.values()) {
      if (s.factionId !== factionId || s.state === 'FROZEN') continue;
      const d = Math.hypot(s.x - cx, s.y - cy);
      if (d <= radius + s.radius * 0.35) {
        selected.push(s.id);
      }
    }
    return selected;
  }

  /**
   * Player command dispatch:
   * - target: { type: 'BASE', baseId } OR { type: 'POS', x, y }
   * Immediately replaces previous command on each valid soldier (Rule 4.3 & 5.3).
   */
  issueCommand(factionId, soldierIds, target) {
    if (this.gameOver || this.phase === 'CARD_DRAFT') return 0;
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated || !faction.online) return 0;
    if (!Array.isArray(soldierIds) || soldierIds.length === 0 || !target) return 0;

    const validSoldiers = [];
    const seen = new Set();
    for (const id of soldierIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const s = this.soldiers.get(id);
      if (s && s.factionId === factionId && s.state !== 'FROZEN') {
        validSoldiers.push(s);
      }
    }
    if (validSoldiers.length === 0) return 0;

    const touchedBases = new Set();
    const orderSeq = ++this.commandSeq;

    if (target.type === 'BASE') {
      const targetBase = this.bases.get(target.baseId);
      if (!targetBase) return 0;

      for (const s of validSoldiers) {
        if (s.garrison) {
          touchedBases.add(s.garrison.baseId);
          this.removeSoldierFromGarrison(s, true);
        }
        s.autoTarget = null;
        s.state = 'MOVING';
        s.command = {
          type: 'MOVE_TO_BASE',
          targetBaseId: targetBase.id,
          orderSeq,
        };
      }
    } else if (target.type === 'POS') {
      const tx = Math.max(
        GAME_CONFIG.SOLDIER_RADIUS,
        Math.min(this.mapWidth - GAME_CONFIG.SOLDIER_RADIUS, Number(target.x) || 0)
      );
      const ty = Math.max(
        GAME_CONFIG.SOLDIER_RADIUS,
        Math.min(this.mapHeight - GAME_CONFIG.SOLDIER_RADIUS, Number(target.y) || 0)
      );

      // Compute square formation slots centered on (tx, ty) for this dispatch batch (Rule 5.2)
      const n = validSoldiers.length;
      const cols = Math.ceil(Math.sqrt(n));
      const rows = Math.ceil(n / cols);
      const spacing = GAME_CONFIG.SQUARE_FORMATION_SPACING;

      // Sort soldiers stably by Y then X so assignment into grid rows avoids tangled paths
      validSoldiers.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));

      const slots = [];
      let idx = 0;
      for (let r = 0; r < rows && idx < n; r++) {
        const colsInRow = Math.min(cols, n - idx);
        const yOffset = (r - (rows - 1) / 2) * spacing;
        for (let c = 0; c < colsInRow && idx < n; c++) {
          const xOffset = (c - (colsInRow - 1) / 2) * spacing;
          const sx = Math.max(
            GAME_CONFIG.SOLDIER_RADIUS,
            Math.min(this.mapWidth - GAME_CONFIG.SOLDIER_RADIUS, tx + xOffset)
          );
          const sy = Math.max(
            GAME_CONFIG.SOLDIER_RADIUS,
            Math.min(this.mapHeight - GAME_CONFIG.SOLDIER_RADIUS, ty + yOffset)
          );
          slots.push({ sx, sy });
          idx++;
        }
      }

      for (let i = 0; i < validSoldiers.length; i++) {
        const s = validSoldiers[i];
        if (s.garrison) {
          touchedBases.add(s.garrison.baseId);
          this.removeSoldierFromGarrison(s, true);
        }
        s.autoTarget = null;
        s.state = 'MOVING';
        s.command = {
          type: 'MOVE_TO_POS',
          targetX: tx,
          targetY: ty,
          slotX: slots[i].sx,
          slotY: slots[i].sy,
        };
      }
    } else {
      return 0;
    }

    // Rebalance any bases whose concentric rings lost dispatched soldiers
    for (const bId of touchedBases) {
      const b = this.bases.get(bId);
      if (b) this.rebalanceBaseGarrison(b, false);
    }
    this.updateFactionProduction(factionId);

    this.logEvent('COMMAND', {
      factionId,
      count: validSoldiers.length,
      targetType: target.type,
      targetBaseId: target.baseId,
    });

    return validSoldiers.length;
  }

  /**
   * Player disconnect -> freezes bases and soldiers without eliminating or turning gray (Section 9).
   */
  setFactionOffline(factionId) {
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated || !faction.online) return false;

    faction.online = false;

    for (const b of this.bases.values()) {
      if (b.ownerId === factionId) {
        b.isProducing = false;
        b.productionTimer = 0;
      }
    }

    for (const s of this.soldiers.values()) {
      if (s.factionId === factionId) {
        s.state = 'FROZEN';
        s.command = { type: 'NONE' };
        s.autoTarget = null;
      }
    }

    this.logEvent('PLAYER_OFFLINE', { factionId });
    return true;
  }

  /**
   * Player reconnect -> authenticates token, checks elimination, and unfreezes to IDLE (Section 9.3, 9.4 & Rule D3).
   */
  reconnectFaction(factionId, token) {
    const faction = this.factions.get(factionId);
    if (!faction) return { ok: false, reason: 'INVALID_FACTION' };
    if (token !== faction.reconnectToken) {
      return { ok: false, reason: 'UNAUTHORIZED' };
    }
    if (faction.eliminated) {
      return { ok: false, reason: 'ELIMINATED' };
    }
    if (faction.online) {
      return { ok: true, status: 'ALREADY_ONLINE' };
    }

    faction.online = true;

    // Soldiers do NOT resume pre-disconnect commands; they enter IDLE and restart nearby detection
    for (const s of this.soldiers.values()) {
      if (s.factionId === factionId) {
        s.state = 'IDLE';
        s.command = { type: 'NONE' };
        s.autoTarget = null;
      }
    }

    for (const b of this.bases.values()) {
      if (b.ownerId === factionId) {
        this.rebalanceBaseGarrison(b, false);
      }
    }
    this.updateFactionProduction(factionId);

    this.logEvent('PLAYER_RECONNECT', { factionId });
    return { ok: true, status: 'UNFROZEN' };
  }

  getBaseGrid() {
    if (!this._baseGridDirty && this._baseGrid) {
      return this._baseGrid;
    }
    const cellSize = 128;
    const cols = Math.max(1, Math.ceil((this.mapWidth || 1200) / cellSize));
    const rows = Math.max(1, Math.ceil((this.mapHeight || 900) / cellSize));
    const cells = new Array(cols * rows);
    let maxBaseRadius = GAME_CONFIG.LEVELS[1].radius;
    const baseList = [];
    for (const b of this.bases.values()) {
      baseList.push(b);
      const r = getBaseEffectiveRadius(b);
      b._effRadius = r;
      if (r > maxBaseRadius) maxBaseRadius = r;
      const cx = Math.max(0, Math.min(cols - 1, (b.x / cellSize) | 0));
      const cy = Math.max(0, Math.min(rows - 1, (b.y / cellSize) | 0));
      const idx = cy * cols + cx;
      if (!cells[idx]) cells[idx] = [b];
      else cells[idx].push(b);
    }
    this._baseGrid = { cells, cols, rows, cellSize, baseList, maxBaseRadius };
    this._baseGridDirty = false;
    return this._baseGrid;
  }

  buildSoldierGrid(soldierList, cellSize, scratch = null) {
    const cols = Math.max(1, Math.ceil(this.mapWidth / cellSize));
    const rows = Math.max(1, Math.ceil(this.mapHeight / cellSize));
    const total = cols * rows;
    let cells;
    let usedBuckets = null;
    let pool = null;

    if (scratch) {
      if (!scratch.cells || scratch.cells.length !== total) {
        scratch.cells = new Array(total);
        scratch.usedBuckets = [];
        scratch.bucketPool = [];
      } else {
        for (let i = 0; i < scratch.usedBuckets.length; i++) {
          const bIdx = scratch.usedBuckets[i];
          const b = scratch.cells[bIdx];
          b.length = 0;
          scratch.bucketPool.push(b);
          scratch.cells[bIdx] = undefined;
        }
        scratch.usedBuckets.length = 0;
      }
      cells = scratch.cells;
      usedBuckets = scratch.usedBuckets;
      pool = scratch.bucketPool;
    } else {
      cells = new Array(total);
    }

    for (let i = 0; i < soldierList.length; i++) {
      const s = soldierList[i];
      s._gridIdx = i;
      const cx = Math.max(0, Math.min(cols - 1, (s.x / cellSize) | 0));
      const cy = Math.max(0, Math.min(rows - 1, (s.y / cellSize) | 0));
      const idx = cy * cols + cx;
      let bucket = cells[idx];
      if (!bucket) {
        bucket = pool && pool.length > 0 ? pool.pop() : [];
        cells[idx] = bucket;
        if (usedBuckets) usedBuckets.push(idx);
      }
      bucket.push(s);
    }
    return { cells, cols, rows, cellSize };
  }

  /**
   * Finds nearest enemy target (enemy soldier, enemy base, or neutral base) within AUTO_ATTACK_RANGE.
   * Does not prioritize soldiers vs bases; strictly selects closest surface distance (Section 6.3).
   */
  findNearestAutoAttackTarget(soldier, grid = null, baseGrid = null) {
    let bestTarget = null;
    let bestSurfaceDist = GAME_CONFIG.AUTO_ATTACK_RANGE;
    const sr = soldier.radius;
    const maxCenterDist = GAME_CONFIG.AUTO_ATTACK_RANGE + sr + GAME_CONFIG.SOLDIER_RADIUS;
    const maxCenterDistSq = maxCenterDist * maxCenterDist;

    if (grid) {
      const { cells, cols, rows, cellSize } = grid;
      const scx = Math.max(0, Math.min(cols - 1, (soldier.x / cellSize) | 0));
      const scy = Math.max(0, Math.min(rows - 1, (soldier.y / cellSize) | 0));
      const minX = Math.max(0, scx - 1);
      const maxX = Math.min(cols - 1, scx + 1);
      const minY = Math.max(0, scy - 1);
      const maxY = Math.min(rows - 1, scy + 1);

      for (let cy = minY; cy <= maxY; cy++) {
        const rowOffset = cy * cols;
        for (let cx = minX; cx <= maxX; cx++) {
          const bucket = cells[rowOffset + cx];
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const other = bucket[i];
            if (other.factionId === soldier.factionId) continue;
            const dx = other.x - soldier.x;
            const dy = other.y - soldier.y;
            const dSq = dx * dx + dy * dy;
            if (dSq > maxCenterDistSq) continue;
            const sumR = sr + other.radius;
            const cutoff = bestSurfaceDist + sumR;
            if (dSq > cutoff * cutoff) continue;
            const surfaceDist = Math.sqrt(dSq) - sumR;
            if (surfaceDist <= bestSurfaceDist) {
              bestSurfaceDist = surfaceDist;
              bestTarget = { kind: 'SOLDIER', id: other.id, x: other.x, y: other.y };
            }
          }
        }
      }
    } else {
      for (const other of this.soldiers.values()) {
        if (other.factionId === soldier.factionId) continue;
        const dx = other.x - soldier.x;
        const dy = other.y - soldier.y;
        const dSq = dx * dx + dy * dy;
        if (dSq > maxCenterDistSq) continue;
        const sumR = sr + other.radius;
        const cutoff = bestSurfaceDist + sumR;
        if (dSq > cutoff * cutoff) continue;
        const surfaceDist = Math.sqrt(dSq) - sumR;
        if (surfaceDist <= bestSurfaceDist) {
          bestSurfaceDist = surfaceDist;
          bestTarget = { kind: 'SOLDIER', id: other.id, x: other.x, y: other.y };
        }
      }
    }

    const bGrid = baseGrid || this.getBaseGrid();
    const bCells = bGrid.cells;
    const bCols = bGrid.cols;
    const bRows = bGrid.rows;
    const bCellSize = bGrid.cellSize;
    const searchReach = bestSurfaceDist + sr + bGrid.maxBaseRadius;
    const bMinX = Math.max(0, ((soldier.x - searchReach) / bCellSize) | 0);
    const bMaxX = Math.min(bCols - 1, ((soldier.x + searchReach) / bCellSize) | 0);
    const bMinY = Math.max(0, ((soldier.y - searchReach) / bCellSize) | 0);
    const bMaxY = Math.min(bRows - 1, ((soldier.y + searchReach) / bCellSize) | 0);

    for (let cy = bMinY; cy <= bMaxY; cy++) {
      const rowOffset = cy * bCols;
      for (let cx = bMinX; cx <= bMaxX; cx++) {
        const bucket = bCells[rowOffset + cx];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const base = bucket[i];
          if (base.ownerId === soldier.factionId) continue;
          const bRad = base._effRadius ?? getBaseEffectiveRadius(base);
          const dx = base.x - soldier.x;
          const dy = base.y - soldier.y;
          const sumR = sr + bRad;
          const cutoff = bestSurfaceDist + sumR;
          const dSq = dx * dx + dy * dy;
          if (dSq > cutoff * cutoff) continue;
          const surfaceDist = Math.sqrt(dSq) - sumR;
          if (surfaceDist <= bestSurfaceDist) {
            bestSurfaceDist = surfaceDist;
            bestTarget = { kind: 'BASE', id: base.id, x: base.x, y: base.y };
          }
        }
      }
    }

    return bestTarget;
  }

  movePointTowards(x, y, tx, ty, maxStep) {
    const dx = tx - x;
    const dy = ty - y;
    const dist = Math.hypot(dx, dy);
    if (dist <= maxStep || dist < 1e-6) {
      return { x: tx, y: ty, arrived: true };
    }
    return {
      x: x + (dx / dist) * maxStep,
      y: y + (dy / dist) * maxStep,
      arrived: false,
    };
  }

  clampToMap(soldier) {
    const r = soldier.radius;
    if (soldier.x < r) soldier.x = r;
    else if (soldier.x > this.mapWidth - r) soldier.x = this.mapWidth - r;
    if (soldier.y < r) soldier.y = r;
    else if (soldier.y > this.mapHeight - r) soldier.y = this.mapHeight - r;
  }

  /**
   * Advances the authoritative simulation by dt seconds.
   */
  step(dt = 1 / GAME_CONFIG.TICK_RATE) {
    if (this.gameOver || this.phase === 'CARD_DRAFT') return;
    this.tick++;
    this.time += dt;

    // Update cached base effective radii & maxBaseRadius once per tick for O(1) lookup
    const baseGrid = this.getBaseGrid();
    const baseList = baseGrid.baseList;
    const nBases = baseList.length;
    let maxBaseRadius = GAME_CONFIG.LEVELS[1].radius;
    for (let k = 0; k < nBases; k++) {
      const b = baseList[k];
      const r = getBaseEffectiveRadius(b);
      b._effRadius = r;
      if (r > maxBaseRadius) maxBaseRadius = r;
    }
    baseGrid.maxBaseRadius = maxBaseRadius;

    // Precompute active online slow towers & optional slow-tower spatial grid once per tick
    const activeSlow = [];
    let maxSlowRange = 0;
    for (const t of this.towers.values()) {
      if (t.type !== 'SLOW') continue;
      const owner = this.factions.get(t.ownerId);
      if (!owner || owner.eliminated || !owner.online) continue;
      const base = this.bases.get(t.baseId);
      if (!base || base.ownerId !== t.ownerId) continue;
      const range = (base._effRadius ?? getBaseEffectiveRadius(base)) * GAME_CONFIG.SLOW_TOWER_RADIUS_MULT;
      if (range > maxSlowRange) maxSlowRange = range;
      activeSlow.push({
        ownerId: t.ownerId,
        x: base.x,
        y: base.y,
        range,
      });
    }
    this._activeSlowTowers = activeSlow;
    if (activeSlow.length > 2) {
      const sGrid = this.buildSoldierGrid(activeSlow, 128, this._slowGridScratch);
      sGrid.maxRange = maxSlowRange;
      this._slowGrid = sGrid;
    } else {
      this._slowGrid = null;
    }

    // Pre-move spatial grid for O(N) auto-attack target lookup
    const preMoveList = Array.from(this.soldiers.values());
    const preMoveGrid =
      preMoveList.length > 16 ? this.buildSoldierGrid(preMoveList, 64, this._preGridScratch) : null;

    // -------------------------------------------------------------------------
    // 1. Update soldier movement & idle auto-attack targeting
    // -------------------------------------------------------------------------
    for (let i = 0; i < preMoveList.length; i++) {
      const s = preMoveList[i];
      const faction = this.factions.get(s.factionId);
      if (!faction || faction.eliminated) continue;
      if (!faction.online || s.state === 'FROZEN') {
        s.state = 'FROZEN';
        continue;
      }

      const maxStep = getSoldierMoveSpeed(this, s) * dt;

      if (s.command.type === 'MOVE_TO_BASE') {
        const targetBase = this.bases.get(s.command.targetBaseId);
        if (!targetBase) {
          s.command = { type: 'NONE' };
          s.state = 'IDLE';
        } else {
          s.state = 'MOVING';
          const moved = this.movePointTowards(s.x, s.y, targetBase.x, targetBase.y, maxStep);
          s.x = moved.x;
          s.y = moved.y;
        }
      } else if (s.command.type === 'MOVE_TO_POS') {
        s.state = 'MOVING';
        const moved = this.movePointTowards(s.x, s.y, s.command.slotX, s.command.slotY, maxStep);
        s.x = moved.x;
        s.y = moved.y;
        if (moved.arrived) {
          // Arrived at square formation slot -> enter IDLE state (Rule 5.2 & 6.4)
          s.command = { type: 'NONE' };
          s.state = 'IDLE';
        }
      } else {
        // IDLE or AUTO_ATTACK (no active player command)
        const target = this.findNearestAutoAttackTarget(s, preMoveGrid, baseGrid);
        if (target) {
          // Rule A2: Stepping out for auto-attack permanently detaches from base garrison
          if (s.garrison) {
            this.removeSoldierFromGarrison(s, false);
          }
          s.state = 'AUTO_ATTACK';
          s.autoTarget = { kind: target.kind, id: target.id };
          const moved = this.movePointTowards(s.x, s.y, target.x, target.y, maxStep);
          s.x = moved.x;
          s.y = moved.y;
        } else {
          if (s.state === 'AUTO_ATTACK') {
            // Rule A2: Target gone & no other target in range -> stop in place and IDLE
            s.state = 'IDLE';
            s.autoTarget = null;
          } else {
            s.state = 'IDLE';
          }

          // Rule B2: If still attached to a base garrison, slide smoothly toward assigned ring slot
          // while remaining in IDLE state (so auto-attack remains active during slot adjustments).
          if (s.garrison) {
            const gBase = this.bases.get(s.garrison.baseId);
            if (!gBase || gBase.ownerId !== s.factionId) {
              s.garrison = null;
            } else {
              const slotPos = this.getSoldierGarrisonTargetPos(s, gBase);
              const moved = this.movePointTowards(s.x, s.y, slotPos.x, slotPos.y, maxStep);
              s.x = moved.x;
              s.y = moved.y;
            }
          }
        }
      }

      this.clampToMap(s);
    }

    // -------------------------------------------------------------------------
    // 2. Gather ALL simultaneous candidate events occurring at this tick
    // -------------------------------------------------------------------------
    const candidateEvents = [];

    // 2a. Base production timers (reconcile counts periodically every 300 ticks / 5s or if dirty)
    if (this._countsDirty || this.tick % 300 === 0) {
      this.recalculateFactionCounts();
    }
    for (let k = 0; k < nBases; k++) {
      const base = baseList[k];
      if (this.canBaseProduce(base)) {
        base.isProducing = true;
        base.productionTimer += dt;
        const interval = this.getBaseProdInterval(base.level, base.ownerId);
        if (base.productionTimer >= interval - 1e-9) {
          candidateEvents.push({
            type: 'PRODUCE',
            baseId: base.id,
            expectedOwnerId: base.ownerId,
          });
        }
      } else {
        base.isProducing = false;
        base.productionTimer = 0;
      }
    }

    // 2b. Enemy soldier-soldier collisions (Spatial Grid O(N))
    const soldierList = preMoveList;
    const nSoldiers = soldierList.length;
    let postMoveColGrid = null;
    if (nSoldiers > 16) {
      postMoveColGrid = this.buildSoldierGrid(soldierList, 32, this._postGridScratch);
      const { cells, cols, rows, cellSize } = postMoveColGrid;
      for (let i = 0; i < nSoldiers; i++) {
        const s1 = soldierList[i];
        const scx = Math.max(0, Math.min(cols - 1, (s1.x / cellSize) | 0));
        const scy = Math.max(0, Math.min(rows - 1, (s1.y / cellSize) | 0));
        const minX = Math.max(0, scx - 1);
        const maxX = Math.min(cols - 1, scx + 1);
        const minY = Math.max(0, scy - 1);
        const maxY = Math.min(rows - 1, scy + 1);
        for (let cy = minY; cy <= maxY; cy++) {
          const rowOffset = cy * cols;
          for (let cx = minX; cx <= maxX; cx++) {
            const bucket = cells[rowOffset + cx];
            if (!bucket) continue;
            for (let bIdx = 0; bIdx < bucket.length; bIdx++) {
              const s2 = bucket[bIdx];
              if (s2._gridIdx <= i) continue;
              if (s1.factionId === s2.factionId) continue;
              const dx = s1.x - s2.x;
              const dy = s1.y - s2.y;
              const hitDist = s1.radius + s2.radius;
              if (dx * dx + dy * dy <= hitDist * hitDist) {
                candidateEvents.push({
                  type: 'SOLDIER_COLLISION',
                  s1Id: s1.id,
                  s2Id: s2.id,
                });
              }
            }
          }
        }
      }
    } else {
      for (let i = 0; i < nSoldiers; i++) {
        const s1 = soldierList[i];
        for (let j = i + 1; j < nSoldiers; j++) {
          const s2 = soldierList[j];
          if (s1.factionId === s2.factionId) continue;
          const dx = s1.x - s2.x;
          const dy = s1.y - s2.y;
          const hitDist = s1.radius + s2.radius;
          if (dx * dx + dy * dy <= hitDist * hitDist) {
            candidateEvents.push({
              type: 'SOLDIER_COLLISION',
              s1Id: s1.id,
              s2Id: s2.id,
            });
          }
        }
      }
    }

    // 2c. Soldier-base contacts via Base Spatial Grid O(S * local candidates)
    const bCells = baseGrid.cells;
    const bCols = baseGrid.cols;
    const bRows = baseGrid.rows;
    const bCellSize = baseGrid.cellSize;
    const maxReachPad = GAME_CONFIG.SOLDIER_RADIUS + baseGrid.maxBaseRadius;

    for (let i = 0; i < nSoldiers; i++) {
      const s = soldierList[i];
      if (s.state === 'FROZEN') continue;
      const isMoveToBase = s.command.type === 'MOVE_TO_BASE';
      const targetBaseId = isMoveToBase ? s.command.targetBaseId : null;
      const sFactionId = s.factionId;
      const sx = s.x;
      const sy = s.y;
      const sr = s.radius;

      const minX = Math.max(0, ((sx - maxReachPad) / bCellSize) | 0);
      const maxX = Math.min(bCols - 1, ((sx + maxReachPad) / bCellSize) | 0);
      const minY = Math.max(0, ((sy - maxReachPad) / bCellSize) | 0);
      const maxY = Math.min(bRows - 1, ((sy + maxReachPad) / bCellSize) | 0);

      for (let cy = minY; cy <= maxY; cy++) {
        const rowOff = cy * bCols;
        for (let cx = minX; cx <= maxX; cx++) {
          const bucket = bCells[rowOff + cx];
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const b = bucket[k];
            if (b.ownerId === sFactionId && (!isMoveToBase || targetBaseId !== b.id)) {
              continue;
            }
            const hitDist = sr + b._effRadius;
            const dx = sx - b.x;
            if (dx > hitDist || dx < -hitDist) continue;
            const dy = sy - b.y;
            if (dy > hitDist || dy < -hitDist) continue;

            if (dx * dx + dy * dy <= hitDist * hitDist) {
              candidateEvents.push({
                type: 'BASE_CONTACT',
                soldierId: s.id,
                baseId: b.id,
              });
            }
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // 3. Shuffle simultaneous events with authoritative PRNG & execute one-by-one
    // -------------------------------------------------------------------------
    const preEventSoldierVersion = this._soldierSetVersion;
    if (candidateEvents.length > 1) {
      this.rng.shuffle(candidateEvents);
    }

    for (const ev of candidateEvents) {
      if (this.gameOver) break;
      this.executeCandidateEvent(ev);
    }

    // -------------------------------------------------------------------------
    // 4. Advance interval cards (60s triggers), towers/bullets, and archers/arrows
    // -------------------------------------------------------------------------
    if (!this.gameOver) {
      stepIntervalCards(this, dt);
      let postGrid = null;
      if (this.soldiers.size > 16) {
        if (postMoveColGrid && this._soldierSetVersion === preEventSoldierVersion) {
          postGrid = postMoveColGrid;
        } else {
          postGrid = this.buildSoldierGrid(
            Array.from(this.soldiers.values()),
            32,
            this._postGridScratch
          );
        }
      }
      stepTowersAndBullets(this, dt, postGrid);
      stepArchersAndArrows(this, dt, postGrid);
    }
    this._activeSlowTowers = null;
    this._slowGrid = null;
    this.sampleMatchStats(this.gameOver);
  }

  executeCandidateEvent(ev) {
    if (ev.type === 'PRODUCE') {
      this.executeProduceEvent(ev);
    } else if (ev.type === 'SOLDIER_COLLISION') {
      this.executeSoldierCollisionEvent(ev);
    } else if (ev.type === 'BASE_CONTACT') {
      this.executeBaseContactEvent(ev);
    }
  }

  executeProduceEvent(ev) {
    const base = this.bases.get(ev.baseId);
    if (!base) return;
    // Live state re-validation: did base change owner or lose production eligibility earlier this tick?
    if (base.ownerId !== ev.expectedOwnerId || !this.canBaseProduce(base)) {
      this.logEvent('PRODUCE', { baseId: ev.baseId, expectedOwnerId: ev.expectedOwnerId }, 'INVALIDATED');
      if (!this.canBaseProduce(base)) {
        base.isProducing = false;
        base.productionTimer = 0;
      }
      return;
    }

    const interval = this.getBaseProdInterval(base.level, base.ownerId);
    base.productionTimer = Math.max(0, base.productionTimer - interval);

    const spawned = this.spawnGarrisonSoldier(base, false);
    if (spawned) {
      this.logEvent('PRODUCE', {
        baseId: base.id,
        factionId: base.ownerId,
        soldierId: spawned.id,
      });
    }
  }

  executeSoldierCollisionEvent(ev) {
    const s1 = this.soldiers.get(ev.s1Id);
    const s2 = this.soldiers.get(ev.s2Id);
    // Live state re-validation: if either soldier already died or was eliminated earlier this tick, invalidate!
    if (!s1 || !s2) {
      this.logEvent('SOLDIER_COLLISION', { s1Id: ev.s1Id, s2Id: ev.s2Id }, 'INVALIDATED');
      return;
    }
    const f1 = this.factions.get(s1.factionId);
    const f2 = this.factions.get(s2.factionId);
    if (!f1 || f1.eliminated || !f2 || f2.eliminated || s1.factionId === s2.factionId) {
      this.logEvent('SOLDIER_COLLISION', { s1Id: ev.s1Id, s2Id: ev.s2Id }, 'INVALIDATED');
      return;
    }

    // Re-check geometric overlap in case anything shifted
    const hitDist = s1.radius + s2.radius;
    const dx = s1.x - s2.x;
    const dy = s1.y - s2.y;
    if (dx * dx + dy * dy > hitDist * hitDist + 1e-6) {
      this.logEvent('SOLDIER_COLLISION', { s1Id: ev.s1Id, s2Id: ev.s2Id }, 'INVALIDATED');
      return;
    }

    this.destroySoldier(s1);
    this.destroySoldier(s2);
    this.updateFactionProduction(s1.factionId);
    this.updateFactionProduction(s2.factionId);

    this.logEvent('SOLDIER_COLLISION', {
      s1Id: s1.id,
      f1: s1.factionId,
      s2Id: s2.id,
      f2: s2.factionId,
    });
  }

  isBaseShielded(base) {
    return (
      this.phase === 'PLAYING' &&
      this.openingShieldDuration > 0 &&
      this.time <= this.openingShieldDuration &&
      Boolean(base && base.ownerId)
    );
  }

  isBaseScorched(base) {
    return Boolean(
      base && base.scorchedUntil !== undefined && this.time < base.scorchedUntil
    );
  }

  executeBaseContactEvent(ev) {
    const soldier = this.soldiers.get(ev.soldierId);
    const base = this.bases.get(ev.baseId);
    if (!soldier || !base) {
      this.logEvent('BASE_CONTACT', ev, 'INVALIDATED');
      return;
    }

    const sFaction = this.factions.get(soldier.factionId);
    if (!sFaction || sFaction.eliminated || !sFaction.online || soldier.state === 'FROZEN') {
      this.logEvent('BASE_CONTACT', ev, 'INVALIDATED');
      return;
    }

    // Re-verify contact against base's LIVE effective radius (which may have shrunk if upgradeProgress was hit!)
    const bRad = getBaseEffectiveRadius(base);
    const dx = soldier.x - base.x;
    const dy = soldier.y - base.y;
    if (dx * dx + dy * dy > (soldier.radius + bRad) ** 2 + 1e-6) {
      this.logEvent('BASE_CONTACT', ev, 'INVALIDATED');
      return;
    }

    // Re-read base's LIVE ownership!
    if (base.ownerId !== soldier.factionId) {
      // Opening 15s shield or Scorched Earth lock: enemy soldiers die on contact without dealing damage or capturing
      if (this.isBaseShielded(base) || this.isBaseScorched(base)) {
        this.destroySoldier(soldier);
        this.updateFactionProduction(soldier.factionId);
        this.logEvent(this.isBaseScorched(base) ? 'BASE_SCORCHED_BLOCK' : 'BASE_SHIELD_BLOCK', {
          soldierId: soldier.id,
          attacker: soldier.factionId,
          baseId: base.id,
          ownerId: base.ownerId,
        });
        return;
      }

      // -----------------------------------------------------------------------
      // ATTACK on Enemy or Neutral Base (Sections 2.3, 2.4, 2.8)
      // -----------------------------------------------------------------------
      const prevOwnerId = base.ownerId;
      this.destroySoldier(soldier);

      const dmg = GAME_CONFIG.SOLDIER_DAMAGE;
      let captured = false;

      // Card: FIRST_NEUTRAL_INSTANT — first attack on a neutral gray base consumes only 1 soldier to capture immediately
      if (
        prevOwnerId === null &&
        sFaction.cards.includes('FIRST_NEUTRAL_INSTANT') &&
        !sFaction.usedFirstNeutralInstant
      ) {
        sFaction.usedFirstNeutralInstant = true;
        base.upgradeProgress = 0;
        base.hp = 0;
        captured = true;
        this.logEvent('CARD_FIRST_NEUTRAL_INSTANT', {
          factionId: soldier.factionId,
          baseId: base.id,
        });
      } else if (base.upgradeProgress > 0) {
        // Section 2.8: Deduct upgrade progress first! Completed level never drops.
        base.upgradeProgress = Math.max(0, base.upgradeProgress - dmg);
      } else {
        // Upgrade progress is 0 -> deduct HP (or immediately capture if HP was already 0!)
        if (base.hp === 0) {
          captured = true;
        } else {
          base.hp = Math.max(0, base.hp - dmg);
          if (base.hp === 0) {
            captured = true;
          }
        }
      }

      // Enforce invariant: damaged base cannot retain upgradeProgress
      if (base.hp < base.maxHp) {
        base.upgradeProgress = 0;
      }

      // Card: SCORCHED_EARTH — when an owned base hits 0 HP, keep original ownership for 1.5s (10s per-base cooldown)
      if (captured && prevOwnerId && this.factions.has(prevOwnerId)) {
        const ownerFaction = this.factions.get(prevOwnerId);
        if (
          ownerFaction.cards.includes('SCORCHED_EARTH') &&
          this.time - (base.lastScorchedEarthTime ?? -Infinity) >= GAME_CONFIG.SCORCHED_EARTH_COOLDOWN
        ) {
          captured = false;
          base.lastScorchedEarthTime = this.time;
          base.scorchedUntil = this.time + GAME_CONFIG.SCORCHED_EARTH_DURATION;
          this.logEvent('CARD_SCORCHED_EARTH', {
            factionId: prevOwnerId,
            attacker: soldier.factionId,
            baseId: base.id,
            scorchedUntil: base.scorchedUntil,
          });
        }
      }

      if (captured) {
        this.handleBaseCapture(base, prevOwnerId, soldier.factionId);
      }

      this.updateFactionProduction(soldier.factionId);
      this.logEvent('BASE_ATTACK', {
        soldierId: soldier.id,
        attacker: soldier.factionId,
        baseId: base.id,
        prevOwnerId,
        newOwnerId: base.ownerId,
        hp: base.hp,
        upgradeProgress: base.upgradeProgress,
        captured,
      });
    } else {
      // -----------------------------------------------------------------------
      // FRIENDLY Base Contact (Sections 2.6, 2.7, 2.9, 5.1)
      // -----------------------------------------------------------------------
      const isExplicitTarget =
        soldier.command.type === 'MOVE_TO_BASE' && soldier.command.targetBaseId === base.id;
      if (!isExplicitTarget) {
        return;
      }

      // Scorched Earth: even friendly faction cannot repair or upgrade this base for 3s
      if (this.isBaseScorched(base)) {
        soldier.command = { type: 'NONE' };
        soldier.autoTarget = null;
        soldier.state = 'IDLE';
        this.assignSoldierToBaseGarrison(soldier, base);
        this.logEvent('BASE_SCORCHED_BLOCK', {
          soldierId: soldier.id,
          factionId: soldier.factionId,
          baseId: base.id,
          ownerId: base.ownerId,
        });
        return;
      }

      if (base.hp < base.maxHp) {
        // Node 1: REPAIR ONLY (no spillover into upgradeProgress!)
        this.destroySoldier(soldier);
        base.hp = Math.min(base.maxHp, base.hp + GAME_CONFIG.SOLDIER_REPAIR);
        base.upgradeProgress = 0;
        if (base.hp === base.maxHp) {
          base.requireUpgradeOrderAfter = Math.max(
            base.requireUpgradeOrderAfter,
            this.commandSeq
          );
        }
        this.updateFactionProduction(soldier.factionId);

        this.logEvent('BASE_REPAIR', {
          soldierId: soldier.id,
          factionId: soldier.factionId,
          baseId: base.id,
          hp: base.hp,
          maxHp: base.maxHp,
        });
      } else if (
        base.level < base.maxLevel &&
        (soldier.command.orderSeq ?? 0) > base.requireUpgradeOrderAfter
      ) {
        // Node 2: UPGRADE (HP is full, base below its own maxLevel, and assigned after repair/prior-upgrade finished)
        this.destroySoldier(soldier);
        const cost = GAME_CONFIG.LEVELS[base.level].upgradeCost;
        base.upgradeProgress += GAME_CONFIG.SOLDIER_UPGRADE;

        let upgraded = false;
        if (base.upgradeProgress >= cost) {
          base.level += 1;
          if (this.factions.get(base.ownerId)?.stats) this.factions.get(base.ownerId).stats.upgrades++;
          base.maxHp = this.getBaseMaxHp(base.level, base.ownerId);
          base.hp = base.maxHp; // Full HP maintained upon upgrade completion (Section 2.7)
          base.upgradeProgress = 0;
          base.requireUpgradeOrderAfter = Math.max(
            base.requireUpgradeOrderAfter,
            this.commandSeq
          );
          upgraded = true;

          // Section 2.9: Expand & rearrange garrisoned soldiers into new level's concentric rings
          this.rebalanceBaseGarrison(base, true);
          // Tower cards: independent spawn check for this upgraded base
          rollTowersOnBaseUpgrade(this, base);
        }

        this.updateFactionProduction(soldier.factionId);
        this.logEvent('BASE_UPGRADE', {
          soldierId: soldier.id,
          factionId: soldier.factionId,
          baseId: base.id,
          level: base.level,
          maxLevel: base.maxLevel,
          upgradeProgress: base.upgradeProgress,
          upgraded,
        });
      } else {
        // Node 3: Full HP & reached base.maxLevel (or leftover soldiers from a completed repair/upgrade order):
        soldier.command = { type: 'NONE' };
        soldier.autoTarget = null;
        soldier.state = 'IDLE';
        this.assignSoldierToBaseGarrison(soldier, base);
        this.updateFactionProduction(soldier.factionId);

        this.logEvent('BASE_JOIN_RING', {
          soldierId: soldier.id,
          factionId: soldier.factionId,
          baseId: base.id,
          zone: soldier.garrison?.zone,
        });
      }
    }
  }

  handleBaseCapture(base, oldOwnerId, newOwnerId) {
    // Detach any surviving soldiers of oldOwnerId from this base's garrison slots in O(local garrison)
    for (let r = 0; r < base.ringSlots.length; r++) {
      const ring = base.ringSlots[r];
      for (let i = 0; i < ring.length; i++) {
        const sId = ring[i];
        if (sId !== null) {
          const s = this.soldiers.get(sId);
          if (s && s.garrison && s.garrison.baseId === base.id) s.garrison = null;
        }
      }
    }
    for (let i = 0; i < base.outerRing.length; i++) {
      const s = this.soldiers.get(base.outerRing[i].soldierId);
      if (s && s.garrison && s.garrison.baseId === base.id) s.garrison = null;
    }

    // Tower rule: towers are bound to the base and transfer to the new owner on capture
    transferTowersOnBase(this, base.id, newOwnerId);

    base.ownerId = newOwnerId;
    if (oldOwnerId !== newOwnerId) {
      this.matchStats.baseTransfers++;
      const capFaction = this.factions.get(newOwnerId);
      if (capFaction?.stats) {
        capFaction.stats.captures++;
        if (capFaction.stats.firstCaptureTime === null) {
          capFaction.stats.firstCaptureTime = Math.round(this.time * 10) / 10;
        }
        if (this.time <= GAME_CONFIG.OPENING_PHASE_SECONDS) capFaction.stats.openingCaptures++;
      }
      if (!this._countsDirty) {
        const kP = getFactionCapMultiplier(this.getActivePlayerCount());
        if (oldOwnerId && this.factions.has(oldOwnerId)) {
          const of = this.factions.get(oldOwnerId);
          of.baseCount = Math.max(0, of.baseCount - 1);
          of.populationCap = of.baseCount * kP;
        }
        if (capFaction) {
          capFaction.baseCount++;
          if (capFaction.baseCount > capFaction.maxBaseCount) {
            capFaction.maxBaseCount = capFaction.baseCount;
          }
          capFaction.populationCap = capFaction.baseCount * kP;
        }
      }
    }
    base.maxHp = this.getBaseMaxHp(base.level, newOwnerId);
    base.hp = 0; // Section 2.4: Captured base HP stays at 0!
    base.upgradeProgress = 0;
    base.requireUpgradeOrderAfter = 0;
    base.productionTimer = 0; // Section 2.10: Production timer resets under new faction
    base.ringSlots = this.createEmptyRings(base.level);
    base.outerRing = [];

    if (this._countsDirty) {
      this.recalculateFactionCounts();
    }

    // Check if oldOwnerId lost all bases -> eliminate immediately (Sections 1.1 & 10.8)
    if (oldOwnerId && this.factions.has(oldOwnerId)) {
      const oldFaction = this.factions.get(oldOwnerId);
      if (oldFaction.baseCount === 0 && !oldFaction.eliminated) {
        this.eliminateFaction(oldOwnerId, newOwnerId);
      } else {
        this.updateFactionProduction(oldOwnerId);
      }
    }

    // Card: FIRST_CAPTURE_MAX_LEVEL_PLUS_1 — first captured non-friendly base (includes gray neutral & enemy player bases) gets maxLevel + 1
    const newFaction = this.factions.get(newOwnerId);
    if (
      newFaction &&
      !newFaction.eliminated &&
      oldOwnerId !== newOwnerId &&
      newFaction.cards.includes('FIRST_CAPTURE_MAX_LEVEL_PLUS_1') &&
      !newFaction.usedFirstCaptureMaxBoost
    ) {
      newFaction.usedFirstCaptureMaxBoost = true;
      const prevMax = base.maxLevel;
      base.maxLevel = Math.min(GAME_CONFIG.MAX_LEVEL, base.maxLevel + 1);
      this.logEvent('CARD_FIRST_CAPTURE_MAX_LEVEL_BOOST', {
        factionId: newOwnerId,
        baseId: base.id,
        prevOwnerId: oldOwnerId,
        prevMaxLevel: prevMax,
        newMaxLevel: base.maxLevel,
      });
    }

    // Card: CAPTURE_REWARD — summon 5 soldiers in concentric ring (ignore local capacity; ignore cap at spawn)
    // Guarded by per-base cooldown so rapid 0-HP ping-pong flips in one battle cannot farm infinite soldiers
    if (
      newFaction &&
      !newFaction.eliminated &&
      newFaction.cards.includes('CAPTURE_REWARD') &&
      this.time - (base.lastCaptureRewardTime ?? -Infinity) >= GAME_CONFIG.CAPTURE_REWARD_COOLDOWN
    ) {
      base.lastCaptureRewardTime = this.time;
      for (let i = 0; i < 5; i++) {
        this.spawnGarrisonSoldier(base, true, true);
      }
      this.logEvent('CARD_CAPTURE_REWARD', {
        factionId: newOwnerId,
        baseId: base.id,
        count: 5,
      });
    }

    this.updateFactionProduction(newOwnerId);
    this.checkWinCondition();
  }

  eliminateFaction(factionId, byFactionId = null) {
    const faction = this.factions.get(factionId);
    if (!faction || faction.eliminated) return;

    faction.eliminated = true;
    faction.eliminatedAt = this.time;
    if (faction.stats) faction.stats.eliminatedBy = byFactionId;
    if (byFactionId && byFactionId !== factionId) {
      const killer = this.factions.get(byFactionId);
      if (killer && killer.stats) killer.stats.kills++;
    }
    this.matchStats.eliminationOrder.push(factionId);
    this.notices.push({
      id: this.nextNoticeId++,
      t: Math.round(this.time * 10) / 10,
      type: 'ELIMINATION',
      by: byFactionId,
      victim: factionId,
    });
    if (this.notices.length > 20) this.notices.shift();

    // Remove all towers belonging to eliminated faction
    removeTowersOfFaction(this, factionId);

    // Remove any flying arrows belonging to eliminated faction
    for (const [aId, arrow] of this.arrows.entries()) {
      if (arrow.factionId === factionId) {
        this.arrows.delete(aId);
      }
    }

    // Immediately remove all remaining soldiers of the eliminated faction (Section 1.1)
    const toRemove = [];
    for (const s of this.soldiers.values()) {
      if (s.factionId === factionId) {
        toRemove.push(s);
      }
    }
    for (const s of toRemove) {
      this.destroySoldier(s);
    }

    this.recalculateFactionCounts();
    this.logEvent('FACTION_ELIMINATED', {
      factionId,
      eliminatedAt: faction.eliminatedAt,
      removedSoldiers: toRemove.length,
    });
  }

  checkWinCondition() {
    if (this.factions.size < 2) return;
    const aliveFactions = [];
    for (const f of this.factions.values()) {
      if (!f.eliminated) aliveFactions.push(f);
    }
    // Gray neutral bases do NOT block victory when only 1 player faction remains (Section 1.1)
    if (aliveFactions.length === 1) {
      this.gameOver = true;
      this.winnerFactionId = aliveFactions[0].id;
      this.logEvent('GAME_OVER', { winnerFactionId: this.winnerFactionId });
    }
  }

  destroySoldier(soldier) {
    if (soldier.garrison) {
      this.removeSoldierFromGarrison(soldier, false);
    }
    if (this.soldiers.delete(soldier.id)) {
      this._soldierSetVersion++;
      if (!this._countsDirty) {
        const f = this.factions.get(soldier.factionId);
        if (f && f.soldierCount > 0) f.soldierCount--;
      }
    }
  }

  /**
   * Compact snapshot serialization for WebSocket/SSE broadcast & client rendering.
   */
  getSnapshot(options = {}) {
    const includeSoldiers = options.includeSoldiers !== false;
    const factions = [];
    for (const f of this.factions.values()) {
      factions.push({
        id: f.id,
        index: f.index,
        color: f.color,
        isAI: f.isAI,
        userId: f.userId || null,
        displayName: f.displayName || '',
        online: f.online,
        eliminated: f.eliminated,
        eliminatedAt: f.eliminatedAt !== null ? Math.round(f.eliminatedAt * 10) / 10 : null,
        baseCount: f.baseCount,
        maxBaseCount: f.maxBaseCount ?? f.baseCount,
        soldierCount: f.soldierCount,
        populationCap: f.populationCap,
        cards: f.cards,
        draftChoices: f.draftChoices,
        draftPartial: f.draftPartial,
        draftReady: f.draftReady,
        intervalRemaining: Math.max(0, Math.round((GAME_CONFIG.CARD_INTERVAL - f.intervalCardTimer) * 10) / 10),
        burstRemaining: Math.round(f.burstRemaining * 10) / 10,
      });
    }

    const bases = [];
    for (const b of this.bases.values()) {
      bases.push({
        id: b.id,
        x: Math.round(b.x * 10) / 10,
        y: Math.round(b.y * 10) / 10,
        ownerId: b.ownerId,
        level: b.level,
        maxLevel: b.maxLevel,
        hp: b.hp,
        maxHp: b.maxHp,
        upgradeProgress: b.upgradeProgress,
        upgradeCost: b.level < b.maxLevel ? GAME_CONFIG.LEVELS[b.level].upgradeCost : 0,
        effectiveRadius: Math.round(getBaseEffectiveRadius(b) * 100) / 100,
        isProducing: b.isProducing,
        scorched: this.isBaseScorched(b),
      });
    }

    const stateToCode = { IDLE: 0, MOVING: 1, AUTO_ATTACK: 2, FROZEN: 3 };
    let soldiers = null;
    if (includeSoldiers) {
      soldiers = [];
      for (const s of this.soldiers.values()) {
        soldiers.push([
          s.id,
          s.factionId,
          Math.round(s.x * 10) / 10,
          Math.round(s.y * 10) / 10,
          stateToCode[s.state] ?? 0,
          s.isArcher ? 1 : 0,
        ]);
      }
    }

    const towers = [];
    for (const t of this.towers.values()) {
      const b = this.bases.get(t.baseId);
      if (!b) continue;
      const rBase = getBaseEffectiveRadius(b);
      towers.push({
        id: t.id,
        baseId: t.baseId,
        ownerId: t.ownerId,
        type: t.type,
        x: Math.round((b.x + Math.cos(t.angle) * rBase) * 10) / 10,
        y: Math.round((b.y + Math.sin(t.angle) * rBase) * 10) / 10,
        angle: Math.round(t.angle * 100) / 100,
        rBase: Math.round(rBase * 10) / 10,
        burning: t.type === 'FIRE' && t.fireState === 'BURNING',
        fireDir: Math.round(t.fireDir * 100) / 100,
      });
    }

    const bullets = [];
    for (const [bId, b] of this.bullets.entries()) {
      bullets.push([bId, b.factionId, Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10]);
    }

    const arrows = [];
    for (const [aId, a] of this.arrows.entries()) {
      arrows.push([aId, a.factionId, Math.round(a.x * 10) / 10, Math.round(a.y * 10) / 10]);
    }

    const out = {
      tick: this.tick,
      time: Math.round(this.time * 100) / 100,
      phase: this.phase,
      draftRemaining:
        this.draftRemaining !== null ? Math.max(0, Math.ceil(this.draftRemaining)) : null,
      enableCards: this.enableCards,
      mapWidth: this.mapWidth,
      mapHeight: this.mapHeight,
      gameOver: this.gameOver,
      winnerFactionId: this.winnerFactionId,
      factions,
      bases,
      towers,
      bullets,
      arrows,
      shockwavePulses: this.shockwavePulses,
      notices: this.notices.slice(-6),
      summary: this.gameOver ? this.getMatchSummary() : null,
    };
    if (includeSoldiers) out.soldiers = soldiers;
    return out;
  }

  /**
   * Builds a delta snapshot directly against lastSoldierState without allocating tuples for unchanged soldiers.
   */
  getDeltaSnapshot(lastSoldierState, forceFull = false) {
    if (forceFull) {
      const snap = this.getSnapshot({ includeSoldiers: true });
      lastSoldierState.clear();
      for (let i = 0; i < snap.soldiers.length; i++) {
        const s = snap.soldiers[i];
        lastSoldierState.set(s[0], s);
      }
      return snap;
    }

    const snap = this.getSnapshot({ includeSoldiers: false });
    const stateToCode = { IDLE: 0, MOVING: 1, AUTO_ATTACK: 2, FROZEN: 3 };
    const changed = [];

    for (const s of this.soldiers.values()) {
      const rx = Math.round(s.x * 10) / 10;
      const ry = Math.round(s.y * 10) / 10;
      const sc = stateToCode[s.state] ?? 0;
      const isA = s.isArcher ? 1 : 0;
      const prev = lastSoldierState.get(s.id);
      if (
        !prev ||
        Math.abs(rx - prev[2]) > 0.2 ||
        Math.abs(ry - prev[3]) > 0.2 ||
        sc !== prev[4] ||
        isA !== prev[5] ||
        s.factionId !== prev[1]
      ) {
        const tuple = [s.id, s.factionId, rx, ry, sc, isA];
        changed.push(tuple);
        lastSoldierState.set(s.id, tuple);
      }
    }

    const removed = [];
    for (const oldId of lastSoldierState.keys()) {
      if (!this.soldiers.has(oldId)) {
        removed.push(oldId);
        lastSoldierState.delete(oldId);
      }
    }

    snap.soldiersDelta = changed;
    snap.removedSoldiers = removed;
    return snap;
  }
}
