// Chip Joker ("ჯოკერი ჩიპებზე"): Joker played for play chips.
//
// Rules (the person's rules text of 2026-12-10, gaps filled in; see README):
// - 40 cards: A down to 6 in all four suits (36) plus 4 jokers. Everyone gets 10 cards, so all
//   40 are dealt and the player left of the dealer names trump from their first 3 cards.
// - The table agrees a stake (a multiple of 10), the starting chips and the khishti penalty %.
// - Bidding works like Joker (the bids may never add up to 10). Each bid costs bid x stake, paid
//   into the deal's pot at once (bids 3,2,5,4 at stake 10 -> pot 140).
// - A player who takes exactly their bid gets bid/10 of the pot (bid 5 -> 50% -> 70).
// - What is left in the pot is frozen in the bank.
// - Khishti (bid 1+ and took nothing) also pays a penalty of 20/30/50% of the pot to the bank.
// - After 4 pulkas (4 deals each) the two richest play a final, 20 cards each. Whoever takes more
//   tricks wins the bank and is the champion; 10-10 adds a blind (one stake each) to the bank and
//   the final is dealt again.
// - All-in: before their first card of the final a finalist may declare an exact number of tricks
//   with all their chips. The opponent calls (naming their own exact number) or folds and loses
//   the game, handing over all their chips. The matched amount goes into the pot: an exact prediction wins it; if both miss the
//   final is dealt again with the wager still in the pot.

import { Card, Suit, SUITS, makeCard, rng, shuffle, sortHand } from "../engine/cards";
import { JokerMode, Play, RuleError, legalCards as jokerLegalCards, trickWinner, validateJokerMode } from "../engine/game";

export const CHIPS_SEATS = 4;
export const CHIPS_STAKES = [10, 20, 50, 100];
export const CHIPS_DEFAULT_STAKE = 10;
export const CHIPS_COMMISSIONS = [20, 30, 50];
export const CHIPS_DEFAULT_COMMISSION = 20;
export const CHIPS_PULKA_OPTIONS = [1, 2, 4];
export const CHIPS_DEFAULT_PULKAS = 4;
/** Starting chips the table can agree on. */
export const CHIPS_START_OPTIONS = [500, 1000, 2000, 5000, 10000];
export const CHIPS_DEFAULT_START = 1000;
/** A final that keeps ending in a tie is settled after this many deals (bank and wager split). */
export const MAX_FINAL_DEALS = 8;
export const MAIN_HAND = 10;
export const FINAL_HAND = 20;
/** The result of a deal stays on screen this long before the next deal. */
export const DEAL_OVER_MS = 5000;

export type ChipsPhase = "trump" | "bidding" | "playing" | "allin" | "dealOver" | "gameOver";

export interface ChipsConfig {
  stake: number;
  /** Khishti commission, percent of the deal's pot. */
  commission: number;
  pulkas: number;
  /** Chips everyone starts with. */
  start: number;
}

/** Final all-in: the declarer's exact number, the caller's exact number once called. */
export interface Allin {
  seat: number;
  n: number;
  /** Set when the opponent called. */
  call: number | null;
  /** Chips each finalist put in (the matched amount). */
  amount: number;
  /** Whose turn it was when the all-in was declared (play goes on from there). */
  resume: number;
}

export interface ChipsDealResult {
  final: boolean;
  dealer: number;
  bids: (number | null)[];
  took: number[];
  pot: number;
  /** Chips each seat got back from the pot. */
  paid: number[];
  /** Khishti commission each seat paid to the bank. */
  commission: number[];
  /** Chips that went to the bank in this deal. */
  toBank: number;
  /** Final only: the all-in and who won its pot (null winner = both missed, it carries over). */
  allin?: { seat: number; n: number; call: number | null; amount: number; winner: number | null } | null;
  /** Final only: bank paid out, by seat. */
  bankPaid?: number[];
  /** Final only: the final is dealt again (tie or an unsettled all-in). */
  replay?: boolean;
  /** Final only: blinds added to the bank after a 10-10 tie. */
  blinds?: number;
  /** Final only: someone folded to an all-in. */
  fold?: number;
}

