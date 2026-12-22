import { commandMutatesState } from "@shared/clusterStateMutation";
import type { CompatibleCommandType } from "@shared/types/platform";
import type { TerminalEntry } from "@shared/types/terminal";

/** `oc`/`kubectl` verbs that only read. */
const READ_VERBS = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "whoami",
  "version",
]);

/** Text filters a read may be piped into. */
const READ_FILTERS = new Set(["grep", "egrep", "head", "tail", "wc", "sort", "uniq", "jq", "cut", "column"]);

/** Global flags that take their value as the next word. */
const VALUE_FLAGS = new Set(["-n", "--namespace", "--context", "--cluster", "--kubeconfig", "--user", "--as"]);

/** Flags that keep a read running, so its answer changes as it streams. */
const STREAMING_FLAG = /^(-w|-f|--watch(-only)?(=.*)?|--follow(=.*)?)$/;

function isReadSegment(segment: string, piped: boolean): boolean {
  const words = segment.trim().split(/\s+/);
  const [binary] = words;
  if (piped && READ_FILTERS.has(binary)) return true;
  if (binary !== "oc" && binary !== "kubectl") return false;
  let at = 1;
  while (at < words.length && words[at].startsWith("-")) {
    at += VALUE_FLAGS.has(words[at]) ? 2 : 1;
  }
  return READ_VERBS.has(words[at]) && !words.some((word) => STREAMING_FLAG.test(word));
}

/**
 * Whether a command is known to only read, so repeating its earlier answer is
 * safe. Anything not on the allowlist (`debug`, `exec`, `rsh`, `adm`, an
 * unknown verb, a redirect, a substitution, a chain into a non-read) may have
 * changed something. Deliberately separate from `commandMutatesState`, which
 * reports changes to the backend and can afford to miss some.
 */
export function isKnownRead(command: string, type: CompatibleCommandType): boolean {
  if (type === "kql" || type === "geneva") return true;
  if (/[<>`]|\$\(/.test(command)) return false;
  const chained = command.split(/&&|\|\||;/);
  return chained.every((part) =>
    part.split("|").every((segment, index) => isReadSegment(segment, index > 0)),
  );
}

/**
 * The commands a game is charged for, the one count behind the efficiency
 * penalty and the resolution bonus. A refused command never ran and costs
 * nothing; repeating a command the player already ran is free, since polling
 * Machines and Nodes until a replacement is Running means running the same
 * read again; a state-changing command counts every time it runs.
 */
export function chargedCommands(entries: readonly TerminalEntry[]): number {
  const reads = new Set<string>();
  let charged = 0;
  for (const entry of entries) {
    if (entry.mode === "refused") continue;
    const key = `${entry.type} ${entry.command.trim()}`;
    if (commandMutatesState(entry.command) || !reads.has(key)) charged++;
    reads.add(key);
  }
  return charged;
}

// Fixes often run through a node shell or an admin verb, which the mutation
// report does not track; `oc adm top` only reads.
const ACTION_VERB = /^\s*(?:oc|kubectl)\s(?:.*\s)?(?:debug|exec|rsh|adm)\s/;
const ADM_TOP = /^\s*(?:oc|kubectl)\s(?:.*\s)?adm\s+top\b/;

/**
 * Whether a command acts on the cluster: one that changes state, or one run
 * through a node shell or an admin verb. Narrower than "not a known read",
 * which also takes in watches, redirects and unknown verbs.
 */
export function actsOnCluster(command: string): boolean {
  return commandMutatesState(command) || (ACTION_VERB.test(command) && !ADM_TOP.test(command));
}
