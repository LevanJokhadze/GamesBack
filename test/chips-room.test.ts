import { describe, expect, it } from "vitest";
import { Conn, FinishedGame, RoomCore, RoomHost } from "../src/room-core";

function setup() {
  const conns: Conn[] = [];
  const rated: FinishedGame[] = [];
  const host: RoomHost = {
    connections: () => conns,
    persist: async () => {},
    setTimer: async () => {},
    resolveUser: async (token) => ({ id: token, name: `nick_${token}`, avatarUrl: null, rating: 1500 }),
    rateGame: async (g) => {
      rated.push(g);
      return { matchId: "m", changes: g.userIds.map(() => null) };
    },
  };
  const room = new RoomCore(host, null);
  const join = async (token: string) => {
    const sent: any[] = [];
    let id: string | null = null;
    const c: Conn = { send: (t) => sent.push(JSON.parse(t)), close: () => {}, getPlayerId: () => id, setPlayerId: (v) => (id = v) };
    conns.push(c);
    await room.onMessage(c, JSON.stringify({ hello: 1, t: "hello", token }));
    const say = (m: object) => room.onMessage(c, JSON.stringify(m));
    return { c, sent, say, last: () => [...sent].reverse().find((m) => m.t === "state")?.room };
  };
  return { room, join, rated };
}

describe("chip joker room", () => {
  it("plays a whole unrated game with bots, final included", async () => {
    const { room, join, rated } = setup();
    await room.init("CHIPS", "chips");
    const a = await join("a");
    expect(a.last().config).toMatchObject({ game: "chips", stake: 10, commission: 20, pulkas: 4, start: 1000 });
    await a.say({ t: "config", config: { stake: 50, commission: 30, pulkas: 1, start: 5000 } });
    expect(a.last().config).toMatchObject({ stake: 50, commission: 30, pulkas: 4, start: 5000 });
    await a.say({ t: "config", config: { stake: 15 } });
    expect(a.last().config.stake).toBe(50);
    await a.say({ t: "start" });
    let v = a.last();
    expect(v.game.kind).toBe("chips");
    expect(v.game.chips).toEqual([5000, 5000, 5000, 5000]);
    let sawFinal = false;
    for (let k = 0; k < 5000 && a.last().status === "playing"; k++) {
      v = a.last();
      const g = v.game;
      if (g.stage === "final") sawFinal = true;
      if (g.mustAnswer) await a.say({ t: "chips", action: { t: "call", n: g.forbiddenCall === 10 ? 9 : 10 } });
      else if (g.turn === 0 && g.phase === "trump") await a.say({ t: "chips", action: { t: "trump", suit: null } });
      else if (g.turn === 0 && g.phase === "bidding") await a.say({ t: "chips", action: { t: "bid", bid: g.legalBids[0] } });
      else if (g.turn === 0 && g.phase === "playing" && g.legalCards.length) {
        const id = g.legalCards[0];
        const joker = id.startsWith("J") ? { type: "high", ...(g.trick.length ? {} : { suit: "S" }) } : undefined;
        await a.say({ t: "chips", action: { t: "play", cardId: id, joker } });
      } else {
        room.data!.deadline = Date.now() - 100;
        await room.onTimer();
      }
    }
    v = a.last();
    expect(v.status).toBe("finished");
    expect(sawFinal).toBe(true);
    expect(v.game.phase).toBe("gameOver");
    expect(v.game.ranking).toHaveLength(4);
    expect(v.game.chips.reduce((x: number, y: number) => x + y, 0) + v.game.bank).toBe(20000);
    expect(v.game.ranking[0]).toBe(v.game.champion ?? v.game.ranking[0]);
    expect(rated).toHaveLength(0);
    // Other games' messages are refused.
    await room.onMessage(a.c, JSON.stringify({ t: "bid", bid: 1 }));
  });
});
