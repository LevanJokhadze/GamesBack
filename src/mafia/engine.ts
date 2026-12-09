// Mafia: a voice game of hidden roles for 6-12 players. The server runs the clock: every phase
// has an end time, and the room calls mafiaTick() when it passes. Players only send intents.
//
// Flow (the house rules):
//   Night 1  "intro": everyone sees their own card, the mafia see each other's cards. No talking.
//   Day 1    introductions: one minute each, in seat order, "finish" ends a speech early.
//   Night    the mafia pick a victim (the Don's pick wins), the detective checks one player for
//            mafia, the doctor heals one player (never the same person twice), the Don looks for
//            the detective.
//   Day 2+   dawn news and the victim's 30 s last words; from day 3 a one-minute open talk; then
//            one minute each (the next player opens the table every day), and after each speech
//            the speaker may name a candidate. One candidate: everyone is asked again, and if
//            nobody adds one the candidate is out. Several: one minute of defence each, then a
//            vote; a tie gets 30 s more each and a second vote, and a second tie means nobody
//            leaves. The player voted out gets 30 s of last words.
// Only the player whose turn it is may talk. Talking out of turn costs a foul and opens the mic
// for 15 s; the fourth foul removes the player at once.
// The town wins when every mafia member is out; the mafia win when they are as many as the rest.

import { rng } from "../engine/cards";
import { RuleError } from "../engine/game";

export type MafiaRole = "don" | "mafia" | "maniac" | "detective" | "doctor" | "civilian";
export type MafiaWinner = "town" | "mafia" | "maniac";

export type MafiaPhase =
  | "intro"
  | "dawn"
  | "lastWill"
  | "discussion"
  | "speech"
  | "nominate"
  | "reask"
  | "defense"
  | "vote"
  | "evict"
  | "nightMafia"
  | "nightManiac"
  | "nightDetective"
  | "nightDoctor"
  | "nightDon"
  | "gameOver";

export type MafiaAction =
  | { t: "finish" }
  | { t: "nominate"; seat: number | null }
  | { t: "vote"; seat: number }
  | { t: "pick"; seat: number }
  | { t: "lock" }
  | { t: "check"; seat: number }
  | { t: "heal"; seat: number }
  | { t: "foul" }
  /** evict: should all the players tied twice leave the game? */
  | { t: "evict"; yes: boolean };

/** Something everyone sees in the game log. */
export interface MafiaEvent {
  day: number;
  kind:
    | "killed" // found dead in the morning
    | "quiet" // nobody died in the night
    | "nominated"
    | "noCandidates"
    | "votes" // a vote's result; `votes` = votes per candidate
    | "tie"
    | "noElimination"
    | "evictVote" // the "all leave?" question; `yes` of `need`
    | "eliminated" // voted out (or the only candidate)
    | "foul"
    | "foulOut" // fourth foul
    | "win";
  seat?: number;
  by?: number;
  votes?: { seat: number; n: number }[];
  fouls?: number;
  winner?: MafiaWinner;
  yes?: number;
  need?: number;
}

/** A night check, seen only by the player who made it. */
export interface MafiaCheck {
  night: number;
  seat: number;
  /** Detective: the player is mafia. Don: the player is the detective. */
  hit: boolean;
}

export interface MafiaDurations {
  intro: number;
  dawn: number;
  lastWill: number;
  discussion: number;
  speech: number;
  nominate: number;
  reask: number;
  defense: number;
  tieDefense: number;
  vote: number;
  evict: number;
  nightMafia: number;
  nightRole: number;
  /** How long a night turn lasts when its player is dead or a bot (random up to twice this). */
  nightIdle: number;
  /** How long a result stays on screen before the next turn. */
  linger: number;
  foul: number;
  bot: number;
}

export const MAFIA_DURATIONS: MafiaDurations = {
  intro: 20_000,
  dawn: 7_000,
  lastWill: 30_000,
  discussion: 60_000,
  speech: 60_000,
  nominate: 15_000,
  reask: 15_000,
  defense: 30_000,
  tieDefense: 30_000,
  vote: 20_000,
  evict: 15_000,
  nightMafia: 30_000,
  nightRole: 20_000,
  nightIdle: 4_000,
  linger: 2_500,
  foul: 15_000,
  bot: 2_000,
};

export const MAFIA_MIN_SEATS = 6;
export const MAFIA_MAX_SEATS = 12;
export const MAFIA_DEFAULT_SEATS = 6;
export const MAFIA_MAX_FOULS = 4;

