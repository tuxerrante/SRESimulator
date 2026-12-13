import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_ENV_KEYS = [
  "AI_BUDGET_READ_RATE_LIMIT_MAX",
  "AI_RATE_LIMIT_REDIS_URL",
  "DATA_DIR",
  "STORAGE_BACKEND",
] as const;
const ORIGINAL_ENV = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
  for (const key of TEST_ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Fresh module graph per server: the status cache and the storage singletons are per module. */
async function withStatusServer(
  run: (baseUrl: string, storage: typeof import("../lib/storage")) => Promise<void>,
): Promise<void> {
  vi.resetModules();
  const storage = await import("../lib/storage");
  await storage.initStorage();
  const { statusRouter } = await import("./status");

  const app = express();
  app.use("/api/status", statusRouter);
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}/api/status`, storage);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("GET /api/status", () => {
  let dataDir: string;

  beforeEach(async () => {
    restoreEnv();
    delete process.env.AI_RATE_LIMIT_REDIS_URL;
    process.env.STORAGE_BACKEND = "json";
    dataDir = await mkdtemp(path.join(tmpdir(), "status-route-"));
    process.env.DATA_DIR = dataDir;
  });

  afterEach(async () => {
    restoreEnv();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("answers inactive, uncached by the browser, when no window is set", async () => {
    await withStatusServer(async (url) => {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        maintenance: { active: false, until: null, remainingMs: null, message: null },
      });
    });
  });

  it("reports a stored window to an unauthenticated caller", async () => {
    const untilMs = Date.now() + 10 * 60_000;
    await withStatusServer(async (url, storage) => {
      await storage.getMaintenanceStore().set({ untilMs, message: "Upgrading the database" });
      const response = await fetch(url);
      const body = (await response.json()) as { maintenance: Record<string, unknown> };
      expect(body.maintenance).toMatchObject({
        active: true,
        until: new Date(untilMs).toISOString(),
        message: "Upgrading the database",
      });
      expect(body.maintenance.remainingMs).toBeGreaterThan(9 * 60_000);
      expect(body.maintenance.remainingMs).toBeLessThanOrEqual(10 * 60_000);
    });
  });

  it("treats an expired window as no window", async () => {
    await withStatusServer(async (url, storage) => {
      await storage.getMaintenanceStore().set({ untilMs: Date.now() - 1, message: "stale" });
      const body = (await (await fetch(url)).json()) as { maintenance: { active: boolean } };
      expect(body.maintenance.active).toBe(false);
    });
  });

  it("is rate-limited by the public-read cap", async () => {
    process.env.AI_BUDGET_READ_RATE_LIMIT_MAX = "2";
    await withStatusServer(async (url) => {
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url)).status).toBe(429);
    });
  });
});
