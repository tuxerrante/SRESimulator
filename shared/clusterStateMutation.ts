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
