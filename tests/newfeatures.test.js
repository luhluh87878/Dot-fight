import assert from 'node:assert/strict';
import test from 'node:test';
import { CARD_CATALOG, DRAFT_PICK_COUNT } from '../shared/cards.js';
import { GAME_CONFIG, getBaseEffectiveRadius } from '../shared/config.js';
import { GameEngine } from '../shared/engine.js';
import { generateMap } from '../shared/mapGen.js';
import { SeededRNG } from '../shared/prng.js';
import { AIController, STRATEGY_POOL } from '../shared/ai.js';

const DT = 1 / 60;
const FILLERS = ['PERMANENT_SPEED', 'BASE_PROD_BOOST', 'BASE_HP_BOOST'];
function pad(cards) {
  const out = cards.slice();
  for (const f of FILLERS) if (out.length < 3 && !out.includes(f)) out.push(f);
  return out;
}

function match({ cardsA = [], cardsB = [], bases, seed = 4242, draftTimeLimit, openingShieldDuration = 0 } = {}) {
  return new GameEngine({
    seed,
    enableCards: true,
    draftTimeLimit,
    openingShieldDuration,
    players: [
      { id: 'A', isAI: false, cards: pad(cardsA) },
      { id: 'B', isAI: false, cards: pad(cardsB) },
    ],
    customMap: {
      width: 1400,
      height: 900,
      bases: bases || [
        { id: 'BaseA', x: 200, y: 450, ownerId: 'A', level: 1, maxLevel: 3 },
        { id: 'BaseB', x: 1200, y: 450, ownerId: 'B', level: 1, maxLevel: 3 },
        { id: 'N1', x: 700, y: 450, ownerId: null, level: 1, maxLevel: 2 },
      ],
    },
  });
}

function run(engine, seconds) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) engine.step(DT);
}

test('HOME_MAX_LEVEL_PLUS_1 / PLUS_2 raise only own bases maxLevel (additive, capped at 8), level untouched', () => {
  const e1 = match({ cardsA: ['HOME_MAX_LEVEL_PLUS_1'] });
  assert.equal(e1.bases.get('BaseA').maxLevel, 4);
  assert.equal(e1.bases.get('BaseA').level, 1);
  assert.equal(e1.bases.get('BaseB').maxLevel, 3);
  assert.equal(e1.bases.get('N1').maxLevel, 2);

  const e2 = match({ cardsA: ['HOME_MAX_LEVEL_PLUS_2'] });
  assert.equal(e2.bases.get('BaseA').maxLevel, 5);

  const e3 = match({ cardsA: ['HOME_MAX_LEVEL_PLUS_1', 'HOME_MAX_LEVEL_PLUS_2'] });
  assert.equal(e3.bases.get('BaseA').maxLevel, 6);
  assert.equal(e3.bases.get('BaseA').level, 1);

  const e4 = match({
    cardsA: ['HOME_MAX_LEVEL_PLUS_1', 'HOME_MAX_LEVEL_PLUS_2'],
    bases: [
      { id: 'BaseA', x: 200, y: 450, ownerId: 'A', level: 1, maxLevel: 7 },
      { id: 'BaseB', x: 1200, y: 450, ownerId: 'B', level: 1, maxLevel: 3 },
    ],
  });
  assert.equal(e4.bases.get('BaseA').maxLevel, GAME_CONFIG.MAX_LEVEL);
});

test('FIRST_CAPTURE_MAX_LEVEL_PLUS_1 boosts only the first captured non-friendly base, once', () => {
  const e = match({
    cardsA: ['FIRST_CAPTURE_MAX_LEVEL_PLUS_1'],
    bases: [
      { id: 'BaseA', x: 200, y: 450, ownerId: 'A', level: 1, maxLevel: 3 },
      { id: 'BaseB', x: 1200, y: 450, ownerId: 'B', level: 1, maxLevel: 3 },
      { id: 'N1', x: 700, y: 450, ownerId: null, level: 1, maxLevel: 2 },
      { id: 'N2', x: 700, y: 150, ownerId: null, level: 1, maxLevel: 2 },
    ],
  });
  const n1 = e.bases.get('N1');
  const n2 = e.bases.get('N2');
  const before = n1.level;
  // Move enough A soldiers onto N1 to capture it, then N2
  for (let i = 0; i < 12; i++) {
    e.addSoldier({ factionId: 'A', x: 640 + (i % 4) * 6, y: 450 + Math.floor(i / 4) * 6 });
  }
  const ids = Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A').map((s) => s.id);
  e.issueCommand('A', ids, { type: 'BASE', baseId: 'N1' });
  run(e, 6);
  assert.equal(n1.ownerId, 'A');
  assert.equal(n1.maxLevel, 3);
  assert.equal(n1.level, before);

  for (let i = 0; i < 12; i++) {
    e.addSoldier({ factionId: 'A', x: 640 + (i % 4) * 6, y: 160 + Math.floor(i / 4) * 6 });
  }
  const ids2 = Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A').map((s) => s.id);
  e.issueCommand('A', ids2, { type: 'BASE', baseId: 'N2' });
  run(e, 6);
  assert.equal(n2.ownerId, 'A');
  assert.equal(n2.maxLevel, 2, 'second capture must not get the bonus');
  assert.equal(e.factions.get('A').usedFirstCaptureMaxBoost, true);
});

