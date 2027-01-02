// Three-tier rules content. All numbers are generated from GAME_CONFIG / CARD_CATALOG
// so the rules text can never drift from the actual game code.
import { CARD_CATALOG } from '/shared/cards.js';
import { GAME_CONFIG, getFactionCapMultiplier } from '/shared/config.js';

const C = GAME_CONFIG;

function esc(s) {
  return String(s).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);
}

function levelTable() {
  const rows = Object.keys(C.LEVELS)
    .map(Number)
    .sort((a, b) => a - b)
    .map((lv) => {
      const s = C.LEVELS[lv];
      return `<tr><td>Lv${lv}</td><td>${s.radius}</td><td>${s.maxHp}</td><td>${
        lv >= C.MAX_LEVEL ? '—' : s.upgradeCost
      }</td><td>${s.prodInterval}</td><td>${s.rings.length}</td><td>${s.capacity}</td></tr>`;
    })
    .join('');
  return `<div class="rules-table-wrap"><table class="rules-table">
    <thead><tr><th>等級</th><th>半徑</th><th>最大HP</th><th>升級所需</th><th>生產間隔(秒)</th><th>環數</th><th>環容量</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function cardList(useDetail) {
  return `<ul class="rules-list">${CARD_CATALOG.map(
    (c) =>
      `<li><strong>${esc(c.name)}</strong>（${esc(c.category)}・${esc(c.triggerLabel)}）${esc(
        useDetail ? c.detailDesc : c.desc,
      )}</li>`,
  ).join('')}</ul>`;
}

function basic() {
  return `
  <h3>遊戲目標</h3>
  <p>讓所有對手都失去最後一座據點，你就獲勝。灰色中立據點不影響勝負。</p>
  <h3>基本操作</h3>
  <ul class="rules-list">
    <li>點選或框選自己的士兵（圈選時以拖曳的兩點為直徑畫圓），再點地圖或據點，士兵就會前往。</li>
    <li>未選取任何士兵時，在非據點區域快速點三下可全選所有己方士兵；也可開啟「自動攻擊」由系統隨機鎖定敵方據點每 5 秒自動派兵，佔領並補血至據點血量一半後才自動切換下一個目標，可隨時停止。</li>
    <li>點選敵方據點（未選取士兵時）可查看該對手的卡牌；點上方「卡牌統計」可隨時查看本場所有被選擇的卡牌與數量。</li>
    <li>前往敵方或中立據點：士兵會撞擊並削減據點血量，血量歸零即佔領。</li>
    <li>前往己方據點：血量未滿時修復；已滿血時用於升級；已達等級上限則進入駐守。</li>
    <li>據點會自動生產士兵，等級越高生產越快、容量越大。</li>
  </ul>
  <h3>會遇到的事件</h3>
  <ul class="rules-list">
    <li>你的士兵碰到敵方士兵時，雙方同歸於盡。</li>
    <li>待命士兵看到附近敵人會自動出擊。</li>
    <li>開局先從 8 張卡牌中選 3 張（單人與多人限時 ${C.DRAFT_TIME_LIMIT} 秒，逾時自動補滿），卡牌會在戰鬥中自動發揮效果。</li>
    <li>開局前 ${C.START_ARROW_DURATION} 秒，你的據點上方會出現大箭頭，幫助你找到自己的位置。</li>
    <li>開局前 ${C.OPENING_SHIELD_DURATION} 秒，所有非中立據點都套有藍色防護罩，敵方士兵碰到會直接死亡且無法造成傷害。</li>
    <li>有玩家失去最後據點被淘汰時，畫面上方會顯示「A 淘汰 B」。</li>
    <li>對戰中不提供中途返回主選單；斷線的玩家會被凍結，但只要還有真人留在對局中，就可以重新連回；所有真人都離開時，對局會立刻結束且無法重新進入。</li>
    <li>對局結束後，結算畫面有「統計」頁（士兵與基地數量折線圖、擊殺排名），並可直接點擊「再比一場」在原房間進行下一場。</li>
  </ul>
  <p>想知道更多？切換到「詳細規則」。</p>`;
}

function detailed() {
  const k = [3, 6, 12, 13].map((p) => `${p <= 3 ? '≤3' : p <= 6 ? '4–6' : p <= 12 ? '7–12' : '≥13'} 人：${getFactionCapMultiplier(p)}`);
  return `
  <h3>操作與快捷控制</h3>
  <ul class="rules-list">
    <li>圓形框選（拖曳兩點為直徑）、單點選兵與一鍵派兵；可切換單指平移／框選模式與小地圖導航。</li>
    <li>未選取任何士兵時，在非據點空地快速連點三下可全選所有己方非凍結士兵。</li>
    <li>「自動攻擊」開關：隨機鎖定一座敵方據點，立即並每 5 秒指派所有己方士兵進攻，直到佔領且補血至據點血量 50% 以上才自動隨機切換下一個目標，可隨時停止（每次重新開啟皆會重新隨機抽選）。</li>
    <li>未選取士兵時點擊敵方據點可查看該對手持有的卡牌；點擊 HUD「卡牌統計」可查看本場所有被選卡牌與選用人數。</li>
  </ul>
  <h3>據點與等級</h3>
  <p>據點是圓形，等級 Lv1 到 Lv${C.MAX_LEVEL}。地圖上每座據點有自己的等級上限（虛線圈顯示最大範圍），一般地圖最高為 Lv${C.MAP_NATURAL_MAX_LEVEL}；卡牌可以額外提高上限，最高 Lv${C.MAX_LEVEL}。</p>
  ${levelTable()}
  <h3>士兵與駐守</h3>
  <ul class="rules-list">
    <li>據點生產的士兵沿同心圓兵力環駐守，內環優先；內環出兵後，外環會遞補。</li>
    <li>待命士兵在 ${C.AUTO_ATTACK_RANGE} 的偵測範圍內遇到敵人會自動出擊；目標消失時會停在原地，不會回據點。</li>
    <li>士兵速度 ${C.SOLDIER_SPEED}。移動中的士兵碰到敵方士兵，1 對 1 同歸於盡。</li>
  </ul>
  <h3>攻擊、佔領、修復、升級</h3>
  <ul class="rules-list">
    <li>開局防護罩：戰鬥開始前 ${C.OPENING_SHIELD_DURATION} 秒，所有非中立據點皆受防護罩保護，敵方士兵接觸會直接死亡且不扣血（中立據點無防護罩）。</li>
    <li>攻擊據點：每名士兵扣 ${C.SOLDIER_DAMAGE} 點，先扣升級進度，再扣血量。</li>
    <li>血量歸零時，據點通常立刻易主並保留等級（血量 0），可被下一個接觸的敵人立刻再佔領（若持有「焦土政策」且未在冷卻內，則維持原勢力 ${C.SCORCHED_EARTH_DURATION} 秒並禁止各方補血或攻擊）。</li>
    <li>修復：己方據點未滿血時每名士兵回復 ${C.SOLDIER_REPAIR}，多出的不會轉成升級進度。</li>
    <li>升級：滿血且未達上限時每名士兵增加 ${C.SOLDIER_UPGRADE} 點進度；已達上限的據點不會消耗士兵。</li>
    <li>兵力上限：每個陣營有總兵力上限，失去據點導致超過上限時士兵不會被刪除，只是暫停生產。</li>
  </ul>
  <h3>卡牌（共 ${CARD_CATALOG.length} 張）</h3>
  ${cardList(false)}
  <h3>防禦塔</h3>
  <p>砲塔、震波塔、火焰塔、緩速塔皆環繞己方據點外緣旋轉，只作用在敵方士兵。</p>
  <h3>選卡、沙盒與開局</h3>
  <p>單人與多人房間 ${C.DRAFT_TIME_LIMIT} 秒內選好 3 張；已選 1–2 張時逾時，會保留已選並從原 8 張補滿。沙盒模式選卡不限時，並支援切換陣營、AI 開關、模擬斷線、「降兵」（拖曳矩形產生普通兵或弓兵方陣，無 400 上限）與「收兵」（框選範圍移除士兵）。</p>
  <h3>斷線、淘汰與同房再戰</h3>
  <p>對戰中不提供中途返回主選單；斷線陣營凍結（仍可被攻擊），只要還有真人留在對局，就可憑登入身分重連回原陣營。失去最後一座據點即淘汰，其士兵消失，並顯示「A 淘汰 B」通知。所有真人都離開時對局立即結束、不可重新進入。對局結束後，可於結算視窗或戰後橫幅點擊「再比一場」，同一房間內的玩家不需重建房間碼即可回到原房間大廳進行下一場。</p>
  <h3>結算、好友與全區統計</h3>
  <p>結算畫面的「統計」頁包含士兵數量與基地數量的折線圖，以及擊殺排名與高擊殺玩家卡牌展示。登入玩家可使用自訂暱稱、好友系統（自訂房間邀請好友會優先替補電腦空位，若皆為真人則自動擴充人數）與真人對戰勝率統計，主畫面亦提供加入桌面 App（PWA）安裝按鈕。主畫面的「全區統計」只統計已完成的真人對真人對局，依戰場人數分開計算，樣本不足時顯示「資料不足」。</p>
  <p class="rules-note">兵力上限倍率（依玩家數）：${k.join('；')}。</p>`;
}

function exhaustive() {
  const L = C.LEVELS;
  const ringSummary = Object.keys(L)
    .map((lv) => `Lv${lv}: ${L[lv].rings.join('/')}`)
    .join('；');
  return `
  <h3>A. 全域常數</h3>
  <ul class="rules-list">
    <li>模擬頻率 ${C.TICK_RATE} tick/秒；快照廣播頻率 ${C.SNAPSHOT_RATE} Hz（支援 WebSocket 增量士兵同步）；士兵半徑 ${C.SOLDIER_RADIUS}、速度 ${C.SOLDIER_SPEED}；自動偵測範圍 ${C.AUTO_ATTACK_RANGE}（表面至表面）；方陣間距 ${C.SQUARE_FORMATION_SPACING}。</li>
    <li>每名士兵對據點的傷害／修復／升級量皆為 ${C.SOLDIER_DAMAGE}／${C.SOLDIER_REPAIR}／${C.SOLDIER_UPGRADE}。</li>
    <li>最高等級 ${C.MAX_LEVEL}；一般地圖自然等級上限 ${C.MAP_NATURAL_MAX_LEVEL}。地圖生成時任兩據點圓心距離 ≥ 2×Lv${C.MAX_LEVEL} 半徑（${2 * L[C.MAX_LEVEL].radius}）＋間隙，因此即使雙方都升到 Lv${C.MAX_LEVEL}，圓也不會重疊。</li>
  </ul>
  <h3>B. 等級數值表</h3>
  ${levelTable()}
  <p class="rules-note">各層兵力環人數：${ringSummary}。環半徑 = 據點半徑 + ${C.FIRST_RING_OFFSET} + 環序號 × ${C.RING_SPACING}；最外的額外環再 +${C.OUTER_RING_OFFSET}。升級過程中，據點半徑在 Lv L 與 Lv L+1 之間隨升級進度比例平滑成長。</p>
  <h3>C. 兵力上限</h3>
  <p>陣營上限 C = B × K(P)，B 為該陣營目前持有的據點數量，P 為仍存活的玩家數，K(P)：P ≤3 為 ${getFactionCapMultiplier(3)}；4–6 為 ${getFactionCapMultiplier(6)}；7–12 為 ${getFactionCapMultiplier(12)}；≥13 為 ${getFactionCapMultiplier(13)}。超過上限時：不刪除任何士兵、據點停止生產；卡牌召喚無視上限，出生後計入現存總數。</p>
  <h3>D. 選卡與開局事件</h3>
  <ul class="rules-list">
    <li>每名玩家抽 ${8} 張（依權重），選 3 張。單人（SINGLE_AI）與多人（MULTIPLAYER）從選卡介面開啟起限時 ${C.DRAFT_TIME_LIMIT} 秒；沙盒（SANDBOX）不限時。</li>
    <li>鎖定後不可更換。逾時時：已暫選的 1–2 張保留，其餘從該玩家原 8 張中未被選的卡隨機補到 3 張，不會重複；未暫選則隨機選 3 張。</li>
    <li>所有玩家鎖定（或逾時自動補滿）後才進入戰鬥，卡牌計時與戰鬥時間從戰鬥開始計算。</li>
    <li>開局後前 ${C.START_ARROW_DURATION} 秒，自己的據點上方顯示大箭頭（僅視覺，不影響操作與判定）。</li>
    <li>開局後前 ${C.OPENING_SHIELD_DURATION} 秒，所有非中立據點皆套有防護罩；敵方士兵接觸防護罩據點會直接死亡且不造成任何傷害。</li>
  </ul>
  <h3>E. 卡牌完整規格（${CARD_CATALOG.length} 張）</h3>
  ${cardList(true)}
  <h3>F. 弓兵規格</h3>
  <ul class="rules-list">
    <li>轉化：每 ${C.ARCHER_CONVERT_INTERVAL} 秒，從持卡陣營「尚未成為弓兵」的士兵中隨機挑 1 名轉化；所有士兵（駐守、待命、移動中）皆可被轉化。轉化不增加士兵數，也不改變位置、駐守位置與當前指令。</li>
    <li>射程：以弓兵為圓心，半徑 ${C.ARCHER_RANGE_MULT} × 士兵半徑 = ${C.ARCHER_RANGE_MULT * C.SOLDIER_RADIUS}。每 ${C.ARCHER_ATTACK_INTERVAL} 秒攻擊一次，鎖定射程內最近的敵方士兵；同隊弓兵對同一敵人同時最多發射 3 支箭（且不超過擊殺所需剩餘箭數），多出的弓兵會改瞄射程內下一個敵人。</li>
    <li>箭矢速度 ${C.ARCHER_ARROW_SPEED}，只追擊發射當下鎖定的目標；目標已消失則箭矢消失。</li>
    <li>每名士兵累計命中數不分陣營共用；被射中 ${C.ARCHER_HITS_TO_KILL} 次死亡。遠程攻擊不取代碰撞：弓兵碰到敵方士兵仍同歸於盡。</li>
    <li>凍結（斷線）陣營的弓兵不轉化、不射擊。</li>
  </ul>
  <h3>G. 防禦塔參數</h3>
  <ul class="rules-list">
    <li>環繞速度 ${C.TOWER_ORBIT_SPEED} rad/s。</li>
    <li>砲塔：偵測 ${C.GUN_TOWER_DETECT_MULT}×、攻擊 ${C.GUN_TOWER_ATTACK_MULT}× 據點半徑；間隔 ${C.GUN_TOWER_INTERVAL}s；每次發射 3 顆子彈（各自夾 45°、中央瞄準目標），子彈速度 ${C.GUN_BULLET_SPEED}、半徑 ${C.GUN_BULLET_RADIUS}。</li>
    <li>震波塔：半徑 ${C.SHOCKWAVE_RADIUS_MULT}× 據點半徑，間隔 ${C.SHOCKWAVE_INTERVAL}s。</li>
    <li>火焰塔：偵測 ${C.FIRE_TOWER_DETECT_MULT}×、火焰 ${C.FIRE_TOWER_FLAME_MULT}× 據點半徑，扇形 45°，燃燒 ${C.FIRE_TOWER_BURN_DURATION}s，冷卻 ${C.FIRE_TOWER_COOLDOWN}s。</li>
    <li>緩速塔：半徑 ${C.SLOW_TOWER_RADIUS_MULT}×，敵方速度乘 ${C.SLOW_TOWER_SPEED_MULT}（多座重疊時連乘）。</li>
  </ul>
  <h3>H. 其他卡牌常數</h3>
  <p>區間卡牌每 ${C.CARD_INTERVAL} 秒；佔領獎勵同據點冷卻 ${C.CAPTURE_REWARD_COOLDOWN} 秒；焦土政策持續 ${C.SCORCHED_EARTH_DURATION} 秒、單據點冷卻 ${C.SCORCHED_EARTH_COOLDOWN} 秒；爆發加速 ×${C.BURST_SPEED_MULTIPLIER} 持續 ${C.BURST_SPEED_DURATION} 秒；永久加速 ×${C.PERMANENT_SPEED_MULTIPLIER}；據點 HP 加成 ×${C.BASE_HP_BOOST_MULTIPLIER}；生產間隔加成 ×${C.BASE_PROD_BOOST_MULTIPLIER}。</p>
  <h3>H2. 操作、通知、結算、房間與統計規格</h3>
  <ul class="rules-list">
    <li>三連點全選：無選取任何士兵（<code>selectedIds.size === 0</code>）、處於戰鬥階段且點擊位置不屬於任何據點亦未選中單兵時，3 次連續點擊間隔 ≤ 420ms 且位移在容許半徑內（滑鼠 28px／觸控 48px），即全選所有非凍結（<code>state !== FROZEN</code>）己方士兵。</li>
    <li>自動攻擊：開啟時隨機選取一座敵方據點（<code>ownerId !== null && ownerId !== myFactionId</code>），立即並每 5 秒將所有非凍結己方士兵派往該據點；只有當目標不存在、變為中立或已屬己方且 <code>hp ≥ maxHp × 0.5</code> 時才隨機切換下一個敵方據點。每次開啟皆重新隨機選取，可隨時手動關閉，對局結束／淘汰／離開自動停止。</li>
    <li>對戰中檢視：HUD「卡牌統計」統計本場所有陣營已選卡牌與次數；未選兵時點擊敵方據點顯示該陣營持有卡牌。對戰 HUD 不提供中途返回主選單按鈕（維持離線凍結與重連），僅於淘汰後或對局結束後顯示返回主選單選項。</li>
    <li>同房間再比一場：多人房間於 <code>FINISHED</code> 狀態點擊「再比一場」，伺服器保留原房間代碼（<code>roomId</code>）與在線玩家並重置回 <code>LOBBY</code> 與新地圖種子；其餘仍在查看結算的玩家收到 <code>REMATCH_AVAILABLE</code> 提示，點擊即可同房集合。</li>
    <li>戰局內通知只有「A 淘汰 B」（A 為奪下 B 最後一座據點的陣營），不顯示個別士兵擊殺。</li>
    <li>擊殺數（僅用於結算與統計）：以淘汰的對手陣營數計算（奪下對手最後一座據點即計 1 擊殺）。</li>
    <li>結算「統計」頁：每 1 秒記錄各陣營士兵數與基地數的折線圖；擊殺排名依擊殺數排序（同數者名次較佳者在前），並顯示排名前 ⌊玩家總數 × 20%⌋ 名（至少 1 名）所使用的 3 張卡牌。</li>
    <li>最終名次：勝者第 1；其餘依淘汰先後，越晚被淘汰名次越佳。</li>
    <li>對局生命週期：伺服器判定所有真人玩家都已離開時，對局立刻結束，不再允許任何人重新進入，且不計入全區統計。</li>
    <li>全區統計：只計入「至少 2 名真人玩家、已分出勝者」的多人對局，依戰場總人數（含 AI 補位）分開統計；卡牌與行為統計只計真人玩家。樣本數低於 ${C.STATS_MIN_SAMPLES} 時顯示「資料不足」。開局佔領指戰鬥開始後 ${C.OPENING_PHASE_SECONDS} 秒內的佔領；基地轉手次數僅內部記錄、不於戰場動態顯示。僅保存彙整後的計數，不保存回放。</li>
  </ul>
  <h3>I. 30 項事件與例外規則</h3>
  <ol class="rules-list">
    <li>移動途中目標據點易主：士兵繼續前進，改為修復（若已成己方）。</li>
    <li>移動中的士兵沿路與敵方士兵 1 對 1 碰撞同歸於盡。</li>
    <li>經過敵方據點會撞擊據點並消失；移動途中經過己方據點，不修復、不升級、不消失。</li>
    <li>5–6. 修復滿血後多餘士兵不轉為升級進度；升級進度與血量分開計算。</li>
    <li>7、20. 升級完成後駐守人數不變，兵力環依新等級重建並向外擴張。</li>
    <li>8. 升級中被攻擊：先扣升級進度，再扣血量；進度扣完後等級不變。</li>
    <li>9–10. 血量歸零通常立刻易主並保留等級，血量為 0；已 0 血的據點立刻被下一個接觸的敵方陣營佔領（若持有「焦土政策」且未在冷卻內，則維持原勢力 ${C.SCORCHED_EARTH_DURATION} 秒且各方無法補血或攻擊，冷卻 ${C.SCORCHED_EARTH_COOLDOWN} 秒）。</li>
    <li>11. 多陣營同時攻擊同一據點：同 tick 內隨機排序處理，決定性一擊者不固定。</li>
    <li>12–13. 多名士兵同時重疊時嚴格 1 對 1 消滅；已死亡士兵的碰撞無效。</li>
    <li>14–17. 重新下令立刻取消舊目標；圈選不改變移動與指令；同批命令送往同點形成方陣，兩批各自獨立、可重疊。</li>
    <li>18–19. 滿員據點多出的士兵進入最外環不消失；內環士兵離開時，外環立即遞補。</li>
    <li>21. 同 tick 生產與被佔領：若佔領先發生，該次生產作廢。</li>
    <li>22–23. 失去據點使兵力上限低於現有士兵：不刪除士兵，停止生產。</li>
    <li>24. 離線：陣營凍結、生產計時歸零，保留顏色、陣營與血量。</li>
    <li>25. 凍結的士兵與據點仍可被攻擊。</li>
    <li>26–27. 錯誤憑證無法解凍；正確憑證解凍後士兵回到待命，不恢復舊指令。</li>
    <li>28–30. 失去最後據點即淘汰，其士兵消失、待處理事件作廢；離線期間被淘汰者重連時回報已淘汰。灰色中立據點不阻止勝利判定。</li>
    <li>A2. 駐守士兵出擊自動攻擊後即永久脫離據點駐守。</li>
    <li>A4. 剛出生仍在據點圓內的己方士兵，若據點被敵方奪走且血量 0，會立刻回頭撞擊奪回。</li>
  </ol>`;
}

const RENDERERS = { basic, detailed, exhaustive };

export function initRulesUi() {
  const overlay = document.getElementById('rules-overlay');
  const content = document.getElementById('rules-content');
  if (!overlay || !content) return;
  const tabs = Array.from(overlay.querySelectorAll('.rules-tab'));

  function show(tier) {
    for (const t of tabs) {
      const on = t.dataset.tier === tier;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    content.innerHTML = RENDERERS[tier]();
    content.scrollTop = 0;
  }
  function open() {
    overlay.classList.remove('hidden');
    show(tabs.find((t) => t.classList.contains('active'))?.dataset.tier || 'basic');
  }
  function close() {
    overlay.classList.add('hidden');
  }

  for (const t of tabs) t.addEventListener('click', () => show(t.dataset.tier));
  for (const id of ['btn-open-rules-menu', 'btn-open-rules-hud']) {
    document.getElementById(id)?.addEventListener('click', open);
  }
  document.getElementById('btn-close-rules')?.addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) close();
  });
}
