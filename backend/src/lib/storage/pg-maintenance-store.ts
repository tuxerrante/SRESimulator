import { pgQuery, pgReadQuery, type PgQueryable } from "./pg-pool";
import type { IMaintenanceStore, MaintenanceWindow } from "./types";

export class PgMaintenanceStore implements IMaintenanceStore {
  constructor(private pool: PgQueryable) {}

  async get(): Promise<MaintenanceWindow | null> {
    const result = await pgReadQuery<{ until_ms: string | number; message: string | null }>(
      this.pool,
      "SELECT until_ms, message FROM maintenance_window WHERE id = 1",
    );
    const row = result.rows[0];
    return row ? { untilMs: Number(row.until_ms), message: row.message } : null;
  }

  async set(window: MaintenanceWindow): Promise<void> {
    await pgQuery(this.pool, `
      INSERT INTO maintenance_window (id, until_ms, message)
      VALUES (1, $1, $2)
      ON CONFLICT (id) DO UPDATE SET
        until_ms = EXCLUDED.until_ms,
        message = EXCLUDED.message,
        updated_at = now()
    `, [window.untilMs, window.message]);
  }

  async clear(): Promise<void> {
    await pgQuery(this.pool, "DELETE FROM maintenance_window WHERE id = 1");
  }
}
