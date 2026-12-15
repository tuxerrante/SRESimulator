import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";

/**
 * Migrations-pg/002 against a real server, on the two databases production
 * can present: a fresh one that takes the whole lineage at once, and one that
 * already holds the 001 schema with live sessions in it (Neon today).
 *
 * Each case gets its own schema through the connection's search_path, so the
 * runner's `_migrations` table and every DDL statement land there and the
 * shared database the contract suite uses is never touched.
 */

const SKIP = process.env.STORAGE_BACKEND !== "postgres";
const MIGRATIONS_DIR = path.join(__dirname, "..", "lib", "storage", "migrations-pg");
const HOUR_MS = 60 * 60 * 1000;

const admins: Pool[] = [];
const scoped: { pool: Pool; schema: string }[] = [];

async function adminPool(): Promise<Pool> {
  const pg = await import("pg");
  const { buildPgPoolConfig, attachPoolErrorHandler } = await import("../lib/storage/pg-pool");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL required for Postgres tests");
  const pool = new pg.default.Pool(buildPgPoolConfig(databaseUrl));
  attachPoolErrorHandler(pool);
  admins.push(pool);
  return pool;
}

async function freshSchemaPool(label: string): Promise<Pool> {
  const pg = await import("pg");
  const { buildPgPoolConfig, attachPoolErrorHandler } = await import("../lib/storage/pg-pool");
  const schema = `mig_${label}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = await adminPool();
  await admin.query(`CREATE SCHEMA ${schema}`);

  const pool = new pg.default.Pool({
    ...buildPgPoolConfig(process.env.DATABASE_URL ?? ""),
    options: `-c search_path=${schema}`,
  });
  attachPoolErrorHandler(pool);
  scoped.push({ pool, schema });
  return pool;
}

async function columns(pool: Pool): Promise<Map<string, { type: string; nullable: string }>> {
  const result = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(`
    SELECT column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'sessions'
  `);
  return new Map(
    result.rows.map((row) => [row.column_name, { type: row.data_type, nullable: row.is_nullable }]),
  );
}

afterAll(async () => {
  for (const { pool } of scoped) await pool.end();
  const admin = admins[0];
  if (admin) {
    for (const { schema } of scoped) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  }
  for (const pool of admins) await pool.end();
});

describe.skipIf(SKIP)("Postgres migration 002_session_ai_turns_and_activity (real SQL)", () => {
  it("applies the whole lineage to a fresh database, idempotently", async () => {
    const pool = await freshSchemaPool("fresh");
    const { runPgMigrations } = await import("../lib/storage/migrate-pg");

    await runPgMigrations(pool);
    await runPgMigrations(pool);

    const applied = await pool.query<{ name: string }>("SELECT name FROM _migrations ORDER BY name");
    expect(applied.rows.map((row) => row.name)).toEqual([
      "001_init.sql",
      "002_session_ai_turns_and_activity.sql",
      "003_maintenance_window.sql",
      "004_openshift_platform.sql",
    ]);
    const cols = await columns(pool);
    expect(cols.get("ai_turns")).toEqual({ type: "integer", nullable: "NO" });
    expect(cols.get("last_activity_at")).toEqual({ type: "bigint", nullable: "NO" });

    // The migration file itself, re-run outside the runner, is a no-op.
    const sql = await readFile(path.join(MIGRATIONS_DIR, "002_session_ai_turns_and_activity.sql"), "utf-8");
    await expect(pool.query(sql)).resolves.toBeDefined();
  });

  it("keeps sessions already in flight playable on a database with live data", async () => {
    const pool = await freshSchemaPool("existing");
    const { runPgMigrations } = await import("../lib/storage/migrate-pg");

    // Reproduce production before this change: 001 applied and recorded, and a
    // session started three hours ago that has no activity column yet.
    const baseline = await readFile(path.join(MIGRATIONS_DIR, "001_init.sql"), "utf-8");
    await pool.query(baseline);
    await pool.query(`
      CREATE TABLE _migrations (
        name       VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query("INSERT INTO _migrations (name) VALUES ('001_init.sql')");
    const token = crypto.randomUUID();
    const startedAt = Date.now() - 3 * HOUR_MS;
    await pool.query(
      `INSERT INTO sessions (token, platform, difficulty, scenario_title, start_time)
       VALUES ($1, 'aks', 'medium', 'Bad Egress', $2)`,
      [token, startedAt],
    );

    const beforeMigration = Date.now();
    await runPgMigrations(pool);
    const afterMigration = Date.now();

    const row = (await pool.query<{ ai_turns: number; last_activity_at: string }>(
      "SELECT ai_turns, last_activity_at FROM sessions WHERE token = $1",
      [token],
    )).rows[0];
    expect(row.ai_turns).toBe(0);
    // The existing row's clock starts at the migration, not at its start
    // time: started three hours ago, it would otherwise be idle-expired by
    // the deploy that introduced the idle timeout.
    expect(Number(row.last_activity_at)).toBeGreaterThanOrEqual(beforeMigration - 1000);
    expect(Number(row.last_activity_at)).toBeLessThanOrEqual(afterMigration + 1000);

    const { PgSessionStore } = await import("../lib/storage/pg-session-store");
    const store = new PgSessionStore(pool);
    const session = await store.get(token);
    expect(session).not.toBeNull();
    expect(session!.aiTurns).toBe(0);
    await expect(store.reserveAiTurn(token, 60)).resolves.toBe("reserved");
  });
});
