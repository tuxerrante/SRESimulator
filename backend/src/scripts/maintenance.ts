/**
 * Switch the site maintenance banner on or off.
 *
 *   node dist/backend/src/scripts/maintenance.js on [minutes] [message]
 *   node dist/backend/src/scripts/maintenance.js off
 *   node dist/backend/src/scripts/maintenance.js status
 *
 * Shipped in the backend image and run inside the backend pod with
 * `kubectl exec` (`make oci-maintenance-on`, and around every `make oci-deploy`
 * / `make oci-refresh`), so it uses the pod's own STORAGE_BACKEND and
 * DATABASE_URL and no database credential leaves the cluster.
 *
 * It opens the maintenance store alone and runs no migrations: the pod it runs
 * in has already applied its own on start. Against a database whose backend
 * predates the banner it exits 3 rather than creating the table itself.
 *
 * Exit codes: 0 done, 1 usage or database error, 3 no maintenance table yet.
 */
import {
  DEFAULT_MAINTENANCE_MINUTES,
  describeMaintenance,
  parseMaintenanceCommand,
} from "../lib/maintenance";
import { getStorageBackend, type IMaintenanceStore } from "../lib/storage";
import { JsonMaintenanceStore } from "../lib/storage/json-maintenance-store";

const EXIT_NO_TABLE = 3;

interface OpenedStore {
  store: IMaintenanceStore;
  close: () => Promise<void>;
}

async function openStore(): Promise<OpenedStore> {
  const backend = getStorageBackend();
  if (backend === "json") {
    return { store: new JsonMaintenanceStore(), close: async () => {} };
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(`DATABASE_URL is required when STORAGE_BACKEND=${backend}`);
  }

  if (backend === "postgres") {
    const pg = await import("pg");
    const { buildPgPoolConfig, attachPoolErrorHandler } = await import("../lib/storage/pg-pool");
    const { PgMaintenanceStore } = await import("../lib/storage/pg-maintenance-store");
    const pool = new pg.default.Pool({ ...buildPgPoolConfig(databaseUrl), max: 1 });
    attachPoolErrorHandler(pool);
    return { store: new PgMaintenanceStore(pool), close: () => pool.end() };
  }

  const mssql = await import("mssql");
  const { MssqlMaintenanceStore } = await import("../lib/storage/mssql-maintenance-store");
  const pool = new mssql.default.ConnectionPool(databaseUrl);
  await pool.connect();
  return { store: new MssqlMaintenanceStore(pool), close: () => pool.close() };
}

/** Postgres `undefined_table`, or MSSQL "Invalid object name". */
function isMissingTableError(error: unknown): boolean {
  const candidate = error as { code?: unknown; number?: unknown } | null;
  return candidate?.code === "42P01" || candidate?.number === 208;
}

async function main(): Promise<number> {
  let command;
  try {
    command = parseMaintenanceCommand(process.argv.slice(2));
  } catch (error) {
    console.error(`[maintenance] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  let opened: OpenedStore | undefined;
  try {
    opened = await openStore();
    const { store } = opened;
    const nowMs = Date.now();

    if (command.action === "on") {
      const untilMs = nowMs + command.minutes * 60_000;
      await store.set({ untilMs, message: command.message });
      console.log(
        `[maintenance] on until ${new Date(untilMs).toISOString()} ` +
          `(${command.minutes} min${command.minutes === DEFAULT_MAINTENANCE_MINUTES ? ", default" : ""})` +
          (command.message ? `: ${command.message}` : ""),
      );
    } else if (command.action === "off") {
      await store.clear();
      console.log("[maintenance] off");
    } else {
      console.log(JSON.stringify(describeMaintenance(await store.get(), nowMs)));
    }
    return 0;
  } catch (error) {
    if (isMissingTableError(error)) {
      console.error(
        "[maintenance] no maintenance_window table: the backend running here predates the banner. " +
          "It appears once a release that has it has started and run its migrations.",
      );
      return EXIT_NO_TABLE;
    }
    console.error(`[maintenance] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await opened?.close().catch(() => { /* the answer is already printed */ });
  }
}

void main().then((code) => {
  process.exitCode = code;
});
