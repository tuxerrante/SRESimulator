import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";

/**
 * migrations-pg/003_maintenance_window.sql and PgMaintenanceStore against a
 * real server, on the two databases production can present: a fresh one that
 * takes the whole lineage at once, and one that already holds the earlier
 * schema with live rows in it (Neon today).
 *
 * Each case gets its own schema through the connection's search_path, so the
 * runner's `_migrations` table and every DDL statement land there and the
 * shared database the contract suite uses is never touched.
 */

const SKIP = process.env.STORAGE_BACKEND !== "postgres";
const MIGRATIONS_DIR = path.join(__dirname, "..", "lib", "storage", "migrations-pg");
const MIGRATION = "003_maintenance_window.sql";

const created: { pool: Pool; schema: string }[] = [];
let admin: Pool | undefined;

async function schemaPool(label: string): Promise<Pool> {
  const pg = await import("pg");
  const { buildPgPoolConfig, attachPoolErrorHandler } = await import("../lib/storage/pg-pool");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL required for Postgres tests");

  if (!admin) {
    admin = new pg.default.Pool(buildPgPoolConfig(databaseUrl));
    attachPoolErrorHandler(admin);
  }
  const schema = `maint_${label}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.query(`CREATE SCHEMA ${schema}`);

  const pool = new pg.default.Pool({
    ...buildPgPoolConfig(databaseUrl),
    options: `-c search_path=${schema}`,
  });
  attachPoolErrorHandler(pool);
  created.push({ pool, schema });
  return pool;
}

afterAll(async () => {
  for (const { pool } of created) await pool.end();
  if (admin) {
    for (const { schema } of created) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

describe.skipIf(SKIP)(`Postgres migration ${MIGRATION} (real SQL)`, () => {
  it("applies to a fresh database, idempotently, and backs the store", async () => {
    const pool = await schemaPool("fresh");
    const { runPgMigrations } = await import("../lib/storage/migrate-pg");

    await runPgMigrations(pool);
    await runPgMigrations(pool);

    const applied = await pool.query<{ name: string }>("SELECT name FROM _migrations");
    expect(applied.rows.map((row) => row.name)).toContain(MIGRATION);

    // The file itself, re-run outside the runner, is a no-op.
    const sql = await readFile(path.join(MIGRATIONS_DIR, MIGRATION), "utf-8");
    await expect(pool.query(sql)).resolves.toBeDefined();

    const { PgMaintenanceStore } = await import("../lib/storage/pg-maintenance-store");
    const store = new PgMaintenanceStore(pool);
    const untilMs = Date.now() + 15 * 60_000;

    await expect(store.get()).resolves.toBeNull();
    await store.set({ untilMs, message: "Upgrading" });
    await store.set({ untilMs: untilMs + 1, message: null });
    await expect(store.get()).resolves.toEqual({ untilMs: untilMs + 1, message: null });
    const rows = await pool.query("SELECT id FROM maintenance_window");
    expect(rows.rowCount).toBe(1);

    await store.clear();
    await expect(store.get()).resolves.toBeNull();
  });

  it("refuses a second row and an over-long message at the database", async () => {
    const pool = await schemaPool("constraints");
    const { runPgMigrations } = await import("../lib/storage/migrate-pg");
    await runPgMigrations(pool);

    await expect(
      pool.query("INSERT INTO maintenance_window (id, until_ms) VALUES (2, 1)"),
    ).rejects.toThrow(/check constraint/);
    await expect(
      pool.query("INSERT INTO maintenance_window (until_ms, message) VALUES (1, $1)", ["x".repeat(201)]),
    ).rejects.toThrow(/too long/);
  });

  it("adds the table to a database that already holds live data, touching nothing else", async () => {
    const pool = await schemaPool("existing");
    const { runPgMigrations } = await import("../lib/storage/migrate-pg");

    // Production before this change: every earlier migration applied and
    // recorded, and a session in flight.
    await pool.query(`
      CREATE TABLE _migrations (
        name       VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const earlier = (await import("node:fs/promises"))
      .readdir(MIGRATIONS_DIR)
      .then((files) => files.filter((f) => f.endsWith(".sql") && f < MIGRATION).sort());
    for (const file of await earlier) {
      await pool.query(await readFile(path.join(MIGRATIONS_DIR, file), "utf-8"));
      await pool.query("INSERT INTO _migrations (name) VALUES ($1)", [file]);
    }
    const token = crypto.randomUUID();
    await pool.query(
      `INSERT INTO sessions (token, difficulty, scenario_title, start_time)
       VALUES ($1, 'medium', 'Bad Egress', $2)`,
      [token, Date.now()],
    );
    const before = await pool.query("SELECT * FROM sessions WHERE token = $1", [token]);

    await runPgMigrations(pool);

    const applied = await pool.query<{ name: string }>(
      "SELECT name FROM _migrations WHERE name = $1",
      [MIGRATION],
    );
    expect(applied.rowCount).toBe(1);
    const after = await pool.query("SELECT * FROM sessions WHERE token = $1", [token]);
    expect(after.rows).toEqual(before.rows);
    const window = await pool.query("SELECT * FROM maintenance_window");
    expect(window.rowCount).toBe(0);
  });
});
