import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import type { Scenario } from "../../../../shared/types/game";
import {
  extractResourceIdentifiers,
  getResourceIdentifiersCsv,
  resolveAngleBracketPlaceholders,
} from "./scenario-resources";

function makeScenario(overrides?: Partial<Scenario>): Scenario {
  return {
    id: "scenario_test",
    platform: "openshift",
    title: "Worker Node NotReady",
    difficulty: "easy",
    description: "A worker node has gone NotReady due to DiskPressure",
    incidentTicket: {
      id: "IcM-900327",
      severity: "Sev3",
      title: "Pods stuck Pending after node went NotReady",
      description: "Customer reports pods stuck Pending",
      customerImpact: "Reduced capacity",
      reportedTime: "2026-03-23T10:52:18Z",
      clusterName: "aro-prod-payments-eus2-01",
      region: "eastus2",
    },
    clusterContext: {
      name: "aro-prod-payments-eus2-01",
      version: "4.18.6",
      region: "eastus2",
      nodeCount: 6,
      status: "Degraded: 1/3 worker nodes NotReady (DiskPressure); control plane healthy",
      recentEvents: [
        "2026-03-27T12:41:03Z Warning NodeHasDiskPressure node/worker-eastus2-2 has disk pressure",
      ],
      alerts: [
        {
          name: "KubeNodeNotReady",
          severity: "critical",
          message: "Node worker-eastus2-2 is not ready",
          firingTime: "2026-03-27T12:44:30Z",
        },
      ],
      upgradeHistory: [],
    },
    ...overrides,
  };
}

describe("extractResourceIdentifiers", () => {
  it("collects node/… paths from events", () => {
    const ids = extractResourceIdentifiers(makeScenario());
    expect(ids).toContain("worker-eastus2-2");
  });

  it("includes cluster name when valid", () => {
    const ids = extractResourceIdentifiers(makeScenario());
    expect(ids).toContain("aro-prod-payments-eus2-01");
  });

  it("ignores names that only the hidden description mentions", () => {
    const scenario = makeScenario({ description: "Fix: replace node worker-hidden-1" });
    expect(extractResourceIdentifiers(scenario)).not.toContain("worker-hidden-1");
    expect(resolveAngleBracketPlaceholders("oc describe node <worker>", scenario)).toBe(
      "oc describe node worker-eastus2-2",
    );
  });

  it("keeps full machine names and drops their suffix-only matches", () => {
    const base = makeScenario();
    const ids = extractResourceIdentifiers(
      makeScenario({
        platformContext: { machineNames: ["ocp-prod-h5w9d-master-0", "ocp-prod-h5w9d-master-1"] },
        clusterContext: {
          ...base.clusterContext,
          recentEvents: ["machine ocp-prod-h5w9d-master-1 phase Failed"],
        },
      }),
    );
    expect(ids).toContain("ocp-prod-h5w9d-master-0");
    expect(ids).toContain("ocp-prod-h5w9d-master-1");
    expect(ids).not.toContain("h5w9d-master-0");
    expect(ids).not.toContain("h5w9d-master-1");
  });
});

describe("resolveAngleBracketPlaceholders with a failed machine", () => {
  it("resolves remediation placeholders to the machine the alert names", () => {
    const base = makeScenario();
    const scenario = makeScenario({
      platformContext: {
        machineNames: ["ocp-prod-x7k2p-master-0", "ocp-prod-x7k2p-master-1", "ocp-prod-x7k2p-master-2"],
      },
      clusterContext: {
        ...base.clusterContext,
        recentEvents: [],
        alerts: [
          {
            name: "MachineWithNoRunningPhase",
            severity: "warning",
            message: "machine ocp-prod-x7k2p-master-2 is in phase: Failed",
            firingTime: "2026-03-27T12:44:30Z",
          },
        ],
      },
    });
    expect(
      resolveAngleBracketPlaceholders("oc delete machine <machine-name> -n openshift-machine-api", scenario),
    ).toBe("oc delete machine ocp-prod-x7k2p-master-2 -n openshift-machine-api");
    expect(resolveAngleBracketPlaceholders("oc describe machine <master>", scenario)).toBe(
      "oc describe machine ocp-prod-x7k2p-master-2",
    );
  });
});

function catalogScenario(file: string): Scenario {
  return JSON.parse(
    readFileSync(join(__dirname, "../../../../scenarios/openshift", file), "utf-8"),
  ) as Scenario;
}

/** A scenario whose events name one degraded machine among healthy ones. */
function syntheticScenario(machineNames: string[], recentEvents: string[]): Scenario {
  const base = makeScenario();
  return {
    ...base,
    platformContext: { machineNames },
    clusterContext: { ...base.clusterContext, name: "synthetic", recentEvents, alerts: [] },
  };
}

const degradedWorker = syntheticScenario(
  ["synthetic-worker-a", "synthetic-worker-b", "synthetic-worker-c"],
  ["synthetic: node synthetic-worker-b is Degraded"],
);

