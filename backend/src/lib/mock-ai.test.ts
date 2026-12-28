import { describe, expect, it } from "vitest";
import {
  PLATFORM_VERSION_WINDOWS,
  isVersionInRange,
  kubernetesMinorOf,
} from "../../../shared/platform-versions";
import { PLATFORM_IDS, PLATFORM_PROFILES } from "../../../shared/types/platform";
import { getVersionRangeViolation, isScenario } from "./scenario-validation";
import {
  generateMockScenario,
  generateMockChatResponse,
  generateMockCommandOutput,
  generateMockTurnFeedback,
} from "./mock-ai";
import { sanitizeTurnFeedback } from "../../../shared/types/turn-feedback";

describe("generateMockScenario", () => {
  it("returns a valid scenario for each difficulty", () => {
    for (const difficulty of ["easy", "medium", "hard"] as const) {
      const scenario = generateMockScenario(difficulty, "openshift");

      expect(scenario.id).toBe(`openshift-scenario-mock-${difficulty}`);
      expect(scenario.platform).toBe("openshift");
      expect(scenario.difficulty).toBe(difficulty);
      expect(scenario.incidentTicket.clusterName).toBe(
        scenario.clusterContext.name
      );
      expect(scenario.clusterContext.alerts.length).toBeGreaterThan(0);
      expect(scenario.clusterContext.recentEvents.length).toBeGreaterThan(0);
    }
  });

  it("uses Sev4 for easy, Sev3 for medium, Sev2 for hard", () => {
    expect(generateMockScenario("easy", "openshift").incidentTicket.severity).toBe("Sev4");
    expect(generateMockScenario("medium", "openshift").incidentTicket.severity).toBe("Sev3");
    expect(generateMockScenario("hard", "openshift").incidentTicket.severity).toBe("Sev2");
  });

  it("scales node count by difficulty", () => {
    expect(generateMockScenario("easy", "openshift").clusterContext.nodeCount).toBe(6);
    expect(generateMockScenario("medium", "openshift").clusterContext.nodeCount).toBe(9);
    expect(generateMockScenario("hard", "openshift").clusterContext.nodeCount).toBe(12);
  });

  it("generates reportedTime within the past 1-7 days", () => {
    const before = Date.now();
    const scenario = generateMockScenario("easy", "openshift");
    const after = Date.now();
    const reported = new Date(scenario.incidentTicket.reportedTime).getTime();
    const oneDayMs = 86_400_000;

    expect(reported).toBeLessThanOrEqual(after - oneDayMs);
    expect(reported).toBeGreaterThanOrEqual(before - 7 * oneDayMs);
  });

  it("uses critical severity alert for hard difficulty", () => {
    expect(generateMockScenario("hard", "openshift").clusterContext.alerts[0].severity).toBe(
      "critical"
    );
    expect(
      generateMockScenario("easy", "openshift").clusterContext.alerts[0].severity
    ).toBe("warning");
  });

  it.each(PLATFORM_IDS)("keeps every %s mock a valid session scenario inside the platform window", (platform) => {
    for (const difficulty of ["easy", "medium", "hard"] as const) {
      const scenario = generateMockScenario(difficulty, platform);
      expect(isScenario(scenario)).toBe(true);
      expect(
        getVersionRangeViolation(scenario.clusterContext, PLATFORM_VERSION_WINDOWS[platform]),
      ).toBeNull();
    }
  });

  it("uses kubectl-oriented mock metadata for aks", () => {
    const scenario = generateMockScenario("easy", "aks");

    expect(scenario.platform).toBe("aks");
    expect(scenario.clusterContext.version).toBe(
      PLATFORM_VERSION_WINDOWS.aks.sampleUpgrade.to,
    );
    expect(scenario.platformContext?.nodePoolNames).toContain("systempool");
  });
});

describe("generateMockChatResponse", () => {
  it("carries no inline markers: phase and score travel as turn feedback", () => {
    const response = generateMockChatResponse();
    expect(response).toContain("Mock AI mode is enabled");
    expect(response).not.toMatch(/\[(PHASE|SCORE)[^\]]*\]|\[RESOLVED\]/);
  });
});

describe("generateMockTurnFeedback", () => {
  it("restates the phase and scores the mock turn in the tool's validated shape", () => {
    const feedback = generateMockTurnFeedback("context");
    expect(feedback).toEqual({
      phase: "context",
      scores: [{ dimension: "efficiency", points: 1, reason: "Validated mock AI chat path" }],
      resolved: false,
    });
    // The same validator a live tool call goes through accepts it unchanged.
    expect(sanitizeTurnFeedback(feedback)).toEqual(feedback);
  });

  it("falls back to reading when phase is falsy", () => {
    const feedback = generateMockTurnFeedback("" as unknown as "reading");
    expect(feedback.phase).toBe("reading");
  });
});

