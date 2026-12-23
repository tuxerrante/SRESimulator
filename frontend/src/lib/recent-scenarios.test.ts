import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadRecentScenarioTitles, rememberScenarioTitle } from "./recent-scenarios";

const mockStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => mockStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    mockStorage.set(key, value);
  },
  removeItem: (key: string) => {
    mockStorage.delete(key);
  },
});

describe("recent scenario titles", () => {
  beforeEach(() => mockStorage.clear());

  it("keeps the last five titles, newest first, without duplicates", () => {
    for (const title of ["a", "b", "c", "d", "e", "f", "c"]) {
      rememberScenarioTitle(title);
    }
    expect(loadRecentScenarioTitles()).toEqual(["c", "f", "e", "d", "b"]);
  });

  it("ignores blank titles and corrupt storage", () => {
    rememberScenarioTitle("   ");
    expect(loadRecentScenarioTitles()).toEqual([]);
    mockStorage.set("sre-recent-scenario-titles", "{not json");
    expect(loadRecentScenarioTitles()).toEqual([]);
    mockStorage.set("sre-recent-scenario-titles", JSON.stringify(["ok", 3, ""]));
    expect(loadRecentScenarioTitles()).toEqual(["ok"]);
  });
});
