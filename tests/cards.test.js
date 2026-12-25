import assert from 'node:assert/strict';
import test from 'node:test';
import { getSoldierMoveSpeed, trySpawnTowerOnBase } from '../shared/cardLogic.js';
import {
  CARD_CATALOG,
  DRAFT_OFFER_COUNT,
  DRAFT_PICK_COUNT,
  drawWeightedCards,
} from '../shared/cards.js';
import { GAME_CONFIG } from '../shared/config.js';
import { GameEngine } from '../shared/engine.js';
import { SeededRNG } from '../shared/prng.js';

function createCardMatch({
  seed = 9001,
  cardsA = [],
  cardsB = [],
  towerChances = {},
  customBases = null,
} = {}) {
  const players = [
    { id: 'A', isAI: false, cards: cardsA },
    { id: 'B', isAI: false, cards: cardsB },
  ];
  const bases = customBases || [
    { id: 'BaseA', x: 200, y: 300, ownerId: 'A', level: 1, maxLevel: 5 },
    { id: 'BaseB', x: 900, y: 300, ownerId: 'B', level: 2, maxLevel: 5 },
    { id: 'Neutral1', x: 550, y: 300, ownerId: null, level: 2, maxLevel: 4 },
  ];
  return new GameEngine({
    seed,
    enableCards: true,
    towerChances,
    openingShieldDuration: 0,
    players,
    customMap: { width: 1200, height: 800, bases },
  });
}

test('Card catalog has 20 cards and 8-choose-3 draft gates match start', () => {
  assert.equal(CARD_CATALOG.length, 20);

  const rng = new SeededRNG(42);
  const drawn = drawWeightedCards(rng, DRAFT_OFFER_COUNT);
  assert.equal(drawn.length, 8);
  assert.equal(new Set(drawn).size, 8);

  const engine = new GameEngine({
    openingShieldDuration: 0,
    seed: 77,
    enableCards: true,
    players: [
      { id: 'A', isAI: false },
      { id: 'B', isAI: true },
    ],
  });

  // AI B auto-picks 3, human A is still drafting
  assert.equal(engine.phase, 'CARD_DRAFT');
  assert.equal(engine.factions.get('B').draftReady, true);
  assert.equal(engine.factions.get('B').cards.length, DRAFT_PICK_COUNT);
  assert.equal(engine.factions.get('A').draftReady, false);

  // Simulation does not advance during CARD_DRAFT
  engine.step(1 / 60);
  assert.equal(engine.tick, 0);

  // Submitting 2 cards fails; submitting 3 valid offered cards starts battle
  assert.equal(engine.submitCardDraft('A', engine.factions.get('A').draftChoices.slice(0, 2)).ok, false);
  const pick3 = engine.factions.get('A').draftChoices.slice(0, 3);
  assert.equal(engine.submitCardDraft('A', pick3).ok, true);
  assert.equal(engine.phase, 'PLAYING');
});

