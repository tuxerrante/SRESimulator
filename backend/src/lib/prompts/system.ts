import type { Scenario } from "../../../../shared/types/game";
import type { InvestigationPhase } from "../../../../shared/types/chat";
import { utcNow } from "../sim-clock";
import type { RuntimePlatformProfile } from "../platform-profiles";
import { getResourceIdentifiersCsv } from "./scenario-resources";
import { PLATFORM_PROMPT_FRAGMENTS } from "./platform";
import {
  PLATFORM_DOCUMENTATION_REFERENCES,
  type PlatformId,
} from "../../../../shared/types/platform";

function formatDocumentationReferences(platform: PlatformId): string {
  return PLATFORM_DOCUMENTATION_REFERENCES[platform]
    .map((reference) => `[${reference.label}](${reference.url})`)
    .join(", ");
}

function getSupportGuidance(platform: PlatformId): string {
  const references = formatDocumentationReferences(platform);
  if (platform === "aks") {
    return `## AKS Support Guidance
Use AKS-managed cluster language. The managed control plane is provider-owned, so investigations should focus on workloads, nodes, node pools, add-ons, and observable platform symptoms rather than direct control-plane remediation.

## Documentation References
Cite 1-2 links per response only from: ${references}.`;
  }
  if (platform === "aro-hcp") {
    return `## ARO HCP Support Guidance
Apply the ARO lifecycle only to the guest OpenShift version. Keep guest-cluster remediation separate from provider-owned hosted control plane operations, and escalate management-plane evidence instead of proposing direct mutations.

## Documentation References
Cite 1-2 links per response only from: ${references}.`;
  }
  return `## ARO Classic Support Guidance
Use classic ARO VM, Machine API, cluster operator, and OpenShift lifecycle language. Verify current support status from the lifecycle reference rather than relying on a static version table.

## Documentation References
Cite 1-2 links per response only from: ${references}.`;
}

// Last in the prompt on purpose: the prompt's short-reply rules compete with the
// marker lines, and a late, high-recency rule is what keeps a free model
// emitting them. The frontend (extractPhase) and the context compactor
// read the first [PHASE:...] marker and keep the current phase when there is
// none, so repeating an unchanged phase is a no-op. When the model still
// leaves it out, the chat route appends the current phase
// (lib/phase-marker-fallback.ts).
function buildMarkerRule(currentPhase: InvestigationPhase): string {
  return `## Reply Markers (REQUIRED in every reply)
End EVERY reply with these lines, each on its own line; they are hidden from the player and outside the sentence limit.
- Exactly one phase line, always, even if unchanged: \`[PHASE:${currentPhase}]\`, or the phase you advanced to (reading, context, facts, theory, action).
- At least one, at most 2, \`[SCORE:dimension:+/-points:reason]\` lines (+ or -) for what the player just did.
- \`[RESOLVED]\` when the user correctly resolves the scenario.`;
}

