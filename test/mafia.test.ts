import { describe, expect, it } from "vitest";
import { MafiaState, applyMafia, isMafiaRole, mafiaCanTalk, mafiaRoles, mafiaTick, mafiaView, newMafia } from "../src/mafia";

const T0 = 1_000_000;
const humans = (n: number) => Array(n).fill(false);
const tick = (s: MafiaState) => mafiaTick(s, s.endsAt);
const act = (s: MafiaState, seat: number, a: Parameters<typeof applyMafia>[2]) => applyMafia(s, seat, a, s.startedAt + 10);

/** A 6-seat game with fixed roles: 0 Don, 1 mafia, 2 detective, 3 doctor, 4 and 5 civilians. */
function fixed(): MafiaState {
  const s = newMafia({ seats: 6, bots: humans(6), now: T0 }, 7);
  s.roles = ["don", "mafia", "detective", "doctor", "civilian", "civilian"];
  return s;
}

/** Runs day 1 (everyone finishes) and returns the state at the start of night 2. */
function toNight(s: MafiaState): MafiaState {
  s = tick(s); // intro -> speeches
  while (s.phase === "speech") s = act(s, s.speaker, { t: "finish" });
  return s;
}

/** Plays a night: mafia kill `kill`, the doctor heals `heal`. */
function night(s: MafiaState, kill: number, heal: number): MafiaState {
  expect(s.phase).toBe("nightMafia");
  for (const i of [0, 1]) if (s.alive[i]) s = act(s, i, { t: "pick", seat: kill });
  for (const i of [0, 1]) if (s.alive[i]) s = act(s, i, { t: "lock" });
  // The video's order: mafia, Don, (maniac), detective, doctor.
  s = tick(s);
  expect(s.phase).toBe("nightDon");
  s = tick(s);
  expect(s.phase).toBe("nightDetective");
  if (s.alive[2]) s = act(s, 2, { t: "check", seat: 4 });
  s = tick(s);
  expect(s.phase).toBe("nightDoctor");
  if (s.alive[3]) s = act(s, 3, { t: "heal", seat: heal });
  s = tick(s);
  expect(s.phase === "dawn" || s.phase === "gameOver").toBe(true);
  return s;
}

describe("mafia roles", () => {
  it("deals the Don, mafia, a detective, a doctor and civilians", () => {
    expect(mafiaRoles(6).sort()).toEqual(["civilian", "civilian", "detective", "doctor", "don", "mafia"]);
    for (let n = 6; n <= 12; n++) {
      const r = mafiaRoles(n);
      expect(r.length).toBe(n);
      expect(r.filter((x) => x === "don").length).toBe(1);
      const m = r.filter(isMafiaRole).length;
      expect(m).toBe(n >= 12 ? 4 : n >= 9 ? 3 : 2);
      expect(r.filter((x) => x === "maniac").length).toBe(n >= 10 ? 1 : 0);
      const s = newMafia({ seats: n, bots: humans(n), now: T0 }, n);
      expect(s.roles.slice().sort()).toEqual(r.slice().sort());
    }
    expect(() => newMafia({ seats: 5, bots: humans(5) })).toThrow();
  });

  it("shows players only their own card, and the mafia each other's", () => {
    const s = fixed();
    expect(mafiaView(s, 4).roles).toEqual([null, null, null, null, "civilian", null]);
    expect(mafiaView(s, 1).roles).toEqual(["don", "mafia", null, null, null, null]);
    expect(mafiaView(s, null).roles.every((r) => r === null)).toBe(true);
  });
});