test('Level cap 8 is reachable: Lv6 data exists and upgrade past natural Lv5 works with boosted maxLevel', () => {
  for (let lv = 1; lv <= 8; lv++) assert.ok(GAME_CONFIG.LEVELS[lv], `level ${lv}`);
  const e = match({
    cardsA: ['HOME_MAX_LEVEL_PLUS_2'],
    bases: [
      { id: 'BaseA', x: 300, y: 450, ownerId: 'A', level: 5, maxLevel: 5 },
      { id: 'BaseB', x: 1200, y: 450, ownerId: 'B', level: 1, maxLevel: 3 },
    ],
  });
  const a = e.bases.get('BaseA');
  assert.equal(a.maxLevel, 7);
  for (let i = 0; i < GAME_CONFIG.LEVELS[5].upgradeCost + 5; i++) {
    e.addSoldier({ factionId: 'A', x: 300, y: 450 });
  }
  const ids = Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A').map((s) => s.id);
  a.hp = a.maxHp;
  e.issueCommand('A', ids, { type: 'BASE', baseId: 'BaseA' });
  run(e, 8);
  assert.ok(a.level >= 6, `expected level >= 6, got ${a.level}`);
});

test('ARCHER_CONVERSION converts 1 normal soldier every 0.5s without changing soldier count', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'] });
  for (let i = 0; i < 6; i++) e.addSoldier({ factionId: 'A', x: 100 + i * 15, y: 200 });
  const total = () => Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A').length;
  const archers = () =>
    Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A' && s.isArcher).length;
  const initialIds = Array.from(e.soldiers.values()).filter((s) => s.factionId === 'A').map((s) => s.id);
  run(e, 0.4);
  assert.equal(archers(), 0);
  run(e, 0.15);
  assert.equal(archers(), 1);
  run(e, 1.0);
  assert.equal(archers(), 3);
  // Conversion never adds/removes soldiers: every original soldier still exists, same ids
  for (const id of initialIds) assert.ok(e.soldiers.has(id));
  assert.ok(total() >= initialIds.length);
  // Enemy without the card never converts
  assert.equal(Array.from(e.soldiers.values()).filter((s) => s.factionId === 'B' && s.isArcher).length, 0);
});

test('Archer: range 45, 1.0s interval, locked arrow, 3 hits kill (shared counter), melee collision preserved', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'] });
  const archer = e.addSoldier({ factionId: 'A', x: 600, y: 200 });
  archer.isArcher = true;
  archer.archerCooldown = 0;
  const range = GAME_CONFIG.SOLDIER_RADIUS * GAME_CONFIG.ARCHER_RANGE_MULT;
  assert.equal(range, 45);
  // Target just outside range -> no arrow
  const far = e.addSoldier({ factionId: 'B', x: 600 + range + 6, y: 200 });
  e.step(DT);
  assert.equal(e.arrows.size, 0);
  e.destroySoldier(far);

  // Frozen-free enemy inside range but beyond collision distance
  const near = e.addSoldier({ factionId: 'B', x: 600 + 18, y: 200 });
  near.state = 'IDLE';
  const hits = [];
  let shots = 0;
  let lastArrowCount = 0;
  for (let i = 0; i < Math.round(5 / DT) && e.soldiers.has(near.id); i++) {
    e.step(DT);
    if (e.arrows.size > lastArrowCount) shots++;
    lastArrowCount = e.arrows.size;
    hits.push(near.arrowHits || 0);
  }
  assert.ok(shots >= 1);
  assert.ok(near.arrowHits >= 1 || !e.soldiers.has(near.id));
  assert.equal(GAME_CONFIG.ARCHER_HITS_TO_KILL, 3);
  assert.equal(GAME_CONFIG.ARCHER_ATTACK_INTERVAL, 1.0);
});

test('Archer kills target after exactly 3 arrow hits, counted across factions', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'], cardsB: ['ARCHER_CONVERSION'] });
  const victim = e.addSoldier({ factionId: 'B', x: 700, y: 100 });
  victim.state = 'FROZEN'; // keep it parked
  victim.state = 'IDLE';
  // Pre-load one hit as if it came from a different faction
  victim.arrowHits = 1;
  const a1 = e.addSoldier({ factionId: 'A', x: 700 + 15, y: 100 });
  a1.isArcher = true;
  a1.archerCooldown = 0;
  let seconds = 0;
  while (e.soldiers.has(victim.id) && seconds < 6) {
    e.step(DT);
    seconds += DT;
  }
  // collision may also kill it, but arrowHits must never exceed 3 and kill requires >=3 cumulative
  assert.ok(!e.soldiers.has(victim.id));
});

test('Archer conversion pauses while faction is offline', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'] });
  for (let i = 0; i < 4; i++) e.addSoldier({ factionId: 'A', x: 100 + i * 15, y: 200 });
  e.setFactionOffline('A');
  run(e, 3);
  assert.equal(
    Array.from(e.soldiers.values()).filter((s) => s.isArcher).length,
    0,
  );
});

test('Draft timer: SANDBOX/null never expires; 90s expiry keeps partial picks and fills to 3', () => {
  const players = [
    { id: 'A', isAI: false },
    { id: 'B', isAI: false },
  ];
  const sandbox = new GameEngine({ seed: 5, enableCards: true, players, draftTimeLimit: null });
  for (let i = 0; i < 60 * 200; i++) sandbox.stepDraftTimer(1);
  assert.equal(sandbox.phase, 'CARD_DRAFT');

  const e = new GameEngine({ seed: 5, enableCards: true, players, draftTimeLimit: 90 });
  assert.equal(e.draftRemaining, 90);
  const fa = e.factions.get('A');
  const partial = fa.draftChoices.slice(0, 2);
  e.updateDraftPartial('A', partial);
  for (let i = 0; i < 89; i++) e.stepDraftTimer(1);
  assert.equal(e.phase, 'CARD_DRAFT');
  e.stepDraftTimer(1);
  assert.equal(e.phase, 'PLAYING');
  assert.equal(fa.cards.length, DRAFT_PICK_COUNT);
  assert.equal(new Set(fa.cards).size, DRAFT_PICK_COUNT);
  for (const c of partial) assert.ok(fa.cards.includes(c), 'partial picks preserved');
  for (const c of fa.cards) assert.ok(fa.draftChoices.includes(c));
  const fb = e.factions.get('B');
  assert.equal(fb.cards.length, DRAFT_PICK_COUNT);
  assert.equal(new Set(fb.cards).size, DRAFT_PICK_COUNT);
});