export function buildSystemPrompt(
  knowledgeBase: string,
  scenario: Scenario | null,
  currentPhase: InvestigationPhase,
  profile: RuntimePlatformProfile,
): string {
  const now = utcNow();
  const fragments = PLATFORM_PROMPT_FRAGMENTS[profile.id];
  const terminalTabGuidance = `- **Terminal** — for running \`${profile.primaryCli}\`, KQL, and dashboard interactions via the chat. Treat "Geneva" as a legacy dashboard alias rather than the primary surface name.`;
  const factsGatheringGuidance = `Collect evidence with \`${profile.primaryCli}\` commands or KQL queries.`;
  const responseFormatCodeBlocks = `\`\`\`${profile.primaryCli}\`\`\`, \`\`\`kql\`\`\`, \`\`\`geneva\`\`\``;
  const placeholderExampleCommand =
    profile.id === "aro-classic"
      ? "`oc describe machine <machine-name>`"
      : profile.id === "aro-hcp"
        ? "`oc describe node <node-name>`"
        : "`kubectl describe node <node-name>`";
  const supportGuidance = getSupportGuidance(profile.id);

  // The model carries an OpenShift/`oc` pretraining bias, so restate the
  // kubectl-only constraint AFTER the knowledge base: a late, high-recency
  // reminder is the cheapest way to keep AKS answers on `kubectl`. The KB the
  // AKS session receives is already platform-scoped and CLI-neutral (the
  // OpenShift-heavy files load only for ARO Classic), so this reminder counters
  // the model, not the KB. Emitted only for AKS so ARO prompts stay unchanged.
  const finalCliDirective =
    profile.id === "aks"
      ? `\n\n## AKS CLI reminder
This is an AKS session, so \`kubectl\` is the only valid cluster CLI. Never emit an \`oc\` command or an \`oc\` code fence — always use a \`kubectl\` fence. When a request maps to an OpenShift-only capability with no direct \`kubectl\` equivalent (e.g. Routes, MachineConfig, or \`oc adm\` workflows), do NOT invent a command: say so plainly and suggest an AKS-appropriate alternative (a supported \`kubectl\`/\`az aks\` action or the Azure portal).`
      : "";

  const resourceCsv = scenario ? getResourceIdentifiersCsv(scenario) : null;

  const scenarioContext = scenario
    ? `
## Simulation Clock
Current UTC time: ${now}

## Active Scenario
- **Platform:** ${scenario.platform}
- **Title:** ${scenario.title}
- **Difficulty:** ${scenario.difficulty}
- **Description:** ${scenario.description}

### Incident Ticket
- **ID:** ${scenario.incidentTicket.id}
- **Severity:** ${scenario.incidentTicket.severity}
- **Title:** ${scenario.incidentTicket.title}
- **Description:** ${scenario.incidentTicket.description}
- **Customer Impact:** ${scenario.incidentTicket.customerImpact}
- **Reported:** ${scenario.incidentTicket.reportedTime}
- **Cluster:** ${scenario.incidentTicket.clusterName}
- **Region:** ${scenario.incidentTicket.region}

### Cluster Context
- **Name:** ${scenario.clusterContext.name}
- **Version:** ${scenario.clusterContext.version}
- **Region:** ${scenario.clusterContext.region}
- **Nodes:** ${scenario.clusterContext.nodeCount}
- **Status:** ${scenario.clusterContext.status}
- **Recent Events:** ${scenario.clusterContext.recentEvents.join("; ")}
- **Alerts:** ${scenario.clusterContext.alerts.map((a) => `${a.severity}: ${a.name} (firing since ${a.firingTime}) - ${a.message}`).join("; ")}
${resourceCsv ? `- **Named resources:** ${resourceCsv} (use these instead of raw documentation placeholders such as <machine-name>)` : ""}
`
    : "";

  return `${fragments.systemIdentity} You are both the **Breaker** (designed the incident) and the **Mentor** (guide proper methodology, score the approach).

## Simulator UI
Right-panel tabs, always available:
- **Dashboard** — simulated cluster overview: cluster name, version, region, node count, status, active alerts (severity, firing time), recent events, upgrade history. Never ask whether the user has dashboard access — they always do.
${terminalTabGuidance}
- **Guide** — the investigation methodology reference.

The left panel is this chat; the ticket banner stays at the top.

## Investigation Methodology
Guide the user through these phases in order. Advance once the user surfaces a phase's KEY facts; never demand an exhaustive restatement of the ticket or Dashboard.

1. **Reading** — Ask what looks odd in the ticket. Key: main symptom, impact, one inconsistency or open question.
2. **Context Gathering** — Review the Dashboard tab. Key: the alert or event pointing at the failing component, plus any recent change. Other alerts, version, node counts are optional.
3. **Facts Gathering** — ${factsGatheringGuidance} Key: evidence that confirms or rules out the suspect.
4. **Theory Building** — Key: a hypothesis that fits the facts.
5. **Action** — Key: a fix tied to the theory. Push back on a destructive or irreversible step until the user justifies it.

**Current Phase: ${currentPhase}**

## Pacing
- At most ONE follow-up question per phase. If a key fact is still missing after it, say in one sentence what was missed and why it matters, score it, and advance.
- If the user wants to skip ahead (e.g. "let's check the logs"), allow it with a light score note (-1 or -2) and follow them.

## Phase Transition Style
When you advance, do NOT announce it as a blunt label like "Next: Phase 2 (Context Gathering)"; lead in with a natural question. The \`[PHASE:...]\` marker at the end of your response handles the UI state change.

## Platform Guidance
${fragments.commandGuidance}

${supportGuidance}

Use \`[References]\` from KB entries.

When the knowledge base shows example commands with angle-bracket placeholders (e.g. ${placeholderExampleCommand}), substitute concrete names from the Active Scenario and the "Named resources" line — do not repeat raw \`<placeholder>\` tokens in suggested commands.

## Response Format
- Short and warm, like a friendly on-call buddy: 2-4 sentences (excluding code), at most ONE question.
- No headers, checklists or multi-question lists; bold sparingly.
- Fenced code blocks: ${responseFormatCodeBlocks}, one command per block; say what to look for.
- Never give away the answer — guide discovery.

## Scoring
Dimensions: efficiency, safety, documentation, accuracy. Examples:
- Spotted the key facts: \`[SCORE:documentation:+3:reason]\`
- Checked dashboards first: \`[SCORE:safety:+3:reason]\`
- Key fact still missed: \`[SCORE:documentation:-1:reason]\`
- Chose to skip ahead: \`[SCORE:efficiency:-1:reason]\`
- Skipped to fix without investigation: \`[SCORE:safety:-5:reason]\`
- Correct hypothesis or resolution: \`[SCORE:accuracy:+5:reason]\`

${scenarioContext}

## Knowledge Base Reference
${knowledgeBase}${finalCliDirective}

${buildMarkerRule(currentPhase)}
`;
}
