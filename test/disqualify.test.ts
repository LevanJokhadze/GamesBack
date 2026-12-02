import { describe, expect, it } from "vitest";
import { Conn, RoomCore, RoomHost } from "../src/room-core";
import { isDisqualified, looksLikeKilla, unlockPhraseOk } from "../src/disqualify";
import { MemoryStore } from "../src/store";

describe("disqualification", () => {
  it("accepts only the unlock phrase, ignoring case and extra spaces", () => {
    expect(unlockPhraseOk("i am utvino")).toBe(true);
    expect(unlockPhraseOk("  I  AM Utvino ")).toBe(true);
    expect(unlockPhraseOk("i am utvin")).toBe(false);
    expect(unlockPhraseOk("")).toBe(false);
    expect(unlockPhraseOk(undefined)).toBe(false);
  });

  it("finds Killa look-alikes and leaves other names alone", () => {
    for (const n of ["Killa", "kila", "KILLA1", "K1lla", "Kiilla", "კილა", "Кила", "xx_killa_xx", "Ki11a"]) expect(looksLikeKilla(n), n).toBe(true);
    for (const n of ["Levan", "Nika", "Kola", "Lika", "Giorgi"]) expect(looksLikeKilla(n), n).toBe(false);
  });

  it("is only in force until the end time", () => {
    expect(isDisqualified(null)).toBe(false);
    expect(isDisqualified(new Date(Date.now() + 60_000).toISOString())).toBe(true);
    expect(isDisqualified(new Date(Date.now() - 60_000).toISOString())).toBe(false);
  });

  it("store sets and clears it", async () => {
    const s = new MemoryStore();
    const { user, token } = await s.register({ nickname: "Killa", firstName: "K", lastName: "L", avatar: { type: "image/png", data: Buffer.from("x") }, password: "secret12" });
    expect(await s.disqualify([user.id], new Date(Date.now() + 2 * 86400_000))).toBe(1);
    expect(isDisqualified((await s.userByToken(token))!.disqualifiedUntil)).toBe(true);
    await s.clearDisqualification(user.id);
    expect(isDisqualified((await s.userByToken(token))!.disqualifiedUntil)).toBe(false);
  });

  it("a disqualified player cannot sit at a table", async () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    const conns: Conn[] = [];
    const host: RoomHost = {
      connections: () => conns,
      persist: async () => {},
      setTimer: async () => {},
      resolveUser: async (token) => ({ id: token, name: token, avatarUrl: null, rating: 1500, disqualifiedUntil: token === "bad" ? until : null }),
    };
    const room = new RoomCore(host, null);
    await room.init("ABCDE");
    const sent: any[] = [];
    let id: string | null = null;
    const c: Conn = { send: (t) => sent.push(JSON.parse(t)), close: () => {}, getPlayerId: () => id, setPlayerId: (v) => (id = v) };
    conns.push(c);
    await room.onMessage(c, JSON.stringify({ t: "hello", token: "bad" }));
    expect(sent.find((m) => m.t === "error")?.code).toBe("disqualified");
    expect(sent.some((m) => m.t === "state")).toBe(false);
  });
});
