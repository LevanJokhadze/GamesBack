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
  forbiddenCall,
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
    expect(s.chips).toEqual([1000, 1000, 1000, 1000]);
  });

  it("reproduces the example: bids 3,2,5,4 at stake 10 make a 140 pot, bid 5 made takes 70", () => {
    let s = newChips({ stake: 10 }, 7);
    s = applyChips(s, s.turn, { t: "trump", suit: null });
    // Force bids in seat order from the first bidder.
    const order = [0, 1, 2, 3].map((i) => (s.dealer + 1 + i) % 4);
    const bids = [3, 2, 5, 4];
    // Seat a gets 3, b 2, c 5, dealer 4 (3+2+5+4 = 14, not 10, so the dealer may say it).
    order.forEach((seat, i) => {
      s = applyChips(s, seat, { t: "bid", bid: bids[i] });
    });
    expect(s.pot).toBe(140);
    expect(bidCost(3, 10)).toBe(30);
    const five = order[2];
    // Play the deal out, then check the payout logic on the result.
    const done = runToEnd(s, (x) => x.phase === "dealOver");
    const r = done.history[0];
    expect(r.pot).toBe(140);
    if (r.took[five] === 5) expect(r.paid[five]).toBe(70);
    // Every chip is accounted for: players + bank stay at 4,000.
    expect(done.chips.reduce((a, b) => a + b, 0) + done.bank).toBe(4000);
    for (const seat of order) {
      const bid = r.bids[seat]!;
      if (r.took[seat] === bid) expect(r.paid[seat]).toBe((140 * bid) / 10);
      else expect(r.paid[seat]).toBe(0);
      if (r.took[seat] === 0 && bid > 0) expect(r.commission[seat]).toBe(28);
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
    s.chips[s.turn] = 250; // 2 tricks cost 200, 3 cost 300
    expect(Math.max(...chipsLegalBids(s, s.turn))).toBe(2);
  });

  it("plays 4 pulkas and a 20-card final between the two richest; the final's winner is champion", () => {
    const s = runToEnd(newChips({ stake: 20, commission: 50, start: 2000 }, 11), (x) => x.stage === "final");
    expect(s.history).toHaveLength(16);
    expect(s.players).toHaveLength(2);
    expect(s.players.every((p) => s.hands[p].length === 20)).toBe(true);
    expect(s.chips.reduce((a, b) => a + b, 0) + s.bank).toBe(4 * 2000);
    const top = [0, 1, 2, 3].sort((a, b) => s.chips[b] - s.chips[a] || a - b).slice(0, 2).sort();
    expect(s.players).toEqual(top);
    const end = runToEnd(s);
    expect(end.phase).toBe("gameOver");
    expect(end.bank).toBe(0);
    expect(end.chips.reduce((a, b) => a + b, 0)).toBe(4 * 2000);
    const fin = end.history[end.history.length - 1];
    if (end.champion !== null) {
      expect(end.ranking![0]).toBe(end.champion);
      const opp = end.players.find((p) => p !== end.champion)!;
      expect(fin.took[end.champion]).toBeGreaterThan(fin.took[opp]);
    }
  });

  it("a 10-10 final adds a blind each to the bank and is dealt again", () => {
    let s = runToEnd(newChips({ pulkas: 1 }, 5), (x) => x.stage === "final" && x.phase === "playing");
    const [a, b] = s.players;
    // Play out the final, then force a tie on the last trick's count.
    s = runToEnd(s, (x) => x.players.every((p) => x.hands[p].length === 1) && x.trick.length === 0);
    s.took[a] = 9;
    s.took[b] = 10;
    const bank = s.bank;
    const before = s.chips.slice();
    s = runToEnd(s, (x) => x.phase === "dealOver" || x.phase === "gameOver");
    if (s.took[a] === s.took[b]) {
      expect(s.phase).toBe("dealOver");
      expect(s.bank).toBe(bank + 20);
      expect(s.chips[a]).toBe(before[a] - 10);
      s = applyChips(s, -1, { t: "next" });
      expect(s.stage).toBe("final");
      expect(s.players.every((p) => s.hands[p].length === 20)).toBe(true);
    } else expect(s.phase).toBe("gameOver");
  });

  it("all-in: opponent calls with their own exact number, the matched amount goes to whoever is exact", () => {
    let s = runToEnd(newChips({ pulkas: 1 }, 21), (x) => x.stage === "final" && x.phase === "playing");
    const [a, b] = s.players;
    const declarer = s.turn;
    const opp = declarer === a ? b : a;
    s.chips[declarer] = 5000; // the example: 5,000 against 3,000
    s.chips[opp] = 3000;
    expect(declareRange(s, declarer)).toEqual({ min: 0, max: 20 });
    expect(declareRange(s, opp)).toBeNull();
    s = applyChips(s, declarer, { t: "declare", n: 12 });
    expect(s.phase).toBe("allin");
    expect(s.turn).toBe(opp);
    expect(forbiddenCall(s)).toBe(8);
    expect(() => applyChips(s, opp, { t: "call", n: 8 })).toThrow();
    s = applyChips(s, opp, { t: "call", n: 9 });
    expect(s.chips[declarer]).toBe(2000); // 2,000 unmatched stays with the declarer
    expect(s.chips[opp]).toBe(0);
    expect(s.pot).toBe(6000);
    expect(s.turn).toBe(declarer);
    const end = runToEnd(s, (x) => x.phase === "dealOver" || x.phase === "gameOver");
    const r = end.history[end.history.length - 1];
    const winner = r.took[declarer] === 12 ? declarer : r.took[opp] === 9 ? opp : null;
    expect(r.allin).toMatchObject({ seat: declarer, n: 12, call: 9, amount: 3000, winner });
    if (winner !== null) expect(r.paid[winner]).toBe(6000);
    else {
      // Both missed: the wager stays in the pot for the next final deal.
      expect(r.replay).toBe(true);
      const again = applyChips(end, -1, { t: "next" });
      expect(again.pot).toBe(6000);
      expect(again.allin).toMatchObject({ n: 12, call: 9 });
    }
  });

  it("folding to an all-in loses the game: all the folder's chips and the bank go to the declarer", () => {
    let s = runToEnd(newChips({ pulkas: 1 }, 21), (x) => x.stage === "final" && x.phase === "playing");
    const declarer = s.turn;
    const opp = s.players.find((p) => p !== declarer)!;
    const bank = s.bank;
    const before = s.chips.slice();
    s = applyChips(s, declarer, { t: "declare", n: 11 });
    s = applyChips(s, opp, { t: "fold" });
    expect(s.phase).toBe("gameOver");
    expect(s.champion).toBe(declarer);
    expect(s.ranking![0]).toBe(declarer);
    expect(s.chips[declarer]).toBe(before[declarer] + bank + before[opp]);
    expect(s.chips[opp]).toBe(0);
    expect(s.bank).toBe(0);
  });

  it("only the player to act may move", () => {
    const s = newChips({}, 2);
    const other = (s.turn + 1) % 4;
    expect(() => applyChips(s, other, { t: "trump", suit: null })).toThrow();
  });
});
