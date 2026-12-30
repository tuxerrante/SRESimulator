import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatIncidentTime, formatIncidentTimesIn, formatShortDateTime } from "./utils";

describe("incident times", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-30T11:09:09Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the local time, the UTC time and the age", () => {
    const iso = "2026-12-30T10:17:09.354Z";
    expect(formatIncidentTime(iso)).toBe(`${formatShortDateTime(iso)} (10:17 UTC, 51m ago)`);
    expect(formatIncidentTime("yesterday")).toBe("yesterday");
  });

  it("rewrites the timestamps in an event and nothing else", () => {
    expect(formatIncidentTimesIn("2026-12-30T09:50:09.354Z - kubelet: Back-off")).toBe(
      `${formatIncidentTime("2026-12-30T09:50:09.354Z")} - kubelet: Back-off`,
    );
    expect(formatIncidentTimesIn("wal/00004127: no space left")).toBe("wal/00004127: no space left");
  });
});
