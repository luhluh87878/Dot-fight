// Authoritative 16-card catalog, weighted 8-choose-3 drafting, and card parameters.
// Shared across Node.js server, unit tests, and browser UI.

export const DRAFT_OFFER_COUNT = 8;
export const DRAFT_PICK_COUNT = 3;

export const CARD_CATALOG = [
  {
    id: 'OUTER_RING_SUMMON',
    name: '外圍環形召喚',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 10,
    desc: '開局後每 60 秒於地圖最外圍邊界等距召喚 40 隻待命士兵（可疊加）。',
  },
  {
    id: 'CAPTURE_REWARD',
    name: '新據點佔領獎勵',
    category: '召喚',
    triggerLabel: '條件觸發',
    weight: 12,
    desc: '每次成功佔領任意據點時，於該據點召喚 5 隻士兵（不占用局部生產容量，同據點冷卻 10 秒）。',
  },
  {
    id: 'ENEMY_SURROUND_SUMMON',
    name: '敵方據點包圍召喚',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 9,
    desc: '每 60 秒隨機選最多 5 個敵方據點，於最大同心圓召喚 min(10, ⌊最大HP/2⌋) 隻士兵。',
  },
  {
    id: 'EXTRA_TROOP_RING',
    name: '額外兵力圈',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 11,
    desc: '每 60 秒隨機選 1 個己方據點，召喚最小圈容量數量的士兵，滿員則入外圈。',
  },
  {
    id: 'ENEMY_CONVERSION',
    name: '敵軍轉化',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 8,
    desc: '每 60 秒隨機選 1 個敵方 ≥2 級據點，將最近最多 10 名駐軍轉化為己方待命士兵。',
  },
  {
    id: 'GUN_TOWER',
    name: '槍塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.25,
    desc: '同據點限 1 座。沿圓邊追蹤 3.5R 內最近敵兵，進入 1.35R 射程後每 0.5 秒發射子彈一擊消滅。',
  },
  {
    id: 'SHOCKWAVE_TOWER',
    name: '衝擊波塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.25,
    desc: '同據點限 1 座。每 1 秒從據點中心發出 2.5R 圓形衝擊波，同陣營累積命中 2 次即消滅敵兵。',
  },
  {
    id: 'FIRE_TOWER',
    name: '火塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 9,
    spawnChance: 0.22,
    desc: '同據點限 1 座。沿圓邊朝 2.5R 內敵兵噴射 1/8 圓 3.6R 火焰 2.5s，進出各加 1 標記（2 層死）。',
  },
  {
    id: 'SLOW_TOWER',
    name: '緩速塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.28,
    desc: '同據點限 1 座。3.5R 範圍內敵方士兵移速降為 0.7 倍（×0.7），多座不同據點重疊時仍可相乘疊加。',
  },
  {
    id: 'BURST_SPEED',
    name: '爆發加速',
    category: '士兵',
    triggerLabel: '每 60 秒 · 10 秒',
    weight: 10,
    desc: '每 60 秒觸發一次，己方全體士兵當前移動速度提升為 4 倍，持續 10 秒。',
  },
  {
    id: 'PERMANENT_SPEED',
    name: '常駐加速',
    category: '士兵',
    triggerLabel: '永久生效',
    weight: 9,
    desc: '己方所有士兵隨時維持基礎移動速度的 2 倍，整場永久有效。',
  },
  {
    id: 'BASE_HP_BOOST',
    name: '生命強化',
    category: '據點',
    triggerLabel: '永久生效',
    weight: 11,
    desc: '己方所有據點（含新佔領與升級後）生命值上限提升至原始的 1.2 倍。',
  },
  {
    id: 'BASE_PROD_BOOST',
    name: '生產加速',
    category: '據點',
    triggerLabel: '永久生效',
    weight: 11,
    desc: '己方所有據點士兵生產間隔縮短為原本的 95%（含新佔領與升級後）。',
  },
  {
    id: 'FIRST_NEUTRAL_INSTANT',
    name: '首次中立據點攻擊',
    category: '據點',
    triggerLabel: '整場 1 次',
    weight: 10,
    desc: '整場第一次攻擊灰色中立據點時，僅消耗 1 隻士兵即直接佔領（HP 歸零）。',
  },
  {
    id: 'HALF_RING_START',
    name: '開局半圈補兵',
    category: '生產',
    triggerLabel: '開局一次性',
    weight: 12,
    desc: '開局時每個己方據點立即獲得相當於該據點最小圈容量一半的士兵。',
  },
  {
    id: 'FULL_RING_START',
    name: '開局整圈補兵',
    category: '生產',
    triggerLabel: '開局一次性',
    weight: 9,
    desc: '開局時每個己方據點立即獲得相當於該據點最小圈容量的全額士兵（可與半圈疊加）。',
  },
];

export const CARD_BY_ID = Object.fromEntries(CARD_CATALOG.map((c) => [c.id, c]));

/**
 * Weighted sampling without replacement: draws `offerCount` (8) distinct cards.
 */
export function drawWeightedCards(rng, offerCount = DRAFT_OFFER_COUNT) {
  const pool = CARD_CATALOG.slice();
  const drawn = [];
  const count = Math.min(offerCount, pool.length);

  for (let i = 0; i < count; i++) {
    let totalWeight = 0;
    for (const c of pool) totalWeight += c.weight;
    let roll = rng.next() * totalWeight;
    let chosenIdx = pool.length - 1;
    for (let j = 0; j < pool.length; j++) {
      roll -= pool[j].weight;
      if (roll <= 0) {
        chosenIdx = j;
        break;
      }
    }
    drawn.push(pool[chosenIdx].id);
    pool.splice(chosenIdx, 1);
  }
  return drawn;
}