export interface MafiaState {
  kind: "mafia";
  n: number;
  roles: MafiaRole[];
  alive: boolean[];
  bots: boolean[];
  fouls: number[];
  /** Out of turn the mic is open for this seat until this time (a foul was taken). */
  talkUntil: number[];
  /** Day number; night k comes before day k (night 1 is the introduction). */
  day: number;
  phase: MafiaPhase;
  startedAt: number;
  endsAt: number;
  /** Speaker of a speech, defence or last words; the actor of a nomination. */
  speaker: number;
  /** Players still to speak (speeches or defences) after the current one. */
  queue: number[];
  /** Today's candidates, in the order they were named. */
  nominees: number[];
  /** Who named each candidate (same order). */
  nominators: number[];
  /** Speakers who already named someone or said "no candidate" today. */
  decided: boolean[];
  /** reask: who already answered. vote: who already voted. */
  answered: boolean[];
  /** vote: the candidate each seat voted for. */
  votes: (number | null)[];
  /** Second vote after a tie. */
  tieRound: boolean;
  /** evict: each seat's answer to "should all of them leave?" */
  evictYes: boolean[];
  /** Night: the mafia's current picks (seen by the mafia) and who locked in. */
  mafiaPicks: (number | null)[];
  mafiaLocked: boolean[];
  /** Night: the victim chosen by the mafia and the player healed. */
  target: number | null;
  /** Night: the maniac's victim. */
  maniacTarget: number | null;
  healed: number | null;
  /** Everyone the doctor ever healed (nobody can be healed twice). */
  healHistory: number[];
  detectiveChecks: MafiaCheck[];
  donChecks: MafiaCheck[];
  /** The night role's choice this turn (Don, maniac, detective, doctor), once made. */
  nightPick: number | null;
  /** After the last words: start the day or fall into night. */
  then: "day" | "night";
  log: MafiaEvent[];
  winner: MafiaWinner | null;
  seed: number;
  rngN: number;
  dur: MafiaDurations;
}

const MAFIA_TEAM: MafiaRole[] = ["don", "mafia"];
export const isMafiaRole = (r: MafiaRole) => MAFIA_TEAM.includes(r);

/** Roles at a table of n: the Don and 1-3 mafia, from 10 players a maniac, a detective, a doctor,
 * the rest civilians. 11 players (as in the video): Don, 2 mafia, maniac, detective, doctor, 5 civilians. */
export function mafiaRoles(n: number): MafiaRole[] {
  const mafia = n >= 12 ? 3 : n >= 9 ? 2 : 1;
  const roles: MafiaRole[] = ["don", ...Array<MafiaRole>(mafia).fill("mafia"), ...(n >= 10 ? (["maniac"] as MafiaRole[]) : []), "detective", "doctor"];
  while (roles.length < n) roles.push("civilian");
  return roles;
}

function rand(s: MafiaState): number {
  s.rngN++;
  return rng((s.seed ^ Math.imul(s.rngN, 0x9e3779b1)) >>> 0)();
}
function pickOne<T>(s: MafiaState, arr: T[]): T | undefined {
  if (!arr.length) return undefined;
  return arr[Math.floor(rand(s) * arr.length) % arr.length];
}

export function newMafia(opts: { seats: number; bots: boolean[]; now?: number; durations?: Partial<MafiaDurations> }, seed = Date.now()): MafiaState {
  const n = opts.seats;
  if (n < MAFIA_MIN_SEATS || n > MAFIA_MAX_SEATS) throw new RuleError("Mafia needs 6 to 12 players");
  const now = opts.now ?? Date.now();
  const s: MafiaState = {
    kind: "mafia",
    n,
    roles: [],
    alive: Array(n).fill(true),
    bots: opts.bots.slice(0, n),
    fouls: Array(n).fill(0),
    talkUntil: Array(n).fill(0),
    day: 1,
    phase: "intro",
    startedAt: now,
    endsAt: now,
    speaker: -1,
    queue: [],
    nominees: [],
    nominators: [],
    decided: Array(n).fill(false),
    answered: Array(n).fill(false),
    votes: Array(n).fill(null),
    tieRound: false,
    evictYes: Array(n).fill(false),
    mafiaPicks: Array(n).fill(null),
    mafiaLocked: Array(n).fill(false),
    target: null,
    maniacTarget: null,
    healed: null,
    healHistory: [],
    detectiveChecks: [],
    donChecks: [],
    nightPick: null,
    then: "day",
    log: [],
    winner: null,
    seed: seed >>> 0,
    rngN: 0,
    dur: { ...MAFIA_DURATIONS, ...opts.durations },
  };
  // Deal the roles.
  const roles = mafiaRoles(n);
  for (let i = roles.length - 1; i > 0; i--) {
    const j = Math.floor(rand(s) * (i + 1)) % (i + 1);
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }
  s.roles = roles;
  enter(s, "intro", now, s.dur.intro);
  return s;
}

