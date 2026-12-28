import { describe, expect, it } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import { toPlayerScenario } from "./player-scenario";
import { validateSessionScenario } from "./session-scenario";

const scenario: Scenario = {
  id: "aks-easy",
  platform: "aks",
  title: "AKS image pull failure",
  difficulty: "easy",
  description: "An AKS workload cannot pull its image",
  incidentTicket: {
    id: "IcM-test",
    severity: "Sev3",
    title: "Image pull failure",
    description: "Pods cannot pull an image",
    customerImpact: "Workload unavailable",
    reportedTime: "2026-08-01T10:00:00.000Z",
    clusterName: "aks-test",
    region: "eastus2",
  },
  clusterContext: {
    name: "aks-test",
    version: "1.31.2",
    region: "eastus2",
    nodeCount: 3,
    status: "Degraded",
    recentEvents: [],
    alerts: [],
    upgradeHistory: [],
  },
};

describe("validateSessionScenario", () => {
  it("rejects a scenario from another platform", () => {
    const result = validateSessionScenario(
      {
        platform: "openshift",
        scenarioPayload: null,
        scenarioTitle: scenario.title,
        difficulty: scenario.difficulty,
        scenarioId: scenario.id,
      },
      scenario,
    );

    expect(result).toEqual({
      ok: false,
      error: "Scenario does not match the active session",
    });
  });

  const session = {
    platform: scenario.platform,
    scenarioPayload: JSON.stringify(scenario) as string | null,
    scenarioTitle: scenario.title,
    difficulty: scenario.difficulty,
    scenarioId: scenario.id,
  };

  it.each([
    ["the player view", toPlayerScenario(scenario)],
    ["the full shape of a tab opened before a deploy", scenario],
    ["no scenario", null],
  ])("returns the stored scenario for %s", (_name, clientScenario) => {
    expect(validateSessionScenario(session, clientScenario)).toEqual({ ok: true, scenario });
  });

  it("ignores what a client writes into its copy when a payload is stored", () => {
    const result = validateSessionScenario(session, { ...scenario, description: "forged" });
    expect(result).toEqual({ ok: true, scenario });
  });

  it.each([
    ["stored payload", session.scenarioPayload],
    ["no stored payload", null],
  ])("rejects the player view of a different scenario with %s", (_name, scenarioPayload) => {
    const other = toPlayerScenario({ ...scenario, id: "aks-other" });
    expect(validateSessionScenario({ ...session, scenarioPayload }, other).ok).toBe(false);
  });

  it("keeps the client's full scenario for a session without a payload", () => {
    const legacy = { ...session, scenarioPayload: null };
    expect(validateSessionScenario(legacy, scenario)).toEqual({ ok: true, scenario });
    expect(validateSessionScenario(legacy, null)).toEqual({ ok: true, scenario: null });
  });

  it("describes a player view by its ticket for a session without a payload", () => {
    const player = toPlayerScenario(scenario);
    expect(validateSessionScenario({ ...session, scenarioPayload: null }, player)).toEqual({
      ok: true,
      scenario: { ...player, description: scenario.incidentTicket.description },
    });
  });
});
