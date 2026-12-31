import { AIController } from '/shared/ai.js';
import { CARD_BY_ID, DRAFT_PICK_COUNT } from '/shared/cards.js';
import { GAME_CONFIG, getFactionColor, indexToFactionCode } from '/shared/config.js';
import { GameEngine, computeRectFormation } from '/shared/engine.js';
import { initRulesUi } from './rules.js';
import { buildResultsStatsHtml, initGlobalStatsUi } from './stats-ui.js';

// Configurable backend origin for decoupled frontend/backend deployments
const API_BASE = window.DOT_RTS_API_BASE || '';

// ---------------------------------------------------------------------------
// DOM Elements
// ---------------------------------------------------------------------------
const canvas = document.getElementById('battlefield-canvas');
const ctx = canvas.getContext('2d');
const minimapCanvas = document.getElementById('minimap-canvas');
const minimapCtx = minimapCanvas.getContext('2d');

const menuOverlay = document.getElementById('menu-overlay');
const menuSetupView = document.getElementById('menu-setup-view');
const lobbyWaitingView = document.getElementById('lobby-waiting-view');
const hudLayer = document.getElementById('hud-layer');
const sandboxBar = document.getElementById('sandbox-bar');
const draftOverlay = document.getElementById('draft-overlay');

const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalDesc = document.getElementById('modal-desc');
const modalActions = document.getElementById('modal-actions');
const toastEl = document.getElementById('toast-msg');

const savedBanner = document.getElementById('saved-reconnect-banner');
const savedRoomLabel = document.getElementById('saved-room-label');
const savedFactionLabel = document.getElementById('saved-faction-label');

// ---------------------------------------------------------------------------
// Client State
// ---------------------------------------------------------------------------
const STORAGE_KEY = 'dot_rts_active_session_v1';

const state = {
  ws: null,
  connected: false,
  selectedTab: 'SINGLE_AI',

  roomId: null,
  mode: 'SINGLE_AI',
  myFactionId: 'A',
  reconnectToken: null,
  sandboxTokens: {}, // factionId -> token (SANDBOX only)
  sandboxDropActive: false,
  sandboxDropArcher: false,

  snapshot: null,
  factionMap: new Map(), // factionId -> faction object
  baseById: new Map(), // baseId -> base object
  // Smooth visual interpolation map: soldierId -> { x, y, tx, ty, factionId, stateCode }
  renderSoldiers: new Map(),
  draftSelection: new Set(),

  // Selection & Gesture state
  selectedIds: new Set(),
  panToolActive: false, // Toggleable 1-finger pan mode for touch convenience
  spacePressed: false,
  keysPressed: new Set(),

  pointer: {
    active: false,
    mode: null, // 'SELECT' | 'PAN' | 'SANDBOX_DROP'
    pointerId: null,
    pointerType: 'mouse',
    button: 0,
    startScreenX: 0,
    startScreenY: 0,
    currScreenX: 0,
    currScreenY: 0,
    startWorldX: 0,
    startWorldY: 0,
    currWorldX: 0,
    currWorldY: 0,
    isDragging: false,
  },

  tripleTap: {
    count: 0,
    lastTime: 0,
    startX: 0,
    startY: 0,
  },

  autoAttack: {
    enabled: false,
    targetBaseId: null,
    lastDispatchAt: 0,
  },

  // Multi-touch pinch/pan tracking
  activeTouches: new Map(), // pointerId -> { x, y }
  pinchPrevDist: null,
  pinchPrevMid: null,
  pinchGestureOccurred: false,
  minimapCollapsed: false,

  // Camera transform: screen = (world - cam) * zoom + screenCenter
  camera: {
    x: 600,
    y: 450,
    zoom: 1,
    minZoom: 0.22,
    maxZoom: 2.8,
    initialized: false,
  },

  // Subtle transient dispatch command feedback rings & tower shockwave visuals
  orderPulses: [], // Array of { x, y, radius, maxRadius, color, alpha }
  shockwaveVisuals: [], // Array of { x, y, radius, maxRadius, color, alpha }
  modalDismissedForGameOver: false,
};

function resetPointerState() {
  state.pointer.active = false;
  state.pointer.isDragging = false;
  state.activeTouches.clear();
  state.pinchPrevDist = null;
  state.pinchPrevMid = null;
  state.pinchGestureOccurred = false;
  if (!state.panToolActive && !state.spacePressed) {
    canvas.classList.remove('panning');
  }
}

window.addEventListener('blur', resetPointerState);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) resetPointerState();
});

// ---------------------------------------------------------------------------
// Toast & Modal Helpers
// ---------------------------------------------------------------------------
let toastTimeout = null;
function showToast(text, duration = 2600) {
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toastEl.classList.add('hidden');
  }, duration);
}

