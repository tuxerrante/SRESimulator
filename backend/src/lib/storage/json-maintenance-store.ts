import { mkdir, rename, rm, writeFile } from "fs/promises";
import path from "path";
import type { IMaintenanceStore, MaintenanceWindow } from "./types";
import { readJsonFileOrEmpty } from "./json-file-read";

/**
 * One small document replaced whole by an atomic tmp-file rename, so there is
 * no lock: the last writer wins, which is what an operator toggling the banner
 * expects.
 */
export class JsonMaintenanceStore implements IMaintenanceStore {
  private readonly dataDir: string;
  private readonly filePath: string;

  constructor() {
    this.dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
    this.filePath = path.join(this.dataDir, "maintenance.json");
  }

  async get(): Promise<MaintenanceWindow | null> {
    const data = await readJsonFileOrEmpty(this.filePath);
    if (data === null) return null;
    const parsed = JSON.parse(data) as Partial<MaintenanceWindow>;
    if (typeof parsed.untilMs !== "number") return null;
    return {
      untilMs: parsed.untilMs,
      message: typeof parsed.message === "string" ? parsed.message : null,
    };
  }

  async set(window: MaintenanceWindow): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const tmpFile = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmpFile, JSON.stringify(window), "utf-8");
    await rename(tmpFile, this.filePath);
  }

  async clear(): Promise<void> {
    await rm(this.filePath, { force: true });
  }
}
