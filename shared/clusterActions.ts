import { commandMutatesState, shellSegments, tokenize, verbIndex } from "./clusterStateMutation";

/**
 * Whether a terminal command acts on the incident, in the cluster, in Azure or
 * in a Helm release. The frontend scores with `actsOnCluster`, and the backend
 * tells the terminal's model which changes are in effect with `appliesChange`.
 */

// An Azure command changes something unless its verb is one of these, or it
// only sets up the CLI: the verbs that change are too many to list.
const AZ_READ =
  /^(?:show|list|get|check|query|test|wait|exists|download|export|validate|what|search|tail|logs|browse|result|kollect|kanalyze)(?:-|$)/;
const AZ_LOCAL_GROUPS = new Set([
  "account", "login", "logout", "extension", "config", "configure", "cloud", "find", "version", "upgrade", "bicep",
]);
/** The script of `az aks command invoke` or `az vm run-command invoke`: quoted parts, or the rest of the line. */
const AZ_SCRIPT = /\s(?:-c|--command|--scripts)[ =]\s*((?:"[^"]*"|'[^']*')(?:\s+(?:"[^"]*"|'[^']*'))*|[^"'].*)/;
const HELM_CHANGES = new Set(["install", "upgrade", "rollback", "uninstall", "delete"]);
const DRY_RUN = /\s--dry-run(?!=none)/;

/** What a node shell or a pod runs that only prints, when nothing is redirected. */
const REMOTE_READ = new RegExp(
  "^(?:" +
    [
      "(?:cat|ls|stat|head|tail|z?grep|egrep|wc|sort|uniq|cut|awk|jq|echo|df|du|free|uptime|ps|top|env|printenv|id|uname|exit)(?!\\S)",
      "(?:dig|nslookup|host|getent|nc|ping|traceroute|tracepath|ss|netstat|lsof|dmesg|findmnt|lsblk|openssl|hubble)(?!\\S)",
      "(?:date|hostname|mount)$",
      "journalctl(?!.*--(?:vacuum|rotate))",
      "systemctl (?:status|show|cat|is-|list-)",
      "crictl (?:ps|pods|images|info|stats|logs|inspect)",
      "sysctl (?!.*(?:-w|-p|--system|--load|=))",
      "ip (?:-\\S+ )*\\w+(?: (?:show|list|get)\\b|$)",
      "curl (?!(?:.*\\s)?(?:-\\w*X(?! ?[\"']?(?:GET|HEAD)\\b)|--request(?![ =][\"']?(?:GET|HEAD)\\b)|-(?!\\w*X)\\w*[dFT]\\b|--(?:data|json|form|upload)))",
      "pg_isready(?!\\S)",
      "wget (?=.*(?:-\\w*O ?-|--spider))(?!.*--(?:post|method|body))",
      "etcdctl (?:.* )?(?:(?:member|alarm) list|endpoint \\w+|snapshot (?:save|status)|get|version|check \\w+)\\b",
    ].join("|") +
    ")",
);
/** A redirect that writes no file worth the name. */
const HARMLESS_REDIRECT = /\d?>(?:&\d|\s*\/dev\/null)/g;
const QUOTED = /"[^"]*"|'[^']*'/g;
const REMOTE_PREFIX = /^(?:chroot \/host(?:\s+|$)|sudo\s+|timeout \S+\s+)+/;
const REMOTE_SHELL = /^(?:\/bin\/)?(?:ba)?sh(?:\s+-l)?$/;
const REMOTE_SCRIPT = /^(?:\/bin\/)?(?:ba)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/;

/** The commands of a line, without the redirects that write no file: their `&` would split it. */
const segmentsOf = (line: string): string[] => shellSegments(line.replace(HARMLESS_REDIRECT, ""));