function clone(s: MafiaState): MafiaState {
  return JSON.parse(JSON.stringify(s)) as MafiaState;
}

function enter(s: MafiaState, phase: MafiaPhase, now: number, ms: number): void {
  s.phase = phase;
  s.startedAt = now;
  s.endsAt = now + ms;
}

const seatOf = (s: MafiaState, role: MafiaRole) => s.roles.indexOf(role);
const aliveSeats = (s: MafiaState) => s.alive.map((a, i) => (a ? i : -1)).filter((i) => i >= 0);
const aliveMafia = (s: MafiaState) => aliveSeats(s).filter((i) => isMafiaRole(s.roles[i]));

/** Alive players in seat order, starting from the one who opens the table on this day. */
function dayOrder(s: MafiaState): number[] {
  const out: number[] = [];
  const start = (s.day - 1) % s.n;
  for (let k = 0; k < s.n; k++) {
    const i = (start + k) % s.n;
    if (s.alive[i]) out.push(i);
  }
  return out;
}

/** Ends the game if a side has won; returns true when it is over.
 * Town: the mafia and the maniac are gone. Maniac: alive with at most one other player.
 * Mafia: the maniac is gone and the mafia are as many as the rest. */
function checkWin(s: MafiaState): boolean {
  const alive = aliveSeats(s).length;
  const m = aliveMafia(s).length;
  const maniac = aliveSeats(s).some((i) => s.roles[i] === "maniac");
  const winner: MafiaWinner | null =
    m === 0 && !maniac ? "town" : maniac && alive <= 2 ? "maniac" : !maniac && m >= alive - m ? "mafia" : null;
  if (!winner) return false;
  s.winner = winner;
  s.log.push({ day: s.day, kind: "win", winner });
  s.phase = "gameOver";
  s.speaker = -1;
  s.queue = [];
  s.endsAt = 0;
  return true;
}

/** Can this seat talk right now (its turn, the open talk, or a foul it took)? */
export function mafiaCanTalk(s: MafiaState, seat: number, now = Date.now()): boolean {
  if (s.phase === "gameOver") return true;
  if (seat < 0 || seat >= s.n) return false;
  if (s.phase === "lastWill" && seat === s.speaker) return true;
  if (!s.alive[seat] || isNight(s.phase)) return false;
  if ((s.phase === "speech" || s.phase === "defense") && seat === s.speaker) return true;
  if (s.phase === "discussion") return true;
  return s.talkUntil[seat] > now;
}

export const isNight = (p: MafiaPhase) =>
  p === "intro" || p === "nightMafia" || p === "nightDon" || p === "nightManiac" || p === "nightDetective" || p === "nightDoctor";

// ---------- Phase changes ----------

function startDay(s: MafiaState, now: number): void {
  s.nominees = [];
  s.nominators = [];
  s.decided = Array(s.n).fill(false);
  s.tieRound = false;
  startSpeeches(s, now);
}

function startSpeeches(s: MafiaState, now: number): void {
  const order = dayOrder(s);
  s.speaker = order[0];
  s.queue = order.slice(1);
  enter(s, "speech", now, speakMs(s, s.speaker, s.dur.speech));
}

function speakMs(s: MafiaState, seat: number, ms: number): number {
  return s.bots[seat] ? s.dur.bot : ms;
}

/** The current speech is over: let the speaker name a candidate, or go to the next speaker. */
function afterSpeech(s: MafiaState, now: number): void {
  if (s.day >= 2 && !s.decided[s.speaker] && s.alive[s.speaker]) {
    if (s.bots[s.speaker]) botNominate(s, s.speaker);
    else {
      enter(s, "nominate", now, s.dur.nominate);
      return;
    }
  }
  nextSpeaker(s, now);
}

function nextSpeaker(s: MafiaState, now: number): void {
  s.queue = s.queue.filter((i) => s.alive[i]);
  const next = s.queue.shift();
  if (next !== undefined) {
    s.speaker = next;
    enter(s, "speech", now, speakMs(s, next, s.dur.speech));
    return;
  }
  s.speaker = -1;
  if (s.day === 1) return startNight(s, now);
  resolveNominations(s, now);
}

