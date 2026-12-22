import { describe, expect, it } from "vitest";
import { resolutionEfficiencyBonus } from "./resolutionBonus";
import type { TerminalEntry } from "@shared/types/terminal";

const entries = (...commands: string[]): TerminalEntry[] =>
  commands.map((command, index) => ({
    id: String(index), command, output: "", timestamp: index, exitCode: 0, type: "oc",
  }));

describe("resolutionEfficiencyBonus", () => {
  it("rewards a short path and ignores repeats", () => {
    const bonus = resolutionEfficiencyBonus(
      entries("oc get machines", "oc get machines", "oc get nodes", " oc get nodes "),
    );
    expect(bonus).toMatchObject({ type: "bonus", dimension: "efficiency", points: 10 });
    expect(bonus?.reason).toBe("Resolved with 2 distinct commands");
  });

  it("gives less for a longer path and nothing for a long one or none", () => {
    const many = (n: number) => entries(...Array.from({ length: n }, (_, i) => `oc get pod p${i}`));
    expect(resolutionEfficiencyBonus(many(5))?.points).toBe(10);
    expect(resolutionEfficiencyBonus(many(6))?.points).toBe(5);
    expect(resolutionEfficiencyBonus(many(10))?.points).toBe(5);
    expect(resolutionEfficiencyBonus(many(11))).toBeNull();
    expect(resolutionEfficiencyBonus([])).toBeNull();
  });
});
