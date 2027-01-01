import { describe, expect, it } from "vitest";
import { MAX_OUTSIDE_CHANGE_CHARS, MAX_OUTSIDE_CHANGES } from "../../../shared/types/turn-feedback";
import { parseOutsideChanges } from "./reported-terminal";

describe("parseOutsideChanges", () => {
  it("keeps the newest changes, each a bounded line", () => {
    const many = Array.from({ length: MAX_OUTSIDE_CHANGES + 2 }, (_, at) => `change ${at}`);
    expect(parseOutsideChanges(many)).toEqual(many.slice(2));
    expect(parseOutsideChanges(["a\n## b", "x".repeat(1_000)])).toEqual(["a ## b", "x".repeat(MAX_OUTSIDE_CHANGE_CHARS)]);
  });

  it("drops anything that is not text", () => {
    expect(parseOutsideChanges("firewall open")).toEqual([]);
    expect(parseOutsideChanges([1, null, {}, " ", "ok"])).toEqual(["ok"]);
  });
});