function resolveNominations(s: MafiaState, now: number): void {
  s.nominees = s.nominees.filter((i) => s.alive[i]);
  if (s.nominees.length === 0) {
    s.log.push({ day: s.day, kind: "noCandidates" });
    return startNight(s, now);
  }
  if (s.nominees.length === 1) {
    // Rule 1: ask everyone whether they name anyone else too.
    s.answered = s.alive.map((a) => !a);
    for (const i of aliveSeats(s)) if (s.bots[i]) s.answered[i] = true;
    enter(s, "reask", now, s.dur.reask);
    settle(s, now);
    return;
  }
  startDefense(s, s.nominees.slice(), now);
}

function startDefense(s: MafiaState, who: number[], now: number): void {
  s.speaker = who[0];
  s.queue = who.slice(1);
  enter(s, "defense", now, speakMs(s, s.speaker, s.tieRound ? s.dur.tieDefense : s.dur.defense));
}

function nextDefense(s: MafiaState, now: number): void {
  s.queue = s.queue.filter((i) => s.alive[i]);
  const next = s.queue.shift();
  if (next !== undefined) {
    s.speaker = next;
    enter(s, "defense", now, speakMs(s, next, s.tieRound ? s.dur.tieDefense : s.dur.defense));
    return;
  }
  s.speaker = -1;
  startVote(s, now);
}

function startVote(s: MafiaState, now: number): void {
  s.nominees = s.nominees.filter((i) => s.alive[i]);
  if (s.nominees.length < 2) return startNight(s, now);
  s.votes = Array(s.n).fill(null);
  s.answered = s.alive.map((a) => !a);
  for (const i of aliveSeats(s)) if (s.bots[i]) botVote(s, i);
  enter(s, "vote", now, s.dur.vote);
  settle(s, now);
}

function tally(s: MafiaState, now: number): void {
  // As at the table: a player who doesn't raise a hand gives the vote to the last candidate.
  const last = s.nominees[s.nominees.length - 1];
  for (const i of aliveSeats(s)) if (s.votes[i] === null) s.votes[i] = last;
  const counts = s.nominees.map((seat) => ({ seat, n: s.votes.filter((v) => v === seat).length }));
  s.log.push({ day: s.day, kind: "votes", votes: counts });
  const top = Math.max(...counts.map((c) => c.n));
  const leaders = counts.filter((c) => c.n === top).map((c) => c.seat);
  if (leaders.length === 1) return eliminate(s, leaders[0], now);
  if (!s.tieRound) {
    // Rule 6: a tie is asked again (with 30 s more for each tied candidate).
    s.log.push({ day: s.day, kind: "tie" });
    s.tieRound = true;
    s.nominees = leaders;
    startDefense(s, leaders, now);
    return;
  }
  // Tied again: ask whether all of them should leave (more than half of the table must agree).
  s.nominees = leaders;
  s.evictYes = Array(s.n).fill(false);
  s.answered = s.alive.map((a) => !a);
  for (const i of aliveSeats(s)) if (s.bots[i]) botEvict(s, i);
  enter(s, "evict", now, s.dur.evict);
  settle(s, now);
}

function evictNeed(s: MafiaState): number {
  return Math.floor(aliveSeats(s).length / 2) + 1;
}

function endEvict(s: MafiaState, now: number): void {
  const yes = s.evictYes.filter((y, i) => y && s.alive[i]).length;
  const need = evictNeed(s);
  s.log.push({ day: s.day, kind: "evictVote", yes, need });
  if (yes < need) {
    s.log.push({ day: s.day, kind: "noElimination" });
    return startNight(s, now);
  }
  eliminateAll(s, s.nominees.filter((i) => s.alive[i]), now);
}

function eliminate(s: MafiaState, seat: number, now: number): void {
  eliminateAll(s, [seat], now);
}

/** Voted out (one or several): each one says last words, then night falls. */
function eliminateAll(s: MafiaState, seats: number[], now: number): void {
  for (const seat of seats) {
    s.alive[seat] = false;
    s.log.push({ day: s.day, kind: "eliminated", seat });
  }
  if (checkWin(s)) return;
  s.then = "night";
  lastWords(s, seats, now);
}

function lastWords(s: MafiaState, seats: number[], now: number): void {
  s.speaker = seats[0];
  s.queue = seats.slice(1);
  enter(s, "lastWill", now, speakMs(s, s.speaker, s.dur.lastWill));
}

function startNight(s: MafiaState, now: number): void {
  s.speaker = -1;
  s.queue = [];
  s.nominees = [];
  s.nominators = [];
  s.target = null;
  s.maniacTarget = null;
  s.healed = null;
  s.mafiaPicks = Array(s.n).fill(null);
  s.mafiaLocked = Array(s.n).fill(false);
  s.talkUntil = Array(s.n).fill(0);
  for (const i of aliveMafia(s)) if (s.bots[i]) botMafiaPick(s, i);
  enter(s, "nightMafia", now, s.dur.nightMafia);
  settle(s, now);
}

