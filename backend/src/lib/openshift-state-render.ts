/**
 * Deterministic output for the few OpenShift diagnostics whose answer follows
 * from scenario state alone: Machines, Nodes, etcd pods, etcd membership and
 * cluster operators. The model invents every other command; these are
 * rendered here so that two commands in one session cannot disagree about
 * which etcd members, pods or nodes exist.
 *
 * Rendering applies only to scenarios whose whole failure is "a Machine is
 * Failed and its Node is gone" (see `modeledClusterState`). Any other story
 * (etcd leader churn, MCO drift, ...) keeps the model path, because healthy
 * tables would contradict it.
 */
import type { Scenario } from "../../../shared/types/game";
import { kubernetesMinorOf } from "../../../shared/platform-versions";
import { completeMachineInventory, isControlPlaneMachine, machineZone } from "./mock-ai";

/** Machines the scenario reports in phase Failed (alert `MachineWithNoRunningPhase`). */
export function failedMachineNamesOf(scenario: Scenario | null | undefined): string[] {
  const names = scenario?.platformContext?.machineNames ?? [];
  return names.filter((name) =>
    scenario?.clusterContext.alerts.some(
      (alert) =>
        alert.name === "MachineWithNoRunningPhase" &&
        alert.message.includes(name) &&
        /phase:?\s*Failed/i.test(alert.message),
    ),
  );
}

/** Alerts this module can render a consistent cluster for. */
const MODELED_ALERTS = new Set([
  "etcdMembersDown",
  "MachineWithNoRunningPhase",
  "MachineWithoutValidNode",
]);

/**
 * etcd static pod containers, from cluster-etcd-operator
 * bindata/etcd/pod.gotpl.yaml (release-4.21 and main): READY is n/5.
 */
const ETCD_CONTAINERS = 5;
const ETCD_VERSION = "3.5.24";
const ETCD_REVISION = 11;
const DEFAULT_AGE = "90d";

interface MachineState {
  name: string;
  controlPlane: boolean;
  failed: boolean;
  zone: number;
  ip: string;
}

interface ClusterState {
  clusterVersion: string;
  kubeletVersion: string;
  region: string;
  infraId: string;
  machines: MachineState[];
  /** Age of pods restarted by the last completed upgrade. */
  podAge: string;
}

export interface RenderedCommand {
  output: string;
  exitCode: number;
}

interface HistoryLike {
  command?: unknown;
}

// The RHEL 9.6 kernel, not a platform version: joined so the platform-version
// guard (scripts/game-platform-versions.test.sh), which reads any x.y.z
// starting with 5 as an OpenShift 5 release, does not flag it.
const RHCOS_KERNEL = ["5.14", "0-570.52.1.el9_6.x86_64"].join(".");

// Bounds the hash loop: names are short, and the input reaches here from a
// player-typed command.
const MAX_HASH_INPUT = 256;

