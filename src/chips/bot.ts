// Chip Joker bot: the Joker bot's estimates, kept to bids it can pay for.

import { chooseBotBid, chooseBotPlay, chooseBotTrump } from "../engine/bot";
import { ChipsAction, ChipsState, chipsLegalBids, chipsLegalCards, declareRange, forbiddenCall } from "./engine";

/** The Joker bot reads these fields only; the final is played as "bid everything". */
function asJoker(s: ChipsState, seat: number) {
  const final = s.stage === "final";
  // Two players: the second card of a trick is the last one, which the Joker bot knows as "3 on the table".
  const trick = final && s.trick.length === 1 ? [s.trick[0], s.trick[0], s.trick[0]] : s.trick;
  return {
    phase: s.phase,
    turn: seat,
    dealer: s.dealer,
    handSize: s.handSize,
    hands: s.hands,
    trick,
    trump: s.trump,
    bids: final ? s.bids.map(() => s.handSize) : s.bids,
    took: s.took,
  } as never;
}

export function chipsBot(s: ChipsState, seat: number): ChipsAction {
  if (s.phase === "trump") return { t: "trump", suit: chooseBotTrump(s.hands[seat]) };
  if (s.phase === "bidding") {
    const legal = chipsLegalBids(s, seat);
    let bid = chooseBotBid(asJoker(s, seat), seat);
    if (!legal.includes(bid)) bid = legal.filter((b) => b <= bid).pop() ?? legal[0];
    return { t: "bid", bid };
  }
  // Final: count the cards that should take a trick.
  const strong = s.hands[seat].filter((c) => c.joker || c.rank === 14 || (s.trump && c.suit === s.trump && c.rank >= 12)).length;
  if (s.phase === "allin") {
    // Always call, naming its own estimate (never the forbidden number).
    let n = Math.max(0, Math.min(20, strong));
    if (n === forbiddenCall(s)) n = n > 0 ? n - 1 : n + 1;
    return { t: "call", n };
  }
  // A bot with a very strong hand goes all-in before its first card.
  const range = declareRange(s, seat);
  if (range && strong >= 12) return { t: "declare", n: Math.min(range.max, strong) };
  const legal = chipsLegalCards(s, seat).map((c) => c.id);
  try {
    const p = chooseBotPlay(asJoker(s, seat), seat);
    if (legal.includes(p.cardId)) return { t: "play", ...p };
  } catch {
    /* fall through */
  }
  const c = chipsLegalCards(s, seat)[0];
  return c.joker ? { t: "play", cardId: c.id, joker: { type: "high", ...(s.trick.length === 0 ? { suit: "H" as const } : {}) } } : { t: "play", cardId: c.id };
}