type NightTurn = "nightDon" | "nightManiac" | "nightDetective" | "nightDoctor";

/** The next night turn; a dead or bot player's turn still takes a short random time. */
function nightTurn(s: MafiaState, phase: NightTurn, role: MafiaRole, now: number): void {
  s.nightPick = null;
  const seat = seatOf(s, role);
  const human = seat >= 0 && s.alive[seat] && !s.bots[seat];
  const idle = s.dur.nightIdle + Math.floor(rand(s) * s.dur.nightIdle);
  enter(s, phase, now, human ? s.dur.nightRole : idle);
  if (seat >= 0 && s.alive[seat] && s.bots[seat]) {
    if (phase === "nightDetective") botCheck(s, seat, "detective");
    else if (phase === "nightDoctor") botHeal(s, seat);
    else if (phase === "nightManiac") botManiac(s, seat);
    else botCheck(s, seat, "don");
  }
}

function endMafiaTurn(s: MafiaState, now: number): void {
  const team = aliveMafia(s);
  const don = team.find((i) => s.roles[i] === "don");
  let target: number | null = null;
  if (don !== undefined && s.mafiaPicks[don] !== null) target = s.mafiaPicks[don];
  else {
    // Without the Don's pick, the most picked victim (the first mafia seat breaks a tie).
    const picks = team.map((i) => s.mafiaPicks[i]).filter((x): x is number => x !== null);
    let best = -1;
    for (const p of picks) if (best < 0 || picks.filter((x) => x === p).length > picks.filter((x) => x === best).length) best = p;
    target = best >= 0 ? best : null;
  }
  s.target = target !== null && s.alive[target] ? target : null;
  nightTurn(s, "nightDon", "don", now);
}

/** After the Don: the maniac, who sleeps through the first night (the one after day 1). */
function afterDon(s: MafiaState, now: number): void {
  if (s.day >= 2 && s.roles.includes("maniac")) nightTurn(s, "nightManiac", "maniac", now);
  else nightTurn(s, "nightDetective", "detective", now);
}

function dawn(s: MafiaState, now: number): void {
  s.day++;
  // The mafia's and the maniac's victims die, unless the doctor saved them.
  const dead = [...new Set([s.target, s.maniacTarget])]
    .filter((x): x is number => x !== null && x !== s.healed && s.alive[x])
    .sort((a, b) => a - b);
  s.nightPick = null;
  s.mafiaPicks = Array(s.n).fill(null);
  s.mafiaLocked = Array(s.n).fill(false);
  for (const d of dead) {
    s.alive[d] = false;
    s.log.push({ day: s.day, kind: "killed", seat: d });
  }
  if (!dead.length) s.log.push({ day: s.day, kind: "quiet" });
  s.speaker = dead[0] ?? -1;
  s.queue = dead.slice(1);
  if (checkWin(s)) return;
  enter(s, "dawn", now, s.dur.dawn);
}

/** Multi-player phases end a moment after everyone has answered. */
function settle(s: MafiaState, now: number): void {
  let done = false;
  if (s.phase === "reask" || s.phase === "vote" || s.phase === "evict") done = s.answered.every(Boolean);
  else if (s.phase === "nightMafia") done = aliveMafia(s).every((i) => s.mafiaLocked[i]);
  if (done) s.endsAt = Math.min(s.endsAt, now + s.dur.linger);
}

/** The clock ran out for the current phase. */
export function mafiaTick(prev: MafiaState, now = Date.now()): MafiaState {
  if (prev.phase === "gameOver" || now < prev.endsAt) return prev;
  const s = clone(prev);
  switch (s.phase) {
    case "intro":
      startSpeeches(s, now);
      break;
    case "dawn":
      if (s.speaker >= 0) {
        s.then = "day";
        enter(s, "lastWill", now, speakMs(s, s.speaker, s.dur.lastWill));
      } else startDay(s, now);
      break;
    case "lastWill":
      if (s.queue.length) lastWords(s, s.queue, now);
      else if (s.then === "night") startNight(s, now);
      else startDay(s, now);
      break;
    case "discussion":
      startSpeeches(s, now);
      break;
    case "speech":
      afterSpeech(s, now);
      break;
    case "nominate":
      s.decided[s.speaker] = true;
      nextSpeaker(s, now);
      break;
    case "reask":
      if (s.nominees.length === 1) eliminate(s, s.nominees[0], now);
      else if (s.nominees.length === 0) startNight(s, now);
      else startDefense(s, s.nominees.slice(), now);
      break;
    case "defense":
      nextDefense(s, now);
      break;
    case "vote":
      tally(s, now);
      break;
    case "evict":
      endEvict(s, now);
      break;
    case "nightMafia":
      endMafiaTurn(s, now);
      break;
    // The night in the video's order: mafia, Don, maniac, detective, doctor.
    case "nightDon":
      afterDon(s, now);
      break;
    case "nightManiac":
      nightTurn(s, "nightDetective", "detective", now);
      break;
    case "nightDetective":
      nightTurn(s, "nightDoctor", "doctor", now);
      break;
    case "nightDoctor":
      dawn(s, now);
      break;
  }
  return s;
}

