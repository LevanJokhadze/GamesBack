import { describe, expect, it } from "vitest";
import { HistoryGame, rebuildGameRatings, titleFor, ratedGameOf, penaltyGame } from "../src/ratings";

describe("titles", () => {
  it("Master after more than 10 rated games, GrandMaster after more than 15", () => {
    expect(titleFor(0)).toBeNull();
    expect(titleFor(10)).toBeNull();
    expect(titleFor(11)).toBe("master");
    expect(titleFor(15)).toBe("master");
    expect(titleFor(16)).toBe("grandmaster");
  });
});

describe("rebuilding per-game Elo", () => {
  const t0 = Date.parse("2026-11-20T10:00:00Z");
  const g = (id: string, min: number, mode: string, seats: (string | null)[], totals: number[], pairs = false): HistoryGame => ({
    id, at: t0 + min * 60_000, roomCode: "R" + id, mode, pairs, totals,
    seats: seats.map((userId, i) => ({ userId, place: 1 + totals.filter((x) => x > totals[i]).length })),
  });

  it("maps modes to games", () => {
    expect(ratedGameOf("standard")).toBe("joker");
    expect(ratedGameOf("nines")).toBe("joker");
    expect(ratedGameOf("bura")).toBe("bura");
    expect(ratedGameOf("backgammon")).toBe("backgammon");
  });

  it("replays each game's Elo on its own", () => {
    const games = [
      g("1", 0, "standard", ["a", null, "b", null], [900, 400, 100, -300]),
      g("2", 10, "backgammon", ["a", "b"], [5, 1]),
      g("3", 20, "backgammon", ["b", "a"], [5, 3]),
    ];
    const r = rebuildGameRatings(games, []);
    const a = r.ratings.get("a")!;
    const b = r.ratings.get("b")!;
    expect(a.joker!.games).toBe(1);
    expect(a.joker!.rating).toBeGreaterThan(1500);
    // Backgammon starts at 1500 for both, whatever happened at Joker.
    expect(r.seatChanges.get("2")).toEqual([{ before: 1500, after: 1520 }, { before: 1500, after: 1480 }]);
    expect(r.seatChanges.get("3")![0]).toMatchObject({ before: 1480 });
    expect(a.backgammon).toMatchObject({ games: 2, wins: 1, peak: 1520 });
    expect(b.bura).toBeUndefined();
    expect(r.seatChanges.get("1")![1]).toBeNull();
  });

  it("charges a penalty to the game played in that room", () => {
    const games = [g("1", 30, "bura", ["a", null, null, null], [11, 0, 11, 0], true)];
    const p = { userId: "a", amount: 5, at: t0, roomCode: "R1", game: null };
    expect(penaltyGame(p, games)).toBe("bura");
    expect(penaltyGame({ ...p, roomCode: "OTHER" }, games)).toBeNull();
    const r = rebuildGameRatings(games, [p, { ...p, roomCode: "OTHER" }]);
    expect(r.unplacedPenalties).toBe(1);
    // -5 before the game, then the win.
    expect(r.seatChanges.get("1")![0]!.before).toBe(1495);
  });
});
