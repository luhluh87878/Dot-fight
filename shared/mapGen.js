import {
  GAME_CONFIG,
  getMaxNormalRingRadius,
  getOuterRingRadius,
} from './config.js';

/**
 * Computes a point on a rounded-rectangle (superellipse) perimeter so player bases
 * hug the rectangular battlefield naturally without leaving dead empty corners.
 */
function superellipsePoint(theta, rx, ry, exponent = 2.5) {
  const ct = Math.cos(theta);
  const st = Math.sin(theta);
  const powC = Math.sign(ct) * Math.pow(Math.abs(ct), 2 / exponent);
  const powS = Math.sign(st) * Math.pow(Math.abs(st), 2 / exponent);
  return {
    x: powC * rx,
    y: powS * ry,
  };
}

function isInsideActiveZone(dx, dy, rx, ry, exponent = 2.5, scale = 1.08) {
  const nx = Math.abs(dx) / (rx * scale);
  const ny = Math.abs(dy) / (ry * scale);
  return Math.pow(nx, exponent) + Math.pow(ny, exponent) <= 1;
}

function getFootprintRadius(maxLevel) {
  return getMaxNormalRingRadius(maxLevel);
}

/**
 * Evaluates each player's total accessible development potential:
 * combines their starting base's maxLevel ceiling with proximity-weighted nearby
 * neutral bases' count, initial level, and maxLevel (dashed circle upgrade potential).
 */
export function evaluatePlayerPotentials(bases, playerCount, neighborhoodRadius) {
  const players = bases.filter((b) => b.factionIndex !== null && b.factionIndex !== undefined);
  const neutrals = bases.filter((b) => b.factionIndex === null || b.factionIndex === undefined);

  const scores = new Array(playerCount).fill(0);
  const localCounts = new Array(playerCount).fill(0);

  for (const p of players) {
    // Home base value: starting Lv1 + its maxLevel ceiling
    scores[p.factionIndex] += 4.0 + 3.25 * p.maxLevel;
  }

  for (const nb of neutrals) {
    // Base presence + initial level + upgradeable maxLevel ceiling
    const baseVal = 3.0 + 1.45 * nb.level + 2.85 * nb.maxLevel;

    const rawProx = new Array(playerCount).fill(0);
    let sumProx = 0;
    for (const p of players) {
      const dist = Math.hypot(nb.x - p.x, nb.y - p.y);
      if (dist <= neighborhoodRadius * 1.15) {
        localCounts[p.factionIndex]++;
      }
      const inv = 1 / Math.pow(dist + 48, 2.35);
      rawProx[p.factionIndex] = inv;
      sumProx += inv;
    }

    const avgProx = sumProx / Math.max(1, playerCount);
    for (const p of players) {
      const dist = Math.hypot(nb.x - p.x, nb.y - p.y);
      const localDecay = Math.exp(-Math.pow(dist / neighborhoodRadius, 2));
      const relShare = avgProx > 0 ? rawProx[p.factionIndex] / avgProx : 1;
      const weight = localDecay * (0.42 + 0.58 * Math.min(2.6, relShare));
      scores[p.factionIndex] += weight * baseVal;
    }
  }

  let minScore = Infinity;
  let maxScore = -Infinity;
  let sum = 0;
  for (const s of scores) {
    if (s < minScore) minScore = s;
    if (s > maxScore) maxScore = s;
    sum += s;
  }
  const mean = sum / Math.max(1, playerCount);
  let variance = 0;
  for (const s of scores) {
    variance += (s - mean) ** 2;
  }
  const stdDev = Math.sqrt(variance / Math.max(1, playerCount));

  return {
    scores,
    localCounts,
    minScore,
    maxScore,
    mean,
    spread: maxScore - minScore,
    relativeSpread: mean > 0 ? (maxScore - minScore) / mean : 0,
    stdDev,
  };
}

/**
 * Generates a compact, zero-waste battlefield with:
 * - Individual per-base maxLevel ceilings (1..5, not every base reaches level 5)
 * - Randomized player starting base maxLevel (2..5) compensated by surrounding neutral bases
 * - Balanced local neutral count, initial level, and maxLevel upgrade space across all players
 * - Active zone placement + tight bounding-box cropping so no dead corners or wasted voids exist
 */
