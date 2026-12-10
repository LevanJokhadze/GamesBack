// Chip Joker ("ჯოკერი ჩიპებზე"): Joker played for play chips.
//
// Rules (as the person described them, with the gaps filled in; see README):
// - 40 cards: A down to 6 in all four suits (36) plus 4 jokers. Everyone gets 10 cards, so all
//   40 are dealt and the player left of the dealer names trump from their first 3 cards.
// - The stake is a multiple of 10. Bidding works like Joker (the dealer may not make the bids add
//   up to 10). Each bid costs bid x stake x 10 chips, paid into the deal's pot at once
//   (bids 3,2,5,4 at stake 10 -> pot 1400).
// - A player who takes exactly their bid gets bid/10 of the pot (bid 5 -> 50% -> 700).
// - What is left in the pot (the failed players' money) is frozen in the bank.
// - Khishti (bid 1+ and took nothing) also pays a commission of 20/30/50% of the pot to the bank.
// - After 4 pulkas (4 deals each) the two richest players play a final, 20 cards each. Whoever
//   takes more tricks takes the bank (a 10-10 tie splits it). Before their first card of the
//   final either finalist may declare N tricks (11-20): they go all-in, the opponent matches the
//   same amount, and the declarer takes that pot with N or more tricks, otherwise the opponent does.
// - The richest player at the end wins.

import { Card, Suit, SUITS, makeCard, rng, shuffle, sortHand } from "../engine/cards";
import { JokerMode, Play, RuleError, legalCards as jokerLegalCards, trickWinner, validateJokerMode } from "../engine/game";

export const CHIPS_SEATS = 4;
export const CHIPS_STAKES = [10, 20, 50, 100];
export const CHIPS_DEFAULT_STAKE = 10;
export const CHIPS_COMMISSIONS = [20, 30, 50];
export const CHIPS_DEFAULT_COMMISSION = 20;
export const CHIPS_PULKA_OPTIONS = [1, 2, 4];
export const CHIPS_DEFAULT_PULKAS = 4;
/** Everyone starts with this many stakes in chips (stake 10 -> 10,000 chips). */
export const START_STAKES = 1000;
export const MAIN_HAND = 10;
export const FINAL_HAND = 20;
/** The result of a deal stays on screen this long before the next deal. */
export const DEAL_OVER_MS = 5000;

export type ChipsPhase = "trump" | "bidding" | "playing" | "dealOver" | "gameOver";

export interface ChipsConfig {
  stake: number;
  /** Khishti commission, percent of the deal's pot. */
  commission: number;
  pulkas: number;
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
  /** Final only: the declaration and who won its pot. */
  declare?: { seat: number; n: number; amount: number; won: boolean } | null;
  /** Final only: bank paid out, by seat. */
  bankPaid?: number[];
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
  /** Cards played so far by each seat in this deal (final declarations are only before the first). */
  played: number[];
  declare: { seat: number; n: number; amount: number } | null;
  history: ChipsDealResult[];
  /** Seats from richest to poorest, when the game is over. */
  ranking: number[] | null;
}

export type ChipsAction =
  | { t: "trump"; suit: Suit | null }
  | { t: "bid"; bid: number }
  | { t: "play"; cardId: string; joker?: JokerMode }
  | { t: "declare"; n: number }
  | { t: "next" };

export function chipsDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) for (let rank = 6; rank <= 14; rank++) deck.push(makeCard(rank, suit));
  for (let n = 1; n <= 4; n++) deck.push({ id: `J${n}`, suit: null, rank: 0, joker: true });
  return deck;
}

export function bidCost(bid: number, stake: number): number {
  return bid * stake * MAIN_HAND;
}

export function newChips(config: Partial<ChipsConfig> = {}, seed = Date.now()): ChipsState {
  const cfg: ChipsConfig = {
    stake: CHIPS_STAKES.includes(Number(config.stake)) ? Number(config.stake) : CHIPS_DEFAULT_STAKE,
    commission: CHIPS_COMMISSIONS.includes(Number(config.commission)) ? Number(config.commission) : CHIPS_DEFAULT_COMMISSION,
    pulkas: CHIPS_PULKA_OPTIONS.includes(Number(config.pulkas)) ? Number(config.pulkas) : CHIPS_DEFAULT_PULKAS,
  };
  const start = cfg.stake * START_STAKES;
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
    declare: null,
    history: [],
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
  s.pot = 0;
  s.played = [0, 0, 0, 0];
  s.declare = null;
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

/** Final: the declaration a seat may make now (the lowest and highest N), or null. */
export function declareRange(s: ChipsState, seat: number): { min: number; max: number } | null {
  if (s.stage !== "final" || s.phase !== "playing" || s.turn !== seat || s.declare) return null;
  if (s.played[seat] > 0) return null;
  if (s.chips[seat] <= 0) return null;
  const opp = s.players.find((p) => p !== seat)!;
  if (s.chips[opp] <= 0) return null;
  return { min: FINAL_HAND / 2 + 1, max: FINAL_HAND };
}

export function chipsActor(s: ChipsState): number | null {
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
      if (!range) throw new RuleError("You can't declare now");
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < range.min || n > range.max) throw new RuleError("Bad number of tricks");
      const opp = s.players.find((p) => p !== seat)!;
      // All-in, matched by the same amount from the opponent (no more than they have).
      const amount = Math.min(s.chips[seat], s.chips[opp]);
      s.chips[seat] -= amount;
      s.chips[opp] -= amount;
      s.pot += amount * 2;
      s.declare = { seat, n, amount };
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
    let declare: ChipsDealResult["declare"] = null;
    if (s.declare) {
      const d = s.declare;
      const opp = d.seat === a ? b : a;
      const won = s.took[d.seat] >= d.n;
      paid[won ? d.seat : opp] += s.pot;
      declare = { ...d, won };
    }
    const bankPaid = [0, 0, 0, 0];
    if (s.took[a] === s.took[b]) {
      bankPaid[a] = Math.floor(s.bank / 2);
      bankPaid[b] = s.bank - bankPaid[a];
    } else bankPaid[s.took[a] > s.took[b] ? a : b] = s.bank;
    for (let i = 0; i < CHIPS_SEATS; i++) s.chips[i] += paid[i] + bankPaid[i];
    s.history.push({ final: true, dealer: s.dealer, bids: [null, null, null, null], took: s.took.slice(), pot: s.pot, paid, commission, toBank: 0, declare, bankPaid });
    s.bank = 0;
  }
  s.pot = 0;
  s.dealsPlayed += 1;
  s.phase = "dealOver";
  s.turn = -1;
  if (s.stage === "final") finishGame(s);
  return s;
}

/** Seats from richest to poorest (earlier seat first on equal chips). */
export function rankByChips(chips: number[]): number[] {
  return [0, 1, 2, 3].sort((x, y) => chips[y] - chips[x] || x - y);
}

function finishGame(s: ChipsState): void {
  s.phase = "gameOver";
  s.ranking = rankByChips(s.chips);
  s.hands = [[], [], [], []];
}

function nextDeal(s: ChipsState): ChipsState {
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
    declare: s.declare,
    history: s.history,
    ranking: s.ranking,
    handCounts: s.hands.map((h) => h.length),
    hand: you !== null ? chipsVisibleHand(s, you) : [],
    legalCards: you !== null ? chipsLegalCards(s, you).map((c) => c.id) : [],
    legalBids: you !== null ? chipsLegalBids(s, you) : [],
    forbiddenBid: you !== null && s.phase === "bidding" ? chipsForbiddenBid(s, you) : null,
    declareRange: you !== null ? declareRange(s, you) : null,
  };
}
