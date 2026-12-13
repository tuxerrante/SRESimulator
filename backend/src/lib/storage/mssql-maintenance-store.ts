import type sql from "mssql";
import type { IMaintenanceStore, MaintenanceWindow } from "./types";

export class MssqlMaintenanceStore implements IMaintenanceStore {
  constructor(private pool: sql.ConnectionPool) {}

  async get(): Promise<MaintenanceWindow | null> {
    const result = await this.pool.request()
      .query<{ until_ms: string | number; message: string | null }>(
        "SELECT until_ms, message FROM maintenance_window WHERE id = 1",
      );
    const row = result.recordset[0];
    return row ? { untilMs: Number(row.until_ms), message: row.message } : null;
  }

  async set(window: MaintenanceWindow): Promise<void> {
    await this.pool.request()
      .input("untilMs", window.untilMs)
      .input("message", window.message)
      .query(`
        MERGE maintenance_window AS target
        USING (SELECT CAST(1 AS TINYINT) AS id) AS source
        ON target.id = source.id
        WHEN MATCHED THEN
          UPDATE SET
            until_ms = @untilMs,
            message = @message,
            updated_at = SYSDATETIMEOFFSET()
        WHEN NOT MATCHED THEN
          INSERT (id, until_ms, message)
          VALUES (1, @untilMs, @message);
      `);
  }

  async clear(): Promise<void> {
    await this.pool.request().query("DELETE FROM maintenance_window WHERE id = 1");
  }
}
