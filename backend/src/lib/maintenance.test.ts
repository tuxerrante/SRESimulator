import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAINTENANCE_STATUS_CACHE_TTL_MS,
  MAINTENANCE_STATUS_POLL_INTERVAL_MS,
} from "../../../shared/types/maintenance";
import type { MaintenanceWindow } from "./storage";
import {
  DEFAULT_MAINTENANCE_MINUTES,
  MAX_MAINTENANCE_MESSAGE_LENGTH,
  _resetForTests,
  describeMaintenance,
  getMaintenanceStatus,
  parseMaintenanceCommand,
} from "./maintenance";

const store = vi.hoisted(() => ({
  get: vi.fn<() => Promise<MaintenanceWindow | null>>(),
  set: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("./storage", () => ({ getMaintenanceStore: () => store }));

const NOW = 1_800_000_000_000;

describe("parseMaintenanceCommand", () => {
  it("defaults to the standard window and copy", () => {
    expect(parseMaintenanceCommand(["on"])).toEqual({
      action: "on",
      minutes: DEFAULT_MAINTENANCE_MINUTES,
      message: null,
    });
    // An empty minutes argument is how the Make target passes "default" with a message.
    expect(parseMaintenanceCommand(["on", "", "  Database upgrade  "])).toEqual({
      action: "on",
      minutes: DEFAULT_MAINTENANCE_MINUTES,
      message: "Database upgrade",
    });
  });

  it("joins a message given as several words", () => {
    expect(parseMaintenanceCommand(["on", "5", "back", "soon"])).toMatchObject({
      minutes: 5,
      message: "back soon",
    });
  });

  it.each([
    [["on", "0"], "between 1 and 240"],
    [["on", "241"], "between 1 and 240"],
    [["on", "1.5"], "whole number"],
    [["on", "-3"], "whole number"],
    [["on", "10", "line\nbreak"], "single line"],
    [["on", "10", "x".repeat(MAX_MAINTENANCE_MESSAGE_LENGTH + 1)], "longer than"],
    [["off", "now"], "takes no arguments"],
    [["restart"], "unknown action"],
    [[], "missing action"],
  ])("refuses %j with the usage line", (args, reason) => {
    expect(() => parseMaintenanceCommand(args)).toThrow(reason);
    expect(() => parseMaintenanceCommand(args)).toThrow("usage: maintenance on");
  });

  it("accepts off and status", () => {
    expect(parseMaintenanceCommand(["off"])).toEqual({ action: "off" });
    expect(parseMaintenanceCommand(["status"])).toEqual({ action: "status" });
  });
});

describe("describeMaintenance", () => {
  it("is active only before the expiry", () => {
    expect(describeMaintenance({ untilMs: NOW + 1, message: "m" }, NOW)).toEqual({
      active: true,
      until: new Date(NOW + 1).toISOString(),
      remainingMs: 1,
      message: "m",
    });
    const inactive = { active: false, until: null, remainingMs: null, message: null };
    expect(describeMaintenance({ untilMs: NOW, message: "m" }, NOW)).toEqual(inactive);
    expect(describeMaintenance(null, NOW)).toEqual(inactive);
  });
});

describe("getMaintenanceStatus", () => {
  beforeEach(() => {
    _resetForTests();
    store.get.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the store once per TTL, however many polls arrive", async () => {
    store.get.mockResolvedValue({ untilMs: NOW + 60_000, message: null });

    await Promise.all([getMaintenanceStatus(NOW), getMaintenanceStatus(NOW)]);
    await getMaintenanceStatus(NOW + 14_000);
    expect(store.get).toHaveBeenCalledTimes(1);

    await getMaintenanceStatus(NOW + 15_000);
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it("expires a cached window on time even before the cache lapses", async () => {
    store.get.mockResolvedValue({ untilMs: NOW + 5_000, message: null });
    await expect(getMaintenanceStatus(NOW)).resolves.toMatchObject({ active: true });
    await expect(getMaintenanceStatus(NOW + 5_000)).resolves.toMatchObject({ active: false });
  });

  it("keeps the last known state when a read fails, and backs off", async () => {
    store.get.mockResolvedValueOnce({ untilMs: NOW + 600_000, message: "Upgrading" });
    await getMaintenanceStatus(NOW);

    store.get.mockRejectedValue(new Error("connection terminated"));
    await expect(getMaintenanceStatus(NOW + 20_000)).resolves.toMatchObject({
      active: true,
      message: "Upgrading",
    });
    await getMaintenanceStatus(NOW + 21_000);
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it("answers inactive when the first read fails", async () => {
    store.get.mockRejectedValue(new Error("down"));
    await expect(getMaintenanceStatus(NOW)).resolves.toEqual({
      active: false,
      until: null,
      remainingMs: null,
      message: null,
    });
  });
});

describe("maintenance timing contract", () => {
  it("gives open tabs one poll plus one cache lifetime before a rollout rolls anything", async () => {
    const script = await readFile(
      path.resolve(__dirname, "..", "..", "..", "scripts", "oci-deploy.sh"),
      "utf-8",
    );
    const defaults = [...script.matchAll(/OCI_MAINTENANCE_LEAD_SECONDS:-(\d+)/g)].map((m) => Number(m[1]));

    expect(defaults.length).toBeGreaterThan(0);
    expect(new Set(defaults).size).toBe(1);
    expect(defaults[0] * 1000).toBeGreaterThanOrEqual(
      MAINTENANCE_STATUS_CACHE_TTL_MS + MAINTENANCE_STATUS_POLL_INTERVAL_MS,
    );
  });
});