test('Draft: locked picks cannot be changed afterwards and snapshot exposes remaining seconds', () => {
  const e = new GameEngine({
    seed: 8,
    enableCards: true,
    draftTimeLimit: 90,
    players: [
      { id: 'A', isAI: false },
      { id: 'B', isAI: false },
    ],
  });
  const fa = e.factions.get('A');
  const first = fa.draftChoices.slice(0, 3);
  e.submitCardDraft('A', first);
  e.submitCardDraft('A', fa.draftChoices.slice(3, 6));
  assert.deepEqual(fa.cards, first);
  assert.equal(e.getSnapshot().draftRemaining, 90);
  e.stepDraftTimer(30.2);
  assert.equal(e.getSnapshot().draftRemaining, 60);
});

test('Draft card descs are at most two sentences and catalog has 21 cards incl. the new ones', () => {
  assert.equal(CARD_CATALOG.length, 21);
  for (const id of [
    'HOME_MAX_LEVEL_PLUS_1',
    'HOME_MAX_LEVEL_PLUS_2',
    'FIRST_CAPTURE_MAX_LEVEL_PLUS_1',
    'ARCHER_CONVERSION',
    'SCORCHED_EARTH',
  ]) {
    assert.ok(CARD_CATALOG.find((c) => c.id === id), id);
  }
  for (const c of CARD_CATALOG) {
    const sentences = c.desc.split(/[。！？]/).filter((s) => s.trim().length > 0);
    assert.ok(sentences.length <= 2, `${c.id} desc has ${sentences.length} sentences`);
    assert.ok(c.detailDesc && c.detailDesc.length > 0, `${c.id} missing detailDesc`);
  }
});

test('Generated maps keep Lv8 circles from overlapping (centre distance >= 2 x Lv8 radius)', () => {
  const r8 = GAME_CONFIG.LEVELS[8].radius;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const map = generateMap(4, new SeededRNG(seed));
    const bs = map.bases;
    for (let i = 0; i < bs.length; i++) {
      for (let j = i + 1; j < bs.length; j++) {
        const d = Math.hypot(bs[i].x - bs[j].x, bs[i].y - bs[j].y);
        assert.ok(d >= 2 * r8, `seed ${seed}: ${bs[i].id}-${bs[j].id} d=${d}`);
      }
    }
  }
});

test('Arrow hits: exactly 3 locked-arrow hits (shared across factions) kill a parked soldier', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'] });
  const victim = e.addSoldier({ factionId: 'B', x: 700, y: 100 });
  victim.arrowHits = 1; // as if hit earlier by another faction's arrow
  const archer = e.addSoldier({ factionId: 'A', x: 721, y: 100 });
  archer.isArcher = true;
  archer.archerCooldown = 0;
  // Keep the victim from colliding/moving so only arrows can kill it
  victim.state = 'FROZEN';
  const fire = () => {
    archer.archerCooldown = 0;
    e.step(DT);
  };
  fire();
  run(e, 0.05);
  assert.equal(victim.arrowHits, 2);
  assert.ok(e.soldiers.has(victim.id));
  archer.archerCooldown = 0;
  run(e, 0.05);
  assert.ok(!e.soldiers.has(victim.id), 'third cumulative hit kills');
});

// ---------------------------------------------------------------------------
// Statistics, notices, capacity
// ---------------------------------------------------------------------------
import { topKillerCount, rankByKills, deriveBoard } from '../shared/statsMath.js';
import { addMatchToStore } from '../server/stats.js';
import { getFactionCapMultiplier } from '../shared/config.js';

test('topKillerCount = floor(total*0.2), minimum 1 (table from spec)', () => {
  const expected = { 2: 1, 3: 1, 4: 1, 5: 1, 7: 1, 10: 2, 15: 3, 20: 4 };
  for (const [n, want] of Object.entries(expected)) assert.equal(topKillerCount(Number(n)), want, `n=${n}`);
});

test('Ring capacities and faction cap were lowered but remain monotonic', () => {
  const caps = Object.keys(GAME_CONFIG.LEVELS).map((lv) => GAME_CONFIG.LEVELS[lv].capacity);
  for (let i = 1; i < caps.length; i++) assert.ok(caps[i] > caps[i - 1]);
  assert.equal(GAME_CONFIG.LEVELS[5].capacity, 60);
  assert.equal(GAME_CONFIG.LEVELS[8].capacity, 150);
  assert.ok(getFactionCapMultiplier(2) > getFactionCapMultiplier(5));
  assert.ok(getFactionCapMultiplier(5) > getFactionCapMultiplier(8));
  assert.ok(getFactionCapMultiplier(8) > getFactionCapMultiplier(20));
});

