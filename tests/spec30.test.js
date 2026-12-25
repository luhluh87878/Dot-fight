import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GAME_CONFIG,
  getBaseEffectiveRadius,
  indexToFactionCode,
} from '../shared/config.js';
import { GameEngine } from '../shared/engine.js';

function createCustomArena(seed = 12345, factionCount = 3) {
  const players = [];
  for (let i = 0; i < factionCount; i++) {
    players.push({ isAI: false, reconnectToken: `secret_${i}` });
  }
  const engine = new GameEngine({
    openingShieldDuration: 0,
    seed,
    players,
    customMap: { width: 1200, height: 900, bases: [] },
  });
  return engine;
}

test('Faction naming follows spreadsheet columns A..Z, AA, AB...', () => {
  assert.equal(indexToFactionCode(0), 'A');
  assert.equal(indexToFactionCode(25), 'Z');
  assert.equal(indexToFactionCode(26), 'AA');
  assert.equal(indexToFactionCode(27), 'AB');
  assert.equal(indexToFactionCode(51), 'AZ');
  assert.equal(indexToFactionCode(52), 'BA');
});

test('Events #1, #2, #3, #4: Movement mid-flight ownership flip, enemy collision, enemy base pass-through, friendly base pass-through', () => {
  const engine = createCustomArena(101, 2);
  // Keep A and B alive with safe home bases
  engine.addBase({ id: 'HomeA', x: 80, y: 80, ownerId: 'A', level: 1, hp: 12 });
  engine.addBase({ id: 'HomeB', x: 1120, y: 820, ownerId: 'B', level: 1, hp: 12 });

  // Event #1: Target base flips from B to A while A's soldier is en route -> continues and repairs damaged A base
  const contested = engine.addBase({ id: 'Target', x: 500, y: 200, ownerId: 'B', level: 1, hp: 1 });
  const a1 = engine.addSoldier({ factionId: 'A', x: 350, y: 200 });
  const a2 = engine.addSoldier({ factionId: 'A', x: 479, y: 200 }); // Right next to contested
  engine.issueCommand('A', [a1.id], { type: 'BASE', baseId: 'Target' });
  engine.issueCommand('A', [a2.id], { type: 'BASE', baseId: 'Target' });

  // Step until a2 captures Target (flips to A at 0 HP), verify a1 keeps moving and repairs it to 1 HP
  for (let i = 0; i < 180; i++) engine.step(1 / 60);
  assert.equal(contested.ownerId, 'A');
  assert.equal(contested.hp, 1);
  assert.equal(engine.soldiers.has(a1.id), false);

  // Event #2: Moving soldiers collide 1-to-1 with enemy soldiers along the path
  const ma = engine.addSoldier({ factionId: 'A', x: 300, y: 400 });
  const mb = engine.addSoldier({ factionId: 'B', x: 340, y: 400 });
  engine.issueCommand('A', [ma.id], { type: 'POS', x: 500, y: 400 });
  engine.issueCommand('B', [mb.id], { type: 'POS', x: 200, y: 400 });
  for (let i = 0; i < 60; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(ma.id), false);
  assert.equal(engine.soldiers.has(mb.id), false);

  // Event #3: Soldier passing over an enemy base en route to a map position triggers base attack & vanishes
  const enemyObstacle = engine.addBase({ id: 'EnemyMid', x: 400, y: 600, ownerId: 'B', level: 1, hp: 5 });
  const passerA = engine.addSoldier({ factionId: 'A', x: 350, y: 600 });
  engine.issueCommand('A', [passerA.id], { type: 'POS', x: 600, y: 600 });
  for (let i = 0; i < 90; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(passerA.id), false);
  assert.equal(enemyObstacle.hp, 4);

  // Event #4: Soldier passing over a damaged friendly base en route elsewhere does NOT repair, upgrade, or vanish
  const friendlyMid = engine.addBase({ id: 'FriendMid', x: 400, y: 750, ownerId: 'A', level: 1, hp: 5 });
  const friendlyPasser = engine.addSoldier({ factionId: 'A', x: 340, y: 750 });
  engine.issueCommand('A', [friendlyPasser.id], { type: 'POS', x: 520, y: 750 });
  for (let i = 0; i < 200; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(friendlyPasser.id), true);
  assert.equal(friendlyMid.hp, 5); // Unchanged!
  assert.ok(friendlyPasser.x > 500);
});

