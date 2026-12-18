import { describe, expect, it } from "vitest";
import {
  PLATFORM_VERSION_WINDOWS,
  formatVersionRange,
  isVersionInRange,
} from "../../../../shared/platform-versions";
import { PLATFORM_IDS } from "../../../../shared/types/platform";
import { buildScenarioGenerationPrompt } from "./scenario-generator";

describe("buildScenarioGenerationPrompt", () => {
  it("includes the requested platform and primary CLI guidance", () => {
    const prompt = buildScenarioGenerationPrompt({
      platform: "aks",
      difficulty: "easy",
      currentDate: "2026-07-31T10:00:00.000Z",
      scenarioContext: "AKS incident references",
    });

    expect(prompt).toContain('"platform": "aks"');
    expect(prompt).toContain("Primary CLI: kubectl");
    expect(prompt).toContain("AKS-managed cluster language");
    expect(prompt).toContain("AKS incident references");
    expect(prompt).toContain('"managedResourceGroupHint"');
    expect(prompt).not.toContain('"guestClusterName"');
    expect(prompt).not.toContain('"machineNames"');
  });

  it("renders only HCP platform context fields for HCP scenarios", () => {
    const prompt = buildScenarioGenerationPrompt({
      platform: "aro-hcp",
      difficulty: "medium",
      currentDate: "2026-08-03T10:00:00.000Z",
      scenarioContext: "HCP incident references",
    });

    expect(prompt).toContain('"guestClusterName"');
    expect(prompt).toContain('"hostedControlPlaneNamespace"');
    expect(prompt).toContain('"nodePoolNames"');
    expect(prompt).not.toContain('"machineNames"');
    expect(prompt).not.toContain('"managedResourceGroupHint"');
  });

  it("renders only Classic platform context fields for Classic scenarios", () => {
    const prompt = buildScenarioGenerationPrompt({
      platform: "openshift",
      difficulty: "hard",
      currentDate: "2026-08-03T10:00:00.000Z",
      scenarioContext: "Classic incident references",
    });

    expect(prompt).toContain('"machineNames"');
    expect(prompt).toContain('"clusterOperatorHints"');
    expect(prompt).not.toContain('"guestClusterName"');
    expect(prompt).not.toContain('"nodePoolNames"');
  });

  it("asks easy OpenShift scenarios for the machine loss shape the command renderer models", () => {
    const build = (platform: "openshift" | "aks", difficulty: "easy" | "medium") =>
      buildScenarioGenerationPrompt({
        platform,
        difficulty,
        currentDate: "2026-08-03T10:00:00.000Z",
        scenarioContext: "references",
      });

    const easy = build("openshift", "easy");
    expect(easy).toContain("MUST be a Machine API machine loss");
    expect(easy).toContain("MachineWithNoRunningPhase");
    expect(easy).toContain("is in phase: Failed");
    expect(easy).toContain("etcdMembersDown");
    expect(build("openshift", "medium")).not.toContain("Machine API machine loss");
    expect(build("aks", "easy")).not.toContain("Machine API machine loss");
  });

  it.each(PLATFORM_IDS)("asks for %s versions inside the platform window only", (platform) => {
    const window = PLATFORM_VERSION_WINDOWS[platform];
    const prompt = buildScenarioGenerationPrompt({
      platform,
      difficulty: "easy",
      currentDate: "2026-12-13T10:00:00.000Z",
      scenarioContext: "references",
    });

    expect(prompt).toContain(`minor is ${formatVersionRange(window)}`);
    expect(prompt).toContain(`${window.sampleUpgrade.from} -> ${window.sampleUpgrade.to}`);
    // Every MAJOR.MINOR.PATCH the prompt offers as an example is inside the window.
    for (const [example] of prompt.matchAll(/\b\d+\.\d+\.\d+\b/g)) {
      expect(isVersionInRange(example, window), example).toBe(true);
    }
  });
});
