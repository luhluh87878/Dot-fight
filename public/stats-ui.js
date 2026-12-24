// Results-screen statistics (KPI cards, line charts, kill ranking) and the main-menu global statistics overlay.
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
  const H = 225;
  const L = 44;
  const R = 14;
  const T = 18;
  const B = 28;
  const n = times.length;
  if (n < 2) {
    return `<div class="stats-chart"><h4>${esc(title)}</h4><p class="stats-empty">資料不足</p></div>`;
  }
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
      return `<polyline points="${pts}" fill="none" stroke="${f.color}" stroke-width="${mine ? 3.2 : 1.9}" stroke-linejoin="round" stroke-linecap="round" opacity="${mine ? 1 : 0.85}"/>`;
    })
    .join('');
  const legend = factions
    .map(
      (f) =>
        `<span class="chart-legend-item"><i style="background:${f.color}"></i>陣營 ${esc(f.id)}${f.id === myId ? '（你）' : ''}</span>`
    )
    .join('');
  return `<div class="stats-chart">
    <h4>${esc(title)}</h4>
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="${esc(title)}">
      ${grid}${xTicks}
      <text x="${L}" y="12" class="chart-axis">${esc(yLabel)}</text>
      ${lines}
    </svg>
    <div class="chart-legend">${legend}</div>
  </div>`;
}

/** Builds the 「統計」 pane shown in the results modal from `snapshot.summary`. */
export function buildResultsStatsHtml(summary, myFactionId, socialCtx = null) {
  if (!summary) return '<p class="stats-empty">本場沒有可用的統計資料。</p>';
  const factions = summary.factions;
  const me = factions.find((f) => f.id === myFactionId) || factions[0];
  const nameTag = (f) => (f.displayName && !f.isAI ? ` · ${esc(f.displayName)}` : '');
  const friendBtn = (f) => {
    if (!socialCtx?.mySub || !f.userId || f.userId === socialCtx.mySub || f.isAI) return '';
    if (socialCtx.friendsSet?.has(f.userId)) return '<span class="stats-tag">好友</span>';
    if (socialCtx.outgoingSet?.has(f.userId)) {
      return '<button type="button" class="friend-add-btn" disabled>已邀</button>';
    }
    return `<button type="button" class="friend-add-btn" data-add-friend="${esc(f.userId)}" title="送出交友邀請">+</button>`;
  };
  const kpiHtml = `<div class="stats-kpi-grid">
    <div class="stats-kpi-card">
      <div class="stats-kpi-label">本場時長</div>
      <div class="stats-kpi-val">${fmtTime(summary.duration)}</div>
      <div class="stats-kpi-sub">${summary.playerCount} 陣營對戰</div>
    </div>
    <div class="stats-kpi-card">
      <div class="stats-kpi-label">你的表現（陣營 ${esc(me?.id || '-')}${me ? nameTag(me) : ''}）</div>
      <div class="stats-kpi-val">第 ${me?.rank ?? '-'} 名</div>
      <div class="stats-kpi-sub">淘汰 ${me?.kills ?? 0} 位對手 · 最高 ${me?.peakSoldiers ?? 0} 兵</div>
    </div>
  </div>`;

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
      const roleTag = f.id === myFactionId ? '<span class="stats-tag">你</span>' : f.isAI ? '<span class="stats-tag muted">AI</span>' : '';
      const topTag = top ? '<span class="stats-tag top">前 20%</span>' : '';
      return `<tr class="${top ? 'is-top' : ''}">
        <td><span class="stats-rank-pill${top ? ' top' : ''}">${i + 1}</span></td>
        <td><i class="stats-dot" style="background:${f.color}"></i>陣營 ${esc(f.id)}${nameTag(f)}${roleTag}${topTag}${friendBtn(f)}</td>
        <td class="num"><strong>${f.kills}</strong></td>
        <td class="num">第 ${f.rank} 名</td>
      </tr>`;
    })
    .join('');

  const topCards = ranked
    .slice(0, showN)
    .map(
      (f, i) => `<div class="stats-topcards">
        <div class="stats-topcards-head">
          <span><i class="stats-dot" style="background:${f.color}"></i>擊殺第 ${i + 1} 名 · 陣營 ${esc(f.id)}${nameTag(f)}</span>
          <span class="stats-tag top">淘汰 ${f.kills} 位對手</span>
        </div>
        <div class="stats-card-chips">${f.cards
          .map((id) => {
            const c = CARD_BY_ID[id];
            return `<div class="stats-card-chip">
              <div class="stats-card-chip-title">
                <span>${esc(cardName(id))}</span>
                <span class="stats-card-chip-cat">${esc(c?.category || '')}</span>
              </div>
            </div>`;
          })
          .join('')}</div>
      </div>`
    )
    .join('');

  return `${kpiHtml}${soldierChart}${baseChart}
    <div class="stats-chart">
      <h4>擊殺排名（前 ${showN} 名卡牌）</h4>
      <div class="rules-table-wrap"><table class="rules-table">
        <thead><tr><th>排名</th><th>陣營</th><th class="num">擊殺對手數</th><th class="num">最終名次</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <p class="rules-note">擊殺計算：以實際淘汰（奪下最後一座據點）的對手陣營數計算；前 ${showN} 名採 ⌊${factions.length} × 20%⌋（至少 1 名）。</p>
      ${topCards}
    </div>`;
}