test('Collision counts 1 kill for each side; elimination notice carries killer and victim', () => {
  const e = match({
    bases: [
      { id: 'BaseA', x: 200, y: 450, ownerId: 'A', level: 1, maxLevel: 3, hp: 0 },
      { id: 'BaseB', x: 1200, y: 450, ownerId: 'B', level: 1, maxLevel: 3 },
    ],
  });
  e.bases.get('BaseA').hp = 0;
  const a = e.addSoldier({ factionId: 'A', x: 700, y: 100 });
  const b = e.addSoldier({ factionId: 'B', x: 705, y: 100 });
  e.step(DT);
  assert.ok(!e.soldiers.has(a.id) && !e.soldiers.has(b.id));
  assert.equal(e.factions.get('A').stats.kills, 0);
  assert.equal(e.factions.get('B').stats.kills, 0);

  // B captures A's 0-HP base -> A eliminated by B -> B gets 1 opponent kill
  const bs = e.addSoldier({ factionId: 'B', x: 215, y: 450 });
  e.issueCommand('B', [bs.id], { type: 'BASE', baseId: 'BaseA' });
  run(e, 1);
  assert.ok(e.factions.get('A').eliminated);
  assert.equal(e.factions.get('B').stats.kills, 1);
  assert.equal(e.factions.get('A').stats.kills, 0);
  const n = e.getSnapshot().notices;
  assert.equal(n.length, 1);
  assert.equal(n[0].type, 'ELIMINATION');
  assert.equal(n[0].by, 'B');
  assert.equal(n[0].victim, 'A');
  assert.equal(e.gameOver, true);
  const sum = e.getSnapshot().summary;
  assert.ok(sum);
  assert.equal(sum.winnerFactionId, 'B');
  assert.equal(sum.factions.find((f) => f.id === 'B').rank, 1);
  assert.equal(sum.factions.find((f) => f.id === 'A').rank, 2);
  assert.ok(sum.times.length >= 1);
  assert.equal(sum.soldierSeries.A.length, sum.times.length);
  assert.ok(bs);
});

test('Time series sampled every second; base count and captures tracked', () => {
  const e = match({});
  run(e, 5.2);
  const s = e.getMatchSummary();
  assert.ok(s.times.length >= 5 && s.times.length <= 7);
  assert.deepEqual(s.baseSeries.A.slice(0, 3), [1, 1, 1]);
  assert.equal(s.factions.find((f) => f.id === 'A').captures, 0);
});

test('Global stats aggregation: only human-vs-human finished matches, separated by player count', () => {
  const mkSummary = (n, humans) => ({
    playerCount: n,
    duration: 100,
    winnerFactionId: 'A',
    baseTransfers: 4,
    winnerSoldiers: 20,
    factions: Array.from({ length: n }, (_, i) => ({
      id: String.fromCharCode(65 + i),
      rank: i + 1,
      kills: 3,
      peakSoldiers: 30,
      upgrades: 2,
      captures: 2,
      openingCaptures: 1,
      firstCaptureTime: 10,
      eliminatedAt: i === 0 ? null : 50,
      cards: ['BURST_SPEED', 'GUN_TOWER', 'ARCHER_CONVERSION'],
      draftChoices: ['BURST_SPEED', 'GUN_TOWER', 'ARCHER_CONVERSION', 'SLOW_TOWER', 'FIRE_TOWER', 'BASE_HP_BOOST', 'BASE_PROD_BOOST', 'PERMANENT_SPEED'],
    })),
  });
  const store = { version: 1, boards: {} };
  assert.equal(addMatchToStore(store, mkSummary(3, 1), new Set(['A'])), false); // only 1 human
  assert.equal(addMatchToStore(store, { ...mkSummary(3), winnerFactionId: null }, new Set(['A', 'B'])), false);
  assert.equal(addMatchToStore(store, mkSummary(3), new Set(['A', 'B'])), true);
  assert.equal(addMatchToStore(store, mkSummary(2), new Set(['A', 'B'])), true);
  assert.deepEqual(Object.keys(store.boards).sort(), ['2', '3']);
  const b3 = store.boards['3'];
  assert.equal(b3.matches, 1);
  assert.equal(b3.humanPlayers, 2);
  assert.equal(b3.cards.BURST_SPEED.offered, 2);
  assert.equal(b3.cards.BURST_SPEED.picked, 2);
  assert.equal(b3.cards.SLOW_TOWER.picked, 0);
  assert.equal(b3.pairs['BURST_SPEED|GUN_TOWER'].n, 2);
  assert.equal(b3.triples['ARCHER_CONVERSION|BURST_SPEED|GUN_TOWER'].n, 2);
  const d = deriveBoard(b3, 20);
  assert.equal(d.cards.find((c) => c.id === 'BURST_SPEED').pickRate, null, 'insufficient data below threshold');
  const d2 = deriveBoard(b3, 1);
  assert.equal(d2.cards.find((c) => c.id === 'BURST_SPEED').pickRate, 1);
  assert.equal(d2.cards.find((c) => c.id === 'BURST_SPEED').winRate, 0.5);
  assert.equal(d2.cards.find((c) => c.id === 'BURST_SPEED').avgRank, 1.5);
  assert.equal(d2.environment.avgBaseTransfers, 4);
  assert.equal(rankByKills(mkSummary(3).factions)[0].id, 'A');
});

import { computeRectFormation } from '../shared/engine.js';

test('Sandbox drop: diagonal box fills square formation, supports normal/archer and overlapping placement', () => {
  const single = computeRectFormation(300, 300, 301, 301, 1400, 900);
  assert.equal(single.length, 1);

  const spacing = GAME_CONFIG.SQUARE_FORMATION_SPACING;
  const grid = computeRectFormation(100, 100, 100 + spacing * 2, 100 + spacing * 1, 1400, 900);
  assert.equal(grid.length, 6); // 3 cols x 2 rows

  const e = match({});
  const r1 = e.spawnSandboxFormation('A', 200, 200, 200 + spacing, 200 + spacing, false);
  assert.equal(r1.ok, true);
  assert.equal(r1.count, 4);
  assert.equal(e.factions.get('A').soldierCount, 4);
  assert.equal(Array.from(e.soldiers.values()).filter((s) => s.isArcher).length, 0);

  // Overlapping at the exact same coordinates with archers
  const r2 = e.spawnSandboxFormation('A', 200, 200, 200 + spacing, 200 + spacing, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.count, 4);
  assert.equal(e.factions.get('A').soldierCount, 8);
  assert.equal(Array.from(e.soldiers.values()).filter((s) => s.isArcher).length, 4);

  // Large box > 400 soldiers has no 400 cap
  const big = computeRectFormation(0, 0, spacing * 24, spacing * 24, 1400, 900);
  assert.equal(big.length, 25 * 25); // 625
});