test('Events #5, #6, #7, #8, #20: Friendly base repair/upgrade node separation, attack during upgrade, and outward ring expansion', () => {
  const engine = createCustomArena(202, 2);
  const lv1MaxHp = GAME_CONFIG.LEVELS[1].maxHp;
  const lv1UpgCost = GAME_CONFIG.LEVELS[1].upgradeCost;

  engine.addBase({ id: 'HomeB', x: 1100, y: 800, ownerId: 'B', level: 1, hp: lv1MaxHp });
  const baseA = engine.addBase({ id: 'BaseA', x: 400, y: 400, ownerId: 'A', level: 1, hp: lv1MaxHp - 2 }); // missing 2 HP

  // Dispatch 5 soldiers in a single command to BaseA (missing only 2 HP)
  const repairBatch = [];
  for (let i = 0; i < 5; i++) {
    repairBatch.push(engine.addSoldier({ factionId: 'A', x: 345 - i * 8, y: 400 }).id);
  }
  engine.issueCommand('A', repairBatch, { type: 'BASE', baseId: 'BaseA' });
  for (let i = 0; i < 90; i++) engine.step(1 / 60);

  // Events #5 & #6: First 2 soldiers heal BaseA to full HP; remaining 3 do NOT spill over into upgradeProgress!
  assert.equal(baseA.hp, lv1MaxHp);
  assert.equal(baseA.upgradeProgress, 0);
  assert.equal(baseA.level, 1);

  // Now explicitly assign soldiers to upgrade BaseA
  const upgPart1 = [];
  for (let i = 0; i < 5; i++) {
    upgPart1.push(engine.addSoldier({ factionId: 'A', x: 350 - i * 6, y: 400 }).id);
  }
  engine.issueCommand('A', upgPart1, { type: 'BASE', baseId: 'BaseA' });
  for (let i = 0; i < 90; i++) engine.step(1 / 60);
  assert.equal(baseA.upgradeProgress, 5);
  assert.ok(getBaseEffectiveRadius(baseA) > GAME_CONFIG.LEVELS[1].radius);
  assert.ok(getBaseEffectiveRadius(baseA) < GAME_CONFIG.LEVELS[2].radius);

  // Event #8: Enemy attacks during upgrade -> deducts upgradeProgress first before HP!
  for (let i = 0; i < 7; i++) {
    const eb = engine.addSoldier({ factionId: 'B', x: 400, y: 400 });
    engine.issueCommand('B', [eb.id], { type: 'BASE', baseId: 'BaseA' });
    engine.step(1 / 60);
  }
  // 5 upgrade progress removed, then 2 HP removed -> HP = lv1MaxHp - 2, upgradeProgress = 0, level stays 1
  assert.equal(baseA.level, 1);
  assert.equal(baseA.upgradeProgress, 0);
  assert.equal(baseA.hp, lv1MaxHp - 2);

  // Heal back to full, place garrison soldiers, and complete upgrade to Lv2 (Events #7 & #20)
  baseA.hp = lv1MaxHp;
  baseA.requireUpgradeOrderAfter = 0;
  const gCountBefore = engine.getBaseGarrisonCount(baseA);
  const upgFull = [];
  for (let i = 0; i < lv1UpgCost; i++) {
    upgFull.push(engine.addSoldier({ factionId: 'A', x: 400, y: 400 }).id);
  }
  engine.issueCommand('A', upgFull, { type: 'BASE', baseId: 'BaseA' });
  engine.step(1 / 60);

  assert.equal(baseA.level, 2);
  assert.equal(baseA.hp, GAME_CONFIG.LEVELS[2].maxHp);
  assert.equal(baseA.upgradeProgress, 0);
  // Garrison soldier count unchanged, rings rebuilt for level 2 (2 concentric rings)
  assert.equal(engine.getBaseGarrisonCount(baseA), gCountBefore);
  assert.equal(baseA.ringSlots.length, 2);
});

