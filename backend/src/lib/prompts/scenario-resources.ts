import type { Scenario } from "../../../../shared/types/game";

const MAX_IDENTIFIERS = 28;

/** Only text the player sees: resolved names are shown to them, so no `description`. */
function scenarioTextBlob(scenario: Scenario): string {
  return [
    scenario.title,
    scenario.incidentTicket.title,
    scenario.incidentTicket.description,
    scenario.incidentTicket.customerImpact,
    scenario.clusterContext.status,
    ...scenario.clusterContext.recentEvents,
    ...scenario.clusterContext.alerts.map((a) => `${a.name} ${a.message}`),
  ].join("\n");
}

function looksLikeKubeName(name: string): boolean {
  const t = name.trim();
  if (t.length < 2 || t.length > 240) return false;
  return /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(t);
}

/**
 * Pull node/machine-like identifiers from scenario text so prompts and the command
 * simulator can use concrete names instead of echoing `<placeholder>` tokens.
 */
export function extractResourceIdentifiers(scenario: Scenario): string[] {
  const text = scenarioTextBlob(scenario);
  const found = new Set<string>();
  for (const name of scenario.platformContext?.machineNames ?? []) {
    if (looksLikeKubeName(name)) found.add(name);
  }

  const patterns: RegExp[] = [
    /\bnode\/([a-zA-Z0-9][a-zA-Z0-9.-]*)\b/g,
    /\bmachine\/([a-zA-Z0-9][a-zA-Z0-9.-]*)\b/gi,
    /\b(?:Node|node)\s+([a-zA-Z0-9][a-zA-Z0-9.-]*)\b/g,
    /\b(?:Machine|machine)\s+([a-zA-Z0-9][a-zA-Z0-9.-]*)\b/g,
    /\b([a-z][a-z0-9]*-(?:master|worker|infra)[a-z0-9-]*)\b/gi,
  ];

  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const name = m[1];
      if (name && looksLikeKubeName(name)) found.add(name);
    }
  }

  const cluster = scenario.clusterContext.name;
  if (cluster && looksLikeKubeName(cluster)) {
    found.add(cluster);
  }

  // The bare-name pattern also matches the tail of a longer name
  // (`x7k2p-master-0` inside `ocp-prod-x7k2p-master-0`); keep only full names.
  const ids = [...found];
  return ids
    .filter((id) => !ids.some((other) => other !== id && other.endsWith(`-${id}`)))
    .slice(0, MAX_IDENTIFIERS);
}

/** Paragraph appended to command scenario context: newline, short guidance, then comma-separated identifiers; empty when none. */
export function formatResourceHintsForPrompt(scenario: Scenario): string {
  const ids = extractResourceIdentifiers(scenario);
  if (ids.length === 0) return "";
  return `\nNamed resources (from ticket/alerts/events — use these instead of angle-bracket placeholders): ${ids.join(", ")}`;
}

export function getResourceIdentifiersCsv(scenario: Scenario): string | null {
  const ids = extractResourceIdentifiers(scenario);
  return ids.length > 0 ? ids.join(", ") : null;
}

function compareResourceIdentifiers(a: string, b: string): number {
  const aMatch = a.match(/(\d+)(?!.*\d)/);
  const bMatch = b.match(/(\d+)(?!.*\d)/);

  if (aMatch && bMatch) {
    const aNum = parseInt(aMatch[1], 10);
    const bNum = parseInt(bMatch[1], 10);
    if (aNum !== bNum) return aNum - bNum;
  } else if (aMatch) {
    return -1;
  } else if (bMatch) {
    return 1;
  }

  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** Worker-like identifiers in deterministic order for positional placeholder resolution. */
function sortedWorkerLike(ids: string[]): string[] {
  return [...ids]
    .filter((id) => /worker/i.test(id))
    .sort(compareResourceIdentifiers);
}

function replaceAngleBracketPlaceholders(
  command: string,
  resolver: (full: string, inner: string) => string,
): string {
  if (!command.includes("<")) {
    return command;
  }

  let result = "";
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char !== "<") {
      result += char;
      continue;
    }

    const closing = command.indexOf(">", i + 1);
    if (closing === -1) {
      result += command.slice(i);
      break;
    }

    const full = command.slice(i, closing + 1);
    const inner = command.slice(i + 1, closing);
    if (inner.length === 0 || inner.includes("\n")) {
      result += full;
      i = closing;
      continue;
    }

    result += resolver(full, inner);
    i = closing;
  }

  return result;
}

