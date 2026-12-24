// Persistent user profiles, custom display names, friend lists, friend requests, and PvP win rates.
// Shares the same persistence mechanism as server/stats.js (local JSON file or Upstash Redis REST API).
import fs from 'node:fs';
import path from 'node:path';

const USERS_FILE = process.env.USERS_FILE || path.resolve(process.cwd(), 'data', 'users.json');
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const REDIS_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const REDIS_KEY = 'dotrts:users:v1';
const SAVE_DEBOUNCE_MS = 3000;

function emptyStore() {
  return { version: 1, users: {} };
}

function defaultProfile(sub, name = '') {
  return {
    sub,
    name: String(name || '').trim().slice(0, 20) || '玩家',
    customName: false,
    friends: [], // array of sub
    incomingRequests: [], // array of { fromSub, at }
    outgoingRequests: [], // array of toSub
    pvpWins: 0,
    pvpGames: 0,
  };
}

export function formatWinRate(wins, games) {
  if (!games || games <= 0) return null;
  return Math.round((wins / games) * 1000) / 10; // e.g. 66.7
}

class UserStore {
  constructor() {
    this.data = emptyStore();
    this.saveTimer = null;
  }

  async load() {
    try {
      if (REDIS_URL && REDIS_TOKEN) {
        const res = await fetch(`${REDIS_URL}/get/${REDIS_KEY}`, {
          headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
        });
        const json = await res.json();
        if (json && typeof json.result === 'string') {
          this.data = JSON.parse(json.result);
        }
      } else if (fs.existsSync(USERS_FILE)) {
        this.data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[users] load failed, starting empty:', err.message);
      this.data = emptyStore();
    }
    if (!this.data || typeof this.data !== 'object' || !this.data.users) {
      this.data = emptyStore();
    }
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch(() => {});
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  async flush() {
    const raw = JSON.stringify(this.data);
    try {
      if (REDIS_URL && REDIS_TOKEN) {
        await fetch(`${REDIS_URL}/set/${REDIS_KEY}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
          body: raw,
        });
      } else {
        fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
        fs.writeFileSync(USERS_FILE, raw);
      }
    } catch (err) {
      console.warn('[users] save failed:', err.message);
    }
  }

  ensureUser(sub, fallbackName = '') {
    if (!sub) return null;
    let u = this.data.users[sub];
    if (!u) {
      u = defaultProfile(sub, fallbackName);
      this.data.users[sub] = u;
      this.scheduleSave();
    } else if (!u.customName && fallbackName && (!u.name || u.name === '玩家')) {
      u.name = String(fallbackName).trim().slice(0, 20) || '玩家';
      this.scheduleSave();
    }
    if (!Array.isArray(u.friends)) u.friends = [];
    if (!Array.isArray(u.incomingRequests)) u.incomingRequests = [];
    if (!Array.isArray(u.outgoingRequests)) u.outgoingRequests = [];
    if (typeof u.pvpWins !== 'number') u.pvpWins = 0;
    if (typeof u.pvpGames !== 'number') u.pvpGames = 0;
    return u;
  }

  getUser(sub) {
    return sub ? this.data.users[sub] || null : null;
  }

  getDisplayName(sub, fallback = '玩家') {
    const u = this.getUser(sub);
    return u?.name || fallback;
  }

  setDisplayName(sub, rawName) {
    const u = this.ensureUser(sub);
    if (!u) return { ok: false, error: '未登入' };
    const clean = String(rawName || '').trim().slice(0, 20);
    if (!clean) return { ok: false, error: '名稱不可為空白' };
    u.name = clean;
    u.customName = true;
    this.scheduleSave();
    return { ok: true, name: u.name };
  }

  areFriends(subA, subB) {
    if (!subA || !subB) return false;
    const u = this.getUser(subA);
    return Boolean(u && u.friends.includes(subB));
  }

  hasOutgoingRequest(fromSub, toSub) {
    const u = this.getUser(fromSub);
    return Boolean(u && u.outgoingRequests.includes(toSub));
  }

  sendFriendRequest(fromSub, toSub) {
    if (!fromSub || !toSub || fromSub === toSub) {
      return { ok: false, error: '無效的對象' };
    }
    const from = this.ensureUser(fromSub);
    const to = this.getUser(toSub);
    if (!to) return { ok: false, error: '對方尚未登入帳號' };
    if (from.friends.includes(toSub)) {
      return { ok: false, error: '你們已經是好友' };
    }
    // If target already sent us a request, accept it automatically
    if (from.incomingRequests.some((r) => r.fromSub === toSub)) {
      return this.acceptFriendRequest(fromSub, toSub);
    }
    if (from.outgoingRequests.includes(toSub)) {
      return { ok: false, error: '已送出交友邀請，等待對方確認' };
    }
    from.outgoingRequests.push(toSub);
    if (!to.incomingRequests.some((r) => r.fromSub === fromSub)) {
      to.incomingRequests.push({ fromSub, at: Date.now() });
    }
    this.scheduleSave();
    return { ok: true, autoAccepted: false };
  }

  acceptFriendRequest(userSub, fromSub) {
    const u = this.ensureUser(userSub);
    const from = this.getUser(fromSub);
    if (!u || !from) return { ok: false, error: '找不到使用者' };
    u.incomingRequests = u.incomingRequests.filter((r) => r.fromSub !== fromSub);
    from.outgoingRequests = from.outgoingRequests.filter((id) => id !== userSub);
    from.incomingRequests = from.incomingRequests.filter((r) => r.fromSub !== userSub);
    u.outgoingRequests = u.outgoingRequests.filter((id) => id !== fromSub);
    if (!u.friends.includes(fromSub)) u.friends.push(fromSub);
    if (!from.friends.includes(userSub)) from.friends.push(userSub);
    this.scheduleSave();
    return { ok: true };
  }

  declineFriendRequest(userSub, fromSub) {
    const u = this.ensureUser(userSub);
    const from = this.getUser(fromSub);
    if (!u) return { ok: false, error: '找不到使用者' };
    u.incomingRequests = u.incomingRequests.filter((r) => r.fromSub !== fromSub);
    if (from) {
      from.outgoingRequests = from.outgoingRequests.filter((id) => id !== userSub);
    }
    this.scheduleSave();
    return { ok: true };
  }

  recordPvpMatch(summary, factionToUserSub) {
    if (!summary || !summary.winnerFactionId) return false;
    const humanSubs = summary.factions
      .map((f) => ({ f, sub: factionToUserSub.get(f.id) }))
      .filter((x) => Boolean(x.sub));
    // Only count human-vs-human matches with >= 2 human players
    const totalHumans = summary.factions.filter((f) => !f.isAI).length;
    if (totalHumans < 2 || humanSubs.length === 0) return false;
    for (const { f, sub } of humanSubs) {
      const u = this.ensureUser(sub);
      if (!u) continue;
      u.pvpGames++;
      if (f.rank === 1) u.pvpWins++;
    }
    this.scheduleSave();
    return true;
  }

  getSocialState(sub, isUserOnlineFn = () => false) {
    const u = this.getUser(sub);
    if (!u) return null;
    return {
      name: u.name,
      pvpWins: u.pvpWins,
      pvpGames: u.pvpGames,
      winRate: formatWinRate(u.pvpWins, u.pvpGames),
      friends: u.friends.map((fid) => {
        const fu = this.getUser(fid);
        return {
          sub: fid,
          name: fu?.name || '玩家',
          online: Boolean(isUserOnlineFn(fid)),
          pvpWins: fu?.pvpWins ?? 0,
          pvpGames: fu?.pvpGames ?? 0,
          winRate: formatWinRate(fu?.pvpWins ?? 0, fu?.pvpGames ?? 0),
        };
      }),
      incomingRequests: u.incomingRequests.map((r) => {
        const fu = this.getUser(r.fromSub);
        return {
          fromSub: r.fromSub,
          fromName: fu?.name || '玩家',
          at: r.at,
        };
      }),
      outgoingRequests: u.outgoingRequests.slice(),
    };
  }
}

export const userStore = new UserStore();
export { UserStore };