function isRemoteRead(remote: string): boolean {
  const script = REMOTE_SCRIPT.exec(remote)?.[2];
  if (script !== undefined) return segmentsOf(script).every(isRemoteRead);
  if (/^(?:oc|kubectl|helm)\s/.test(remote)) return !actsOnCluster(remote);
  return !/[<>`]|\$\(/.test(remote.replace(QUOTED, "")) && REMOTE_READ.test(remote);
}

/** What `exec`, `rsh` or `debug` runs, "" for an interactive shell; undefined for another command. */
function remoteCommand(segment: string): string | undefined {
  const tokens = tokenize(segment);
  const verb = tokens[verbIndex(tokens)];
  if (verb !== "exec" && verb !== "rsh" && verb !== "debug") return undefined;
  const rest = segment.slice(segment.indexOf(` ${verb}`) + verb.length + 1).trim();
  const [, after] = /(?:^|\s)--(?:\s+([\s\S]*)|$)/.exec(rest) ?? [];
  // `rsh` needs no `--`: its command follows its options and the pod.
  const remote = after ?? (verb === "debug" ? "" : rest.replace(/^(?:(?:-[nc]|--namespace|--container)\s+\S+\s+|-\S+\s+)*\S+\s*/, ""));
  const command = remote.trim().replace(REMOTE_PREFIX, "").trim();
  return REMOTE_SHELL.test(command) ? "" : command;
}

function changesAzureOrHelm(segment: string): boolean {
  const tokens = tokenize(segment);
  if (tokens[0] === "helm") return HELM_CHANGES.has(tokens[verbIndex(tokens)] ?? "");
  if (tokens[0] !== "az" || tokens.includes("--help") || tokens.includes("-h")) return false;
  // `az <group> [<subgroup>] <verb> --options`: the verb is the last word before the options.
  const options = tokens.findIndex((token) => token.startsWith("-"));
  const words = tokens.slice(1, options === -1 ? undefined : options);
  const verb = words[words.length - 1];
  if (words[0] === "rest") return /\s(?:-m|--method)[ =](?!get\b)/i.test(segment);
  if (words.length < 2 || AZ_LOCAL_GROUPS.has(words[0])) return false;
  if (verb !== "invoke") return !AZ_READ.test(verb);
  const script = AZ_SCRIPT.exec(segment)?.[1] ?? "";
  const parts = script.match(QUOTED)?.map((part) => part.slice(1, -1)) ?? [script];
  return !parts.every((part) => segmentsOf(part).every(isRemoteRead));
}

/** The subcommands of `oc adm` that only print; the ones that change something are too many to list. */
const ADM_READ = new RegExp(
  "^(?:" +
    [
      "$|top|node-logs|inspect|must-gather|release|wait-for|node-image monitor|policy (?:who-can|scc-)",
      "upgrade\\b(?!.*(?:--(?:to|clear|allow)|\\schannel\\b))",
      // Without --confirm these print what they would do.
      "(?:prune|groups (?:sync|prune))\\b(?!.*--confirm)",
    ].join("|") +
    ")",
);

/** An output that starts like an error: the command route reports exit code 0 for a model's answer, also for this one. */
export const FAILED_OUTPUT = /^(?:error\b|the \S+ .* is invalid)/im;

/** Verbs that change the cluster, apart from the ones that `commandMutatesState` lists for the replay. */
const OTHER_CHANGES = new Set([
  "expose", "autoscale", "tag", "import-image",
]);
const GROUP_CHANGES = new Map([
  ["certificate", /^(?:approve|deny)$/],
  ["policy", /^(?:add|remove)-/],
  ["rollout", /^(?:restart|undo|pause|resume|latest|retry|cancel)$/],
  ["secrets", /^(?:link|unlink)$/],
]);

/** A change through an admin verb or another one that `commandMutatesState` does not list. */
function changesOtherwise(segment: string): boolean {
  const tokens = tokenize(segment);
  if (tokens[0] !== "oc" && tokens[0] !== "kubectl") return false;
  if (tokens.includes("--help") || tokens.includes("-h")) return false;
  const words = tokens.slice(verbIndex(tokens));
  if (OTHER_CHANGES.has(words[0])) return true;
  // Flags may also stand between `adm` or a group and its subcommand.
  const sub = words.slice(verbIndex(words));
  return words[0] === "adm" ? !ADM_READ.test(sub.join(" ")) : (GROUP_CHANGES.get(words[0])?.test(sub[0] ?? "") ?? false);
}

/**
 * Whether a command applies a change to the cluster, to Azure or to a Helm
 * release. Unlike `commandMutatesState`, which decides what the backend
 * replays, it leaves out a dry run.
 */
export function appliesChange(command: string): boolean {
  return shellSegments(command).some(
    (segment) =>
      !DRY_RUN.test(segment) &&
      (commandMutatesState(segment) || changesOtherwise(segment) || changesAzureOrHelm(segment)),
  );
}

/**
 * Whether a command acts on the incident: one that applies a change, or one
 * run through a node shell or a pod, unless it is known to only read. Narrower
 * than "not a known read", which also takes in watches, redirects and unknown
 * verbs.
 */
export function actsOnCluster(command: string): boolean {
  if (appliesChange(command)) return true;
  const segments = segmentsOf(command);
  let inShell = false;
  return segments.some((segment) => {
    // The lines after an interactive shell are typed into it. Each is read once:
    // the client sends these commands, and a crafted one must not hold the server.
    if (inShell) {
      const typed = segment.replace(REMOTE_PREFIX, "").trim();
      return typed !== "" && !REMOTE_SHELL.test(typed) && !isRemoteRead(typed);
    }
    const tokens = tokenize(segment);
    if (tokens[0] !== "oc" && tokens[0] !== "kubectl") return false;
    const remote = remoteCommand(segment);
    inShell = remote === "";
    return !!remote && !isRemoteRead(remote);
  });
}
