// Pure helpers shared by the server, the UI and the tests for statistics display.
import { GAME_CONFIG } from './config.js';

/** Number of top killers whose cards are shown on the results screen: floor(total * 0.2), at least 1. */
export function topKillerCount(totalPlayers) {
  return Math.max(1, Math.floor(totalPlayers * 0.2));
}

/** Sort factions by kills (desc); ties broken by better final rank, then by id. */
export function rankByKills(factions) {
  return [...factions].sort(
    (a, b) => b.kills - a.kills || a.rank - b.rank || String(a.id).localeCompare(String(b.id))
  );
}

function ratio(num, den) {
  return den > 0 ? num / den : null;
}

/** Derived, display-ready numbers for one player-count board. `null` means "not enough data". */
export function deriveBoard(board, minSamples = GAME_CONFIG.STATS_MIN_SAMPLES) {
  const enough = (n) => n >= minSamples;
  const cards = Object.entries(board.cards).map(([id, c]) => ({
    id,
    offered: c.offered,
    picked: c.picked,
    pickRate: enough(c.offered) ? ratio(c.picked, c.offered) : null,
    winRate: enough(c.picked) ? ratio(c.wins, c.picked) : null,
    avgRank: enough(c.picked) ? ratio(c.rankSum, c.picked) : null,
    avgCaptures: enough(c.picked) ? ratio(c.captureSum, c.picked) : null,
    avgSurvival: enough(c.picked) ? ratio(c.survivalSum, c.picked) : null,
    avgKills: enough(c.picked) ? ratio(c.killSum, c.picked) : null,
    avgPeak: enough(c.picked) ? ratio(c.peakSum, c.picked) : null,
  }));
  const combos = (map, top) =>
    Object.entries(map)
      .map(([key, c]) => ({
        key,
        ids: key.split('|'),
        n: c.n,
        share: ratio(c.n, board.humanPlayers),
        winRate: enough(c.n) ? ratio(c.wins, c.n) : null,
        avgRank: enough(c.n) ? ratio(c.rankSum, c.n) : null,
      }))
      .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key))
      .slice(0, top);
  const b = board.behavior;
  const ok = enough(b.players);
  return {
    matches: board.matches,
    humanPlayers: board.humanPlayers,
    enoughMatches: enough(board.matches),
    cards,
    pairs: combos(board.pairs, 10),
    triples: combos(board.triples, 10),
    behavior: {
      players: b.players,
      avgOpeningCaptures: ok ? ratio(b.openingCaptureSum, b.players) : null,
      avgFirstCaptureTime: enough(b.firstCaptureCount)
        ? ratio(b.firstCaptureTimeSum, b.firstCaptureCount)
        : null,
      avgPeakSoldiers: ok ? ratio(b.peakSum, b.players) : null,
      avgUpgrades: ok ? ratio(b.upgradeSum, b.players) : null,
      avgKills: ok ? ratio(b.killSum, b.players) : null,
      avgEliminatedTime: enough(b.eliminatedCount)
        ? ratio(b.eliminatedTimeSum, b.eliminatedCount)
        : null,
      avgRank: ok ? ratio(b.rankSum, b.players) : null,
    },
    environment: {
      avgDuration: enough(board.matches) ? ratio(board.totalDuration, board.matches) : null,
      avgBaseTransfers: enough(board.matches)
        ? ratio(board.totalBaseTransfers, board.matches)
        : null,
      avgWinnerSoldiers: enough(board.matches)
        ? ratio(board.totalWinnerSoldiers, board.matches)
        : null,
    },
  };
}