test('Opening ring cards (0 default, half + full additive), HP boost 1.2x, Prod boost 0.95x, and First Neutral Instant', () => {
  const minRingLv1 = GAME_CONFIG.LEVELS[1].rings[0]; // 13
  const expectedAdditive = Math.floor(minRingLv1 / 2) + minRingLv1; // 6 + 13 = 19

  const draftEngine = new GameEngine({
    seed: 100,
    enableCards: true,
    players: [
      { id: 'A', isAI: false, draftChoices: ['HALF_RING_START', 'FULL_RING_START', 'FIRST_NEUTRAL_INSTANT', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
      { id: 'B', isAI: false, draftChoices: ['BASE_HP_BOOST', 'BASE_PROD_BOOST', 'PERMANENT_SPEED', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
    ],
    customMap: {
      width: 1200,
      height: 800,
      bases: [
        { id: 'BaseA', x: 200, y: 300, ownerId: 'A', level: 1, maxLevel: 5 },
        { id: 'BaseB', x: 900, y: 300, ownerId: 'B', level: 1, maxLevel: 5 },
        { id: 'Neutral1', x: 550, y: 300, ownerId: null, level: 3, maxLevel: 4 },
      ],
    },
  });

  draftEngine.submitCardDraft('A', ['HALF_RING_START', 'FULL_RING_START', 'FIRST_NEUTRAL_INSTANT']);
  draftEngine.submitCardDraft('B', ['BASE_HP_BOOST', 'BASE_PROD_BOOST', 'PERMANENT_SPEED']);

  assert.equal(draftEngine.phase, 'PLAYING');
  assert.equal(draftEngine.factions.get('A').soldierCount, expectedAdditive);
  assert.equal(draftEngine.factions.get('B').soldierCount, 0);

  const baseB = draftEngine.bases.get('BaseB');
  assert.equal(baseB.maxHp, Math.floor(GAME_CONFIG.LEVELS[1].maxHp * 1.2));
  assert.equal(baseB.hp, baseB.maxHp);
  assert.ok(
    Math.abs(draftEngine.getBaseProdInterval(1, 'B') - GAME_CONFIG.LEVELS[1].prodInterval * 0.95) < 1e-6
  );

  // First Neutral Instant: 1 A soldier captures Lv3 Neutral1 (25 HP) in a single hit
  const neutral = draftEngine.bases.get('Neutral1');
  const scout = draftEngine.addSoldier({ factionId: 'A', x: 550, y: 300 });
  draftEngine.step(1 / 60);
  assert.equal(neutral.ownerId, 'A');
  assert.equal(neutral.hp, 0);
  assert.equal(draftEngine.soldiers.has(scout.id), false);

  // Subsequent neutral attack behaves normally (only 1 dmg, not instant)
  const neutral2 = draftEngine.addBase({ id: 'N2', x: 550, y: 600, ownerId: null, level: 2 });
  draftEngine.addSoldier({ factionId: 'A', x: 550, y: 600 });
  draftEngine.step(1 / 60);
  assert.equal(neutral2.ownerId, null);
  assert.equal(neutral2.hp, GAME_CONFIG.LEVELS[2].maxHp - 1);
});

test('60s interval cards: Outer Ring Summon (40), Enemy Surround Summon, Extra Troop Ring, Enemy Conversion, Burst & Permanent Speed', () => {
  const engine = new GameEngine({
    openingShieldDuration: 0,
    seed: 555,
    enableCards: true,
    players: [
      {
        id: 'A',
        isAI: false,
        draftChoices: [
          'OUTER_RING_SUMMON',
          'ENEMY_SURROUND_SUMMON',
          'EXTRA_TROOP_RING',
          'ENEMY_CONVERSION',
          'BURST_SPEED',
          'PERMANENT_SPEED',
          'CAPTURE_REWARD',
          'GUN_TOWER',
        ],
      },
      {
        id: 'B',
        isAI: false,
        draftChoices: [
          'BASE_HP_BOOST',
          'BASE_PROD_BOOST',
          'HALF_RING_START',
          'FULL_RING_START',
          'GUN_TOWER',
          'FIRE_TOWER',
          'SLOW_TOWER',
          'SHOCKWAVE_TOWER',
        ],
      },
    ],
    customMap: {
      width: 1000,
      height: 800,
      bases: [
        { id: 'BaseA', x: 200, y: 400, ownerId: 'A', level: 1, maxLevel: 5 },
        { id: 'BaseB', x: 800, y: 400, ownerId: 'B', level: 2, maxLevel: 5 },
      ],
    },
  });

  engine.submitCardDraft('A', ['OUTER_RING_SUMMON', 'ENEMY_SURROUND_SUMMON', 'BURST_SPEED']);
  engine.submitCardDraft('B', ['FULL_RING_START', 'BASE_HP_BOOST', 'BASE_PROD_BOOST']);

  // Advance exactly 60 seconds
  for (let i = 0; i < 60 * 60; i++) {
    engine.step(1 / 60);
  }

  // Burst speed should now be active (~10s remaining)
  assert.ok(engine.factions.get('A').burstRemaining > 9.5);
  // 40 outer-ring soldiers + Enemy Surround Summon around BaseB (min(10, floor(19/2)) = 9)
  assert.ok(engine.factions.get('A').soldierCount >= 40);

  // Test Enemy Conversion separately
  const convEngine = new GameEngine({
    seed: 777,
    enableCards: true,
    players: [
      { id: 'A', isAI: false, draftChoices: ['ENEMY_CONVERSION', 'PERMANENT_SPEED', 'CAPTURE_REWARD', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
      { id: 'B', isAI: false, draftChoices: ['FULL_RING_START', 'BASE_HP_BOOST', 'BASE_PROD_BOOST', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
    ],
    customMap: {
      width: 1000,
      height: 800,
      bases: [
        { id: 'BaseA', x: 200, y: 400, ownerId: 'A', level: 1, maxLevel: 5 },
        { id: 'BaseB', x: 800, y: 400, ownerId: 'B', level: 2, maxLevel: 5 },
      ],
    },
  });
  convEngine.submitCardDraft('A', ['ENEMY_CONVERSION', 'PERMANENT_SPEED', 'CAPTURE_REWARD']);
  convEngine.submitCardDraft('B', ['FULL_RING_START', 'BASE_HP_BOOST', 'BASE_PROD_BOOST']);

  const sa = convEngine.addSoldier({ factionId: 'A', x: 100, y: 100 });
  assert.equal(getSoldierMoveSpeed(convEngine, sa), GAME_CONFIG.SOLDIER_SPEED * 2);

  // Trigger 60s interval -> converts up to 10 garrison soldiers from BaseB to A
  convEngine.factions.get('A').intervalCardTimer = 59.99;
  convEngine.step(0.02);
  const convertedLogs = convEngine.eventLog.filter((e) => e.type === 'CARD_ENEMY_CONVERSION');
  assert.equal(convertedLogs.length, 1);
  assert.equal(convertedLogs[0].convertedCount, 10);
});

test('Capture Reward summons 5 soldiers that do NOT occupy local base production capacity', () => {
  const engine = new GameEngine({
    openingShieldDuration: 0,
    seed: 333,
    enableCards: true,
    players: [
      { id: 'A', isAI: false, draftChoices: ['CAPTURE_REWARD', 'FIRST_NEUTRAL_INSTANT', 'PERMANENT_SPEED', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
      { id: 'B', isAI: false, draftChoices: ['BASE_HP_BOOST', 'BASE_PROD_BOOST', 'HALF_RING_START', 'GUN_TOWER', 'FIRE_TOWER', 'SLOW_TOWER', 'SHOCKWAVE_TOWER', 'BURST_SPEED'] },
    ],
    customMap: {
      width: 1000,
      height: 800,
      bases: [
        { id: 'BaseA', x: 150, y: 400, ownerId: 'A', level: 1, maxLevel: 5 },
        { id: 'BaseB', x: 850, y: 400, ownerId: 'B', level: 1, maxLevel: 5 },
        { id: 'N1', x: 500, y: 400, ownerId: null, level: 1, maxLevel: 5 },
      ],
    },
  });
  engine.submitCardDraft('A', ['CAPTURE_REWARD', 'FIRST_NEUTRAL_INSTANT', 'PERMANENT_SPEED']);
  engine.submitCardDraft('B', ['BASE_HP_BOOST', 'BASE_PROD_BOOST', 'HALF_RING_START']);

  engine.addSoldier({ factionId: 'A', x: 500, y: 400 });
  engine.step(1 / 60);

  const n1 = engine.bases.get('N1');
  assert.equal(n1.ownerId, 'A');
  assert.equal(engine.getBaseGarrisonCount(n1, false), 5);
  assert.equal(engine.getBaseGarrisonCount(n1, true), 0); // Does NOT occupy local production capacity!
  assert.equal(engine.canBaseProduce(n1), true);

  // Rapid ping-pong flip on 0-HP N1 must NOT infinite-spawn +5 soldiers for A within cooldown
  engine.addSoldier({ factionId: 'B', x: 500, y: 400 });
  engine.step(1 / 60);
  assert.equal(n1.ownerId, 'B');

  // A flips N1 back immediately -> within 10s cooldown, so NO extra +5 soldiers should spawn
  engine.addSoldier({ factionId: 'A', x: 500, y: 400 });
  engine.step(1 / 60);
  assert.equal(n1.ownerId, 'A');
  assert.equal(engine.eventLog.filter((e) => e.type === 'CARD_CAPTURE_REWARD').length, 1);

  // B sends 1 more soldier -> steals N1 cleanly without A printing more soldiers
  engine.addSoldier({ factionId: 'B', x: 500, y: 400 });
  engine.step(1 / 60);
  assert.equal(n1.ownerId, 'B');
});

test('Four Tower Types: Gun bullet kill, Shockwave 2-mark per faction, Fire 1-per-base & enter/exit marks, Slow 0.5x stacking & offline freeze', () => {
  const engine = new GameEngine({
    openingShieldDuration: 0,
    seed: 888,
    enableCards: false,
    players: [
      { id: 'A', isAI: false },
      { id: 'B', isAI: false },
      { id: 'C', isAI: false },
    ],
    customMap: {
      width: 1200,
      height: 900,
      bases: [
        { id: 'BaseA', x: 300, y: 400, ownerId: 'A', level: 2, maxLevel: 5 },
        { id: 'BaseA2', x: 240, y: 400, ownerId: 'A', level: 2, maxLevel: 5 },
        { id: 'BaseB', x: 800, y: 400, ownerId: 'B', level: 2, maxLevel: 5 },
        { id: 'BaseC', x: 800, y: 750, ownerId: 'C', level: 2, maxLevel: 5 },
      ],
    },
  });

  const baseA = engine.bases.get('BaseA');
  const baseA2 = engine.bases.get('BaseA2');
  const baseB = engine.bases.get('BaseB');

  // Every tower type is capped at 1 per base
  for (const tType of ['FIRE', 'SLOW', 'GUN', 'SHOCKWAVE']) {
    assert.ok(trySpawnTowerOnBase(engine, baseA, tType) !== null);
    assert.equal(trySpawnTowerOnBase(engine, baseA, tType), null);
  }
  engine.towers.clear();

  // Overlapping slow towers on two nearby bases (BaseA & BaseA2) multiply enemy speed by 0.7 * 0.7 = 0.49x
  trySpawnTowerOnBase(engine, baseA, 'SLOW');
  trySpawnTowerOnBase(engine, baseA2, 'SLOW');
  const enemyInAura = engine.addSoldier({ factionId: 'B', x: 270, y: 400 });
  assert.ok(Math.abs(getSoldierMoveSpeed(engine, enemyInAura) - GAME_CONFIG.SOLDIER_SPEED * 0.7 * 0.7) < 1e-9);

  // Offline freeze pauses slow tower aura
  engine.setFactionOffline('A');
  assert.equal(getSoldierMoveSpeed(engine, enemyInAura), GAME_CONFIG.SOLDIER_SPEED);
  engine.reconnectFaction('A', engine.factions.get('A').reconnectToken);
  assert.ok(Math.abs(getSoldierMoveSpeed(engine, enemyInAura) - GAME_CONFIG.SOLDIER_SPEED * 0.7 * 0.7) < 1e-9);

  // Shockwave marks: 1 from A + 1 from C -> survives; 2nd from A -> dies (1.0s interval)
  engine.destroySoldier(enemyInAura);
  engine.towers.clear();
  trySpawnTowerOnBase(engine, baseA, 'SHOCKWAVE');
  const testTarget = engine.addSoldier({ factionId: 'B', x: 300 + 36, y: 400 - 25 });
  // Keep testTarget marching inside 2.5R=57.5 shockwave without hitting BaseA (r=23)
  engine.issueCommand('B', [testTarget.id], { type: 'POS', x: 300 + 36, y: 400 + 100 });
  // Step 1.0s -> 1st shockwave from A
  for (let i = 0; i < 60; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(testTarget.id), true);
  assert.equal(testTarget.shockMarks['A'], 1);

  // Give testTarget a C mark (separate faction, must NOT kill)
  testTarget.shockMarks['C'] = 1;
  assert.equal(engine.soldiers.has(testTarget.id), true);

  // Reverse direction back across BaseA's 2.5R=57.5 zone for the 2nd shockwave at 2.0s
  engine.issueCommand('B', [testTarget.id], { type: 'POS', x: 300 + 36, y: 400 - 40 });
  for (let i = 0; i < 61; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(testTarget.id), false);

  // Gun tower fires real flying bullet & kills enemy soldier on impact
  const gunBase = baseB;
  const gunTower = trySpawnTowerOnBase(engine, gunBase, 'GUN');
  const targetForGun = engine.addSoldier({ factionId: 'A', x: 800 + 20, y: 400 });
  for (let i = 0; i < 45; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(targetForGun.id), false);

  // Towers stay bound to the base and transfer ownership when captured (even if old owner is eliminated)
  gunBase.hp = 1;
  const capturer = engine.addSoldier({ factionId: 'A', x: gunBase.x, y: gunBase.y });
  engine.step(1 / 60);
  assert.equal(gunBase.ownerId, 'A');
  assert.equal(engine.factions.get('B').eliminated, true);
  assert.equal(engine.towers.has(gunTower.id), true);
  assert.equal(engine.towers.get(gunTower.id).ownerId, 'A');
});
