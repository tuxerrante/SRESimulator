import { describe, expect, it } from "vitest";
import { resolutionEfficiencyBonus } from "./resolutionBonus";
import type { TerminalEntry } from "@shared/types/terminal";

const FIX = "oc delete machine m-2 -n openshift-machine-api";

const entries = (...commands: string[]): TerminalEntry[] =>
  commands.map((command, index) => ({
    id: String(index), command, output: "", timestamp: index, exitCode: 0, type: "oc",
  }));

describe("resolutionEfficiencyBonus", () => {
  it("rewards a short path, counting a repeated fix but not a repeated read", () => {
    const bonus = resolutionEfficiencyBonus(
      entries("oc get machines", "oc get machines", FIX, ` ${FIX} `),
    );
    expect(bonus).toMatchObject({ type: "bonus", dimension: "efficiency", points: 10 });
    expect(bonus?.reason).toBe("Resolved with 3 commands");
  });

  it("gives less for a longer path and nothing for a long one or none", () => {
    const many = (n: number) =>
      entries(FIX, ...Array.from({ length: n - 1 }, (_, i) => `oc get pod p${i}`));
    expect(resolutionEfficiencyBonus(many(5))?.points).toBe(10);
    expect(resolutionEfficiencyBonus(many(6))?.points).toBe(5);
    expect(resolutionEfficiencyBonus(many(10))?.points).toBe(5);
    expect(resolutionEfficiencyBonus(many(11))).toBeNull();
    expect(resolutionEfficiencyBonus([])).toBeNull();
  });

  it("gives nothing without a successful state-changing command", () => {
    expect(resolutionEfficiencyBonus(entries("oc get machines -A", "oc whoami"))).toBeNull();
    for (const notAFix of ["oc get machines -w", "oc adm top nodes", "oc status", "oc gte pods"]) {
      expect(resolutionEfficiencyBonus(entries(notAFix))).toBeNull();
    }
    const [failed] = entries(FIX);
    expect(resolutionEfficiencyBonus([{ ...failed, exitCode: 1 }])).toBeNull();
    expect(resolutionEfficiencyBonus([{ ...failed, mode: "refused" }])).toBeNull();
  });

  it("does not count refused commands", () => {
    const [fix, read, refused] = entries(FIX, "oc get machines", "oc get nodes");
    const bonus = resolutionEfficiencyBonus([fix, read, { ...refused, mode: "refused" }]);
    expect(bonus?.reason).toBe("Resolved with 2 commands");
  });

  it("counts a fix run through a node shell or an admin verb", () => {
    for (const fix of [
      "oc debug node/worker-1 -- chroot /host chmod 644 /etc/kubernetes/kubelet.conf",
      "oc adm certificate approve csr-abc",
    ]) {
      expect(resolutionEfficiencyBonus(entries("oc get nodes", fix))?.points).toBe(10);
    }
  });
});
