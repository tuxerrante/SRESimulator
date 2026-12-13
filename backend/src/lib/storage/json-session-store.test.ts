import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonSessionStore } from "./json-session-store";

const HOUR_MS = 60 * 60 * 1000;

describe("JsonSessionStore AI turns and idle timeout", () => {
  const store = new JsonSessionStore();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));
    delete process.env.SESSION_IDLE_TIMEOUT_MS;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.SESSION_IDLE_TIMEOUT_MS;
  });

  it("counts turns up to the cap, refreshes activity and hands a turn back without going negative", async () => {
    const token = await store.create("easy", "The Sleeping Cluster");

    await expect(store.reserveAiTurn(token, 2)).resolves.toBe("reserved");
    vi.setSystemTime(Date.now() + 1000);
    await expect(store.reserveAiTurn(token, 2)).resolves.toBe("reserved");
    expect((await store.get(token))!.lastActivityAt).toBe(Date.now());
    // At the cap nothing is written, so a refusal never needs handing back.
    await expect(store.reserveAiTurn(token, 2)).resolves.toBe("capped");
    expect((await store.get(token))!.aiTurns).toBe(2);

    await store.releaseAiTurn(token);
    await store.releaseAiTurn(token);
    await store.releaseAiTurn(token);
    expect((await store.get(token))!.aiTurns).toBe(0);
  });

  it("expires a session idle past the timeout, long before the 24h TTL", async () => {
    const idle = await store.create("hard", "The Partition Hang");
    const active = await store.create("hard", "Cosmos DB Flood");

    vi.setSystemTime(Date.now() + 90 * 60 * 1000);
    await store.touch(active);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);

    await expect(store.get(idle)).resolves.toBeNull();
    await expect(store.reserveAiTurn(idle, 40)).resolves.toBe("not-live");
    await expect(store.get(active)).resolves.not.toBeNull();
  });

  it("keeps an idle session readable for score submission until the hard TTL", async () => {
    const token = await store.create("easy", "Master Down");

    vi.setSystemTime(Date.now() + 3 * HOUR_MS);

    await expect(store.get(token)).resolves.toBeNull();
    await expect(store.get(token, { includeIdle: true })).resolves.not.toBeNull();
    await expect(store.validateAndConsume(token, { includeIdle: true })).resolves.not.toBeNull();
  });

  it("honours a configured idle timeout", async () => {
    process.env.SESSION_IDLE_TIMEOUT_MS = String(5 * 60 * 1000);
    const token = await store.create("medium", "Bad Egress");

    vi.setSystemTime(Date.now() + 6 * 60 * 1000);

    await expect(store.get(token)).resolves.toBeNull();
  });

  it("still ends an active session at the 24h hard TTL", async () => {
    const token = await store.create("easy", "Master Down");

    for (let elapsed = 0; elapsed < 24; elapsed += 1) {
      vi.setSystemTime(Date.now() + HOUR_MS);
      await store.touch(token);
    }
    vi.setSystemTime(Date.now() + 1000);

    await expect(store.get(token)).resolves.toBeNull();
  });

  it("does not count a turn on a consumed session", async () => {
    const token = await store.create("easy", "Invalid SKU");
    await store.validateAndConsume(token);

    await expect(store.reserveAiTurn(token, 40)).resolves.toBe("not-live");
  });
});