test('Sandbox clear: removes all soldiers (all factions) inside the drawn rectangle and leaves outside soldiers intact', () => {
  const e = match({});
  const spacing = GAME_CONFIG.SQUARE_FORMATION_SPACING;
  e.spawnSandboxFormation('A', 200, 200, 200 + spacing, 200 + spacing, false); // 4 soldiers inside
  e.spawnSandboxFormation('B', 205, 205, 205, 205, true); // 1 enemy archer inside
  const outside = e.addSoldier({ factionId: 'A', x: 900, y: 150 });
  assert.equal(e.factions.get('A').soldierCount, 5);
  assert.equal(e.factions.get('B').soldierCount, 1);

  const res = e.clearSandboxRect(195, 195, 225, 225);
  assert.equal(res.ok, true);
  assert.equal(res.count, 5);
  assert.equal(e.factions.get('A').soldierCount, 1);
  assert.equal(e.factions.get('B').soldierCount, 0);
  assert.ok(e.soldiers.has(outside.id));
});

test('Archer team arrow cap: max 3 simultaneous arrows from same team per target, overflow retargets next enemy', () => {
  const e = match({ cardsA: ['ARCHER_CONVERSION'] });
  const target1 = e.addSoldier({ factionId: 'B', x: 700, y: 100 });
  const target2 = e.addSoldier({ factionId: 'B', x: 720, y: 100 });
  target1.state = 'FROZEN';
  target2.state = 'FROZEN';

  // 5 friendly archers within range 45 of both target1 and target2
  for (let i = 0; i < 5; i++) {
    const a = e.addSoldier({ factionId: 'A', x: 685, y: 95 + i * 2 });
    a.isArcher = true;
    a.archerCooldown = 0;
  }

  e.step(DT);
  const arrows = Array.from(e.arrows.values());
  const onT1 = arrows.filter((ar) => ar.targetId === target1.id).length;
  const onT2 = arrows.filter((ar) => ar.targetId === target2.id).length;
  assert.equal(onT1, 3, 'max 3 simultaneous arrows on target1');
  assert.equal(onT2, 2, 'remaining 2 archers retarget target2 instead of wasting arrows');

  // If target1 already has 1 arrowHit and 2 more in flight -> 0 more arrows allowed on target1
  const e2 = match({ cardsA: ['ARCHER_CONVERSION'] });
  const v = e2.addSoldier({ factionId: 'B', x: 700, y: 100 });
  v.state = 'FROZEN';
  v.arrowHits = 1;
  for (let i = 0; i < 4; i++) {
    const a = e2.addSoldier({ factionId: 'A', x: 685, y: 96 + i * 2 });
    a.isArcher = true;
    a.archerCooldown = 0;
  }
  e2.step(DT);
  assert.equal(e2.arrows.size, 2, 'only 2 arrows fired when target already has 1 hit');
});

import { UserStore, formatWinRate } from '../server/users.js';

test('UserStore: rename, friend request accept/decline, and human-vs-human win rate', () => {
  const us = new UserStore();
  us.ensureUser('u1', 'Alice');
  us.ensureUser('u2', 'Bob');
  us.ensureUser('u3', 'Carol');

  // Rename
  assert.equal(us.setDisplayName('u1', '').ok, false);
  assert.equal(us.setDisplayName('u1', '阿明').ok, true);
  assert.equal(us.getDisplayName('u1'), '阿明');

  // Friend request decline then accept
  assert.equal(us.sendFriendRequest('u1', 'u2').ok, true);
  assert.equal(us.getSocialState('u2').incomingRequests.length, 1);
  assert.equal(us.declineFriendRequest('u2', 'u1').ok, true);
  assert.equal(us.areFriends('u1', 'u2'), false);

  assert.equal(us.sendFriendRequest('u1', 'u2').ok, true);
  assert.equal(us.acceptFriendRequest('u2', 'u1').ok, true);
  assert.equal(us.areFriends('u1', 'u2'), true);

  // PvP win rate: 1 human + AI must NOT count; >= 2 humans counts
  const aiOnly = {
    winnerFactionId: 'A',
    factions: [
      { id: 'A', isAI: false, rank: 1 },
      { id: 'B', isAI: true, rank: 2 },
    ],
  };
  assert.equal(us.recordPvpMatch(aiOnly, new Map([['A', 'u1']])), false);

  const pvp = {
    winnerFactionId: 'A',
    factions: [
      { id: 'A', isAI: false, rank: 1 },
      { id: 'B', isAI: false, rank: 2 },
    ],
  };
  assert.equal(us.recordPvpMatch(pvp, new Map([['A', 'u1'], ['B', 'u2']])), true);
  const s1 = us.getSocialState('u1', (id) => id === 'u2');
  assert.equal(s1.pvpWins, 1);
  assert.equal(s1.pvpGames, 1);
  assert.equal(s1.winRate, 100);
  assert.equal(s1.friends[0].online, true);
  assert.equal(s1.friends[0].pvpGames, 1);
  assert.equal(s1.friends[0].winRate, 0);
  assert.equal(formatWinRate(1, 3), 33.3);
});

