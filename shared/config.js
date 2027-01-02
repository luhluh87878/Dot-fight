// Authoritative game configuration and visual/geometric constants.
// Shared between the Node.js server, unit tests, and browser client.

export const GAME_CONFIG = {
  TICK_RATE: 60,
  SNAPSHOT_RATE: 15,
  MAX_LEVEL: 8,
  MAP_NATURAL_MAX_LEVEL: 5,

  // UI & Draft flow constants
  DRAFT_TIME_LIMIT: 90, // seconds (Single AI & Multiplayer rooms; Sandbox unlimited)
  OPENING_PHASE_SECONDS: 60, // captures within this many seconds of battle start count as "opening captures" in statistics
  STATS_MIN_SAMPLES: 20, // global statistics show "資料不足" below this many samples
  START_ARROW_DURATION: 3.0, // seconds to show home-base indicator arrow at battle start
  OPENING_SHIELD_DURATION: 15.0, // seconds at battle start during which non-neutral bases have a lethal shield against enemy soldiers

  // Soldier unit parameters
  SOLDIER_RADIUS: 4.5,
  SOLDIER_SPEED: 55, // world units per second
  SOLDIER_DAMAGE: 1,
  SOLDIER_REPAIR: 1,
  SOLDIER_UPGRADE: 1,
  AUTO_ATTACK_RANGE: 35, // surface-to-surface detection range while IDLE
  SQUARE_FORMATION_SPACING: 13.5,

  // Archer conversion card parameters
  ARCHER_CONVERT_INTERVAL: 0.5, // convert 1 random normal soldier every 0.5s
  ARCHER_RANGE_MULT: 10, // attack range = 10 * SOLDIER_RADIUS (center-to-center: 45)
  ARCHER_ATTACK_INTERVAL: 1.0, // seconds between shots
  ARCHER_ARROW_SPEED: 480, // fast locked-target arrow speed (world units/sec)
  ARCHER_ARROW_RADIUS: 2.0,
  ARCHER_HITS_TO_KILL: 3, // cross-faction shared arrow hit counter threshold

  // Tower & Card constants
  CARD_INTERVAL: 60, // 60s interval cards
  CAPTURE_REWARD_COOLDOWN: 10, // per-base cooldown (seconds) to prevent 0-HP ping-pong infinite spawns
  SCORCHED_EARTH_DURATION: 1.5, // seconds after 0-HP trigger during which original owner is kept and no heal/attack is allowed
  SCORCHED_EARTH_COOLDOWN: 10.0, // per-base cooldown (seconds) for SCORCHED_EARTH triggers
  BURST_SPEED_DURATION: 10,
  BURST_SPEED_MULTIPLIER: 4,
  PERMANENT_SPEED_MULTIPLIER: 2,
  BASE_HP_BOOST_MULTIPLIER: 1.2,
  BASE_PROD_BOOST_MULTIPLIER: 0.95,

  TOWER_ORBIT_SPEED: 1.9, // radians/sec along base perimeter
  GUN_TOWER_DETECT_MULT: 3.5,
  GUN_TOWER_ATTACK_MULT: 1.35,
  GUN_TOWER_INTERVAL: 0.5,
  GUN_BULLET_SPEED: 380,
  GUN_BULLET_RADIUS: 3.2,
  SHOCKWAVE_RADIUS_MULT: 2.5,
  SHOCKWAVE_INTERVAL: 1.0,
  FIRE_TOWER_DETECT_MULT: 2.5,
  FIRE_TOWER_FLAME_MULT: 3.6,
  FIRE_TOWER_BURN_DURATION: 2.5,
  FIRE_TOWER_COOLDOWN: 0.5,
  FIRE_TOWER_CONE_ANGLE: (Math.PI * 2) / 8, // 1/8 circle = 45 degrees
  SLOW_TOWER_RADIUS_MULT: 3.5,
  SLOW_TOWER_SPEED_MULT: 0.7,

  // Concentric ring spacing around a base's completed level radius.
  // Because base radius grows with level, the innermost ring (baseRadius + FIRST_RING_OFFSET)
  // naturally grows larger in circumference and radius at higher levels.
  FIRST_RING_OFFSET: 15,
  RING_SPACING: 12,
  OUTER_RING_OFFSET: 13,

  // Stepped concentric ring counts by level (expandable up to Level 8):
  // Lv 1 -> 1 ring
  // Lv 2, Lv 3 -> 2 rings
  // Lv 4, Lv 5 -> 3 rings (natural map max ceiling = Lv 5)
  // Lv 6, Lv 7 -> 4 rings (unlocked via max-level boost cards)
  // Lv 8 -> 5 rings (global ceiling)
  LEVELS: {
    1: {
      radius: 17,
      maxHp: 8,
      upgradeCost: 10,
      prodInterval: 1.75,
      rings: [9],
    },
    2: {
      radius: 23,
      maxHp: 16,
      upgradeCost: 16,
      prodInterval: 1.45,
      rings: [10, 14],
    },
    3: {
      radius: 29,
      maxHp: 25,
      upgradeCost: 23,
      prodInterval: 1.22,
      rings: [12, 16],
    },
    4: {
      radius: 35,
      maxHp: 36,
      upgradeCost: 32,
      prodInterval: 1.02,
      rings: [14, 18, 22],
    },
    5: {
      radius: 41,
      maxHp: 50,
      upgradeCost: 42,
      prodInterval: 0.85,
      rings: [16, 20, 24],
    },
    6: {
      radius: 47,
      maxHp: 66,
      upgradeCost: 54,
      prodInterval: 0.74,
      rings: [18, 22, 26, 30],
    },
    7: {
      radius: 53,
      maxHp: 84,
      upgradeCost: 68,
      prodInterval: 0.65,
      rings: [20, 24, 28, 32],
    },
    8: {
      radius: 59,
      maxHp: 105,
      upgradeCost: 0, // Global ceiling
      prodInterval: 0.58,
      rings: [22, 26, 30, 34, 38],
    },
  },

  NEUTRAL_COLOR: '#8E939E',
};