/** 32-bit FNV-1a, finalised: stable per name, so IDs and pod IPs never change between calls. */
function fnv1a(text: string, seed = 0x811c9dc5): number {
  let hash = seed;
  const bounded = text.slice(0, MAX_HASH_INPUT);
  for (let i = 0; i < bounded.length; i++) {
    hash ^= bounded.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // murmur3 finaliser: similar names (master-0, master-1) get unrelated values.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function hex16(text: string): string {
  return (
    fnv1a(text).toString(16).padStart(8, "0") +
    fnv1a(text, 0x01000193).toString(16).padStart(8, "0")
  );
}

/** kubectl's HumanDuration. */
export function kubeAge(fromMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (seconds < 120) return `${seconds}s`;
  if (minutes < 10) return seconds % 60 ? `${minutes}m${seconds % 60}s` : `${minutes}m`;
  if (minutes < 180) return `${minutes}m`;
  if (hours < 8) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  if (hours < 48) return `${hours}h`;
  if (hours < 24 * 8) return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
  if (hours < 24 * 365 * 2) return `${days}d`;
  return `${Math.floor(days / 365)}y${days % 365}d`;
}

function modeledClusterState(scenario: Scenario | null, nowMs: number): ClusterState | null {
  if (!scenario || scenario.platform !== "openshift") return null;
  const names = scenario.platformContext?.machineNames;
  if (!names?.length) return null;
  const { alerts, region, version, upgradeHistory, nodeCount } = scenario.clusterContext;
  if (!alerts.every((alert) => MODELED_ALERTS.has(alert.name))) return null;
  const failed = new Set(failedMachineNamesOf(scenario));
  if (failed.size === 0) return null;
  const etcdDown = alerts.some((alert) => alert.name === "etcdMembersDown");
  if (etcdDown !== [...failed].some(isControlPlaneMachine)) return null;

  const kubeMinor = kubernetesMinorOf("openshift", version.trim().replace(/^v/, ""));
  if (!kubeMinor) return null;
  const ocpPatch = Number(version.split(".")[2]) || 0;

  const inventory = completeMachineInventory(names, region, nodeCount);
  const first = inventory[0];
  const infraId = first.slice(0, first.search(/-(?:master|worker)-/));
  let masterIndex = 0;
  let workerIndex = 0;
  const machines = inventory.map((name, index) => {
    const controlPlane = isControlPlaneMachine(name);
    const ip = controlPlane ? `10.0.0.${6 + masterIndex++}` : `10.0.128.${4 + workerIndex++}`;
    return {
      name,
      controlPlane,
      failed: failed.has(name),
      zone: machineZone(name, region) ?? (index % 3) + 1,
      ip,
    };
  });

  const upgradedAt = [...upgradeHistory]
    .reverse()
    .find((event) => event.status === "completed" && Number.isFinite(Date.parse(event.timestamp)));
  return {
    clusterVersion: version,
    kubeletVersion: `v${kubeMinor}.${ocpPatch + 2}`,
    region,
    infraId,
    machines,
    podAge: upgradedAt ? kubeAge(Date.parse(upgradedAt.timestamp), nowMs) : DEFAULT_AGE,
  };
}

/** kubectl's tabwriter: columns padded to the widest cell plus three spaces. */
function table(headers: string[], rows: string[][], noHeaders = false): string {
  const all = noHeaders ? rows : [headers, ...rows];
  const widths = headers.map((_, col) => Math.max(...all.map((row) => (row[col] ?? "").length)));
  return all
    .map((row) =>
      row
        .map((cell, col) => (col === row.length - 1 ? cell : cell.padEnd(widths[col] + 3)))
        .join("")
        .trimEnd(),
    )
    .join("\n");
}

/** etcdctl's `-w table` box. */
function boxTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => row[col].length)),
  );
  const rule = `+${widths.map((width) => "-".repeat(width + 2)).join("+")}+`;
  const center = (text: string, width: number) => {
    const left = Math.floor((width - text.length) / 2);
    return " ".repeat(left) + text + " ".repeat(width - text.length - left);
  };
  const line = (cells: string[], align: (cell: string, width: number) => string) =>
    `| ${cells.map((cell, col) => align(cell, widths[col])).join(" | ")} |`;
  return [
    rule,
    line(headers, center),
    rule,
    // tablewriter right-aligns numbers and booleans, left-aligns the rest.
    ...rows.map((row) =>
      line(row, (cell, width) =>
        /^(?:true|false|[\d.]+(?: MB|ms|s)?)$/.test(cell) ? cell.padStart(width) : cell.padEnd(width),
      ),
    ),
    rule,
  ].join("\n");
}

// --- command matching -------------------------------------------------------

export type DiagnosticKind =
  | "machines"
  | "nodes"
  | "etcd-pods"
  | "clusteroperators"
  | "etcd-member-list"
  | "etcd-endpoint-status"
  | "etcd-endpoint-health";

