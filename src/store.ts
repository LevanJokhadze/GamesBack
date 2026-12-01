// Player accounts, ratings and game history for the Node server.
// PgStore is used when DATABASE_URL is set (Railway Postgres); MemoryStore otherwise (local dev, tests).

import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { BOT_RATING, START_RATING, eloDeltas } from "./engine/elo";
import { rankingScores } from "./engine/game";
import type { FinishedGame, RatingChange } from "./room-core";
import type { OfflineSheet } from "./offline";
import {
  GameRating,
  HistoryGame,
  HistoryPenalty,
  RATED_GAMES,
  RatedGame,
  emptyRatings,
  freshRating,
  gameDeltas,
  ratedGameOf,
  rebuildGameRatings,
} from "./ratings";

export interface User {
  id: string;
  nickname: string;
  firstName: string;
  lastName: string;
  /** Master Elo: one Elo over all rated games together. */
  rating: number;
  /** Rated games played in total (all games). */
  games: number;
  wins: number;
  /** Highest Master Elo reached. */
  peak: number;
  /** Elo per rated game (1500 and 0 games where not played yet). */
  ratings: Record<RatedGame, GameRating>;
  avatarVersion: number;
  createdAt: string;
  /** Can log in with nickname + password on any device. */
  hasPassword: boolean;
}

export interface Avatar {
  type: string;
  data: Buffer;
}

export interface GameRecord {
  id: string;
  finishedAt: string;
  /** "offline" = played in person and written on a score sheet. */
  source: string;
  mode: string;
  pairs: boolean;
  /** Which game's Elo this game counted for. */
  game: RatedGame;
  score: number;
  place: number;
  /** Master Elo. */
  ratingBefore: number;
  ratingAfter: number;
  /** Elo in this game (null for games recorded before per-game Elo, until the rebuild). */
  gameRatingBefore: number | null;
  gameRatingAfter: number | null;
  /** Everyone at the table, by seat. */
  players: { name: string; userId: string | null; score: number; place: number }[];
}

export interface MatchPlayer {
  seat: number;
  name: string;
  userId: string | null;
  bot: boolean;
  avatarUrl: string | null;
  score: number;
  place: number;
  ratingBefore: number | null;
  ratingAfter: number | null;
  gameRatingBefore: number | null;
  gameRatingAfter: number | null;
}

export interface Match {
  id: string;
  finishedAt: string;
  source: string;
  mode: string;
  game: RatedGame;
  khishti: number;
  /** Played in pairs: seats 0 & 2 against 1 & 3; `place` is the team's place. */
  pairs: boolean;
  players: MatchPlayer[];
  pulkas: unknown[];
}

export class InputError extends Error {}

export interface PenaltyResult {
  /** New Master Elo. */
  rating: number;
  /** New Elo in the game, when the penalty was taken in a rated game. */
  gameRating: number | null;
}

export interface ProfilePatch {
  nickname?: string;
  firstName?: string;
  lastName?: string;
  avatar?: Avatar;
  password?: string;
}

/** 3-20 letters (Latin or Georgian), digits, "_" or "."; unique ignoring case. */
export function cleanNickname(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^[A-Za-z0-9_.\u10D0-\u10FF]{3,20}$/.test(s)) {
    throw new InputError("Nickname must be 3-20 letters, digits, _ or .");
  }
  return s;
}

export interface Store {
  init(): Promise<void>;
  register(p: { nickname: string; firstName: string; lastName: string; avatar: Avatar; password: string }): Promise<{ token: string; user: User }>;
  /** Nickname (any case) + password -> a new session token for this device. */
  login(nickname: string, password: string): Promise<{ token: string; user: User }>;
  logout(token: string): Promise<void>;
  userByToken(token: string): Promise<User | null>;
  userById(id: string): Promise<User | null>;
  updateProfile(id: string, p: ProfilePatch): Promise<User>;
  avatar(id: string): Promise<Avatar | null>;
  /** Players by Master Elo, or by their Elo in one game (only players who played it). */
  leaderboard(limit: number, game?: RatedGame | null): Promise<(User & { rank: number })[]>;
  /** Games of a player, newest first; `before` is an ISO time for paging. */
  recentGames(id: string, limit: number, before?: string): Promise<GameRecord[]>;
  match(id: string): Promise<Match | null>;
  rateGame(game: FinishedGame): Promise<{ matchId: string; changes: (RatingChange | null)[] }>;
  /** Takes rating points (Master Elo, and the game's Elo) for leaving or not responding; returns the new ratings. */
  penalize(userId: string, amount: number, reason: string, roomCode: string, game: RatedGame | null): Promise<PenaltyResult | null>;
  /** Players whose nickname or name starts with (or contains) `q`, for picking players. */
  searchUsers(q: string, limit: number): Promise<User[]>;
  sheetGet(id: string): Promise<OfflineSheet | null>;
  /** Writes a score sheet if its stored version is still `expectVersion` (null = new). */
  sheetPut(sheet: OfflineSheet, expectVersion: number | null): Promise<boolean>;
  /** Sheets a player is at, newest first. */
  sheetList(userId: string, limit: number): Promise<OfflineSheet[]>;
}

/** Search text: trimmed, at most 30 characters. */
export function cleanQuery(q: unknown): string {
  return String(q ?? "").replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 30);
}