describe("mafia flow", () => {
  it("day 1 introductions go round the table in seat order, then night falls", () => {
    let s = tick(fixed());
    expect(s.phase).toBe("speech");
    expect(s.day).toBe(1);
    const order: number[] = [];
    while (s.phase === "speech") {
      order.push(s.speaker);
      expect(mafiaCanTalk(s, s.speaker, s.startedAt)).toBe(true);
      expect(mafiaCanTalk(s, (s.speaker + 1) % 6, s.startedAt)).toBe(false);
      // Nobody names candidates on day 1.
      expect(() => act(s, s.speaker, { t: "nominate", seat: (s.speaker + 1) % 6 })).toThrow();
      s = s.speaker === 2 ? tick(s) : act(s, s.speaker, { t: "finish" });
    }
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(s.phase).toBe("nightMafia");
  });

  it("the mafia see each other's pick, the Don's pick wins, the doctor can save", () => {
    let s = toNight(fixed());
    s = act(s, 1, { t: "pick", seat: 4 });
    expect(mafiaView(s, 0).mafiaPicks![1]).toBe(4);
    expect(mafiaView(s, 4).mafiaPicks).toBeNull();
    expect(() => act(s, 0, { t: "pick", seat: 1 })).toThrow(); // not a partner
    s = act(s, 0, { t: "pick", seat: 5 });
    s = act(s, 0, { t: "lock" });
    s = act(s, 1, { t: "lock" });
    s = tick(s);
    expect(s.target).toBe(5);
    // Right after the mafia, the Don looks for the detective.
    expect(s.phase).toBe("nightDon");
    s = act(s, 0, { t: "check", seat: 2 });
    expect(mafiaView(s, 0).checks).toEqual([{ night: 2, seat: 2, hit: true }]);
    s = tick(s);
    // Detective finds the Don.
    s = act(s, 2, { t: "check", seat: 0 });
    expect(mafiaView(s, 2).checks).toEqual([{ night: 2, seat: 0, hit: true }]);
    expect(mafiaView(s, 4).checks).toEqual([]);
    s = tick(s);
    s = act(s, 3, { t: "heal", seat: 5 });
    s = tick(s);
    expect(s.phase).toBe("dawn");
    expect(s.alive.every(Boolean)).toBe(true);
    expect(s.log.at(-1)!.kind).toBe("quiet");
    // The doctor can never heal the same player again.
    s = tick(s); // dawn -> day 2 speeches (nobody died, no last words)
    expect(s.phase).toBe("speech");
  });

  it("a night victim leaves last words; day 2 is opened by the second player", () => {
    let s = toNight(fixed());
    s = night(s, 4, 3);
    expect(s.alive[4]).toBe(false);
    expect(s.log.at(-1)).toMatchObject({ kind: "killed", seat: 4, day: 2 });
    s = tick(s);
    expect(s.phase).toBe("lastWill");
    expect(s.speaker).toBe(4);
    expect(mafiaCanTalk(s, 4, s.startedAt)).toBe(true);
    s = act(s, 4, { t: "finish" });
    expect(s.phase).toBe("speech");
    expect(s.day).toBe(2);
    expect(s.speaker).toBe(1);
    expect(s.queue).toEqual([2, 3, 5, 0]);
    // A dead player can't talk or take a foul.
    expect(mafiaCanTalk(s, 4, s.startedAt)).toBe(false);
    expect(() => act(s, 4, { t: "foul" })).toThrow();
  });

  it("one candidate: everyone is asked again, and if nobody adds one the candidate is out", () => {
    let s = toNight(fixed());
    s = night(s, 4, 4); // saved
    s = tick(s); // day 2 speeches
    // Speaker 1 names player 5 during the speech; the rest pass.
    s = act(s, 1, { t: "nominate", seat: 5 });
    expect(() => act(s, 1, { t: "nominate", seat: 2 })).toThrow();
    s = act(s, 1, { t: "finish" });
    while (s.phase === "speech" || s.phase === "nominate") {
      if (s.phase === "speech") s = act(s, s.speaker, { t: "finish" });
      else s = act(s, s.speaker, { t: "nominate", seat: null });
    }
    expect(s.phase).toBe("reask");
    expect(s.nominees).toEqual([5]);
    for (let i = 0; i < 6; i++) s = act(s, i, { t: "nominate", seat: null });
    s = tick(s);
    expect(s.phase).toBe("lastWill");
    expect(s.alive[5]).toBe(false);
    s = tick(s);
    expect(s.phase).toBe("nightMafia");
  });

  it("several candidates defend 30 s each, a tie is voted again, a second tie asks whether all leave", () => {
    let s = toNight(fixed());
    s = night(s, 4, 4);
    s = tick(s);
    // Speakers 1 and 2 name 4 and 5.
    while (s.phase === "speech" || s.phase === "nominate") {
      if (s.phase === "nominate") {
        const pick = s.speaker === 1 ? 4 : s.speaker === 2 ? 5 : null;
        s = act(s, s.speaker, { t: "nominate", seat: pick });
      } else s = act(s, s.speaker, { t: "finish" });
    }
    expect(s.phase).toBe("defense");
    expect(s.speaker).toBe(4);
    expect(s.endsAt - s.startedAt).toBe(30_000);
    s = act(s, 4, { t: "finish" });
    expect(s.speaker).toBe(5);
    s = tick(s);
    expect(s.phase).toBe("vote");
    for (const [v, c] of [[0, 4], [1, 4], [2, 4], [3, 5], [4, 5], [5, 5]] as const) s = act(s, v, { t: "vote", seat: c });
    expect(mafiaView(s, 0).answered!.every(Boolean)).toBe(true);
    s = tick(s);
    expect(s.log.at(-1)!.kind).toBe("tie");
    expect(s.phase).toBe("defense");
    expect(s.endsAt - s.startedAt).toBe(30_000);
    s = tick(s);
    s = tick(s);
    expect(s.phase).toBe("vote");
    for (const [v, c] of [[0, 4], [1, 4], [2, 4], [3, 5], [4, 5], [5, 5]] as const) s = act(s, v, { t: "vote", seat: c });
    s = tick(s);
    expect(s.phase).toBe("evict");
    expect(mafiaView(s, 0).evictNeed).toBe(4);
    // Only 3 of 6 want both out: not more than half, nobody leaves.
    for (const [v, y] of [[0, true], [1, true], [2, true], [3, false], [4, false], [5, false]] as const) s = act(s, v, { t: "evict", yes: y });
    expect(() => act(s, 0, { t: "evict", yes: false })).toThrow();
    s = tick(s);
    expect(s.log.at(-2)).toMatchObject({ kind: "evictVote", yes: 3, need: 4 });
    expect(s.log.at(-1)!.kind).toBe("noElimination");
    expect(s.phase).toBe("nightMafia");
    expect(s.alive.filter(Boolean).length).toBe(6);
  });

  it("a player who doesn't vote gives the vote to the last candidate; if the table agrees, both tied players leave", () => {
    let s = toNight(fixed());
    s = night(s, 4, 4);
    s = tick(s);
    while (s.phase === "speech" || s.phase === "nominate") {
      if (s.phase === "nominate") {
        const pick = s.speaker === 1 ? 4 : s.speaker === 2 ? 5 : null;
        s = act(s, s.speaker, { t: "nominate", seat: pick });
      } else s = act(s, s.speaker, { t: "finish" });
    }
    s = tick(s);
    s = tick(s);
    expect(s.phase).toBe("vote");
    // 3 vote for 4, two for 5, player 3 doesn't vote: that vote goes to 5 (the last candidate) -> tie.
    for (const [v, c] of [[0, 4], [1, 4], [2, 4], [4, 5], [5, 5]] as const) s = act(s, v, { t: "vote", seat: c });
    s = tick(s);
    expect(s.log.at(-2)).toMatchObject({ kind: "votes", votes: [{ seat: 4, n: 3 }, { seat: 5, n: 3 }] });
    s = tick(s);
    s = tick(s);
    for (const [v, c] of [[0, 4], [1, 4], [2, 4], [3, 5], [4, 5], [5, 5]] as const) s = act(s, v, { t: "vote", seat: c });
    s = tick(s);
    expect(s.phase).toBe("evict");
    for (let i = 0; i < 4; i++) s = act(s, i, { t: "evict", yes: true });
    s = tick(s); // player 4 and 5 never answered: that counts as no
    expect(s.alive[4]).toBe(false);
    expect(s.alive[5]).toBe(false);
    // 2 mafia vs 2 town: the mafia win straight away.
    expect(s.winner).toBe("mafia");
  });

  it("day 3 goes straight to speeches, opened by the third player (no open talk)", () => {
    let s = toNight(fixed());
    s = night(s, 4, 4);
    s = tick(s);
    while (s.phase !== "nightMafia") s = s.phase === "nominate" ? act(s, s.speaker, { t: "nominate", seat: null }) : tick(s);
    s = night(s, 5, 3);
    s = tick(s); // last words of 5
    s = tick(s);
    expect(s.phase).toBe("speech");
    expect(s.day).toBe(3);
    expect(s.speaker).toBe(2);
  });

  it("the doctor can't heal the same player twice", () => {
    let s = toNight(fixed());
    s = night(s, 4, 4);
    s = tick(s);
    while (s.phase !== "nightMafia") s = s.phase === "nominate" ? act(s, s.speaker, { t: "nominate", seat: null }) : tick(s);
    s = act(s, 0, { t: "pick", seat: 5 });
    s = act(s, 0, { t: "lock" });
    s = act(s, 1, { t: "pick", seat: 5 });
    s = act(s, 1, { t: "lock" });
    s = tick(s);
    s = tick(s);
    s = tick(s);
    expect(s.phase).toBe("nightDoctor");
    expect(mafiaView(s, 3).healHistory).toEqual([4]);
    expect(() => act(s, 3, { t: "heal", seat: 4 })).toThrow(/twice/);
  });
});