export interface ChipsState {
  kind: "chips";
  config: ChipsConfig;
  seed: number;
  phase: ChipsPhase;
  /** "main" = the 4 pulkas, "final" = the two-player showdown. */
  stage: "main" | "final";
  /** Seats dealt in this deal (all four, or the two finalists). */
  players: number[];
  pulka: number;
  dealInPulka: number;
  dealsPlayed: number;
  dealer: number;
  handSize: number;
  hands: Card[][];
  trump: Suit | null;
  bids: (number | null)[];
  took: number[];
  turn: number;
  trick: Play[];
  lastTrick: { plays: Play[]; winner: number } | null;
  chips: number[];
  /** Chips put in at the start (for the net result). */
  startChips: number;
  /** This deal's pot. */
  pot: number;
  /** Frozen money, paid to the winner of the final. */
  bank: number;
  /** Cards played so far by each seat in this deal (an all-in is only before your first). */
  played: number[];
  allin: Allin | null;
  /** Deals played in the final (ties are dealt again). */
  finalDeals: number;
  history: ChipsDealResult[];
  /** Winner of the final. */
  champion: number | null;
  /** Champion first, then the others from richest to poorest, when the game is over. */
  ranking: number[] | null;
}

export type ChipsAction =
  | { t: "trump"; suit: Suit | null }
  | { t: "bid"; bid: number }
  | { t: "play"; cardId: string; joker?: JokerMode }
  | { t: "declare"; n: number }
  | { t: "call"; n: number }
  | { t: "fold" }
  | { t: "next" };

export function chipsDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) for (let rank = 6; rank <= 14; rank++) deck.push(makeCard(rank, suit));
  for (let n = 1; n <= 4; n++) deck.push({ id: `J${n}`, suit: null, rank: 0, joker: true });
  return deck;
}

export function bidCost(bid: number, stake: number): number {
  return bid * stake;
}

export function newChips(config: Partial<ChipsConfig> = {}, seed = Date.now()): ChipsState {
  const cfg: ChipsConfig = {
    stake: CHIPS_STAKES.includes(Number(config.stake)) ? Number(config.stake) : CHIPS_DEFAULT_STAKE,
    commission: CHIPS_COMMISSIONS.includes(Number(config.commission)) ? Number(config.commission) : CHIPS_DEFAULT_COMMISSION,
    pulkas: CHIPS_PULKA_OPTIONS.includes(Number(config.pulkas)) ? Number(config.pulkas) : CHIPS_DEFAULT_PULKAS,
    start: CHIPS_START_OPTIONS.includes(Number(config.start)) ? Number(config.start) : CHIPS_DEFAULT_START,
  };
  const start = cfg.start;
  const rand = rng(seed);
  const s: ChipsState = {
    kind: "chips",
    config: cfg,
    seed,
    phase: "trump",
    stage: "main",
    players: [0, 1, 2, 3],
    pulka: 0,
    dealInPulka: 0,
    dealsPlayed: 0,
    dealer: Math.floor(rand() * CHIPS_SEATS),
    handSize: MAIN_HAND,
    hands: [[], [], [], []],
    trump: null,
    bids: [null, null, null, null],
    took: [0, 0, 0, 0],
    turn: 0,
    trick: [],
    lastTrick: null,
    chips: [start, start, start, start],
    startChips: start,
    pot: 0,
    bank: 0,
    played: [0, 0, 0, 0],
    allin: null,
    finalDeals: 0,
    history: [],
    champion: null,
    ranking: null,
  };
  return startDeal(s);
}

function nextPlayer(s: ChipsState, seat: number): number {
  const i = s.players.indexOf(seat);
  return s.players[(i + 1) % s.players.length];
}

function startDeal(s: ChipsState): ChipsState {
  const rand = rng(s.seed + s.dealsPlayed * 7919);
  const deck = shuffle(chipsDeck(), rand);
  const hands: Card[][] = [[], [], [], []];
  let seat = nextPlayer(s, s.dealer);
  for (let i = 0; i < s.handSize * s.players.length; i++) {
    hands[seat].push(deck[i]);
    seat = nextPlayer(s, seat);
  }
  s.hands = hands;
  s.trump = null;
  s.bids = [null, null, null, null];
  s.took = [0, 0, 0, 0];
  s.trick = [];
  s.lastTrick = null;
  // An all-in nobody won stays in the pot for the next final deal.
  if (!(s.stage === "final" && s.allin)) s.pot = 0;
  s.played = [0, 0, 0, 0];
  s.turn = nextPlayer(s, s.dealer);
  s.phase = "trump";
  return s;
}

/** Cards a seat may see: while trump is being named, only the first three. */
export function chipsVisibleHand(s: ChipsState, seat: number): Card[] {
  if (s.phase === "trump") return s.hands[seat].slice(0, 3);
  return s.hands[seat];
}