// Precompute normal concentric ring capacity per level
for (const lv of Object.keys(GAME_CONFIG.LEVELS)) {
  const spec = GAME_CONFIG.LEVELS[lv];
  spec.capacity = spec.rings.reduce((sum, count) => sum + count, 0);
}

// C_faction = B * K(P) (B = bases currently held, P = alive players). Unchanged by the Lv6-8 expansion
// to keep the confirmed population-cap rule and performance profile intact.
export function getFactionCapMultiplier(playerCount) {
  if (playerCount <= 3) return 72;
  if (playerCount <= 6) return 69;
  if (playerCount <= 12) return 66;
  return 64;
}

// Spreadsheet column naming: 0 -> A, 25 -> Z, 26 -> AA, 27 -> AB, ...
export function indexToFactionCode(index) {
  let n = index;
  let code = '';
  while (n >= 0) {
    code = String.fromCharCode(65 + (n % 26)) + code;
    n = Math.floor(n / 26) - 1;
  }
  return code;
}

// High-contrast curated color palette for distinct visibility against warm matte canvas.
// Strictly avoids neutral slate gray (#8E939E).
const CURATED_FACTION_COLORS = [
  '#D93829', // A - Vermilion Red
  '#1F6FEB', // B - Cobalt Blue
  '#1A8F5B', // C - Emerald Green
  '#D97706', // D - Amber Ochre
  '#0D9488', // E - Deep Teal
  '#C02678', // F - Crimson Magenta
  '#5B46D9', // G - Ultramarine Indigo
  '#659A16', // H - Olive Chartreuse
  '#B45309', // I - Burnt Sienna
  '#0284C7', // J - Cerulean
  '#E11D48', // K - Carmine Rose
  '#2F5233', // L - Forest Pine
  '#9333EA', // M - Vivid Plum
  '#EA580C', // N - Tangerine
  '#1D4ED8', // O - Royal Navy
  '#15803D', // P - Kelly Green
  '#A21CAF', // Q - Fuchsia Berry
  '#CA8A04', // R - Goldenrod
  '#0F766E', // S - Petrol Cyan
  '#991B1B', // T - Oxblood
  '#4338CA', // U - Deep Iris
  '#3F6212', // V - Moss Green
  '#BE185D', // W - Ruby
  '#0369A1', // X - Ocean Blue
  '#C2410C', // Y - Rust Copper
  '#6D28D9', // Z - Amethyst
];

function hslToHex(h, s, l) {
  const sNorm = s / 100;
  const lNorm = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = sNorm * Math.min(lNorm, 1 - lNorm);
  const f = (n) =>
    lNorm - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x) =>
    Math.round(255 * x)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`.toUpperCase();
}

export function getFactionColor(index) {
  if (index < CURATED_FACTION_COLORS.length) {
    return CURATED_FACTION_COLORS[index];
  }
  const extraIdx = index - CURATED_FACTION_COLORS.length;
  const hue = (extraIdx * 137.508 + 23) % 360;
  const sat = extraIdx % 2 === 0 ? 78 : 68;
  const light = extraIdx % 3 === 0 ? 42 : extraIdx % 3 === 1 ? 50 : 35;
  return hslToHex(hue, sat, light);
}

// Effective visual & collision radius of a base (grows smoothly between level L and L+1 during upgrade)
export function getBaseEffectiveRadius(base) {
  const lvSpec = GAME_CONFIG.LEVELS[base.level];
  const baseMaxLv = base.maxLevel ?? GAME_CONFIG.MAX_LEVEL;
  if (
    base.level >= baseMaxLv ||
    base.level >= GAME_CONFIG.MAX_LEVEL ||
    !base.upgradeProgress ||
    lvSpec.upgradeCost <= 0
  ) {
    return lvSpec.radius;
  }
  const nextRadius = GAME_CONFIG.LEVELS[base.level + 1].radius;
  const ratio = Math.min(1, Math.max(0, base.upgradeProgress / lvSpec.upgradeCost));
  return lvSpec.radius + ratio * (nextRadius - lvSpec.radius);
}

export function getNormalRingRadius(level, ringIdx) {
  const baseRadius = GAME_CONFIG.LEVELS[level].radius;
  return baseRadius + GAME_CONFIG.FIRST_RING_OFFSET + ringIdx * GAME_CONFIG.RING_SPACING;
}

export function getMaxNormalRingRadius(level) {
  const rings = GAME_CONFIG.LEVELS[level].rings;
  return getNormalRingRadius(level, rings.length - 1);
}

export function getOuterRingRadius(level) {
  return getMaxNormalRingRadius(level) + GAME_CONFIG.OUTER_RING_OFFSET;
}
