import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { AIController } from '../shared/ai.js';
import { GAME_CONFIG, getFactionColor, indexToFactionCode } from '../shared/config.js';
import { GameEngine } from '../shared/engine.js';
import { statsStore } from './stats.js';
import { userStore } from './users.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const SHARED_DIR = path.join(ROOT_DIR, 'shared');

const PORT = Number(process.env.PORT) || 3000;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const ENABLE_DEBUG_API = process.env.ENABLE_DEBUG_API !== 'false';
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 200;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ALLOW_DEV_GOOGLE_LOGIN = process.env.ALLOW_DEV_GOOGLE_LOGIN !== 'false' && !GOOGLE_CLIENT_ID;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// ---------------------------------------------------------------------------
// Google Account Session & Active Match Auto-Recovery Registry
// ---------------------------------------------------------------------------
const userActiveMatches = new Map(); // googleSub -> { roomId, factionId, reconnectToken }

function isUserOnline(userId) {
  if (!userId) return false;
  for (const conn of connections.values()) {
    if (conn.userId === userId && conn.isOpen()) return true;
  }
  return false;
}

function sendToUser(userId, payload) {
  if (!userId) return 0;
  let sent = 0;
  for (const conn of connections.values()) {
    if (conn.userId === userId && conn.isOpen()) {
      conn.send(payload);
      sent++;
    }
  }
  return sent;
}

function pushSocialStateToUser(userId) {
  if (!userId) return;
  const social = userStore.getSocialState(userId, isUserOnline);
  if (social) sendToUser(userId, { type: 'SOCIAL_UPDATED', social });
}

function signSessionToken(user) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.sub,
      name: user.name,
      email: user.email,
      picture: user.picture || '',
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.sub || (data.exp && Date.now() > data.exp)) return null;
    return data;
  } catch {
    return null;
  }
}

async function verifyGoogleIdToken(idToken) {
  if (!GOOGLE_CLIENT_ID || !idToken) return null;
  const resp = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
  );
  if (!resp.ok) return null;
  const info = await resp.json();
  if (info.aud !== GOOGLE_CLIENT_ID || !info.sub) return null;
  return {
    sub: String(info.sub),
    name: String(info.name || info.email || 'Google 玩家'),
    email: String(info.email || ''),
    picture: String(info.picture || ''),
  };
}

function getActiveMatchForUser(userId) {
  if (!userId) return null;
  const rec = userActiveMatches.get(userId);
  if (!rec) return null;
  const room = rooms.get(rec.roomId);
  if (!room || room.status === 'FINISHED') {
    userActiveMatches.delete(userId);
    return null;
  }
  if (room.engine) {
    const faction = room.engine.factions.get(rec.factionId);
    if (!faction || faction.eliminated) {
      return { ...rec, eliminated: true };
    }
  }
  return { ...rec, eliminated: false, status: room.status };
}

function bindUserToSlot(userId, room, slot) {
  if (!userId || !room || !slot || room.mode === 'SANDBOX') return;
  slot.userId = userId;
  slot.displayName = userStore.getDisplayName(userId);
  userActiveMatches.set(userId, {
    roomId: room.id,
    factionId: slot.factionId,
    reconnectToken: slot.token,
  });
}

function clearUserActiveMatchIfMatches(userId, roomId) {
  if (!userId) return;
  const cur = userActiveMatches.get(userId);
  if (cur && (!roomId || cur.roomId === roomId)) {
    userActiveMatches.delete(userId);
  }
}

// ---------------------------------------------------------------------------
// Unified Client Connection (Supports both HTTP SSE+RPC through proxies & WebSocket)
// ---------------------------------------------------------------------------
const connections = new Map(); // clientId -> ClientConnection

class ClientConnection {
  constructor(id) {
    this.id = id;
    this.userId = null;
    this.roomId = null;
    this.factionId = null;
    this.ws = null;
    this.sseRes = null;
    this.outbox = [];
    this.disconnectTimer = null;
    this.lastSeenAt = Date.now();
  }

  isOpen() {
    if (this.ws && this.ws.readyState === 1) return true;
    if (this.sseRes && !this.sseRes.writableEnded && !this.sseRes.destroyed) return true;
    return false;
  }

  attachSse(res) {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.sseRes && this.sseRes !== res && !this.sseRes.writableEnded) {
      try {
        this.sseRes.end();
      } catch {
        // ignore
      }
    }
    this.sseRes = res;
    this.lastSeenAt = Date.now();
    this.flushOutbox();
  }

  attachWs(ws) {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    this.ws = ws;
    this.lastSeenAt = Date.now();
    this.flushOutbox();
  }

  sendRawString(jsonStr, isSnapshot = false) {
    if (this.ws && this.ws.readyState === 1) {
      if (isSnapshot && this.ws.bufferedAmount > 128 * 1024) {
        return false;
      }
      this.ws.send(jsonStr);
      return true;
    }
    if (this.sseRes && !this.sseRes.writableEnded && !this.sseRes.destroyed) {
      if (isSnapshot && this.sseRes.writableLength > 128 * 1024) {
        return false;
      }
      this.sseRes.write(`data: ${jsonStr}\n\n`);
      return true;
    }
    // Buffer briefly in case POST /api/rpc arrived right before EventSource stream opened
    if (!isSnapshot && this.outbox.length < 32) {
      this.outbox.push(jsonStr);
    }
    return false;
  }

  send(payload) {
    this.sendRawString(JSON.stringify(payload));
  }

  flushOutbox() {
    if (!this.isOpen() || this.outbox.length === 0) return;
    const queued = this.outbox.splice(0, this.outbox.length);
    for (const raw of queued) {
      this.sendRawString(raw);
    }
  }
}

