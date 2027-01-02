import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT = path.join(__dirname, "maintenance.ts");
const BACKEND_DIR = path.resolve(__dirname, "..", "..");

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs the script as `kubectl exec` does: a fresh process with only the pod's
 * env. Through tsx's loader rather than its CLI, which opens an IPC socket.
 */
async function runScript(args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: BACKEND_DIR,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("scripts/maintenance", () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "maintenance-script-"));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("switches the banner on, reports it, and switches it off (JSON store)", async () => {
    const env = { STORAGE_BACKEND: "json", DATA_DIR: dataDir };
    const before = Date.now();

    const on = await runScript(["on", "20", "Upgrading the database"], env);
    expect(on.code).toBe(0);
    expect(on.stdout).toMatch(/\[maintenance\] on until \S+ \(20 min\): Upgrading the database/);
    const stored = JSON.parse(await readFile(path.join(dataDir, "maintenance.json"), "utf-8"));
    expect(stored.message).toBe("Upgrading the database");
    expect(stored.untilMs).toBeGreaterThanOrEqual(before + 20 * 60_000);

    const status = await runScript(["status"], env);
    expect(JSON.parse(status.stdout)).toMatchObject({ active: true, message: "Upgrading the database" });

    const off = await runScript(["off"], env);
    expect(off).toMatchObject({ code: 0, stdout: "[maintenance] off\n" });
    const after = await runScript(["status"], env);
    expect(JSON.parse(after.stdout)).toEqual({ active: false, until: null, remainingMs: null, message: null });
  }, 30_000);

  it("refuses bad input with the usage line and writes nothing", async () => {
    const result = await runScript(["on", "999"], { STORAGE_BACKEND: "json", DATA_DIR: dataDir });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("between 1 and 240");
    expect(result.stderr).toContain("usage: maintenance on");
    await expect(readFile(path.join(dataDir, "maintenance.json"))).rejects.toThrow();
  }, 30_000);

  it("refuses the removed mssql backend", async () => {
    const result = await runScript(["status"], { STORAGE_BACKEND: "mssql", DATABASE_URL: "Server=fake" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("STORAGE_BACKEND=mssql was removed in v0.12.0");
  }, 30_000);

  it("needs DATABASE_URL for a database backend", async () => {
    const result = await runScript(["off"], { STORAGE_BACKEND: "postgres" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL is required when STORAGE_BACKEND=postgres");
  }, 30_000);
});