describe("resolveAngleBracketPlaceholders on the OpenShift catalog", () => {
  it.each<[string, Scenario, string, string]>([
    [
      "the easy catalog scenario",
      catalogScenario("easy/master-node-deleted.json"),
      "oc delete machine <machine-name> -n openshift-machine-api",
      "ocp-prod-eastus2-04-x7k2p-master-2",
    ],
    [
      "an unreachable master over a degraded one",
      syntheticScenario(
        ["synthetic-master-0", "synthetic-master-1", "synthetic-master-2"],
        ["synthetic: synthetic-master-2 is Degraded", "synthetic: synthetic-master-1 is unreachable"],
      ),
      "oc delete machine <machine-name> -n openshift-machine-api",
      "synthetic-master-1",
    ],
    ["a degraded worker", degradedWorker, "oc debug node/<node-name>", "synthetic-worker-b"],
  ])("resolves the placeholder to the broken resource: %s", (_name, scenario, command, expected) => {
    expect(resolveAngleBracketPlaceholders(command, scenario)).toContain(expected);
  });

  it("keeps an explicit healthy target off the failed member", () => {
    const resolved = resolveAngleBracketPlaceholders(
      "oc debug node/<healthy-master> -- chroot /host /usr/local/bin/cluster-backup.sh /home/core/assets/backup",
      catalogScenario("easy/master-node-deleted.json"),
    );
    expect(resolved).not.toContain("master-2");
    expect(resolved).toMatch(/ocp-prod-eastus2-04-x7k2p-master-[01]/);
  });

  it("keeps an explicit machine identifier as written", () => {
    const scenario = catalogScenario("easy/master-node-deleted.json");
    expect(resolveAngleBracketPlaceholders("oc describe node <master-0>", scenario)).toBe(
      "oc describe node ocp-prod-eastus2-04-x7k2p-master-0",
    );
    expect(
      resolveAngleBracketPlaceholders("oc describe node <ocp-prod-eastus2-04-x7k2p-master-0>", scenario),
    ).toBe("oc describe node ocp-prod-eastus2-04-x7k2p-master-0");
  });

  it("treats underscore qualifiers like hyphenated ones", () => {
    const resolved = resolveAngleBracketPlaceholders(
      "oc debug node/<healthy_node>",
      catalogScenario("easy/master-node-deleted.json"),
    );
    expect(resolved).not.toContain("master-2");
    expect(resolved).not.toContain("<healthy_node>");
  });

  it("keeps an explicit healthy worker off the degraded worker", () => {
    const resolved = resolveAngleBracketPlaceholders(
      "oc debug node/<healthy-worker>",
      degradedWorker,
    );
    expect(resolved).toMatch(/synthetic-worker-[ac]$/);
  });

  it("leaves healthy-sounding placeholders for other resources alone", () => {
    const scenario = catalogScenario("easy/master-node-deleted.json");
    expect(resolveAngleBracketPlaceholders("oc exec <running-pod> -- hostname", scenario)).toBe(
      "oc exec <running-pod> -- hostname",
    );
    expect(resolveAngleBracketPlaceholders("cd <working-directory>", scenario)).toBe(
      "cd <working-directory>",
    );
  });
});

describe("getResourceIdentifiersCsv", () => {
  it("includes cluster name even when alerts and events are empty", () => {
    const s = makeScenario({
      clusterContext: {
        ...makeScenario().clusterContext,
        recentEvents: [],
        alerts: [],
        status: "OK",
      },
    });
    expect(getResourceIdentifiersCsv(s)).toContain("aro-prod-payments-eus2-01");
  });
});

describe("resolveAngleBracketPlaceholders", () => {
  it("replaces machine-name-for-worker-N using extracted worker names", () => {
    const cmd =
      "oc describe machine -n openshift-machine-api <machine-name-for-worker-1>";
    const resolved = resolveAngleBracketPlaceholders(cmd, makeScenario());
    expect(resolved).not.toContain("<");
    expect(resolved).toContain("worker-eastus2-2");
  });

  it("replaces common <worker> placeholders", () => {
    const cmd = "oc debug node/<worker>";
    const resolved = resolveAngleBracketPlaceholders(cmd, makeScenario());
    expect(resolved).toBe("oc debug node/worker-eastus2-2");
  });

  it("replaces common <master> placeholders", () => {
    const s = makeScenario({
      clusterContext: {
        ...makeScenario().clusterContext,
        recentEvents: [],
        alerts: [
          {
            name: "KubeNodeNotReady",
            severity: "critical",
            message: "Node master-eastus2-0 is not ready",
            firingTime: "2026-03-27T12:44:30Z",
          },
        ],
      },
    });
    const cmd = "oc adm cordon <master>";
    const resolved = resolveAngleBracketPlaceholders(cmd, s);
    expect(resolved).toBe("oc adm cordon master-eastus2-0");
  });

  it("maps worker-2 placeholder to the second sorted worker-like identifier", () => {
    const s = makeScenario({
      clusterContext: {
        ...makeScenario().clusterContext,
        recentEvents: [],
        status: "Degraded",
        alerts: [
          {
            name: "A",
            severity: "warning" as const,
            message: "Node worker-bbb is not ready",
            firingTime: "2026-03-27T12:00:00Z",
          },
          {
            name: "B",
            severity: "warning" as const,
            message: "Node worker-aaa is not ready",
            firingTime: "2026-03-27T12:01:00Z",
          },
        ],
      },
    });
    const cmd = "oc describe machine <machine-name-for-worker-2>";
    const resolved = resolveAngleBracketPlaceholders(cmd, s);
    expect(resolved).toContain("worker-bbb");
  });

  it("matches partial placeholders against known identifiers", () => {
    const cmd = "oc describe node <eastus2-2>";
    const resolved = resolveAngleBracketPlaceholders(cmd, makeScenario());
    expect(resolved).toBe("oc describe node worker-eastus2-2");
  });

  it("leaves commands without placeholders unchanged", () => {
    const cmd = "oc get nodes";
    expect(resolveAngleBracketPlaceholders(cmd, makeScenario())).toBe(cmd);
  });

  it("returns original when scenario is null", () => {
    const cmd = "oc describe machine <x>";
    expect(resolveAngleBracketPlaceholders(cmd, null)).toBe(cmd);
  });
});