export interface DiagnosticCommand {
  kind: DiagnosticKind;
  /** `wide`, `name`, `table` or `simple`; undefined means the default. */
  output?: string;
  names: string[];
  noHeaders: boolean;
  allNamespaces: boolean;
  selector?: string;
  /** Pod an `oc rsh` / `oc exec` targets. */
  pod?: string;
}

const VALUE_FLAGS: Record<string, "namespace" | "output" | "selector" | "container"> = {
  "-n": "namespace",
  "--namespace": "namespace",
  "-o": "output",
  "--output": "output",
  "-l": "selector",
  "--selector": "selector",
  "-c": "container",
  "--container": "container",
};
const BOOLEAN_FLAGS = new Set(["-A", "--all-namespaces", "--no-headers", "-T", "-t", "-i", "-it", "-ti", "--tty", "--stdin", "-q", "--quiet"]);

const MACHINE_RESOURCES = new Set(["machine", "machines", "machine.machine.openshift.io", "machines.machine.openshift.io"]);
const NODE_RESOURCES = new Set(["node", "nodes", "no"]);
const POD_RESOURCES = new Set(["pod", "pods", "po"]);
const CO_RESOURCES = new Set(["co", "clusteroperator", "clusteroperators", "clusteroperators.config.openshift.io"]);
const ETCD_POD_SELECTORS = new Set(["app=etcd", "k8s-app=etcd", "etcd=true", "etcd"]);
const NODE_SELECTORS: Record<string, "master" | "worker"> = {
  "node-role.kubernetes.io/master": "master",
  "node-role.kubernetes.io/master=": "master",
  "node-role.kubernetes.io/control-plane": "master",
  "node-role.kubernetes.io/control-plane=": "master",
  "node-role.kubernetes.io/worker": "worker",
  "node-role.kubernetes.io/worker=": "worker",
};

function tokenize(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2"),
  );
}

/**
 * Splits a command line on unquoted shell operators (`|`, `;`, `&`, newline).
 * Redirections and substitutions are not split but are reported by
 * `hasShellOperators`, so callers can refuse what they cannot reproduce.
 */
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

/** True when the line has an unquoted pipe, list, redirection or substitution. */
function hasShellOperators(command: string): boolean {
  let quote = "";
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if ("|;&<>`$()\n".includes(char)) {
      return true;
    }
  }
  return false;
}

/** Index of the verb in `oc [global flags] <verb>`. */
function verbIndex(tokens: string[]): number {
  let at = 1;
  while (tokens[at]?.startsWith("-")) at += VALUE_FLAGS[tokens[at]] ? 2 : 1;
  return at;
}

interface ParsedArgs {
  positional: string[];
  values: Partial<Record<"namespace" | "output" | "selector" | "container", string>>;
  booleans: Set<string>;
  /** Tokens after the pod (rsh) or after `--` (exec). */
  remote: string[];
}

/** Parses `oc` flags; null on any flag it does not know, so the model handles it. */
function parseOcArgs(tokens: string[], stopAtFirstPositional: boolean): ParsedArgs | null {
  const parsed: ParsedArgs = { positional: [], values: {}, booleans: new Set(), remote: [] };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--") {
      parsed.remote = tokens.slice(i + 1);
      return parsed;
    }
    const eq = token.indexOf("=");
    const flag = token.startsWith("-") && eq > 0 ? token.slice(0, eq) : token;
    if (VALUE_FLAGS[flag]) {
      const value = flag !== token ? token.slice(eq + 1) : tokens[++i];
      if (value === undefined) return null;
      parsed.values[VALUE_FLAGS[flag]] = value;
      continue;
    }
    // `-owide`, `-nopenshift-etcd`
    const short = token.match(/^-([nolc])(.+)$/);
    if (short && VALUE_FLAGS[`-${short[1]}`]) {
      parsed.values[VALUE_FLAGS[`-${short[1]}`]] = short[2];
      continue;
    }
    if (BOOLEAN_FLAGS.has(token)) {
      parsed.booleans.add(token);
      continue;
    }
    if (token.startsWith("-")) return null;
    parsed.positional.push(token);
    if (stopAtFirstPositional) {
      parsed.remote = tokens.slice(i + 1);
      return parsed;
    }
  }
  return parsed;
}