test('Events #9, #10, #11 & Rule A4: 0-HP capture, repeated 0-HP flip, simultaneous multi-faction attack, and center newborn recapture', () => {
  const engine = createCustomArena(303, 3);
  engine.addBase({ id: 'HomeA', x: 100, y: 100, ownerId: 'A', level: 1, hp: 12 });
  engine.addBase({ id: 'HomeB', x: 1100, y: 100, ownerId: 'B', level: 1, hp: 12 });
  engine.addBase({ id: 'HomeC', x: 600, y: 800, ownerId: 'C', level: 1, hp: 12 });

  const mid = engine.addBase({ id: 'Mid', x: 600, y: 400, ownerId: null, level: 2, hp: 1 });

  // Event #9: HP reaching 0 flips ownership immediately while keeping level=2 and hp=0
  engine.addSoldier({ factionId: 'A', x: 605, y: 400 });
  engine.step(1 / 60);
  assert.equal(mid.ownerId, 'A');
  assert.equal(mid.hp, 0);
  assert.equal(mid.level, 2);

  // Event #10: Already 0-HP base immediately flips to next touching enemy faction
  engine.addSoldier({ factionId: 'B', x: 605, y: 400 });
  engine.step(1 / 60);
  assert.equal(mid.ownerId, 'B');
  assert.equal(mid.hp, 0);

  // Event #11: Multi-faction simultaneous attack from opposite edges of a neutral base
  const winners = new Set();
  for (let trialSeed = 1; trialSeed <= 20; trialSeed++) {
    const sim = createCustomArena(trialSeed * 97, 3);
    sim.addBase({ id: 'HA', x: 100, y: 100, ownerId: 'A', level: 1, hp: 12 });
    sim.addBase({ id: 'HC', x: 1100, y: 100, ownerId: 'C', level: 1, hp: 12 });
    const contested = sim.addBase({ id: 'Multi', x: 600, y: 250, ownerId: null, level: 1, hp: 2 });
    // Opposite sides of Lv1 base (radius 18): distance between soldiers is 36 > 9 so they hit the base, not each other
    sim.addSoldier({ factionId: 'A', x: 618, y: 250 });
    sim.addSoldier({ factionId: 'C', x: 582, y: 250 });
    sim.step(1 / 60);
    assert.ok(contested.ownerId === 'A' || contested.ownerId === 'C');
    assert.equal(contested.hp, 0);
    winners.add(contested.ownerId);
  }
  // Verify random event ordering allows either A or C to deal the decisive 2nd blow across seeds
  assert.equal(winners.size, 2);

  // Rule A4: Newborn A soldier still inside base circle when B captures 0-HP base immediately sacrifices itself to recapture
  const flipBase = engine.addBase({ id: 'Flip', x: 300, y: 300, ownerId: 'A', level: 1, hp: 0 });
  const newbornA = engine.spawnGarrisonSoldier(flipBase, false); // at center (300, 300)
  // Manually place B touching outer edge, execute B capture
  engine.handleBaseCapture(flipBase, 'A', 'B');
  assert.equal(flipBase.ownerId, 'B');
  assert.equal(engine.soldiers.has(newbornA.id), true);
  // Next step: newbornA (still inside Flip's solid circle) contacts enemy 0-HP Flip and recaptures for A!
  engine.step(1 / 60);
  assert.equal(flipBase.ownerId, 'A');
  assert.equal(engine.soldiers.has(newbornA.id), false);
});