describe("mafia maniac", () => {
  /** 10 seats: 0 Don, 1-2 mafia, 3 maniac, 4 detective, 5 doctor, 6-9 civilians. */
  function ten(): MafiaState {
    const s = newMafia({ seats: 10, bots: humans(10), now: T0 }, 3);
    s.roles = ["don", "mafia", "mafia", "maniac", "detective", "doctor", "civilian", "civilian", "civilian", "civilian"];
    return s;
  }
  function mafiaKill(s: MafiaState, seat: number): MafiaState {
    for (const i of [0, 1, 2]) if (s.alive[i]) s = act(s, i, { t: "pick", seat });
    for (const i of [0, 1, 2]) if (s.alive[i]) s = act(s, i, { t: "lock" });
    return tick(s);
  }
  function skipDay(s: MafiaState): MafiaState {
    while (s.phase !== "nightMafia") s = s.phase === "nominate" ? act(s, s.speaker, { t: "nominate", seat: null }) : tick(s);
    return s;
  }

  it("sleeps through the first night, then kills on its own; both victims die and both leave last words", () => {
    let s = toNight(ten());
    s = mafiaKill(s, 6);
    expect(s.phase).toBe("nightDon");
    s = tick(s);
    expect(s.phase).toBe("nightDetective"); // no maniac on the first night
    // The detective sees the maniac as not mafia.
    s = act(s, 4, { t: "check", seat: 3 });
    expect(mafiaView(s, 4).checks.at(-1)).toMatchObject({ seat: 3, hit: false });
    s = tick(s);
    s = act(s, 5, { t: "heal", seat: 6 });
    s = tick(s);
    expect(s.phase).toBe("dawn");
    expect(s.alive.every(Boolean)).toBe(true);
    s = skipDay(tick(s));
    s = mafiaKill(s, 7);
    s = tick(s);
    expect(s.phase).toBe("nightManiac");
    expect(mafiaView(s, 3).myRole).toBe("maniac");
    expect(() => act(s, 3, { t: "pick", seat: 3 })).toThrow();
    expect(() => act(s, 6, { t: "pick", seat: 8 })).toThrow();
    s = act(s, 3, { t: "pick", seat: 0 }); // the maniac can shoot the Don
    expect(mafiaView(s, 3).nightPick).toBe(0);
    s = tick(s);
    expect(s.phase).toBe("nightDetective");
    s = tick(s);
    s = act(s, 5, { t: "heal", seat: 9 });
    s = tick(s);
    expect(s.alive[0]).toBe(false);
    expect(s.alive[7]).toBe(false);
    expect(s.log.slice(-2).map((e) => [e.kind, e.seat])).toEqual([["killed", 0], ["killed", 7]]);
    s = tick(s);
    expect([s.phase, s.speaker]).toEqual(["lastWill", 0]);
    s = act(s, 0, { t: "finish" });
    expect([s.phase, s.speaker]).toEqual(["lastWill", 7]);
    s = act(s, 7, { t: "finish" });
    expect(s.phase).toBe("speech");
  });

  it("the maniac wins when only one other player is left; the town needs the maniac gone too", () => {
    let s = tick(ten());
    for (let i = 0; i < 4; i++) s = act(s, i, { t: "finish" }); // the detective (4) is speaking
    // Everyone but the maniac, the detective and one mafia fouls out.
    for (const p of [0, 1, 5, 6, 7, 8, 9]) for (let k = 0; k < 4; k++) if (s.phase !== "gameOver") s = applyMafia(s, p, { t: "foul" }, s.startedAt + 100_000 * (k + 1));
    expect(s.phase).not.toBe("gameOver"); // 1 mafia, maniac, detective
    let a = s;
    for (let k = 0; k < 4; k++) if (a.phase !== "gameOver") a = applyMafia(a, 2, { t: "foul" }, a.startedAt + 900_000 * (k + 1));
    expect(a.alive.filter(Boolean).length).toBe(2);
    expect(a.winner).toBe("maniac");
    // With the mafia gone the game goes on while the maniac lives.
    let b = tick(ten());
    for (let i = 0; i < 5; i++) b = act(b, i, { t: "finish" }); // the doctor (5) is speaking
    for (const p of [0, 1, 2]) for (let k = 0; k < 4; k++) b = applyMafia(b, p, { t: "foul" }, b.startedAt + 100_000 * (k + 1));
    expect(b.phase).not.toBe("gameOver");
    for (let k = 0; k < 4; k++) if (b.phase !== "gameOver") b = applyMafia(b, 3, { t: "foul" }, b.startedAt + 900_000 * (k + 1));
    expect(b.winner).toBe("town");
  });
});