// ---------- Player actions ----------

function canNominate(s: MafiaState, by: number, seat: number): boolean {
  return seat >= 0 && seat < s.n && seat !== by && s.alive[seat] && !s.nominees.includes(seat);
}

function addNominee(s: MafiaState, by: number, seat: number): void {
  s.nominees.push(seat);
  s.nominators.push(by);
  s.log.push({ day: s.day, kind: "nominated", seat, by });
}

export function applyMafia(prev: MafiaState, seat: number, a: MafiaAction, now = Date.now()): MafiaState {
  if (prev.phase === "gameOver") throw new RuleError("The game is over");
  if (seat < 0 || seat >= prev.n) throw new RuleError("You are watching this game");
  const s = clone(prev);
  const role = s.roles[seat];
  const alive = s.alive[seat];
  switch (a.t) {
    case "finish": {
      if (seat !== s.speaker || !(s.phase === "speech" || s.phase === "defense" || s.phase === "lastWill")) throw new RuleError("Not your turn");
      s.endsAt = now;
      return mafiaTick(s, now);
    }
    case "nominate": {
      if (!alive) throw new RuleError("You are out of the game");
      const target = a.seat === null ? null : Number(a.seat);
      if (s.phase === "speech" || s.phase === "nominate") {
        if (seat !== s.speaker || s.day < 2) throw new RuleError("Not your turn");
        if (s.decided[seat]) throw new RuleError("You already answered");
        if (target !== null && !canNominate(s, seat, target)) throw new RuleError("You can't name that player");
        s.decided[seat] = true;
        if (target !== null) addNominee(s, seat, target);
        if (s.phase === "nominate") {
          s.endsAt = now;
          return mafiaTick(s, now);
        }
        return s;
      }
      if (s.phase === "reask") {
        if (s.answered[seat]) throw new RuleError("You already answered");
        if (target !== null && !canNominate(s, seat, target)) throw new RuleError("You can't name that player");
        s.answered[seat] = true;
        if (target !== null) addNominee(s, seat, target);
        settle(s, now);
        return s;
      }
      throw new RuleError("Not now");
    }
    case "vote": {
      if (s.phase !== "vote") throw new RuleError("Not voting now");
      if (!alive) throw new RuleError("You are out of the game");
      const target = Number(a.seat);
      if (!s.nominees.includes(target)) throw new RuleError("Vote for a candidate");
      s.votes[seat] = target;
      s.answered[seat] = true;
      settle(s, now);
      return s;
    }
    case "pick":
    case "lock": {
      if (a.t === "pick" && s.phase === "nightManiac") {
        if (!alive || role !== "maniac") throw new RuleError("Not your turn");
        if (s.nightPick !== null) throw new RuleError("You already chose tonight");
        const target = Number(a.seat);
        if (!(target >= 0 && target < s.n) || target === seat || !s.alive[target]) throw new RuleError("Pick another player");
        maniacPick(s, target);
        s.endsAt = Math.min(s.endsAt, now + s.dur.linger);
        return s;
      }
      if (s.phase !== "nightMafia") throw new RuleError("Not now");
      if (!alive || !isMafiaRole(role)) throw new RuleError("Not your turn");
      if (s.mafiaLocked[seat]) throw new RuleError("You already locked in");
      if (a.t === "pick") {
        const target = Number(a.seat);
        if (!(target >= 0 && target < s.n) || !s.alive[target] || isMafiaRole(s.roles[target])) throw new RuleError("Pick another player");
        s.mafiaPicks[seat] = target;
        return s;
      }
      if (s.mafiaPicks[seat] === null) throw new RuleError("Pick someone first");
      s.mafiaLocked[seat] = true;
      settle(s, now);
      return s;
    }
    case "check": {
      const asDetective = s.phase === "nightDetective" && role === "detective";
      const asDon = s.phase === "nightDon" && role === "don";
      if (!alive || !(asDetective || asDon)) throw new RuleError("Not your turn");
      if (s.nightPick !== null) throw new RuleError("You already checked tonight");
      const target = Number(a.seat);
      if (!(target >= 0 && target < s.n) || target === seat || !s.alive[target]) throw new RuleError("Pick another player");
      check(s, target, asDetective ? "detective" : "don");
      s.endsAt = Math.min(s.endsAt, now + s.dur.linger * 2);
      return s;
    }
    case "heal": {
      if (s.phase !== "nightDoctor" || role !== "doctor" || !alive) throw new RuleError("Not your turn");
      if (s.nightPick !== null) throw new RuleError("You already chose tonight");
      const target = Number(a.seat);
      if (!(target >= 0 && target < s.n) || !s.alive[target]) throw new RuleError("Pick another player");
      if (s.healHistory.includes(target)) throw new RuleError("You can't heal the same player twice");
      heal(s, target);
      s.endsAt = Math.min(s.endsAt, now + s.dur.linger);
      return s;
    }
    case "evict": {
      if (s.phase !== "evict") throw new RuleError("Not now");
      if (!alive) throw new RuleError("You are out of the game");
      if (s.answered[seat]) throw new RuleError("You already answered");
      s.evictYes[seat] = !!a.yes;
      s.answered[seat] = true;
      settle(s, now);
      return s;
    }
    case "foul": {
      if (!alive) throw new RuleError("You are out of the game");
      if (isNight(s.phase)) throw new RuleError("Nobody talks at night");
      if (mafiaCanTalk(s, seat, now)) throw new RuleError("You can talk now");
      s.fouls[seat]++;
      if (s.fouls[seat] >= MAFIA_MAX_FOULS) {
        foulOut(s, seat, now);
        return s;
      }
      s.talkUntil[seat] = now + s.dur.foul;
      s.log.push({ day: s.day, kind: "foul", seat, fouls: s.fouls[seat] });
      return s;
    }
  }
  throw new RuleError("Unknown move");
}

