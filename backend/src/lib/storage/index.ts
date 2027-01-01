import type { Pool as PgPool } from "pg";
import type {
  ISessionStore,
  ILeaderboardStore,
  IMetricsStore,
  IPlayerStore,
  IAnonymousTrialStore,
  IMaintenanceStore,
} from "./types";
import { JsonSessionStore } from "./json-session-store";
import { JsonLeaderboardStore } from "./json-leaderboard-store";
import { JsonMetricsStore } from "./json-metrics-store";
import { JsonPlayerStore } from "./json-player-store";
import { JsonAnonymousTrialStore } from "./json-anonymous-trial-store";
import { JsonMaintenanceStore } from "./json-maintenance-store";

export type {
  ISessionStore,
  ILeaderboardStore,
  IMetricsStore,
  IPlayerStore,
  IAnonymousTrialStore,
  IMaintenanceStore,
  MaintenanceWindow,
  GameSession,
  GameplayRecord,
  CreateGameSessionInput,
  AnonymousTrialClaim,
  PlayerRecord,
} from "./types";

let sessionStore: ISessionStore;
let leaderboardStore: ILeaderboardStore;
let metricsStore: IMetricsStore;
let playerStore: IPlayerStore;
let anonymousTrialStore: IAnonymousTrialStore;
let maintenanceStore: IMaintenanceStore;
let pgPool: PgPool | undefined;

export type StorageBackend = "json" | "postgres";

export function getStorageBackend(): StorageBackend {
  const value = process.env.STORAGE_BACKEND ?? "json";
  if (value === "mssql") {
    throw new Error(
      "STORAGE_BACKEND=mssql was removed in v0.12.0; use STORAGE_BACKEND=postgres with a Postgres DATABASE_URL instead."
    );
  }
  if (value !== "json" && value !== "postgres") {
    throw new Error(
      `Invalid STORAGE_BACKEND: ${value}. Must be "json" or "postgres".`
    );
  }
  return value;
}

function isProductionLikeRuntime(): boolean {
  return process.env.NODE_ENV === "production" || Boolean(process.env.KUBERNETES_SERVICE_HOST);
}

function isDeployedJsonTestMode(): boolean {
  return (
    process.env.ALLOW_DEPLOYED_JSON_STORAGE_FOR_TESTS === "true" &&
    process.env.AI_MOCK_MODE === "true"
  );
}

function assertStorageBackendAllowed(backend: StorageBackend): void {
  if (
    backend === "json" &&
    isProductionLikeRuntime() &&
    !isDeployedJsonTestMode()
  ) {
    throw new Error(
      "Refusing to start with STORAGE_BACKEND=json in production or deployed mode. " +
      "Set STORAGE_BACKEND=postgres and DATABASE_URL."
    );
  }
}

export async function initStorage(): Promise<void> {
  const backend = getStorageBackend();
  assertStorageBackendAllowed(backend);

  if (backend === "postgres") {
    if (pgPool) return;

    const databaseUrl = process.env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required when STORAGE_BACKEND=postgres");
    }

    // Dynamic imports throughout: `pg` must never be loaded in JSON mode.
    const pg = await import("pg");
    const { buildPgPoolConfig, attachPoolErrorHandler } = await import("./pg-pool");
    const { runPgMigrations } = await import("./migrate-pg");
    const { PgSessionStore } = await import("./pg-session-store");
    const { PgLeaderboardStore } = await import("./pg-leaderboard-store");
    const { PgMetricsStore } = await import("./pg-metrics-store");

    const pool = new pg.default.Pool(buildPgPoolConfig(databaseUrl));
    attachPoolErrorHandler(pool);

    try {
      await pool.query("SELECT 1");
      console.log("[storage] Postgres connection verified");

      await runPgMigrations(pool);
      console.log("[storage] migrations complete");

      pgPool = pool;
      sessionStore = new PgSessionStore(pool);
      leaderboardStore = new PgLeaderboardStore(pool);
      metricsStore = new PgMetricsStore(pool);
      const { PgPlayerStore } = await import("./pg-player-store");
      const { PgAnonymousTrialStore } = await import("./pg-anonymous-trial-store");
      playerStore = new PgPlayerStore(pool);
      anonymousTrialStore = new PgAnonymousTrialStore(pool);
      const { PgMaintenanceStore } = await import("./pg-maintenance-store");
      maintenanceStore = new PgMaintenanceStore(pool);
      console.log("[storage] backend=postgres ready");
    } catch (error) {
      try { await pool.end(); } catch { /* ignore close errors on failed pool */ }
      throw error;
    }
  } else {
    sessionStore = new JsonSessionStore();
    leaderboardStore = new JsonLeaderboardStore();
    metricsStore = new JsonMetricsStore();
    playerStore = new JsonPlayerStore();
    anonymousTrialStore = new JsonAnonymousTrialStore();
    maintenanceStore = new JsonMaintenanceStore();
    console.log("[storage] backend=json ready");
  }
}

export function getSessionStore(): ISessionStore {
  if (!sessionStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return sessionStore;
}

export function getLeaderboardStore(): ILeaderboardStore {
  if (!leaderboardStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return leaderboardStore;
}

export function getMetricsStore(): IMetricsStore {
  if (!metricsStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return metricsStore;
}

export function getPlayerStore(): IPlayerStore {
  if (!playerStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return playerStore;
}

export function getAnonymousTrialStore(): IAnonymousTrialStore {
  if (!anonymousTrialStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return anonymousTrialStore;
}

export function getMaintenanceStore(): IMaintenanceStore {
  if (!maintenanceStore) throw new Error("Storage not initialized. Call initStorage() first.");
  return maintenanceStore;
}

/**
 * Issue the cheapest possible liveness query against the active database pool.
 *
 * Returns `false` when the active backend has no database at all (JSON mode),
 * which callers must read as "nothing to check" rather than as a failure.
 * Throws whatever the driver throws when the query fails.
 */
export async function pingDatabase(): Promise<boolean> {
  if (pgPool) {
    // The read path, so a connection a Neon suspend dropped is retried once
    // rather than reported as the database being down.
    const { pgReadQuery } = await import("./pg-pool");
    await pgReadQuery(pgPool, "SELECT 1");
    return true;
  }
  return false;
}

export async function shutdownStorage(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = undefined;
    console.log("[storage] Postgres pool closed");
  }
}
