import {
  PLATFORM_VERSION_WINDOWS,
  kubernetesMinorOf,
} from "../../../shared/platform-versions";
import type { InvestigationPhase } from "../../../shared/types/chat";
import type { Difficulty, Scenario } from "../../../shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  PLATFORM_DOCUMENTATION_REFERENCES,
  PLATFORM_PROFILES,
  type CompatibleCommandType,
  type PlatformId,
} from "../../../shared/types/platform";
import type { TurnFeedback } from "../../../shared/types/turn-feedback";
import { utcOffsetMinutes } from "./sim-clock";
import type { MachineState } from "./openshift-machine-lifecycle";
import { nameSuffix } from "./stable-hash";

const REGION = "westus3";

function minorOf(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

/**
 * Versions printed by mock cluster commands. They follow the session
 * scenario's cluster version, so kubelets never run ahead of the control
 * plane; without a usable version they fall back to the platform's sample
 * release. The node VERSION column shows the cluster patch on AKS and the
 * shipped Kubernetes minor on OpenShift.
 */
function mockCliVersions(
  platform: PlatformId,
  clusterVersion?: string,
): { node: string; imageTag: string } {
  const sample = PLATFORM_VERSION_WINDOWS[platform].sampleUpgrade.to;
  // The validators accept a leading v and surrounding spaces; drop them so the
  // printed node version does not start with a doubled v.
  const normalized = clusterVersion?.trim().replace(/^v/, "");
  const version =
    normalized !== undefined && kubernetesMinorOf(platform, normalized) !== null
      ? normalized
      : sample;
  return {
    node: platform === "aks" ? `v${version}` : `v${kubernetesMinorOf(platform, version)}.0+mock`,
    imageTag: `v${minorOf(version)}`,
  };
}

/** The session a mock command runs in, when the route knows it. */
export interface MockCommandSession {
  platform: PlatformId;
  clusterVersion?: string;
  /** OpenShift Machine (and Node) names from the scenario's platformContext. */
  machineNames?: readonly string[];
  /** Machines the scenario reports in phase Failed; their Nodes are gone. */
  failedMachineNames?: readonly string[];
  /** Azure region from the scenario's clusterContext. */
  region?: string;
  /**
   * The modelled Machines after the session's deletions, complete and in
   * order. When set it replaces the two name lists, so a deleted Machine is
   * not shown again.
   */
  machines?: readonly ModeledMachine[];
}

/** A Machine as the deterministic renderer models it. */
export type ModeledMachine = Pick<MachineState, "name" | "phase" | "node">;

/** OpenShift IPI on Azure names Machines `<infraID>-master-N` and `<infraID>-worker-<region><zone>-<rand>`. */
const MOCK_OPENSHIFT_INFRA_ID = "ocp-mock-x7k2p";

/** An installer master, or one the ControlPlaneMachineSet created: `<infraID>-master-<rand>-N`. */
export function isControlPlaneMachine(name: string): boolean {
  return /-master-(?:[a-z0-9]{5}-)?\d+$/.test(name);
}

/** Azure IPI names workers `<infraID>-worker-<region><zone>-<rand>`; masters have no zone in the name. */
export function machineZone(name: string, region: string): number | undefined {
  const marker = `-worker-${region}`;
  const at = name.indexOf(marker);
  if (at < 0) return undefined;
  const zone = Number(name.charAt(at + marker.length));
  return Number.isInteger(zone) && zone > 0 ? zone : undefined;
}

const MAX_INVENTORY = 24;

/**
 * A scenario names only the machines its story needs. Fill in the rest of a
 * three-master, two-worker cluster under the same infra ID so `oc get` shows
 * a whole cluster.
 */
export function completeMachineInventory(
  names: readonly string[],
  region: string,
  total?: number,
): string[] {
  const first = names[0];
  const cut = [first.indexOf("-master-"), first.indexOf("-worker-")]
    .filter((index) => index >= 0)
    .reduce((min, index) => Math.min(min, index), first.length);
  const infraId = first.slice(0, cut);
  const masters = names.filter(isControlPlaneMachine);
  const workers = names.filter((name) => !isControlPlaneMachine(name));
  for (let i = 0; masters.length < 3 && i < 10; i++) {
    const name = `${infraId}-master-${i}`;
    if (!masters.includes(name)) masters.push(name);
  }
  const fillers = ["6k9vq", "b2xnd"];
  for (let i = 0; workers.length < 2 && i < fillers.length; i++) {
    const name = `${infraId}-worker-${region}${i + 1}-${fillers[i]}`;
    if (!workers.includes(name)) workers.push(name);
  }
  // A scenario that declares a larger cluster gets that many machines, spread
  // over the zones, with stable suffixes.
  const target = Math.min(total ?? 0, MAX_INVENTORY);
  for (let i = 0; masters.length + workers.length < target; i++) {
    const zone = (workers.length % 3) + 1;
    const name = `${infraId}-worker-${region}${zone}-${nameSuffix(`${infraId}-worker-${i}`, 5)}`;
    if (!workers.includes(name)) workers.push(name);
  }
  return [...masters.sort(), ...workers];
}

function severityForDifficulty(difficulty: Difficulty): "Sev2" | "Sev3" | "Sev4" {
  if (difficulty === "hard") return "Sev2";
  if (difficulty === "medium") return "Sev3";
  return "Sev4";
}

export function generateMockScenario(
  difficulty: Difficulty,
  platform: PlatformId,
): Scenario {
  const primaryCli = PLATFORM_PROFILES[platform].primaryCli;
  const { sampleUpgrade } = PLATFORM_VERSION_WINDOWS[platform];
  const clusterName =
    platform === "aks" ? `aks-${difficulty}-mock` : `${platform}-${difficulty}-mock`;
  const platformContext =
    platform === "openshift"
      ? {
          machineNames: [
            `${clusterName}-x7k2p-master-0`,
            `${clusterName}-x7k2p-master-1`,
            `${clusterName}-x7k2p-worker-${REGION}1-6k9vq`,
          ],
          routeNames: ["console-openshift-console", "oauth-openshift"],
        }
      : platform === "aro-hcp"
        ? {
            guestClusterName: clusterName,
            hostedControlPlaneNamespace: `${clusterName}-hcp`,
            nodePoolNames: ["worker-a", "worker-b"],
            controlPlaneBoundaryNotes: [
              "Guest cluster workloads can be inspected with oc.",
              "Hosted control plane remediation is management-plane owned.",
            ],
          }
        : {
            nodePoolNames: ["systempool", "userpool"],
            managedResourceGroupHint: `MC_rg-${clusterName}_${clusterName}_westus3`,
            addonContext: ["coredns", "metrics-server", "azure-cni"],
          };
  return {
    id: `${platform}-scenario-mock-${difficulty}`,
    platform,
    title: `Mock ${platform} ${difficulty.toUpperCase()} scenario`,
    difficulty,
    description:
      `Mock ${platform} scenario used to validate ${primaryCli} platform flows.`,
    incidentTicket: {
      id: `IcM-MOCK-${platform.toUpperCase()}-${difficulty.toUpperCase()}`,
      severity: severityForDifficulty(difficulty),
      title: `Mock ${platform} incident`,
      description:
        `This ticket is generated in AI mock mode to validate ${platform} end-to-end plumbing.`,
      customerImpact:
        "No customer impact. This is a non-production mock validation scenario.",
      reportedTime: utcOffsetMinutes(-20),
      clusterName,
      region: REGION,
    },
    clusterContext: {
      name: clusterName,
      version: sampleUpgrade.to,
      region: REGION,
      nodeCount: difficulty === "easy" ? 6 : difficulty === "medium" ? 9 : 12,
      status: "Degraded (mock)",
      recentEvents: [
        `${utcOffsetMinutes(-40)} - ${primaryCli}: mock alert triggered`,
        `${utcOffsetMinutes(-35)} - kubelet: probe timeout observed`,
      ],
      alerts: [
        {
          name: "MockPlatformAlert",
          severity: difficulty === "hard" ? "critical" : "warning",
          message: `Mock ${platform} alert to validate UI and command path.`,
          firingTime: utcOffsetMinutes(-25),
        },
      ],
      upgradeHistory: [
        {
          from: sampleUpgrade.from,
          to: sampleUpgrade.to,
          status: "completed",
          timestamp: utcOffsetMinutes(-180),
        },
      ],
    },
    platformContext,
  };
}

export function generateMockChatResponse(
  platform: PlatformId = DEFAULT_PLATFORM_ID,
): string {
  const primaryCli = PLATFORM_PROFILES[platform].primaryCli;
  const command = `${primaryCli} get nodes`;
  const reference = PLATFORM_DOCUMENTATION_REFERENCES[platform][0];
  return [
    "**Mock AI mode is enabled.**",
    "",
    "The backend is reachable and chat streaming works, but no live Vertex call is performed.",
    "",
    `\`\`\`${primaryCli}`,
    command,
    "```",
    "",
    `[${reference.label}](${reference.url})`,
    "",
    "**Next step:** use `/api/ai/probe?live=true` with AI_MOCK_MODE disabled to verify real connectivity.",
  ].join("\n");
}

/**
 * What a mock reply reports next to its text, in the same `feedback` frame a
 * live `turn_feedback` call produces, so AI_MOCK_MODE (and the free-e2e
 * browser gate that runs on it) exercises the real scoring path. The phase is
 * restated, never advanced.
 */
export function generateMockTurnFeedback(phase: InvestigationPhase): TurnFeedback {
  return {
    phase: phase || "reading",
    scores: [{ dimension: "efficiency", points: 1, reason: "Validated mock AI chat path" }],
    resolved: false,
  };
}

function extractDeleteTarget(trimmed: string): { resource: string; name: string } {
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const positional: string[] = [];

  const longFlagWithValue = new Set([
    "--namespace",
    "--context",
    "--kubeconfig",
    "--output",
    "--selector",
    "--field-selector",
    "--grace-period",
    "--timeout",
    "--cascade",
    "--dry-run",
    "--filename",
    "--container",
  ]);
  const shortFlagWithValue = new Set(["-n", "-o", "-l", "-f", "-c"]);

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--") {
      positional.push(...tokens.slice(index + 1));
      break;
    }
    if (!token) continue;

    if (token.startsWith("--")) {
      if (longFlagWithValue.has(token)) {
        index += 1;
        continue;
      }
      continue;
    }

    if (token.startsWith("-")) {
      if (shortFlagWithValue.has(token)) {
        index += 1;
        continue;
      }
      continue;
    }

    positional.push(token);
  }

  return {
    resource: positional[0] ?? "resource",
    name: positional[1] ?? "unknown",
  };
}