function matchRank(u: Pick<User, "nickname" | "firstName" | "lastName">, q: string): number {
  const l = q.toLowerCase();
  const nick = u.nickname.toLowerCase();
  const full = `${u.firstName} ${u.lastName}`.toLowerCase();
  if (nick === l) return 0;
  if (nick.startsWith(l)) return 1;
  if (u.firstName.toLowerCase().startsWith(l) || u.lastName.toLowerCase().startsWith(l) || full.startsWith(l)) return 2;
  if (nick.includes(l) || full.includes(l)) return 3;
  return -1;
}

// ---------- validation helpers ----------

export function cleanPersonName(v: unknown): string {
  const s = String(v ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30);
  if (!s) throw new InputError("Name is required");
  return s;
}

const MAX_AVATAR = 300 * 1024;

/** Accepts a data: URL with a JPEG, PNG or WebP image. */
export function parseAvatar(v: unknown): Avatar {
  const m = String(v ?? "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new InputError("A photo is required");
  const data = Buffer.from(m[2], "base64");
  if (data.length < 100 || data.length > MAX_AVATAR) throw new InputError("Photo is too large");
  const jpeg = data[0] === 0xff && data[1] === 0xd8;
  const png = data.subarray(0, 4).toString("hex") === "89504e47";
  const webp = data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP";
  if (!(jpeg || png || webp)) throw new InputError("That file is not an image");
  return { type: jpeg ? "image/jpeg" : png ? "image/png" : "image/webp", data };
}

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

/** 6-100 characters. */
export function cleanPassword(v: unknown): string {
  const s = String(v ?? "");
  if (s.length < 6) throw new InputError("Password must be at least 6 characters");
  if (s.length > 100) throw new InputError("Password is too long");
  return s;
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 32);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function checkPassword(pw: string, stored: string | null | undefined): Promise<boolean> {
  const m = String(stored ?? "").match(/^scrypt\$([^$]+)\$([^$]+)$/);
  if (!m) {
    await scrypt(pw, randomBytes(16), 32); // same time either way
    return false;
  }
  const want = Buffer.from(m[2], "base64");
  const got = await scrypt(pw, Buffer.from(m[1], "base64"), want.length);
  return timingSafeEqual(want, got);
}

const BAD_LOGIN = "Wrong nickname or password";

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Places (1 = best); equal scores share a place. In pairs, partners share their team's place. */
function places(totals: number[], pairs = false): number[] {
  const r = rankingScores(totals, pairs);
  if (pairs) return r.map((t) => (r.some((o) => o > t) ? 2 : 1));
  return r.map((t) => 1 + r.filter((o) => o > t).length);
}

/** Pure rating step shared by both stores: the Master Elo and the game's own Elo. */
function computeChanges(game: FinishedGame, users: Map<string, User>): (RatingChange | null)[] {
  const key = ratedGameOf(game.mode);
  const pairs = Boolean(game.pairs);
  const us = game.userIds.map((id) => (id ? users.get(id) ?? null : null));
  const master = gameDeltas(game.totals, pairs, us);
  const own = gameDeltas(game.totals, pairs, us.map((u) => (u ? u.ratings[key] : null)));
  return us.map((u, i) => {
    if (!u) return null;
    const g = u.ratings[key].rating;
    return {
      before: u.rating,
      after: u.rating + master[i]!,
      delta: master[i]!,
      game: { key, before: g, after: g + own[i]!, delta: own[i]! },
    };
  });
}

// ---------- in-memory store ----------

export class MemoryStore implements Store {
  private users = new Map<string, User & { tokenHash: string; avatar: Avatar; passwordHash: string | null }>();
  private sessions = new Map<string, string>();
  private games: { id: string; finishedAt: string; game: FinishedGame; changes: (RatingChange | null)[] }[] = [];
  private sheets = new Map<string, OfflineSheet>();

  async init() {}

  async searchUsers(q: string, limit: number) {
    const c = cleanQuery(q);
    if (!c) return [];
    return [...this.users.values()]
      .map((u) => ({ u, r: matchRank(u, c) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || b.u.games - a.u.games || a.u.nickname.localeCompare(b.u.nickname))
      .slice(0, limit)
      .map((x) => this.pub(x.u));
  }

  async sheetGet(id: string) {
    const s = this.sheets.get(id);
    return s ? structuredClone(s) : null;
  }

  async sheetPut(sheet: OfflineSheet, expectVersion: number | null) {
    const cur = this.sheets.get(sheet.id);
    if (expectVersion === null ? !!cur : cur?.version !== expectVersion) return false;
    this.sheets.set(sheet.id, structuredClone(sheet));
    return true;
  }

  async sheetList(userId: string, limit: number) {
    return [...this.sheets.values()]
      .filter((s) => s.players.includes(userId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((s) => structuredClone(s));
  }

  private nickTaken(nick: string, exceptId?: string): boolean {
    for (const u of this.users.values()) if (u.id !== exceptId && u.nickname.toLowerCase() === nick.toLowerCase()) return true;
    return false;
  }

  async register({ nickname, firstName, lastName, avatar, password }: { nickname: string; firstName: string; lastName: string; avatar: Avatar; password: string }) {
    const token = newToken();
    const nick = cleanNickname(nickname);
    const passwordHash = await hashPassword(cleanPassword(password));
    if (this.nickTaken(nick)) throw new InputError("That nickname is taken");
    const user: User = {
      id: randomUUID(),
      nickname: nick,
      firstName: cleanPersonName(firstName),
      lastName: cleanPersonName(lastName),
      rating: START_RATING,
      games: 0,
      wins: 0,
      peak: START_RATING,
      ratings: emptyRatings(),
      avatarVersion: 1,
      createdAt: new Date().toISOString(),
      hasPassword: true,
    };
    this.users.set(user.id, { ...user, tokenHash: hashToken(token), avatar, passwordHash });
    return { token, user };
  }

  private pub(u: User & { tokenHash: string; avatar: Avatar; passwordHash: string | null }): User {
    const { tokenHash: _t, avatar: _a, passwordHash, ...rest } = u;
    return { ...rest, ratings: structuredClone(rest.ratings), hasPassword: !!passwordHash };
  }

  async login(nickname: string, password: string) {
    const nick = String(nickname ?? "").trim().toLowerCase();
    const u = [...this.users.values()].find((x) => x.nickname.toLowerCase() === nick);
    if (!(await checkPassword(String(password ?? ""), u?.passwordHash)) || !u) throw new InputError(BAD_LOGIN);
    const token = newToken();
    this.sessions.set(hashToken(token), u.id);
    return { token, user: this.pub(u) };
  }

  async logout(token: string) {
    this.sessions.delete(hashToken(token));
  }

  async userByToken(token: string) {
    const h = hashToken(token);
    const sid = this.sessions.get(h);
    if (sid && this.users.has(sid)) return this.pub(this.users.get(sid)!);
    for (const u of this.users.values()) if (u.tokenHash === h) return this.pub(u);
    return null;
  }

  async userById(id: string) {
    const u = this.users.get(id);
    return u ? this.pub(u) : null;
  }

  async updateProfile(id: string, p: ProfilePatch) {
    const u = this.users.get(id);
    if (!u) throw new InputError("Unknown user");
    if (p.nickname !== undefined) {
      const nick = cleanNickname(p.nickname);
      if (this.nickTaken(nick, id)) throw new InputError("That nickname is taken");
      u.nickname = nick;
    }
    if (p.password !== undefined) u.passwordHash = await hashPassword(cleanPassword(p.password));
    if (p.firstName !== undefined) u.firstName = cleanPersonName(p.firstName);
    if (p.lastName !== undefined) u.lastName = cleanPersonName(p.lastName);
    if (p.avatar) {
      u.avatar = p.avatar;
      u.avatarVersion += 1;
    }
    return this.pub(u);
  }

  async avatar(id: string) {
    return this.users.get(id)?.avatar ?? null;
  }

  async leaderboard(limit: number, game?: RatedGame | null) {
    const r = (u: User) => (game ? u.ratings[game].rating : u.rating);
    const sorted = [...this.users.values()]
      .filter((u) => (game ? u.ratings[game].games : u.games) > 0)
      .sort((a, b) => r(b) - r(a) || a.createdAt.localeCompare(b.createdAt));
    // Equal ratings share a rank (like SQL rank()).
    return sorted.slice(0, limit).map((u) => ({ ...this.pub(u), rank: 1 + sorted.filter((o) => r(o) > r(u)).length }));
  }

  async recentGames(id: string, limit: number, before?: string) {
    return this.games
      .filter((g) => g.game.userIds.includes(id) && (!before || g.finishedAt < before))
      .reverse()
      .slice(0, limit)
      .map((g) => {
        const i = g.game.userIds.indexOf(id);
        const pl = places(g.game.totals, g.game.pairs);
        return {
          id: g.id,
          finishedAt: g.finishedAt,
          source: g.game.source ?? "online",
          mode: g.game.mode,
          pairs: Boolean(g.game.pairs),
          game: ratedGameOf(g.game.mode),
          score: g.game.totals[i],
          place: pl[i],
          ratingBefore: g.changes[i]!.before,
          ratingAfter: g.changes[i]!.after,
          gameRatingBefore: g.changes[i]!.game?.before ?? null,
          gameRatingAfter: g.changes[i]!.game?.after ?? null,
          players: g.game.names.map((name, s) => ({ name, userId: g.game.userIds[s], score: g.game.totals[s], place: pl[s] })),
        };
      });
  }

  async match(id: string) {
    const g = this.games.find((x) => x.id === id);
    if (!g) return null;
    const pl = places(g.game.totals, g.game.pairs);
    return {
      id: g.id,
      finishedAt: g.finishedAt,
      source: g.game.source ?? "online",
      mode: g.game.mode,
      game: ratedGameOf(g.game.mode),
      khishti: g.game.khishti,
      pairs: Boolean(g.game.pairs),
      pulkas: g.game.pulkas,
      players: g.game.names.map((name, s) => {
        const uid = g.game.userIds[s];
        const u = uid ? this.users.get(uid) : undefined;
        return {
          seat: s,
          name,
          userId: uid,
          bot: !uid,
          avatarUrl: u ? `/api/users/${u.id}/avatar?v=${u.avatarVersion}` : null,
          score: g.game.totals[s],
          place: pl[s],
          ratingBefore: g.changes[s]?.before ?? null,
          ratingAfter: g.changes[s]?.after ?? null,
          gameRatingBefore: g.changes[s]?.game?.before ?? null,
          gameRatingAfter: g.changes[s]?.game?.after ?? null,
        };
      }),
    };
  }

  async penalize(userId: string, amount: number, _reason: string, _roomCode: string, game: RatedGame | null) {
    const u = this.users.get(userId);
    if (!u) return null;
    u.rating -= amount;
    if (game) u.ratings[game].rating -= amount;
    return { rating: u.rating, gameRating: game ? u.ratings[game].rating : null };
  }

  async rateGame(game: FinishedGame) {
    const users = new Map<string, User>();
    for (const id of game.userIds) if (id && this.users.has(id)) users.set(id, this.users.get(id)!);
    const changes = computeChanges(game, users);
    const pl = places(game.totals, game.pairs);
    game.userIds.forEach((id, i) => {
      const c = changes[i];
      const u = id ? this.users.get(id) : undefined;
      if (!u || !c) return;
      u.rating = c.after;
      u.games += 1;
      if (pl[i] === 1) u.wins += 1;
      u.peak = Math.max(u.peak, c.after);
      if (c.game) {
        const r = u.ratings[c.game.key];
        r.rating = c.game.after;
        r.games += 1;
        if (pl[i] === 1) r.wins += 1;
        r.peak = Math.max(r.peak, c.game.after);
      }
    });
    const matchId = randomUUID();
    this.games.push({ id: matchId, finishedAt: new Date().toISOString(), game, changes });
    return { matchId, changes };
  }
}

// ---------- Postgres store ----------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  nickname text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  avatar bytea NOT NULL,
  avatar_type text NOT NULL,
  avatar_version int NOT NULL DEFAULT 1,
  rating int NOT NULL DEFAULT ${START_RATING},
  games int NOT NULL DEFAULT 0,
  wins int NOT NULL DEFAULT 0,
  peak int NOT NULL DEFAULT ${START_RATING},
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_nickname_idx ON users (lower(nickname));
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
CREATE TABLE IF NOT EXISTS rating_penalties (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount int NOT NULL,
  reason text NOT NULL,
  room_code text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_rating_idx ON users (rating DESC) WHERE games > 0;
CREATE TABLE IF NOT EXISTS games (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_code text NOT NULL,
  mode text NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  totals int[] NOT NULL,
  khishti int NOT NULL DEFAULT -200,
  pulkas jsonb NOT NULL DEFAULT '[]'
);
ALTER TABLE games ADD COLUMN IF NOT EXISTS pairs boolean NOT NULL DEFAULT false;
ALTER TABLE games ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'online';
CREATE TABLE IF NOT EXISTS game_players (
  game_id uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  seat int NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  name text NOT NULL DEFAULT '',
  score int NOT NULL,
  place int NOT NULL,
  rating_before int,
  rating_after int,
  PRIMARY KEY (game_id, seat)
);
CREATE INDEX IF NOT EXISTS game_players_user_idx ON game_players (user_id, game_id);
CREATE TABLE IF NOT EXISTS offline_sheets (
  id uuid PRIMARY KEY,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  players uuid[] NOT NULL,
  status text NOT NULL,
  version int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS offline_sheets_players_idx ON offline_sheets USING gin (players);
CREATE TABLE IF NOT EXISTS user_game_ratings (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game text NOT NULL,
  rating int NOT NULL DEFAULT ${START_RATING},
  games int NOT NULL DEFAULT 0,
  wins int NOT NULL DEFAULT 0,
  peak int NOT NULL DEFAULT ${START_RATING},
  PRIMARY KEY (user_id, game)
);
CREATE INDEX IF NOT EXISTS user_game_ratings_rank_idx ON user_game_ratings (game, rating DESC) WHERE games > 0;
ALTER TABLE game_players ADD COLUMN IF NOT EXISTS game_rating_before int;
ALTER TABLE game_players ADD COLUMN IF NOT EXISTS game_rating_after int;
ALTER TABLE rating_penalties ADD COLUMN IF NOT EXISTS game text;
CREATE TABLE IF NOT EXISTS one_off_changes (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now(),
  detail text NOT NULL DEFAULT ''
);
`;

/**
 * The +30 Elo for every registered player asked for on 2026-11-22 (GamesBack PR #40,
 * never merged). Applied once, right after the per-game Elo is built: +30 Master Elo
 * for every account and +30 in every game a player has played.
 */
const APPLY_ELO_BONUS_30 = true;

/** Per-game Elo of the row's user, as {"joker": [rating, games, wins, peak], ...}. */
const GAME_RATINGS_COL = `(SELECT json_object_agg(r.game, json_build_array(r.rating, r.games, r.wins, r.peak))
   FROM user_game_ratings r WHERE r.user_id = users.id) AS game_ratings`;
const USER_COLS = `users.id, users.nickname, users.first_name, users.last_name, users.rating, users.games, users.wins, users.peak,
  users.avatar_version, users.created_at, (users.password_hash IS NOT NULL) AS has_password, ${GAME_RATINGS_COL}`;

function parseGameRatings(v: unknown): Record<RatedGame, GameRating> {
  const out = emptyRatings();
  const o = (typeof v === "string" ? JSON.parse(v) : v) as Record<string, number[]> | null;
  for (const g of RATED_GAMES) {
    const a = o?.[g];
    if (Array.isArray(a)) out[g] = { rating: Number(a[0]), games: Number(a[1]), wins: Number(a[2]), peak: Number(a[3]) };
  }
  return out;
}

function rowToUser(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    nickname: String(r.nickname),
    firstName: String(r.first_name),
    lastName: String(r.last_name),
    rating: Number(r.rating),
    games: Number(r.games),
    wins: Number(r.wins),
    peak: Number(r.peak),
    ratings: parseGameRatings(r.game_ratings),
    avatarVersion: Number(r.avatar_version),
    createdAt: new Date(r.created_at as string).toISOString(),
    hasPassword: Boolean(r.has_password),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgStore implements Store {
  private pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({
      connectionString: url,
      max: 5,
      ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined,
    });
  }

  async init() {
    await this.pool.query(SCHEMA);
    await this.rebuildGameRatingsOnce();
  }

  /**
   * One-off (2026-12-01): build every player's per-game Elo by replaying all rated
   * games and penalties, and fill in the per-game Elo of every past game. The Master
   * Elo (users.rating) is left exactly as it is. Old values are copied to backup
   * tables first. Recorded in one_off_changes so it runs once; if it fails, nothing
   * is changed and it is tried again on the next start.
   */
  private async rebuildGameRatingsOnce() {
    const name = "per_game_elo_2026_12_01";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const mark = await client.query(`INSERT INTO one_off_changes (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name`, [name]);
      if (mark.rowCount === 0) {
        await client.query("ROLLBACK");
        return;
      }
      await client.query(`LOCK TABLE users, games, game_players, rating_penalties, user_game_ratings IN EXCLUSIVE MODE`);
      const gr = await client.query(
        `SELECT g.id, g.room_code, g.mode, g.pairs, g.totals, g.finished_at,
                json_agg(json_build_object('userId', gp.user_id, 'place', gp.place) ORDER BY gp.seat) AS seats
         FROM games g JOIN game_players gp ON gp.game_id = g.id
         GROUP BY g.id ORDER BY g.finished_at, g.id`,
      );
      const games: HistoryGame[] = gr.rows.map((r) => ({
        id: String(r.id),
        at: new Date(r.finished_at).getTime(),
        roomCode: String(r.room_code),
        mode: String(r.mode),
        pairs: Boolean(r.pairs),
        totals: (r.totals as unknown[]).map(Number),
        seats: (r.seats as { userId: string | null; place: number }[]).map((x) => ({ userId: x.userId ? String(x.userId) : null, place: Number(x.place) })),
      }));
      const pr = await client.query(`SELECT user_id, amount, at, room_code, game FROM rating_penalties ORDER BY at, id`);
      const penalties: HistoryPenalty[] = pr.rows.map((r) => ({
        userId: String(r.user_id),
        amount: Number(r.amount),
        at: new Date(r.at).getTime(),
        roomCode: String(r.room_code),
        game: r.game === "joker" || r.game === "bura" || r.game === "backgammon" ? r.game : null,
      }));
      const rebuilt = rebuildGameRatings(games, penalties);

      await client.query(`DROP TABLE IF EXISTS per_game_elo_2026_12_01_backup_ratings`);
      await client.query(`CREATE TABLE per_game_elo_2026_12_01_backup_ratings AS SELECT *, now() AS backed_up_at FROM user_game_ratings`);
      await client.query(`DROP TABLE IF EXISTS per_game_elo_2026_12_01_backup_users`);
      await client.query(`CREATE TABLE per_game_elo_2026_12_01_backup_users AS SELECT id, nickname, rating, games, wins, peak, now() AS backed_up_at FROM users`);

      // Keep only accounts that still exist.
      const ids = new Set((await client.query(`SELECT id FROM users`)).rows.map((r) => String(r.id)));
      await client.query(`DELETE FROM user_game_ratings`);
      const rows: [string, string, number, number, number, number][] = [];
      for (const [uid, m] of rebuilt.ratings) {
        if (!ids.has(uid)) continue;
        for (const g of RATED_GAMES) {
          const r = m[g];
          if (r) rows.push([uid, g, r.rating, r.games, r.wins, r.peak]);
        }
      }
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        await client.query(
          `INSERT INTO user_game_ratings (user_id, game, rating, games, wins, peak)
           SELECT * FROM unnest($1::uuid[], $2::text[], $3::int[], $4::int[], $5::int[], $6::int[])`,
          [0, 1, 2, 3, 4, 5].map((k) => chunk.map((r) => r[k])),
        );
      }
      const gIds: string[] = [];
      const seats: number[] = [];
      const before: number[] = [];
      const after: number[] = [];
      for (const [gid, list] of rebuilt.seatChanges) {
        list.forEach((c, seat) => {
          if (!c) return;
          gIds.push(gid);
          seats.push(seat);
          before.push(c.before);
          after.push(c.after);
        });
      }
      await client.query(
        `UPDATE game_players gp SET game_rating_before = x.b, game_rating_after = x.a
         FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[]) AS x(g, s, b, a)
         WHERE gp.game_id = x.g AND gp.seat = x.s`,
        [gIds, seats, before, after],
      );
      const bonus = APPLY_ELO_BONUS_30 ? await this.eloBonus30(client) : "";
      const detail = `${bonus}${rows.length} ratings of ${rebuilt.ratings.size} players from ${games.length} games and ${penalties.length} penalties (${rebuilt.unplacedPenalties} not tied to a game)`;
      await client.query(`UPDATE one_off_changes SET detail = $2 WHERE name = $1`, [name, detail]);
      await client.query("COMMIT");
      console.log(`one-off ${name}: ${detail}`);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(`one-off ${name} failed`, e);
    } finally {
      client.release();
    }
  }

  /** Runs inside the per-game Elo one-off's transaction. Undo is in the comment below. */
  private async eloBonus30(client: pg.PoolClient): Promise<string> {
    // Undo:
    //   UPDATE users u SET rating = u.rating - 30, peak = b.peak FROM elo_bonus_2026_11_22_backup b WHERE b.id = u.id;
    //   UPDATE user_game_ratings r SET rating = r.rating - 30, peak = b.peak FROM elo_bonus_2026_11_22_backup_games b
    //     WHERE b.user_id = r.user_id AND b.game = r.game;
    const name = "elo_bonus_30_2026_11_22";
    const mark = await client.query(`INSERT INTO one_off_changes (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING name`, [name]);
    if (mark.rowCount === 0) return "";
    await client.query(`DROP TABLE IF EXISTS elo_bonus_2026_11_22_backup`);
    await client.query(`CREATE TABLE elo_bonus_2026_11_22_backup AS SELECT id, nickname, rating, peak, now() AS backed_up_at FROM users`);
    await client.query(`DROP TABLE IF EXISTS elo_bonus_2026_11_22_backup_games`);
    await client.query(`CREATE TABLE elo_bonus_2026_11_22_backup_games AS SELECT user_id, game, rating, peak, now() AS backed_up_at FROM user_game_ratings WHERE games > 0`);
    const u = await client.query(`UPDATE users SET rating = rating + 30, peak = GREATEST(peak, rating + 30)`);
    const g = await client.query(`UPDATE user_game_ratings SET rating = rating + 30, peak = GREATEST(peak, rating + 30) WHERE games > 0`);
    await client.query(`UPDATE one_off_changes SET detail = $2 WHERE name = $1`, [name, `${u.rowCount} users, ${g.rowCount} game ratings +30`]);
    return `+30 Elo for ${u.rowCount} users and ${g.rowCount} game ratings; `;
  }

  async register({ nickname, firstName, lastName, avatar, password }: { nickname: string; firstName: string; lastName: string; avatar: Avatar; password: string }) {
    const token = newToken();
    const nick = cleanNickname(nickname);
    const first = cleanPersonName(firstName);
    const last = cleanPersonName(lastName);
    const passwordHash = await hashPassword(cleanPassword(password));
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO users (token_hash, nickname, first_name, last_name, avatar, avatar_type, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${USER_COLS}`,
        [hashToken(token), nick, first, last, avatar.data, avatar.type, passwordHash],
      );
      return { token, user: rowToUser(rows[0]) };
    } catch (e) {
      throw nickConflict(e);
    }
  }

  async login(nickname: string, password: string) {
    const { rows } = await this.pool.query(`SELECT id, password_hash FROM users WHERE lower(nickname) = lower($1)`, [String(nickname ?? "").trim()]);
    const ok = await checkPassword(String(password ?? ""), rows[0]?.password_hash);
    if (!ok || !rows[0]) throw new InputError(BAD_LOGIN);
    const token = newToken();
    await this.pool.query(`INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)`, [hashToken(token), rows[0].id]);
    const user = await this.userById(String(rows[0].id));
    return { token, user: user! };
  }

  async logout(token: string) {
    await this.pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [hashToken(token)]);
  }

  async userByToken(token: string) {
    const h = hashToken(token);
    const s = await this.pool.query(`UPDATE sessions SET last_seen = now() WHERE token_hash = $1 RETURNING user_id`, [h]);
    if (s.rows[0]) return this.userById(String(s.rows[0].user_id));
    const { rows } = await this.pool.query(`UPDATE users SET last_seen = now() WHERE token_hash = $1 RETURNING ${USER_COLS}`, [h]);
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async userById(id: string) {
    if (!UUID_RE.test(id)) return null;
    const { rows } = await this.pool.query(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [id]);
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async updateProfile(id: string, p: ProfilePatch) {
    let rows;
    try {
      ({ rows } = await this.pool.query(
      `UPDATE users SET
         nickname = COALESCE($6, nickname),
         first_name = COALESCE($2, first_name),
         last_name = COALESCE($3, last_name),
         avatar = COALESCE($4, avatar),
         avatar_type = COALESCE($5, avatar_type),
         avatar_version = avatar_version + CASE WHEN $4::bytea IS NULL THEN 0 ELSE 1 END,
         password_hash = COALESCE($7, password_hash)
       WHERE id = $1 RETURNING ${USER_COLS}`,
      [
        id,
        p.firstName !== undefined ? cleanPersonName(p.firstName) : null,
        p.lastName !== undefined ? cleanPersonName(p.lastName) : null,
        p.avatar?.data ?? null,
        p.avatar?.type ?? null,
        p.nickname !== undefined ? cleanNickname(p.nickname) : null,
        p.password !== undefined ? await hashPassword(cleanPassword(p.password)) : null,
      ],
      ));
    } catch (e) {
      throw nickConflict(e);
    }
    if (!rows[0]) throw new InputError("Unknown user");
    return rowToUser(rows[0]);
  }

  async avatar(id: string) {
    if (!UUID_RE.test(id)) return null;
    const { rows } = await this.pool.query(`SELECT avatar, avatar_type FROM users WHERE id = $1`, [id]);
    return rows[0] ? { type: String(rows[0].avatar_type), data: rows[0].avatar as Buffer } : null;
  }

  async leaderboard(limit: number, game?: RatedGame | null) {
    const { rows } = game
      ? await this.pool.query(
          `SELECT ${USER_COLS}, rank() OVER (ORDER BY g.rating DESC) AS rank
           FROM user_game_ratings g JOIN users ON users.id = g.user_id
           WHERE g.game = $2 AND g.games > 0 ORDER BY g.rating DESC, users.created_at ASC LIMIT $1`,
          [limit, game],
        )
      : await this.pool.query(
          `SELECT ${USER_COLS}, rank() OVER (ORDER BY users.rating DESC) AS rank
           FROM users WHERE users.games > 0 ORDER BY users.rating DESC, users.created_at ASC LIMIT $1`,
          [limit],
        );
    return rows.map((r) => ({ ...rowToUser(r), rank: Number(r.rank) }));
  }

  async recentGames(id: string, limit: number, before?: string) {
    if (!UUID_RE.test(id)) return [];
    const { rows } = await this.pool.query(
      `SELECT g.id, g.finished_at, g.source, g.mode, g.pairs, gp.score, gp.place, gp.rating_before, gp.rating_after,
              gp.game_rating_before, gp.game_rating_after,
              (SELECT json_agg(json_build_object('name', o.name, 'userId', o.user_id, 'score', o.score, 'place', o.place) ORDER BY o.seat)
                 FROM game_players o WHERE o.game_id = g.id) AS players
       FROM game_players gp JOIN games g ON g.id = gp.game_id
       WHERE gp.user_id = $1 AND ($3::timestamptz IS NULL OR g.finished_at < $3)
       ORDER BY g.finished_at DESC LIMIT $2`,
      [id, limit, before && !isNaN(Date.parse(before)) ? before : null],
    );
    return rows.map((r) => ({
      id: String(r.id),
      finishedAt: new Date(r.finished_at).toISOString(),
      source: String(r.source ?? "online"),
      mode: String(r.mode),
      pairs: Boolean(r.pairs),
      game: ratedGameOf(String(r.mode)),
      score: Number(r.score),
      place: Number(r.place),
      ratingBefore: Number(r.rating_before),
      ratingAfter: Number(r.rating_after),
      gameRatingBefore: r.game_rating_before === null ? null : Number(r.game_rating_before),
      gameRatingAfter: r.game_rating_after === null ? null : Number(r.game_rating_after),
      players: r.players ?? [],
    }));
  }

  async match(id: string) {
    if (!UUID_RE.test(id)) return null;
    const g = await this.pool.query(`SELECT id, finished_at, source, mode, khishti, pairs, pulkas FROM games WHERE id = $1`, [id]);
    if (!g.rows[0]) return null;
    const p = await this.pool.query(
      `SELECT gp.seat, gp.name, gp.user_id, gp.score, gp.place, gp.rating_before, gp.rating_after,
              gp.game_rating_before, gp.game_rating_after, u.avatar_version
       FROM game_players gp LEFT JOIN users u ON u.id = gp.user_id WHERE gp.game_id = $1 ORDER BY gp.seat`,
      [id],
    );
    const r = g.rows[0];
    return {
      id: String(r.id),
      finishedAt: new Date(r.finished_at).toISOString(),
      source: String(r.source ?? "online"),
      mode: String(r.mode),
      game: ratedGameOf(String(r.mode)),
      khishti: Number(r.khishti),
      pairs: Boolean(r.pairs),
      pulkas: r.pulkas ?? [],
      players: p.rows.map((x) => ({
        seat: Number(x.seat),
        name: String(x.name),
        userId: x.user_id ? String(x.user_id) : null,
        bot: !x.user_id,
        avatarUrl: x.user_id ? `/api/users/${x.user_id}/avatar?v=${x.avatar_version}` : null,
        score: Number(x.score),
        place: Number(x.place),
        ratingBefore: x.rating_before === null ? null : Number(x.rating_before),
        ratingAfter: x.rating_after === null ? null : Number(x.rating_after),
        gameRatingBefore: x.game_rating_before === null ? null : Number(x.game_rating_before),
        gameRatingAfter: x.game_rating_after === null ? null : Number(x.game_rating_after),
      })),
    };
  }

  async searchUsers(q: string, limit: number) {
    const c = cleanQuery(q);
    if (!c) return [];
    const { rows } = await this.pool.query(
      `SELECT ${USER_COLS} FROM users
       WHERE position(lower($1) in lower(nickname)) > 0
          OR position(lower($1) in lower(first_name || ' ' || last_name)) > 0
       ORDER BY (lower(nickname) = lower($1)) DESC, (lower(nickname) LIKE (lower($2) || '%')) DESC, games DESC, nickname
       LIMIT $3`,
      [c, c.replace(/[\\%_]/g, "\\$&"), limit * 3],
    );
    return rows
      .map(rowToUser)
      .map((u) => ({ u, r: matchRank(u, c) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || b.u.games - a.u.games)
      .slice(0, limit)
      .map((x) => x.u);
  }

  async sheetGet(id: string) {
    if (!UUID_RE.test(id)) return null;
    const { rows } = await this.pool.query(`SELECT data FROM offline_sheets WHERE id = $1`, [id]);
    return rows[0] ? (rows[0].data as OfflineSheet) : null;
  }

  async sheetPut(sheet: OfflineSheet, expectVersion: number | null) {
    const args = [sheet.id, sheet.createdBy, sheet.players, sheet.status, sheet.version, sheet.updatedAt, JSON.stringify(sheet)];
    if (expectVersion === null) {
      const r = await this.pool.query(
        `INSERT INTO offline_sheets (id, created_by, players, status, version, updated_at, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
        args,
      );
      return r.rowCount === 1;
    }
    const r = await this.pool.query(
      `UPDATE offline_sheets SET players = $3, status = $4, version = $5, updated_at = $6, data = $7
       WHERE id = $1 AND created_by = $2 AND version = $8`,
      [...args, expectVersion],
    );
    return r.rowCount === 1;
  }

  async sheetList(userId: string, limit: number) {
    if (!UUID_RE.test(userId)) return [];
    const { rows } = await this.pool.query(
      `SELECT data FROM offline_sheets WHERE players @> ARRAY[$1::uuid] ORDER BY updated_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map((r) => r.data as OfflineSheet);
  }

  async penalize(userId: string, amount: number, reason: string, roomCode: string, game: RatedGame | null) {
    if (!UUID_RE.test(userId)) return null;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`UPDATE users SET rating = rating - $2 WHERE id = $1 RETURNING rating`, [userId, amount]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query(`INSERT INTO rating_penalties (user_id, amount, reason, room_code, game) VALUES ($1, $2, $3, $4, $5)`, [userId, amount, reason, roomCode, game]);
      let gameRating: number | null = null;
      if (game) {
        const g = await client.query(
          `INSERT INTO user_game_ratings (user_id, game, rating) VALUES ($1, $2, $3)
           ON CONFLICT (user_id, game) DO UPDATE SET rating = user_game_ratings.rating - $4 RETURNING rating`,
          [userId, game, START_RATING - amount, amount],
        );
        gameRating = Number(g.rows[0].rating);
      }
      await client.query("COMMIT");
      return { rating: Number(rows[0].rating), gameRating };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async rateGame(game: FinishedGame) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const ids = [...new Set(game.userIds.filter((x): x is string => !!x))];
      const key = ratedGameOf(game.mode);
      const { rows } = await client.query(`SELECT ${USER_COLS} FROM users WHERE users.id = ANY($1::uuid[]) ORDER BY users.id FOR UPDATE OF users`, [ids]);
      const users = new Map(rows.map((r) => [String(r.id), rowToUser(r)]));
      // Read the game's Elo again now that the players are locked.
      const gr = await client.query(`SELECT user_id, rating, games, wins, peak FROM user_game_ratings WHERE user_id = ANY($1::uuid[]) AND game = $2`, [ids, key]);
      for (const u of users.values()) u.ratings[key] = freshRating();
      for (const r of gr.rows) {
        const u = users.get(String(r.user_id));
        if (u) u.ratings[key] = { rating: Number(r.rating), games: Number(r.games), wins: Number(r.wins), peak: Number(r.peak) };
      }
      const changes = computeChanges(game, users);
      const pl = places(game.totals, game.pairs);
      const g = await client.query(
        `INSERT INTO games (room_code, mode, totals, khishti, pairs, pulkas, source) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [game.code, game.mode, game.totals, game.khishti, Boolean(game.pairs), JSON.stringify(game.pulkas), game.source ?? "online"],
      );
      for (let i = 0; i < game.userIds.length; i++) {
        const c = changes[i];
        const uid = game.userIds[i] && users.has(game.userIds[i]!) ? game.userIds[i] : null;
        await client.query(
          `INSERT INTO game_players (game_id, seat, user_id, name, score, place, rating_before, rating_after, game_rating_before, game_rating_after)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [g.rows[0].id, i, uid, game.names[i] ?? "", game.totals[i], pl[i], c?.before ?? null, c?.after ?? null, c?.game?.before ?? null, c?.game?.after ?? null],
        );
        if (uid && c) {
          const won = pl[i] === 1 ? 1 : 0;
          await client.query(
            `UPDATE users SET rating = $2, games = games + 1, wins = wins + $3, peak = GREATEST(peak, $2) WHERE id = $1`,
            [uid, c.after, won],
          );
          if (c.game) {
            await client.query(
              `INSERT INTO user_game_ratings (user_id, game, rating, games, wins, peak) VALUES ($1, $2, $3, 1, $4, GREATEST($3, ${START_RATING}))
               ON CONFLICT (user_id, game) DO UPDATE SET rating = $3, games = user_game_ratings.games + 1,
                 wins = user_game_ratings.wins + $4, peak = GREATEST(user_game_ratings.peak, $3)`,
              [uid, c.game.key, c.game.after, won],
            );
          }
        }
      }
      await client.query("COMMIT");
      return { matchId: String(g.rows[0].id), changes };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
}

function nickConflict(e: unknown): unknown {
  return (e as { code?: string })?.code === "23505" ? new InputError("That nickname is taken") : e;
}

export function makeStore(): Store {
  const url = process.env.DATABASE_URL;
  return url ? new PgStore(url) : new MemoryStore();
}