test('Events #12, #13: Simultaneous multi-soldier collision is strictly 1-to-1 and invalidates dead soldier collisions', () => {
  const engine = createCustomArena(404, 2);
  engine.addBase({ id: 'HomeA', x: 100, y: 100, ownerId: 'A', level: 1, hp: 12 });
  engine.addBase({ id: 'HomeB', x: 1100, y: 800, ownerId: 'B', level: 1, hp: 12 });

  // 3 A soldiers overlap 1 B soldier at the exact same tick
  const a1 = engine.addSoldier({ factionId: 'A', x: 500, y: 500 });
  const a2 = engine.addSoldier({ factionId: 'A', x: 501, y: 500 });
  const a3 = engine.addSoldier({ factionId: 'A', x: 500, y: 501 });
  const b1 = engine.addSoldier({ factionId: 'B', x: 500, y: 500 });

  engine.step(1 / 60);

  // Exactly 1 B soldier and 1 A soldier die; 2 A soldiers MUST survive!
  assert.equal(engine.soldiers.has(b1.id), false);
  const survivingA = [a1, a2, a3].filter((s) => engine.soldiers.has(s.id));
  assert.equal(survivingA.length, 2);
});

test('Events #14, #15, #16, #17 & Rule A2: Selection passivity, re-ordering, auto-attack retarget/stop-in-place, independent square formations', () => {
  const engine = createCustomArena(505, 2);
  engine.addBase({ id: 'HomeA', x: 100, y: 100, ownerId: 'A', level: 1, hp: 12 });
  engine.addBase({ id: 'HomeB', x: 1100, y: 800, ownerId: 'B', level: 1, hp: 12 });

  // Circular diameter selection does NOT alter movement or command
  const mover = engine.addSoldier({ factionId: 'A', x: 300, y: 300 });
  engine.issueCommand('A', [mover.id], { type: 'POS', x: 600, y: 300 });
  const sel = engine.selectSoldiersInDiameterCircle('A', 280, 300, 320, 300);
  assert.deepEqual(sel, [mover.id]);
  assert.equal(mover.state, 'MOVING');
  assert.equal(mover.command.targetX, 600);

  // Event #14: Re-ordering immediately cancels old target
  engine.issueCommand('A', [mover.id], { type: 'POS', x: 300, y: 500 });
  assert.equal(mover.command.targetX, 300);
  assert.equal(mover.command.targetY, 500);

  // Events #16 & #17: Two separate batches sent to same coordinate form independent overlapping square formations
  const batch1 = [
    engine.addSoldier({ factionId: 'A', x: 400, y: 400 }).id,
    engine.addSoldier({ factionId: 'A', x: 410, y: 400 }).id,
    engine.addSoldier({ factionId: 'A', x: 420, y: 400 }).id,
    engine.addSoldier({ factionId: 'A', x: 430, y: 400 }).id,
  ];
  const batch2 = [
    engine.addSoldier({ factionId: 'A', x: 400, y: 440 }).id,
    engine.addSoldier({ factionId: 'A', x: 410, y: 440 }).id,
  ];
  engine.issueCommand('A', batch1, { type: 'POS', x: 420, y: 420 });
  engine.issueCommand('A', batch2, { type: 'POS', x: 420, y: 420 });
  for (let i = 0; i < 60; i++) engine.step(1 / 60);
  for (const id of [...batch1, ...batch2]) {
    assert.equal(engine.soldiers.get(id).state, 'IDLE');
  }

  // Event #15 & Rule A2: Garrisoned soldier steps out to auto-attack, target vanishes -> detaches & stops in place
  const gBase = engine.addBase({ id: 'GuardBase', x: 700, y: 300, ownerId: 'A', level: 1, hp: 12 });
  const guard = engine.spawnGarrisonSoldier(gBase, true);
  const origX = guard.x;
  const origY = guard.y;
  const bait = engine.addSoldier({ factionId: 'B', x: origX + 40, y: origY });

  engine.step(1 / 60);
  assert.equal(guard.state, 'AUTO_ATTACK');
  assert.equal(guard.garrison, null); // Detached from base ring!

  // Bait disappears before contact
  engine.destroySoldier(bait);
  engine.step(1 / 60);
  assert.equal(guard.state, 'IDLE');
  const stoppedX = guard.x;
  const stoppedY = guard.y;
  // Stays in place rather than walking back to GuardBase ring!
  engine.step(1 / 60);
  assert.equal(guard.x, stoppedX);
  assert.equal(guard.y, stoppedY);
});

