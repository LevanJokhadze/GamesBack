// Per-game Elo, the Master Elo and titles.
//
// Every rated game (Joker, online or from a score sheet; Bura; Backgammon) has
// its own Elo, which moves only with games of that kind and is computed against
// the opponents' Elo in that same game.
//
// The Master Elo (`users.rating`) is one Elo over all rated games together: it
// moves with every rated game, against the opponents' Master Elo. It is the
// rating every player already had before per-game Elo existed, so nobody's
// number changes when per-game Elo is introduced.
//
// Titles go by the number of rated games played in total (all games together):
// Master after more than 10, GrandMaster after more than 15.

import { BOT_RATING, START_RATING, eloDeltas } from "./engine/elo";
import { rankingScores } from "./engine/game";

export type RatedGame = "joker" | "bura" | "backgammon";
export const RATED_GAMES: RatedGame[] = ["joker", "bura", "backgammon"];

/** The rated game a stored game `mode` belongs to ("standard" / "nines" are Joker). */
export function ratedGameOf(mode: string): RatedGame {
  return mode === "bura" ? "bura" : mode === "backgammon" ? "backgammon" : "joker";
}

export function parseRatedGame(v: unknown): RatedGame | null {
  return v === "joker" || v === "bura" || v === "backgammon" ? v : null;
}

export type Title = "master" | "grandmaster";
/** Master: more than this many rated games in total. */
export const MASTER_GAMES = 10;
/** GrandMaster: more than this many rated games in total. */
export const GRANDMASTER_GAMES = 15;

export function titleFor(games: number): Title | null {
  if (games > GRANDMASTER_GAMES) return "grandmaster";
  if (games > MASTER_GAMES) return "master";
  return null;
}

export interface GameRating {
  rating: number;
  /** Rated games of this kind played. */
  games: number;
  wins: number;
  peak: number;
}

export function freshRating(): GameRating {
  return { rating: START_RATING, games: 0, wins: 0, peak: START_RATING };
}

export function emptyRatings(): Record<RatedGame, GameRating> {
  return { joker: freshRating(), bura: freshRating(), backgammon: freshRating() };
}

/** One step for one game: rating changes per seat (null for bots and unknown players). */
export function gameDeltas(
  totals: number[],
  pairs: boolean,
  seats: (Pick<GameRating, "rating" | "games" | "peak"> | null)[],
): (number | null)[] {
  const scores = rankingScores(totals, pairs);
  const players = seats.map((s, i) =>
    s ? { rating: s.rating, games: s.games, peak: s.peak, score: scores[i] } : { rating: BOT_RATING, games: 1000, peak: BOT_RATING, score: scores[i] },
  );
  const d = eloDeltas(players, { pairs });
  return seats.map((s, i) => (s ? d[i] : null));
}

// ---------- rebuilding per-game Elo from the game history ----------

export interface HistoryGame {
  id: string;
  at: number;
  roomCode: string;
  mode: string;
  pairs: boolean;
  totals: number[];
  /** Per seat: account id (null for bots or deleted accounts) and place (1 = won). */
  seats: { userId: string | null; place: number }[];
}

export interface HistoryPenalty {
  userId: string;
  amount: number;
  at: number;
  roomCode: string;
  /** Known for penalties taken since per-game Elo exists. */
  game: RatedGame | null;
}

export interface Rebuilt {
  /** userId -> game -> rating (only games the player has played or lost points in). */
  ratings: Map<string, Partial<Record<RatedGame, GameRating>>>;
  /** gameId -> per seat game Elo before and after (null for bots). */
  seatChanges: Map<string, ({ before: number; after: number } | null)[]>;
  /** Penalties that could not be tied to a game (left out of every per-game Elo). */
  unplacedPenalties: number;
}

/** A penalty belongs to the game played in that room: the first one finished after it (within 3 hours), else the last one before. */
const PENALTY_WINDOW_MS = 3 * 3600_000;

export function penaltyGame(p: HistoryPenalty, games: HistoryGame[]): RatedGame | null {
  if (p.game) return p.game;
  const same = games.filter((g) => g.roomCode === p.roomCode && Math.abs(g.at - p.at) <= PENALTY_WINDOW_MS);
  const after = same.filter((g) => g.at >= p.at).sort((a, b) => a.at - b.at)[0];
  const before = same.filter((g) => g.at < p.at).sort((a, b) => b.at - a.at)[0];
  const g = after ?? before;
  return g ? ratedGameOf(g.mode) : null;
}

/**
 * Replays every rated game and penalty in time order, starting everyone at
 * 1500 in every game, with exactly the same Elo step as live games.
 */
export function rebuildGameRatings(games: HistoryGame[], penalties: HistoryPenalty[]): Rebuilt {
  const ratings = new Map<string, Partial<Record<RatedGame, GameRating>>>();
  const seatChanges = new Map<string, ({ before: number; after: number } | null)[]>();
  let unplacedPenalties = 0;
  const get = (uid: string, g: RatedGame): GameRating => {
    let m = ratings.get(uid);
    if (!m) ratings.set(uid, (m = {}));
    return (m[g] ??= freshRating());
  };
  type Ev = { at: number; order: number; game?: HistoryGame; penalty?: HistoryPenalty };
  const events: Ev[] = [
    ...games.map((g) => ({ at: g.at, order: 1, game: g })),
    ...penalties.map((p) => ({ at: p.at, order: 0, penalty: p })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);
  for (const ev of events) {
    if (ev.penalty) {
      const p = ev.penalty;
      const g = penaltyGame(p, games);
      if (!g) {
        unplacedPenalties++;
        continue;
      }
      get(p.userId, g).rating -= p.amount;
      continue;
    }
    const g = ev.game!;
    const key = ratedGameOf(g.mode);
    const seen = new Set<string>();
    // A player listed twice in one game (never expected) is rated once, at the first seat.
    const uids = g.seats.map((s) => (s.userId && !seen.has(s.userId) ? (seen.add(s.userId), s.userId) : null));
    const cur = uids.map((u) => (u ? get(u, key) : null));
    const d = gameDeltas(g.totals, g.pairs, cur);
    seatChanges.set(
      g.id,
      cur.map((r, i) => {
        if (!r) return null;
        const before = r.rating;
        r.rating += d[i]!;
        r.games += 1;
        if (g.seats[i].place === 1) r.wins += 1;
        r.peak = Math.max(r.peak, r.rating);
        return { before, after: r.rating };
      }),
    );
  }
  return { ratings, seatChanges, unplacedPenalties };
}
