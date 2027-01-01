/**
 * Whether a terminal command line may have changed cluster state. The client
 * sends the answer for its whole session because the backend only sees a
 * sliding window of history; the backend applies the same check to that window.
 */

// Flags that take a separate value and so can precede the verb.
const VALUE_FLAGS = new Set([
  "-n", "--namespace", "-o", "--output", "-l", "--selector", "-c", "--container",
  "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server", "--token",
  "--as", "--as-group", "--request-timeout", "--certificate-authority",
  "--client-certificate", "--client-key", "--cache-dir", "--profile", "--kube-context",
]);

const MUTATING_VERBS = new Set([
  "delete", "patch", "edit", "apply", "replace", "scale", "create", "annotate",
  "label", "set", "cordon", "uncordon", "drain", "taint",
]);
const MUTATING_ROLLOUT = new Set(["restart", "undo", "pause", "resume"]);
// etcdctl subcommands that write, alone or with the action that follows them.
const ETCDCTL_WRITES = new Set(["put", "del", "txn", "defrag", "compaction", "move-leader"]);
const ETCDCTL_WRITE_ACTIONS = new Map([
  ["member", new Set(["add", "remove", "update", "promote"])],
  ["alarm", new Set(["disarm"])],
  ["snapshot", new Set(["restore"])],
  ["lease", new Set(["grant", "revoke"])],
]);
// etcdctl global flags that take a separate value.
const ETCDCTL_VALUE_FLAGS = new Set([
  "--endpoints", "-w", "--write-out", "--cacert", "--cert", "--key", "--user",
  "--password", "--dial-timeout", "--command-timeout", "--keepalive-time",
  "--keepalive-timeout", "--discovery-srv",
]);

/** The words after the `etcdctl` before `start` that are not options or option values. */
function etcdctlOperands(words: string[], start: number): string[] {
  const operands: string[] = [];
  for (let at = start; at < words.length; at++) {
    const word = words[at];
    if (word === "etcdctl") break;
    if (!word.startsWith("-")) operands.push(word);
    else if (ETCDCTL_VALUE_FLAGS.has(word)) at++;
  }
  return operands;
}

/** Whether a command run in a pod (`oc exec|rsh`) calls an etcdctl write, also inside `sh -c "..."`. */
function remoteEtcdWrite(remote: string): boolean {
  const words = remote.split(/[\s"';&|]+/).filter(Boolean);
  return words.some((word, index) => {
    if (word !== "etcdctl") return false;
    const [sub = "", action = ""] = etcdctlOperands(words, index + 1);
    return ETCDCTL_WRITES.has(sub) || (ETCDCTL_WRITE_ACTIONS.get(sub)?.has(action) ?? false);
  });
}

/**
 * Bounds on the mutations the client reports with each command: at most this
 * many, each at most this many characters. The client cuts a longer command to
 * one character past the limit, so the backend records it as unmodelled.
 */
export const MAX_REPORTED_MUTATIONS = 50;
export const MAX_MUTATION_COMMAND_CHARS = 500;

export function tokenize(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2"),
  );
}

/** Joins the lines a trailing backslash continues. */
const joinLines = (command: string): string => command.replace(/\\\r?\n/g, " ");

/** What precedes the command a loop, an `if` or `xargs [options]` runs. */
const RUNS = /^(?:(?:do|then|else)\s+)*(?:xargs\s+(?:-[InPLdsE]\s+\S+\s+|-\S+\s+)*)?/;

/**
 * The commands of a line: split on unquoted `|`, `;`, `&` and newlines, not on
 * a continued line, and without the loop or `xargs` that runs them.
 */
export function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote = "";
  for (const char of joinLines(command)) {
    if (quote) {
      if (char === quote) quote = "";
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "|" || char === ";" || char === "&" || char === "\n") {
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  segments.push(current);
  return segments.map((segment) => segment.trim().replace(RUNS, "")).filter(Boolean);
}

/** Index of the verb in `oc [global flags] <verb>`: value-taking flags consume the next token. */
export function verbIndex(tokens: string[]): number {
  let at = 1;
  while (tokens[at]?.startsWith("-")) at += VALUE_FLAGS.has(tokens[at]) ? 2 : 1;
  return at;
}

export function commandMutatesState(command: string): boolean {
  const line = joinLines(command);
  let readRemote = false;
  return shellSegments(line).some((segment) => {
    const tokens = tokenize(segment);
    if (tokens[0] !== "oc" && tokens[0] !== "kubectl") return false;
    const at = verbIndex(tokens);
    const verb = tokens[at];
    // A remote command may hold its own separators, so it is read to the end of
    // the line. That covers the ones after it: reading each again would take
    // seconds on a crafted line.
    if ((verb === "exec" || verb === "rsh") && !readRemote) {
      readRemote = true;
      if (remoteEtcdWrite(line.slice(line.indexOf(segment)))) return true;
    }
    if (verb === "adm") return MUTATING_VERBS.has(tokens[at + 1] ?? "");
    if (verb === "rollout") return MUTATING_ROLLOUT.has(tokens[at + 1] ?? "");
    return verb !== undefined && MUTATING_VERBS.has(verb);
  });
}