function formatMatchTime(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

document.getElementById('modal-results-wrap')?.addEventListener('click', (e) => {
  const addBtn = e.target.closest('[data-add-friend]');
  if (addBtn) {
    const toSub = addBtn.dataset.addFriend;
    if (toSub) {
      addBtn.disabled = true;
      addBtn.textContent = '已邀';
      sendWs({ type: 'SEND_FRIEND_REQUEST', toSub });
    }
    return;
  }
  const btn = e.target.closest('[data-pane-btn]');
  if (!btn) return;
  const wrap = btn.closest('#modal-results-wrap');
  for (const b of wrap.querySelectorAll('[data-pane-btn]')) {
    b.classList.toggle('active', b === btn);
  }
  for (const p of wrap.querySelectorAll('[data-pane]')) {
    p.classList.toggle('hidden', p.dataset.pane !== btn.dataset.paneBtn);
  }
});

// In-battle notices: only faction eliminations ("A 淘汰 B") are announced.
let lastNoticeId = null;
function processNotices(snap) {
  const feed = document.getElementById('notice-feed');
  if (!feed) return;
  const list = Array.isArray(snap.notices) ? snap.notices : [];
  if (lastNoticeId === null) {
    // First snapshot after joining/reconnecting: do not replay old notices
    lastNoticeId = list.length ? list[list.length - 1].id : 0;
    return;
  }
  for (const n of list) {
    if (n.id <= lastNoticeId) continue;
    lastNoticeId = n.id;
    if (n.type !== 'ELIMINATION') continue;
    const colorOf = (id) => state.factionMap.get(id)?.color || '#8E939E';
    const el = document.createElement('div');
    el.className = 'notice-item';
    const by = n.by
      ? `<span class="notice-dot" style="background:${colorOf(n.by)}"></span>${n.by}`
      : '';
    el.innerHTML = `${by} 淘汰 <span class="notice-dot" style="background:${colorOf(n.victim)}"></span>${n.victim}`;
    feed.appendChild(el);
    while (feed.children.length > 4) feed.removeChild(feed.firstChild);
    setTimeout(() => el.classList.add('fade'), 4000);
    setTimeout(() => el.remove(), 4600);
  }
}

function showModal({ title, description, resultsHtml = '', wide = false, buttons }) {
  resetPointerState();
  const modalCard = modalBackdrop.querySelector('.modal-card');
  const resultsWrap = document.getElementById('modal-results-wrap');
  modalTitle.textContent = title;
  modalDesc.textContent = description;
  if (modalCard) {
    modalCard.classList.toggle('modal-card-wide', Boolean(wide));
  }
  if (resultsWrap) {
    if (resultsHtml) {
      resultsWrap.innerHTML = resultsHtml;
      resultsWrap.classList.remove('hidden');
    } else {
      resultsWrap.innerHTML = '';
      resultsWrap.classList.add('hidden');
    }
  }
  modalActions.innerHTML = '';
  for (const b of buttons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${b.primary ? 'btn-primary' : 'btn-secondary'}`;
    btn.textContent = b.label;
    btn.addEventListener('click', b.onClick);
    modalActions.appendChild(btn);
  }
  modalBackdrop.classList.remove('hidden');
}

function hideModal() {
  const modalCard = modalBackdrop.querySelector('.modal-card');
  const resultsWrap = document.getElementById('modal-results-wrap');
  if (modalCard) modalCard.classList.remove('modal-card-wide');
  if (resultsWrap) {
    resultsWrap.innerHTML = '';
    resultsWrap.classList.add('hidden');
  }
  modalBackdrop.classList.add('hidden');
  if (state.snapshot) {
    updateHud();
  }
}

// ---------------------------------------------------------------------------
// Session Persistence (Reconnect Support - Rule D3)
// ---------------------------------------------------------------------------
function saveSession(roomId, factionId, reconnectToken, mode) {
  if (!roomId || !factionId || !reconnectToken || mode !== 'MULTIPLAYER') return;
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ roomId, factionId, reconnectToken, mode, ts: Date.now() })
    );
  } catch {
    // ignore storage errors
  }
  refreshSavedBanner();
}

function loadSavedSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed.roomId || !parsed.factionId || !parsed.reconnectToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clearSavedSession() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  refreshSavedBanner();
}

function refreshSavedBanner() {
  const saved = loadSavedSession();
  if (saved) {
    savedRoomLabel.textContent = saved.roomId;
    savedFactionLabel.textContent = saved.factionId;
    savedBanner.classList.remove('hidden');
  } else {
    savedBanner.classList.add('hidden');
  }
}

// ---------------------------------------------------------------------------
// Local Authoritative Host (Zero-latency 60Hz engine for SINGLE_AI & SANDBOX)
// & Remote SSE + HTTP RPC Transport (Dedicated to MULTIPLAYER rooms)
// ---------------------------------------------------------------------------
const localHost = {
  active: false,
  roomId: null,
  mode: null,
  tokens: {},
  engine: null,
  ai: null,
  simTimer: null,
  snapTimer: null,

  stop() {
    this.active = false;
    this.roomId = null;
    this.mode = null;
    this.tokens = {};
    this.engine = null;
    this.ai = null;
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    if (this.snapTimer) {
      clearInterval(this.snapTimer);
      this.snapTimer = null;
    }
  },

  start(payload) {
    const { mode, maxPlayers, sandboxAi } = payload;
    this.lastPayload = { ...payload };
    this.stop();
    const count = Math.max(2, Math.min(40, Number(maxPlayers) || 4));
    this.active = true;
    this.mode = mode;
    this.roomId = `LOCAL_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    this.tokens = {};

    const players = [];
    for (let i = 0; i < count; i++) {
      const id = indexToFactionCode(i);
      const token = `loc_${id}_${Math.random().toString(36).slice(2, 10)}`;
      this.tokens[id] = token;
      players.push({
        id,
        color: getFactionColor(i),
        isAI: mode === 'SINGLE_AI' ? i > 0 : Boolean(sandboxAi) && i > 0,
        online: true,
        reconnectToken: token,
      });
    }

    this.engine = new GameEngine({
      players,
      enableCards: true,
      draftTimeLimit: mode === 'SANDBOX' ? null : GAME_CONFIG.DRAFT_TIME_LIMIT,
    });
    this.ai = new AIController(this.engine);

    // Expose authoritative engine & internal eventLog solely on window for developer debugging (Rule D4)
    window.__dotRtsDebugEngine = this.engine;

    handleServerMessage({
      type: 'MATCH_STARTED',
      roomId: this.roomId,
      mode: this.mode,
      factionId: 'A',
      reconnectToken: this.tokens['A'],
      sandboxTokens: mode === 'SANDBOX' ? { ...this.tokens } : undefined,
      snapshot: this.engine.getSnapshot(),
    });

    const dt = 1 / GAME_CONFIG.TICK_RATE;
    this.simTimer = setInterval(() => {
      if (!this.engine || this.engine.gameOver) {
        if (this.engine?.gameOver) {
          handleServerMessage({
            type: 'SNAPSHOT',
            snapshot: this.engine.getSnapshot(),
          });
          if (this.simTimer) {
            clearInterval(this.simTimer);
            this.simTimer = null;
          }
          if (this.snapTimer) {
            clearInterval(this.snapTimer);
            this.snapTimer = null;
          }
        }
        return;
      }
      if (this.engine.phase === 'CARD_DRAFT') {
        const before = Math.ceil(this.engine.draftRemaining ?? 0);
        this.engine.stepDraftTimer(dt);
        if (
          this.engine.phase !== 'CARD_DRAFT' ||
          Math.ceil(this.engine.draftRemaining ?? 0) !== before
        ) {
          handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        }
      }
      if (this.engine.phase === 'PLAYING') {
        this.ai.update(dt);
        this.engine.step(dt);
      }
    }, Math.round(1000 / GAME_CONFIG.TICK_RATE));

    this.snapTimer = setInterval(() => {
      if (!this.engine) return;
      handleServerMessage({
        type: 'SNAPSHOT',
        snapshot: this.engine.getSnapshot(),
      });
    }, Math.round(1000 / 30));
  },

  handleMessage(msg) {
    if (!this.engine) return;
    switch (msg.type) {
      case 'UPDATE_CARD_DRAFT_PARTIAL': {
        const acting = this.mode === 'SANDBOX' && msg.factionId ? msg.factionId : 'A';
        this.engine.updateDraftPartial(acting, msg.cardIds);
        break;
      }
      case 'SUBMIT_CARD_DRAFT': {
        const acting = this.mode === 'SANDBOX' && msg.factionId ? msg.factionId : 'A';
        this.engine.submitCardDraft(acting, msg.cardIds);
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'SANDBOX_AUTO_DRAFT': {
        for (const f of this.engine.factions.values()) {
          if (!f.draftReady) this.engine.autoPickDraftForFaction(f.id);
        }
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'ISSUE_COMMAND': {
        const acting = this.mode === 'SANDBOX' && msg.factionId ? msg.factionId : 'A';
        this.engine.issueCommand(acting, msg.soldierIds, msg.target);
        break;
      }
      case 'SIMULATE_DISCONNECT': {
        const target = this.mode === 'SANDBOX' && msg.factionId ? msg.factionId : 'A';
        this.engine.setFactionOffline(target);
        if (this.mode !== 'SANDBOX') {
          handleServerMessage({
            type: 'DISCONNECTED_SIMULATED',
            roomId: this.roomId,
            factionId: target,
          });
        }
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'RECONNECT_ROOM': {
        const fId = String(msg.factionId || '').toUpperCase();
        const res = this.engine.reconnectFaction(fId, msg.reconnectToken);
        if (!res.ok) {
          if (res.reason === 'ELIMINATED') {
            this.stop();
            handleServerMessage({
              type: 'ELIMINATED_OFFLINE',
              factionId: fId,
              message: `你的陣營（${fId}）在離線期間已失去所有據點並被淘汰。`,
            });
          } else {
            handleServerMessage({
              type: 'RECONNECT_FAILED',
              reason: res.reason,
              message: '重連驗證失敗：只有該勢力本人能解除離線凍結。',
            });
          }
          return;
        }
        handleServerMessage({
          type: 'RECONNECT_SUCCESS',
          roomId: this.roomId,
          mode: this.mode,
          factionId: fId,
          reconnectToken: msg.reconnectToken,
          snapshot: this.engine.getSnapshot(),
        });
        break;
      }
      case 'SANDBOX_RECONNECT': {
        const res = this.engine.reconnectFaction(msg.factionId, msg.reconnectToken);
        if (!res.ok && res.reason === 'ELIMINATED') {
          handleServerMessage({
            type: 'SANDBOX_NOTICE',
            message: `陣營 ${msg.factionId} 已在離線期間被淘汰，無法恢復。`,
          });
        }
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'SANDBOX_TOGGLE_AI': {
        const f = this.engine.factions.get(msg.factionId);
        if (f && !f.eliminated) {
          f.isAI = !f.isAI;
          handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        }
        break;
      }
      case 'SANDBOX_DROP_SOLDIERS': {
        this.engine.spawnSandboxFormation(
          msg.factionId,
          msg.x1,
          msg.y1,
          msg.x2,
          msg.y2,
          Boolean(msg.isArcher)
        );
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'SANDBOX_CLEAR_SOLDIERS': {
        this.engine.clearSandboxRect(msg.x1, msg.y1, msg.x2, msg.y2);
        handleServerMessage({ type: 'SNAPSHOT', snapshot: this.engine.getSnapshot() });
        break;
      }
      case 'LEAVE_ROOM': {
        this.stop();
        break;
      }
      default:
        break;
    }
  },
};

const CLIENT_ID =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `cid_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;

let eventSource = null;
let wsConn = null;
let wsFailedFallback = false;
const wsPendingQueue = [];

function getWsUrl() {
  const base = API_BASE ? new URL(API_BASE) : new URL(window.location.origin);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${base.origin}/?clientId=${encodeURIComponent(CLIENT_ID)}`;
}

async function postRpcFallback(enrichedPayload) {
  try {
    const res = await fetch(`${API_BASE}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: CLIENT_ID, payload: enrichedPayload }),
    });
    if (!res.ok) {
      showToast('伺服器請求失敗，請稍後再試');
    }
  } catch {
    showToast('網路連線異常，正在嘗試重新連接伺服器');
  }
}

function ensureSseFallback() {
  if (eventSource && eventSource.readyState !== EventSource.CLOSED) {
    return;
  }

  const es = new EventSource(`${API_BASE}/api/stream?clientId=${encodeURIComponent(CLIENT_ID)}`);
  eventSource = es;

  es.addEventListener('open', () => {
    state.connected = true;
  });

  es.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  es.addEventListener('error', () => {
    state.connected = false;
  });
}

function ensureStreamConnected() {
  if (wsFailedFallback || typeof WebSocket === 'undefined') {
    ensureSseFallback();
    return;
  }
  if (
    wsConn &&
    (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  let opened = false;
  const ws = new WebSocket(getWsUrl());
  wsConn = ws;

  ws.addEventListener('open', () => {
    if (wsConn !== ws) return;
    opened = true;
    state.connected = true;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    while (wsPendingQueue.length > 0 && ws.readyState === WebSocket.OPEN) {
      ws.send(wsPendingQueue.shift());
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  ws.addEventListener('error', () => {
    if (!opened && wsConn === ws) {
      wsFailedFallback = true;
      wsConn = null;
      ensureSseFallback();
      while (wsPendingQueue.length > 0) {
        try {
          postRpcFallback(JSON.parse(wsPendingQueue.shift()));
        } catch {
          // ignore
        }
      }
    }
  });

  ws.addEventListener('close', () => {
    if (wsConn === ws) {
      wsConn = null;
      state.connected = false;
      if (!opened) {
        wsFailedFallback = true;
        ensureSseFallback();
        while (wsPendingQueue.length > 0) {
          try {
            postRpcFallback(JSON.parse(wsPendingQueue.shift()));
          } catch {
            // ignore
          }
        }
      }
    }
  });
}

function closeRemoteStream() {
  if (wsConn) {
    try {
      wsConn.close();
    } catch {
      // ignore
    }
    wsConn = null;
  }
  wsPendingQueue.length = 0;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  state.connected = false;
}

async function sendWs(payload) {
  if (
    payload.type === 'CREATE_ROOM' &&
    (payload.mode === 'SINGLE_AI' || payload.mode === 'SANDBOX')
  ) {
    closeRemoteStream();
    localHost.start(payload);
    return;
  }

  if (
    localHost.active &&
    (payload.type !== 'RECONNECT_ROOM' || payload.roomId === localHost.roomId) &&
    payload.type !== 'JOIN_ROOM' &&
    payload.type !== 'CREATE_ROOM'
  ) {
    localHost.handleMessage(payload);
    return;
  }

  if (payload.type === 'CREATE_ROOM' || payload.type === 'JOIN_ROOM') {
    localHost.stop();
  }

  ensureStreamConnected();
  const token = localStorage.getItem(AUTH_STORAGE_KEY) || '';
  const enrichedPayload = token ? { ...payload, sessionToken: token } : payload;

  if (wsConn && wsConn.readyState === WebSocket.OPEN) {
    wsConn.send(JSON.stringify(enrichedPayload));
    return;
  }
  if (wsConn && wsConn.readyState === WebSocket.CONNECTING) {
    wsPendingQueue.push(JSON.stringify(enrichedPayload));
    return;
  }

  await postRpcFallback(enrichedPayload);
}

const AUTH_STORAGE_KEY = 'dot_rts_google_session_v1';
let currentAuthUser = null;
let currentSocialState = null;
let lastLobbyState = null;

function getSocialCtx() {
  return {
    mySub: currentAuthUser?.sub || null,
    friendsSet: new Set((currentSocialState?.friends || []).map((f) => f.sub)),
    outgoingSet: new Set(currentSocialState?.outgoingRequests || []),
  };
}

function formatWinRateText(wins, games, rate) {
  if (!games || games <= 0) return '對人戰 0 場';
  return `對人戰 ${wins}勝/${games}場 (${rate}%)`;
}

function renderAuthWidget() {
  const pill = document.getElementById('auth-user-pill');
  const nameEl = document.getElementById('auth-user-name');
  const wrEl = document.getElementById('auth-winrate-badge');
  const reqBadge = document.getElementById('friends-req-badge');
  const avatarEl = document.getElementById('auth-user-avatar');
  const gsiBtn = document.getElementById('google-signin-btn');
  const devBtn = document.getElementById('btn-dev-google-login');
  if (!pill) return;

  if (currentAuthUser) {
    pill.classList.remove('hidden');
    const display = currentSocialState?.name || currentAuthUser.name || currentAuthUser.email || 'Google 玩家';
    nameEl.textContent = display;
    if (wrEl) {
      wrEl.textContent = formatWinRateText(
        currentSocialState?.pvpWins ?? 0,
        currentSocialState?.pvpGames ?? 0,
        currentSocialState?.winRate ?? 0
      );
    }
    if (reqBadge) {
      const cnt = (currentSocialState?.incomingRequests || []).length;
      reqBadge.textContent = String(cnt);
      reqBadge.classList.toggle('hidden', cnt === 0);
    }
    if (currentAuthUser.picture) {
      avatarEl.src = currentAuthUser.picture;
      avatarEl.classList.remove('hidden');
    } else {
      avatarEl.classList.add('hidden');
    }
    gsiBtn.classList.add('hidden');
    devBtn.classList.add('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

async function saveCustomDisplayName(newName) {
  const token = localStorage.getItem(AUTH_STORAGE_KEY);
  if (!token) return;
  try {
    const res = await fetch(`${API_BASE}/api/auth/name`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: newName }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showToast(data.error || '改名失敗');
      return;
    }
    if (currentAuthUser) currentAuthUser.name = data.name;
    if (data.social) currentSocialState = data.social;
    renderAuthWidget();
    renderFriendsModal();
    showToast(`已更新名稱為：${data.name}`);
  } catch {
    showToast('無法連接伺服器');
  }
}

function renderFriendsModal() {
  const content = document.getElementById('friends-content');
  if (!content) return;
  if (!currentAuthUser) {
    content.innerHTML = '<p class="stats-empty">請先登入帳號以使用好友與勝率功能。</p>';
    return;
  }
  const s = currentSocialState || { name: currentAuthUser.name, pvpWins: 0, pvpGames: 0, winRate: null, friends: [], incomingRequests: [] };
  const escHtml = (v) => String(v || '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const myWr = formatWinRateText(s.pvpWins, s.pvpGames, s.winRate);

  const reqHtml = s.incomingRequests.length
    ? s.incomingRequests
        .map(
          (r) => `<div class="friends-row">
            <div><strong>${escHtml(r.fromName)}</strong><div class="friends-row-meta">向你送出交友邀請</div></div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-primary btn-xs" data-accept-friend="${escHtml(r.fromSub)}">接受</button>
              <button type="button" class="btn btn-secondary btn-xs" data-decline-friend="${escHtml(r.fromSub)}">拒絕</button>
            </div>
          </div>`
        )
        .join('')
    : '<p class="rules-note">目前沒有待處理的交友邀請。</p>';

  const friendsHtml = s.friends.length
    ? s.friends
        .map(
          (f) => `<div class="friends-row">
            <div>
              <strong>${escHtml(f.name)}</strong>
              <span class="stats-tag${f.online ? ' top' : ' muted'}">${f.online ? '線上' : '離線'}</span>
              <div class="friends-row-meta">${formatWinRateText(f.pvpWins, f.pvpGames, f.winRate)}</div>
            </div>
          </div>`
        )
        .join('')
    : '<p class="rules-note">尚無好友。可在自訂房間大廳或結算畫面點擊玩家旁的「+」發送交友邀請。</p>';

  content.innerHTML = `
    <h3>我的帳號與對人戰勝率</h3>
    <div class="friends-rename-bar">
      <input id="friends-rename-input" type="text" maxlength="20" value="${escHtml(s.name)}" placeholder="輸入自訂玩家名稱" />
      <button id="btn-friends-save-name" type="button" class="btn btn-primary btn-sm">儲存名稱</button>
    </div>
    <p class="rules-note">目前戰績：<strong>${myWr}</strong>（僅統計真人對真人的已完成多人對局）</p>
    <h3>收到的交友邀請（${s.incomingRequests.length}）</h3>
    ${reqHtml}
    <h3>好友列表（${s.friends.length}）</h3>
    ${friendsHtml}
  `;
}

function handleActiveMatchRecovery(activeMatch) {
  if (!activeMatch) return;
  if (activeMatch.eliminated) {
    clearSavedSession();
    showModal({
      title: '已淘汰',
      description: `你的陣營（${activeMatch.factionId}）在離線期間已失去所有據點並被淘汰。`,
      buttons: [{ label: '返回主選單', primary: true, onClick: () => hideModal() }],
    });
    return;
  }

  // Automatically grab back the active online match & unfreeze the player's faction!
  if (activeMatch.roomId && activeMatch.factionId && activeMatch.reconnectToken) {
    showToast(`偵測到進行中對局（房間 ${activeMatch.roomId}），正在自動接回…`);
    attemptReconnect(activeMatch.roomId, activeMatch.factionId, activeMatch.reconnectToken);
  }
}

async function loginWithGoogleToken(bodyPayload) {
  try {
    const res = await fetch(`${API_BASE}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showToast(data.error || 'Google 登入失敗');
      return;
    }
    localStorage.setItem(AUTH_STORAGE_KEY, data.sessionToken);
    currentAuthUser = data.user;
    currentSocialState = data.social || null;
    renderAuthWidget();
    openRemoteStream();
    showToast(`歡迎回來，${currentAuthUser.name}`);
    handleActiveMatchRecovery(data.activeMatch);
  } catch {
    showToast('無法連接驗證伺服器');
  }
}

async function initGoogleAuth() {
  renderAuthWidget();
  const savedToken = localStorage.getItem(AUTH_STORAGE_KEY);
  if (savedToken) {
    try {
      const meRes = await fetch(`${API_BASE}/api/auth/me`, {
        headers: { Authorization: `Bearer ${savedToken}` },
      });
      if (meRes.ok) {
        const meData = await meRes.json();
        if (meData.ok) {
          currentAuthUser = meData.user;
          currentSocialState = meData.social || null;
          renderAuthWidget();
          openRemoteStream();
          handleActiveMatchRecovery(meData.activeMatch);
        }
      } else {
        localStorage.removeItem(AUTH_STORAGE_KEY);
      }
    } catch {
      // Static-only environment without backend
    }
  }

  try {
    const cfgRes = await fetch(`${API_BASE}/api/auth/config`);
    if (!cfgRes.ok) return;
    const cfg = await cfgRes.json();
    if (currentAuthUser) return;

    const gsiContainer = document.getElementById('google-signin-btn');
    const devBtn = document.getElementById('btn-dev-google-login');
    if (cfg.googleClientId && window.google?.accounts?.id) {
      gsiContainer.classList.remove('hidden');
      window.google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        callback: (response) => {
          if (response?.credential) {
            loginWithGoogleToken({ idToken: response.credential });
          }
        },
      });
      window.google.accounts.id.renderButton(gsiContainer, {
        theme: 'outline',
        size: 'medium',
        text: 'signin_with',
      });
    } else if (cfg.devLoginEnabled) {
      devBtn.classList.remove('hidden');
    }
  } catch {
    // ignore in offline static mode
  }
}

document.getElementById('btn-dev-google-login')?.addEventListener('click', () => {
  loginWithGoogleToken({ devEmail: 'player@gmail.com', devName: 'Google 玩家' });
});

document.getElementById('btn-auth-logout')?.addEventListener('click', () => {
  localStorage.removeItem(AUTH_STORAGE_KEY);
  currentAuthUser = null;
  currentSocialState = null;
  renderAuthWidget();
  showToast('已登出 Google 帳號');
  initGoogleAuth();
});

document.getElementById('btn-rename-user')?.addEventListener('click', () => {
  if (!currentAuthUser) return;
  const cur = currentSocialState?.name || currentAuthUser.name || '';
  const next = window.prompt('請輸入新的玩家名稱（最多 20 字）：', cur);
  if (next !== null && next.trim()) {
    saveCustomDisplayName(next.trim());
  }
});

document.getElementById('btn-open-friends-menu')?.addEventListener('click', () => {
  const ov = document.getElementById('friends-overlay');
  if (!ov) return;
  ov.classList.remove('hidden');
  renderFriendsModal();
});

document.getElementById('btn-close-friends')?.addEventListener('click', () => {
  document.getElementById('friends-overlay')?.classList.add('hidden');
});

document.getElementById('friends-overlay')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.add('hidden');
});

document.getElementById('friends-content')?.addEventListener('click', (e) => {
  if (e.target.id === 'btn-friends-save-name') {
    const val = document.getElementById('friends-rename-input')?.value?.trim();
    if (val) saveCustomDisplayName(val);
    return;
  }
  const acc = e.target.closest('[data-accept-friend]');
  if (acc) {
    sendWs({ type: 'ACCEPT_FRIEND_REQUEST', fromSub: acc.dataset.acceptFriend });
    return;
  }
  const dec = e.target.closest('[data-decline-friend]');
  if (dec) {
    sendWs({ type: 'DECLINE_FRIEND_REQUEST', fromSub: dec.dataset.declineFriend });
  }
});

window.addEventListener('pagehide', () => {
  closeRemoteStream();
});

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'ROOM_JOINED': {
      hideModal();
      stopAutoAttack();
      document.getElementById('gameover-banner')?.classList.add('hidden');
      document.getElementById('notice-feed')?.replaceChildren();
      lastNoticeId = null;
      state.selectedIds.clear();
      state.renderSoldiers.clear();
      state.draftSelection.clear();
      state.snapshot = null;
      state.roomId = msg.roomId;
      state.myFactionId = msg.factionId;
      state.reconnectToken = msg.reconnectToken;
      state.mode = msg.lobby.mode;
      lastLobbyState = msg.lobby;
      saveSession(msg.roomId, msg.factionId, msg.reconnectToken, state.mode);
      renderLobby(msg.lobby);
      hudLayer.classList.add('hidden');
      draftOverlay.classList.add('hidden');
      menuOverlay.classList.remove('hidden');
      menuSetupView.classList.add('hidden');
      lobbyWaitingView.classList.remove('hidden');
      break;
    }

    case 'LOBBY_UPDATED': {
      lastLobbyState = msg.lobby;
      renderLobby(msg.lobby);
      break;
    }

    case 'REMATCH_AVAILABLE': {
      if (msg.factionId) state.myFactionId = msg.factionId;
      if (msg.reconnectToken) state.reconnectToken = msg.reconnectToken;
      if (msg.lobby) lastLobbyState = msg.lobby;
      if (state.roomId && state.myFactionId && state.reconnectToken) {
        saveSession(state.roomId, state.myFactionId, state.reconnectToken, state.mode);
      }
      showToast(`${msg.starterName || '房內玩家'} 已開啟下一場準備，點擊「再比一場」即可回到同房間`);
      break;
    }

    case 'SOCIAL_UPDATED': {
      currentSocialState = msg.social || null;
      renderAuthWidget();
      const fov = document.getElementById('friends-overlay');
      if (fov && !fov.classList.contains('hidden')) renderFriendsModal();
      if (lastLobbyState && !lobbyWaitingView.classList.contains('hidden')) {
        renderLobby(lastLobbyState);
      }
      break;
    }

    case 'TOAST': {
      if (msg.message) showToast(msg.message);
      break;
    }

    case 'ROOM_INVITE': {
      showModal({
        title: '自訂房間邀請',
        description: `${msg.fromName || '好友'} 邀請你加入自訂房間 ${msg.roomId}`,
        buttons: [
          {
            label: '接受加入',
            primary: true,
            onClick: () => {
              hideModal();
              sendWs({
                type: 'ACCEPT_ROOM_INVITE',
                roomId: msg.roomId,
                fromSub: msg.fromSub,
              });
            },
          },
          {
            label: '拒絕',
            primary: false,
            onClick: () => {
              hideModal();
              sendWs({
                type: 'DECLINE_ROOM_INVITE',
                roomId: msg.roomId,
                fromSub: msg.fromSub,
              });
            },
          },
        ],
      });
      break;
    }

    case 'MATCH_STARTED':
    case 'RECONNECT_SUCCESS': {
      state.roomId = msg.roomId;
      state.mode = msg.mode;
      state.myFactionId = msg.factionId;
      state.reconnectToken = msg.reconnectToken || state.reconnectToken;
      state.sandboxTokens = msg.sandboxTokens || {};
      state.sandboxDropActive = false;
      state.sandboxClearActive = false;
      canvas.classList.remove('drop-mode');
      state.selectedIds.clear();
      stopAutoAttack();
      state.renderSoldiers.clear();
      state.shockwaveVisuals = [];
      state.orderPulses = [];
      state.draftSelection.clear();
      state.camera.initialized = false;
      state.modalDismissedForGameOver = false;
      document.getElementById('gameover-banner')?.classList.add('hidden');
      document.getElementById('notice-feed')?.replaceChildren();
      lastNoticeId = null;

      if (state.mode !== 'SANDBOX') {
        saveSession(state.roomId, state.myFactionId, state.reconnectToken, state.mode);
      }

      hideModal();
      menuOverlay.classList.add('hidden');
      hudLayer.classList.remove('hidden');
      syncCanvasViewport();
      sandboxBar.classList.toggle('hidden', state.mode !== 'SANDBOX');
      const isMultiplayer = state.mode === 'MULTIPLAYER';
      document.getElementById('btn-copy-reconnect')?.classList.toggle('hidden', !isMultiplayer);
      document.getElementById('btn-sim-disconnect')?.classList.toggle('hidden', !isMultiplayer);

      ingestSnapshot(msg.snapshot, true);
      if (msg.type === 'RECONNECT_SUCCESS') {
        showToast(`已成功解除陣營 ${state.myFactionId} 的凍結狀態，請重新選取士兵下達指令`);
      }
      break;
    }

    case 'SNAPSHOT': {
      ingestSnapshot(msg.snapshot, false);
      break;
    }

    case 'DISCONNECTED_SIMULATED': {
      // Player triggered simulated disconnect to test freeze & reconnect flow
      showModal({
        title: `陣營 ${msg.factionId} 已進入離線凍結`,
        description:
          '你的據點已停止生產、士兵已停止移動與自動攻擊，但仍可能遭受其他陣營攻擊。點擊下方按鈕以本人憑證重新連線解除凍結。',
        buttons: [
          {
            label: '本人重新連線（解除凍結）',
            primary: true,
            onClick: () => {
              hideModal();
              attemptReconnect(msg.roomId, msg.factionId, state.reconnectToken);
            },
          },
          {
            label: '返回主選單',
            primary: false,
            onClick: () => {
              hideModal();
              returnToMainMenu(false);
            },
          },
        ],
      });
      break;
    }

    case 'ELIMINATED_OFFLINE': {
      // Rule D3: Eliminated while offline -> show notice and return directly to main menu (NO spectator view)
      clearSavedSession();
      returnToMainMenu(false);
      showModal({
        title: '已淘汰',
        description: msg.message || '你的陣營在離線期間已失去所有據點並被淘汰。',
        buttons: [
          {
            label: '返回主選單',
            primary: true,
            onClick: () => hideModal(),
          },
        ],
      });
      break;
    }

    case 'RECONNECT_FAILED': {
      if (msg.reason === 'NOT_FOUND') {
        clearSavedSession();
      }
      showToast(msg.message || '重新連線失敗');
      break;
    }

    case 'SANDBOX_NOTICE':
    case 'ERROR': {
      showToast(msg.message || '發生錯誤');
      break;
    }

    case 'REPLACED_BY_RECONNECT': {
      returnToMainMenu(false);
      showToast('此陣營已在另一個視窗重新連線');
      break;
    }

    default:
      break;
  }
}