test('Events #18, #19, #21, #22, #23: Max-level outer ring, inner-ring priority refill, simultaneous produce/capture, over-cap preservation', () => {
  const engine = createCustomArena(606, 2);
  engine.addBase({ id: 'HomeB', x: 1100, y: 800, ownerId: 'B', level: 1, hp: 12 });
  const maxBase = engine.addBase({
    id: 'MaxA',
    x: 400,
    y: 400,
    ownerId: 'A',
    level: GAME_CONFIG.MAX_LEVEL,
    hp: GAME_CONFIG.LEVELS[GAME_CONFIG.MAX_LEVEL].maxHp,
  });

  // Fill all normal concentric rings of Lv5 base (140 capacity)
  const cap = GAME_CONFIG.LEVELS[GAME_CONFIG.MAX_LEVEL].capacity;
  for (let i = 0; i < cap; i++) {
    engine.spawnGarrisonSoldier(maxBase, true);
  }
  assert.equal(engine.canBaseProduce(maxBase), false);

  // Event #18: Extra soldiers sent to full max-level friendly base do NOT vanish; they enter outerRing
  const extra1 = engine.addSoldier({ factionId: 'A', x: 400 + 48, y: 400 });
  const extra2 = engine.addSoldier({ factionId: 'A', x: 400 - 48, y: 400 });
  engine.issueCommand('A', [extra1.id, extra2.id], { type: 'BASE', baseId: 'MaxA' });
  for (let i = 0; i < 10; i++) engine.step(1 / 60);
  assert.equal(engine.soldiers.has(extra1.id), true);
  assert.equal(maxBase.outerRing.length, 2);
  assert.equal(engine.canBaseProduce(maxBase), false);

  // Event #19: Dispatching 1 soldier from Ring 0 immediately pulls 1 soldier from outerRing into Ring 0
  const innerSoldierId = maxBase.ringSlots[0][0];
  engine.issueCommand('A', [innerSoldierId], { type: 'POS', x: 150, y: 150 });
  assert.equal(maxBase.ringSlots[0].includes(null), false); // Inner ring refilled immediately!
  assert.equal(maxBase.outerRing.length, 1);

  // Event #23: Losing a base drops faction population cap below current soldiers -> NO soldiers deleted, production stops
  const secondBase = engine.addBase({ id: 'SubA', x: 200, y: 700, ownerId: 'A', level: 1, hp: 1 });
  // Add soldiers so total A soldiers > 1 * K(2) (175)
  while (engine.factions.get('A').soldierCount < 185) {
    engine.addSoldier({ factionId: 'A', x: 150, y: 200 });
  }
  const countBeforeLoss = engine.factions.get('A').soldierCount;
  // B captures SubA (1 soldier used by B)
  engine.addSoldier({ factionId: 'B', x: 202, y: 700 });
  engine.step(1 / 60);
  assert.equal(secondBase.ownerId, 'B');
  assert.equal(engine.factions.get('A').soldierCount, countBeforeLoss); // Zero soldiers deleted!
  assert.ok(engine.factions.get('A').soldierCount > engine.factions.get('A').populationCap);
  assert.equal(maxBase.isProducing, false);

  // Event #22: Simultaneous production timer ready & enemy capture on the same tick
  const raceBase = engine.addBase({ id: 'Race', x: 750, y: 500, ownerId: 'B', level: 1, hp: 1 });
  raceBase.productionTimer = GAME_CONFIG.LEVELS[1].prodInterval; // Ready this tick
  engine.addSoldier({ factionId: 'A', x: 755, y: 500 }); // Touching this tick
  engine.step(1 / 60);
  // Either B produced right before flip (and newborn B is at center) OR flip happened first and invalidated B's produce!
  const produceLogs = engine.eventLog.filter((e) => e.type === 'PRODUCE' && e.baseId === 'Race');
  assert.equal(produceLogs.length, 1);
  assert.ok(produceLogs[0].status === 'EXECUTED' || produceLogs[0].status === 'INVALIDATED');
});

