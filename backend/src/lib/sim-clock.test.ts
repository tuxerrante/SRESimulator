import { describe, expect, it } from "vitest";
import { clampFutureTimestamps, correctRecentYears } from "./sim-clock";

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

describe("correctRecentYears", () => {
  it("puts the year right in the dates of the last day, weekday included", () => {
    expect(
      correctRecentYears(
        "Start Time:  Mon, 22 Dec 2025 11:05:42 +0000\n  Ready  True  Mon, 22 Dec 2025 14:50:00 +0000  Sun, 21 Dec 2025 20:00:00 +0000  Ok",
        NOW,
      ),
    ).toBe(
      "Start Time:  Tue, 22 Dec 2026 11:05:42 +0000\n  Ready  True  Tue, 22 Dec 2026 14:50:00 +0000  Mon, 21 Dec 2026 20:00:00 +0000  Ok",
    );
  });

  it("knows that yesterday was last year on 1 January", () => {
    const newYear = Date.parse("2027-01-01T02:00:00Z");
    expect(correctRecentYears("Started: Tue, 31 Dec 2024 23:10:00 +0000", newYear)).toBe(
      "Started: Thu, 31 Dec 2026 23:10:00 +0000",
    );
  });

  it("leaves correct, older and creation dates unchanged", () => {
    const output = [
      "Started: Tue, 22 Dec 2026 14:00:00 +0000",
      "Finished: Sat, 01 Nov 2025 14:00:00 +0000",
      "CreationTimestamp:  Mon, 22 Dec 2025 11:05:42 +0000",
      "Not After: 2025-12-22T11:05:42Z",
      "Expires: Wed, 22 Dec 2027 11:05:42 +0000",
    ].join("\n");
    expect(correctRecentYears(output, NOW)).toBe(output);
    const leapDay = "Started: Thu, 29 Feb 2024 11:05:42 +0000";
    expect(correctRecentYears(leapDay, Date.parse("2027-03-01T12:00:00Z"))).toBe(leapDay);
  });
});
