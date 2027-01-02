// Authoritative 20-card catalog, weighted 8-choose-3 drafting, and card parameters.
// Shared across Node.js server, unit tests, and browser UI.
// Note: `desc` is strictly <= 2 concise sentences for the Card Draft UI;
// `detailDesc` holds the complete technical specification for Rules & inspection views.

export const DRAFT_OFFER_COUNT = 8;
export const DRAFT_PICK_COUNT = 3;

export const CARD_CATALOG = [
  {
    id: 'OUTER_RING_SUMMON',
    name: '外圍環形召喚',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 10,
    desc: '定期在整張地圖最外圍邊界召喚一圈己方援軍。適合從戰場外圍包夾敵人或補充側翼兵力。',
    detailDesc:
      '間隔觸發（開局滿 60 秒首次觸發，之後每 60 秒一次）。沿地圖最外圍邊界固定位置等距召喚 40 隻待命士兵，舊士兵保留並允許重疊；召喚當下無視總兵力上限，出生後計入現存總兵力。',
  },
  {
    id: 'CAPTURE_REWARD',
    name: '新據點佔領獎勵',
    category: '召喚',
    triggerLabel: '條件觸發',
    weight: 12,
    desc: '每次成功攻佔據點時，立即獲得一批駐守援軍。適合積極擴張並穩固剛奪下的前線據點。',
    detailDesc:
      '條件觸發：每次成功佔領任意據點（含灰色中立與敵方據點，重複奪回亦計，同據點冷卻 10 秒），於該據點同心圓兵力環召喚 5 隻士兵；不占用據點局部生產容量，召喚當下無視總兵力上限。',
  },
  {
    id: 'ENEMY_SURROUND_SUMMON',
    name: '敵方據點包圍召喚',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 9,
    desc: '定期在多個敵方據點周圍直接召喚包圍部隊發動奇襲。適合打亂敵方後方防線與消耗敵軍駐兵。',
    detailDesc:
      '間隔觸發（每 60 秒）：隨機選取最多 5 個敵方玩家據點（不含灰色中立），於其當前等級最大同心圓上平均分布召喚 min(10, ⌊最大HP/2⌋) 隻待命士兵；召喚當下無視總兵力上限。',
  },
  {
    id: 'EXTRA_TROOP_RING',
    name: '額外兵力圈',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 11,
    desc: '定期為隨機一座己方據點補充一整圈駐軍。適合快速累積主力據點兵力以發動大規模進攻。',
    detailDesc:
      '間隔觸發（開局後每 60 秒）：隨機選擇 1 個己方據點，召喚等同於該據點當前最小同心圓容量的士兵；優先填入正常同心圓空位，空位不足時排入額外外圈，召喚當下無視總兵力上限。',
  },
  {
    id: 'ENEMY_CONVERSION',
    name: '敵軍轉化',
    category: '召喚',
    triggerLabel: '每 60 秒',
    weight: 8,
    desc: '定期策反敵方高級據點內的部分駐守士兵歸為己用。適合削弱敵方重兵囤積的核心據點。',
    detailDesc:
      '間隔觸發（開局後每 60 秒）：隨機選擇 1 個敵方 2 級以上據點（無合格據點則不生效），將該據點駐軍陣形中距離中心最近最多 10 名敵兵轉化為己方待命士兵，並立即取消其原有指令。',
  },
  {
    id: 'GUN_TOWER',
    name: '槍塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.25,
    desc: '開局或據點升級時機率生成，會沿據點邊緣移動並朝靠近的敵兵發射三向子彈。適合攔截敵方進攻部隊。',
    detailDesc:
      '開局共用判定 1 次（25%），每次據點升級時該據點獨立判定（25%），同據點最多 1 座且易主時保留。偵測中心 3.5R 內最近敵兵並沿圓邊追蹤，進入自身 1.35R 射程後每 0.5 秒一次發射 3 顆子彈（各自夾 45° 角，中央子彈瞄準目標），每顆子彈可一擊消滅命中的敵兵。',
  },
  {
    id: 'SHOCKWAVE_TOWER',
    name: '衝擊波塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.25,
    desc: '開局或據點升級時機率生成，定期向據點四周釋放範圍衝擊波。適合對抗大群密集衝鋒的敵方士兵。',
    detailDesc:
      '開局共用判定 1 次（25%），每次據點升級獨立判定（25%），同據點最多 1 座且易主時保留。每 1.0 秒從據點中心釋放半徑 2.5R 圓形衝擊波，每次命中附加 1 層同陣營永久標記（跨陣營分計），滿 2 層即死亡。',
  },
  {
    id: 'FIRE_TOWER',
    name: '火塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 9,
    spawnChance: 0.22,
    desc: '開局或據點升級時機率生成，朝接近的敵兵持續噴射扇形火焰。適合封鎖據點正面的推進路線。',
    detailDesc:
      '開局共用判定 1 次（22%），每次升級獨立判定（22%），同據點最多 1 座且易主時保留。偵測 2.5R 內最近敵兵並噴射 1/8 圓（45°）、半徑 3.6R 扇形火焰 2.5 秒（冷卻 0.5 秒），進入與離開火焰各加 1 層同陣營永久標記，滿 2 層死亡。',
  },
  {
    id: 'SLOW_TOWER',
    name: '緩速塔',
    category: '防禦塔',
    triggerLabel: '開局／升級機率',
    weight: 10,
    spawnChance: 0.28,
    desc: '開局或據點升級時機率生成，大幅降低據點周圍所有敵兵的移動速度。適合拖延敵軍攻勢並搭配其他防禦火力。',
    detailDesc:
      '開局共用判定 1 次（28%），每次升級獨立判定（28%），同據點最多 1 座且易主時保留。以據點中心 3.5R 內所有敵兵移速乘以 0.7（多座緩速塔範圍重疊時相乘疊加，離開範圍立即恢復）。',
  },
  {
    id: 'BURST_SPEED',
    name: '爆發加速',
    category: '士兵',
    triggerLabel: '每 60 秒 · 10 秒',
    weight: 10,
    desc: '定期讓全體己方士兵在短時間內獲得極高移動速度。適合抓準時機發動閃電突襲或緊急回防。',
    detailDesc:
      '間隔觸發（開局滿 60 秒首次觸發，每 60 秒一次）：己方所有士兵移動速度提升至當前速度的 4 倍，持續 10 秒後恢復原本速度。',
  },
  {
    id: 'PERMANENT_SPEED',
    name: '常駐加速',
    category: '士兵',
    triggerLabel: '永久生效',
    weight: 9,
    desc: '整場對局永久提升所有己方士兵的移動速度。適合全面強化支援、搶點與拉打機動性。',
    detailDesc:
      '永久生效：從對局開始起，己方所有士兵隨時維持基礎移動速度的 2 倍（可與爆發加速及緩速塔倍率相乘計算）。',
  },
  {
    id: 'ARCHER_CONVERSION',
    name: '弓兵轉化',
    category: '士兵',
    triggerLabel: '每 0.5 秒轉化 1 名',
    weight: 9,
    desc: '每 0.5 秒自動將一名己方普通士兵轉化為可遠程射擊的弓兵。適合在陣地戰與推進時在碰撞前先削弱敵軍。',
    detailDesc:
      '開局起每 0.5 秒隨機將 1 名己方普通士兵轉化為弓兵（小圓點內標示箭頭，不額外增加兵數，保留原行動與一對一碰撞同歸於盡規則）。弓兵每 1.0 秒對自身中心 10 倍士兵半徑（45）內最近敵兵發射必中鎖定目標的快箭，同隊對同一目標同時最多發射 3 支箭（且不超過擊殺所需箭數），士兵累積被任意勢力箭矢命中 3 次即死亡。',
  },
  {
    id: 'BASE_HP_BOOST',
    name: '生命強化',
    category: '據點',
    triggerLabel: '永久生效',
    weight: 11,
    desc: '永久提高所有己方據點的生命值上限，讓據點更難被攻陷。適合穩紮穩打的防守反擊打法。',
    detailDesc:
      '永久生效：己方所有據點（含新佔領及升級後重新計算）生命值上限提升至該等級原始上限的 1.2 倍（無條件捨去取整）。',
  },
  {
    id: 'BASE_PROD_BOOST',
    name: '生產加速',
    category: '據點',
    triggerLabel: '永久生效',
    weight: 11,
    desc: '永久縮短所有己方據點生產士兵所需的時間。適合長期累積兵力優勢與持續施壓。',
    detailDesc:
      '永久生效：己方所有據點（含新佔領及升級後）的士兵生產間隔縮短為原本的 95%（×0.95）。',
  },
  {
    id: 'FIRST_NEUTRAL_INSTANT',
    name: '首次中立據點攻擊',
    category: '據點',
    triggerLabel: '整場 1 次',
    weight: 10,
    desc: '整場首次派兵碰觸灰色中立據點時，僅需消耗一隻士兵即可直接佔領。適合開局極速搶下高價值中立據點。',
    detailDesc:
      '條件觸發（整場限 1 次）：該玩家整場第 1 支碰觸到灰色中立據點的士兵，只消耗這 1 支即直接令該中立據點 HP 歸零並佔領為己方 0 血據點（同批後續士兵依規則轉為修復）。',
  },
  {
    id: 'HOME_MAX_LEVEL_PLUS_1',
    name: '開局據點上限 +1',
    category: '據點',
    triggerLabel: '開局一次性',
    weight: 10,
    desc: '開局時將己方初始據點的最大可升級等級提高 1 級。適合強化主基地後期產能與同心圓駐軍上限。',
    detailDesc:
      '開局一次性生效：開局時所有己方據點的最大可升級等級（虛線圈上限）增加 1 級（最高不超過全域上限 8 級，不直接改變據點目前等級；可與「開局據點上限 +2」疊加）。',
  },
  {
    id: 'HOME_MAX_LEVEL_PLUS_2',
    name: '開局據點上限 +2',
    category: '據點',
    triggerLabel: '開局一次性',
    weight: 8,
    desc: '開局時將己方初始據點的最大可升級等級大幅提高 2 級。適合打造突破常規等級上限的超級主城。',
    detailDesc:
      '開局一次性生效：開局時所有己方據點的最大可升級等級（虛線圈上限）增加 2 級（最高不超過全域上限 8 級，不直接改變據點目前等級；可與「開局據點上限 +1」疊加）。',
  },
  {
    id: 'FIRST_CAPTURE_MAX_LEVEL_PLUS_1',
    name: '首佔據點上限 +1',
    category: '據點',
    triggerLabel: '整場 1 次',
    weight: 10,
    desc: '整場第一個成功攻佔的非己方據點，其最大可升級等級提高 1 級。適合將首座搶下的前線或中立據點培養成主力要塞。',
    detailDesc:
      '條件觸發（整場限 1 次）：該陣營整場第 1 個成功佔領的非己方勢力據點（包含灰色中立據點與敵方玩家據點），其最大可升級等級增加 1 級（最高 8 級，不改變目前等級，後續佔領不再觸發）。',
  },
  {
    id: 'HALF_RING_START',
    name: '開局半圈補兵',
    category: '生產',
    triggerLabel: '開局一次性',
    weight: 12,
    desc: '開局時為每座己方據點立即配置半圈初始士兵。適合提早展開第一波中立據點擴張。',
    detailDesc:
      '開局一次性觸發：每個己方據點開局立即獲得 ⌊當前最小同心圓容量 / 2⌋ 的駐軍士兵（若與開局整圈補兵同選則直接相加）。',
  },
  {
    id: 'FULL_RING_START',
    name: '開局整圈補兵',
    category: '生產',
    triggerLabel: '開局一次性',
    weight: 9,
    desc: '開局時為每座己方據點立即配置滿滿一整圈初始士兵。適合開局強勢搶點或壓制鄰近對手。',
    detailDesc:
      '開局一次性觸發：每個己方據點開局立即獲得等同於當前最小同心圓全部容量的駐軍士兵（若與開局半圈補兵同選則直接相加為 1.5 倍最小圈兵力）。',
  },
  {
    id: 'SCORCHED_EARTH',
    name: '焦土政策',
    category: '據點',
    triggerLabel: '0 血 1.5 秒不失守',
    weight: 9,
    desc: '己方據點血量歸零時仍維持原勢力 1.5 秒，期間包含自己在內皆無法補血或攻擊。單一據點冷卻 10 秒。',
    detailDesc:
      '當己方據點血量降至 0 時，不立即失守而維持原勢力 1.5 秒；期間包含自己在內的所有勢力皆無法對該據點補血、升級或攻擊佔領，1.5 秒後恢復正常判定（單一據點冷卻 10 秒）。',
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