// ---------------------------------------------------------------------------
// Global statistics overlay (main menu)
// ---------------------------------------------------------------------------
const insuf = '<span class="stats-tag muted">資料不足</span>';
const pct = (v) => (v === null ? insuf : `${(v * 100).toFixed(1)}%`);
const num1 = (v) => (v === null ? insuf : v.toFixed(1));
const num2 = (v) => (v === null ? insuf : v.toFixed(2));
const secs = (v) => (v === null ? insuf : fmtTime(v));

function pctBar(v) {
  if (v === null) return insuf;
  const p = Math.max(0, Math.min(100, v * 100));
  return `<span class="stats-bar-cell">
    <span class="stats-bar-track"><span class="stats-bar-fill" style="width:${p.toFixed(1)}%"></span></span>
    <span>${p.toFixed(1)}%</span>
  </span>`;
}

function overviewSection(d) {
  const b = d.behavior;
  const e = d.environment;
  return `
    <h3>戰場環境（${d.matches} 場）</h3>
    <div class="stats-kpi-grid">
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均對局時間</div><div class="stats-kpi-val">${secs(e.avgDuration)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均勝利士兵數</div><div class="stats-kpi-val">${num1(e.avgWinnerSoldiers)}</div></div>
    </div>
    <h3>玩家戰術與行為（${b.players} 位真人玩家）</h3>
    <p class="rules-note">「開局」指戰鬥開始後 ${GAME_CONFIG.OPENING_PHASE_SECONDS} 秒內；平均淘汰時間僅統計曾被淘汰的玩家。</p>
    <div class="stats-kpi-grid">
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均開局佔領基地數</div><div class="stats-kpi-val">${num2(b.avgOpeningCaptures)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均首次佔領時間</div><div class="stats-kpi-val">${secs(b.avgFirstCaptureTime)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均最高士兵數</div><div class="stats-kpi-val">${num1(b.avgPeakSoldiers)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均基地升級次數</div><div class="stats-kpi-val">${num2(b.avgUpgrades)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均擊殺對手數</div><div class="stats-kpi-val">${num2(b.avgKills)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均淘汰時間</div><div class="stats-kpi-val">${secs(b.avgEliminatedTime)}</div></div>
      <div class="stats-kpi-card"><div class="stats-kpi-label">平均存活排名</div><div class="stats-kpi-val">${num2(b.avgRank)}</div></div>
    </div>`;
}

function cardsSection(d) {
  const sortedBy = (key, dir = -1) =>
    [...d.cards].sort((a, b) => {
      const av = a[key] === null ? -Infinity : a[key];
      const bv = b[key] === null ? -Infinity : b[key];
      return dir * (av - bv) || a.id.localeCompare(b.id);
    });
  const table = (title, key, cellFn, desc, dir = -1, nKey = 'picked') => `
    <h4>${title}</h4>
    <p class="rules-note">${desc}</p>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>卡牌</th><th class="num">${title}</th><th class="num">樣本數</th></tr></thead>
      <tbody>${sortedBy(key, dir)
        .map(
          (c) =>
            `<tr><td>${esc(cardName(c.id))}</td><td class="num">${cellFn(c[key])}</td><td class="num">${c[nKey]}</td></tr>`
        )
        .join('')}</tbody></table></div>`;
  return `
    <h3>卡牌統計（三項指標獨立呈現）</h3>
    ${table('選擇率', 'pickRate', pctBar, '出現在 8 張候選並被選入 3 張卡組的機率（樣本數＝出現次數）。', -1, 'offered')}
    ${table('勝率', 'winRate', pctBar, '持有該卡取得第 1 名的比例（樣本數＝持有人次）。')}
    ${table('平均排名', 'avgRank', num2, '持有該卡的平均最終名次，數字越小越佳（樣本數＝持有人次）。', 1)}`;
}

