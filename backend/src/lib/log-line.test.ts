import { afterEach, describe, expect, it, vi } from "vitest";
import { errorIdentity, infraErrorFields, logLine, singleLine, stackFrames } from "./log-line";

describe("log-line", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes one string on one line, whatever the field values hold", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    logLine("warn", "[test] something failed", {
      reason: "first line\nsecond line\r\nthird",
      nested: { list: ["a\nb", 2] },
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const call = warn.mock.calls[0] ?? [];
    expect(call).toHaveLength(1);
    const line = String(call[0]);
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).toBe(
      '[test] something failed {"reason":"first line\\nsecond line\\r\\nthird","nested":{"list":["a\\nb",2]}}',
    );
  });

  it("writes the bare event when there are no fields", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    logLine("log", "[test] ready");
    expect(log).toHaveBeenCalledWith("[test] ready");
  });

  it("collapses whitespace and control characters and caps the length", () => {
    expect(singleLine("  a\n\tb\u0007c  ")).toBe("a b c");
    expect(singleLine("x".repeat(500))).toHaveLength(200);
    expect(singleLine("abcdef", 3)).toBe("abc");
  });

  it("names an error by class and code, never by message", () => {
    const error = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(errorIdentity(error)).toEqual({ errorName: "Error", errorCode: "ECONNREFUSED" });
    expect(errorIdentity("boom")).toEqual({ errorName: "string" });
  });

  it("adds a one-line message for infrastructure errors", () => {
    const error = new TypeError("pool closed\n    while reconnecting");
    expect(infraErrorFields(error)).toEqual({
      errorName: "TypeError",
      errorMessage: "pool closed while reconnecting",
    });
  });

  it("keeps stack frames and drops every line of the message", () => {
    const error = new Error(
      'OpenRouter request failed (403): {"error":{"metadata":{"flagged_input":"call me"}}}\n' +
        "at home I typed something private",
    );
    const frames = stackFrames(error) ?? [];

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => /^at .+:\d+:\d+\)?$/.test(frame))).toBe(true);
    expect(frames.join(" ")).not.toContain("flagged_input");
    expect(frames.join(" ")).not.toContain("private");
    expect(stackFrames("not an error")).toBeUndefined();
  });
});
