import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type sql from "mssql";
import { PgMaintenanceStore } from "./pg-maintenance-store";
import type { PgQueryable } from "./pg-pool";
import { MssqlMaintenanceStore } from "./mssql-maintenance-store";
import { JsonMaintenanceStore } from "./json-maintenance-store";

const UNTIL_MS = 1_800_000_000_000; // beyond int32: must survive as BIGINT

describe("PgMaintenanceStore", () => {
  function fakePool(rows: unknown[] = []) {
    const query = vi.fn<(text: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>(
      async () => ({ rows, rowCount: rows.length }),
    );
    return { pool: { query } as unknown as PgQueryable, query };
  }

  it("upserts the single row with positional parameters", async () => {
    const { pool, query } = fakePool();
    await new PgMaintenanceStore(pool).set({ untilMs: UNTIL_MS, message: "Upgrading" });

    const [text, values] = query.mock.calls[0];
    expect(text).toContain("INSERT INTO maintenance_window (id, until_ms, message)");
    expect(text).toContain("ON CONFLICT (id) DO UPDATE");
    expect(values).toEqual([UNTIL_MS, "Upgrading"]);
  });

  it("reads a BIGINT that pg returns as a string back as a number", async () => {
    const { pool } = fakePool([{ until_ms: String(UNTIL_MS), message: null }]);
    await expect(new PgMaintenanceStore(pool).get()).resolves.toEqual({
      untilMs: UNTIL_MS,
      message: null,
    });
  });

  it("answers null when no window is stored", async () => {
    const { pool } = fakePool([]);
    await expect(new PgMaintenanceStore(pool).get()).resolves.toBeNull();
  });

  it("clears by deleting the row", async () => {
    const { pool, query } = fakePool();
    await new PgMaintenanceStore(pool).clear();
    expect(query.mock.calls[0]?.[0]).toBe("DELETE FROM maintenance_window WHERE id = 1");
  });
});

describe("MssqlMaintenanceStore", () => {
  function mockPool(recordset: unknown[] = []) {
    const req = {
      input: vi.fn().mockReturnThis(),
      query: vi.fn().mockResolvedValue({ recordset }),
    };
    const pool = { request: vi.fn().mockReturnValue(req) } as unknown as sql.ConnectionPool;
    return { pool, req };
  }

  it("merges the single row with named inputs", async () => {
    const { pool, req } = mockPool();
    await new MssqlMaintenanceStore(pool).set({ untilMs: UNTIL_MS, message: null });

    expect(req.input).toHaveBeenCalledWith("untilMs", UNTIL_MS);
    expect(req.input).toHaveBeenCalledWith("message", null);
    const text = req.query.mock.calls[0][0] as string;
    expect(text).toContain("MERGE maintenance_window");
    expect(text).toContain("WHEN NOT MATCHED THEN");
  });

  it("reads the row back as a window", async () => {
    const { pool } = mockPool([{ until_ms: String(UNTIL_MS), message: "Upgrading" }]);
    await expect(new MssqlMaintenanceStore(pool).get()).resolves.toEqual({
      untilMs: UNTIL_MS,
      message: "Upgrading",
    });
  });

  it("answers null when no window is stored, and clears by delete", async () => {
    const { pool, req } = mockPool([]);
    const store = new MssqlMaintenanceStore(pool);
    await expect(store.get()).resolves.toBeNull();
    await store.clear();
    expect(req.query).toHaveBeenLastCalledWith("DELETE FROM maintenance_window WHERE id = 1");
  });
});

describe("JsonMaintenanceStore", () => {
  let dataDir: string;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "maintenance-store-"));
    process.env.DATA_DIR = dataDir;
  });

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  it("answers null before anything was written", async () => {
    await expect(new JsonMaintenanceStore().get()).resolves.toBeNull();
  });

  it("round-trips a window, replaces it, and clears it", async () => {
    const store = new JsonMaintenanceStore();
    await store.set({ untilMs: UNTIL_MS, message: "First" });
    await store.set({ untilMs: UNTIL_MS + 1, message: null });

    await expect(store.get()).resolves.toEqual({ untilMs: UNTIL_MS + 1, message: null });
    expect(JSON.parse(await readFile(path.join(dataDir, "maintenance.json"), "utf-8")))
      .toEqual({ untilMs: UNTIL_MS + 1, message: null });

    await store.clear();
    await expect(store.get()).resolves.toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
  });
});