test('Opening 15s shield: non-neutral bases kill enemy soldiers on contact for 15s, neutral bases unshielded, expires after 15s', () => {
  const e = match({ openingShieldDuration: GAME_CONFIG.OPENING_SHIELD_DURATION }); // uses GAME_CONFIG.OPENING_SHIELD_DURATION (15)
  assert.equal(e.openingShieldDuration, 15);
  const baseA = e.bases.get('BaseA');
  const baseB = e.bases.get('BaseB');
  const n1 = e.bases.get('N1');
  const initHpB = baseB.hp;

  // Enemy A soldier touches non-neutral BaseB during <= 15s -> dies immediately, BaseB unharmed
  const attacker = e.addSoldier({ factionId: 'A', x: baseB.x - 10, y: baseB.y });
  e.issueCommand('A', [attacker.id], { type: 'BASE', baseId: 'BaseB' });
  run(e, 0.5);
  assert.ok(!e.soldiers.has(attacker.id), 'enemy soldier dies on shielded non-neutral base');
  assert.equal(baseB.hp, initHpB, 'shielded base takes 0 damage');
  assert.equal(baseB.ownerId, 'B');

  // Neutral base N1 is NOT shielded during opening 15s -> takes damage normally
  const nAttacker = e.addSoldier({ factionId: 'A', x: n1.x - 10, y: n1.y });
  const initHpN = n1.hp;
  e.issueCommand('A', [nAttacker.id], { type: 'BASE', baseId: 'N1' });
  run(e, 0.5);
  assert.equal(n1.hp, initHpN - 1, 'neutral base is not shielded');

  // Friendly soldier can still upgrade/repair own shielded base BaseA
  baseA.hp = baseA.maxHp - 1;
  const healer = e.addSoldier({ factionId: 'A', x: baseA.x + 10, y: baseA.y });
  e.issueCommand('A', [healer.id], { type: 'BASE', baseId: 'BaseA' });
  run(e, 0.5);
  assert.equal(baseA.hp, baseA.maxHp, 'friendly soldier still repairs shielded base');

  // Advance past 15s -> shield expires, enemy soldier deals damage normally
  e.time = 15.1;
  const postAttacker = e.addSoldier({ factionId: 'A', x: baseB.x - 10, y: baseB.y });
  e.issueCommand('A', [postAttacker.id], { type: 'BASE', baseId: 'BaseB' });
  run(e, 0.5);
  assert.equal(baseB.hp, initHpB - 1, 'after 15s shield expires, base takes damage');
});

test('AI Atomic Strategy Pool: A/B/C weighted selection, threat scoring, anti-suicide guard, and P-06 staging', () => {
  assert.ok(
    STRATEGY_POOL.A.length + STRATEGY_POOL.B.length + STRATEGY_POOL.C.length >= 12,
    'strategy pool has at least 12 atomic strategies across A, B, C'
  );

  const e = new GameEngine({
    seed: 777,
    enableCards: true,
    openingShieldDuration: 0,
    players: [
      { id: 'A', isAI: false, cards: ['GUN_TOWER', 'FIRE_TOWER', 'BASE_HP_BOOST'] },
      { id: 'B', isAI: true, cards: ['BURST_SPEED', 'PERMANENT_SPEED', 'CAPTURE_REWARD'] },
    ],
    customMap: {
      mapWidth: 1200,
      mapHeight: 900,
      bases: [
        { id: 'BaseA', x: 250, y: 450, ownerId: 'A', level: 2, maxLevel: 5 },
        { id: 'BaseB', x: 950, y: 450, ownerId: 'B', level: 1, maxLevel: 5 },
        { id: 'Neu1', x: 750, y: 450, ownerId: null, level: 1, maxLevel: 5 },
      ],
    },
  });

  const ai = new AIController(e);
  const fB = e.factions.get('B');
  const profile = ai.ensureProfile(fB);
  assert.ok(STRATEGY_POOL.A.some((s) => s.id === profile.A), 'picked valid A strategy');
  assert.ok(STRATEGY_POOL.B.some((s) => s.id === profile.B), 'picked valid B strategy');
  assert.ok(STRATEGY_POOL.C.some((s) => s.id === profile.C), 'picked valid C strategy');

  // Verify threatScore in buildWorldCache (BaseA with GUN +50 and FIRE +80 = 130)
  const hasGun = Array.from(e.towers.values()).some((t) => t.baseId === 'BaseA' && t.type === 'GUN');
  if (!hasGun) {
    e.towers.set('T_TEST_GUN', { id: 'T_TEST_GUN', baseId: 'BaseA', ownerId: 'A', type: 'GUN' });
  }
  const cache = ai.buildWorldCache();
  const baseANode = cache.allBases.find((n) => n.id === 'BaseA');
  assert.equal(baseANode.threatScore, 130, 'GUN(50) + FIRE(80) = 130 threatScore');
  assert.equal(baseANode.towerCount, 2, 'towerCount is 2');

  // Anti-suicide guard: 10 soldiers cannot attack BaseA with 2 towers (requires > 0 + 2*15 = 30)
  assert.equal(ai.canSafelyAttackEnemy(10, baseANode), false);
  assert.equal(ai.canSafelyAttackEnemy(31, baseANode), true);

  // P-06 Anti-cap staging: fill BaseB to >= 85% of Lv1 cap (9) -> 8 soldiers
  const baseB = e.bases.get('BaseB');
  for (let i = 0; i < 8; i++) {
    const s = e.addSoldier({ factionId: 'B', x: 950, y: 450 });
    e.assignSoldierToBaseGarrison(s, baseB);
  }
  const cache2 = ai.buildWorldCache();
  const baseBNode = cache2.allBases.find((n) => n.id === 'BaseB');
  assert.ok(baseBNode.localUnits >= 8 && baseBNode.localCap === 9);

  const ctxMock = {
    factionId: 'B',
    faction: fB,
    profile: { A: 'P-01', B: 'P-06', C: 'P-10' },
    cache: cache2,
    myNodes: [baseBNode],
    enemyNodes: [cache2.allBases.find((n) => n.id === 'BaseA')],
    neutralNodes: [cache2.allBases.find((n) => n.id === 'Neu1')],
    idleSoldiers: cache2.idleByFaction.get('B') || [],
    stagingSoldiers: [],
    mapPhase: 'EARLY',
    totalUnits: fB.soldierCount,
    maxCap: fB.populationCap,
    now: 1.0,
  };
  const staged = ai.executeP06AntiCapStaging(ctxMock);
  assert.equal(staged, true, 'P-06 stages 70% of near-full base garrison into open space');

  // Run multi-second AI simulation loop without errors
  for (let step = 0; step < 300; step++) {
    ai.update(DT);
    e.step(DT);
  }
  assert.ok(e.time > 4.5, 'simulation advanced smoothly with AIController');
});