export function generateMap(playerCount, rng, options = {}) {
  let bestMap = null;
  let bestSpread = Infinity;
  const maxCandidates = 4;

  for (let c = 0; c < maxCandidates; c++) {
    const candidate = buildCandidateMap(playerCount, rng, options);
    if (candidate.relativeSpread < bestSpread) {
      bestSpread = candidate.relativeSpread;
      bestMap = candidate;
    }
    if (bestSpread <= 0.065) break;
  }

  return bestMap;
}

function buildCandidateMap(playerCount, rng, options = {}) {
  const pCount = Math.max(2, playerCount);

  // Spacing tailored so garrisoned soldiers can stockpile troops safely without
  // immediately auto-attacking neighboring bases or neighboring garrison rings.
  const ringCorridorGap = 72;
  const avgPlayerArcSpacing = pCount <= 3 ? 255 : pCount <= 8 ? 238 : 225;
  const approxPerim = pCount * avgPlayerArcSpacing;
  const baseRadius = Math.max(245, approxPerim / (2 * Math.PI));

  // Balanced aspect ratio (~1.10) avoids giving top/bottom players shorter center access than left/right players
  const rx = Math.round(baseRadius * 1.08);
  const ry = Math.round(baseRadius * 0.98);

  const tempCx = rx + 260;
  const tempCy = ry + 260;

  const bases = [];
  let nextBaseId = 1;

  const lv8Radius = GAME_CONFIG.LEVELS[GAME_CONFIG.MAX_LEVEL].radius;
  const minLv8CenterDist = 2 * lv8Radius + 14; // Guarantees even two adjacent Lv8 solid circles never touch/overlap

  const canFitAt = (x, y, maxLv, ignoreBase = null) => {
    const rA = getFootprintRadius(maxLv);
    for (const b of bases) {
      if (b === ignoreBase) continue;
      const rB = getFootprintRadius(b.maxLevel);
      const minDist = Math.max(minLv8CenterDist, rA + rB + ringCorridorGap);
      const dx = b.x - x;
      const dy = b.y - y;
      if (dx * dx + dy * dy < minDist * minDist) {
        return false;
      }
    }
    return true;
  };

  // ---------------------------------------------------------------------------
  // 1. Place Player Starting Bases (Level 1, randomized maxLevel in 2..5)
  // ---------------------------------------------------------------------------
  const homeMaxPool = [2, 3, 3, 4, 4, 5];
  const angleOffset = rng.next() * Math.PI * 2;

  for (let i = 0; i < pCount; i++) {
    // Subtle angular jitter keeps map natural while preserving fair neighbor spacing
    const jitterTheta = rng.nextRange(-0.045, 0.045) * ((2 * Math.PI) / pCount);
    const radialScale = rng.nextRange(0.95, 1.04);
    const theta = angleOffset + (i * 2 * Math.PI) / pCount + jitterTheta;
    const pt = superellipsePoint(theta, rx * radialScale, ry * radialScale, 2.5);

    const homeMaxLv = homeMaxPool[rng.nextInt(0, homeMaxPool.length)];
    bases.push({
      id: `B${nextBaseId++}`,
      x: tempCx + pt.x,
      y: tempCy + pt.y,
      factionIndex: i,
      level: 1,
      maxLevel: homeMaxLv,
      hp: GAME_CONFIG.LEVELS[1].maxHp,
    });
  }

  // Ensure variety in home base maxLevels when pCount >= 3 so players see varied ceilings
  if (pCount >= 3) {
    const distinctHomeMax = new Set(bases.map((b) => b.maxLevel));
    if (distinctHomeMax.size === 1) {
      const idx = rng.nextInt(0, pCount);
      bases[idx].maxLevel = bases[idx].maxLevel >= 4 ? 2 : 4;
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Seed Local Expansion Neutrals Near Every Player (Compensatory initial seed)
  // ---------------------------------------------------------------------------
  const localPerPlayer = pCount <= 4 ? 2 : pCount <= 10 ? 2 : 1;
  const playerBases = bases.slice(0, pCount);

  for (let i = 0; i < pCount; i++) {
    const home = playerBases[i];
    const toCenterAngle = Math.atan2(tempCy - home.y, tempCx - home.x);

    // If home rolled a low maxLevel (e.g. 2), bias initial local neutrals higher (4..5) and vice versa
    const preferredMax =
      home.maxLevel <= 2 ? [4, 5, 3] : home.maxLevel === 3 ? [3, 4, 2] : [2, 1, 3];

    let placedForPlayer = 0;
    for (let slot = 0; slot < localPerPlayer; slot++) {
      const sideSign = slot % 2 === 0 ? 1 : -1;
      for (let attempt = 0; attempt < 45; attempt++) {
        const angleSpread =
          slot === 0
            ? rng.nextRange(-0.55, 0.55)
            : sideSign * rng.nextRange(0.35, 1.05);
        const ang = toCenterAngle + angleSpread;
        const candMaxLv = preferredMax[(slot + attempt) % preferredMax.length];
        const minR =
          getFootprintRadius(Math.max(home.maxLevel, 4)) +
          getFootprintRadius(candMaxLv) +
          ringCorridorGap +
          6;
        const dist = rng.nextRange(minR, minR + 52);
        const nx = home.x + Math.cos(ang) * dist;
        const ny = home.y + Math.sin(ang) * dist;

        if (!isInsideActiveZone(nx - tempCx, ny - tempCy, rx, ry, 2.5, 1.06)) continue;
        if (!canFitAt(nx, ny, candMaxLv)) continue;

        const initLv = candMaxLv >= 3 && rng.next() < 0.35 ? 2 : 1;
        bases.push({
          id: `B${nextBaseId++}`,
          x: nx,
          y: ny,
          factionIndex: null,
          level: initLv,
          maxLevel: candMaxLv,
          hp: GAME_CONFIG.LEVELS[initLv].maxHp,
        });
        placedForPlayer++;
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Seed Central High-Value Contested Strongholds + Fill Active Interior Gaps
  // ---------------------------------------------------------------------------
  // Central contested hub(s) so the center is always strategically rewarding
  for (let attempt = 0; attempt < 40; attempt++) {
    const cxOff = rng.nextRange(-rx * 0.22, rx * 0.22);
    const cyOff = rng.nextRange(-ry * 0.22, ry * 0.22);
    const maxLv = rng.next() < 0.65 ? 5 : 4;
    if (canFitAt(tempCx + cxOff, tempCy + cyOff, maxLv)) {
      const initLv = rng.next() < 0.5 ? 3 : 2;
      bases.push({
        id: `B${nextBaseId++}`,
        x: tempCx + cxOff,
        y: tempCy + cyOff,
        factionIndex: null,
        level: initLv,
        maxLevel: maxLv,
        hp: GAME_CONFIG.LEVELS[initLv].maxHp,
      });
      break;
    }
  }

  const neighborhoodRadius = Math.max(210, Math.min(360, Math.hypot(rx, ry) * 0.72));

  // Gap-filling pass across the active interior: place bases where lowest-potential players benefit
  const targetTotalNeutrals =
    options.neutralCount !== undefined
      ? options.neutralCount
      : Math.max(6, Math.round(pCount * 2.6 + 3));

  const maxLevelChoices = [1, 2, 2, 3, 3, 4, 5];
  const fillRounds = targetTotalNeutrals * 35;

  for (
    let round = 0;
    round < fillRounds && bases.length - pCount < targetTotalNeutrals;
    round++
  ) {
    const livePot = evaluatePlayerPotentials(bases, pCount, neighborhoodRadius);
    let poorestIdx = 0;
    for (let i = 1; i < pCount; i++) {
      if (livePot.scores[i] < livePot.scores[poorestIdx]) poorestIdx = i;
    }
    const poorestHome = playerBases[poorestIdx];

    let bestCand = null;
    let bestTargetScore = Infinity;

    for (let sample = 0; sample < 6; sample++) {
      let dx;
      let dy;
      if (sample < 3) {
        // Focus directly around poorest player's sector inward toward arena
        const toMid = Math.atan2(tempCy - poorestHome.y, tempCx - poorestHome.x);
        const ang = toMid + rng.nextRange(-1.15, 1.15);
        const rad = rng.nextRange(105, Math.min(260, neighborhoodRadius * 0.95));
        dx = poorestHome.x - tempCx + Math.cos(ang) * rad;
        dy = poorestHome.y - tempCy + Math.sin(ang) * rad;
      } else {
        dx = rng.nextRange(-rx * 1.01, rx * 1.01);
        dy = rng.nextRange(-ry * 1.01, ry * 1.01);
      }
      if (!isInsideActiveZone(dx, dy, rx, ry, 2.5, 1.02)) continue;

      const nx = tempCx + dx;
      const ny = tempCy + dy;

      const startPick = rng.nextInt(0, maxLevelChoices.length);
      let chosenMaxLv = null;
      for (let k = 0; k < maxLevelChoices.length; k++) {
        const cand = maxLevelChoices[(startPick + k) % maxLevelChoices.length];
        if (canFitAt(nx, ny, cand)) {
          chosenMaxLv = cand;
          break;
        }
      }
      if (chosenMaxLv === null) continue;

      // Evaluate weighted player score at (nx, ny) so new neutrals fill under-served player regions
      let nearestIdx = 0;
      let minDistToP = Infinity;
      let weightedScoreSum = 0;
      let weightTotal = 0;
      for (let i = 0; i < pCount; i++) {
        const p = playerBases[i];
        const d = Math.hypot(nx - p.x, ny - p.y);
        if (d < minDistToP) {
          minDistToP = d;
          nearestIdx = i;
        }
        const w = 1 / ((d + 50) * (d + 50));
        weightedScoreSum += w * livePot.scores[i];
        weightTotal += w;
      }
      const regionScore =
        0.65 * livePot.scores[nearestIdx] + 0.35 * (weightedScoreSum / Math.max(1e-9, weightTotal));

      if (regionScore < bestTargetScore) {
        bestTargetScore = regionScore;
        bestCand = { nx, ny, chosenMaxLv, minDistToP };
      }
    }

    if (!bestCand) continue;

    let initLv = 1;
    if (bestCand.minDistToP > 185 && bestCand.chosenMaxLv >= 3) {
      const roll = rng.next();
      if (roll < 0.22 && bestCand.chosenMaxLv >= 4) initLv = 3;
      else if (roll < 0.62) initLv = 2;
    } else if (bestCand.chosenMaxLv >= 2 && rng.next() < 0.3) {
      initLv = 2;
    }

    const lv = Math.min(bestCand.chosenMaxLv, initLv);
    bases.push({
      id: `B${nextBaseId++}`,
      x: bestCand.nx,
      y: bestCand.ny,
      factionIndex: null,
      level: lv,
      maxLevel: bestCand.chosenMaxLv,
      hp: GAME_CONFIG.LEVELS[lv].maxHp,
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Bidirectional Compensatory Potential Balancing Pass
  //    Balances local neutral count, initial level, neutral maxLevel AND player home maxLevel
  // ---------------------------------------------------------------------------
  const neutralBases = bases.filter((b) => b.factionIndex === null);

  if (neutralBases.length >= 2) {
    const naturalCeiling = GAME_CONFIG.MAP_NATURAL_MAX_LEVEL || 5;
    const maxGeometricLevelFor = (b) => {
      for (let lv = naturalCeiling; lv >= 1; lv--) {
        if (canFitAt(b.x, b.y, lv, b)) return lv;
      }
      return 1;
    };

    const nearestPlayerDist = (nb) => {
      let best = Infinity;
      for (const p of playerBases) {
        const d = Math.hypot(nb.x - p.x, nb.y - p.y);
        if (d < best) best = d;
      }
      return best;
    };

    // Precompute closest neutral bases for each player so updates directly target outlier players
    const neutralsNearPlayer = playerBases.map((pb) =>
      neutralBases
        .slice()
        .sort(
          (a, b) =>
            Math.hypot(a.x - pb.x, a.y - pb.y) - Math.hypot(b.x - pb.x, b.y - pb.y)
        )
        .slice(0, Math.min(5, neutralBases.length))
    );

    let currentEval = evaluatePlayerPotentials(bases, pCount, neighborhoodRadius);
    let currentObj = currentEval.spread + 0.35 * currentEval.stdDev;

    const iterations = 260;
    for (let step = 0; step < iterations; step++) {
      if (currentEval.relativeSpread < 0.025) break;

      // Locate poorest and richest players right now
      let minP = 0;
      let maxP = 0;
      for (let i = 1; i < pCount; i++) {
        if (currentEval.scores[i] < currentEval.scores[minP]) minP = i;
        if (currentEval.scores[i] > currentEval.scores[maxP]) maxP = i;
      }

      const boostPoorest = step % 2 === 0;
      const focusIdx = boostPoorest ? minP : maxP;

      if (rng.next() < 0.72) {
        const pool = neutralsNearPlayer[focusIdx];
        const nb = pool[rng.nextInt(0, pool.length)];
        const oldLv = nb.level;
        const oldMax = nb.maxLevel;
        const geoCap = maxGeometricLevelFor(nb);

        let newMax = oldMax;
        let newLv = oldLv;
        if (boostPoorest) {
          if (oldMax < geoCap) newMax = oldMax + 1;
          const nearDist = nearestPlayerDist(nb);
          const maxInitAllowed = nearDist < 175 ? Math.min(2, newMax) : Math.min(3, newMax);
          if (newMax === oldMax && oldLv < maxInitAllowed) newLv = oldLv + 1;
          newLv = Math.min(newLv, maxInitAllowed);
        } else {
          if (oldMax > 1) newMax = oldMax - 1;
          else if (oldLv > 1) newLv = oldLv - 1;
          newLv = Math.min(newLv, newMax);
        }

        if (newMax === oldMax && newLv === oldLv) continue;

        nb.maxLevel = newMax;
        nb.level = newLv;
        nb.hp = GAME_CONFIG.LEVELS[newLv].maxHp;

        const distinctTiers = new Set(bases.map((b) => b.maxLevel));
        if (bases.length >= 6 && distinctTiers.size < 3) {
          nb.maxLevel = oldMax;
          nb.level = oldLv;
          nb.hp = GAME_CONFIG.LEVELS[oldLv].maxHp;
          continue;
        }

        const nextEval = evaluatePlayerPotentials(bases, pCount, neighborhoodRadius);
        const nextObj = nextEval.spread + 0.35 * nextEval.stdDev;

        if (nextObj <= currentObj) {
          currentEval = nextEval;
          currentObj = nextObj;
        } else {
          nb.maxLevel = oldMax;
          nb.level = oldLv;
          nb.hp = GAME_CONFIG.LEVELS[oldLv].maxHp;
        }
      } else {
        const hb = playerBases[focusIdx];
        const oldMax = hb.maxLevel;
        const geoCap = maxGeometricLevelFor(hb);
        const newMax = boostPoorest
          ? Math.min(geoCap, oldMax + 1)
          : Math.max(1, oldMax - 1);
        if (newMax === oldMax) continue;

        hb.maxLevel = newMax;
        if (pCount >= 3 && new Set(playerBases.map((p) => p.maxLevel)).size < 2) {
          hb.maxLevel = oldMax;
          continue;
        }

        const nextEval = evaluatePlayerPotentials(bases, pCount, neighborhoodRadius);
        const nextObj = nextEval.spread + 0.35 * nextEval.stdDev;

        if (nextObj <= currentObj) {
          currentEval = nextEval;
          currentObj = nextObj;
        } else {
          hb.maxLevel = oldMax;
        }
      }
    }
  }

  const finalEval = evaluatePlayerPotentials(bases, pCount, neighborhoodRadius);

  // ---------------------------------------------------------------------------
  // 5. Tight Bounding-Box Auto-Crop (Eliminates meaningless empty edge margins)
  // ---------------------------------------------------------------------------
  const borderPad = 20;
  const minLv8EdgeReach = lv8Radius + 14;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const b of bases) {
    const outerReach = Math.max(minLv8EdgeReach, getOuterRingRadius(b.maxLevel) + borderPad);
    if (b.x - outerReach < minX) minX = b.x - outerReach;
    if (b.y - outerReach < minY) minY = b.y - outerReach;
    if (b.x + outerReach > maxX) maxX = b.x + outerReach;
    if (b.y + outerReach > maxY) maxY = b.y + outerReach;
  }

  for (const b of bases) {
    b.x = Math.round((b.x - minX) * 10) / 10;
    b.y = Math.round((b.y - minY) * 10) / 10;
  }

  const width = Math.ceil(maxX - minX);
  const height = Math.ceil(maxY - minY);

  return {
    width,
    height,
    neighborhoodRadius,
    relativeSpread: finalEval.relativeSpread,
    bases,
  };
}