describe("mafia fouls and endings", () => {
  it("talking out of turn costs a foul and opens the mic for 15 s; the 4th foul removes the player", () => {
    let s = tick(fixed()); // speaker 0
    const at = s.startedAt + 10;
    expect(() => act(s, 0, { t: "foul" })).toThrow(); // it's their turn
    s = act(s, 4, { t: "foul" });
    expect(s.fouls[4]).toBe(1);
    expect(mafiaCanTalk(s, 4, at + 14_000)).toBe(true);
    expect(mafiaCanTalk(s, 4, at + 15_001)).toBe(false);
    s = applyMafia(s, 4, { t: "foul" }, at + 20_000);
    s = applyMafia(s, 4, { t: "foul" }, at + 40_000);
    expect(s.alive[4]).toBe(true);
    s = applyMafia(s, 4, { t: "foul" }, at + 60_000);
    expect(s.alive[4]).toBe(false);
    expect(s.log.at(-1)).toMatchObject({ kind: "foulOut", seat: 4, fouls: 4 });
    expect(s.queue).not.toContain(4);
    // No talking (or fouls) at night.
    s = toNight(s);
    expect(() => act(s, 5, { t: "foul" })).toThrow();
  });

  it("the town wins when the mafia are gone, the mafia when they are as many as the rest", () => {
    let s = tick(fixed());
    s = act(s, 0, { t: "finish" });
    s = act(s, 1, { t: "finish" }); // player 2 is speaking
    // Two civilians foul out: 2 mafia vs 2 town -> mafia win.
    let m = s;
    for (const p of [4, 5]) for (let k = 0; k < 4; k++) m = applyMafia(m, p, { t: "foul" }, m.startedAt + 100_000 * (k + 1));
    expect(m.phase).toBe("gameOver");
    expect(m.winner).toBe("mafia");
    expect(mafiaView(m, 4).roles.every((r) => r !== null)).toBe(true);
    // Both mafia foul out -> town wins.
    let t = s;
    for (const p of [0, 1]) for (let k = 0; k < 4; k++) if (t.phase !== "gameOver") t = applyMafia(t, p, { t: "foul" }, t.startedAt + 100_000 * (k + 1));
    expect(t.winner).toBe("town");
  });

  it("games full of bots always finish", () => {
    for (let n = 6; n <= 12; n++) {
      for (let seed = 1; seed <= 15; seed++) {
        let s = newMafia({ seats: n, bots: Array(n).fill(true), now: T0 }, seed * 97 + n);
        let k = 0;
        while (s.phase !== "gameOver" && k++ < 2000) s = tick(s);
        expect(s.phase).toBe("gameOver");
        expect(s.winner).not.toBeNull();
      }
    }
  });
});