describe("generateMockChatResponse per platform", () => {

  it.each([
    ["aks", "```kubectl", "kubectl get nodes", "azure/aks/"],
    ["aro-hcp", "```oc", "oc get nodes", "azure/openshift/"],
    ["openshift", "```oc", "oc get nodes", "access.redhat.com/support/policy/updates/openshift"],
  ] as const)(
    "includes a safe command and reference for %s",
    (platform, fence, command, reference) => {
      const response = generateMockChatResponse(platform);
      expect(response).toContain(fence);
      expect(response).toContain(command);
      expect(response).toContain(reference);
    },
  );
});

describe("generateMockCommandOutput", () => {
  it("returns node-table output for oc get nodes", () => {
    const output = generateMockCommandOutput("oc get nodes", "oc");
    expect(output).toContain("master-0");
    expect(output).toContain("mock command received: oc get nodes");
  });

  it("returns describe-style output for oc describe node", () => {
    const output = generateMockCommandOutput("oc describe node master-1", "oc");
    expect(output).toContain("Name:");
    expect(output).toContain("master-1");
    expect(output).toContain("Conditions:");
    expect(output).toContain("Ready");
    expect(output).not.toContain("mock command received");
  });

  it("returns describe-style output for oc describe pod", () => {
    const output = generateMockCommandOutput("oc describe pod my-pod", "oc");
    expect(output).toContain("Name:");
    expect(output).toContain("my-pod");
    expect(output).toContain("Containers:");
    expect(output).toContain("Events:");
  });

  it("returns generic describe for oc describe <other>", () => {
    const output = generateMockCommandOutput("oc describe service api-svc", "oc");
    expect(output).toContain("Name:");
    expect(output).toContain("api-svc");
  });

  it("returns machine describe for oc describe machine -n openshift-machine-api NAME", () => {
    const output = generateMockCommandOutput(
      "oc describe machine -n openshift-machine-api ocp-mock-x7k2p-worker-westus3-6k9vq",
      "oc"
    );
    expect(output).toContain("Name:");
    expect(output).toContain("ocp-mock-x7k2p-worker-westus3-6k9vq");
    expect(output).toContain("openshift-machine-api");
  });

  it("returns machine describe for oc describe machine NAME without -n", () => {
    const output = generateMockCommandOutput("oc describe machine my-worker-machine", "oc");
    expect(output).toContain("Name:");
    expect(output).toContain("my-worker-machine");
  });

  it("returns delete confirmation for oc delete", () => {
    const output = generateMockCommandOutput("oc delete machine aro-worker-0", "oc");
    expect(output).toBe('machine "aro-worker-0" deleted');
  });

  it("handles oc delete with --force flags", () => {
    const output = generateMockCommandOutput(
      "oc delete machine aro-worker-0 --force --grace-period=0",
      "oc"
    );
    expect(output).toBe('machine "aro-worker-0" deleted');
  });

  it("handles oc delete with namespace flags before target", () => {
    const output = generateMockCommandOutput(
      "oc delete -n openshift-machine-api pod monitor-abc12",
      "oc",
    );

    expect(output).toBe('pod "monitor-abc12" deleted');
  });

  it("handles oc delete with long flags before target", () => {
    const output = generateMockCommandOutput(
      "oc delete --context dev --namespace openshift-monitoring deployment metrics-api",
      "oc",
    );

    expect(output).toBe('deployment "metrics-api" deleted');
  });

  it("returns log lines for oc logs", () => {
    const output = generateMockCommandOutput("oc logs my-pod -c main", "oc");
    expect(output).toContain("server.go");
    expect(output).toContain("controller.go");
    expect(output.split("\n").length).toBeGreaterThanOrEqual(3);
  });

  it("returns JSON for oc get with -o jsonpath", () => {
    const output = generateMockCommandOutput(
      "oc get node master-0 -o jsonpath='{.status.conditions}'",
      "oc"
    );
    expect(output).toContain("Ready");
    expect(() => JSON.parse(output)).not.toThrow();
  });

  it("returns machine list for oc get machines", () => {
    const output = generateMockCommandOutput("oc get machines -A", "oc");
    expect(output).toContain("PHASE");
    expect(output).toContain("Running");
    expect(output).toContain("ocp-mock-x7k2p-master-0");
    expect(output).not.toContain("aro-mock");
  });

  it("lists session machines, marks failed ones and drops their nodes", () => {
    const session = {
      platform: "openshift" as const,
      machineNames: ["ocp-a-x7k2p-master-0", "ocp-a-x7k2p-master-2"],
      failedMachineNames: ["ocp-a-x7k2p-master-2"],
    };
    const machines = generateMockCommandOutput("oc get machines -A", "oc", session);
    expect(machines).toMatch(/ocp-a-x7k2p-master-2\s+Failed/);
    expect(machines).toMatch(/ocp-a-x7k2p-master-0\s+Running/);
    const nodes = generateMockCommandOutput("oc get nodes", "oc", session);
    expect(nodes).toContain("control-plane,master");
    expect(nodes).not.toContain("ocp-a-x7k2p-master-2");
    const node = generateMockCommandOutput("oc describe node ocp-a-x7k2p-master-0", "oc", session);
    expect(node).toContain("node-role.kubernetes.io/control-plane=");
  });

  it("names fallback workers after the session region", () => {
    const machines = generateMockCommandOutput("oc get machines -A", "oc", {
      platform: "openshift",
      region: "eastus",
    });
    expect(machines).toContain("ocp-mock-x7k2p-worker-eastus1-6k9vq");
    expect(machines).not.toContain("westus3");
  });

  it("adds a second worker when the scenario already names the first filler", () => {
    const session = {
      platform: "openshift" as const,
      machineNames: ["ocp-c-x7k2p-master-0", "ocp-c-x7k2p-worker-westus31-6k9vq"],
    };
    const nodes = generateMockCommandOutput("oc get nodes", "oc", session);
    expect(nodes.match(/ocp-c-x7k2p-worker-westus31-6k9vq/g)).toHaveLength(1);
    expect(nodes).toContain("ocp-c-x7k2p-worker-westus32-b2xnd");
    const machines = generateMockCommandOutput("oc get machines -A", "oc", session);
    expect(machines).toMatch(/ocp-c-x7k2p-worker-westus32-b2xnd\s+Running\s+\S+\s+westus3\s+2\s/);
    const pod = generateMockCommandOutput("oc describe pod example", "oc", session);
    expect(pod).toContain("Node:         ocp-c-x7k2p-worker-westus31-6k9vq/");
  });

  it("fills the rest of the cluster, uses the scenario region and describes failed machines", () => {
    const session = {
      platform: "openshift" as const,
      region: "westeurope",
      machineNames: ["ocp-b-x7k2p-worker-westeurope1-abcde"],
      failedMachineNames: ["ocp-b-x7k2p-master-1"],
    };
    const machines = generateMockCommandOutput("oc get machines -A", "oc", session);
    expect(machines).toContain("ocp-b-x7k2p-master-0");
    expect(machines).toContain("ocp-b-x7k2p-master-2");
    expect(machines).toContain("ocp-b-x7k2p-worker-westeurope1-abcde");
    expect(machines).toContain("westeurope");
    expect(machines).not.toContain("westus3");
    const failed = generateMockCommandOutput("oc describe machine -n openshift-machine-api ocp-b-x7k2p-master-1", "oc", session);
    expect(failed).toContain("Phase:        Failed");
    const node = generateMockCommandOutput("oc describe node ocp-b-x7k2p-master-1", "oc", session);
    expect(node).toContain("NotFound");
  });

  it("keeps the mock machine list aligned with the mock scenario region", () => {
    const scenario = generateMockScenario("medium", "openshift");
    const output = generateMockCommandOutput("oc get machines -A", "oc");
    const region = scenario.incidentTicket.region;

    expect(scenario.clusterContext.region).toBe(region);
    expect(output).toContain(region);
    expect(output).not.toContain("eastus");
  });

  it("returns events for oc get events", () => {
    const output = generateMockCommandOutput("oc get events --sort-by='.lastTimestamp'", "oc");
    expect(output).toContain("LAST SEEN");
    expect(output).toContain("Warning");
  });

  it("returns kql-style output for kql type", () => {
    const output = generateMockCommandOutput("ClusterLogs", "kql");
    expect(output).toContain("TimeGenerated");
    expect(output).toContain("mock query received: ClusterLogs");
  });

  it("returns geneva-style output for geneva type", () => {
    const output = generateMockCommandOutput("dashboard", "geneva");
    expect(output).toContain("Dashboard: Mock Geneva View");
    expect(output).toContain("mock command received: dashboard");
  });

  it("returns kubectl-style node output for aks commands", () => {
    const output = generateMockCommandOutput("kubectl get nodes", "kubectl");
    expect(output).toContain("aks-systempool-000001");
    expect(output).toContain(`v${PLATFORM_VERSION_WINDOWS.aks.sampleUpgrade.to}`);
  });

  it.each(PLATFORM_IDS)("prints %s cluster versions that match its mock scenario", (platform) => {
    const cli = PLATFORM_PROFILES[platform].primaryCli;
    const window = PLATFORM_VERSION_WINDOWS[platform];
    const scenarioMinor = generateMockScenario("easy", platform)
      .clusterContext.version.split(".")
      .slice(0, 2)
      .join(".");
    const output = [
      generateMockCommandOutput(`${cli} get nodes`, cli, { platform }),
      generateMockCommandOutput(`${cli} describe pod monitor-abc12`, cli, { platform }),
    ].join("\n");

    const imageTags = [...output.matchAll(/:v(\d+\.\d+)\b/g)].map((m) => m[1]);
    expect(imageTags.length).toBeGreaterThan(0);
    expect(new Set(imageTags)).toEqual(new Set([scenarioMinor]));
    const kubeletMinor = kubernetesMinorOf(platform, window.sampleUpgrade.to);
    expect(output).toContain(`v${kubeletMinor}.`);
  });

  it("prints kubelets that match the session scenario's cluster version", () => {
    // A Classic catalog session on 4.20 runs Kubernetes 1.33, one minor
    // behind the platform sample; kubelets must not run ahead of it.
    const session = { platform: "openshift" as const, clusterVersion: "4.20.49" };
    const nodes = generateMockCommandOutput("oc get nodes", "oc", session);
    const pod = generateMockCommandOutput("oc describe pod monitor-abc12", "oc", session);

    expect(nodes).toContain("v1.33.0+mock");
    expect(nodes).not.toContain("v1.34.");
    expect(pod).toContain("quay.io/openshift/mock-image:v4.20");
    expect(
      generateMockCommandOutput("kubectl get nodes", "kubectl", {
        platform: "aks",
        clusterVersion: "1.35.9",
      }),
    ).toContain("v1.35.9");
  });

  it("normalizes a session version with a leading v and surrounding spaces", () => {
    const aks = generateMockCommandOutput("kubectl get nodes", "kubectl", {
      platform: "aks",
      clusterVersion: " v1.35.9 ",
    });
    expect(aks).toContain(" v1.35.9");
    expect(aks).not.toContain("vv");
    const classic = generateMockCommandOutput("oc describe pod monitor-abc12", "oc", {
      platform: "openshift",
      clusterVersion: "v4.20.49",
    });
    expect(classic).toContain("quay.io/openshift/mock-image:v4.20");
    expect(classic).not.toContain("vv");
  });

  it("falls back to the platform sample when the session version is unusable", () => {
    const sampleKubelet = kubernetesMinorOf("openshift", PLATFORM_VERSION_WINDOWS.openshift.sampleUpgrade.to);
    for (const clusterVersion of [undefined, "latest", "4.99.1"]) {
      expect(
        generateMockCommandOutput("oc get nodes", "oc", { platform: "openshift", clusterVersion }),
      ).toContain(`v${sampleKubelet}.0+mock`);
    }
  });

  it.each(["kubectl", "oc"] as const)(
    "prints only %s node and image versions from the platform window",
    (cli) => {
      const window = PLATFORM_VERSION_WINDOWS[cli === "kubectl" ? "aks" : "openshift"];
      const output = [
        generateMockCommandOutput(`${cli} get nodes`, cli),
        generateMockCommandOutput(`${cli} get events`, cli),
        generateMockCommandOutput(`${cli} describe pod monitor-abc12`, cli),
      ].join("\n");
      const kubeletMinor =
        cli === "kubectl"
          ? window.sampleUpgrade.to
          : kubernetesMinorOf("openshift", window.sampleUpgrade.to)!;

      const nodeVersions = [...output.matchAll(/\bv(\d+\.\d+)\.\d+/g)].map((m) => m[1]);
      expect(nodeVersions.length).toBeGreaterThan(0);
      for (const minor of nodeVersions) {
        expect(kubeletMinor.startsWith(minor)).toBe(true);
      }
      for (const [, tag] of output.matchAll(/:v(\d+\.\d+)\b/g)) {
        expect(isVersionInRange(tag, window)).toBe(true);
      }
    },
  );
});