/** The bid the dealer may not make (so the bids do not add up to 10), or null. */
export function chipsForbiddenBid(s: ChipsState, seat: number): number | null {
  if (s.stage !== "main" || seat !== s.dealer) return null;
  const others = s.bids.reduce<number>((acc, b, i) => (i === seat ? acc : acc + (b ?? 0)), 0);
  const f = s.handSize - others;
  return f >= 0 && f <= s.handSize ? f : null;
}

export function chipsLegalBids(s: ChipsState, seat: number): number[] {
  if (s.phase !== "bidding" || s.turn !== seat) return [];
  const affordable: number[] = [];
  for (let b = 0; b <= s.handSize; b++) if (bidCost(b, s.config.stake) <= s.chips[seat]) affordable.push(b);
  const f = chipsForbiddenBid(s, seat);
  const out = affordable.filter((b) => b !== f);
  // A player with almost no chips whose only affordable bid is the forbidden one may still make it.
  return out.length ? out : affordable;
}

function asJoker(s: ChipsState) {
  return { phase: s.phase, turn: s.turn, hands: s.hands, trick: s.trick, trump: s.trump } as never;
}

export function chipsLegalCards(s: ChipsState, seat: number): Card[] {
  if (s.phase !== "playing" || s.turn !== seat) return [];
  return jokerLegalCards(asJoker(s), seat);
}

/** Final: the all-in a seat may declare now (exact tricks, lowest and highest), or null. */
export function declareRange(s: ChipsState, seat: number): { min: number; max: number } | null {
  if (s.stage !== "final" || s.phase !== "playing" || s.turn !== seat || s.allin) return null;
  if (s.played[seat] > 0) return null;
  const opp = s.players.find((p) => p !== seat)!;
  if (s.chips[seat] <= 0 || s.chips[opp] <= 0) return null;
  return { min: 0, max: FINAL_HAND };
}

/** Final: the number the caller may not name (the two numbers may not add up to 20), or null. */
export function forbiddenCall(s: ChipsState): number | null {
  return s.phase === "allin" && s.allin ? FINAL_HAND - s.allin.n : null;
}

export function chipsActor(s: ChipsState): number | null {
  if (s.phase === "allin") return s.turn;
  if (s.phase === "dealOver" || s.phase === "gameOver") return null;
  return s.turn;
}

/** A pause the server waits through by itself (deal result on screen). */
export function chipsAutoDelay(s: ChipsState): number | null {
  return s.phase === "dealOver" ? DEAL_OVER_MS : null;
}

/** A last card that is not a joker plays itself. */
export function chipsAutoLastCard(s: ChipsState): Card | null {
  if (s.phase !== "playing") return null;
  const hand = s.hands[s.turn];
  return hand.length === 1 && !hand[0].joker ? hand[0] : null;
}

