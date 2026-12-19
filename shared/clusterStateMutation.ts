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
  "--client-certificate", "--client-key", "--cache-dir", "--profile",
]);

const MUTATING_VERBS = new Set([
  "delete", "patch", "edit", "apply", "replace", "scale", "create", "annotate",
  "label", "set", "cordon", "uncordon", "drain", "taint",
]);
const MUTATING_ROLLOUT = new Set(["restart", "undo", "pause", "resume"]);
// etcdctl subcommands that write, alone or with the action that follows them.
const ETCDCTL_WRITES = new Set(["put", "del", "defrag", "compaction", "move-leader"]);
const ETCDCTL_WRITE_ACTIONS: Record<string, Set<string>> = {
  member: new Set(["add", "remove", "update", "promote"]),
  alarm: new Set(["disarm"]),
  snapshot: new Set(["restore"]),
  lease: new Set(["grant", "revoke"]),
};

/** Whether a command run in a pod (`oc exec|rsh`) calls an etcdctl write, also inside `sh -c "..."`. */
function remoteEtcdWrite(remote: string): boolean {
  const words = remote.split(/[\s"';&|]+/).filter(Boolean);
  return words.some((word, index) => {
    if (word !== "etcdctl") return false;
    const [sub, action] = words.slice(index + 1).filter((next) => !next.startsWith("-"));
    return ETCDCTL_WRITES.has(sub ?? "") || (ETCDCTL_WRITE_ACTIONS[sub ?? ""]?.has(action ?? "") ?? false);
  });
}

function tokenize(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2"),
  );
}

/** Splits on unquoted `|`, `;`, `&` and newlines. */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote = "";
  for (const char of command) {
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
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

/** Index of the verb in `oc [global flags] <verb>`: value-taking flags consume the next token. */
export function verbIndex(tokens: string[]): number {
  let at = 1;
  while (tokens[at]?.startsWith("-")) at += VALUE_FLAGS.has(tokens[at]) ? 2 : 1;
  return at;
}

export function commandMutatesState(command: string): boolean {
  const tokens = tokenize(command.trim());
  const verb = tokens[0] === "oc" || tokens[0] === "kubectl" ? tokens[verbIndex(tokens)] : undefined;
  // The remote command may hold its own separators, so it is read whole.
  if ((verb === "exec" || verb === "rsh") && remoteEtcdWrite(command)) return true;
  return shellSegments(command).some((segment) => {
    const tokens = tokenize(segment);
    if (tokens[0] !== "oc" && tokens[0] !== "kubectl") return false;
    const at = verbIndex(tokens);
    const verb = tokens[at];
    if (verb === "adm") return MUTATING_VERBS.has(tokens[at + 1] ?? "");
    if (verb === "rollout") return MUTATING_ROLLOUT.has(tokens[at + 1] ?? "");
    return verb !== undefined && MUTATING_VERBS.has(verb);
  });
}