/**
 * Best-effort resolution of `<...>` placeholders in a user command using scenario-derived
 * names so the model receives a concrete command string.
 */
const HARD_FAILURE = /\b(?:failed|fail|unreachable|not found|does not exist|NotFound)\b/i;
const SOFT_FAILURE = /(?:Degraded|NotReady)/;

/**
 * The scenario's declared machines, most clearly broken first, so a generic
 * remediation placeholder (`<machine-name>`, `<master>`, `<node-name>`) lands
 * on the failed resource and never on a healthy quorum member. A machine only
 * counts when an event or alert line naming it carries failure evidence;
 * hard failures (Failed, unreachable) outrank a Degraded or NotReady state.
 */
function rankByFailureEvidence(scenario: Scenario): string[] {
  const lines = [
    ...scenario.clusterContext.recentEvents,
    ...scenario.clusterContext.alerts.map((alert) => alert.message),
  ];
  const scored = (scenario.platformContext?.machineNames ?? [])
    .map((name) => ({
      name,
      score: lines
        .filter((line) => line.includes(name))
        .reduce(
          (best, line) =>
            Math.max(best, HARD_FAILURE.test(line) ? 3 : SOFT_FAILURE.test(line) ? 1 : 0),
          0,
        ),
    }))
    .filter((entry) => entry.score > 0);
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.name);
}

export function resolveAngleBracketPlaceholders(
  command: string,
  scenario: Scenario | null,
): string {
  if (!scenario || !command.includes("<")) return command;

  const ids = extractResourceIdentifiers(scenario);
  const cluster = scenario.clusterContext.name;
  const workers = sortedWorkerLike(ids);
  const masters = [...ids]
    .filter((id) => /master/i.test(id))
    .sort(compareResourceIdentifiers);
  const affected = rankByFailureEvidence(scenario);
  const affectedMasters = affected.filter((id) => /master/i.test(id));

  return replaceAngleBracketPlaceholders(command, (full, inner) => {
    // `_` is a word character, so `healthy_node` would slip past `\b` checks.
    const key = inner.trim().toLowerCase().replace(/_/g, "-");

    // An explicit identifier (`<master-0>`, a full Machine name) names its
    // target; resolve it as written before any role or failure ranking.
    const explicit = ids.find((id) => {
      const lower = id.toLowerCase();
      return lower === key || lower.endsWith(`-${key}`);
    });
    if (explicit) return explicit;

    if (
      /\b(?:healthy|surviving|good|working|running)\b/i.test(key) &&
      /node|machine|master|worker|control[- ]?plane|member/i.test(key)
    ) {
      // An explicit healthy target must never land on the broken member.
      const pool = /\bmaster\b|control[- ]?plane/i.test(key)
        ? masters
        : /worker/i.test(key)
          ? workers
          : [...workers, ...masters];
      return pool.find((id) => !affected.includes(id)) ?? full;
    }

    const workerNum = key.match(/worker\D*(\d+)/i);
    if (workerNum) {
      const idx = Math.max(0, parseInt(workerNum[1], 10) - 1);
      const picked = workers[idx] ?? workers[0];
      if (picked) return picked;
      if (cluster && looksLikeKubeName(cluster)) {
        return `${cluster}-worker-${workerNum[1]}`;
      }
      return `worker-${workerNum[1]}`;
    }

    if (/\bworker\b/i.test(key)) {
      return workers[0] ?? (cluster ? `${cluster}-worker-0` : full);
    }

    if (/\bmaster\b/i.test(key)) {
      return affectedMasters[0] ?? masters[0] ?? (cluster ? `${cluster}-master-0` : full);
    }

    if (/(^|[^a-z])machine([^a-z]|$)/i.test(key) && /worker/i.test(key)) {
      return workers[0] ?? (cluster ? `${cluster}-worker-0` : full);
    }

    if (/(machine|machine-name|machines)/i.test(key)) {
      return affected[0] ?? workers[0] ?? masters[0] ?? cluster ?? full;
    }

    if (/(node|node-name|hostname)/i.test(key)) {
      return affected[0] ?? workers[0] ?? masters[0] ?? cluster ?? full;
    }

    const bySubstring = key.length > 2
      ? ids
        .filter((id) => id.toLowerCase().includes(key))
        .sort((a, b) => a.length - b.length || compareResourceIdentifiers(a, b))[0]
      : undefined;
    if (bySubstring) return bySubstring;

    return full;
  });
}