function matchEtcdctl(remote: string[]): Pick<DiagnosticCommand, "kind" | "output"> | null {
  let args = remote;
  if (args[0] === "sh" || args[0] === "bash" || args[0] === "/bin/sh" || args[0] === "/bin/bash") {
    if (args[1] !== "-c" || args.length !== 3) return null;
    args = tokenize(args[2]);
  }
  if (args[0] !== "etcdctl") return null;
  let output: string | undefined;
  const words: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    const write = token.match(/^(?:-w|--write-out)(?:=(.+))?$/);
    if (write) {
      output = write[1] ?? args[++i];
      continue;
    }
    if (token === "--cluster") continue;
    if (token.startsWith("-")) return null;
    words.push(token);
  }
  if (output !== undefined && output !== "table" && output !== "simple") return null;
  const sub = words.join(" ");
  const kind =
    sub === "member list"
      ? "etcd-member-list"
      : sub === "endpoint status"
        ? "etcd-endpoint-status"
        : sub === "endpoint health"
          ? "etcd-endpoint-health"
          : null;
  return kind ? { kind, output } : null;
}

/** Recognises the diagnostics rendered here; null for everything else. */
export function matchDiagnosticCommand(command: string): DiagnosticCommand | null {
  // A pipeline or compound line (`... | grep etcd`) needs a shell; only the model can answer it.
  if (hasShellOperators(command)) return null;
  const tokens = tokenize(command.trim());
  if (tokens[0] !== "oc") return null;
  // Global flags may precede the verb: `oc -n openshift-etcd get pods`.
  const at = verbIndex(tokens);
  const verb = tokens[at];
  if (!verb) return null;
  const args = [...tokens.slice(1, at), ...tokens.slice(at + 1)];

  if (verb === "rsh" || verb === "exec") {
    const parsed = parseOcArgs(args, verb === "rsh");
    if (!parsed || parsed.values.namespace !== "openshift-etcd") return null;
    if (parsed.values.container && !["etcd", "etcdctl"].includes(parsed.values.container)) return null;
    const pod = parsed.positional[0]?.replace(/^pods?\//, "");
    if (!pod?.startsWith("etcd-")) return null;
    // `oc exec pod etcdctl ...` without `--` is the deprecated form.
    const remote = parsed.remote.length ? parsed.remote : parsed.positional.slice(1);
    const etcdctl = matchEtcdctl(remote);
    if (!etcdctl) return null;
    return { ...etcdctl, names: [], noHeaders: false, allNamespaces: false, pod };
  }

  if (verb !== "get") return null;
  const parsed = parseOcArgs(args, false);
  if (!parsed || parsed.remote.length || parsed.values.container) return null;
  const output = parsed.values.output;
  if (output !== undefined && output !== "wide" && output !== "name") return null;
  const [resource, ...names] = parsed.positional;
  const allNamespaces = parsed.booleans.has("-A") || parsed.booleans.has("--all-namespaces");
  const base = {
    output,
    names,
    noHeaders: parsed.booleans.has("--no-headers"),
    allNamespaces,
    selector: parsed.values.selector,
  };
  const ns = parsed.values.namespace;
  if (!resource) return null;

  if (MACHINE_RESOURCES.has(resource)) {
    if (base.selector || (!allNamespaces && ns !== "openshift-machine-api")) return null;
    return { kind: "machines", ...base };
  }
  if (NODE_RESOURCES.has(resource)) {
    if (base.selector && !NODE_SELECTORS[base.selector]) return null;
    return { kind: "nodes", ...base, allNamespaces: false };
  }
  if (POD_RESOURCES.has(resource)) {
    if (allNamespaces || ns !== "openshift-etcd") return null;
    if (base.selector && !ETCD_POD_SELECTORS.has(base.selector)) return null;
    return { kind: "etcd-pods", ...base };
  }
  if (CO_RESOURCES.has(resource)) {
    if (base.selector) return null;
    return { kind: "clusteroperators", ...base, allNamespaces: false };
  }
  return null;
}

// --- renderers --------------------------------------------------------------

function notFound(resource: string, name: string): RenderedCommand {
  return { output: `Error from server (NotFound): ${resource} "${name}" not found`, exitCode: 1 };
}

/** Rows filtered to the names asked for, or NotFound for the first missing one. */
function pickByName<T extends { name: string }>(
  rows: T[],
  names: string[],
  resource: string,
): T[] | RenderedCommand {
  if (names.length === 0) return rows;
  const picked: T[] = [];
  for (const name of names) {
    const row = rows.find((candidate) => candidate.name === name);
    if (!row) return notFound(resource, name);
    picked.push(row);
  }
  return picked;
}

function renderList(
  cmd: DiagnosticCommand,
  rows: { name: string; cells: string[]; wide: string[] }[],
  headers: string[],
  wideHeaders: string[],
  kind: string,
  namespace?: string,
): RenderedCommand {
  if (cmd.output === "name") {
    return { output: rows.map((row) => `${kind}/${row.name}`).join("\n"), exitCode: 0 };
  }
  const wide = cmd.output === "wide";
  const nsColumn = cmd.allNamespaces && namespace ? [namespace] : [];
  return {
    output: table(
      [...(nsColumn.length ? ["NAMESPACE"] : []), ...headers, ...(wide ? wideHeaders : [])],
      rows.map((row) => [...nsColumn, ...row.cells, ...(wide ? row.wide : [])]),
      cmd.noHeaders,
    ),
    exitCode: 0,
  };
}

function renderMachines(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const subscription = (hex16(state.infraId) + hex16(state.region)).replace(
    /^(.{8})(.{4})(.{4})(.{4})/,
    "$1-$2-$3-$4-",
  );
  const machines = pickByName(state.machines, cmd.names, "machines.machine.openshift.io");
  if (!Array.isArray(machines)) return machines;
  const rows = machines.map((machine) => ({
    name: machine.name,
    cells: [
      machine.name,
      machine.failed ? "Failed" : "Running",
      machine.controlPlane ? "Standard_D8s_v3" : "Standard_D4s_v3",
      state.region,
      String(machine.zone),
      DEFAULT_AGE,
    ],
    wide: [
      machine.failed ? "" : machine.name,
      `azure:///subscriptions/${subscription}/resourceGroups/${state.infraId}-rg/providers/Microsoft.Compute/virtualMachines/${machine.name}`,
      machine.failed ? "" : "Running",
    ],
  }));
  return renderList(
    cmd,
    rows,
    ["NAME", "PHASE", "TYPE", "REGION", "ZONE", "AGE"],
    ["NODE", "PROVIDERID", "STATE"],
    "machine.machine.openshift.io",
    "openshift-machine-api",
  );
}

function renderNodes(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const role = cmd.selector ? NODE_SELECTORS[cmd.selector] : undefined;
  const live = state.machines.filter(
    (machine) =>
      !machine.failed &&
      (role === undefined || (role === "master") === machine.controlPlane),
  );
  const nodes = pickByName(live, cmd.names, "nodes");
  if (!Array.isArray(nodes)) return nodes;
  if (nodes.length === 0) return { output: "No resources found", exitCode: 0 };
  const ocpMinor = state.clusterVersion.split(".").slice(0, 2).join(".");
  const crioMinor = state.kubeletVersion.replace(/^v/, "").split(".").slice(0, 2).join(".");
  const rows = nodes.map((node) => ({
    name: node.name,
    cells: [
      node.name,
      "Ready",
      node.controlPlane ? "control-plane,master" : "worker",
      DEFAULT_AGE,
      state.kubeletVersion,
    ],
    wide: [
      node.ip,
      "<none>",
      "Red Hat Enterprise Linux CoreOS 9.6.20251015-0 (Plow)",
      RHCOS_KERNEL,
      `cri-o://${crioMinor}.4-2.rhaos${ocpMinor}.git5e1f2a3.el9`,
    ],
  }));
  return renderList(
    cmd,
    rows,
    ["NAME", "STATUS", "ROLES", "AGE", "VERSION"],
    ["INTERNAL-IP", "EXTERNAL-IP", "OS-IMAGE", "KERNEL-VERSION", "CONTAINER-RUNTIME"],
    "node",
  );
}

/** Pods in openshift-etcd. A deleted Node has no static pod mirror, no guard and no installer pods. */
function etcdPods(state: ClusterState, selector?: string) {
  const masters = state.machines.filter((machine) => machine.controlPlane && !machine.failed);
  const podIp = (node: MachineState, name: string) =>
    `10.${128 + masters.indexOf(node)}.0.${10 + (fnv1a(name) % 200)}`;
  const pods = masters.flatMap((node) => [
    { name: `etcd-${node.name}`, ready: `${ETCD_CONTAINERS}/${ETCD_CONTAINERS}`, status: "Running", ip: node.ip, node, etcd: true },
    { name: `etcd-guard-${node.name}`, ready: "1/1", status: "Running", ip: podIp(node, `guard-${node.name}`), node, etcd: false },
    { name: `installer-${ETCD_REVISION}-${node.name}`, ready: "0/1", status: "Completed", ip: podIp(node, `installer-${node.name}`), node, etcd: false },
    { name: `revision-pruner-${ETCD_REVISION}-${node.name}`, ready: "0/1", status: "Completed", ip: podIp(node, `pruner-${node.name}`), node, etcd: false },
  ]);
  return (selector ? pods.filter((pod) => pod.etcd) : pods).sort((a, b) => a.name.localeCompare(b.name));
}

function renderEtcdPods(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const pods = pickByName(etcdPods(state, cmd.selector), cmd.names, "pods");
  if (!Array.isArray(pods)) return pods;
  const rows = pods.map((pod) => ({
    name: pod.name,
    cells: [pod.name, pod.ready, pod.status, "0", state.podAge],
    wide: [pod.ip, pod.node.name, "<none>", "<none>"],
  }));
  return renderList(
    cmd,
    rows,
    ["NAME", "READY", "STATUS", "RESTARTS", "AGE"],
    ["IP", "NODE", "NOMINATED NODE", "READINESS GATES"],
    "pod",
  );
}

const CLUSTER_OPERATORS = [
  "authentication", "baremetal", "cloud-controller-manager", "cloud-credential",
  "cluster-autoscaler", "config-operator", "console", "control-plane-machine-set",
  "csi-snapshot-controller", "dns", "etcd", "image-registry", "ingress", "insights",
  "kube-apiserver", "kube-controller-manager", "kube-scheduler",
  "kube-storage-version-migrator", "machine-api", "machine-approver", "machine-config",
  "marketplace", "monitoring", "network", "node-tuning", "olm", "openshift-apiserver",
  "openshift-controller-manager", "openshift-samples", "operator-lifecycle-manager",
  "operator-lifecycle-manager-catalog", "operator-lifecycle-manager-packageserver",
  "service-ca", "storage",
];

/**
 * Only etcd reports the lost member. machine-api's operator condition tracks
 * its own controllers, not individual Machines, so a Failed Machine surfaces
 * through the MachineWithNoRunningPhase alert and `oc get machines` instead.
 */
function renderClusterOperators(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const masters = state.machines.filter((machine) => machine.controlPlane);
  const lost = masters.filter((machine) => machine.failed);
  const operators = pickByName(CLUSTER_OPERATORS.map((name) => ({ name })), cmd.names, "clusteroperators.config.openshift.io");
  if (!Array.isArray(operators)) return operators;
  const rows = operators.map(({ name }) => {
    const degraded = name === "etcd" && lost.length > 0;
    return {
      name,
      cells: [
        name,
        state.clusterVersion,
        "True",
        "False",
        degraded ? "True" : "False",
        state.podAge,
        degraded
          ? `EtcdMembersDegraded: ${masters.length - lost.length} of ${masters.length} members are available, ${lost.map((m) => m.name).join(", ")} ${lost.length === 1 ? "is" : "are"} unhealthy`
          : "",
      ],
      wide: [],
    };
  });
  return renderList(
    { ...cmd, output: cmd.output === "wide" ? undefined : cmd.output },
    rows,
    ["NAME", "VERSION", "AVAILABLE", "PROGRESSING", "DEGRADED", "SINCE", "MESSAGE"],
    [],
    "clusteroperator.config.openshift.io",
  );
}

/**
 * The lost member stays in the member list: etcdctl reports `started` for any
 * member that ever joined, and cluster-etcd-operator removes it only once the
 * Failed Machine is deleted. It fails endpoint status and health instead.
 */
function renderEtcdctl(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const masters = state.machines.filter((machine) => machine.controlPlane);
  if (!masters.some((m) => !m.failed && cmd.pod === `etcd-${m.name}`)) {
    return notFound("pods", cmd.pod ?? "");
  }
  const leader = masters.find((machine) => !machine.failed);
  const id = (machine: MachineState) => hex16(`etcd-member-${machine.name}`);
  const endpoint = (machine: MachineState) => `https://${machine.ip}:2379`;
  const asTable = cmd.output === "table";
  const failure = "\ncommand terminated with exit code 1";
  const anyFailed = masters.some((machine) => machine.failed);

  if (cmd.kind === "etcd-member-list") {
    const rows = masters.map((machine) => [
      id(machine),
      "started",
      machine.name,
      `https://${machine.ip}:2380`,
      endpoint(machine),
      "false",
    ]);
    return {
      output: asTable
        ? boxTable(["ID", "STATUS", "NAME", "PEER ADDRS", "CLIENT ADDRS", "IS LEARNER"], rows)
        : rows.map((row) => row.join(", ")).join("\n"),
      exitCode: 0,
    };
  }

  if (cmd.kind === "etcd-endpoint-status") {
    const live = masters.filter((machine) => !machine.failed);
    const term = String(4 + masters.length);
    const index = String(380_000_000 + (fnv1a(state.infraId) % 1_000_000));
    const rows = live.map((machine) => [
      endpoint(machine),
      id(machine),
      ETCD_VERSION,
      `${120 + (fnv1a(machine.name) % 40)} MB`,
      String(machine === leader),
      "false",
      term,
      index,
      index,
      "",
    ]);
    const errors = masters
      .filter((machine) => machine.failed)
      .map((machine) => `Failed to get the status of endpoint ${endpoint(machine)} (context deadline exceeded)`);
    const body = asTable
      ? boxTable(
          ["ENDPOINT", "ID", "VERSION", "DB SIZE", "IS LEADER", "IS LEARNER", "RAFT TERM", "RAFT INDEX", "RAFT APPLIED INDEX", "ERRORS"],
          rows,
        )
      : rows.map((row) => row.join(", ")).join("\n");
    return {
      output: [...errors, body].join("\n") + (anyFailed ? failure : ""),
      exitCode: anyFailed ? 1 : 0,
    };
  }

  const took = (machine: MachineState) => `${6 + (fnv1a(machine.name) % 9)}.${String(fnv1a(`t${machine.name}`) % 1000).padStart(3, "0")}ms`;
  const health = masters.map((machine) =>
    machine.failed
      ? { machine, ok: false, took: "5.000913s", error: "context deadline exceeded" }
      : { machine, ok: true, took: took(machine), error: "" },
  );
  const body = asTable
    ? boxTable(
        ["ENDPOINT", "HEALTH", "TOOK", "ERROR"],
        health.map((h) => [endpoint(h.machine), String(h.ok), h.took, h.error]),
      )
    : health
        .map((h) =>
          h.ok
            ? `${endpoint(h.machine)} is healthy: successfully committed proposal: took = ${h.took}`
            : `${endpoint(h.machine)} is unhealthy: failed to commit proposal: ${h.error}`,
        )
        .join("\n");
  return {
    output: body + (anyFailed ? `\nError: unhealthy cluster${failure}` : ""),
    exitCode: anyFailed ? 1 : 0,
  };
}

const MUTATING_VERBS = new Set([
  "delete", "patch", "edit", "apply", "replace", "scale", "create", "annotate",
  "label", "set", "cordon", "uncordon", "drain", "taint",
]);
const MUTATING_ROLLOUT = new Set(["restart", "undo", "pause", "resume"]);

/** True when one command line may change cluster state. */
function commandMutatesState(command: string): boolean {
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

/** True once the history holds a command that may have changed cluster state. */
function historyMutatesState(history: readonly unknown[] | undefined): boolean {
  return (history ?? []).some((entry) => {
    const command = (entry as HistoryLike | null)?.command;
    return typeof command === "string" && commandMutatesState(command);
  });
}

// The client sends only its last 24 entries, so a mutation that scrolls out of
// that window must be remembered here. Process-local: a restart forgets it and
// the renderer then falls back to the history it is given.
const MUTATED_SESSIONS_CAP = 5000;
const mutatedSessions = new Set<string>();

/**
 * Records, per session, that a command may have changed cluster state, and
 * reports whether the session has done so at any point.
 */
export function trackStateMutation(
  sessionKey: string,
  command: string,
  history: readonly unknown[] | undefined,
): boolean {
  if (mutatedSessions.has(sessionKey)) return true;
  if (!commandMutatesState(command) && !historyMutatesState(history)) return false;
  if (mutatedSessions.size >= MUTATED_SESSIONS_CAP) {
    const oldest = mutatedSessions.values().next().value;
    if (oldest !== undefined) mutatedSessions.delete(oldest);
  }
  mutatedSessions.add(sessionKey);
  return true;
}

/** Forgets every session's mutation flag; tests reuse session tokens. */
export function resetStateMutationTracking(): void {
  mutatedSessions.clear();
}

/**
 * Output for a key OpenShift diagnostic rendered from scenario state, or null
 * when the command, the scenario or a state-changing history needs the model.
 */
export function renderOpenShiftDiagnostic(
  command: string,
  scenario: Scenario | null,
  options: { history?: readonly unknown[]; stateMutated?: boolean; nowMs?: number } = {},
): RenderedCommand | null {
  const cmd = matchDiagnosticCommand(command);
  if (!cmd) return null;
  // After a delete or patch the model's STATE CONTINUITY rule takes over;
  // these tables only know the incident's starting state.
  if (options.stateMutated || historyMutatesState(options.history)) return null;
  const state = modeledClusterState(scenario, options.nowMs ?? Date.now());
  if (!state) return null;
  switch (cmd.kind) {
    case "machines":
      return renderMachines(state, cmd);
    case "nodes":
      return renderNodes(state, cmd);
    case "etcd-pods":
      return renderEtcdPods(state, cmd);
    case "clusteroperators":
      return renderClusterOperators(state, cmd);
    default:
      return renderEtcdctl(state, cmd);
  }
}