test('Events #24, #25, #26, #27, #28, #29, #30: Offline freeze, vulnerable while frozen, auth reconnect, elimination cleanup & event invalidation', () => {
  const engine = createCustomArena(707, 3);
  const baseA = engine.addBase({ id: 'BaseA', x: 200, y: 200, ownerId: 'A', level: 1, hp: 2 });
  const baseB = engine.addBase({ id: 'BaseB', x: 600, y: 200, ownerId: 'B', level: 1, hp: 12 });
  const baseC = engine.addBase({ id: 'BaseC', x: 900, y: 600, ownerId: 'C', level: 1, hp: 1 });

  const sA1 = engine.addSoldier({ factionId: 'A', x: 260, y: 200 });
  const sA2 = engine.addSoldier({ factionId: 'A', x: 280, y: 200 });
  engine.issueCommand('A', [sA1.id, sA2.id], { type: 'POS', x: 500, y: 200 });
  baseA.productionTimer = 1.2;

  // Event #24: Player A goes offline -> frozen, timer reset to 0, retains color/faction/HP
  engine.setFactionOffline('A');
  assert.equal(engine.factions.get('A').online, false);
  assert.equal(baseA.ownerId, 'A');
  assert.equal(baseA.productionTimer, 0);
  assert.equal(sA1.state, 'FROZEN');

  const frozenX = sA1.x;
  engine.step(1 / 60);
  assert.equal(sA1.x, frozenX); // Does not move!

  // Event #25: Frozen soldiers & bases can still be attacked
  const attackerB = engine.addSoldier({ factionId: 'B', x: sA1.x + 2, y: sA1.y });
  engine.step(1 / 60);
  assert.equal(engine.soldiers.has(sA1.id), false);
  assert.equal(engine.soldiers.has(attackerB.id), false);

  // Event #26: Wrong token cannot unfreeze A; authentic token unfreezes A
  const badAuth = engine.reconnectFaction('A', 'wrong_token');
  assert.equal(badAuth.ok, false);
  assert.equal(engine.factions.get('A').online, false);

  const goodAuth = engine.reconnectFaction('A', 'secret_0');
  assert.equal(goodAuth.ok, true);
  assert.equal(engine.factions.get('A').online, true);

  // Event #27: Reconnected soldier returns to IDLE and does NOT resume old move command
  assert.equal(sA2.state, 'IDLE');
  assert.equal(sA2.command.type, 'NONE');

  // Events #28, #29, #30: Player C loses last base -> C eliminated, C's remaining soldiers vanish, pending C events invalidated
  const sC_far = engine.addSoldier({ factionId: 'C', x: 450, y: 450 });
  const killerB = engine.addSoldier({ factionId: 'B', x: 902, y: 600 }); // Kills BaseC (1 HP)
  engine.step(1 / 60);

  assert.equal(baseC.ownerId, 'B');
  assert.equal(engine.factions.get('C').eliminated, true);
  assert.equal(engine.soldiers.has(sC_far.id), false); // Eliminated player's remaining soldiers immediately removed!

  // Disconnect A and eliminate A while offline -> reconnect returns ELIMINATED (Rule D3)
  engine.setFactionOffline('A');
  engine.addSoldier({ factionId: 'B', x: 202, y: 200 });
  engine.addSoldier({ factionId: 'B', x: 200, y: 202 });
  // Add neutral base to confirm gray neutral bases do NOT block B's victory!
  engine.addBase({ id: 'GrayNeutral', x: 500, y: 700, ownerId: null, level: 3, hp: 30 });
  engine.step(1 / 60);

  assert.equal(engine.factions.get('A').eliminated, true);
  assert.equal(engine.gameOver, true);
  assert.equal(engine.winnerFactionId, 'B');

  const afterElimReconnect = engine.reconnectFaction('A', 'secret_0');
  assert.equal(afterElimReconnect.ok, false);
  assert.equal(afterElimReconnect.reason, 'ELIMINATED');
});