function getOrCreateConnection(clientId) {
  let conn = connections.get(clientId);
  if (!conn) {
    conn = new ClientConnection(clientId);
    connections.set(clientId, conn);
  }
  conn.lastSeenAt = Date.now();
  return conn;
}

// ---------------------------------------------------------------------------
// Room Registry
// ---------------------------------------------------------------------------
const rooms = new Map(); // roomId -> Room

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars[crypto.randomInt(0, chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function generateToken(factionId) {
  return `${factionId}_${crypto.randomBytes(9).toString('hex')}`;
}

class Room {
  constructor({ id, mode, maxPlayers, aiFill, seed, startingSoldiers }) {
    this.id = id;
    this.mode = mode; // 'SINGLE_AI' | 'MULTIPLAYER' | 'SANDBOX'
    this.maxPlayers = Math.max(2, Math.min(40, Number(maxPlayers) || 4));
    this.aiFill = aiFill !== undefined ? Boolean(aiFill) : mode === 'SINGLE_AI';
    this.seed = seed !== undefined ? Number(seed) : crypto.randomInt(1, 0x7fffffff);
    this.startingSoldiers = Number(startingSoldiers) || 6;

    this.status = 'LOBBY'; // 'LOBBY' | 'PLAYING' | 'FINISHED'
    this.hostFactionId = 'A';
    this.createdAt = Date.now();
    this.lastActiveAt = Date.now();
    this.lastSoldierState = new Map();
    this.snapCounter = 0;
    this.forceFullSnapshot = true;

    this.slots = []; // Array of { factionId, index, color, isAI, token, conn, connected }
    for (let i = 0; i < this.maxPlayers; i++) {
      const factionId = indexToFactionCode(i);
      this.slots.push({
        factionId,
        index: i,
        color: getFactionColor(i),
        isAI: mode === 'SINGLE_AI' ? i > 0 : false,
        token: generateToken(factionId),
        conn: null,
        connected: false,
      });
    }

    this.engine = null;
    this.aiController = null;
    this.simInterval = null;
    this.snapInterval = null;
  }

  getLobbyState() {
    return {
      roomId: this.id,
      mode: this.mode,
      status: this.status,
      maxPlayers: this.maxPlayers,
      aiFill: this.aiFill,
      hostFactionId: this.hostFactionId,
      waitingInBattleCount: this.slots.filter((s) => s.connected && !s.inLobby).length,
      slots: this.slots.map((s) => ({
        factionId: s.factionId,
        index: s.index,
        color: s.color,
        isAI: s.isAI,
        connected: s.connected,
        inLobby: Boolean(s.inLobby),
        userId: s.userId || null,
        displayName: s.isAI
          ? 'AI'
          : s.userId
            ? userStore.getDisplayName(s.userId)
            : s.connected
              ? '訪客'
              : '',
      })),
    };
  }

  broadcast(msgObj, isSnapshot = false) {
    const raw = JSON.stringify(msgObj);
    const recipients = new Set();
    for (const slot of this.slots) {
      if (slot.conn) {
        recipients.add(slot.conn);
      }
    }
    for (const conn of recipients) {
      const sent = conn.sendRawString(raw, isSnapshot);
      if (isSnapshot && !sent) {
        this.forceFullSnapshot = true;
      }
    }
  }

  getDeltaSnapshotPayload() {
    const isFull = this.forceFullSnapshot || this.snapCounter % 45 === 0;
    this.snapCounter++;
    if (isFull) this.forceFullSnapshot = false;
    return {
      type: 'SNAPSHOT',
      snapshot: this.engine.getDeltaSnapshot(this.lastSoldierState, isFull),
    };
  }

  startMatch() {
    if (this.status !== 'LOBBY') return;

    let activeSlots;
    if (this.mode === 'MULTIPLAYER' && !this.aiFill) {
      activeSlots = this.slots.filter((s) => s.connected);
      if (activeSlots.length < 2 && this.slots.length >= 2) {
        const second = this.slots.find((s) => !s.connected);
        if (second) {
          second.isAI = true;
          activeSlots.push(second);
        }
      }
    } else {
      for (const s of this.slots) {
        if (!s.connected && this.mode !== 'SANDBOX') {
          s.isAI = true;
        }
      }
      activeSlots = this.slots;
    }

    this.slots = activeSlots.map((s, idx) => {
      const factionId = indexToFactionCode(idx);
      const updated = {
        ...s,
        factionId,
        index: idx,
        color: getFactionColor(idx),
        inLobby: false,
      };
      if (updated.userId && this.mode !== 'SANDBOX') {
        userActiveMatches.set(updated.userId, {
          roomId: this.id,
          factionId: updated.factionId,
          reconnectToken: updated.token,
        });
      }
      return updated;
    });

    const playerDefs = this.slots.map((s) => ({
      id: s.factionId,
      color: s.color,
      isAI: s.isAI,
      userId: s.isAI ? null : s.userId || null,
      displayName: s.isAI
        ? 'AI'
        : s.userId
          ? userStore.getDisplayName(s.userId)
          : '訪客',
      online: s.isAI || s.connected || this.mode === 'SANDBOX',
      reconnectToken: s.token,
    }));

    this.engine = new GameEngine({
      seed: this.seed,
      players: playerDefs,
      enableCards: true,
      draftTimeLimit: this.mode === 'SANDBOX' ? null : GAME_CONFIG.DRAFT_TIME_LIMIT,
    });
    this.aiController = new AIController(this.engine);
    this.status = 'PLAYING';
    let lastBroadcastDraftSec = this.engine.draftRemaining;

    const notified = new Set();
    for (const s of this.slots) {
      if (s.conn && !notified.has(s.conn)) {
        notified.add(s.conn);
        s.conn.roomId = this.id;
        if (this.mode !== 'SANDBOX') {
          s.conn.factionId = s.factionId;
        }
        s.conn.send({
          type: 'MATCH_STARTED',
          roomId: this.id,
          mode: this.mode,
          factionId: s.conn.factionId || 'A',
          reconnectToken: s.token,
          sandboxTokens:
            this.mode === 'SANDBOX'
              ? Object.fromEntries(this.slots.map((sl) => [sl.factionId, sl.token]))
              : undefined,
          snapshot: this.engine.getSnapshot(),
        });
      }
    }

    const dt = 1 / GAME_CONFIG.TICK_RATE;
    this.simInterval = setInterval(() => {
      if (!this.engine || this.engine.gameOver) {
        if (this.engine?.gameOver && this.status === 'PLAYING') {
          this.status = 'FINISHED';
          for (const sl of this.slots) {
            if (sl.userId) clearUserActiveMatchIfMatches(sl.userId, this.id);
          }
          if (this.mode === 'MULTIPLAYER') {
            const summary = this.engine.getMatchSummary();
            const humanIds = new Set(this.slots.filter((sl) => !sl.isAI).map((sl) => sl.factionId));
            statsStore.record(summary, humanIds);
            const factionToSub = new Map(
              this.slots.filter((sl) => !sl.isAI && sl.userId).map((sl) => [sl.factionId, sl.userId])
            );
            if (userStore.recordPvpMatch(summary, factionToSub)) {
              for (const sub of factionToSub.values()) {
                pushSocialStateToUser(sub);
              }
            }
          }
          this.broadcast({
            type: 'SNAPSHOT',
            snapshot: this.engine.getSnapshot(),
          });
          this.stopLoops();
        }
        return;
      }
      if (this.engine.phase === 'CARD_DRAFT') {
        const transitioned = this.engine.stepDraftTimer(dt);
        const curSec =
          this.engine.draftRemaining !== null ? Math.ceil(this.engine.draftRemaining) : null;
        if (transitioned || (curSec !== null && curSec !== lastBroadcastDraftSec)) {
          lastBroadcastDraftSec = curSec;
          this.broadcast(
            {
              type: 'SNAPSHOT',
              snapshot: this.engine.getSnapshot(),
            },
            true
          );
        }
      } else if (this.engine.phase === 'PLAYING') {
        this.aiController.update(dt);
        this.engine.step(dt);
      }
    }, Math.round(1000 / GAME_CONFIG.TICK_RATE));

    this.snapInterval = setInterval(() => {
      if (!this.engine || this.engine.phase === 'CARD_DRAFT') return;
      this.broadcast(this.getDeltaSnapshotPayload(), true);
    }, Math.round(1000 / GAME_CONFIG.SNAPSHOT_RATE));
  }

  resetToLobby(initiatorConn = null) {
    this.stopLoops();
    this.engine = null;
    this.aiController = null;
    this.lastSoldierState.clear();
    this.snapCounter = 0;
    this.forceFullSnapshot = true;
    this.status = 'LOBBY';
    this.seed = crypto.randomInt(1, 0x7fffffff);
    this.lastActiveAt = Date.now();

    const prevHostConn = this.slots.find((s) => s.factionId === this.hostFactionId)?.conn || null;
    const connectedHumans = this.slots.filter((s) => !s.isAI && s.conn && s.conn.isOpen());
    const totalSlots = Math.max(this.maxPlayers, connectedHumans.length);
    const nextSlots = [];

    for (let i = 0; i < totalSlots; i++) {
      const factionId = indexToFactionCode(i);
      const token = generateToken(factionId);
      const human = connectedHumans[i] || null;
      if (human) {
        human.conn.roomId = this.id;
        human.conn.factionId = factionId;
        nextSlots.push({
          factionId,
          index: i,
          color: getFactionColor(i),
          isAI: false,
          token,
          conn: human.conn,
          connected: true,
          inLobby: initiatorConn ? human.conn === initiatorConn : true,
          userId: human.userId || human.conn.userId || null,
        });
      } else {
        nextSlots.push({
          factionId,
          index: i,
          color: getFactionColor(i),
          isAI: false,
          token,
          conn: null,
          connected: false,
          inLobby: false,
          userId: null,
        });
      }
    }

    this.slots = nextSlots;
    const hostSlot =
      (prevHostConn && this.slots.find((s) => s.conn === prevHostConn)) ||
      this.slots.find((s) => s.connected) ||
      this.slots[0];
    this.hostFactionId = hostSlot ? hostSlot.factionId : 'A';
  }

  /**
   * Immediately closes an unfinished match (all humans left). The room is removed, so nobody can re-enter.
   * No statistics are recorded for matches that were abandoned.
   */
  endNow() {
    if (this.status === 'FINISHED') return;
    this.status = 'FINISHED';
    for (const sl of this.slots) {
      if (sl.userId) clearUserActiveMatchIfMatches(sl.userId, this.id);
    }
    this.destroy();
    rooms.delete(this.id);
  }

  stopLoops() {
    if (this.simInterval) {
      clearInterval(this.simInterval);
      this.simInterval = null;
    }
    if (this.snapInterval) {
      clearInterval(this.snapInterval);
      this.snapInterval = null;
    }
  }

  destroy() {
    this.stopLoops();
  }
}

// Heartbeat for SSE streams & periodic cleanup of stale rooms/connections
setInterval(() => {
  const now = Date.now();
  for (const [cid, conn] of connections.entries()) {
    if (conn.sseRes && !conn.sseRes.writableEnded && !conn.sseRes.destroyed) {
      conn.sseRes.write(': ping\n\n');
    } else if (!conn.isOpen() && !conn.roomId && now - conn.lastSeenAt > 5 * 60 * 1000) {
      connections.delete(cid);
    }
  }

  for (const [id, room] of rooms.entries()) {
    const anyConnected = room.slots.some((s) => s.conn && s.conn.isOpen());
    if (!anyConnected && now - room.lastActiveAt > 45 * 60 * 1000) {
      room.destroy();
      rooms.delete(id);
    }
  }
}, 15 * 1000);

// ---------------------------------------------------------------------------
// Authoritative Protocol Handler
// ---------------------------------------------------------------------------
function detachConnectionFromCurrentRoom(conn, triggerFreeze = true) {
  if (!conn.roomId) return;
  const room = rooms.get(conn.roomId);
  conn.roomId = null;
  const factionId = conn.factionId;
  conn.factionId = null;

  if (!room) return;
  room.lastActiveAt = Date.now();

  if (room.mode === 'SANDBOX') {
    for (const s of room.slots) {
      if (s.conn === conn) {
        s.conn = null;
        s.connected = false;
      }
    }
    room.destroy();
    rooms.delete(room.id);
    return;
  }

  const slot = room.slots.find((s) => s.factionId === factionId && s.conn === conn);
  if (!slot) return;

  slot.conn = null;
  slot.connected = false;
  slot.inLobby = false;

  if (room.status === 'FINISHED') {
    if (!room.slots.some((s) => !s.isAI && s.conn)) {
      room.destroy();
      rooms.delete(room.id);
    } else if (room.hostFactionId === factionId) {
      const nextHost = room.slots.find((s) => !s.isAI && s.conn);
      if (nextHost) room.hostFactionId = nextHost.factionId;
    }
    return;
  }

  if (room.status === 'LOBBY') {
    const anyHumanLeft = room.slots.some((s) => s.connected);
    if (!anyHumanLeft) {
      room.destroy();
      rooms.delete(room.id);
    } else {
      if (room.hostFactionId === factionId) {
        const nextHost = room.slots.find((s) => s.connected);
        if (nextHost) room.hostFactionId = nextHost.factionId;
      }
      room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
    }
  } else if (room.status === 'PLAYING' && room.engine && triggerFreeze) {
    room.engine.setFactionOffline(factionId);
    // Server-authoritative rule: once every human has left, the match ends immediately (no re-entry).
    const humanStillHere = room.slots.some((s) => !s.isAI && s.conn);
    if (!humanStillHere) {
      room.endNow();
      return;
    }
    room.broadcast({
      type: 'SNAPSHOT',
      snapshot: room.engine.getSnapshot(),
    });
  }
}

function handleClientMessage(conn, msg) {
  if (!msg || typeof msg !== 'object') return;
  conn.lastSeenAt = Date.now();
  if (msg.sessionToken) {
    const verified = verifySessionToken(msg.sessionToken);
    if (verified) conn.userId = verified.sub;
  }

  switch (msg.type) {
    case 'CREATE_ROOM': {
      if (rooms.size >= MAX_ROOMS) {
        conn.send({ type: 'ERROR', message: '伺服器房間數量已達上限，請稍後再試。' });
        return;
      }
      detachConnectionFromCurrentRoom(conn, false);
      const mode = ['SINGLE_AI', 'MULTIPLAYER', 'SANDBOX'].includes(msg.mode)
        ? msg.mode
        : 'SINGLE_AI';
      const maxPlayers = Math.max(2, Math.min(40, Number(msg.maxPlayers) || 4));
      const roomId = generateRoomCode();
      const room = new Room({
        id: roomId,
        mode,
        maxPlayers,
        aiFill: msg.aiFill,
        startingSoldiers: msg.startingSoldiers ?? 6,
      });

      if (mode === 'SANDBOX') {
        const sandboxAi = Boolean(msg.sandboxAi);
        for (let i = 0; i < room.slots.length; i++) {
          room.slots[i].conn = conn;
          room.slots[i].connected = true;
          room.slots[i].isAI = sandboxAi && i > 0;
        }
        conn.roomId = room.id;
        conn.factionId = 'A';
        rooms.set(room.id, room);
        room.startMatch();
      } else if (mode === 'SINGLE_AI') {
        const humanSlot = room.slots[0];
        humanSlot.conn = conn;
        humanSlot.connected = true;
        humanSlot.isAI = false;
        conn.roomId = room.id;
        conn.factionId = humanSlot.factionId;
        bindUserToSlot(conn.userId, room, humanSlot);
        rooms.set(room.id, room);
        room.startMatch();
      } else {
        const hostSlot = room.slots[0];
        hostSlot.conn = conn;
        hostSlot.connected = true;
        hostSlot.isAI = false;
        hostSlot.inLobby = true;
        conn.roomId = room.id;
        conn.factionId = hostSlot.factionId;
        bindUserToSlot(conn.userId, room, hostSlot);
        rooms.set(room.id, room);

        conn.send({
          type: 'ROOM_JOINED',
          roomId: room.id,
          factionId: hostSlot.factionId,
          reconnectToken: hostSlot.token,
          lobby: room.getLobbyState(),
        });
      }
      break;
    }

    case 'JOIN_ROOM': {
      const code = String(msg.roomId || '')
        .trim()
        .toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        conn.send({ type: 'ERROR', message: '找不到該房間代碼，請確認是否輸入正確。' });
        return;
      }
      if (room.status !== 'LOBBY') {
        conn.send({
          type: 'ERROR',
          message: '該房間對戰已經開始。若你是原對局玩家斷線，請使用「重新連線」回到對局。',
        });
        return;
      }
      const openSlot = room.slots.find((s) => !s.connected && !s.isAI);
      if (!openSlot) {
        conn.send({ type: 'ERROR', message: '房間人數已滿。' });
        return;
      }

      detachConnectionFromCurrentRoom(conn, false);
      openSlot.conn = conn;
      openSlot.connected = true;
      openSlot.isAI = false;
      openSlot.inLobby = true;
      conn.roomId = room.id;
      conn.factionId = openSlot.factionId;
      bindUserToSlot(conn.userId, room, openSlot);
      room.lastActiveAt = Date.now();

      conn.send({
        type: 'ROOM_JOINED',
        roomId: room.id,
        factionId: openSlot.factionId,
        reconnectToken: openSlot.token,
        lobby: room.getLobbyState(),
      });
      room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
      break;
    }

    case 'TOGGLE_LOBBY_AI': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'LOBBY' || conn.factionId !== room.hostFactionId) return;
      room.aiFill = Boolean(msg.aiFill);
      room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
      break;
    }

    case 'START_ROOM': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'LOBBY') return;
      if (conn.factionId !== room.hostFactionId) {
        conn.send({ type: 'ERROR', message: '只有房主可以開始對局。' });
        return;
      }
      const stillInBattle = room.slots.filter((s) => s.connected && !s.inLobby);
      if (stillInBattle.length > 0) {
        conn.send({
          type: 'ERROR',
          message: `尚有 ${stillInBattle.length} 位玩家未離開原本的對戰頁面，請等全員回到房間大廳後再開始。`,
        });
        return;
      }
      const connectedHumans = room.slots.filter((s) => s.connected).length;
      if (!room.aiFill && connectedHumans < 2) {
        conn.send({
          type: 'ERROR',
          message: '目前僅 1 位玩家，請等待其他玩家加入，或勾選「空位由電腦 AI 補齊」。',
        });
        return;
      }
      room.startMatch();
      break;
    }

    case 'REMATCH_ROOM': {
      const room = rooms.get(conn.roomId);
      if (!room) {
        conn.send({ type: 'ERROR', message: '房間已關閉，請重新建立房間。' });
        return;
      }
      if (room.status === 'FINISHED') {
        room.resetToLobby(conn);
        const lobby = room.getLobbyState();
        const mySlot = room.slots.find((s) => s.conn === conn);
        if (mySlot) {
          conn.send({
            type: 'ROOM_JOINED',
            roomId: room.id,
            factionId: mySlot.factionId,
            reconnectToken: mySlot.token,
            lobby,
          });
        }
        const starterName = conn.userId ? userStore.getDisplayName(conn.userId) : '房內玩家';
        for (const s of room.slots) {
          if (s.conn && s.conn !== conn && s.conn.isOpen()) {
            s.conn.send({
              type: 'REMATCH_AVAILABLE',
              roomId: room.id,
              factionId: s.factionId,
              reconnectToken: s.token,
              lobby,
              starterName,
            });
          }
        }
      } else if (room.status === 'LOBBY') {
        const mySlot = room.slots.find((s) => s.conn === conn);
        if (mySlot) {
          mySlot.inLobby = true;
          conn.send({
            type: 'ROOM_JOINED',
            roomId: room.id,
            factionId: mySlot.factionId,
            reconnectToken: mySlot.token,
            lobby: room.getLobbyState(),
          });
          room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
        }
      }
      break;
    }

    case 'RECONNECT_ROOM': {
      const code = String(msg.roomId || '')
        .trim()
        .toUpperCase();
      const factionId = String(msg.factionId || '')
        .trim()
        .toUpperCase();
      const token = String(msg.reconnectToken || '').trim();

      const room = rooms.get(code);
      if (!room || !room.engine || room.status === 'FINISHED') {
        clearUserActiveMatchIfMatches(conn.userId, code);
        conn.send({
          type: 'RECONNECT_FAILED',
          reason: 'NOT_FOUND',
          message: '該對局已結束或不存在。',
        });
        return;
      }

      const slot = room.slots.find((s) => s.factionId === factionId);
      if (!slot || slot.token !== token) {
        conn.send({
          type: 'RECONNECT_FAILED',
          reason: 'UNAUTHORIZED',
          message: '重連驗證失敗：只有該勢力本人能解除離線凍結。',
        });
        return;
      }

      const result = room.engine.reconnectFaction(factionId, token);
      if (!result.ok) {
        if (result.reason === 'ELIMINATED') {
          clearUserActiveMatchIfMatches(conn.userId, code);
          if (slot.userId) clearUserActiveMatchIfMatches(slot.userId, code);
          conn.send({
            type: 'ELIMINATED_OFFLINE',
            factionId,
            message: `你的陣營（${factionId}）在離線期間已失去所有據點並被淘汰。`,
          });
          return;
        }
        conn.send({
          type: 'RECONNECT_FAILED',
          reason: result.reason,
          message: '無法恢復連線。',
        });
        return;
      }

      detachConnectionFromCurrentRoom(conn, false);
      if (slot.conn && slot.conn !== conn) {
        slot.conn.roomId = null;
        slot.conn.factionId = null;
        slot.conn.send({ type: 'REPLACED_BY_RECONNECT' });
      }

      slot.conn = conn;
      slot.connected = true;
      conn.roomId = room.id;
      conn.factionId = factionId;
      bindUserToSlot(conn.userId, room, slot);
      room.lastActiveAt = Date.now();

      conn.send({
        type: 'RECONNECT_SUCCESS',
        roomId: room.id,
        mode: room.mode,
        factionId,
        reconnectToken: token,
        snapshot: room.engine.getSnapshot(),
      });
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'UPDATE_CARD_DRAFT_PARTIAL': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'PLAYING' || !room.engine) return;
      const actingFaction =
        room.mode === 'SANDBOX' && msg.factionId ? String(msg.factionId) : conn.factionId;
      if (!actingFaction) return;
      room.engine.updateDraftPartial(actingFaction, msg.cardIds);
      break;
    }

    case 'SUBMIT_CARD_DRAFT': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'PLAYING' || !room.engine) return;
      room.lastActiveAt = Date.now();
      const actingFaction =
        room.mode === 'SANDBOX' && msg.factionId ? String(msg.factionId) : conn.factionId;
      if (!actingFaction) return;

      const res = room.engine.submitCardDraft(actingFaction, msg.cardIds);
      if (!res.ok) {
        conn.send({ type: 'ERROR', message: '請恰好選擇 3 張卡牌。' });
        return;
      }
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'SANDBOX_AUTO_DRAFT': {
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'SANDBOX' || !room.engine) return;
      for (const f of room.engine.factions.values()) {
        if (!f.draftReady) {
          room.engine.autoPickDraftForFaction(f.id);
        }
      }
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'ISSUE_COMMAND': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'PLAYING' || !room.engine) return;
      room.lastActiveAt = Date.now();

      const actingFaction =
        room.mode === 'SANDBOX' && msg.factionId ? String(msg.factionId) : conn.factionId;
      if (!actingFaction) return;

      room.engine.issueCommand(actingFaction, msg.soldierIds, msg.target);
      break;
    }

    case 'SIMULATE_DISCONNECT': {
      const room = rooms.get(conn.roomId);
      if (!room || room.status !== 'PLAYING' || !room.engine) return;
      const targetFaction =
        room.mode === 'SANDBOX' && msg.factionId ? String(msg.factionId) : conn.factionId;
      if (!targetFaction) return;

      room.engine.setFactionOffline(targetFaction);
      if (room.mode !== 'SANDBOX') {
        const slot = room.slots.find((s) => s.factionId === targetFaction);
        if (slot) {
          slot.conn = null;
          slot.connected = false;
        }
        const savedRoomId = room.id;
        conn.roomId = null;
        conn.factionId = null;
        conn.send({
          type: 'DISCONNECTED_SIMULATED',
          roomId: savedRoomId,
          factionId: targetFaction,
        });
      }
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'SANDBOX_RECONNECT': {
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'SANDBOX' || !room.engine) return;
      const targetFaction = String(msg.factionId || '');
      const token = String(msg.reconnectToken || '');
      const res = room.engine.reconnectFaction(targetFaction, token);
      if (!res.ok && res.reason === 'ELIMINATED') {
        conn.send({
          type: 'SANDBOX_NOTICE',
          message: `陣營 ${targetFaction} 已在離線期間被淘汰，無法恢復。`,
        });
      }
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'SANDBOX_TOGGLE_AI': {
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'SANDBOX' || !room.engine) return;
      const f = room.engine.factions.get(String(msg.factionId || ''));
      if (f && !f.eliminated) {
        f.isAI = !f.isAI;
        room.broadcast({
          type: 'SNAPSHOT',
          snapshot: room.engine.getSnapshot(),
        });
      }
      break;
    }

    case 'SANDBOX_DROP_SOLDIERS': {
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'SANDBOX' || !room.engine) return;
      const actingFaction = msg.factionId ? String(msg.factionId) : conn.factionId;
      room.engine.spawnSandboxFormation(
        actingFaction,
        msg.x1,
        msg.y1,
        msg.x2,
        msg.y2,
        Boolean(msg.isArcher)
      );
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'SANDBOX_CLEAR_SOLDIERS': {
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'SANDBOX' || !room.engine) return;
      room.engine.clearSandboxRect(msg.x1, msg.y1, msg.x2, msg.y2);
      room.broadcast({
        type: 'SNAPSHOT',
        snapshot: room.engine.getSnapshot(),
      });
      break;
    }

    case 'LEAVE_ROOM': {
      const room = rooms.get(conn.roomId);
      if (conn.userId) clearUserActiveMatchIfMatches(conn.userId, conn.roomId);
      if (room && room.mode === 'SINGLE_AI') {
        conn.roomId = null;
        conn.factionId = null;
        room.destroy();
        rooms.delete(room.id);
      } else {
        detachConnectionFromCurrentRoom(conn, true);
      }
      break;
    }

    case 'SEND_FRIEND_REQUEST': {
      if (!conn.userId) {
        conn.send({ type: 'ERROR', message: '請先登入帳號才能新增好友。' });
        return;
      }
      const toSub = String(msg.toSub || '').trim();
      const res = userStore.sendFriendRequest(conn.userId, toSub);
      if (!res.ok) {
        conn.send({ type: 'ERROR', message: res.error || '無法發送交友邀請。' });
        return;
      }
      pushSocialStateToUser(conn.userId);
      pushSocialStateToUser(toSub);
      const targetName = userStore.getDisplayName(toSub);
      const fromName = userStore.getDisplayName(conn.userId);
      if (res.autoAccepted) {
        conn.send({ type: 'TOAST', message: `已與 ${targetName} 成為好友` });
        sendToUser(toSub, { type: 'TOAST', message: `已與 ${fromName} 成為好友` });
      } else {
        conn.send({ type: 'TOAST', message: `已對 ${targetName} 送出交友邀請` });
        sendToUser(toSub, { type: 'TOAST', message: `${fromName} 想加你為好友` });
      }
      break;
    }

    case 'ACCEPT_FRIEND_REQUEST': {
      if (!conn.userId) return;
      const fromSub = String(msg.fromSub || '').trim();
      const res = userStore.acceptFriendRequest(conn.userId, fromSub);
      if (!res.ok) {
        conn.send({ type: 'ERROR', message: res.error || '無法接受邀請。' });
        return;
      }
      pushSocialStateToUser(conn.userId);
      pushSocialStateToUser(fromSub);
      sendToUser(fromSub, {
        type: 'TOAST',
        message: `${userStore.getDisplayName(conn.userId)} 已接受你的好友邀請`,
      });
      break;
    }

    case 'DECLINE_FRIEND_REQUEST': {
      if (!conn.userId) return;
      const fromSub = String(msg.fromSub || '').trim();
      userStore.declineFriendRequest(conn.userId, fromSub);
      pushSocialStateToUser(conn.userId);
      pushSocialStateToUser(fromSub);
      break;
    }

    case 'INVITE_FRIEND_TO_ROOM': {
      if (!conn.userId) {
        conn.send({ type: 'ERROR', message: '請先登入帳號才能邀請好友。' });
        return;
      }
      const room = rooms.get(conn.roomId);
      if (!room || room.mode !== 'MULTIPLAYER' || room.status !== 'LOBBY') {
        conn.send({ type: 'ERROR', message: '只能在自訂房間大廳邀請好友。' });
        return;
      }
      const friendSub = String(msg.friendSub || '').trim();
      if (!userStore.areFriends(conn.userId, friendSub)) {
        conn.send({ type: 'ERROR', message: '對方尚未成為你的好友。' });
        return;
      }
      if (room.slots.some((s) => s.connected && s.userId === friendSub)) {
        conn.send({ type: 'ERROR', message: '該好友已經在房間內。' });
        return;
      }
      const friendName = userStore.getDisplayName(friendSub);
      const fromName = userStore.getDisplayName(conn.userId);
      const sent = sendToUser(friendSub, {
        type: 'ROOM_INVITE',
        roomId: room.id,
        fromSub: conn.userId,
        fromName,
      });
      if (sent === 0) {
        conn.send({ type: 'ERROR', message: `${friendName} 目前未在線上。` });
        return;
      }
      conn.send({ type: 'TOAST', message: `已邀請 ${friendName} 加入房間 ${room.id}` });
      break;
    }

    case 'ACCEPT_ROOM_INVITE': {
      if (!conn.userId) {
        conn.send({ type: 'ERROR', message: '請先登入帳號。' });
        return;
      }
      const code = String(msg.roomId || '')
        .trim()
        .toUpperCase();
      const room = rooms.get(code);
      if (!room || room.mode !== 'MULTIPLAYER' || room.status !== 'LOBBY') {
        conn.send({ type: 'ERROR', message: '該房間已經開始對局或不存在。' });
        return;
      }
      if (room.slots.some((s) => s.connected && s.userId === conn.userId)) {
        return;
      }
      detachConnectionFromCurrentRoom(conn, false);

      // Prefer replacing an unoccupied/AI slot; if all slots are occupied by humans, add a new slot (up to 40).
      let targetSlot = room.slots.find((s) => !s.connected);
      if (!targetSlot) {
        if (room.slots.length >= 40) {
          conn.send({ type: 'ERROR', message: '房間已達 40 人上限。' });
          return;
        }
        const idx = room.slots.length;
        const fId = indexToFactionCode(idx);
        targetSlot = {
          factionId: fId,
          index: idx,
          color: getFactionColor(idx),
          isAI: false,
          token: generateToken(fId),
          conn: null,
          connected: false,
          userId: null,
          displayName: '',
        };
        room.slots.push(targetSlot);
        room.maxPlayers = room.slots.length;
      }

      targetSlot.conn = conn;
      targetSlot.connected = true;
      targetSlot.isAI = false;
      targetSlot.inLobby = true;
      conn.roomId = room.id;
      conn.factionId = targetSlot.factionId;
      bindUserToSlot(conn.userId, room, targetSlot);
      room.lastActiveAt = Date.now();

      conn.send({
        type: 'ROOM_JOINED',
        roomId: room.id,
        factionId: targetSlot.factionId,
        reconnectToken: targetSlot.token,
        lobby: room.getLobbyState(),
      });
      room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
      break;
    }

    case 'DECLINE_ROOM_INVITE': {
      if (!conn.userId) return;
      const fromSub = String(msg.fromSub || '').trim();
      const myName = userStore.getDisplayName(conn.userId);
      sendToUser(fromSub, {
        type: 'TOAST',
        message: `${myName} 已拒絕加入房間`,
      });
      break;
    }

    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// HTTP Server (SSE Stream + RPC + Static public/ & shared/ + Debug API)