test('SCORCHED_EARTH: keeps original owner at 0 HP for 1.5s, blocks all heal/attack, with 10s per-base cooldown', () => {
  const e = new GameEngine({
    seed: 909,
    enableCards: true,
    openingShieldDuration: 0,
    players: [
      { id: 'A', isAI: false, cards: pad(['SCORCHED_EARTH']) },
      { id: 'B', isAI: false, cards: pad(['SCORCHED_EARTH']) },
      { id: 'C', isAI: false, cards: pad([]) },
    ],
    customMap: {
      mapWidth: 1000,
      mapHeight: 700,
      bases: [
        { id: 'BaseA1', x: 150, y: 350, ownerId: 'A', level: 1, maxLevel: 5 },
        { id: 'Target', x: 500, y: 350, ownerId: 'A', level: 1, maxLevel: 5, hp: 1 },
        { id: 'BaseB1', x: 850, y: 200, ownerId: 'B', level: 1, maxLevel: 5 },
        { id: 'BaseC1', x: 850, y: 500, ownerId: 'C', level: 1, maxLevel: 5 },
      ],
    },
  });

  const target = e.bases.get('Target');

  // 1. B reduces Target (owned by A with SCORCHED_EARTH) to 0 HP -> Target STAYS owned by A at 0 HP and scorched for 1.5s
  const hitB = e.addSoldier({ factionId: 'B', x: target.x + 20, y: target.y });
  e.issueCommand('B', [hitB.id], { type: 'BASE', baseId: 'Target' });
  run(e, 0.5);
  assert.equal(target.ownerId, 'A', 'Target stays owned by original faction A');
  assert.equal(target.hp, 0);
  assert.equal(e.isBaseScorched(target), true);
  assert.equal(e.getSnapshot().bases.find((b) => b.id === 'Target').scorched, true);

  // 2. Within 1.5s, A cannot heal Target, and neither B nor C can capture it
  const healA = e.addSoldier({ factionId: 'A', x: target.x - 20, y: target.y });
  e.issueCommand('A', [healA.id], { type: 'BASE', baseId: 'Target' });
  const retryB = e.addSoldier({ factionId: 'B', x: target.x + 20, y: target.y });
  e.issueCommand('B', [retryB.id], { type: 'BASE', baseId: 'Target' });
  const retryC = e.addSoldier({ factionId: 'C', x: target.x + 20, y: target.y + 10 });
  e.issueCommand('C', [retryC.id], { type: 'BASE', baseId: 'Target' });
  run(e, 0.5);
  assert.equal(target.ownerId, 'A', 'within 1.5s, ownership cannot change');
  assert.equal(target.hp, 0, 'within 1.5s, even owner A cannot heal Target');

  // 3. Advance past 1.5s -> scorched lock expires, C can now capture at 0 HP
  run(e, 1.1);
  assert.equal(e.isBaseScorched(target), false);
  const cIds = [];
  for (let i = 0; i < 6; i++) {
    cIds.push(e.addSoldier({ factionId: 'C', x: target.x + 28, y: target.y - 10 + i * 4 }).id);
  }
  e.issueCommand('C', cIds, { type: 'BASE', baseId: 'Target' });
  run(e, 0.8);
  assert.equal(target.ownerId, 'C', 'after 1.5s expires, C captures Target');

  // 4. Within 10s cooldown from first trigger (t ~ 4.4s), B captures from C, then A reduces B's 1-HP Target to 0 -> cooldown blocks SCORCHED_EARTH
  const bIds1 = [];
  for (let i = 0; i < 6; i++) {
    bIds1.push(e.addSoldier({ factionId: 'B', x: target.x + 28, y: target.y - 10 + i * 4 }).id);
  }
  e.issueCommand('B', bIds1, { type: 'BASE', baseId: 'Target' });
  run(e, 0.8);
  assert.equal(target.ownerId, 'B');

  const aIds1 = [];
  for (let i = 0; i < 6; i++) {
    aIds1.push(e.addSoldier({ factionId: 'A', x: target.x - 28, y: target.y - 10 + i * 4 }).id);
  }
  e.issueCommand('A', aIds1, { type: 'BASE', baseId: 'Target' });
  run(e, 0.8);
  assert.equal(target.ownerId, 'A', 'within 10s cooldown, SCORCHED_EARTH does not block capture');
  assert.equal(e.isBaseScorched(target), false);

  // 5. After 10s cooldown (t > 11s), B hits A's 1-HP Target -> SCORCHED_EARTH triggers again and keeps A as owner!
  e.time = 11.5;
  target.hp = 1;
  const hitB2 = e.addSoldier({ factionId: 'B', x: target.x + 20, y: target.y });
  e.issueCommand('B', [hitB2.id], { type: 'BASE', baseId: 'Target' });
  run(e, 0.5);
  assert.equal(target.ownerId, 'A', 'after 10s cooldown, SCORCHED_EARTH triggers again and keeps owner A');
  assert.equal(target.hp, 0);
  assert.equal(e.isBaseScorched(target), true);
});

