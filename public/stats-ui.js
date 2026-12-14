// Results-screen statistics (line charts, kill ranking) and the main-menu global statistics overlay.
import { CARD_BY_ID } from '/shared/cards.js';
import { GAME_CONFIG } from '/shared/config.js';
import { deriveBoard, rankByKills, topKillerCount } from '/shared/statsMath.js';

function esc(s) {
  return String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

function cardName(id) {
  return CARD_BY_ID[id]?.name || id;
}

function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function lineChart({ title, times, series, factions, myId, yLabel }) {
  const W = 640;
  const H = 260;
  const L = 44;
  const R = 12;
  const T = 14;
  const B = 28;
  const n = times.length;
  if (n < 2) return `<div class="stats-chart"><h4>${esc(title)}</h4><p class="stats-empty">資料不足</p></div>`;
  let maxY = 1;
  for (const f of factions) for (const v of series[f.id] || []) maxY = Math.max(maxY, v);
  const tMax = Math.max(1, times[n - 1]);
  const x = (t) => L + (t / tMax) * (W - L - R);
  const y = (v) => T + (1 - v / maxY) * (H - T - B);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((g) => {
      const v = maxY * g;
      return `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="chart-grid"/><text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="chart-axis">${Math.round(v)}</text>`;
    })
    .join('');
  const xTicks = [0, 0.5, 1]
    .map((g) => {
      const t = tMax * g;
      return `<text x="${x(t).toFixed(1)}" y="${H - 8}" text-anchor="${g === 0 ? 'start' : g === 1 ? 'end' : 'middle'}" class="chart-axis">${fmtTime(t)}</text>`;
    })
    .join('');
  const lines = factions
    .map((f) => {
      const pts = (series[f.id] || [])
        .map((v, i) => `${x(times[i]).toFixed(1)},${y(v).toFixed(1)}`)
        .join(' ');
      const mine = f.id === myId;
      return `<polyline points="${pts}" fill="none" stroke="${f.color}" stroke-width="${mine ? 3 : 1.8}" stroke-linejoin="round" stroke-linecap="round" opacity="${mine ? 1 : 0.85}"/>`;
    })
    .join('');
  const legend = factions
    .map(
      (f) =>
        `<span class="chart-legend-item"><i style="background:${f.color}"></i>${esc(f.id)}${f.id === myId ? '（你）' : ''}</span>`
    )
    .join('');
  return `<div class="stats-chart">
    <h4>${esc(title)}</h4>
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="${esc(title)}">
      ${grid}${xTicks}
      <text x="${L}" y="10" class="chart-axis">${esc(yLabel)}</text>
      ${lines}
    </svg>
    <div class="chart-legend">${legend}</div>
  </div>`;
}

/** Builds the 「統計」 pane shown in the results modal from `snapshot.summary`. */
export function buildResultsStatsHtml(summary, myFactionId) {
  if (!summary) return '<p class="stats-empty">本場沒有可用的統計資料。</p>';
  const factions = summary.factions;
  const soldierChart = lineChart({
    title: '士兵數量變化',
    times: summary.times,
    series: summary.soldierSeries,
    factions,
    myId: myFactionId,
    yLabel: '士兵數',
  });
  const baseChart = lineChart({
    title: '基地數量變化',
    times: summary.times,
    series: summary.baseSeries,
    factions,
    myId: myFactionId,
    yLabel: '基地數',
  });

  const ranked = rankByKills(factions);
  const showN = topKillerCount(factions.length);
  const rows = ranked
    .map((f, i) => {
      const top = i < showN;
      return `<tr class="${top ? 'is-top' : ''}">
        <td>${i + 1}</td>
        <td><i class="stats-dot" style="background:${f.color}"></i>${esc(f.id)}${f.id === myFactionId ? '（你）' : f.isAI ? ' (AI)' : ''}</td>
        <td><strong>${f.kills}</strong></td>
        <td>${f.rank}</td>
      </tr>`;
    })
    .join('');
  const topCards = ranked
    .slice(0, showN)
    .map(
      (f, i) => `<div class="stats-topcards">
        <div class="stats-topcards-head"><i class="stats-dot" style="background:${f.color}"></i>第 ${i + 1} 名 · 陣營 ${esc(f.id)} · ${f.kills} 擊殺</div>
        <ul class="rules-list">${f.cards
          .map((id) => {
            const c = CARD_BY_ID[id];
            return `<li><strong>${esc(cardName(id))}</strong>：${esc(c ? c.detailDesc || c.desc : '')}</li>`;
          })
          .join('')}</ul>
      </div>`
    )
    .join('');

  return `${soldierChart}${baseChart}
    <div class="stats-chart">
      <h4>擊殺排名</h4>
      <div class="rules-table-wrap"><table class="rules-table">
        <thead><tr><th>排名</th><th>陣營</th><th>擊殺數</th><th>最終名次</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <p class="rules-note">擊殺計算：士兵互撞同歸於盡時雙方各記 1 擊殺；砲塔、震波塔、火焰塔與弓箭的擊殺歸放置者。擊殺排名前 ${showN} 名（玩家總數 ${factions.length} × 20% 無條件捨去，至少顯示 1 名）的卡牌如下。</p>
      ${topCards}
    </div>`;
}

// ---------------------------------------------------------------------------
// Global statistics overlay (main menu)
// ---------------------------------------------------------------------------
const pct = (v) => (v === null ? '資料不足' : `${(v * 100).toFixed(1)}%`);
const num1 = (v) => (v === null ? '資料不足' : v.toFixed(1));
const num2 = (v) => (v === null ? '資料不足' : v.toFixed(2));
const secs = (v) => (v === null ? '資料不足' : fmtTime(v));

function cardsSection(d) {
  const sortedBy = (key, dir = -1) =>
    [...d.cards].sort((a, b) => {
      const av = a[key] === null ? -Infinity : a[key];
      const bv = b[key] === null ? -Infinity : b[key];
      return dir * (av - bv) || a.id.localeCompare(b.id);
    });
  const table = (title, key, fmt, desc, dir = -1, nKey = 'picked') => `
    <h4>${title}</h4>
    <p class="rules-note">${desc}</p>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>卡牌</th><th>${title}</th><th>樣本數</th></tr></thead>
      <tbody>${sortedBy(key, dir)
        .map(
          (c) =>
            `<tr><td>${esc(cardName(c.id))}</td><td>${fmt(c[key])}</td><td>${c[nKey]}</td></tr>`
        )
        .join('')}</tbody></table></div>`;
  return `
    <h3>卡牌統計</h3>
    ${table('選擇率', 'pickRate', pct, '卡牌出現在玩家 8 張候選中、最後被選入 3 張卡組的比例。樣本數＝出現次數。', -1, 'offered')}
    ${table('勝率', 'winRate', pct, '持有該卡的玩家取得第 1 名的比例。樣本數＝持有人次。')}
    ${table('平均排名', 'avgRank', num2, '持有該卡的玩家平均最終名次（數字越小越好）。', 1)}`;
}

function combosSection(d) {
  const list = (title, arr) => `
    <h4>${title}</h4>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>組合</th><th>被選次數</th><th>佔玩家比例</th><th>勝率</th><th>平均排名</th></tr></thead>
      <tbody>${
        arr.length
          ? arr
              .map(
                (c) =>
                  `<tr><td>${c.ids.map((i) => esc(cardName(i))).join(' + ')}</td><td>${c.n}</td><td>${pct(c.share)}</td><td>${pct(c.winRate)}</td><td>${num2(c.avgRank)}</td></tr>`
              )
              .join('')
          : '<tr><td colspan="5">資料不足</td></tr>'
      }</tbody></table></div>`;
  return `<h3>最熱門卡牌組合</h3>${list('兩張組合', d.pairs)}${list('三張組合', d.triples)}`;
}

function behaviorSection(d) {
  const b = d.behavior;
  return `<h3>玩家戰術與行為</h3>
    <p class="rules-note">樣本數＝真人玩家人次：${b.players}。「開局」指戰鬥開始後 ${GAME_CONFIG.OPENING_PHASE_SECONDS} 秒內。</p>
    <div class="rules-table-wrap"><table class="rules-table"><tbody>
      <tr><td>平均開局佔領基地數</td><td>${num2(b.avgOpeningCaptures)}</td></tr>
      <tr><td>平均首次佔領時間</td><td>${secs(b.avgFirstCaptureTime)}</td></tr>
      <tr><td>平均最高士兵數</td><td>${num1(b.avgPeakSoldiers)}</td></tr>
      <tr><td>平均基地升級次數</td><td>${num2(b.avgUpgrades)}</td></tr>
      <tr><td>平均擊殺數</td><td>${num2(b.avgKills)}</td></tr>
      <tr><td>平均淘汰時間（僅被淘汰者）</td><td>${secs(b.avgEliminatedTime)}</td></tr>
      <tr><td>平均存活排名</td><td>${num2(b.avgRank)}</td></tr>
    </tbody></table></div>`;
}

function environmentSection(d) {
  const e = d.environment;
  return `<h3>戰場環境</h3>
    <p class="rules-note">樣本數＝完成對局數：${d.matches}。基地轉手次數包含奪取中立據點。</p>
    <div class="rules-table-wrap"><table class="rules-table"><tbody>
      <tr><td>平均對局時間</td><td>${secs(e.avgDuration)}</td></tr>
      <tr><td>平均基地轉手次數</td><td>${num1(e.avgBaseTransfers)}</td></tr>
      <tr><td>平均勝利士兵數</td><td>${num1(e.avgWinnerSoldiers)}</td></tr>
    </tbody></table></div>`;
}

function correlationSection(d) {
  return `<h3>卡牌與戰術關聯</h3>
    <p class="rules-note">持有該卡的玩家，在佔領、存活與兵力上的平均表現（樣本數＝持有人次，不足顯示「資料不足」）。</p>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>卡牌</th><th>平均佔領基地數</th><th>平均存活時間</th><th>平均最高士兵數</th><th>平均擊殺</th><th>樣本數</th></tr></thead>
      <tbody>${[...d.cards]
        .sort((a, b) => b.picked - a.picked || a.id.localeCompare(b.id))
        .map(
          (c) =>
            `<tr><td>${esc(cardName(c.id))}</td><td>${num2(c.avgCaptures)}</td><td>${secs(c.avgSurvival)}</td><td>${num1(c.avgPeak)}</td><td>${num2(c.avgKills)}</td><td>${c.picked}</td></tr>`
        )
        .join('')}</tbody></table></div>`;
}

function crossSizeSection(boards, sizes) {
  // Pair popularity (share of human players choosing it) side by side across battlefield sizes
  const derived = new Map(sizes.map((s) => [s, deriveBoard(boards[s])]));
  const keys = new Map();
  for (const s of sizes) {
    for (const p of derived.get(s).pairs.slice(0, 5)) keys.set(p.key, p.ids);
  }
  if (keys.size === 0) return '';
  const head = sizes.map((s) => `<th>${s} 人</th>`).join('');
  const rows = Array.from(keys.entries())
    .map(([key, ids]) => {
      const cells = sizes
        .map((s) => {
          const board = boards[s];
          const e = board.pairs[key];
          const share = board.humanPlayers >= GAME_CONFIG.STATS_MIN_SAMPLES ? (e ? e.n : 0) / board.humanPlayers : null;
          return `<td>${pct(share)}</td>`;
        })
        .join('');
      return `<tr><td>${ids.map((i) => esc(cardName(i))).join(' + ')}</td>${cells}</tr>`;
    })
    .join('');
  return `<h3>組合熱度跨人數比較</h3>
    <p class="rules-note">各人數戰場中，真人玩家選擇該兩張組合的比例；不同人數分開計算、僅並排比較。</p>
    <div class="rules-table-wrap"><table class="rules-table"><thead><tr><th>組合</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function initGlobalStatsUi() {
  const overlay = document.getElementById('stats-overlay');
  const content = document.getElementById('stats-content');
  const tabsEl = document.getElementById('stats-size-tabs');
  if (!overlay || !content || !tabsEl) return;
  let data = null;
  let activeSize = null;

  function render() {
    if (!data) return;
    const sizes = Object.keys(data.boards)
      .map(Number)
      .sort((a, b) => a - b);
    if (sizes.length === 0) {
      tabsEl.innerHTML = '';
      content.innerHTML =
        '<p class="stats-empty">資料不足：目前還沒有已完成的真人對真人對局。統計依戰場人數分開計算。</p>';
      return;
    }
    if (!sizes.includes(activeSize)) activeSize = sizes[0];
    tabsEl.innerHTML = sizes
      .map(
        (s) =>
          `<button type="button" class="rules-tab${s === activeSize ? ' active' : ''}" data-size="${s}">${s} 人戰場（${data.boards[s].matches} 場）</button>`
      )
      .join('');
    const d = deriveBoard(data.boards[activeSize], data.minSamples);
    const warn = d.enoughMatches
      ? ''
      : `<p class="rules-note stats-warn">此戰場已完成 ${d.matches} 場，未達 ${data.minSamples} 場，下列數值樣本不足，僅供參考，未達門檻的項目顯示「資料不足」。</p>`;
    content.innerHTML = `${warn}${cardsSection(d)}${combosSection(d)}${behaviorSection(d)}${environmentSection(d)}${correlationSection(d)}${crossSizeSection(data.boards, sizes)}`;
  }

  async function open() {
    overlay.classList.remove('hidden');
    content.innerHTML = '<p class="stats-empty">載入中…</p>';
    try {
      const res = await fetch(`${window.DOT_RTS_API_BASE || ''}/api/stats`, { cache: 'no-store' });
      data = await res.json();
      render();
    } catch {
      content.innerHTML = '<p class="stats-empty">無法取得全區統計（需連線至伺服器）。</p>';
    }
  }
  function close() {
    overlay.classList.add('hidden');
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-size]');
    if (!btn) return;
    activeSize = Number(btn.dataset.size);
    render();
  });
  document.getElementById('btn-open-stats-menu')?.addEventListener('click', open);
  document.getElementById('btn-close-stats')?.addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !overlay.classList.contains('hidden')) close();
  });
}