function check(s: MafiaState, target: number, as: "detective" | "don"): void {
  s.nightPick = target;
  if (as === "detective") s.detectiveChecks.push({ night: s.day + 1, seat: target, hit: isMafiaRole(s.roles[target]) });
  else s.donChecks.push({ night: s.day + 1, seat: target, hit: s.roles[target] === "detective" });
}

function maniacPick(s: MafiaState, target: number): void {
  s.nightPick = target;
  s.maniacTarget = target;
}

function heal(s: MafiaState, target: number): void {
  s.nightPick = target;
  s.healed = target;
  s.healHistory.push(target);
}

/** The fourth foul: out at once, with no last words. Someone already left, so if that leaves
 * fewer than two candidates nobody else is voted out today. */
function foulOut(s: MafiaState, seat: number, now: number): void {
  s.alive[seat] = false;
  s.talkUntil[seat] = 0;
  s.log.push({ day: s.day, kind: "foulOut", seat, fouls: s.fouls[seat] });
  if (checkWin(s)) return;
  s.queue = s.queue.filter((i) => i !== seat);
  const idx = s.nominees.indexOf(seat);
  if (idx >= 0) {
    s.nominees.splice(idx, 1);
    s.nominators.splice(idx, 1);
  }
  if (s.phase === "vote") {
    s.answered[seat] = true;
    s.votes[seat] = null;
    // Votes for the player who left can be given again.
    s.votes.forEach((v, i) => {
      if (v === seat) {
        s.votes[i] = null;
        if (!s.bots[i]) s.answered[i] = false;
        else botVote(s, i);
      }
    });
    if (s.nominees.length < 2) return startNight(s, now);
    settle(s, now);
    return;
  }
  if (s.phase === "reask" || s.phase === "evict") {
    s.answered[seat] = true;
    s.evictYes[seat] = false;
    settle(s, now);
    return;
  }
  if (s.speaker !== seat) return;
  if (s.phase === "defense") nextDefense(s, now);
  else if (s.phase === "speech" || s.phase === "nominate") nextSpeaker(s, now);
}

// ---------- Bots ----------

function botNominate(s: MafiaState, seat: number): void {
  s.decided[seat] = true;
  if (rand(s) > 0.35) return;
  const mafia = isMafiaRole(s.roles[seat]);
  const options = aliveSeats(s).filter((i) => canNominate(s, seat, i) && !(mafia && isMafiaRole(s.roles[i])));
  const t = pickOne(s, options);
  if (t !== undefined) addNominee(s, seat, t);
}