function combosSection(d) {
  const pillList = (ids) =>
    `<div class="stats-combo-pills">${ids
      .map((i) => `<span class="stats-combo-pill">${esc(cardName(i))}</span>`)
      .join('')}</div>`;
  const list = (title, arr) => `
    <h4>${title}</h4>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>組合</th><th class="num">次數</th><th class="num">佔比</th><th class="num">勝率</th><th class="num">平均排名</th></tr></thead>
      <tbody>${
        arr.length
          ? arr
              .map(
                (c) =>
                  `<tr><td>${pillList(c.ids)}</td><td class="num">${c.n}</td><td class="num">${pct(c.share)}</td><td class="num">${pctBar(c.winRate)}</td><td class="num">${num2(c.avgRank)}</td></tr>`
              )
              .join('')
          : `<tr><td colspan="5">${insuf}</td></tr>`
      }</tbody></table></div>`;
  return `<h3>最熱門卡牌組合</h3>${list('兩張組合（Top 10）', d.pairs)}${list('三張組合（Top 10）', d.triples)}`;
}

function correlationSection(d, boards, sizes) {
  const corr = `<h3>卡牌與戰術關聯</h3>
    <p class="rules-note">持有該卡的玩家在佔領、存活、兵力與擊殺的平均表現（樣本數＝持有人次）。</p>
    <div class="rules-table-wrap"><table class="rules-table">
      <thead><tr><th>卡牌</th><th class="num">平均佔領</th><th class="num">平均存活</th><th class="num">最高士兵</th><th class="num">平均擊殺</th><th class="num">樣本</th></tr></thead>
      <tbody>${[...d.cards]
        .sort((a, b) => b.picked - a.picked || a.id.localeCompare(b.id))
        .map(
          (c) =>
            `<tr><td>${esc(cardName(c.id))}</td><td class="num">${num2(c.avgCaptures)}</td><td class="num">${secs(c.avgSurvival)}</td><td class="num">${num1(c.avgPeak)}</td><td class="num">${num2(c.avgKills)}</td><td class="num">${c.picked}</td></tr>`
        )
        .join('')}</tbody></table></div>`;

  const derived = new Map(sizes.map((s) => [s, deriveBoard(boards[s])]));
  const keys = new Map();
  for (const s of sizes) {
    for (const p of derived.get(s).pairs.slice(0, 5)) keys.set(p.key, p.ids);
  }
  if (keys.size === 0) return corr;
  const head = sizes.map((s) => `<th class="num">${s} 人</th>`).join('');
  const rows = Array.from(keys.entries())
    .map(([key, ids]) => {
      const cells = sizes
        .map((s) => {
          const board = boards[s];
          const e = board.pairs[key];
          const share = board.humanPlayers >= GAME_CONFIG.STATS_MIN_SAMPLES ? (e ? e.n : 0) / board.humanPlayers : null;
          return `<td class="num">${pct(share)}</td>`;
        })
        .join('');
      return `<tr><td><div class="stats-combo-pills">${ids.map((i) => `<span class="stats-combo-pill">${esc(cardName(i))}</span>`).join('')}</div></td>${cells}</tr>`;
    })
    .join('');
  return `${corr}<h3>組合熱度跨人數比較</h3>
    <p class="rules-note">各人數戰場分開計算，並排比較真人玩家選擇該兩張組合的比例。</p>
    <div class="rules-table-wrap"><table class="rules-table"><thead><tr><th>組合</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function initGlobalStatsUi() {
  const overlay = document.getElementById('stats-overlay');
  const content = document.getElementById('stats-content');
  const tabsEl = document.getElementById('stats-size-tabs');
  if (!overlay || !content || !tabsEl) return;
  let data = null;
  let activeSize = null;
  let activeSub = 'overview';

  const subTabs = [
    ['overview', '總覽與行為'],
    ['cards', '卡牌表現'],
    ['combos', '熱門組合'],
    ['correlation', '戰術關聯'],
  ];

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
      : `<p class="rules-note stats-warn">此戰場目前完成 ${d.matches} 場（未達 ${data.minSamples} 場門檻），樣本不足的項目將顯示「資料不足」。</p>`;
    const subNav = `<div class="stats-subtabs">${subTabs
      .map(
        ([k, label]) =>
          `<button type="button" class="stats-subtab${activeSub === k ? ' active' : ''}" data-sub="${k}">${label}</button>`
      )
      .join('')}</div>`;
    const body =
      activeSub === 'overview'
        ? overviewSection(d)
        : activeSub === 'cards'
          ? cardsSection(d)
          : activeSub === 'combos'
            ? combosSection(d)
            : correlationSection(d, data.boards, sizes);
    content.innerHTML = `${warn}${subNav}${body}`;
    content.scrollTop = 0;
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
  content.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sub]');
    if (!btn) return;
    activeSub = btn.dataset.sub;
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
