import { describe, expect, it } from "vitest";
import { Conn, RoomCore, RoomHost } from "../src/room-core";

function setup() {
  const conns: Conn[] = [];
  let rated = 0;
  const host: RoomHost = {
    connections: () => conns,
    persist: async () => {},
    setTimer: async () => {},
    resolveUser: async (token) => ({ id: token, name: `nick_${token}`, avatarUrl: null, rating: 1500 }),
    rateGame: async () => {
      rated++;
      return { matchId: "m", changes: [] };
    },
  };
  const room = new RoomCore(host, null);
  const join = async (token: string) => {
    const sent: any[] = [];
    let id: string | null = null;
    const c: Conn = { send: (t) => sent.push(JSON.parse(t)), close: () => {}, getPlayerId: () => id, setPlayerId: (v) => (id = v) };
    conns.push(c);
    await room.onMessage(c, JSON.stringify({ t: "hello", token }));
    const say = (m: object) => room.onMessage(c, JSON.stringify(m));
    return { c, sent, say, last: () => [...sent].reverse().find((m) => m.t === "state")?.room };
  };
  /** Runs the clock past the current phase. */
  const advance = async () => {
    const g = room.data!.game as any;
    room.data!.deadline = Date.now() - 100;
    g.endsAt = Date.now() - 100;
    await room.onTimer();
  };
  return { room, join, advance, rated: () => rated };
}

describe("mafia room", () => {
  it("sets the table size, deals roles, gates voice and chat, runs to the end unrated", async () => {
    const { room, join, advance, rated } = setup();
    await room.init("MAFIA", "mafia");
    const a = await join("a");
    const b = await join("b");
    expect(a.last().seats.length).toBe(6);
    await a.say({ t: "config", config: { seats: 8 } });
    expect(a.last().seats.length).toBe(8);
    await a.say({ t: "config", config: { seats: 4 } });
    expect(a.last().seats.length).toBe(8);
    await a.say({ t: "start" });
    let v = a.last();
    expect(v.status).toBe("playing");
    expect(v.game.kind).toBe("mafia");
    expect(v.game.phase).toBe("intro");
    expect(v.game.myRole).toBeTruthy();
    expect(v.game.roles.filter((r: string | null) => r !== null).length).toBeGreaterThanOrEqual(1);

    // Both join voice; at night nobody's audio is relayed, and the chat is closed.
    await a.say({ t: "voice", on: true });
    await b.say({ t: "voice", on: true });
    b.sent.length = 0;
    await a.say({ t: "pcm", d: "AAAA" });
    expect(b.sent.some((m) => m.t === "pcm")).toBe(false);
    await a.say({ t: "chat", text: "hi" });
    expect(a.sent.at(-1)).toMatchObject({ t: "error" });

    // Day 1: seat 0 (player a) speaks first and is heard.
    await advance();
    v = a.last();
    expect(v.game.phase).toBe("speech");
    expect(v.game.speaker).toBe(0);
    expect(v.game.canTalk[0]).toBe(true);
    b.sent.length = 0;
    await a.say({ t: "pcm", d: "AAAA" });
    expect(b.sent.some((m) => m.t === "pcm")).toBe(true);
    // Player b talks out of turn only by taking a foul.
    a.sent.length = 0;
    await b.say({ t: "pcm", d: "BBBB" });
    expect(a.sent.some((m) => m.t === "pcm")).toBe(false);
    await b.say({ t: "mafia", action: { t: "foul" } });
    expect(b.last().game.fouls[1]).toBe(1);
    await b.say({ t: "pcm", d: "BBBB" });
    expect(a.sent.some((m) => m.t === "pcm")).toBe(true);

    // Let the clock play the rest; humans never act.
    for (let k = 0; k < 3000 && room.data!.status === "playing"; k++) await advance();
    v = a.last();
    expect(v.status).toBe("finished");
    expect(v.game.phase).toBe("gameOver");
    expect(v.game.roles.every((r: string | null) => r !== null)).toBe(true);
    expect(["town", "mafia"]).toContain(v.game.winner);
    expect(rated()).toBe(0);
  });
});
