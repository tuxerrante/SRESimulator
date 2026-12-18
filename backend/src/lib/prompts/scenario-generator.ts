import {
  PLATFORM_VERSION_CHECK,
  PLATFORM_VERSION_WINDOWS,
  formatVersionRange,
} from "../../../../shared/platform-versions";
import {
  PLATFORM_PROFILES,
  type PlatformId,
} from "../../../../shared/types/platform";
import { PLATFORM_PROMPT_FRAGMENTS } from "./platform";

function getVersionGuidance(platform: PlatformId): string {
  const window = PLATFORM_VERSION_WINDOWS[platform];
  const { from, to } = window.sampleUpgrade;
  return `Use ${window.product} versions whose minor is ${formatVersionRange(window)}, the range supported on ${PLATFORM_VERSION_CHECK.verifiedOn}. clusterContext.version and every upgradeHistory from/to must be MAJOR.MINOR.PATCH inside that range (for example ${from} -> ${to}); a scenario with any other version is rejected.`;
}

function getPlatformContextTemplate(platform: PlatformId): string {
  if (platform === "aks") {
    return `{
    "nodePoolNames": ["AKS node pool names"],
    "managedResourceGroupHint": "optional AKS managed resource group hint",
    "addonContext": ["optional AKS add-on context"]
  }`;
  }
  if (platform === "aro-hcp") {
    return `{
    "routeNames": ["optional guest-cluster route names"],
    "guestClusterName": "ARO HCP guest cluster name",
    "hostedControlPlaneNamespace": "provider-owned hosted control plane namespace",
    "controlPlaneBoundaryNotes": ["guest versus management-plane ownership"],
    "nodePoolNames": ["ARO HCP node pool names"]
  }`;
  }
  return `{
    "machineNames": ["OpenShift Machine API machine names"],
    "routeNames": ["optional OpenShift route names"],
    "clusterOperatorHints": ["optional OpenShift cluster operators"]
  }`;
}

/**
 * Easy OpenShift incidents are Machine API machine losses: the command
 * renderer (openshift-state-render.ts) models exactly this shape, so
 * `oc get machines|nodes|co`, the etcd pods and etcdctl agree with each other
 * and with the alerts instead of being improvised per command.
 */
function getMachineLossGuidance(platform: PlatformId, difficulty: string): string {
  if (platform !== "openshift" || difficulty !== "easy") return "";
  return `
Easy OpenShift scenarios MUST be a Machine API machine loss so that command output stays consistent:
- Pick one infra ID (the cluster name plus "-" and five random lowercase alphanumerics) and use it for every machine name.
- platformContext.machineNames lists the three control plane machines (<infraID>-master-0, -master-1, -master-2) and the failed machine if it is a worker (<infraID>-worker-<region><zone>-<five random chars>).
- Exactly one machine is in phase Failed, and its Azure VM no longer exists. Vary which one (a master or a worker). The cause must be one that replacing the Machine fixes, such as the VM deleted or lost in Azure; not an invalid VM size, a quota limit or a misconfigured MachineSet, which would recreate the same failure.
- clusterContext.alerts contains ONLY these alerts, naming the failed machine exactly as in machineNames: MachineWithNoRunningPhase with message "machine <name> is in phase: Failed"; MachineWithoutValidNode with message "machine <name> does not have valid node reference"; and, only when the failed machine is a master, etcdMembersDown with message 'etcd cluster "etcd": members are down (1).'.
- clusterContext.nodeCount is the total number of machines, between 5 and 10.
`;
}

export function buildScenarioGenerationPrompt(input: {
  platform: PlatformId;
  difficulty: "easy" | "medium" | "hard";
  currentDate: string;
  scenarioContext: string;
}): string {
  const { platform, difficulty, currentDate, scenarioContext } = input;
  const profile = PLATFORM_PROFILES[platform];
  const fragments = PLATFORM_PROMPT_FRAGMENTS[platform];
  const platformContextTemplate = getPlatformContextTemplate(platform);
  const versionGuidance = getVersionGuidance(platform);

  return `You are a scenario generator for the SRE Simulator.
Generate a realistic ${platform} incident scenario. Be concise.
The scenario should be appropriate for the "${difficulty}" difficulty level.

Platform profile:
- Label: ${profile.label}
- Primary CLI: ${profile.primaryCli}
- Guidance: ${fragments.scenarioGenerationGuidance}

Difficulty guidelines:
- easy: Single-component failures, obvious symptoms, fast first clues.
- medium: Networking, permissions, configuration drift, or multi-component interactions.
- hard: Deep obscure bugs, race conditions, distributed system failures, or cascading failures.

Platform guidance:
- ${fragments.docsReferences}
- ${fragments.commandGuidance}
- ${versionGuidance}
- Keep the scenario self-contained and repo-owned. Do not reference external authoring systems or internal-only tooling.
- The scenario MUST declare platform="${platform}" and difficulty="${difficulty}".${getMachineLossGuidance(platform, difficulty)}

IMPORTANT — timestamps: The current date/time is ${currentDate}. Generate realistic ISO 8601 timestamps — incident reportedTime should be within the past 1-7 days, while recentEvents and alert firingTimes should be more recent (minutes to hours ago) to feel like a live incident. Upgrade history timestamps can be older. Do NOT use placeholders or obviously fake dates.

IMPORTANT: Respond with ONLY valid JSON matching this exact structure (no markdown, no code fences):
{
  "id": "scenario_xxx",
  "platform": "${platform}",
  "title": "Short descriptive title",
  "difficulty": "${difficulty}",
  "description": "Brief description of what's wrong (for AI context, not shown to user directly)",
  "incidentTicket": {
    "id": "IcM-XXXXXX",
    "severity": "Sev1|Sev2|Sev3|Sev4",
    "title": "Customer-facing incident title",
    "description": "What the customer or monitoring reported",
    "customerImpact": "Description of impact",
    "reportedTime": "ISO 8601 timestamp within the past 1-7 days",
    "clusterName": "realistic-cluster-name",
    "region": "azure-region"
  },
  "clusterContext": {
    "name": "same-cluster-name",
    "version": "platform-appropriate version",
    "region": "same-azure-region",
    "nodeCount": number,
    "status": "current status",
    "recentEvents": ["array of recent cluster events with ISO timestamps"],
    "alerts": [{"name": "alert name", "severity": "critical|warning|info", "message": "alert message", "firingTime": "ISO timestamp"}],
    "upgradeHistory": [{"from": "version", "to": "version", "status": "completed|failed|in_progress", "timestamp": "ISO timestamp"}]
  },
  "platformContext": ${platformContextTemplate}
}

Reference incidents and alerts:
${scenarioContext}`;
}