function mockClusterCliOutput(
  command: string,
  type: "oc" | "kubectl",
  session: MockCommandSession,
): string {
  const trimmed = command.replace(/^(?:oc|kubectl)\s+/, "");
  const isKubectl = type === "kubectl";
  const versions = mockCliVersions(session.platform, session.clusterVersion);
  const region = session.region ?? REGION;
  const inventory = session.machines;
  const machineNames = inventory
    ? inventory.map((machine) => machine.name)
    : session.machineNames?.length
      ? completeMachineInventory(session.machineNames, region)
      : completeMachineInventory([`${MOCK_OPENSHIFT_INFRA_ID}-master-0`], region);
  // Machines without a Node.
  const failedMachines = new Set(
    inventory
      ? inventory.filter((machine) => machine.node === null).map((machine) => machine.name)
      : (session.failedMachineNames ?? []),
  );
  const phaseOf = (name: string) =>
    inventory?.find((machine) => machine.name === name)?.phase ??
    (failedMachines.has(name) ? "Failed" : "Running");
  const commandTokens = command
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (/^describe\s+node/i.test(trimmed)) {
    const nameMatch = trimmed.match(/^describe\s+node\s+(\S+)/i);
    const nodeName = nameMatch?.[1] ?? (isKubectl ? "aks-systempool-000001" : machineNames[0]);
    if (!isKubectl && failedMachines.has(nodeName)) {
      return `Error from server (NotFound): nodes "${nodeName}" not found`;
    }
    const controlPlane = !isKubectl && !/-worker-/.test(nodeName);
    return [
      `Name:               ${nodeName}`,
      `Roles:              ${isKubectl ? "<none>" : controlPlane ? "control-plane,master" : "worker"}`,
      `Labels:             kubernetes.io/hostname=${nodeName}`,
      ...(isKubectl
        ? ["                    agentpool=systempool"]
        : controlPlane
          ? [
              "                    node-role.kubernetes.io/control-plane=",
              "                    node-role.kubernetes.io/master=",
            ]
          : ["                    node-role.kubernetes.io/worker="]),
      `                    ${isKubectl ? "kubernetes.azure.com/cluster=aks-mock" : "node.openshift.io/os_id=rhcos"}`,
      `Annotations:        ${isKubectl ? "volumes.kubernetes.io/controller-managed-attach-detach=true" : "machineconfiguration.openshift.io/state: Done"}`,
      `CreationTimestamp:   ${utcOffsetMinutes(-90 * 24 * 60)}`,
      `Taints:             <none>`,
      `Unschedulable:      false`,
      `Conditions:`,
      `  Type                 Status  LastHeartbeatTime                 Reason                       Message`,
      `  ----                 ------  -----------------                 ------                       -------`,
      `  MemoryPressure       False   ${utcOffsetMinutes(-2)}   KubeletHasSufficientMemory   kubelet has sufficient memory available`,
      `  DiskPressure         False   ${utcOffsetMinutes(-2)}   KubeletHasNoDiskPressure     kubelet has no disk pressure`,
      `  PIDPressure          False   ${utcOffsetMinutes(-2)}   KubeletHasSufficientPID      kubelet has sufficient PID available`,
      `  Ready                True    ${utcOffsetMinutes(-2)}   KubeletReady                 kubelet is posting ready status`,
      `Addresses:`,
      `  InternalIP:  ${isKubectl ? "10.240.0.4" : "10.0.1.4"}`,
      `  Hostname:    ${nodeName}`,
      `Capacity:`,
      `  cpu:                8`,
      `  memory:             32Gi`,
      `  pods:               250`,
      `Allocatable:`,
      `  cpu:                7500m`,
      `  memory:             30Gi`,
      `  pods:               250`,
      `Events:`,
      `  Type    Reason    Age    From     Message`,
      `  ----    ------    ----   ----     -------`,
      `  Normal  Starting  90d    kubelet  Starting kubelet.`,
    ].join("\n");
  }

  if (/^describe\s+machine\b/i.test(trimmed)) {
    if (isKubectl) {
      return 'error: the server doesn\'t have a resource type "machines"';
    }
    const withNs = trimmed.match(/^describe\s+machine\s+-n\s+\S+\s+(\S+)/i);
    let name = withNs?.[1];
    if (!name) {
      const simple = trimmed.match(/^describe\s+machine\s+(\S+)/i);
      const token = simple?.[1];
      if (token && token !== "-n" && token !== "--namespace") {
        name = token;
      }
    }
    if (name && inventory && !inventory.some((machine) => machine.name === name)) {
      return `Error from server (NotFound): machines.machine.openshift.io "${name}" not found`;
    }
    name ??= "machine-mock-0";
    const phase = phaseOf(name);
    const failed = phase === "Failed";
    return [
      `Name:         ${name}`,
      `Namespace:    openshift-machine-api`,
      `Labels:       machine.openshift.io/cluster-api-cluster=mock`,
      `Annotations:  <none>`,
      `API Version:  machine.openshift.io/v1beta1`,
      `Kind:         Machine`,
      `Phase:        ${phase}`,
      `Provider ID:  azure:///subscriptions/mock/resourceGroups/mock/providers/Microsoft.Compute/virtualMachines/${name}`,
      `Conditions:`,
      `  Type     Status  Reason`,
      `  ----     ------  ------`,
      failed ? "  Ready    False   InstanceMissing" : "  Ready    True    MachineReady",
      `Events:       <none>`,
    ].join("\n");
  }

  if (/^describe\s+pod/i.test(trimmed)) {
    const nameMatch = trimmed.match(/^describe\s+pod\s+(\S+)/i);
    const podName = nameMatch?.[1] ?? "example-pod-abc12";
    const podHost =
      machineNames.find((name) => !isControlPlaneMachine(name) && !failedMachines.has(name)) ??
      machineNames[0];
    return [
      `Name:         ${podName}`,
      `Namespace:    ${isKubectl ? "kube-system" : "openshift-monitoring"}`,
      `Node:         ${isKubectl ? "aks-systempool-000001/10.240.0.4" : `${podHost}/10.0.2.4`}`,
      `Status:       Running`,
      `IP:           ${isKubectl ? "10.244.0.15" : "10.128.0.15"}`,
      `Containers:`,
      `  main:`,
      `    Image:          ${isKubectl ? `mcr.microsoft.com/oss/kubernetes/mock-image:${versions.imageTag}` : `quay.io/openshift/mock-image:${versions.imageTag}`}`,
      `    State:          Running`,
      `      Started:      ${utcOffsetMinutes(-60)}`,
      `    Ready:          True`,
      `    Restart Count:  0`,
      `Events:`,
      `  Type    Reason   Age   From     Message`,
      `  ----    ------   ----  ----     -------`,
      `  Normal  Pulled   60m   kubelet  Container image already present on machine`,
      `  Normal  Created  60m   kubelet  Created container main`,
      `  Normal  Started  60m   kubelet  Started container main`,
    ].join("\n");
  }

  if (/^describe\s+/i.test(trimmed)) {
    const parts = trimmed.match(/^describe\s+(\S+)\s*(\S*)/i);
    const resource = parts?.[1] ?? "resource";
    const name = parts?.[2] || `${resource}-mock-0`;
    return [
      `Name:         ${name}`,
      `Namespace:    ${isKubectl ? "kube-system" : "openshift-cluster"}`,
      `Labels:       app=${resource}`,
      `Annotations:  <none>`,
      `Status:       Active`,
      `Events:       <none>`,
    ].join("\n");
  }

  if (/^delete\s+/i.test(trimmed)) {
    const { resource, name } = extractDeleteTarget(trimmed);
    return `${resource} "${name}" deleted`;
  }

  if (/^logs\s+/i.test(trimmed)) {
    return [
      `${utcOffsetMinutes(-10)} I0101 10:00:00.000000  1 server.go:182] Starting server on :8443`,
      `${utcOffsetMinutes(-8)} I0101 10:02:00.000000  1 controller.go:95] Syncing resources`,
      `${utcOffsetMinutes(-5)} W0101 10:05:00.000000  1 reflector.go:324] Watch error: connection reset by peer`,
      `${utcOffsetMinutes(-3)} I0101 10:07:00.000000  1 controller.go:95] Syncing resources`,
      `${utcOffsetMinutes(-1)} I0101 10:09:00.000000  1 controller.go:120] Reconcile complete`,
    ].join("\n");
  }

  if (
    commandTokens.some(
      (token, index) =>
        token === "-o" &&
        commandTokens[index + 1]?.startsWith("jsonpath"),
    )
  ) {
    return '{"status":"Ready","reason":"KubeletReady"}';
  }

  if (/^get\s+machine/i.test(trimmed)) {
    if (isKubectl) {
      return 'error: the server doesn\'t have a resource type "machines"';
    }
    return [
      `${"NAME".padEnd(48)} PHASE     TYPE              REGION    ZONE   AGE`,
      ...machineNames.map((name, index) => {
        const phase = phaseOf(name);
        const type = isControlPlaneMachine(name) ? "Standard_D8s_v3" : "Standard_D4s_v3";
        const zone = machineZone(name, region) ?? (index % 3) + 1;
        return `${name.padEnd(48)} ${phase.padEnd(9)} ${type}   ${region}    ${zone}      90d`;
      }),
    ].join("\n");
  }

  if (/^get\s+events/i.test(trimmed)) {
    return [
      `LAST SEEN   TYPE      REASON    OBJECT               MESSAGE`,
      `${utcOffsetMinutes(-10)}   Normal    Pulling   pod/monitor-abc12    Pulling image "${isKubectl ? `mcr.microsoft.com/oss/kubernetes/mock:${versions.imageTag}` : `quay.io/openshift/mock:${versions.imageTag}`}"`,
      `${utcOffsetMinutes(-8)}    Normal    Pulled    pod/monitor-abc12    Successfully pulled image`,
      `${utcOffsetMinutes(-5)}    Warning   Unhealthy pod/monitor-abc12    Readiness probe failed: connection refused`,
      `${utcOffsetMinutes(-2)}    Normal    Scheduled pod/api-server-xyz   Successfully assigned pod`,
    ].join("\n");
  }

  return [
    isKubectl
      ? "NAME                                   STATUS   ROLES    AGE   VERSION"
      : `${"NAME".padEnd(48)} STATUS   ${"ROLES".padEnd(21)} AGE   VERSION`,
    ...(isKubectl
      ? [
          `aks-systempool-000001                  Ready    <none>   90d   ${versions.node}`,
          `aks-systempool-000002                  Ready    <none>   90d   ${versions.node}`,
          `aks-userpool-000001                    Ready    <none>   90d   ${versions.node}`,
        ]
      : [
          ...machineNames
            .filter((name) => !failedMachines.has(name))
            .map(
              (name) =>
                `${name.padEnd(48)} Ready    ${(isControlPlaneMachine(name) ? "control-plane,master" : "worker").padEnd(21)} 90d   ${versions.node}`,
            ),
        ]),
    "",
    `# mock command received: ${command}`,
  ].join("\n");
}

