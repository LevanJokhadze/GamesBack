import { describe, expect, it } from "vitest";
import {
  ChipsState,
  applyChips,
  bidCost,
  chipsActor,
  chipsBot,
  chipsDeck,
  chipsLegalBids,
  declareRange,
  newChips,
} from "../src/chips";

function runToEnd(s: ChipsState, until?: (s: ChipsState) => boolean): ChipsState {
  for (let k = 0; k < 20000; k++) {
    if (until?.(s)) return s;
    if (s.phase === "gameOver") return s;
    if (s.phase === "dealOver") {
      s = applyChips(s, -1, { t: "next" });
      continue;
    }
    const seat = chipsActor(s)!;
    s = applyChips(s, seat, chipsBot(s, seat));
  }
  throw new Error("game did not end");
}

describe("chip joker", () => {
  it("uses a 40-card deck with 4 jokers and deals 10 each", () => {
    const deck = chipsDeck();
    expect(deck).toHaveLength(40);
    expect(new Set(deck.map((c) => c.id)).size).toBe(40);
    expect(deck.filter((c) => c.joker)).toHaveLength(4);
    const s = newChips({}, 1);
    expect(s.hands.map((h) => h.length)).toEqual([10, 10, 10, 10]);
    expect(s.phase).toBe("trump");
    expect(s.chips).toEqual([10000, 10000, 10000, 10000]);
  });

  it("reproduces the example: bids 3,2,5,4 at stake 10 make a 1400 pot, bid 5 made takes 700", () => {
    let s = newChips({ stake: 10 }, 7);
    s = applyChips(s, s.turn, { t: "trump", suit: null });
    // Force bids in seat order from the first bidder.
    const order = [0, 1, 2, 3].map((i) => (s.dealer + 1 + i) % 4);
    const bids = [3, 2, 5, 4];
    // Seat a gets 3, b 2, c 5, dealer 4 (3+2+5+4 = 14, not 10, so the dealer may say it).
    order.forEach((seat, i) => {
      s = applyChips(s, seat, { t: "bid", bid: bids[i] });
    });
    expect(s.pot).toBe(1400);
    expect(bidCost(3, 10)).toBe(300);
    const five = order[2];
    // Play the deal out, then check the payout logic on the result.
    const done = runToEnd(s, (x) => x.phase === "dealOver");
    const r = done.history[0];
    expect(r.pot).toBe(1400);
    if (r.took[five] === 5) expect(r.paid[five]).toBe(700);
    // Every chip is accounted for: players + bank stay at 40,000.
    expect(done.chips.reduce((a, b) => a + b, 0) + done.bank).toBe(40000);
    for (const seat of order) {
      const bid = r.bids[seat]!;
      if (r.took[seat] === bid) expect(r.paid[seat]).toBe((1400 * bid) / 10);
      else expect(r.paid[seat]).toBe(0);
      if (r.took[seat] === 0 && bid > 0) expect(r.commission[seat]).toBe(280);
    }
  });

  it("the dealer may not make the bids add up to 10", () => {
    let s = newChips({}, 3);
    s = applyChips(s, s.turn, { t: "trump", suit: "H" });
    for (let i = 0; i < 3; i++) s = applyChips(s, s.turn, { t: "bid", bid: 3 });
    expect(s.turn).toBe(s.dealer);
    expect(chipsLegalBids(s, s.dealer)).not.toContain(1);
    expect(() => applyChips(s, s.dealer, { t: "bid", bid: 1 })).toThrow();
  });

  it("you can only bid what you can pay for", () => {
    let s = newChips({ stake: 100 }, 5);
    s = applyChips(s, s.turn, { t: "trump", suit: null });
    s.chips[s.turn] = 2500; // 2 tricks cost 2000, 3 cost 3000
    expect(Math.max(...chipsLegalBids(s, s.turn))).toBe(2);
  });

  it("plays 4 pulkas and a 20-card final between the two richest; chips are conserved", () => {
    const s = runToEnd(newChips({ stake: 20, commission: 50 }, 11), (x) => x.stage === "final");
    expect(s.history).toHaveLength(16);
    expect(s.players).toHaveLength(2);
    expect(s.players.every((p) => s.hands[p].length === 20)).toBe(true);
    expect(s.chips.reduce((a, b) => a + b, 0) + s.bank).toBe(4 * 20000);
    const top = [0, 1, 2, 3].sort((a, b) => s.chips[b] - s.chips[a] || a - b).slice(0, 2).sort();
    expect(s.players).toEqual(top);
    const end = runToEnd(s);
    expect(end.phase).toBe("gameOver");
    expect(end.bank).toBe(0);
    expect(end.chips.reduce((a, b) => a + b, 0)).toBe(4 * 20000);
    expect(end.ranking![0]).toBe([0, 1, 2, 3].sort((a, b) => end.chips[b] - end.chips[a] || a - b)[0]);
  });

  it("final declaration: all-in matched by the opponent, declarer wins it with N or more", () => {
    let s = runToEnd(newChips({ pulkas: 1 }, 21), (x) => x.stage === "final" && x.phase === "playing");
    const [a, b] = s.players;
    const declarer = s.turn;
    const opp = declarer === a ? b : a;
    expect(declareRange(s, declarer)).toEqual({ min: 11, max: 20 });
    expect(declareRange(s, opp)).toBeNull(); // not your turn
    const before = s.chips.slice();
    s = applyChips(s, declarer, { t: "declare", n: 11 });
    const amount = Math.min(before[declarer], before[opp]);
    expect(s.chips[declarer]).toBe(before[declarer] - amount);
    expect(s.chips[opp]).toBe(before[opp] - amount);
    expect(s.pot).toBe(amount * 2);
    expect(() => applyChips(s, declarer, { t: "declare", n: 12 })).toThrow();
    const bank = s.bank;
    const end = runToEnd(s);
    const r = end.history[end.history.length - 1];
    expect(r.declare).toMatchObject({ seat: declarer, n: 11, amount });
    const won = r.took[declarer] >= 11;
    expect(r.declare!.won).toBe(won);
    expect(r.paid[won ? declarer : opp]).toBe(amount * 2);
    expect(r.bankPaid!.reduce((x, y) => x + y, 0)).toBe(bank);
    expect(end.chips.reduce((x, y) => x + y, 0)).toBe(4 * 10000);
  });

  it("only the player to act may move", () => {
    const s = newChips({}, 2);
    const other = (s.turn + 1) % 4;
    expect(() => applyChips(s, other, { t: "trump", suit: null })).toThrow();
  });
});