export function applyChips(state: ChipsState, seat: number, a: ChipsAction): ChipsState {
  if (!a || typeof a !== "object") throw new RuleError("Bad move");
  if (a.t === "next") {
    if (state.phase !== "dealOver") throw new RuleError("Not now");
    return nextDeal(structuredClone(state));
  }
  if (state.phase === "dealOver" || state.phase === "gameOver") throw new RuleError("Not now");
  if (seat !== state.turn) throw new RuleError("Not your turn");
  const s = structuredClone(state);
  switch (a.t) {
    case "trump": {
      if (s.phase !== "trump") throw new RuleError("Not choosing trump now");
      if (a.suit !== null && !SUITS.includes(a.suit)) throw new RuleError("Bad suit");
      s.trump = a.suit;
      s.hands = s.hands.map((h) => sortHand(h, s.trump));
      s.turn = nextPlayer(s, s.dealer);
      s.phase = s.stage === "main" ? "bidding" : "playing";
      return s;
    }
    case "bid": {
      if (s.phase !== "bidding") throw new RuleError("Not bidding now");
      const bid = Number(a.bid);
      if (!Number.isInteger(bid) || !chipsLegalBids(s, seat).includes(bid)) throw new RuleError("That bid is not allowed");
      s.bids[seat] = bid;
      const cost = bidCost(bid, s.config.stake);
      s.chips[seat] -= cost;
      s.pot += cost;
      if (seat === s.dealer) {
        s.phase = "playing";
        s.turn = nextPlayer(s, s.dealer);
      } else s.turn = nextPlayer(s, seat);
      return s;
    }
    case "declare": {
      const range = declareRange(s, seat);
      if (!range) throw new RuleError("You can't go all-in now");
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < range.min || n > range.max) throw new RuleError("Bad number of tricks");
      const opp = s.players.find((p) => p !== seat)!;
      // All-in: the opponent answers first (call or fold); only the matched amount is at stake.
      s.allin = { seat, n, call: null, amount: Math.min(s.chips[seat], s.chips[opp]), resume: s.turn };
      s.phase = "allin";
      s.turn = opp;
      return s;
    }
    case "call": {
      if (s.phase !== "allin" || !s.allin) throw new RuleError("Nothing to call");
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < 0 || n > FINAL_HAND || n === forbiddenCall(s)) throw new RuleError("Bad number of tricks");
      const al = s.allin;
      al.call = n;
      s.chips[al.seat] -= al.amount;
      s.chips[seat] -= al.amount;
      s.pot += al.amount * 2;
      s.phase = "playing";
      s.turn = al.resume;
      return s;
    }
    case "fold": {
      if (s.phase !== "allin" || !s.allin) throw new RuleError("Nothing to fold");
      // Folding gives up the game: all the folder's chips go to the declarer, who wins the final
      // and takes the bank.
      const winner = s.allin.seat;
      const bankPaid = [0, 0, 0, 0];
      bankPaid[winner] = s.bank;
      const paid = [0, 0, 0, 0];
      paid[winner] = s.pot + s.chips[seat];
      s.chips[seat] = 0;
      s.chips[winner] += s.bank + paid[winner];
      s.history.push({ final: true, dealer: s.dealer, bids: [null, null, null, null], took: s.took.slice(), pot: s.pot, paid, commission: [0, 0, 0, 0], toBank: 0, allin: { ...s.allin, winner: null }, bankPaid, fold: seat });
      s.bank = 0;
      s.pot = 0;
      s.allin = null;
      s.champion = winner;
      s.turn = -1;
      finishGame(s);
      return s;
    }
    case "play": {
      if (s.phase !== "playing") throw new RuleError("Not playing now");
      const legal = chipsLegalCards(s, seat);
      const card = legal.find((c) => c.id === a.cardId);
      if (!card) {
        if (s.hands[seat].some((c) => c.id === a.cardId)) throw new RuleError("You must follow the rules of the lead");
        throw new RuleError("You don't have that card");
      }
      const play: Play = { seat, card };
      if (card.joker) play.joker = validateJokerMode(asJoker(s), a.joker);
      s.hands[seat] = s.hands[seat].filter((c) => c.id !== card.id);
      s.played[seat] += 1;
      s.trick.push(play);
      if (s.trick.length < s.players.length) {
        s.turn = nextPlayer(s, seat);
        return s;
      }
      const winner = trickWinner(s.trick, s.trump);
      s.took[winner] += 1;
      s.lastTrick = { plays: s.trick, winner };
      s.trick = [];
      s.turn = winner;
      if (s.players.every((p) => s.hands[p].length === 0)) return finishDeal(s);
      return s;
    }
    default:
      throw new RuleError("Unknown move");
  }
}

function finishDeal(s: ChipsState): ChipsState {
  const paid = [0, 0, 0, 0];
  const commission = [0, 0, 0, 0];
  let toBank = 0;
  if (s.stage === "main") {
    const pot = s.pot;
    let left = pot;
    for (const p of s.players) {
      const bid = s.bids[p] ?? 0;
      if (bid > 0 && s.took[p] === bid) {
        paid[p] = (pot * bid) / MAIN_HAND;
        s.chips[p] += paid[p];
        left -= paid[p];
      } else if (bid > 0 && s.took[p] === 0) {
        commission[p] = Math.min(s.chips[p], Math.floor((pot * s.config.commission) / 100));
        s.chips[p] -= commission[p];
      }
    }
    toBank = left + commission.reduce((a, b) => a + b, 0);
    s.bank += toBank;
    s.history.push({ final: false, dealer: s.dealer, bids: s.bids.slice(), took: s.took.slice(), pot, paid, commission, toBank });
  } else {
    const [a, b] = s.players;
    s.finalDeals += 1;
    let allin: ChipsDealResult["allin"] = null;
    let wagerOpen = false;
    if (s.allin && s.allin.call !== null) {
      const al = s.allin;
      const opp = al.seat === a ? b : a;
      const winner = s.took[al.seat] === al.n ? al.seat : s.took[opp] === al.call ? opp : null;
      if (winner !== null) paid[winner] += s.pot;
      else wagerOpen = true;
      allin = { seat: al.seat, n: al.n, call: al.call, amount: al.amount, winner };
    }
    const tie = s.took[a] === s.took[b];
    const last = s.finalDeals >= MAX_FINAL_DEALS;
    const bankPaid = [0, 0, 0, 0];
    let blinds = 0;
    if (!tie) {
      const w = s.took[a] > s.took[b] ? a : b;
      bankPaid[w] = s.bank;
      s.champion = w;
    } else if (last) {
      // Endless ties: split the bank.
      bankPaid[a] = Math.floor(s.bank / 2);
      bankPaid[b] = s.bank - bankPaid[a];
    } else {
      // 10-10: each finalist adds a blind (one stake) to the bank and the final is dealt again.
      for (const p of [a, b]) {
        const blind = Math.min(s.chips[p], s.config.stake);
        s.chips[p] -= blind;
        blinds += blind;
      }
    }
    if (wagerOpen && last) {
      paid[a] += Math.floor(s.pot / 2);
      paid[b] += s.pot - Math.floor(s.pot / 2);
      wagerOpen = false;
    }
    for (let i = 0; i < CHIPS_SEATS; i++) s.chips[i] += paid[i] + bankPaid[i];
    const replay = (tie || wagerOpen) && !last;
    s.history.push({ final: true, dealer: s.dealer, bids: [null, null, null, null], took: s.took.slice(), pot: s.pot, paid, commission, toBank: blinds, allin, bankPaid, replay, blinds });
    s.bank = s.bank - bankPaid[a] - bankPaid[b] + blinds;
    if (replay) {
      // A won all-in is settled; an unsettled one stays in the pot with the same numbers.
      if (!wagerOpen) {
        s.allin = null;
        s.pot = 0;
      }
      s.dealsPlayed += 1;
      s.phase = "dealOver";
      s.turn = -1;
      return s;
    }
    s.allin = null;
  }  s.pot = 0;
  s.dealsPlayed += 1;
  s.phase = "dealOver";
  s.turn = -1;
  if (s.stage === "final") finishGame(s);
  return s;
}

