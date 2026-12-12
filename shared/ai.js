import { GAME_CONFIG } from './config.js';

/**
 * Tactical AI controller for computer-controlled factions.
 * Uses only the public authoritative engine.issueCommand() interface.
 */
export class AIController {
  constructor(engine, options = {}) {
    this.engine = engine;
    this.decisionInterval = options.decisionInterval ?? 1.05;
    this.timer = 0;
  }

  update(dt) {
    if (this.engine.gameOver) return;
    this.timer += dt;
    if (this.timer < this.decisionInterval) return;
    this.timer = 0;

    for (const faction of this.engine.factions.values()) {
      if (!faction.isAI || faction.eliminated || !faction.online) continue;
      this.decideForFaction(faction.id);
    }
  }

  decideForFaction(factionId) {
    const engine = this.engine;
    const myBases = [];
    const targetableBases = [];

    for (const b of engine.bases.values()) {
      if (b.ownerId === factionId) myBases.push(b);
      else targetableBases.push(b);
    }
    if (myBases.length === 0) return;

    const idleSoldiers = [];
    for (const s of engine.soldiers.values()) {
      if (s.factionId === factionId && s.state === 'IDLE') {
        idleSoldiers.push(s);
      }
    }
    if (idleSoldiers.length < 4) return;

    // Priority 1: Emergency repair of owned 0-HP or heavily damaged base
    const damagedBases = myBases
      .filter((b) => b.hp < b.maxHp * 0.75)
      .sort((a, b) => a.hp - b.hp);

    if (damagedBases.length > 0) {
      const needy = damagedBases[0];
      const missing = needy.maxHp - needy.hp;
      // Prefer soldiers NOT already sitting in needy's own ring if another base can reinforce,
      // otherwise allow needy's own ring soldiers to heal a freshly captured/damaged base.
      const candidates = idleSoldiers
        .slice()
        .sort((a, b) => Math.hypot(a.x - needy.x, a.y - needy.y) - Math.hypot(b.x - needy.x, b.y - needy.y));
      const sendCount = Math.min(missing, Math.max(2, Math.floor(candidates.length * 0.5)));
      if (sendCount > 0) {
        engine.issueCommand(
          factionId,
          candidates.slice(0, sendCount).map((s) => s.id),
          { type: 'BASE', baseId: needy.id }
        );
        return;
      }
    }

    // Priority 2: Attack nearby neutral or vulnerable enemy base
    let bestPlan = null;
    for (const srcBase of myBases) {
      const localSoldiers = idleSoldiers.filter(
        (s) => Math.hypot(s.x - srcBase.x, s.y - srcBase.y) < 190
      );
      if (localSoldiers.length < 6) continue;

      for (const dst of targetableBases) {
        const dist = Math.hypot(dst.x - srcBase.x, dst.y - srcBase.y);
        let enemyDefenders = 0;
        for (const s of engine.soldiers.values()) {
          if (s.factionId !== factionId && Math.hypot(s.x - dst.x, s.y - dst.y) < 145) {
            enemyDefenders++;
          }
        }
        const effectiveCost = dst.hp + dst.upgradeProgress + enemyDefenders + 1;
        if (localSoldiers.length >= effectiveCost) {
          const dstMaxLv = dst.maxLevel ?? GAME_CONFIG.MAX_LEVEL;
          const score =
            effectiveCost * 11 + dist * 0.48 - dst.level * 15 - dstMaxLv * 12;
          if (!bestPlan || score < bestPlan.score) {
            bestPlan = {
              score,
              soldiers: localSoldiers,
              dst,
              needed: Math.min(localSoldiers.length - 1, effectiveCost + 2),
            };
          }
        }
      }
    }

    if (bestPlan && bestPlan.needed >= 2) {
      const batch = bestPlan.soldiers.slice(0, bestPlan.needed).map((s) => s.id);
      engine.issueCommand(factionId, batch, { type: 'BASE', baseId: bestPlan.dst.id });
      return;
    }

    // Priority 3: Upgrade a full-HP owned base that has not yet reached its own maxLevel ceiling
    const upgradeCandidates = myBases
      .filter((b) => b.hp === b.maxHp && b.level < (b.maxLevel ?? GAME_CONFIG.MAX_LEVEL))
      .sort((a, b) => a.level - b.level);

    if (upgradeCandidates.length > 0 && idleSoldiers.length >= 10) {
      const upBase = upgradeCandidates[0];
      const local = idleSoldiers
        .slice()
        .sort(
          (a, b) =>
            Math.hypot(a.x - upBase.x, a.y - upBase.y) - Math.hypot(b.x - upBase.x, b.y - upBase.y)
        );
      const remainingCost =
        GAME_CONFIG.LEVELS[upBase.level].upgradeCost - upBase.upgradeProgress;
      const sendCount = Math.min(remainingCost, Math.max(4, Math.floor(local.length * 0.55)));
      if (sendCount >= 3) {
        engine.issueCommand(
          factionId,
          local.slice(0, sendCount).map((s) => s.id),
          { type: 'BASE', baseId: upBase.id }
        );
      }
    }
  }
}
