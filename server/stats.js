// Pre-aggregated global statistics (no replays are stored).
// Only completed human-vs-human matches (>= 2 human players, a winner decided) are recorded.
// Persistence: local JSON file by default; if UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are set,
// the same aggregate blob is also saved to / loaded from Upstash Redis (free tier) so it survives redeploys.
import fs from 'node:fs';
import path from 'node:path';

const STATS_FILE = process.env.STATS_FILE || path.resolve(process.cwd(), 'data', 'stats.json');
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const REDIS_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const REDIS_KEY = 'dotrts:stats:v1';
const SAVE_DEBOUNCE_MS = 5000;

function emptyStore() {
  return { version: 1, boards: {} };
}

function emptyBoard() {
  return {
    matches: 0,
    totalDuration: 0,
    totalBaseTransfers: 0,
    totalWinnerSoldiers: 0,
    humanPlayers: 0,
    cards: {}, // id -> { offered, picked, wins, rankSum, captureSum, survivalSum, killSum, peakSum }
    pairs: {}, // "a|b" -> { n, wins, rankSum }
    triples: {}, // "a|b|c" -> { n, wins, rankSum }
    behavior: {
      players: 0,
      openingCaptureSum: 0,
      firstCaptureCount: 0,
      firstCaptureTimeSum: 0,
      peakSum: 0,
      upgradeSum: 0,
      killSum: 0,
      eliminatedCount: 0,
      eliminatedTimeSum: 0,
      rankSum: 0,
    },
  };
}

function cardEntry(board, id) {
  if (!board.cards[id]) {
    board.cards[id] = {
      offered: 0,
      picked: 0,
      wins: 0,
      rankSum: 0,
      captureSum: 0,
      survivalSum: 0,
      killSum: 0,
      peakSum: 0,
    };
  }
  return board.cards[id];
}

function comboEntry(map, key) {
  if (!map[key]) map[key] = { n: 0, wins: 0, rankSum: 0 };
  return map[key];
}

/**
 * Pure aggregation step. `humanIds` is the set of faction ids controlled by humans.
 */
export function addMatchToStore(store, summary, humanIds) {
  const humans = summary.factions.filter((f) => humanIds.has(f.id));
  if (humans.length < 2 || !summary.winnerFactionId) return false;

  const key = String(summary.playerCount);
  const board = store.boards[key] || (store.boards[key] = emptyBoard());
  board.matches++;
  board.totalDuration += summary.duration;
  board.totalBaseTransfers += summary.baseTransfers;
  board.totalWinnerSoldiers += summary.winnerSoldiers;
  board.humanPlayers += humans.length;

  for (const f of humans) {
    const won = f.rank === 1 ? 1 : 0;
    const survival = f.eliminatedAt !== null ? f.eliminatedAt : summary.duration;
    const picked = new Set(f.cards);

    for (const id of f.draftChoices) {
      cardEntry(board, id).offered++;
    }
    for (const id of f.cards) {
      const c = cardEntry(board, id);
      c.picked++;
      c.wins += won;
      c.rankSum += f.rank;
      c.captureSum += f.captures;
      c.survivalSum += survival;
      c.killSum += f.kills;
      c.peakSum += f.peakSoldiers;
    }

    const sorted = Array.from(picked).sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const e = comboEntry(board.pairs, `${sorted[i]}|${sorted[j]}`);
        e.n++;
        e.wins += won;
        e.rankSum += f.rank;
      }
    }
    if (sorted.length === 3) {
      const e = comboEntry(board.triples, sorted.join('|'));
      e.n++;
      e.wins += won;
      e.rankSum += f.rank;
    }

    const b = board.behavior;
    b.players++;
    b.openingCaptureSum += f.openingCaptures;
    if (f.firstCaptureTime !== null) {
      b.firstCaptureCount++;
      b.firstCaptureTimeSum += f.firstCaptureTime;
    }
    b.peakSum += f.peakSoldiers;
    b.upgradeSum += f.upgrades;
    b.killSum += f.kills;
    if (f.eliminatedAt !== null) {
      b.eliminatedCount++;
      b.eliminatedTimeSum += f.eliminatedAt;
    }
    b.rankSum += f.rank;
  }
  return true;
}

class StatsStore {
  constructor() {
    this.data = emptyStore();
    this.saveTimer = null;
    this.loaded = false;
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
      } else if (fs.existsSync(STATS_FILE)) {
        this.data = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[stats] load failed, starting empty:', err.message);
      this.data = emptyStore();
    }
    if (!this.data || typeof this.data !== 'object' || !this.data.boards) {
      this.data = emptyStore();
    }
    this.loaded = true;
  }

  record(summary, humanIds) {
    const ok = addMatchToStore(this.data, summary, humanIds);
    if (ok) this.scheduleSave();
    return ok;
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
        fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
        fs.writeFileSync(STATS_FILE, raw);
      }
    } catch (err) {
      console.warn('[stats] save failed:', err.message);
    }
  }
}

export const statsStore = new StatsStore();