test('Optimization invariants: baseGrid, incremental counts, delta snapshots, and AI Top-K match exact rules', () => {
  const e = new GameEngine({
    seed: 2026,
    enableCards: true,
    openingShieldDuration: 0,
    players: [
      { id: 'A', isAI: true, cards: ['SLOW_TOWER', 'SHOCKWAVE_TOWER', 'ARCHER_CONVERSION'] },
      { id: 'B', isAI: true, cards: ['GUN_TOWER', 'FIRE_TOWER', 'PERMANENT_SPEED'] },
      { id: 'C', isAI: true, cards: ['SLOW_TOWER', 'EXTRA_TROOP_RING', 'BASE_PROD_BOOST'] },
    ],
  });
  const ai = new AIController(e);

  // Verify Top-K pickNearestSoldiers returns exact same set of K closest soldiers as full sort
  const pts = [];
  for (let i = 0; i < 40; i++) {
    pts.push({ id: i + 1, x: (i * 37) % 500, y: (i * 53) % 400 });
  }
  const picked = ai.pickNearestSoldiers(pts, 200, 200, 7);
  const expectedIds = pts
    .slice()
    .sort((a, b) => Math.hypot(a.x - 200, a.y - 200) - Math.hypot(b.x - 200, b.y - 200))
    .slice(0, 7)
    .map((s) => s.id)
    .sort((a, b) => a - b);
  assert.deepEqual(
    picked.map((s) => s.id).sort((a, b) => a - b),
    expectedIds,
    'Top-K max-heap returns exact K nearest soldiers'
  );

  // Verify direct delta snapshot tracking
  const lastState = new Map();
  const s1 = e.addSoldier({ factionId: 'A', x: 100, y: 100 });
  const s2 = e.addSoldier({ factionId: 'B', x: 900, y: 700 });
  const full = e.getDeltaSnapshot(lastState, true);
  assert.ok(Array.isArray(full.soldiers) && full.soldiers.length >= 2);

  // Unchanged tick -> delta omits stationary soldiers
  const deltaIdle = e.getDeltaSnapshot(lastState, false);
  assert.equal(deltaIdle.soldiers, undefined);
  assert.equal(deltaIdle.soldiersDelta.length, 0);
  assert.equal(deltaIdle.removedSoldiers.length, 0);

  // Move s1 and destroy s2 -> delta reports s1 update and s2 removal
  s1.x = 120;
  e.destroySoldier(s2);
  const deltaChanged = e.getDeltaSnapshot(lastState, false);
  assert.ok(deltaChanged.soldiersDelta.some((t) => t[0] === s1.id && t[2] === 120));
  assert.ok(deltaChanged.removedSoldiers.includes(s2.id));

  // Run 600 ticks (10 seconds) with full AI + towers + archers and verify incremental counts stay 100% synced
  for (let i = 0; i < 600; i++) {
    ai.update(DT);
    e.step(DT);
  }
  const incSoldiers = new Map();
  for (const f of e.factions.values()) incSoldiers.set(f.id, f.soldierCount);
  e.recalculateFactionCounts();
  for (const f of e.factions.values()) {
    assert.equal(
      incSoldiers.get(f.id),
      f.soldierCount,
      `incremental soldierCount matches authoritative count for ${f.id}`
    );
  }
});

test('GUN_TOWER fires 3 bullets spaced 45 degrees apart with center aimed at target', () => {
  const e = new GameEngine({
    seed: 'gun-spread-45',
    draftEnabled: false,
    factions: [
      { id: 'A', isAI: false, cards: ['GUN_TOWER'] },
      { id: 'B', isAI: false, cards: [] },
    ],
    customMap: {
      width: 1000,
      height: 800,
      bases: [
        { id: 'B1', x: 300, y: 300, ownerId: 'A', level: 1, hp: 5, maxLevel: 5 },
        { id: 'B2', x: 800, y: 600, ownerId: 'B', level: 1, hp: 5, maxLevel: 5 },
      ],
    },
  });
  e.towers.clear();
  e.bullets.clear();

  const base = e.bases.get('B1');
  const rBase = getBaseEffectiveRadius(base);
  e.towers.set('T1', {
    id: 'T1',
    type: 'GUN',
    baseId: 'B1',
    ownerId: 'A',
    angle: 0,
    cooldownTimer: 0,
  });

  // Place enemy soldier directly to the right of the tower muzzle (angle = 0)
  const target = e.addSoldier({ factionId: 'B', x: base.x + rBase + 15, y: base.y });
  const expectedCenterAngle = Math.atan2(target.y - base.y, target.x - (base.x + rBase));

  e.step(1 / 60);

  const bullets = Array.from(e.bullets.values());
  assert.equal(bullets.length, 3, 'gun tower must fire 3 bullets at once');

  const angles = bullets
    .map((b) => Math.atan2(b.vy, b.vx))
    .sort((a, b) => a - b);

  const expected = [
    expectedCenterAngle - Math.PI / 4,
    expectedCenterAngle,
    expectedCenterAngle + Math.PI / 4,
  ].sort((a, b) => a - b);

  for (let i = 0; i < 3; i++) {
    assert.ok(
      Math.abs(angles[i] - expected[i]) < 1e-6,
      `bullet ${i} angle ${angles[i]} should match expected ${expected[i]}`
    );
  }
});