import { getNormalRingRadius, getOuterRingRadius } from '../shared/config.js';
import { evaluatePlayerPotentials, generateMap } from '../shared/mapGen.js';
import { SeededRNG } from '../shared/prng.js';

test('Stepped concentric ring counts and growing innermost ring radii', () => {
  assert.equal(GAME_CONFIG.LEVELS[1].rings.length, 1);
  assert.equal(GAME_CONFIG.LEVELS[2].rings.length, 2);
  assert.equal(GAME_CONFIG.LEVELS[3].rings.length, 2);
  assert.equal(GAME_CONFIG.LEVELS[4].rings.length, 3);
  assert.equal(GAME_CONFIG.LEVELS[5].rings.length, 3);

  for (let lv = 1; lv < GAME_CONFIG.MAX_LEVEL; lv++) {
    assert.ok(
      GAME_CONFIG.LEVELS[lv + 1].radius > GAME_CONFIG.LEVELS[lv].radius,
      `Base solid radius must grow from Lv${lv} to Lv${lv + 1}`
    );
    assert.ok(
      getNormalRingRadius(lv + 1, 0) > getNormalRingRadius(lv, 0),
      `Innermost concentric ring must grow larger from Lv${lv} to Lv${lv + 1}`
    );
  }
});

test('Per-base maxLevel ceiling caps upgrades and joins concentric formation at base.maxLevel', () => {
  const engine = createCustomArena(808, 2);
  engine.addBase({ id: 'HomeB', x: 900, y: 700, ownerId: 'B', level: 1, maxLevel: 3 });

  // Base capped at maxLevel = 2 (only 1 upgrade step possible: Lv1 -> Lv2)
  const cappedBase = engine.addBase({
    id: 'Cap2',
    x: 350,
    y: 350,
    ownerId: 'A',
    level: 1,
    maxLevel: 2,
  });

  // Upgrade Cap2 from Lv1 to Lv2
  const upgCost1 = GAME_CONFIG.LEVELS[1].upgradeCost;
  const batch1 = [];
  for (let i = 0; i < upgCost1; i++) {
    batch1.push(engine.addSoldier({ factionId: 'A', x: 350, y: 350 }).id);
  }
  engine.issueCommand('A', batch1, { type: 'BASE', baseId: 'Cap2' });
  engine.step(1 / 60);
  assert.equal(cappedBase.level, 2);
  assert.equal(cappedBase.maxLevel, 2);

  // Now send a NEW order to Cap2 (which is at its own maxLevel = 2, full HP):
  // Soldiers MUST NOT be consumed for Lv3 upgrade; they must survive and join Cap2's concentric ring!
  const reinforce = [
    engine.addSoldier({ factionId: 'A', x: 355, y: 350 }).id,
    engine.addSoldier({ factionId: 'A', x: 345, y: 350 }).id,
  ];
  engine.issueCommand('A', reinforce, { type: 'BASE', baseId: 'Cap2' });
  engine.step(1 / 60);

  assert.equal(cappedBase.level, 2);
  assert.equal(cappedBase.upgradeProgress, 0);
  assert.equal(engine.soldiers.has(reinforce[0]), true);
  assert.equal(engine.soldiers.has(reinforce[1]), true);
  assert.equal(engine.getBaseGarrisonCount(cappedBase), 2);
});

