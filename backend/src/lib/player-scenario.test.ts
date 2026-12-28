import { describe, expect, it } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import { toPlayerScenario, toPlayerScenarioId } from "./player-scenario";

const SECRET = "the-solution";

/** Every object of the scenario carries a key the whitelist does not know. */
function makeScenario(): Scenario {
  return {
    id: "openshift-easy-master-node-deleted",
    platform: "openshift",
    title: "Node missing",
    difficulty: "easy",
    description: `Root cause: ${SECRET}`,
    validVersions: { min: "4.18", max: "4.20" },
    rootCause: SECRET,
    incidentTicket: {
      id: "INC-1",
      severity: "Sev2",
      title: "API degraded",
      description: "Customer reports slow API calls",
      customerImpact: "Slow",
      reportedTime: "2026-12-12T12:00:00.000Z",
      clusterName: "ocp-1",
      region: "eastus",
      rootCause: SECRET,
    },
    clusterContext: {
      name: "ocp-1",
      version: "4.19.3",
      region: "eastus",
      nodeCount: 6,
      status: "Degraded",
      recentEvents: ["node missing"],
      alerts: [
        {
          name: "etcdMembersDown",
          severity: "critical",
          message: "1 member down",
          firingTime: "2026-12-12T12:00:00.000Z",
          rootCause: SECRET,
        },
      ],
      upgradeHistory: [
        {
          from: "4.18.9",
          to: "4.19.3",
          status: "completed",
          timestamp: "2026-12-01T12:00:00.000Z",
          rootCause: SECRET,
        },
      ],
      rootCause: SECRET,
    },
    platformContext: { machineNames: ["ocp-1-master-0"], rootCause: SECRET },
  } as unknown as Scenario;
}

describe("toPlayerScenario", () => {
  it("passes the known fields and nothing else, at every level", () => {
    const scenario = makeScenario();
    const sent = JSON.parse(JSON.stringify(toPlayerScenario(scenario)));

    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(sent).toEqual({
      id: toPlayerScenarioId(scenario.id),
      platform: "openshift",
      title: "Node missing",
      difficulty: "easy",
      incidentTicket: {
        id: "INC-1",
        severity: "Sev2",
        title: "API degraded",
        description: "Customer reports slow API calls",
        customerImpact: "Slow",
        reportedTime: "2026-12-12T12:00:00.000Z",
        clusterName: "ocp-1",
        region: "eastus",
      },
      clusterContext: {
        name: "ocp-1",
        version: "4.19.3",
        region: "eastus",
        nodeCount: 6,
        status: "Degraded",
        recentEvents: ["node missing"],
        alerts: [
          {
            name: "etcdMembersDown",
            severity: "critical",
            message: "1 member down",
            firingTime: "2026-12-12T12:00:00.000Z",
          },
        ],
        upgradeHistory: [
          {
            from: "4.18.9",
            to: "4.19.3",
            status: "completed",
            timestamp: "2026-12-01T12:00:00.000Z",
          },
        ],
      },
      platformContext: { machineNames: ["ocp-1-master-0"] },
    });
  });

  it("omits platformContext when the scenario has none", () => {
    expect(toPlayerScenario({ ...makeScenario(), platformContext: undefined })).not.toHaveProperty(
      "platformContext",
    );
  });

  it("derives a stable opaque id that does not name the cause", () => {
    const id = toPlayerScenarioId("openshift-easy-master-node-deleted");
    expect(id).toMatch(/^scn-[0-9a-f]{16}$/);
    expect(toPlayerScenarioId("openshift-easy-master-node-deleted")).toBe(id);
    expect(toPlayerScenarioId("openshift-hard-etcd-quorum-loss")).not.toBe(id);
  });
});