function attemptReconnect(roomId, factionId, reconnectToken) {
  sendWs({
    type: 'RECONNECT_ROOM',
    roomId,
    factionId,
    reconnectToken,
  });
}

function returnToMainMenu(notifyServer = true) {
  if (localHost.active) {
    localHost.stop();
  } else if (notifyServer && state.roomId) {
    sendWs({ type: 'LEAVE_ROOM' }).finally(() => closeRemoteStream());
  } else {
    closeRemoteStream();
  }
  resetPointerState();
  state.roomId = null;
  state.snapshot = null;
  lastNoticeId = null;
  document.getElementById('notice-feed')?.replaceChildren();
  state.modalDismissedForGameOver = false;
  state.selectedIds.clear();
  stopAutoAttack();
  state.renderSoldiers.clear();
  state.draftSelection.clear();
  state.shockwaveVisuals = [];
  hideEnemyCardsPopover();
  document.getElementById('gameover-banner')?.classList.add('hidden');
  draftOverlay.classList.add('hidden');
  hudLayer.classList.add('hidden');
  menuOverlay.classList.remove('hidden');
  menuSetupView.classList.remove('hidden');
  lobbyWaitingView.classList.add('hidden');
  refreshSavedBanner();
}

// ---------------------------------------------------------------------------
// Snapshot Ingestion & HUD Updates
// ---------------------------------------------------------------------------
const liveSoldierIdsScratch = new Set();
let minimapDirty = true;
let lastMinimapDrawAt = 0;