test('Map generator produces diverse maxLevels, tight zero-waste bounds, non-overlap, and balanced player potentials', () => {
  for (const pCount of [2, 4, 7, 12]) {
    let sawVariedHomeCeilings = false;

    for (let seed = 1; seed <= 8; seed++) {
      const rng = new SeededRNG(seed * 131 + pCount * 17);
      const map = generateMap(pCount, rng);

      // 1. Varied maxLevel ceilings across bases (not all bases can reach Level 5)
      const ceilings = new Set(map.bases.map((b) => b.maxLevel));
      assert.ok(ceilings.size >= 3, `Expected diverse maxLevel ceilings, got ${[...ceilings]}`);

      const homes = map.bases.filter((b) => b.factionIndex !== null);
      assert.equal(homes.length, pCount);
      if (new Set(homes.map((h) => h.maxLevel)).size > 1) {
        sawVariedHomeCeilings = true;
      }

      // 2. Non-overlapping max-level dashed circles across all base pairs
      for (let i = 0; i < map.bases.length; i++) {
        for (let j = i + 1; j < map.bases.length; j++) {
          const a = map.bases[i];
          const b = map.bases[j];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const rA = GAME_CONFIG.LEVELS[a.maxLevel].radius;
          const rB = GAME_CONFIG.LEVELS[b.maxLevel].radius;
          assert.ok(dist > rA + rB + 20, `Bases ${a.id} and ${b.id} max circles too close`);
        }
      }

      // 3. Tight bounding-box cropping (no wasted empty margin strips on any of the 4 sides)
      const maxEdgeSlack = getOuterRingRadius(GAME_CONFIG.MAX_LEVEL) + 30;
      const minLeft = Math.min(...map.bases.map((b) => b.x));
      const minTop = Math.min(...map.bases.map((b) => b.y));
      const minRight = Math.min(...map.bases.map((b) => map.width - b.x));
      const minBottom = Math.min(...map.bases.map((b) => map.height - b.y));
      assert.ok(minLeft <= maxEdgeSlack && minRight <= maxEdgeSlack);
      assert.ok(minTop <= maxEdgeSlack && minBottom <= maxEdgeSlack);

      // 4. Hoarding safety: at least 70% of bases must be far enough from ALL neighbors
      //    that freshly spawned garrison soldiers will NOT auto-attack neighbors when idle!
      let safeHoardBases = 0;
      for (let i = 0; i < map.bases.length; i++) {
        const a = map.bases[i];
        const ringA = getNormalRingRadius(a.maxLevel, GAME_CONFIG.LEVELS[a.maxLevel].rings.length - 1);
        let safe = true;
        for (let j = 0; j < map.bases.length; j++) {
          if (i === j) continue;
          const b = map.bases[j];
          const ringB = getNormalRingRadius(b.maxLevel, GAME_CONFIG.LEVELS[b.maxLevel].rings.length - 1);
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const soldierToSoldierSurface = dist - ringA - ringB - 2 * GAME_CONFIG.SOLDIER_RADIUS;
          const soldierToBaseSurface =
            dist - ringA - GAME_CONFIG.LEVELS[b.maxLevel].radius - GAME_CONFIG.SOLDIER_RADIUS;
          if (
            soldierToSoldierSurface <= GAME_CONFIG.AUTO_ATTACK_RANGE ||
            soldierToBaseSurface <= GAME_CONFIG.AUTO_ATTACK_RANGE
          ) {
            safe = false;
            break;
          }
        }
        if (safe) safeHoardBases++;
      }
      assert.ok(
        safeHoardBases / map.bases.length >= 0.7,
        `Only ${safeHoardBases}/${map.bases.length} bases can safely hoard troops without immediate auto-aggro`
      );

      // 5. Compensatory development potential fairness across all players
      const pot = evaluatePlayerPotentials(map.bases, pCount, map.neighborhoodRadius);
      assert.ok(
        pot.relativeSpread < 0.14,
        `Potential spread too high (${pot.relativeSpread.toFixed(3)}) for pCount=${pCount}, seed=${seed}`
      );
      for (let i = 0; i < pCount; i++) {
        assert.ok(pot.localCounts[i] >= 1, `Player ${i} spawned in barren area`);
      }
    }

    if (pCount >= 3) {
      assert.ok(sawVariedHomeCeilings, 'Expected randomized player home maxLevel ceilings');
    }
  }
});