export function generateMockCommandOutput(
  command: string,
  type: CompatibleCommandType,
  session?: MockCommandSession,
): string {
  if (type === "oc" || type === "kubectl") {
    // kubectl only exists on AKS; oc without a session platform is OpenShift.
    // A cluster version from another platform falls back to the sample.
    const platform = type === "kubectl" ? "aks" : (session?.platform ?? DEFAULT_PLATFORM_ID);
    const clusterVersion = session?.platform === platform ? session.clusterVersion : undefined;
    return mockClusterCliOutput(command, type, {
      platform,
      clusterVersion,
      machineNames: session?.platform === platform ? session.machineNames : undefined,
      failedMachineNames: session?.platform === platform ? session.failedMachineNames : undefined,
      region: session?.platform === platform ? session.region : undefined,
      machines: session?.platform === platform ? session.machines : undefined,
    });
  }

  if (type === "kql") {
    return [
      "TimeGenerated                Level    Message",
      `${utcOffsetMinutes(-12)}    Warning  Mock probe event`,
      `${utcOffsetMinutes(-10)}    Info     Command path validated`,
      "",
      `// mock query received: ${command}`,
    ].join("\n");
  }

  return [
    "Dashboard: Mock Geneva View",
    `LastUpdated: ${utcOffsetMinutes(-5)}`,
    "Status: healthy (mock)",
    "",
    `# mock command received: ${command}`,
  ].join("\n");
}