/** Champion first (when there is one), then the others from richest to poorest. */
function finalRanking(s: ChipsState): number[] {
  const r = rankByChips(s.chips);
  return s.champion === null ? r : [s.champion, ...r.filter((x) => x !== s.champion)];
}

/** Seats from richest to poorest (earlier seat first on equal chips). */
export function rankByChips(chips: number[]): number[] {
  return [0, 1, 2, 3].sort((x, y) => chips[y] - chips[x] || x - y);
}

function finishGame(s: ChipsState): void {
  s.phase = "gameOver";
  s.ranking = finalRanking(s);
  s.hands = [[], [], [], []];
}

function nextDeal(s: ChipsState): ChipsState {
  if (s.stage === "final") {
    // The final is dealt again: the other finalist deals.
    s.dealer = s.players.find((p) => p !== s.dealer)!;
    return startDeal(s);
  }
  s.dealer = (s.dealer + 1) % CHIPS_SEATS;
  if (s.dealInPulka + 1 < CHIPS_SEATS) {
    s.dealInPulka += 1;
    return startDeal(s);
  }
  if (s.pulka + 1 < s.config.pulkas) {
    s.pulka += 1;
    s.dealInPulka = 0;
    return startDeal(s);
  }
  // Pulkas done: the two richest play the final, 20 cards each.
  const top = rankByChips(s.chips).slice(0, 2).sort((x, y) => x - y);
  s.stage = "final";
  s.players = top;
  s.handSize = FINAL_HAND;
  // The richer finalist deals; the other names trump and leads.
  s.dealer = rankByChips(s.chips)[0];
  return startDeal(s);
}

export function chipsView(s: ChipsState, you: number | null) {
  return {
    kind: "chips" as const,
    phase: s.phase,
    stage: s.stage,
    config: s.config,
    players: s.players,
    pulka: s.pulka,
    dealInPulka: s.dealInPulka,
    dealer: s.dealer,
    handSize: s.handSize,
    turn: s.turn,
    trump: s.trump,
    bids: s.bids,
    took: s.took,
    trick: s.trick,
    lastTrick: s.lastTrick,
    chips: s.chips,
    startChips: s.startChips,
    pot: s.pot,
    bank: s.bank,
    allin: s.allin,
    finalDeals: s.finalDeals,
    history: s.history,
    champion: s.champion,
    ranking: s.ranking,
    handCounts: s.hands.map((h) => h.length),
    hand: you !== null ? chipsVisibleHand(s, you) : [],
    legalCards: you !== null ? chipsLegalCards(s, you).map((c) => c.id) : [],
    legalBids: you !== null ? chipsLegalBids(s, you) : [],
    forbiddenBid: you !== null && s.phase === "bidding" ? chipsForbiddenBid(s, you) : null,
    declareRange: you !== null ? declareRange(s, you) : null,
    mustAnswer: you !== null && s.phase === "allin" && s.turn === you,
    forbiddenCall: forbiddenCall(s),
  };
}