function botVote(s: MafiaState, seat: number): void {
  const mafia = isMafiaRole(s.roles[seat]);
  const options = s.nominees.filter((i) => i !== seat && !(mafia && isMafiaRole(s.roles[i])));
  const t = pickOne(s, options.length ? options : s.nominees.filter((i) => i !== seat));
  s.votes[seat] = t ?? null;
  s.answered[seat] = true;
}

function botEvict(s: MafiaState, seat: number): void {
  const mafia = isMafiaRole(s.roles[seat]);
  // Bots agree when none of the tied players is on their own side.
  s.evictYes[seat] = !s.nominees.includes(seat) && !(mafia && s.nominees.some((i) => isMafiaRole(s.roles[i]))) && rand(s) < 0.6;
  s.answered[seat] = true;
}

function botManiac(s: MafiaState, seat: number): void {
  const t = pickOne(s, aliveSeats(s).filter((i) => i !== seat));
  if (t !== undefined) maniacPick(s, t);
}

function botMafiaPick(s: MafiaState, seat: number): void {
  // Follow a partner's pick if there is one.
  const partner = aliveMafia(s).map((i) => s.mafiaPicks[i]).find((p) => p !== null);
  const options = aliveSeats(s).filter((i) => !isMafiaRole(s.roles[i]));
  s.mafiaPicks[seat] = partner ?? pickOne(s, options) ?? null;
  s.mafiaLocked[seat] = s.mafiaPicks[seat] !== null;
}

function botCheck(s: MafiaState, seat: number, as: "detective" | "don"): void {
  const done = (as === "detective" ? s.detectiveChecks : s.donChecks).map((c) => c.seat);
  const options = aliveSeats(s).filter((i) => i !== seat && !done.includes(i) && !(as === "don" && isMafiaRole(s.roles[i])));
  const t = pickOne(s, options);
  if (t !== undefined) check(s, t, as);
}

function botHeal(s: MafiaState, seat: number): void {
  const options = aliveSeats(s).filter((i) => !s.healHistory.includes(i));
  const t = rand(s) < 0.3 && options.includes(seat) ? seat : pickOne(s, options);
  if (t !== undefined) heal(s, t);
}

// ---------- What each player sees ----------

export function mafiaView(s: MafiaState, you: number | null, now = Date.now()) {
  const me = you !== null && you >= 0 && you < s.n ? you : null;
  const myRole = me !== null ? s.roles[me] : null;
  const over = s.phase === "gameOver";
  const iAmMafia = myRole !== null && isMafiaRole(myRole);
  const roles = s.roles.map((r, i) => (over || i === me || (iAmMafia && isMafiaRole(r)) ? r : null));
  const night = isNight(s.phase);
  return {
    kind: "mafia" as const,
    n: s.n,
    day: s.day,
    phase: s.phase,
    startedAt: s.startedAt,
    endsAt: s.endsAt,
    speaker: s.speaker,
    queue: s.queue,
    alive: s.alive,
    fouls: s.fouls,
    talkUntil: s.talkUntil,
    roles,
    myRole,
    nominees: s.nominees,
    nominators: s.nominators,
    /** Has this speaker already named a candidate / said none today. */
    decided: me !== null ? s.decided[me] : false,
    /** reask / vote: who already answered (not what). */
    answered: s.phase === "reask" || s.phase === "vote" || s.phase === "evict" ? s.answered : null,
    myEvict: me !== null && s.phase === "evict" && s.answered[me] ? s.evictYes[me] : null,
    evictNeed: s.phase === "evict" ? evictNeed(s) : 0,
    myVote: me !== null && s.phase === "vote" ? s.votes[me] : null,
    tieRound: s.tieRound,
    /** The mafia see each other's picks live. */
    mafiaPicks: iAmMafia && s.phase === "nightMafia" ? s.mafiaPicks : null,
    mafiaLocked: iAmMafia && s.phase === "nightMafia" ? s.mafiaLocked : null,
    /** The night role's own choice this turn. */
    nightPick:
      me !== null &&
      ((s.phase === "nightDetective" && myRole === "detective") ||
        (s.phase === "nightDoctor" && myRole === "doctor") ||
        (s.phase === "nightDon" && myRole === "don") ||
        (s.phase === "nightManiac" && myRole === "maniac"))
        ? s.nightPick
        : null,
    checks: myRole === "detective" ? s.detectiveChecks : myRole === "don" ? s.donChecks : [],
    healHistory: myRole === "doctor" ? s.healHistory : [],
    canTalk: Array.from({ length: s.n }, (_, i) => mafiaCanTalk(s, i, now)),
    night,
    log: s.log,
    winner: s.winner,
    durations: { foul: s.dur.foul },
  };
}
