import { describe, expect, it } from "vitest";
import { clampFutureTimestamps } from "./sim-clock";

const NOW = Date.parse("2026-12-22T14:54:24.500Z");

describe("clampFutureTimestamps", () => {
  it("moves a timestamp after now back to now, at the model's precision", () => {
    const output = [
      "Last Transition Time:  2026-12-22T14:58:00Z",
      "lastUpdate: 2026-12-22T15:10:03.123Z",
      "created: 2026-12-22T14:50:00Z",
    ].join("\n");
    expect(clampFutureTimestamps(output, NOW)).toBe(
      [
        "Last Transition Time:  2026-12-22T14:54:24Z",
        "lastUpdate: 2026-12-22T14:54:24.500Z",
        "created: 2026-12-22T14:50:00Z",
      ].join("\n"),
    );
  });

  it("leaves a date meant to be in the future, and an invalid one, unchanged", () => {
    const output = [
      "certificate-not-after: 2027-11-22T14:00:00Z",
      "expirationTimestamp: 2026-12-22T16:30:00Z",
      "bogus: 2026-13-45T25:61:00Z",
    ].join("\n");
    expect(clampFutureTimestamps(output, NOW)).toBe(output);
  });

  it("leaves output without a future timestamp unchanged", () => {
    const output = "NAME  PHASE\nm-0   Running   12m";
    expect(clampFutureTimestamps(output, NOW)).toBe(output);
  });
});