function ingestSnapshot(snap, snapPositionsImmediately = false) {
  state.snapshot = snap;
  minimapDirty = true;

  state.factionMap.clear();
  for (const f of snap.factions) {
    state.factionMap.set(f.id, f);
  }

  if (!state.camera.initialized) {
    fitMapToScreen();
    state.camera.initialized = true;
  }

  // Queue shockwave visual ripples emitted by towers
  if (Array.isArray(snap.shockwavePulses)) {
    for (const p of snap.shockwavePulses) {
      const f = state.factionMap.get(p.factionId);
      state.shockwaveVisuals.push({
        x: p.x,
        y: p.y,
        radius: 6,
        maxRadius: p.radius,
        color: f ? f.color : '#1B1D21',
        alpha: 0.65,
      });
    }
  }

  // Reconcile smooth soldier interpolation state (supports both full and delta snapshots)
  if (Array.isArray(snap.soldiers)) {
    liveSoldierIdsScratch.clear();
    for (const tuple of snap.soldiers) {
      const [id, factionId, x, y, stateCode, archerFlag] = tuple;
      const isArcher = archerFlag === 1 || archerFlag === true;
      liveSoldierIdsScratch.add(id);
      const existing = state.renderSoldiers.get(id);
      if (!existing || snapPositionsImmediately) {
        state.renderSoldiers.set(id, { x, y, tx: x, ty: y, factionId, stateCode, isArcher });
      } else {
        existing.isArcher = isArcher;
        existing.tx = x;
        existing.ty = y;
        existing.factionId = factionId;
        existing.stateCode = stateCode;
      }
    }

    for (const oldId of state.renderSoldiers.keys()) {
      if (!liveSoldierIdsScratch.has(oldId)) {
        state.renderSoldiers.delete(oldId);
        state.selectedIds.delete(oldId);
      }
    }
  } else if (Array.isArray(snap.soldiersDelta)) {
    if (Array.isArray(snap.removedSoldiers)) {
      for (const remId of snap.removedSoldiers) {
        state.renderSoldiers.delete(remId);
        state.selectedIds.delete(remId);
      }
    }
    for (const tuple of snap.soldiersDelta) {
      const [id, factionId, x, y, stateCode, archerFlag] = tuple;
      const isArcher = archerFlag === 1 || archerFlag === true;
      const existing = state.renderSoldiers.get(id);
      if (!existing || snapPositionsImmediately) {
        state.renderSoldiers.set(id, { x, y, tx: x, ty: y, factionId, stateCode, isArcher });
      } else {
        existing.isArcher = isArcher;
        existing.tx = x;
        existing.ty = y;
        existing.factionId = factionId;
        existing.stateCode = stateCode;
      }
    }
  }

  // Prune selection if any selected soldier no longer belongs to active faction or got frozen
  for (const selId of state.selectedIds) {
    const rs = state.renderSoldiers.get(selId);
    if (!rs || rs.factionId !== state.myFactionId || rs.stateCode === 3) {
      state.selectedIds.delete(selId);
    }
  }

  // Handle Pre-Battle 8-Choose-3 Card Draft Phase
  if (snap.phase !== 'CARD_DRAFT') state.draftSelection.clear();
  if (snap.phase === 'CARD_DRAFT') {
    renderDraftOverlay(snap);
  } else {
    draftOverlay.classList.add('hidden');
  }

  processNotices(snap);
  updateHud();
  runAutoAttackTick(false);

  // Check active match elimination / victory modal
  const myFaction = state.factionMap.get(state.myFactionId);
  if (snap.gameOver && !state.modalDismissedForGameOver && modalBackdrop.classList.contains('hidden')) {
    stopAutoAttack();
    state.modalDismissedForGameOver = true;
    clearSavedSession();
    const winner = state.factionMap.get(snap.winnerFactionId);
    const isMe = snap.winnerFactionId === state.myFactionId && state.mode !== 'SANDBOX';
    const totalTime = Math.max(1, Number(snap.time) || 1);
    // Chronological timeline order: earliest eliminated -> ... -> latest eliminated -> winner at end
    const timelineFactions = [...snap.factions].sort((a, b) => {
      const aWin = a.id === snap.winnerFactionId || !a.eliminated;
      const bWin = b.id === snap.winnerFactionId || !b.eliminated;
      if (aWin !== bWin) return aWin ? 1 : -1;
      return (a.eliminatedAt ?? 0) - (b.eliminatedAt ?? 0);
    });

    const markersHtml = timelineFactions
      .map((f) => {
        const isWinner = f.id === snap.winnerFactionId || !f.eliminated;
        const t = isWinner ? totalTime : (f.eliminatedAt ?? 0);
        const pct = Math.max(2, Math.min(98, (t / totalTime) * 100));
        const label = isWinner
          ? `陣營 ${f.id} 勝利 (${formatMatchTime(t)})`
          : `陣營 ${f.id} 淘汰 (${formatMatchTime(t)})`;
        return `<span class="timeline-axis-marker ${isWinner ? 'is-winner' : ''}" style="left:${pct.toFixed(1)}%;background:${f.color}" title="${label}"></span>`;
      })
      .join('');

    const socialCtx = getSocialCtx();
    const escHtml = (v) => String(v || '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
    const itemsHtml = timelineFactions
      .map((f) => {
        const isWinner = f.id === snap.winnerFactionId || !f.eliminated;
        const eventTime = isWinner
          ? formatMatchTime(snap.time || 0)
          : f.eliminatedAt !== null && f.eliminatedAt !== undefined
            ? formatMatchTime(f.eliminatedAt)
            : '00:00';
        const statusBadge = isWinner
          ? '<span class="results-status-badge results-status-win">勝利存活</span>'
          : '<span class="results-status-badge results-status-dead">已淘汰</span>';
        const namePart = f.displayName && !f.isAI ? ` · ${escHtml(f.displayName)}` : '';
        const roleTag = f.id === state.myFactionId ? '（你）' : f.isAI ? ' (AI)' : '';
        let addBtnHtml = '';
        if (socialCtx.mySub && f.userId && f.userId !== socialCtx.mySub && !f.isAI) {
          if (socialCtx.friendsSet.has(f.userId)) {
            addBtnHtml = '<span class="stats-tag">好友</span>';
          } else if (socialCtx.outgoingSet.has(f.userId)) {
            addBtnHtml = '<button type="button" class="friend-add-btn" disabled>已邀</button>';
          } else {
            addBtnHtml = `<button type="button" class="friend-add-btn" data-add-friend="${escHtml(f.userId)}" title="送出交友邀請">+</button>`;
          }
        }
        const peakBases = f.maxBaseCount ?? f.baseCount ?? 0;
        return `<div class="timeline-item ${isWinner ? 'is-winner' : ''}">
          <span class="timeline-item-node" style="background:${f.color}"></span>
          <div class="timeline-item-left">
            <span class="timeline-time-tag">${eventTime}</span>
            <span>陣營 ${f.id}${namePart}${roleTag}${addBtnHtml}</span>
            ${statusBadge}
          </div>
          <div class="timeline-item-meta">
            <span>最高據點：<strong>${peakBases}</strong></span>
          </div>
        </div>`;
      })
      .join('');

    const timelineHtml = `<div class="results-timeline-wrap">
      <div class="timeline-axis-header">
        <span>00:00 開局</span>
        <span>戰鬥時間軸</span>
        <span>${formatMatchTime(snap.time || 0)} 終局</span>
      </div>
      <div class="timeline-axis-track">${markersHtml}</div>
      <div class="timeline-list">${itemsHtml}</div>
    </div>`;
    const resultsHtml = `<div class="results-tabs">
        <button type="button" class="rules-tab active" data-pane-btn="timeline">時間軸</button>
        <button type="button" class="rules-tab" data-pane-btn="stats">統計</button>
      </div>
      <div class="results-pane" data-pane="timeline">${timelineHtml}</div>
      <div class="results-pane hidden" data-pane="stats">${buildResultsStatsHtml(snap.summary, state.myFactionId, socialCtx)}</div>`;

    showModal({
      title: isMe ? `勝利！陣營 ${snap.winnerFactionId} 稱霸戰場` : `對局結算 · 陣營 ${snap.winnerFactionId || '-'} 獲勝`,
      description: winner
        ? `場上僅剩最後一個玩家陣營 ${winner.id} · 本場戰鬥時間 ${formatMatchTime(snap.time || 0)}`
        : `對局已結束 · 本場戰鬥時間 ${formatMatchTime(snap.time || 0)}`,
      resultsHtml,
      wide: true,
      buttons: [
        {
          label: '再比一場',
          primary: true,
          onClick: () => {
            hideModal();
            requestRematch();
          },
        },
        {
          label: '返回主選單',
          primary: false,
          onClick: () => {
            hideModal();
            returnToMainMenu(true);
          },
        },
        {
          label: '留在戰場檢視',
          primary: false,
          onClick: () => hideModal(),
        },
      ],
    });
  } else if (
    !snap.gameOver &&
    state.mode !== 'SANDBOX' &&
    myFaction &&
    myFaction.eliminated &&
    modalBackdrop.classList.contains('hidden')
  ) {
    clearSavedSession();
    showModal({
      title: `陣營 ${state.myFactionId} 已淘汰`,
      description: '你已失去所有據點，剩餘士兵已全部消失。',
      buttons: [
        {
          label: '返回主選單',
          primary: true,
          onClick: () => {
            hideModal();
            returnToMainMenu(true);
          },
        },
      ],
    });
  }
}

let lastStripSig = '';
let lastSandboxSig = '';
let lastDraftSig = '';
let lastCardsSig = '';

function renderDraftOverlay(snap) {
  // In SANDBOX mode, automatically focus whichever faction still needs drafting
  let draftFaction = state.factionMap.get(state.myFactionId);
  if (state.mode === 'SANDBOX' && draftFaction && draftFaction.draftReady) {
    const pending = snap.factions.find((f) => !f.draftReady);
    if (pending) {
      state.myFactionId = pending.id;
      draftFaction = pending;
      state.draftSelection.clear();
    }
  }
  if (!draftFaction) return;

  draftOverlay.classList.remove('hidden');

  const autoAllBtn = document.getElementById('btn-draft-auto-all');
  autoAllBtn.classList.toggle('hidden', state.mode !== 'SANDBOX');

  document.getElementById('draft-title').textContent = `陣營 ${draftFaction.id} · 開局戰略選卡（8 選 ${DRAFT_PICK_COUNT}）`;
  document.getElementById('draft-counter-badge').textContent = `已選 ${
    draftFaction.draftReady ? DRAFT_PICK_COUNT : state.draftSelection.size
  } / ${DRAFT_PICK_COUNT}`;

  const confirmBtn = document.getElementById('btn-draft-confirm');
  const statusEl = document.getElementById('draft-status-text');
  if (draftFaction.draftReady) {
    const waitingCount = snap.factions.filter((f) => !f.draftReady).length;
    statusEl.textContent =
      waitingCount > 0 ? `已鎖定卡牌，等待其他 ${waitingCount} 位玩家選卡中…` : '即將開戰…';
    confirmBtn.disabled = true;
  } else {
    statusEl.textContent =
      state.draftSelection.size === DRAFT_PICK_COUNT
        ? '已選滿 3 張，請點擊鎖定開戰'
        : `還需選擇 ${DRAFT_PICK_COUNT - state.draftSelection.size} 張卡牌`;
    confirmBtn.disabled = state.draftSelection.size !== DRAFT_PICK_COUNT;
  }

  const timerBadge = document.getElementById('draft-timer-badge');
  if (timerBadge) {
    if (snap.draftRemaining === null || snap.draftRemaining === undefined) {
      timerBadge.classList.add('hidden');
    } else {
      timerBadge.classList.remove('hidden');
      timerBadge.textContent = draftFaction.draftReady
        ? '已鎖定'
        : `剩餘 ${snap.draftRemaining} 秒`;
      timerBadge.classList.toggle('urgent', snap.draftRemaining <= 10 && !draftFaction.draftReady);
    }
  }

  const sig = `${draftFaction.id}|${draftFaction.draftReady}|${Array.from(state.draftSelection).sort().join(',')}|${(draftFaction.draftChoices || []).join(',')}`;
  if (sig === lastDraftSig) return;
  lastDraftSig = sig;

  const grid = document.getElementById('draft-cards-grid');
  grid.innerHTML = '';
  for (const cardId of draftFaction.draftChoices || []) {
    const card = CARD_BY_ID[cardId];
    if (!card) continue;
    const isSel = draftFaction.draftReady
      ? draftFaction.cards.includes(cardId)
      : state.draftSelection.has(cardId);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `draft-card-item${isSel ? ' selected' : ''}`;
    btn.disabled = draftFaction.draftReady;
    btn.innerHTML = `
      <div class="draft-card-top">
        <span class="draft-card-cat">${card.category}</span>
        <span class="draft-card-trig">${card.triggerLabel}</span>
      </div>
      <div class="draft-card-name">${card.name}</div>
      <div class="draft-card-desc">${card.desc}</div>
    `;
    btn.addEventListener('click', () => {
      if (draftFaction.draftReady) return;
      if (state.draftSelection.has(cardId)) {
        state.draftSelection.delete(cardId);
      } else if (state.draftSelection.size < DRAFT_PICK_COUNT) {
        state.draftSelection.add(cardId);
      } else {
        showToast(`最多只能選擇 ${DRAFT_PICK_COUNT} 張卡牌`);
        return;
      }
      sendWs({
        type: 'UPDATE_CARD_DRAFT_PARTIAL',
        factionId: draftFaction.id,
        cardIds: Array.from(state.draftSelection),
      });
      renderDraftOverlay(state.snapshot);
    });
    grid.appendChild(btn);
  }
}

document.getElementById('btn-draft-confirm').addEventListener('click', () => {
  if (state.draftSelection.size !== DRAFT_PICK_COUNT) return;
  const chosen = Array.from(state.draftSelection);
  const targetFactionId = state.myFactionId;
  state.draftSelection.clear();
  sendWs({
    type: 'SUBMIT_CARD_DRAFT',
    factionId: targetFactionId,
    cardIds: chosen,
  });
});

document.getElementById('btn-draft-auto-all').addEventListener('click', () => {
  state.draftSelection.clear();
  sendWs({ type: 'SANDBOX_AUTO_DRAFT' });
});

function updateHud() {
  const snap = state.snapshot;
  if (!snap) return;

  const timeEl = document.getElementById('hud-time-text');
  if (timeEl) {
    timeEl.textContent = formatMatchTime(snap.time || 0);
  }

  const goBanner = document.getElementById('gameover-banner');
  if (goBanner) {
    if (snap.gameOver && modalBackdrop.classList.contains('hidden')) {
      const goText = document.getElementById('gameover-banner-text');
      if (goText) {
        goText.textContent = `對局已結束 · 陣營 ${snap.winnerFactionId || '-'} 獲勝`;
      }
      goBanner.classList.remove('hidden');
    } else {
      goBanner.classList.add('hidden');
    }
  }

  const myFaction = state.factionMap.get(state.myFactionId);
  if (myFaction) {
    document.getElementById('hud-my-dot').style.backgroundColor = myFaction.color;
    document.getElementById('hud-my-code').textContent =
      myFaction.displayName && !myFaction.isAI
        ? `陣營 ${myFaction.id} · ${myFaction.displayName}`
        : `陣營 ${myFaction.id}`;
    document.getElementById('hud-pop-text').textContent = `${myFaction.soldierCount} / ${myFaction.populationCap}`;
    document.getElementById('hud-base-text').textContent = `${myFaction.baseCount}`;

    const cardsCard = document.getElementById('hud-my-cards-card');
    if (snap.enableCards && myFaction.cards && myFaction.cards.length > 0) {
      cardsCard.classList.remove('hidden');
      const cardsSig = `${myFaction.id}|${myFaction.cards.join(',')}`;
      if (cardsSig !== lastCardsSig) {
        lastCardsSig = cardsSig;
        const cardsStrip = document.getElementById('hud-my-cards-strip');
        cardsStrip.innerHTML = '';
        for (const cid of myFaction.cards) {
          const c = CARD_BY_ID[cid];
          if (!c) continue;
          const chip = document.createElement('span');
          chip.className = 'held-card-chip';
          chip.title = c.detailDesc || c.desc;
          chip.textContent = c.name;
          cardsStrip.appendChild(chip);
        }
      }
    } else {
      cardsCard.classList.add('hidden');
    }
  }

  const selWrap = document.getElementById('hud-selected-wrap');
  const selCount = state.selectedIds.size;
  if (selCount > 0) {
    document.getElementById('hud-selected-count').textContent = String(selCount);
    selWrap.classList.remove('hidden');
  } else {
    selWrap.classList.add('hidden');
  }

  const stripSig = snap.factions
    .map((f) => `${f.id}:${f.baseCount}:${f.online ? 1 : 0}:${f.eliminated ? 1 : 0}`)
    .join('|');

  if (stripSig !== lastStripSig) {
    lastStripSig = stripSig;
    const strip = document.getElementById('hud-factions-strip');
    strip.innerHTML = '';
    for (const f of snap.factions) {
      const pill = document.createElement('span');
      pill.className = `faction-pill${f.eliminated ? ' eliminated' : ''}${!f.online && !f.eliminated ? ' offline' : ''}`;
      pill.title = f.eliminated
        ? `陣營 ${f.id}（已淘汰）`
        : !f.online
          ? `陣營 ${f.id}（離線凍結中）`
          : `陣營 ${f.id}`;

      const dot = document.createElement('span');
      dot.className = 'faction-dot-sm';
      dot.style.backgroundColor = f.color;

      const txt = document.createElement('span');
      txt.textContent = `${f.id}:${f.baseCount}${!f.online && !f.eliminated ? '(凍)' : ''}`;

      pill.appendChild(dot);
      pill.appendChild(txt);
      strip.appendChild(pill);
    }
  }

  if (state.mode === 'SANDBOX') {
    renderSandboxControls(snap.factions);
  }
}

function renderSandboxControls(factions) {
  const sbSig = `${state.myFactionId}|` + factions
    .map((f) => `${f.id}:${f.online ? 1 : 0}:${f.isAI ? 1 : 0}:${f.eliminated ? 1 : 0}`)
    .join('|');

  if (sbSig !== lastSandboxSig) {
    lastSandboxSig = sbSig;
    const container = document.getElementById('sandbox-faction-buttons');
    container.innerHTML = '';
    for (const f of factions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sb-faction-btn${f.id === state.myFactionId ? ' active' : ''}`;
      if (f.eliminated) btn.style.opacity = '0.38';

      const dot = document.createElement('span');
      dot.className = 'faction-dot-sm';
      dot.style.backgroundColor = f.color;

      const label = document.createElement('span');
      label.textContent = `${f.id}${!f.online && !f.eliminated ? '❄' : ''}${f.isAI ? '·AI' : ''}`;

      btn.appendChild(dot);
      btn.appendChild(label);
      btn.addEventListener('click', () => {
        state.myFactionId = f.id;
        state.selectedIds.clear();
        updateHud();
      });
      container.appendChild(btn);
    }
  }

  const activeF = state.factionMap.get(state.myFactionId);
  const aiBtn = document.getElementById('btn-sb-toggle-ai');
  const freezeBtn = document.getElementById('btn-sb-freeze');
  const dropModeBtn = document.getElementById('btn-sb-drop-mode');
  const dropUnitBtn = document.getElementById('btn-sb-drop-unit');
  const clearModeBtn = document.getElementById('btn-sb-clear-mode');
  if (activeF) {
    aiBtn.textContent = `AI：${activeF.isAI ? '開' : '關'}`;
    freezeBtn.textContent = activeF.online ? '設為離線凍結' : '本人重連解凍';
    aiBtn.disabled = activeF.eliminated;
    freezeBtn.disabled = activeF.eliminated;
    if (dropModeBtn) {
      dropModeBtn.textContent = `降兵：${state.sandboxDropActive ? '開' : '關'}`;
      dropModeBtn.classList.toggle('active', state.sandboxDropActive && !activeF.eliminated);
      dropModeBtn.disabled = activeF.eliminated;
    }
    if (dropUnitBtn) {
      dropUnitBtn.textContent = `兵種：${state.sandboxDropArcher ? '弓兵' : '正常'}`;
      dropUnitBtn.disabled = activeF.eliminated;
    }
    if (clearModeBtn) {
      clearModeBtn.textContent = `收兵：${state.sandboxClearActive ? '開' : '關'}`;
      clearModeBtn.classList.toggle('active', state.sandboxClearActive);
    }
    canvas.classList.toggle(
      'drop-mode',
      state.mode === 'SANDBOX' && (state.sandboxClearActive || (state.sandboxDropActive && !activeF.eliminated))
    );
  }
}

// ---------------------------------------------------------------------------
// Coordinate Transforms & Camera Controls (Rule C2)
// ---------------------------------------------------------------------------
const viewport = {
  left: 0,
  top: 0,
  width: window.innerWidth || 1,
  height: window.innerHeight || 1,
  scaleX: 1,
  scaleY: 1,
};

function syncCanvasViewport() {
  const rect = canvas.getBoundingClientRect();
  const w = rect.width > 0 ? rect.width : window.innerWidth || 1;
  const h = rect.height > 0 ? rect.height : window.innerHeight || 1;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.max(1, Math.round(w * dpr));
  const targetH = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  viewport.left = rect.left;
  viewport.top = rect.top;
  viewport.width = w;
  viewport.height = h;
  viewport.scaleX = canvas.width / w;
  viewport.scaleY = canvas.height / h;
  return viewport;
}

function resizeCanvas() {
  const vp = syncCanvasViewport();
  ctx.setTransform(vp.scaleX, 0, 0, vp.scaleY, 0, 0);
}
syncCanvasViewport();
window.addEventListener('resize', resizeCanvas);
window.addEventListener('orientationchange', () => {
  setTimeout(resizeCanvas, 60);
  setTimeout(resizeCanvas, 220);
});
window.visualViewport?.addEventListener('resize', resizeCanvas);
window.visualViewport?.addEventListener('scroll', resizeCanvas);
resizeCanvas();

function screenToWorld(sx, sy) {
  const vp = syncCanvasViewport();
  const cx = vp.width / 2;
  const cy = vp.height / 2;
  return {
    x: (sx - vp.left - cx) / state.camera.zoom + state.camera.x,
    y: (sy - vp.top - cy) / state.camera.zoom + state.camera.y,
  };
}

function worldToScreen(wx, wy) {
  const vp = syncCanvasViewport();
  const cx = vp.width / 2;
  const cy = vp.height / 2;
  return {
    x: (wx - state.camera.x) * state.camera.zoom + cx + vp.left,
    y: (wy - state.camera.y) * state.camera.zoom + cy + vp.top,
  };
}

function clampCamera() {
  if (!state.snapshot) return;
  const pad = 160;
  state.camera.x = Math.max(-pad, Math.min(state.snapshot.mapWidth + pad, state.camera.x));
  state.camera.y = Math.max(-pad, Math.min(state.snapshot.mapHeight + pad, state.camera.y));
}

function fitMapToScreen() {
  if (!state.snapshot) return;
  const vp = syncCanvasViewport();
  const w = state.snapshot.mapWidth;
  const h = state.snapshot.mapHeight;
  const isMobile = vp.width <= 820;
  const isShortLandscape = vp.height <= 500;
  const padX = isShortLandscape ? 28 : isMobile ? 16 : 64;
  const padYTop = isShortLandscape ? 68 : isMobile ? 116 : 92;
  const padYBottom = isShortLandscape ? 44 : isMobile ? 96 : 70;

  const availW = Math.max(140, vp.width - padX * 2);
  const availH = Math.max(120, vp.height - padYTop - padYBottom);
  const fitZoom = Math.min(availW / w, availH / h);
  state.camera.minZoom = Math.min(0.16, fitZoom * 0.72);
  state.camera.zoom = Math.max(state.camera.minZoom, Math.min(1.5, fitZoom));
  state.camera.x = w / 2;
  // Center map vertically in the open playfield between top HUD and bottom minimap/bar
  state.camera.y = h / 2 - (padYTop - padYBottom) / (2 * state.camera.zoom);
  clampCamera();
}

function zoomAtScreenPoint(factor, sx, sy) {
  const before = screenToWorld(sx, sy);
  const nextZoom = Math.max(
    state.camera.minZoom,
    Math.min(state.camera.maxZoom, state.camera.zoom * factor)
  );
  state.camera.zoom = nextZoom;
  const after = screenToWorld(sx, sy);
  state.camera.x += before.x - after.x;
  state.camera.y += before.y - after.y;
  clampCamera();
}

// ---------------------------------------------------------------------------
// Circular Diameter Selection & One-Click Dispatch (Rule C3)
// ---------------------------------------------------------------------------
function computeLiveDiameterSelection(x1, y1, x2, y2) {
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const radius = Math.hypot(x2 - x1, y2 - y1) / 2;
  const ids = new Set();

  for (const [id, rs] of state.renderSoldiers.entries()) {
    if (rs.factionId !== state.myFactionId || rs.stateCode === 3) continue;
    const d = Math.hypot(rs.x - cx, rs.y - cy);
    if (d <= radius + GAME_CONFIG.SOLDIER_RADIUS * 0.45) {
      ids.add(id);
    }
  }
  return ids;
}

function resetTripleTap() {
  state.tripleTap.count = 0;
  state.tripleTap.lastTime = 0;
  state.tripleTap.startX = 0;
  state.tripleTap.startY = 0;
}

function selectAllFriendlySoldiers() {
  const ids = new Set();
  for (const [id, rs] of state.renderSoldiers.entries()) {
    if (rs.factionId !== state.myFactionId || rs.stateCode === 3) continue;
    ids.add(id);
  }
  return ids;
}

function findBaseAtWorldPoint(wx, wy, isTouch = false) {
  if (!state.snapshot) return null;
  const screenPad = isTouch ? 16 : 6;
  const extraPad = Math.min(isTouch ? 26 : 12, Math.max(4, screenPad / state.camera.zoom));
  let bestBase = null;
  let bestSurfaceDist = Infinity;

  for (const b of state.snapshot.bases) {
    const dist = Math.hypot(wx - b.x, wy - b.y);
    const surfaceDist = dist - b.effectiveRadius;
    if (dist <= b.effectiveRadius + extraPad && surfaceDist < bestSurfaceDist) {
      bestSurfaceDist = surfaceDist;
      bestBase = b;
    }
  }
  return bestBase;
}

function dispatchSelectedToWorldPoint(wx, wy, isTouch = false) {
  if (!state.snapshot || state.selectedIds.size === 0) return false;
  const myFaction = state.factionMap.get(state.myFactionId);
  if (!myFaction || myFaction.eliminated || !myFaction.online) return false;

  const soldierIds = Array.from(state.selectedIds);
  const targetBase = findBaseAtWorldPoint(wx, wy, isTouch);

  if (targetBase) {
    sendWs({
      type: 'ISSUE_COMMAND',
      factionId: state.myFactionId,
      soldierIds,
      target: { type: 'BASE', baseId: targetBase.id },
    });
    state.orderPulses.push({
      x: targetBase.x,
      y: targetBase.y,
      radius: targetBase.effectiveRadius + 3,
      maxRadius: targetBase.effectiveRadius + 20,
      color: myFaction.color,
      alpha: 0.75,
    });
  } else {
    sendWs({
      type: 'ISSUE_COMMAND',
      factionId: state.myFactionId,
      soldierIds,
      target: { type: 'POS', x: wx, y: wy },
    });
    state.orderPulses.push({
      x: wx,
      y: wy,
      radius: 4,
      maxRadius: 24,
      color: myFaction.color,
      alpha: 0.75,
    });
  }

  // Clear selection after dispatch so next tap doesn't accidentally yank marching troops back;
  // player can re-drag a circle anytime to redirect moving soldiers.
  state.selectedIds.clear();
  updateHud();
  return true;
}

// Pointer / Touch / Mouse Events on Battlefield Canvas
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener(
  'wheel',
  (e) => {
    if (!state.snapshot) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.13 : 1 / 1.13;
    zoomAtScreenPoint(factor, e.clientX, e.clientY);
  },
  { passive: false }
);

canvas.addEventListener('pointerdown', (e) => {
  if (!state.snapshot) return;
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {
    // Ignore if synthetic pointer cannot be captured
  }

  // By W3C Pointer Events spec, a primary touch or mouse down means no other fingers are active;
  // clearing prevents leaked ghost touches from falsely triggering 2-finger pinch mode.
  if (e.pointerType === 'mouse' || e.isPrimary) {
    state.activeTouches.clear();
    state.pinchGestureOccurred = false;
  }
  state.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

  // Two-finger pinch/pan gesture on touch devices
  if (state.activeTouches.size >= 2) {
    state.pointer.active = false;
    state.pointer.isDragging = false;
    state.pinchGestureOccurred = true;
    const pts = Array.from(state.activeTouches.values());
    state.pinchPrevDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    state.pinchPrevMid = {
      x: (pts[0].x + pts[1].x) / 2,
      y: (pts[0].y + pts[1].y) / 2,
    };
    return;
  }

  const worldPt = screenToWorld(e.clientX, e.clientY);
  const shouldPan =
    e.button === 1 || e.button === 2 || state.spacePressed || state.panToolActive;
  const activeFaction = state.factionMap.get(state.myFactionId);
  const shouldDrop =
    !shouldPan &&
    state.mode === 'SANDBOX' &&
    state.sandboxDropActive &&
    activeFaction &&
    !activeFaction.eliminated &&
    state.snapshot?.phase === 'PLAYING';
  const shouldClear =
    !shouldPan &&
    !shouldDrop &&
    state.mode === 'SANDBOX' &&
    state.sandboxClearActive &&
    state.snapshot?.phase === 'PLAYING';

  state.pointer.active = true;
  state.pointer.pointerId = e.pointerId;
  state.pointer.pointerType = e.pointerType || 'mouse';
  state.pointer.button = e.button;
  state.pointer.mode = shouldPan
    ? 'PAN'
    : shouldClear
      ? 'SANDBOX_CLEAR'
      : shouldDrop
        ? 'SANDBOX_DROP'
        : 'SELECT';
  state.pointer.startScreenX = e.clientX;
  state.pointer.startScreenY = e.clientY;
  state.pointer.currScreenX = e.clientX;
  state.pointer.currScreenY = e.clientY;
  state.pointer.startWorldX = worldPt.x;
  state.pointer.startWorldY = worldPt.y;
  state.pointer.currWorldX = worldPt.x;
  state.pointer.currWorldY = worldPt.y;
  state.pointer.isDragging = false;

  if (shouldPan) {
    canvas.classList.add('panning');
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (state.activeTouches.has(e.pointerId)) {
    state.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  if (state.activeTouches.size >= 2) {
    const pts = Array.from(state.activeTouches.values());
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const mid = {
      x: (pts[0].x + pts[1].x) / 2,
      y: (pts[0].y + pts[1].y) / 2,
    };
    if (state.pinchPrevMid) {
      state.camera.x -= (mid.x - state.pinchPrevMid.x) / state.camera.zoom;
      state.camera.y -= (mid.y - state.pinchPrevMid.y) / state.camera.zoom;
      clampCamera();
    }
    if (state.pinchPrevDist && state.pinchPrevDist > 12 && dist > 12) {
      zoomAtScreenPoint(dist / state.pinchPrevDist, mid.x, mid.y);
    }
    state.pinchPrevDist = dist;
    state.pinchPrevMid = mid;
    return;
  }

  if (!state.pointer.active || e.pointerId !== state.pointer.pointerId) return;

  const dxScreen = e.clientX - state.pointer.startScreenX;
  const dyScreen = e.clientY - state.pointer.startScreenY;
  const isTouch = state.pointer.pointerType === 'touch';
  const dragThreshold =
    state.pointer.mode === 'PAN'
      ? isTouch
        ? 8
        : 5
      : state.pointer.mode === 'SANDBOX_DROP' || state.pointer.mode === 'SANDBOX_CLEAR'
        ? isTouch
          ? 8
          : 4
        : state.selectedIds.size > 0
          ? isTouch
            ? 22
            : 14
          : isTouch
            ? 12
            : 6;

  if (!state.pointer.isDragging && Math.hypot(dxScreen, dyScreen) > dragThreshold) {
    state.pointer.isDragging = true;
  }

  if (state.pointer.mode === 'PAN') {
    const stepX = e.clientX - state.pointer.currScreenX;
    const stepY = e.clientY - state.pointer.currScreenY;
    state.camera.x -= stepX / state.camera.zoom;
    state.camera.y -= stepY / state.camera.zoom;
    clampCamera();
  }

  state.pointer.currScreenX = e.clientX;
  state.pointer.currScreenY = e.clientY;
  const worldPt = screenToWorld(e.clientX, e.clientY);
  state.pointer.currWorldX = worldPt.x;
  state.pointer.currWorldY = worldPt.y;
});

const enemyCardsPopover = document.getElementById('enemy-cards-popover');

function hideEnemyCardsPopover() {
  if (enemyCardsPopover) enemyCardsPopover.classList.add('hidden');
}

function showEnemyCardsPopover(factionId) {
  const faction = state.factionMap.get(factionId);
  if (!faction || !enemyCardsPopover) return;

  document.getElementById('enemy-popover-dot').style.backgroundColor = faction.color;
  document.getElementById('enemy-popover-title').textContent = `敵方陣營 ${faction.id} · 持有卡牌`;

  const list = document.getElementById('enemy-popover-list');
  list.innerHTML = '';

  const cards = Array.isArray(faction.cards) ? faction.cards : [];
  if (cards.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'enemy-card-row-desc';
    emptyEl.textContent = faction.draftReady ? '無持有卡牌' : '尚未完成選卡';
    list.appendChild(emptyEl);
  } else {
    for (const cid of cards) {
      const card = CARD_BY_ID[cid];
      if (!card) continue;
      const row = document.createElement('div');
      row.className = 'enemy-card-row';
      row.innerHTML = `
        <div class="enemy-card-row-top">
          <span>${card.name}</span>
          <span class="enemy-card-row-cat">${card.category} · ${card.triggerLabel}</span>
        </div>
        <div class="enemy-card-row-desc">${card.detailDesc || card.desc}</div>
      `;
      list.appendChild(row);
    }
  }

  enemyCardsPopover.classList.remove('hidden');
}

document.getElementById('btn-close-enemy-popover')?.addEventListener('click', () => {
  hideEnemyCardsPopover();
});

function finishPointer(e) {
  state.activeTouches.delete(e.pointerId);
  if (state.activeTouches.size < 2) {
    state.pinchPrevDist = null;
    state.pinchPrevMid = null;
  }
  if (state.activeTouches.size === 0 && state.pinchGestureOccurred) {
    state.pinchGestureOccurred = false;
    state.pointer.active = false;
    state.pointer.isDragging = false;
    resetTripleTap();
    if (!state.panToolActive && !state.spacePressed) canvas.classList.remove('panning');
    return;
  }

  // On system pointercancel (palm rejection, incoming call, gesture edge), abort cleanly without firing orders
  if (e.type === 'pointercancel') {
    if (e.pointerId === state.pointer.pointerId) {
      state.pointer.active = false;
      state.pointer.isDragging = false;
      resetTripleTap();
      if (!state.panToolActive && !state.spacePressed) canvas.classList.remove('panning');
    }
    return;
  }

  if (!state.pointer.active || e.pointerId !== state.pointer.pointerId) return;
  if (!state.panToolActive && !state.spacePressed) {
    canvas.classList.remove('panning');
  }

  const isTouch = state.pointer.pointerType === 'touch' || e.pointerType === 'touch';
  const worldPt = screenToWorld(e.clientX, e.clientY);
  state.pointer.currWorldX = worldPt.x;
  state.pointer.currWorldY = worldPt.y;

  if (state.pointer.mode === 'SANDBOX_DROP') {
    resetTripleTap();
    const x1 = state.pointer.isDragging ? state.pointer.startWorldX : worldPt.x;
    const y1 = state.pointer.isDragging ? state.pointer.startWorldY : worldPt.y;
    const x2 = worldPt.x;
    const y2 = worldPt.y;
    sendWs({
      type: 'SANDBOX_DROP_SOLDIERS',
      factionId: state.myFactionId,
      x1,
      y1,
      x2,
      y2,
      isArcher: state.sandboxDropArcher,
    });
  } else if (state.pointer.mode === 'SANDBOX_CLEAR') {
    resetTripleTap();
    const x1 = state.pointer.isDragging ? state.pointer.startWorldX : worldPt.x;
    const y1 = state.pointer.isDragging ? state.pointer.startWorldY : worldPt.y;
    const x2 = worldPt.x;
    const y2 = worldPt.y;
    sendWs({
      type: 'SANDBOX_CLEAR_SOLDIERS',
      x1,
      y1,
      x2,
      y2,
    });
  } else if (state.pointer.mode === 'SELECT') {
    if (state.pointer.isDragging) {
      resetTripleTap();
      hideEnemyCardsPopover();
      // Rule C3: Commit diameter-circle selection! Does NOT change soldier behavior.
      state.selectedIds = computeLiveDiameterSelection(
        state.pointer.startWorldX,
        state.pointer.startWorldY,
        state.pointer.currWorldX,
        state.pointer.currWorldY
      );
      updateHud();
    } else {
      // Single left-click / tap without dragging:
      // If soldiers are currently selected, dispatch immediately!
      if (state.selectedIds.size > 0) {
        resetTripleTap();
        hideEnemyCardsPopover();
        dispatchSelectedToWorldPoint(worldPt.x, worldPt.y, isTouch);
      } else {
        // Unselected click: check if clicking a base
        const clickedBase = findBaseAtWorldPoint(worldPt.x, worldPt.y, isTouch);
        if (clickedBase) {
          resetTripleTap();
          if (clickedBase.ownerId && clickedBase.ownerId !== state.myFactionId) {
            showEnemyCardsPopover(clickedBase.ownerId);
          } else {
            hideEnemyCardsPopover();
          }
        } else {
          const pickRad = isTouch
            ? Math.min(24, Math.max(9, 15 / state.camera.zoom))
            : Math.max(7, 8 / state.camera.zoom);
          const quickPick = computeLiveDiameterSelection(
            worldPt.x - pickRad,
            worldPt.y,
            worldPt.x + pickRad,
            worldPt.y
          );
          if (quickPick.size > 0) {
            resetTripleTap();
            hideEnemyCardsPopover();
            state.selectedIds = quickPick;
            updateHud();
          } else {
            hideEnemyCardsPopover();
            const now = performance.now();
            const maxDist = isTouch ? 48 : 28;
            const withinTime =
              state.tripleTap.count > 0 && now - state.tripleTap.lastTime <= 420;
            const withinDist =
              state.tripleTap.count > 0 &&
              Math.hypot(
                e.clientX - state.tripleTap.startX,
                e.clientY - state.tripleTap.startY
              ) <= maxDist;

            if (withinTime && withinDist) {
              state.tripleTap.count += 1;
              state.tripleTap.lastTime = now;
            } else {
              state.tripleTap.count = 1;
              state.tripleTap.lastTime = now;
              state.tripleTap.startX = e.clientX;
              state.tripleTap.startY = e.clientY;
            }

            if (state.tripleTap.count >= 3) {
              resetTripleTap();
              const myFaction = state.factionMap.get(state.myFactionId);
              if (state.snapshot?.phase === 'PLAYING' && myFaction && !myFaction.eliminated) {
                state.selectedIds = selectAllFriendlySoldiers();
                updateHud();
              }
            }
          }
        }
      }
    }
  } else if (state.pointer.mode === 'PAN') {
    resetTripleTap();
    if (!state.pointer.isDragging && e.button === 2) {
      // Right-click without dragging: if soldiers are selected, dispatch immediately! (Rule C3)
      if (state.selectedIds.size > 0) {
        hideEnemyCardsPopover();
        dispatchSelectedToWorldPoint(worldPt.x, worldPt.y, false);
      }
    }
  }

  state.pointer.active = false;
  state.pointer.isDragging = false;
}

canvas.addEventListener('pointerup', finishPointer);
canvas.addEventListener('pointercancel', finishPointer);

// Minimap Click & Drag Navigation (supports responsive CSS-scaled minimap dimensions)
let minimapDragging = false;
function panCameraFromMinimapEvent(e) {
  if (!state.snapshot) return;
  const rect = minimapCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const mx = (e.clientX - rect.left) * (minimapCanvas.width / rect.width);
  const my = (e.clientY - rect.top) * (minimapCanvas.height / rect.height);
  const pad = 8;
  const scale = Math.min(
    (minimapCanvas.width - pad * 2) / state.snapshot.mapWidth,
    (minimapCanvas.height - pad * 2) / state.snapshot.mapHeight
  );
  const ox = (minimapCanvas.width - state.snapshot.mapWidth * scale) / 2;
  const oy = (minimapCanvas.height - state.snapshot.mapHeight * scale) / 2;

  state.camera.x = (mx - ox) / scale;
  state.camera.y = (my - oy) / scale;
  clampCamera();
}

minimapCanvas.addEventListener('pointerdown', (e) => {
  minimapDragging = true;
  try {
    minimapCanvas.setPointerCapture(e.pointerId);
  } catch {
    // ignore
  }
  panCameraFromMinimapEvent(e);
});
minimapCanvas.addEventListener('pointermove', (e) => {
  if (minimapDragging) panCameraFromMinimapEvent(e);
});
minimapCanvas.addEventListener('pointerup', () => {
  minimapDragging = false;
});
minimapCanvas.addEventListener('pointercancel', () => {
  minimapDragging = false;
});

// Keyboard Shortcuts
window.addEventListener('keydown', (e) => {
  if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.code === 'Space') {
    state.spacePressed = true;
    canvas.classList.add('panning');
  } else if (e.key === 'Escape') {
    state.selectedIds.clear();
    updateHud();
  } else if (e.key === 'f' || e.key === 'F') {
    fitMapToScreen();
  } else {
    state.keysPressed.add(e.code);
  }
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    state.spacePressed = false;
    if (!state.panToolActive) canvas.classList.remove('panning');
  }
  state.keysPressed.delete(e.code);
});

// ---------------------------------------------------------------------------
// Minimalist Geometric Battlefield Renderer (Rules C1 & D1)
// ---------------------------------------------------------------------------
let lastFrameTime = performance.now();

function renderLoop(now) {
  const dt = Math.min(0.08, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  if (!state.snapshot || !menuOverlay.classList.contains('hidden')) {
    requestAnimationFrame(renderLoop);
    return;
  }

  // Smooth keyboard camera pan
  if (state.keysPressed.size > 0) {
    const panSpeed = 520 / state.camera.zoom;
    if (state.keysPressed.has('KeyW') || state.keysPressed.has('ArrowUp')) {
      state.camera.y -= panSpeed * dt;
    }
    if (state.keysPressed.has('KeyS') || state.keysPressed.has('ArrowDown')) {
      state.camera.y += panSpeed * dt;
    }
    if (state.keysPressed.has('KeyA') || state.keysPressed.has('ArrowLeft')) {
      state.camera.x -= panSpeed * dt;
    }
    if (state.keysPressed.has('KeyD') || state.keysPressed.has('ArrowRight')) {
      state.camera.x += panSpeed * dt;
    }
    clampCamera();
    minimapDirty = true;
  }

  // Smoothly interpolate visible soldier dot coordinates; snap off-screen soldiers directly
  const lerpFactor = Math.min(1, dt * 22);
  const zoom = state.camera.zoom;
  const margin = 60;
  const lMinX = state.camera.x - viewport.width / 2 / zoom - margin;
  const lMaxX = state.camera.x + viewport.width / 2 / zoom + margin;
  const lMinY = state.camera.y - viewport.height / 2 / zoom - margin;
  const lMaxY = state.camera.y + viewport.height / 2 / zoom + margin;

  for (const rs of state.renderSoldiers.values()) {
    if (rs.tx >= lMinX && rs.tx <= lMaxX && rs.ty >= lMinY && rs.ty <= lMaxY) {
      rs.x += (rs.tx - rs.x) * lerpFactor;
      rs.y += (rs.ty - rs.y) * lerpFactor;
    } else {
      rs.x = rs.tx;
      rs.y = rs.ty;
    }
  }

  drawBattlefield(dt);
  if (minimapDirty && now - lastMinimapDrawAt >= 66) {
    drawMinimap();
    minimapDirty = false;
    lastMinimapDrawAt = now;
  }

  requestAnimationFrame(renderLoop);
}

const dashPatternCache = new Map();
function getDashPattern(lv, dashRadius, dashCount) {
  const key = (lv << 8) | dashCount;
  let pat = dashPatternCache.get(key);
  if (!pat) {
    const half = (Math.PI * dashRadius) / dashCount;
    pat = [half, half];
    dashPatternCache.set(key, pat);
  }
  return pat;
}

function drawBattlefield(dt) {
  const vp = viewport;
  const viewW = vp.width;
  const viewH = vp.height;

  ctx.setTransform(vp.scaleX, 0, 0, vp.scaleY, 0, 0);

  // Warm matte off-white background
  ctx.fillStyle = '#EAE7DF';
  ctx.fillRect(0, 0, viewW, viewH);

  if (!state.snapshot) return;

  const snap = state.snapshot;
  const zoom = state.camera.zoom;

  ctx.save();
  ctx.translate(viewW / 2, viewH / 2);
  ctx.scale(zoom, zoom);
  ctx.translate(-state.camera.x, -state.camera.y);

  // Visible world rectangle (with margin) for viewport culling
  const cullMargin = 40;
  const vLeft = state.camera.x - viewW / 2 / zoom - cullMargin;
  const vRight = state.camera.x + viewW / 2 / zoom + cullMargin;
  const vTop = state.camera.y - viewH / 2 / zoom - cullMargin;
  const vBottom = state.camera.y + viewH / 2 / zoom + cullMargin;
  const inView = (x, y) => x >= vLeft && x <= vRight && y >= vTop && y <= vBottom;
  const maxLvRad = GAME_CONFIG.LEVELS[GAME_CONFIG.MAX_LEVEL].radius + 20;

  // Bounded Arena Surface (clean matte sheet, no grid lines!)
  ctx.fillStyle = '#F5F3EE';
  ctx.fillRect(0, 0, snap.mapWidth, snap.mapHeight);
  ctx.strokeStyle = 'rgba(27, 29, 33, 0.16)';
  ctx.lineWidth = 1.5 / zoom;
  ctx.strokeRect(0, 0, snap.mapWidth, snap.mapHeight);

  // Live preview of diameter selection circle while dragging
  let previewIds = null;
  if (state.pointer.active && state.pointer.mode === 'SELECT' && state.pointer.isDragging) {
    previewIds = computeLiveDiameterSelection(
      state.pointer.startWorldX,
      state.pointer.startWorldY,
      state.pointer.currWorldX,
      state.pointer.currWorldY
    );
  }

  // 1. Draw Bases (Rule C1 & D1):
  for (const b of snap.bases) {
    if (
      b.x < vLeft - maxLvRad ||
      b.x > vRight + maxLvRad ||
      b.y < vTop - maxLvRad ||
      b.y > vBottom + maxLvRad
    ) {
      continue;
    }
    const owner = b.ownerId ? state.factionMap.get(b.ownerId) : null;
    const fillColor = owner ? owner.color : GAME_CONFIG.NEUTRAL_COLOR;
    const isFrozen = owner ? !owner.online && !owner.eliminated : false;

    // 1a. Crisp dashed circles (虛線, NOT faint dim rings) for future upgradeable levels up to base.maxLevel
    const baseMaxLevel = b.maxLevel ?? GAME_CONFIG.MAX_LEVEL;
    if (b.level < baseMaxLevel) {
      ctx.save();
      ctx.lineCap = 'butt';
      // Scale stroke so dashes stay sharp when zoomed out on mobile without crowding 6-unit ring spacing
      ctx.lineWidth = Math.min(2.1, Math.max(1.25, 1.45 / zoom));
      ctx.strokeStyle = owner
        ? hexWithAlpha(fillColor, 0.84)
        : 'rgba(64, 70, 82, 0.82)';
      for (let lv = b.level + 1; lv <= baseMaxLevel; lv++) {
        const dashRadius = GAME_CONFIG.LEVELS[lv].radius;
        const screenCirc = 2 * Math.PI * dashRadius * zoom;
        const dashCount = Math.max(8, Math.min(34, Math.round(screenCirc / 9.5)));
        ctx.setLineDash(getDashPattern(lv, dashRadius, dashCount));
        ctx.beginPath();
        ctx.arc(b.x, b.y, dashRadius, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 1b. Solid Base Circle (radius = b.effectiveRadius)
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.effectiveRadius, 0, Math.PI * 2);
    ctx.fillStyle = fillColor;
    ctx.fill();

    // If faction is offline/frozen, draw a subtle inner frost ring without changing faction color
    if (isFrozen) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(b.x, b.y, Math.max(4, b.effectiveRadius - 3), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Opening 15s lethal shield on all non-neutral bases
    if (owner && snap.phase === 'PLAYING' && snap.time <= GAME_CONFIG.OPENING_SHIELD_DURATION) {
      const shieldR = b.effectiveRadius + 4.5;
      ctx.save();
      ctx.beginPath();
      ctx.arc(b.x, b.y, shieldR, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(14, 165, 233, 0.88)';
      ctx.lineWidth = Math.max(1.6, 2.2 / zoom);
      ctx.stroke();
      ctx.restore();
    }

    // Scorched Earth: 3s post-capture uncapturable protection ring
    if (b.scorched) {
      const scR = b.effectiveRadius + 5.5;
      ctx.save();
      ctx.beginPath();
      ctx.arc(b.x, b.y, scR, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(249, 115, 22, 0.14)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(234, 88, 12, 0.92)';
      ctx.lineWidth = Math.max(1.8, 2.4 / zoom);
      ctx.setLineDash([5, 3]);
      ctx.stroke();
      ctx.restore();
    }

    // Auto-Attack locked target indicator ring
    if (state.autoAttack.enabled && state.autoAttack.targetBaseId === b.id) {
      const lockR = b.effectiveRadius + 8;
      ctx.save();
      ctx.beginPath();
      ctx.arc(b.x, b.y, lockR, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.9)';
      ctx.lineWidth = Math.max(2, 2.6 / zoom);
      ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.restore();
    }

    // 1c. Center Faction Letter on Player Bases ONLY (Rule D1: neutral gray shows NO text)
    if (owner) {
      const code = owner.id;
      const fontSize = Math.max(
        10,
        Math.round(b.effectiveRadius * (code.length > 1 ? 0.56 : 0.68))
      );
      ctx.fillStyle = '#FFFFFF';
      ctx.font = `700 ${fontSize}px 'Inter', sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(code, b.x, b.y + 0.5);
    }

    // 1d. Value-less HP Percentage Bar Strip (Rule C1: 沒有數值的條帶顯示現在的血量百分比)
    const barWidth = Math.max(26, b.effectiveRadius * 1.45);
    const barHeight = 4.6;
    const barX = b.x - barWidth / 2;
    const barY = b.y + b.effectiveRadius + 6.5;
    const hpRatio = b.maxHp > 0 ? Math.max(0, Math.min(1, b.hp / b.maxHp)) : 0;

    // Track background
    drawRoundedBar(ctx, barX, barY, barWidth, barHeight, 2.3, 'rgba(27, 29, 33, 0.16)');
    // Filled HP percentage strip
    if (hpRatio > 0) {
      drawRoundedBar(
        ctx,
        barX,
        barY,
        Math.max(2.5, barWidth * hpRatio),
        barHeight,
        2.3,
        owner ? fillColor : '#5E6470'
      );
    }
  }

  // 1.5. Slow Tower Auras (soft tinted zones underneath bases/soldiers)
  if (Array.isArray(snap.towers)) {
    for (const t of snap.towers) {
      if (t.type !== 'SLOW') continue;
      const base = state.baseById.get(t.baseId);
      const owner = state.factionMap.get(t.ownerId);
      if (!base || !owner || !owner.online) continue;
      const rAura = base.effectiveRadius * GAME_CONFIG.SLOW_TOWER_RADIUS_MULT;
      if (
        base.x < vLeft - rAura ||
        base.x > vRight + rAura ||
        base.y < vTop - rAura ||
        base.y > vBottom + rAura
      ) {
        continue;
      }
      ctx.save();
      ctx.beginPath();
      ctx.arc(base.x, base.y, rAura, 0, Math.PI * 2);
      ctx.fillStyle = hexWithAlpha(owner.color, 0.055);
      ctx.fill();
      ctx.setLineDash([4, 6]);
      ctx.strokeStyle = hexWithAlpha(owner.color, 0.28);
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.restore();
    }
  }

  // 2. Transient Command Pulses & Shockwave Tower Ripples
  for (let i = state.orderPulses.length - 1; i >= 0; i--) {
    const p = state.orderPulses[i];
    p.radius += (p.maxRadius - p.radius) * Math.min(1, dt * 10);
    p.alpha -= dt * 1.65;
    if (p.alpha <= 0.02) {
      state.orderPulses.splice(i, 1);
      continue;
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
    ctx.strokeStyle = hexWithAlpha(p.color, p.alpha);
    ctx.lineWidth = 1.8;
    ctx.stroke();
  }

  for (let i = state.shockwaveVisuals.length - 1; i >= 0; i--) {
    const w = state.shockwaveVisuals[i];
    w.radius += (w.maxRadius - w.radius) * Math.min(1, dt * 14);
    w.alpha -= dt * 2.2;
    if (w.alpha <= 0.02) {
      state.shockwaveVisuals.splice(i, 1);
      continue;
    }
    ctx.beginPath();
    ctx.arc(w.x, w.y, w.radius, 0, Math.PI * 2);
    ctx.strokeStyle = hexWithAlpha(w.color, w.alpha);
    ctx.lineWidth = 2.2;
    ctx.stroke();
  }

  // 2.5. Fire Tower Cones
  if (Array.isArray(snap.towers)) {
    const halfCone = GAME_CONFIG.FIRE_TOWER_CONE_ANGLE / 2;
    for (const t of snap.towers) {
      if (t.type !== 'FIRE' || !t.burning) continue;
      const flameRadius = t.rBase * GAME_CONFIG.FIRE_TOWER_FLAME_MULT;
      if (
        t.x < vLeft - flameRadius ||
        t.x > vRight + flameRadius ||
        t.y < vTop - flameRadius ||
        t.y > vBottom + flameRadius
      ) {
        continue;
      }
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(t.x, t.y);
      ctx.arc(t.x, t.y, flameRadius, t.fireDir - halfCone, t.fireDir + halfCone);
      ctx.closePath();
      ctx.fillStyle = 'rgba(234, 88, 12, 0.24)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(220, 38, 38, 0.55)';
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.restore();
    }
  }

  // 3. Draw Soldier Dots (batched per faction & overlay layer to minimize Canvas draw calls)
  const sRad = GAME_CONFIG.SOLDIER_RADIUS;
  const batches = drawBattlefield._batches || (drawBattlefield._batches = new Map());
  for (const arr of batches.values()) arr.length = 0;
  const selectedBatch = drawBattlefield._selected || (drawBattlefield._selected = []);
  const frozenBatch = drawBattlefield._frozen || (drawBattlefield._frozen = []);
  const archerBatch = drawBattlefield._archers || (drawBattlefield._archers = []);
  selectedBatch.length = 0;
  frozenBatch.length = 0;
  archerBatch.length = 0;

  for (const [id, rs] of state.renderSoldiers.entries()) {
    if (!inView(rs.x, rs.y)) continue;
    let fArr = batches.get(rs.factionId);
    if (!fArr) {
      fArr = [];
      batches.set(rs.factionId, fArr);
    }
    fArr.push(rs);
    if (previewIds ? previewIds.has(id) : state.selectedIds.has(id)) {
      selectedBatch.push(rs);
    }
    if (rs.stateCode === 3) {
      frozenBatch.push(rs);
    } else if (rs.isArcher) {
      archerBatch.push(rs);
    }
  }

  if (selectedBatch.length > 0) {
    const selR = sRad + 2.8;
    ctx.beginPath();
    for (let i = 0; i < selectedBatch.length; i++) {
      const rs = selectedBatch[i];
      ctx.moveTo(rs.x + selR, rs.y);
      ctx.arc(rs.x, rs.y, selR, 0, Math.PI * 2);
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = '#1B1D21';
    ctx.lineWidth = 1.3;
    ctx.stroke();
  }

  for (const [fId, arr] of batches.entries()) {
    if (arr.length === 0) continue;
    const f = state.factionMap.get(fId);
    ctx.fillStyle = f ? f.color : '#555555';
    ctx.beginPath();
    for (let i = 0; i < arr.length; i++) {
      const rs = arr[i];
      ctx.moveTo(rs.x + sRad, rs.y);
      ctx.arc(rs.x, rs.y, sRad, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  if (frozenBatch.length > 0) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.beginPath();
    for (let i = 0; i < frozenBatch.length; i++) {
      const rs = frozenBatch[i];
      ctx.moveTo(rs.x + 1.5, rs.y);
      ctx.arc(rs.x, rs.y, 1.5, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  if (archerBatch.length > 0) {
    const a = sRad * 0.6;
    ctx.beginPath();
    for (let i = 0; i < archerBatch.length; i++) {
      const rs = archerBatch[i];
      ctx.moveTo(rs.x - a, rs.y);
      ctx.lineTo(rs.x + a, rs.y);
      ctx.moveTo(rs.x + a * 0.1, rs.y - a * 0.7);
      ctx.lineTo(rs.x + a, rs.y);
      ctx.lineTo(rs.x + a * 0.1, rs.y + a * 0.7);
    }
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.1;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  // 3.5. Draw Defense Tower Dots & Function Icons + Flying Gun-Tower Bullets
  if (Array.isArray(snap.towers)) {
    for (const t of snap.towers) {
      const f = state.factionMap.get(t.ownerId);
      const color = f ? f.color : '#1B1D21';
      const base = state.baseById.get(t.baseId);
      const drawX = t.type === 'SHOCKWAVE' && base ? base.x : t.x;
      const drawY = t.type === 'SHOCKWAVE' && base ? base.y - base.effectiveRadius : t.y;
      if (!inView(drawX, drawY)) continue;

      ctx.save();
      ctx.beginPath();
      ctx.arc(drawX, drawY, 6.4, 0, Math.PI * 2);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = color;
      ctx.font = "700 8px 'Inter', sans-serif";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const glyph =
        t.type === 'GUN' ? '⊕' : t.type === 'FIRE' ? '▲' : t.type === 'SHOCKWAVE' ? '◎' : '❄';
      ctx.fillText(glyph, drawX, drawY + 0.5);
      ctx.restore();
    }
  }

  if (Array.isArray(snap.bullets)) {
    for (const tuple of snap.bullets) {
      const [, fId, bx, by] = tuple;
      if (!inView(bx, by)) continue;
      const f = state.factionMap.get(fId);
      ctx.beginPath();
      ctx.arc(bx, by, GAME_CONFIG.GUN_BULLET_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = f ? f.color : '#1B1D21';
      ctx.fill();
    }
  }

  // 3.6. Archer arrows (tiny fast dots)
  if (Array.isArray(snap.arrows)) {
    for (const tuple of snap.arrows) {
      const [, fId, ax, ay] = tuple;
      if (!inView(ax, ay)) continue;
      const f = state.factionMap.get(fId);
      ctx.beginPath();
      ctx.arc(ax, ay, GAME_CONFIG.ARCHER_ARROW_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = f ? f.color : '#1B1D21';
      ctx.fill();
      ctx.lineWidth = 0.6;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    }
  }

  // 3.7. Battle-start big arrow above own bases (visual only, first 3 seconds)
  if (snap.phase === 'PLAYING' && snap.time <= GAME_CONFIG.START_ARROW_DURATION) {
    const left = GAME_CONFIG.START_ARROW_DURATION - snap.time;
    const fade = Math.min(1, left / 0.6);
    const bob = Math.sin(performance.now() / 160) * 7;
    const myColor = state.factionMap.get(state.myFactionId)?.color || '#1B1D21';
    for (const b of snap.bases) {
      if (b.ownerId !== state.myFactionId) continue;
      const br = b.effectiveRadius || b.radius || 30;
      const tipY = b.y - br - 10 + bob;
      const w = 22;
      const h = 30;
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.beginPath();
      ctx.moveTo(b.x, tipY);
      ctx.lineTo(b.x - w, tipY - h * 0.55);
      ctx.lineTo(b.x - w * 0.45, tipY - h * 0.55);
      ctx.lineTo(b.x - w * 0.45, tipY - h * 1.5);
      ctx.lineTo(b.x + w * 0.45, tipY - h * 1.5);
      ctx.lineTo(b.x + w * 0.45, tipY - h * 0.55);
      ctx.lineTo(b.x + w, tipY - h * 0.55);
      ctx.closePath();
      ctx.fillStyle = myColor;
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
      ctx.restore();
    }
  }

  // 4. Draw Active Two-Point Diameter Selection Circle (Rule C3)
  if (state.pointer.active && state.pointer.mode === 'SELECT' && state.pointer.isDragging) {
    const x1 = state.pointer.startWorldX;
    const y1 = state.pointer.startWorldY;
    const x2 = state.pointer.currWorldX;
    const y2 = state.pointer.currWorldY;
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const r = Math.hypot(x2 - x1, y2 - y1) / 2;

    const myColor = state.factionMap.get(state.myFactionId)?.color || '#1B1D21';

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = hexWithAlpha(myColor, 0.09);
    ctx.fill();
    ctx.lineWidth = 1.5 / zoom;
    ctx.strokeStyle = hexWithAlpha(myColor, 0.85);
    ctx.stroke();

    // Subtle diameter chord showing start point -> current cursor + crisp touch anchor dots
    ctx.setLineDash([4 / zoom, 4 / zoom]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = hexWithAlpha(myColor, 0.48);
    ctx.lineWidth = 1.15 / zoom;
    ctx.stroke();

    ctx.setLineDash([]);
    const anchorR = 3.2 / zoom;
    ctx.fillStyle = hexWithAlpha(myColor, 0.9);
    ctx.beginPath();
    ctx.arc(x1, y1, anchorR, 0, Math.PI * 2);
    ctx.arc(x2, y2, anchorR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 4.5. Draw Sandbox Soldier-Drop Diagonal Line & Square Formation Preview
  if (state.pointer.active && state.pointer.mode === 'SANDBOX_DROP') {
    const x1 = state.pointer.startWorldX;
    const y1 = state.pointer.startWorldY;
    const x2 = state.pointer.currWorldX;
    const y2 = state.pointer.currWorldY;
    const clampX = (v) => Math.max(0, Math.min(snap.mapWidth, v));
    const clampY = (v) => Math.max(0, Math.min(snap.mapHeight, v));
    const cx1 = clampX(x1);
    const cy1 = clampY(y1);
    const cx2 = clampX(x2);
    const cy2 = clampY(y2);
    const minX = Math.min(cx1, cx2);
    const minY = Math.min(cy1, cy2);
    const w = Math.abs(cx2 - cx1);
    const h = Math.abs(cy2 - cy1);
    const myColor = state.factionMap.get(state.myFactionId)?.color || '#1B1D21';
    const pts = computeRectFormation(x1, y1, x2, y2, snap.mapWidth, snap.mapHeight);

    ctx.save();
    // Rectangular area
    ctx.fillStyle = hexWithAlpha(myColor, 0.08);
    ctx.fillRect(minX, minY, w, h);
    ctx.lineWidth = 1.6 / zoom;
    ctx.strokeStyle = hexWithAlpha(myColor, 0.85);
    ctx.strokeRect(minX, minY, w, h);

    // Diagonal line
    ctx.setLineDash([4 / zoom, 4 / zoom]);
    ctx.beginPath();
    ctx.moveTo(cx1, cy1);
    ctx.lineTo(cx2, cy2);
    ctx.strokeStyle = hexWithAlpha(myColor, 0.55);
    ctx.lineWidth = 1.2 / zoom;
    ctx.stroke();
    ctx.setLineDash([]);

    // Corner anchors
    const anchorR = 3.2 / zoom;
    ctx.fillStyle = hexWithAlpha(myColor, 0.9);
    ctx.beginPath();
    ctx.arc(cx1, cy1, anchorR, 0, Math.PI * 2);
    ctx.arc(cx2, cy2, anchorR, 0, Math.PI * 2);
    ctx.fill();

    // Formation soldier preview dots
    const previewR = GAME_CONFIG.SOLDIER_RADIUS;
    ctx.globalAlpha = 0.72;
    for (const pt of pts) {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, previewR, 0, Math.PI * 2);
      ctx.fillStyle = myColor;
      ctx.fill();
      if (state.sandboxDropArcher) {
        const a = previewR * 0.6;
        ctx.beginPath();
        ctx.moveTo(pt.x - a, pt.y);
        ctx.lineTo(pt.x + a, pt.y);
        ctx.moveTo(pt.x + a * 0.1, pt.y - a * 0.7);
        ctx.lineTo(pt.x + a, pt.y);
        ctx.lineTo(pt.x + a * 0.1, pt.y + a * 0.7);
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.1;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // Count label
    const unitLabel = state.sandboxDropArcher ? '弓兵' : '正常';
    const fontSize = Math.max(10, Math.round(12 / zoom));
    ctx.font = `700 ${fontSize}px 'Inter', sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#1B1D21';
    ctx.fillText(`降兵 ${pts.length} 隻（${unitLabel}）`, minX, Math.max(fontSize + 4, minY - 6 / zoom));
    ctx.restore();
  }

  ctx.restore();
}

function drawMinimap() {
  if (!state.snapshot || hudLayer.classList.contains('hidden') || state.minimapCollapsed) return;
  const snap = state.snapshot;
  const mw = minimapCanvas.width;
  const mh = minimapCanvas.height;

  minimapCtx.clearRect(0, 0, mw, mh);
  minimapCtx.fillStyle = '#EAE7DF';
  minimapCtx.fillRect(0, 0, mw, mh);

  const pad = 8;
  const scale = Math.min((mw - pad * 2) / snap.mapWidth, (mh - pad * 2) / snap.mapHeight);
  const ox = (mw - snap.mapWidth * scale) / 2;
  const oy = (mh - snap.mapHeight * scale) / 2;

  minimapCtx.fillStyle = '#F6F4EF';
  minimapCtx.fillRect(ox, oy, snap.mapWidth * scale, snap.mapHeight * scale);
  minimapCtx.strokeStyle = 'rgba(27, 29, 33, 0.16)';
  minimapCtx.lineWidth = 1;
  minimapCtx.strokeRect(ox, oy, snap.mapWidth * scale, snap.mapHeight * scale);

  // Draw soldiers as tiny crisp pixels (batched by faction color)
  const mmBatches = drawMinimap._batches || (drawMinimap._batches = new Map());
  for (const arr of mmBatches.values()) arr.length = 0;
  for (const rs of state.renderSoldiers.values()) {
    let arr = mmBatches.get(rs.factionId);
    if (!arr) {
      arr = [];
      mmBatches.set(rs.factionId, arr);
    }
    arr.push(rs);
  }
  for (const [fId, arr] of mmBatches.entries()) {
    if (arr.length === 0) continue;
    const f = state.factionMap.get(fId);
    minimapCtx.fillStyle = f ? f.color : '#666';
    for (let i = 0; i < arr.length; i++) {
      const rs = arr[i];
      minimapCtx.fillRect(ox + rs.x * scale - 0.8, oy + rs.y * scale - 0.8, 1.7, 1.7);
    }
  }

  // Draw bases as proportional dots
  for (const b of snap.bases) {
    const f = b.ownerId ? state.factionMap.get(b.ownerId) : null;
    minimapCtx.beginPath();
    minimapCtx.arc(
      ox + b.x * scale,
      oy + b.y * scale,
      Math.max(2.4, b.effectiveRadius * scale * 1.15),
      0,
      Math.PI * 2
    );
    minimapCtx.fillStyle = f ? f.color : GAME_CONFIG.NEUTRAL_COLOR;
    minimapCtx.fill();
  }

  // Draw current camera viewport box
  const topLeft = screenToWorld(viewport.left, viewport.top);
  const botRight = screenToWorld(viewport.left + viewport.width, viewport.top + viewport.height);
  const vx = ox + topLeft.x * scale;
  const vy = oy + topLeft.y * scale;
  const vw = (botRight.x - topLeft.x) * scale;
  const vh = (botRight.y - topLeft.y) * scale;

  minimapCtx.strokeStyle = '#1B1D21';
  minimapCtx.lineWidth = 1.25;
  minimapCtx.strokeRect(vx, vy, vw, vh);
}

function drawRoundedBar(context, x, y, w, h, r, fill) {
  const radius = Math.min(r, w / 2, h / 2);
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + w, y, x + w, y + h, radius);
  context.arcTo(x + w, y + h, x, y + h, radius);
  context.arcTo(x, y + h, x, y, radius);
  context.arcTo(x, y, x + w, y, radius);
  context.closePath();
  context.fillStyle = fill;
  context.fill();
}

function hexWithAlpha(hex, alpha) {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

// ---------------------------------------------------------------------------
// Menu & Lobby UI Bindings
// ---------------------------------------------------------------------------
function formatRangeBadge(count) {
  const lastCode = indexToFactionCode(count - 1);
  return `${count} 陣營 (A~${lastCode})`;
}

// Mode Tabs
document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const mode = btn.dataset.mode;
    state.selectedTab = mode;
    document.getElementById('panel-single').classList.toggle('hidden', mode !== 'SINGLE_AI');
    document.getElementById('panel-multi').classList.toggle('hidden', mode !== 'MULTIPLAYER');
    document.getElementById('panel-sandbox').classList.toggle('hidden', mode !== 'SANDBOX');
  });
});

// Single Player Slider & Presets
const singleRange = document.getElementById('single-player-count');
const singleBadge = document.getElementById('single-count-badge');
function updateSingleCount(val) {
  const n = Math.max(2, Math.min(30, Number(val) || 4));
  singleRange.value = String(n);
  singleBadge.textContent = formatRangeBadge(n);
  document.querySelectorAll('#single-presets .chip-btn').forEach((c) => {
    c.classList.toggle('active', Number(c.dataset.count) === n);
  });
}
singleRange.addEventListener('input', () => updateSingleCount(singleRange.value));
document.querySelectorAll('#single-presets .chip-btn').forEach((chip) => {
  chip.addEventListener('click', () => updateSingleCount(chip.dataset.count));
});

document.getElementById('btn-start-single').addEventListener('click', () => {
  sendWs({
    type: 'CREATE_ROOM',
    mode: 'SINGLE_AI',
    maxPlayers: Number(singleRange.value),
  });
});

// Multiplayer Controls
const multiRange = document.getElementById('multi-player-count');
const multiBadge = document.getElementById('multi-count-badge');
multiRange.addEventListener('input', () => {
  multiBadge.textContent = `${multiRange.value} 人`;
});

document.getElementById('btn-create-multi').addEventListener('click', () => {
  sendWs({
    type: 'CREATE_ROOM',
    mode: 'MULTIPLAYER',
    maxPlayers: Number(multiRange.value),
    aiFill: document.getElementById('multi-ai-fill').checked,
  });
});

document.getElementById('btn-join-multi').addEventListener('click', () => {
  const code = document.getElementById('join-room-input').value.trim().toUpperCase();
  if (!code) {
    showToast('請輸入 5 碼房間代碼');
    return;
  }
  sendWs({ type: 'JOIN_ROOM', roomId: code });
});

// Saved Session Banner Buttons
document.getElementById('btn-quick-reconnect').addEventListener('click', () => {
  const saved = loadSavedSession();
  if (saved) {
    attemptReconnect(saved.roomId, saved.factionId, saved.reconnectToken);
  }
});
document.getElementById('btn-clear-saved').addEventListener('click', () => {
  clearSavedSession();
});

// Sandbox Controls
const sbRange = document.getElementById('sandbox-player-count');
const sbBadge = document.getElementById('sandbox-count-badge');
sbRange.addEventListener('input', () => {
  sbBadge.textContent = formatRangeBadge(Number(sbRange.value));
});

document.getElementById('btn-start-sandbox').addEventListener('click', () => {
  sendWs({
    type: 'CREATE_ROOM',
    mode: 'SANDBOX',
    maxPlayers: Number(sbRange.value),
    sandboxAi: document.getElementById('sandbox-enable-ai').checked,
  });
});

// Waiting Lobby Controls
function renderLobby(lobby) {
  document.getElementById('lobby-room-code').textContent = lobby.roomId;
  document.getElementById('lobby-my-faction').textContent = `你的陣營：${state.myFactionId}`;

  const socialCtx = getSocialCtx();
  const list = document.getElementById('lobby-slots-list');
  list.innerHTML = '';
  for (const s of lobby.slots) {
    const card = document.createElement('div');
    card.className = 'lobby-slot-card';
    const dot = document.createElement('span');
    dot.className = 'slot-dot';
    dot.style.backgroundColor = s.color;
    const txt = document.createElement('span');
    const hostTag = s.factionId === lobby.hostFactionId ? ' [房主]' : '';
    const battleTag = s.connected && s.inLobby === false ? ' (結算中)' : '';
    txt.textContent = s.connected
      ? `${s.factionId} · ${s.displayName || '已連線'}${hostTag}${battleTag}`
      : lobby.aiFill
        ? `${s.factionId} · AI 候補`
        : `${s.factionId} · 等待中`;
    if (!s.connected || s.inLobby === false) txt.style.color = 'var(--text-muted)';
    card.appendChild(dot);
    card.appendChild(txt);

    if (socialCtx.mySub && s.connected && s.userId && s.userId !== socialCtx.mySub) {
      if (socialCtx.friendsSet.has(s.userId)) {
        const tag = document.createElement('span');
        tag.className = 'stats-tag';
        tag.textContent = '好友';
        card.appendChild(tag);
      } else {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'friend-add-btn';
        if (socialCtx.outgoingSet.has(s.userId)) {
          addBtn.textContent = '已邀';
          addBtn.disabled = true;
        } else {
          addBtn.textContent = '+';
          addBtn.title = '送出交友邀請';
          addBtn.addEventListener('click', () => {
            addBtn.disabled = true;
            addBtn.textContent = '已邀';
            sendWs({ type: 'SEND_FRIEND_REQUEST', toSub: s.userId });
          });
        }
        card.appendChild(addBtn);
      }
    }
    list.appendChild(card);
  }

  // Friend invitations inside custom room lobby
  const invGroup = document.getElementById('lobby-friends-invite-group');
  const invList = document.getElementById('lobby-friends-invite-list');
  if (invGroup && invList) {
    if (currentAuthUser && currentSocialState) {
      invGroup.classList.remove('hidden');
      invList.innerHTML = '';
      const friends = currentSocialState.friends || [];
      if (friends.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'rules-note';
        empty.textContent = '尚無好友可邀請';
        invList.appendChild(empty);
      } else {
        const inRoomSubs = new Set(lobby.slots.filter((sl) => sl.connected && sl.userId).map((sl) => sl.userId));
        for (const f of friends) {
          const item = document.createElement('div');
          item.className = 'lobby-friend-invite-item';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = `${f.name}${f.online ? '' : '（離線）'}`;
          if (!f.online) nameSpan.style.color = 'var(--text-muted)';
          item.appendChild(nameSpan);

          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn btn-secondary btn-xs';
          if (inRoomSubs.has(f.sub)) {
            btn.textContent = '已在房內';
            btn.disabled = true;
          } else if (!f.online) {
            btn.textContent = '離線';
            btn.disabled = true;
          } else {
            btn.textContent = '邀請';
            btn.addEventListener('click', () => {
              sendWs({ type: 'INVITE_FRIEND_TO_ROOM', friendSub: f.sub });
            });
          }
          item.appendChild(btn);
          invList.appendChild(item);
        }
      }
    } else {
      invGroup.classList.add('hidden');
    }
  }

  const isHost = state.myFactionId === lobby.hostFactionId;
  const waitingCount = Number(lobby.waitingInBattleCount) || 0;
  const aiCheck = document.getElementById('lobby-ai-checkbox');
  aiCheck.checked = lobby.aiFill;
  aiCheck.disabled = !isHost;
  const startBtn = document.getElementById('btn-lobby-start');
  startBtn.disabled = !isHost || waitingCount > 0;
  startBtn.textContent =
    waitingCount > 0
      ? `等待全員回到大廳 (${waitingCount} 人)`
      : isHost
        ? '開始對局'
        : '等待房主開始...';
}

document.getElementById('lobby-ai-checkbox').addEventListener('change', (e) => {
  sendWs({ type: 'TOGGLE_LOBBY_AI', aiFill: e.target.checked });
});

document.getElementById('btn-copy-room').addEventListener('click', async () => {
  if (!state.roomId) return;
  try {
    await navigator.clipboard.writeText(state.roomId);
    showToast(`已複製房間代碼：${state.roomId}`);
  } catch {
    showToast(`房間代碼：${state.roomId}`);
  }
});

document.getElementById('btn-lobby-start').addEventListener('click', () => {
  sendWs({ type: 'START_ROOM' });
});

document.getElementById('btn-lobby-leave').addEventListener('click', () => {
  returnToMainMenu(true);
});

// In-Game HUD Buttons
document.getElementById('btn-clear-selection').addEventListener('click', () => {
  state.selectedIds.clear();
  updateHud();
});

const panModeBtn = document.getElementById('btn-pan-mode');
panModeBtn.addEventListener('click', () => {
  state.panToolActive = !state.panToolActive;
  panModeBtn.classList.toggle('active', state.panToolActive);
  panModeBtn.textContent = state.panToolActive ? '模式：平移' : '模式：框選';
  canvas.classList.toggle('panning', state.panToolActive);
});

const autoAttackBtn = document.getElementById('btn-auto-attack');

function updateAutoAttackButton() {
  if (!autoAttackBtn) return;
  autoAttackBtn.classList.toggle('active', state.autoAttack.enabled);
  if (!state.autoAttack.enabled) {
    autoAttackBtn.textContent = '自動攻擊：關';
    return;
  }
  const target = state.snapshot?.bases?.find((b) => b.id === state.autoAttack.targetBaseId);
  if (!target?.ownerId) {
    autoAttackBtn.textContent = '自動攻擊：開';
  } else if (target.ownerId === state.myFactionId) {
    autoAttackBtn.textContent = '自動攻擊：開 (補血至50%)';
  } else {
    autoAttackBtn.textContent = `自動攻擊：開 (→ ${target.ownerId})`;
  }
}

function pickRandomEnemyBase(excludeBaseId = null) {
  const bases = state.snapshot?.bases || [];
  const enemies = bases.filter((b) => b.ownerId && b.ownerId !== state.myFactionId);
  if (enemies.length === 0) return null;
  const pool =
    excludeBaseId && enemies.length > 1
      ? enemies.filter((b) => b.id !== excludeBaseId)
      : enemies;
  return pool[Math.floor(Math.random() * pool.length)];
}

function stopAutoAttack() {
  state.autoAttack.enabled = false;
  state.autoAttack.targetBaseId = null;
  state.autoAttack.lastDispatchAt = 0;
  updateAutoAttackButton();
}

function runAutoAttackTick(forceDispatch = false) {
  if (!state.autoAttack.enabled) return;
  if (!state.snapshot || state.snapshot.phase !== 'PLAYING' || state.snapshot.gameOver) {
    if (state.snapshot?.gameOver) stopAutoAttack();
    return;
  }
  const myFaction = state.factionMap.get(state.myFactionId);
  if (!myFaction || myFaction.eliminated || !myFaction.online) {
    stopAutoAttack();
    return;
  }

  let targetBase = state.snapshot.bases.find((b) => b.id === state.autoAttack.targetBaseId);
  const capturedAndHalfHp =
    targetBase &&
    targetBase.ownerId === state.myFactionId &&
    targetBase.hp >= targetBase.maxHp * 0.5;

  if (!targetBase || !targetBase.ownerId || capturedAndHalfHp) {
    targetBase = pickRandomEnemyBase(state.autoAttack.targetBaseId);
    if (!targetBase) {
      stopAutoAttack();
      return;
    }
    state.autoAttack.targetBaseId = targetBase.id;
    forceDispatch = true;
    updateAutoAttackButton();
  } else {
    updateAutoAttackButton();
  }

  const now = performance.now();
  if (!forceDispatch && now - state.autoAttack.lastDispatchAt < 5000) return;
  state.autoAttack.lastDispatchAt = now;

  const soldierIds = [];
  for (const [id, rs] of state.renderSoldiers.entries()) {
    if (rs.factionId === state.myFactionId && rs.stateCode !== 3) {
      soldierIds.push(id);
    }
  }
  if (soldierIds.length > 0) {
    sendWs({
      type: 'ISSUE_COMMAND',
      factionId: state.myFactionId,
      soldierIds,
      target: { type: 'BASE', baseId: targetBase.id },
    });
    state.orderPulses.push({
      x: targetBase.x,
      y: targetBase.y,
      radius: 10,
      maxRadius: (targetBase.effectiveRadius || 28) + 22,
      color: myFaction.color,
      alpha: 0.75,
    });
  }
}

autoAttackBtn?.addEventListener('click', () => {
  if (state.autoAttack.enabled) {
    stopAutoAttack();
    showToast('已停止自動攻擊');
    return;
  }
  if (!state.snapshot || state.snapshot.phase !== 'PLAYING' || state.snapshot.gameOver) {
    showToast('目前無法開啟自動攻擊');
    return;
  }
  const myFaction = state.factionMap.get(state.myFactionId);
  if (!myFaction || myFaction.eliminated) {
    showToast('目前無法開啟自動攻擊');
    return;
  }
  const target = pickRandomEnemyBase(null);
  if (!target) {
    showToast('目前沒有可攻擊的敵方據點');
    return;
  }
  state.autoAttack.enabled = true;
  state.autoAttack.targetBaseId = target.id;
  state.autoAttack.lastDispatchAt = 0;
  updateAutoAttackButton();
  runAutoAttackTick(true);
  showToast(`自動攻擊已開啟，隨機鎖定敵方 ${target.ownerId} 據點`);
});

document.getElementById('btn-fit-map').addEventListener('click', () => {
  fitMapToScreen();
});

document.getElementById('btn-zoom-in').addEventListener('click', () => {
  const vp = syncCanvasViewport();
  zoomAtScreenPoint(1.22, vp.left + vp.width / 2, vp.top + vp.height / 2);
});

document.getElementById('btn-zoom-out').addEventListener('click', () => {
  const vp = syncCanvasViewport();
  zoomAtScreenPoint(1 / 1.22, vp.left + vp.width / 2, vp.top + vp.height / 2);
});

const toggleMinimapBtn = document.getElementById('btn-toggle-minimap');
toggleMinimapBtn?.addEventListener('click', () => {
  state.minimapCollapsed = !state.minimapCollapsed;
  document.getElementById('minimap-wrap')?.classList.toggle('hidden', state.minimapCollapsed);
  toggleMinimapBtn.classList.toggle('active', !state.minimapCollapsed);
});

document.getElementById('btn-copy-reconnect').addEventListener('click', async () => {
  if (!state.roomId || !state.myFactionId || !state.reconnectToken) return;
  const fullCode = `${state.roomId}:${state.myFactionId}:${state.reconnectToken}`;
  try {
    await navigator.clipboard.writeText(fullCode);
    showToast('已複製本人專屬重連碼');
  } catch {
    showToast(`重連碼：${fullCode}`, 4500);
  }
});

document.getElementById('btn-sim-disconnect').addEventListener('click', () => {
  sendWs({ type: 'SIMULATE_DISCONNECT' });
});

function requestRematch() {
  if (localHost.active && localHost.lastPayload) {
    localHost.start(localHost.lastPayload);
    return;
  }
  sendWs({ type: 'REMATCH_ROOM' });
}

document.getElementById('btn-banner-rematch')?.addEventListener('click', () => {
  requestRematch();
});

document.getElementById('btn-reopen-results')?.addEventListener('click', () => {
  if (!state.snapshot?.gameOver) return;
  state.modalDismissedForGameOver = false;
  ingestSnapshot(state.snapshot, false);
});

document.getElementById('btn-banner-exit')?.addEventListener('click', () => {
  returnToMainMenu(true);
});

// Sandbox Toolbar Actions
document.getElementById('btn-sb-toggle-ai').addEventListener('click', () => {
  sendWs({ type: 'SANDBOX_TOGGLE_AI', factionId: state.myFactionId });
});

document.getElementById('btn-sb-freeze').addEventListener('click', () => {
  const f = state.factionMap.get(state.myFactionId);
  if (!f) return;
  if (f.online) {
    sendWs({ type: 'SIMULATE_DISCONNECT', factionId: state.myFactionId });
  } else {
    const tok = state.sandboxTokens[state.myFactionId];
    sendWs({
      type: 'SANDBOX_RECONNECT',
      factionId: state.myFactionId,
      reconnectToken: tok,
    });
  }
});

document.getElementById('btn-sb-drop-mode')?.addEventListener('click', () => {
  state.sandboxDropActive = !state.sandboxDropActive;
  if (state.sandboxDropActive) {
    state.sandboxClearActive = false;
    state.panToolActive = false;
    document.getElementById('btn-toggle-pan')?.classList.remove('active');
  }
  updateHud();
});

document.getElementById('btn-sb-drop-unit')?.addEventListener('click', () => {
  state.sandboxDropArcher = !state.sandboxDropArcher;
  updateHud();
});

document.getElementById('btn-sb-clear-mode')?.addEventListener('click', () => {
  state.sandboxClearActive = !state.sandboxClearActive;
  if (state.sandboxClearActive) {
    state.sandboxDropActive = false;
    state.panToolActive = false;
    document.getElementById('btn-toggle-pan')?.classList.remove('active');
  }
  updateHud();
});

function initPwaInstall() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const btn = document.getElementById('btn-install-app');
  if (!btn) return;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone) {
    btn.classList.add('hidden');
    return;
  }

  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    btn.classList.add('hidden');
    showToast('已成功將圓點戰略加入桌面');
  });

  btn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice.catch(() => null);
      if (choice && choice.outcome === 'accepted') {
        deferredPrompt = null;
      }
      return;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    showModal({
      title: '將圓點戰略加入桌面（App）',
      description: isIos
        ? '請點擊瀏覽器底部的「分享」圖示（方框向上箭頭），接著選擇「加入主畫面」，即可像原生 App 一樣全螢幕開啟遊戲。'
        : '請點擊瀏覽器右上角選單（⋮ 或 ⋯），選擇「安裝應用程式」或「加到主畫面」，即可直接從桌面開啟。',
      buttons: [{ label: '知道了', primary: true, onClick: () => hideModal() }],
    });
  });
}

function renderMatchCardsModal() {
  const ov = document.getElementById('match-cards-overlay');
  const content = document.getElementById('match-cards-content');
  if (!ov || !content || ov.classList.contains('hidden')) return;

  const snap = state.snapshot;
  const counts = new Map();
  if (snap && Array.isArray(snap.factions)) {
    for (const f of snap.factions) {
      if (!f.draftReady || !Array.isArray(f.cards)) continue;
      for (const cid of f.cards) {
        counts.set(cid, (counts.get(cid) || 0) + 1);
      }
    }
  }

  if (counts.size === 0) {
    content.innerHTML = '<p class="stats-empty">尚無玩家完成選卡。</p>';
    return;
  }

  const rows = Array.from(counts.entries())
    .map(([id, n]) => ({ id, name: CARD_BY_ID[id]?.name || id, n }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'zh-Hant'))
    .map(
      (item) =>
        `<tr><td>${item.name.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}</td><td class="num"><strong>${item.n}</strong></td></tr>`
    )
    .join('');

  content.innerHTML = `<div class="rules-table-wrap"><table class="rules-table">
    <thead><tr><th>卡牌名稱</th><th class="num">被選數量</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function initMatchCardsUi() {
  const ov = document.getElementById('match-cards-overlay');
  if (!ov) return;
  const open = () => {
    ov.classList.remove('hidden');
    renderMatchCardsModal();
  };
  const close = () => ov.classList.add('hidden');
  document.getElementById('btn-open-match-cards-hud')?.addEventListener('click', open);
  document.getElementById('btn-close-match-cards')?.addEventListener('click', close);
  ov.addEventListener('click', (e) => {
    if (e.target === ov) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !ov.classList.contains('hidden')) close();
  });
}

// Initialize
refreshSavedBanner();
initRulesUi();
initGlobalStatsUi();
initMatchCardsUi();
initPwaInstall();
initGoogleAuth();
requestAnimationFrame(renderLoop);