// ---------------------------------------------------------------------------
function serveStaticFile(res, baseDir, relPath) {
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(baseDir, safePath);
  if (fullPath !== baseDir && !fullPath.startsWith(baseDir + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // Health check endpoint for cloud hosting platforms
  if (pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        uptime: Math.round(process.uptime()),
        rooms: rooms.size,
      })
    );
    return;
  }

  // Google OAuth configuration & session endpoints
  if (pathname === '/api/auth/config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        googleClientId: GOOGLE_CLIENT_ID,
        devLoginEnabled: ALLOW_DEV_GOOGLE_LOGIN,
      })
    );
    return;
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const user = verifySessionToken(token);
    if (!user) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    userStore.ensureUser(user.sub, user.name);
    const activeMatch = getActiveMatchForUser(user.sub);
    if (activeMatch && activeMatch.eliminated) {
      userActiveMatches.delete(user.sub);
    }
    const social = userStore.getSocialState(user.sub, isUserOnline);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        user: {
          sub: user.sub,
          name: social?.name || user.name,
          email: user.email,
          picture: user.picture,
        },
        social,
        activeMatch,
      })
    );
    return;
  }

  if (pathname === '/api/auth/name' && req.method === 'POST') {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const user = verifySessionToken(token);
    if (!user) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 8 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const resName = userStore.setDisplayName(user.sub, parsed.name);
        if (!resName.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(resName));
          return;
        }
        // Update any lobby or active match slots for this user
        for (const room of rooms.values()) {
          let changed = false;
          for (const sl of room.slots) {
            if (sl.userId === user.sub) {
              sl.displayName = resName.name;
              changed = true;
            }
          }
          if (changed && room.status === 'LOBBY') {
            room.broadcast({ type: 'LOBBY_UPDATED', lobby: room.getLobbyState() });
          }
          if (room.engine) {
            for (const f of room.engine.factions.values()) {
              if (f.userId === user.sub) f.displayName = resName.name;
            }
          }
        }
        const social = userStore.getSocialState(user.sub, isUserOnline);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, name: resName.name, social }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      }
    });
    return;
  }

  if (pathname === '/api/auth/google' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) req.destroy();
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        let user = null;
        if (parsed.idToken && GOOGLE_CLIENT_ID) {
          user = await verifyGoogleIdToken(parsed.idToken);
        } else if (parsed.devEmail && ALLOW_DEV_GOOGLE_LOGIN) {
          const email = String(parsed.devEmail).trim().toLowerCase();
          if (email) {
            user = {
              sub: `dev_google_${email}`,
              name: String(parsed.devName || email.split('@')[0] || 'Google 玩家'),
              email,
              picture: '',
            };
          }
        }
        if (!user) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Google 登入驗證失敗' }));
          return;
        }

        const profile = userStore.ensureUser(user.sub, user.name);
        user.name = profile?.name || user.name;
        const sessionToken = signSessionToken(user);
        const activeMatch = getActiveMatchForUser(user.sub);
        if (activeMatch && activeMatch.eliminated) {
          userActiveMatches.delete(user.sub);
        }
        const social = userStore.getSocialState(user.sub, isUserOnline);

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            user,
            sessionToken,
            social,
            activeMatch,
          })
        );
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // 1. Real-time Server-Sent Events stream (works through all HTTP reverse proxies)
  if (pathname === '/api/stream' && req.method === 'GET') {
    const clientId = String(url.searchParams.get('clientId') || '').trim();
    if (!clientId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Missing clientId' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const conn = getOrCreateConnection(clientId);
    conn.attachSse(res);

    req.on('close', () => {
      if (conn.sseRes === res) {
        conn.sseRes = null;
        conn.disconnectTimer = setTimeout(() => {
          if (!conn.isOpen()) {
            detachConnectionFromCurrentRoom(conn, true);
          }
        }, 800);
      }
    });
    return;
  }

  // 2. Client-to-server authoritative command & room RPC endpoint
  if (pathname === '/api/rpc' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 512 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const clientId = String(parsed.clientId || '').trim();
        if (!clientId || !parsed.payload) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Missing clientId or payload' }));
          return;
        }
        const conn = getOrCreateConnection(clientId);
        handleClientMessage(conn, parsed.payload);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      }
    });
    return;
  }

  // 3. Backend-only developer debug endpoints (togglable via ENABLE_DEBUG_API=false)
  if (ENABLE_DEBUG_API && pathname === '/api/debug/rooms' && req.method === 'GET') {
    const summary = Array.from(rooms.values()).map((r) => ({
      roomId: r.id,
      mode: r.mode,
      status: r.status,
      seed: r.seed,
      tick: r.engine?.tick ?? 0,
      eventCount: r.engine?.eventLog.length ?? 0,
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ rooms: summary }));
    return;
  }

  const debugMatch = ENABLE_DEBUG_API
    ? pathname.match(/^\/api\/debug\/rooms\/([A-Z0-9]+)\/events$/i)
    : null;
  if (debugMatch && req.method === 'GET') {
    const room = rooms.get(debugMatch[1].toUpperCase());
    if (!room || !room.engine) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Room or engine not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        roomId: room.id,
        seed: room.engine.rng.initialSeed,
        tick: room.engine.tick,
        events: room.engine.eventLog,
      })
    );
    return;
  }

  // Global aggregated statistics (pre-aggregated counters only; no replays are kept)
  if (pathname === '/api/stats' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(
      JSON.stringify({
        minSamples: GAME_CONFIG.STATS_MIN_SAMPLES,
        boards: statsStore.data.boards,
      })
    );
    return;
  }

  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname.startsWith('/shared/')) {
    serveStaticFile(res, SHARED_DIR, pathname.slice('/shared/'.length));
    return;
  }

  const relPublic = pathname === '/' ? 'index.html' : pathname.slice(1);
  serveStaticFile(res, PUBLIC_DIR, relPublic);
});

// Direct WebSocket support (primary low-latency transport; SSE+RPC remains as fallback)
const wss = new WebSocketServer({ server, perMessageDeflate: false });
wss.on('connection', (ws, req) => {
  let cid = '';
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    cid = String(parsedUrl.searchParams.get('clientId') || '').trim();
  } catch {
    cid = '';
  }
  if (!cid) {
    cid = `ws_${crypto.randomBytes(10).toString('hex')}`;
  }
  const conn = getOrCreateConnection(cid);
  conn.attachWs(ws);

  ws.on('message', (rawData) => {
    try {
      handleClientMessage(conn, JSON.parse(rawData.toString()));
    } catch {
      // ignore malformed payload
    }
  });

  ws.on('close', () => {
    if (conn.ws === ws) {
      conn.ws = null;
      if (!conn.isOpen()) {
        detachConnectionFromCurrentRoom(conn, true);
        connections.delete(cid);
      }
    }
  });
});

await Promise.all([statsStore.load(), userStore.load()]);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Dot RTS authoritative server listening on http://localhost:${PORT}`);
});

function gracefulShutdown() {
  statsStore.flush().catch(() => {});
  userStore.flush().catch(() => {});
  for (const room of rooms.values()) {
    room.destroy();
  }
  rooms.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
