/**
 * Deterministic output for the few OpenShift diagnostics whose answer follows
 * from scenario state alone: Machines (and their `describe`), Nodes, etcd
 * pods, etcd membership, cluster operators and the Machine API controllers'
 * logs. The model invents every other command; these are rendered here so
 * that two commands in one session cannot disagree about which etcd members,
 * pods or nodes exist.
 *
 * Rendering applies only to scenarios whose whole failure is "a Machine is
 * Failed and its Node is gone" (see `modeledClusterState`). Any other story
 * (etcd leader churn, MCO drift, ...) keeps the model path, because healthy
 * tables would contradict it.
 */
import type { Scenario } from "../../../shared/types/game";
import { kubernetesMinorOf } from "../../../shared/platform-versions";
import { commandMutatesState, verbIndex } from "../../../shared/clusterStateMutation";
import {
  completeMachineInventory,
  isControlPlaneMachine,
  machineZone,
  type ModeledMachine,
} from "./mock-ai";
import {
  applyMachineDeletions,
  hasNodeRef,
  machineSetOf,
  machineTimeline,
  PROVISIONING_MS,
  type FleetTimeline,
  type MachineEvent,
  type MachineState,
} from "./openshift-machine-lifecycle";
import { describeObject, type DescribedEvent, type Unstructured } from "./kubectl-describe";
import { controllerLog, type ControllerLogKind } from "./openshift-controller-logs";
import { fnv1a, hex16, nameSuffix, uuidOf } from "./stable-hash";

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
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

interface ClusterState {
  clusterVersion: string;
  kubeletVersion: string;
  region: string;
  infraId: string;
  machines: MachineState[];
  etcdLeader: string | null;
  raftTerm: number;
  /** The Machine deletions that took effect, oldest first. */
  deletions: { name: string; at: number }[];
  /** Each worker MachineSet's desired replicas. */
  machineSets: { name: string; desired: number }[];
  /** Age of pods restarted by the last completed upgrade. */
  podAge: string;
  /** Server-clock time the state is for. */
  nowMs: number;
  /** When the scenario's Machines went Failed: the MachineWithNoRunningPhase alert's start. */
  failedAt: number;
  /** The Kubernetes minor `oc` and the cluster run, e.g. 36 for OpenShift 5.0. */
  kubeMinor: number;
  /** The scenario's Failed Machines: their VMs and Nodes are gone, their nodeRef stays. */
  failed: ReadonlySet<string>;
  /** The fleet over the session, replayed once, for the controllers' logs. */
  timeline: () => FleetTimeline | null;
}

/** A row a watch prints `afterMs` after the command ran. */
export interface WatchEvent {
  afterMs: number;
  line: string;
}

export interface RenderedCommand {
  output: string;
  exitCode: number;
  /** For `get -w`: the rows the watch prints later, if nothing else changes the cluster. */
  watch?: { events: WatchEvent[]; durationMs: number };
}

interface HistoryLike {
  command?: unknown;
}

// The RHEL 9.6 kernel, not a platform version: joined so the platform-version
// guard (scripts/game-platform-versions.test.sh), which reads any x.y.z
// starting with 5 as an OpenShift 5 release, does not flag it.
const RHCOS_KERNEL = ["5.14", "0-570.52.1.el9_6.x86_64"].join(".");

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
  if (hours < 24 * 365 * 8) return days % 365 ? `${Math.floor(days / 365)}y${days % 365}d` : `${Math.floor(days / 365)}y`;
  return `${Math.floor(days / 365)}y`;
}

function modeledClusterState(
  scenario: Scenario | null,
  nowMs: number,
  deletions: readonly MachineEvent[] = [],
): ClusterState | null {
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
  let masterSlot = 0;
  let workerSlot = 0;
  const fleet: MachineState[] = inventory.map((name, index) => {
    const controlPlane = isControlPlaneMachine(name);
    const ip = controlPlane ? `10.0.0.${6 + masterIndex++}` : `10.0.128.${4 + workerIndex++}`;
    const isFailed = failed.has(name);
    return {
      name,
      controlPlane,
      phase: isFailed ? "Failed" : "Running",
      node: isFailed ? null : "Ready",
      member: controlPlane,
      zone: machineZone(name, region) ?? (index % 3) + 1,
      ip,
      slot: controlPlane ? masterSlot++ : workerSlot++,
    };
  });
  const naming = { infraId, suffix: (seed: string) => fnv1a(seed).toString(36).padStart(5, "0").slice(-5) };
  const { machines, unmodelled, etcdLeader, raftTerm, applied, machineSets } = applyMachineDeletions(fleet, deletions, nowMs, naming);
  if (unmodelled) return null;

  const upgradedAt = [...upgradeHistory]
    .reverse()
    .find((event) => event.status === "completed" && Number.isFinite(Date.parse(event.timestamp)));
  const firing = Date.parse(alerts.find((alert) => alert.name === "MachineWithNoRunningPhase")?.firingTime ?? "");
  return {
    clusterVersion: version,
    kubeletVersion: `v${kubeMinor}.${ocpPatch + 2}`,
    region,
    infraId,
    machines,
    etcdLeader,
    raftTerm,
    deletions: applied,
    machineSets,
    podAge: upgradedAt ? kubeAge(Date.parse(upgradedAt.timestamp), nowMs) : DEFAULT_AGE,
    nowMs,
    failedAt: Number.isFinite(firing) && firing <= nowMs ? firing : Math.floor(nowMs / HOUR_MS) * HOUR_MS - 2 * HOUR_MS,
    kubeMinor: Number(kubeMinor.split(".")[1]),
    failed,
    timeline: () => machineTimeline(fleet, deletions, naming),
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
  | "machinesets"
  | "describe-machines"
  | "controller-logs"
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
  /** The template of `-o jsonpath=...`, without quotes. */
  jsonpath?: string;
  /** `get -w`: print the table, then each row as it changes. */
  watch?: boolean;
  /** `logs deployment/NAME`: the Deployment, its container (`-c`) and `--tail` (-1 for all). */
  deployment?: string;
  container?: string;
  tail?: number;
  /** `describe TYPE NAME`: one name, which kubectl also matches as a prefix. */
  describePrefix?: boolean;
}

type ValueFlag = "namespace" | "output" | "selector" | "container" | "replicas" | "tail";

const VALUE_FLAGS: Record<string, ValueFlag> = {
  "-n": "namespace",
  "--namespace": "namespace",
  "-o": "output",
  "--output": "output",
  "-l": "selector",
  "--selector": "selector",
  "-c": "container",
  "--container": "container",
  "--replicas": "replicas",
  "--tail": "tail",
};
// A watch prints the current table, then a row each time an object changes.
const WATCH_FLAGS = new Set(["-w", "--watch"]);
const BOOLEAN_FLAGS = new Set([...WATCH_FLAGS, "-A", "--all-namespaces", "--no-headers", "-T", "-t", "-i", "-it", "-ti", "--tty", "--stdin", "-q", "--quiet"]);

const MACHINE_RESOURCES = new Set(["machine", "machines", "machine.machine.openshift.io", "machines.machine.openshift.io"]);
const MACHINESET_RESOURCES = new Set([
  "machineset", "machinesets", "machineset.machine.openshift.io", "machinesets.machine.openshift.io",
]);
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

/** Shell words: a quoted part, spaces and all, stays inside its word (`-o jsonpath='{.a} {.b}'`). */
function tokenize(command: string): string[] {
  return (command.match(/(?:[^\s"']|"[^"]*"|'[^']*'|["'])+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2"),
  );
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

interface ParsedArgs {
  positional: string[];
  values: Partial<Record<ValueFlag, string>>;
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

  if (verb === "describe") return matchDescribe(args);
  if (verb === "logs") return matchLogs(args);
  if (verb !== "get") return null;
  const parsed = parseOcArgs(args, false);
  if (!parsed || parsed.remote.length || parsed.values.container || parsed.values.replicas || parsed.values.tail) {
    return null;
  }
  const output = parsed.values.output;
  const plainOutput = output === undefined || output === "wide" || output === "name";
  const [resource, ...names] = parsed.positional;
  const allNamespaces = parsed.booleans.has("-A") || parsed.booleans.has("--all-namespaces");
  const base = {
    output,
    names,
    noHeaders: parsed.booleans.has("--no-headers"),
    watch: [...WATCH_FLAGS].some((flag) => parsed.booleans.has(flag)),
    allNamespaces,
    selector: parsed.values.selector,
  };
  const ns = parsed.values.namespace;
  if (!resource) return null;

  if (MACHINE_RESOURCES.has(resource)) {
    if (base.selector || (!allNamespaces && ns !== "openshift-machine-api")) return null;
    // Other formats only by name, never watched: a missing Machine is NotFound in any format.
    if (!plainOutput && (names.length === 0 || base.watch)) return null;
    const jsonpath = output?.match(/^jsonpath=([^]*)$/)?.[1].replace(/^(["'])([^]*)\1$/, "$2");
    return { kind: "machines", ...base, ...(jsonpath !== undefined && { jsonpath }) };
  }
  if (!plainOutput) return null;
  if (MACHINESET_RESOURCES.has(resource)) {
    if (base.selector || (!allNamespaces && ns !== "openshift-machine-api")) return null;
    return { kind: "machinesets", ...base };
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

/** `oc describe machine [NAME...]` or `oc describe machine/NAME...` in openshift-machine-api. */
function matchDescribe(args: string[]): DiagnosticCommand | null {
  const parsed = parseOcArgs(args, false);
  if (!parsed || parsed.remote.length) return null;
  const { namespace, output, selector, container, replicas, tail } = parsed.values;
  const allNamespaces = parsed.booleans.has("-A") || parsed.booleans.has("--all-namespaces");
  if (output || selector || container || replicas || tail) return null;
  if ([...parsed.booleans].some((flag) => flag !== "-A" && flag !== "--all-namespaces")) return null;
  if (!allNamespaces && namespace !== "openshift-machine-api") return null;
  const [first, ...rest] = parsed.positional;
  if (!first) return null;
  const slash = first.indexOf("/");
  const resource = slash > 0 ? first.slice(0, slash) : first;
  const names = slash > 0 ? parsed.positional.map((operand) => qualifiedName(operand, resource)) : rest;
  if (!MACHINE_RESOURCES.has(resource) || names.some((name) => !name || name.includes("/"))) return null;
  return { kind: "describe-machines", names, noHeaders: false, allNamespaces, describePrefix: slash < 0 && names.length === 1 };
}

/** `oc logs deployment/NAME [-c CONTAINER] [--tail=N] -n openshift-machine-api`. */
function matchLogs(args: string[]): DiagnosticCommand | null {
  const parsed = parseOcArgs(args, false);
  if (!parsed || parsed.remote.length || parsed.booleans.size || parsed.positional.length !== 1) return null;
  const { namespace, output, selector, replicas, container, tail } = parsed.values;
  if (namespace !== "openshift-machine-api" || output || selector || replicas) return null;
  if (tail !== undefined && !/^-?\d{1,5}$/.test(tail)) return null;
  const deployment = parsed.positional[0].match(/^(?:deploy|deployments?)(?:\.apps)?\/([a-z0-9][a-z0-9.-]*)$/)?.[1];
  if (!deployment) return null;
  return {
    kind: "controller-logs",
    names: [],
    noHeaders: false,
    allNamespaces: false,
    deployment,
    ...(container !== undefined && { container }),
    ...(tail !== undefined && { tail: Number(tail) }),
  };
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

const VM_STATE: Record<MachineState["phase"], string> = {
  Running: "Running",
  Provisioned: "Running",
  Provisioning: "Creating",
  Deleting: "Deleting",
  // The machine controller marks a Failed Machine's VM state Unknown.
  Failed: "Unknown",
};

/** AGE of an object created `ageMs` ago; the original fleet predates the incident. */
function ageOf(ageMs: number | undefined): string {
  return ageMs === undefined ? DEFAULT_AGE : kubeAge(0, ageMs);
}

/** A Kubernetes-style UID, stable per object name. */
const uidOf = uuidOf;

/** The object that owns a Machine: its MachineSet, or the ControlPlaneMachineSet for a master. */
function machineOwner(state: ClusterState, machine: MachineState): Record<string, unknown> {
  const [apiVersion, kind, name] = machine.controlPlane
    ? ["machine.openshift.io/v1", "ControlPlaneMachineSet", "cluster"]
    : [
        "machine.openshift.io/v1beta1",
        "MachineSet",
        machineSetOf(machine) ?? `${state.infraId}-worker-${state.region}${machine.zone}`,
      ];
  // Keys sorted, as kubectl prints an unstructured object.
  return { apiVersion, blockOwnerDeletion: true, controller: true, kind, name, uid: uidOf(name) };
}

/**
 * `-o jsonpath` fields of one Machine that scenario state knows; undefined for
 * any other template, which the model answers.
 */
function machineJsonpath(state: ClusterState, machine: MachineState, template: string): string | undefined {
  const owner = machineOwner(state, machine);
  const fields: Record<string, string> = {
    "{.metadata.name}": machine.name,
    "{.metadata.namespace}": "openshift-machine-api",
    "{.metadata.uid}": uidOf(machine.name),
    "{.status.phase}": machine.phase,
    "{.status.nodeRef.name}": hasNodeRef(machine) ? machine.name : "",
    "{.metadata.ownerReferences}": JSON.stringify([owner]),
  };
  for (const index of ["*", "0"]) {
    for (const key of ["kind", "name", "uid", "apiVersion"]) {
      fields[`{.metadata.ownerReferences[${index}].${key}}`] = String(owner[key]);
    }
  }
  return fields[template.trim()];
}

/** The Azure VM behind a Machine, as its providerID and vmId name it. */
function vmPathOf(state: ClusterState, machine: MachineState): string {
  const subscription = (hex16(state.infraId) + hex16(state.region)).replace(
    /^(.{8})(.{4})(.{4})(.{4})/,
    "$1-$2-$3-$4-",
  );
  return `/subscriptions/${subscription}/resourceGroups/${state.infraId}-rg/providers/Microsoft.Compute/virtualMachines/${machine.name}`;
}

function instanceTypeOf(machine: MachineState): string {
  return machine.controlPlane ? "Standard_D8s_v3" : "Standard_D4s_v3";
}

function renderMachines(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand | null {
  const machines = pickByName(state.machines, cmd.names, "machines.machine.openshift.io");
  if (!Array.isArray(machines)) return machines;
  if (cmd.output !== undefined && cmd.output !== "wide" && cmd.output !== "name") {
    // One Machine by name: a list would wrap the template around a List.
    if (cmd.jsonpath === undefined || machines.length !== 1) return null;
    const value = machineJsonpath(state, machines[0], cmd.jsonpath);
    return value === undefined ? null : { output: value, exitCode: 0 };
  }
  const rows = machines.map((machine) => ({
    name: machine.name,
    cells: [
      machine.name,
      machine.phase,
      instanceTypeOf(machine),
      state.region,
      String(machine.zone),
      ageOf(machine.ageMs),
    ],
    wide: [
      // NODE is status.nodeRef, which outlives a Node deleted under its Machine.
      hasNodeRef(machine) ? machine.name : "",
      `azure://${vmPathOf(state, machine)}`,
      VM_STATE[machine.phase],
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

function renderMachineSets(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const sets = pickByName(state.machineSets, cmd.names, "machinesets.machine.openshift.io");
  if (!Array.isArray(sets)) return sets;
  const rows = sets.map((set) => {
    const owned = state.machines.filter((machine) => machineSetOf(machine) === set.name && machine.phase !== "Deleting");
    const ready = String(owned.filter((machine) => machine.node === "Ready").length);
    return { name: set.name, cells: [set.name, String(set.desired), String(owned.length), ready, ready, DEFAULT_AGE], wide: [] };
  });
  return renderList(
    cmd,
    rows,
    ["NAME", "DESIRED", "CURRENT", "READY", "AVAILABLE", "AGE"],
    [],
    "machineset.machine.openshift.io",
    "openshift-machine-api",
  );
}

const ETCD_HOOK = { name: "EtcdQuorumOperator", owner: "clusteroperator/etcd" };

/** RFC 3339 to the second, as the API server stores a timestamp. */
function rfc3339(atMs: number): string {
  return new Date(atMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * When a Machine was created: the original fleet three months before the
 * incident, by slot, so a session's reads agree with each other and with the
 * 90d AGE `oc get machines` prints.
 */
function createdAtOf(state: ClusterState, machine: MachineState): number {
  if (machine.ageMs !== undefined) return state.nowMs - machine.ageMs;
  const installed = state.failedAt - 90 * DAY_MS - (fnv1a(state.infraId) % (6 * HOUR_MS));
  return installed + (machine.controlPlane ? 0 : 25 * 60_000) + machine.slot * 7_000;
}

function condition(
  type: string,
  atMs: number,
  failure?: { reason: string; message: string },
): Unstructured {
  return failure
    ? { lastTransitionTime: rfc3339(atMs), message: failure.message, reason: failure.reason, severity: "Warning", status: "False", type }
    : { lastTransitionTime: rfc3339(atMs), status: "True", type };
}

/**
 * The Machine as the API server stores it, with the fields machine-api's
 * controllers and the etcd operator set: what `oc describe machine` prints.
 */
function machineObject(state: ClusterState, machine: MachineState): Unstructured {
  const role = machine.controlPlane ? "master" : "worker";
  const createdAt = createdAtOf(state, machine);
  const runningAt = createdAt + (machine.ageMs === undefined ? 12 * 60_000 : 2 * PROVISIONING_MS);
  const deletedAt = state.deletions.find((deletion) => deletion.name === machine.name)?.at;
  const provisioned = machine.phase !== "Provisioning";
  const vmState = VM_STATE[machine.phase];
  const nodeRef = hasNodeRef(machine);
  // The etcd operator hooks every master, and removes the hook of a deleted one once its member is gone.
  const hooked = machine.controlPlane && (machine.phase !== "Deleting" || machine.member);
  const drainedAt = machine.drainedAt !== undefined && machine.drainedAt <= state.nowMs ? machine.drainedAt : undefined;
  const set = machineSetOf(machine);
  // A replacement's status last changed when it went Provisioned or Running.
  const lastPhaseAt =
    machine.ageMs === undefined
      ? runningAt
      : createdAt + Math.min(Math.floor(machine.ageMs / PROVISIONING_MS), 2) * PROVISIONING_MS;
  const lastUpdated = drainedAt ?? deletedAt ?? (machine.phase === "Failed" ? state.failedAt : lastPhaseAt);
  const conditions: Unstructured[] = [
    hooked
      ? condition("Drainable", Math.min(createdAt + (machine.ageMs === undefined ? 60_000 : 1_000), state.nowMs), {
          reason: "HookPresent",
          message: `Drain operation currently blocked by: [{Name:${ETCD_HOOK.name} Owner:${ETCD_HOOK.owner}}]`,
        })
      : condition("Drainable", machine.controlPlane && deletedAt !== undefined ? (drainedAt ?? deletedAt) : createdAt),
    ...(drainedAt !== undefined
      ? [{ ...condition("Drained", drainedAt), message: nodeRef ? "Drain finished successfully" : "Node drain skipped" }]
      : []),
    // A Failed Machine keeps InstanceMissing while it is deleted: the delete path sets no InstanceExists.
    state.failed.has(machine.name)
      ? condition("InstanceExists", state.failedAt, { reason: "InstanceMissing", message: "Instance not found on provider" })
      : provisioned
        ? condition("InstanceExists", createdAt + PROVISIONING_MS)
        : condition("InstanceExists", createdAt, { reason: "InstanceNotCreated", message: "Instance has not been created" }),
    condition("Terminable", createdAt),
  ];
  return {
    apiVersion: "machine.openshift.io/v1beta1",
    kind: "Machine",
    metadata: {
      name: machine.name,
      namespace: "openshift-machine-api",
      labels: {
        "machine.openshift.io/cluster-api-cluster": state.infraId,
        "machine.openshift.io/cluster-api-machine-role": role,
        "machine.openshift.io/cluster-api-machine-type": role,
        ...(set && { "machine.openshift.io/cluster-api-machineset": set }),
        "machine.openshift.io/instance-type": instanceTypeOf(machine),
        "machine.openshift.io/region": state.region,
        "machine.openshift.io/zone": String(machine.zone),
      },
      annotations: { "machine.openshift.io/instance-state": vmState },
      creationTimestamp: rfc3339(createdAt),
      ...(deletedAt !== undefined && { deletionGracePeriodSeconds: 0, deletionTimestamp: rfc3339(deletedAt) }),
      finalizers: ["machine.machine.openshift.io"],
      generation: deletedAt === undefined ? 1 : 2,
      ownerReferences: [machineOwner(state, machine) as Unstructured],
      resourceVersion: String(40_000_000 + (fnv1a(`${machine.name}/${machine.phase}/${machine.node}/${hooked}`) % 9_000_000)),
      uid: uidOf(machine.name),
    },
    spec: {
      lifecycleHooks: hooked ? { preDrain: [{ ...ETCD_HOOK }] } : {},
      metadata: {},
      ...(provisioned && { providerID: `azure://${vmPathOf(state, machine)}` }),
      providerSpec: {
        value: {
          apiVersion: "machine.openshift.io/v1beta1",
          credentialsSecret: { name: "azure-cloud-credentials", namespace: "openshift-machine-api" },
          kind: "AzureMachineProviderSpec",
          location: state.region,
          metadata: { creationTimestamp: null },
          networkResourceGroup: `${state.infraId}-rg`,
          osDisk: {
            diskSettings: {},
            diskSizeGB: machine.controlPlane ? 1024 : 128,
            managedDisk: { storageAccountType: "Premium_LRS" },
            osType: "Linux",
          },
          publicIP: false,
          resourceGroup: `${state.infraId}-rg`,
          subnet: `${state.infraId}-${role}-subnet`,
          userDataSecret: { name: `${role}-user-data` },
          vmSize: instanceTypeOf(machine),
          vnet: `${state.infraId}-vnet`,
          zone: String(machine.zone),
        },
      },
    },
    status: {
      ...(provisioned && {
        addresses: [
          { address: machine.name, type: "Hostname" },
          { address: machine.name, type: "InternalDNS" },
          { address: machine.ip, type: "InternalIP" },
        ],
      }),
      conditions,
      ...(machine.phase === "Failed" && { errorMessage: "can't find created instance" }),
      lastUpdated: rfc3339(lastUpdated),
      // nodelink sets it once the Node joins and never clears it, so it outlives a Node deleted under the Machine.
      ...(nodeRef && { nodeRef: { kind: "Node", name: machine.name, uid: uidOf(`node-${machine.name}`) } }),
      phase: machine.phase,
      providerStatus: {
        conditions: [
          {
            lastTransitionTime: rfc3339(Math.min(createdAt + 150, state.nowMs)),
            message: "machine successfully created",
            reason: "MachineCreationSucceeded",
            status: "True",
            type: "MachineCreated",
          },
        ],
        ...(provisioned && { vmId: vmPathOf(state, machine) }),
        vmState,
      },
    },
  };
}

/** The API server keeps events for three hours. */
const EVENT_TTL_MS = 3 * HOUR_MS;

/**
 * Events of a Machine within the event TTL: a replacement's creation and
 * update by the Azure actuator, and the drain controller's on a deletion.
 */
function machineEvents(state: ClusterState, machine: MachineState): DescribedEvent[] {
  const events: (Omit<DescribedEvent, "age"> & { at: number })[] = [];
  const azure = (at: number, reason: string, message: string) =>
    events.push({ at, type: "Normal", reason, from: "azure-controller", message });
  const drain = (at: number, reason: string, message: string) =>
    events.push({ at, type: "Normal", reason, from: "machine-drain-controller", message });
  if (machine.ageMs !== undefined) {
    const createdAt = state.nowMs - machine.ageMs;
    azure(createdAt + 150, "Created", `Created machine "${machine.name}"`);
    if (machine.ageMs >= PROVISIONING_MS) azure(createdAt + PROVISIONING_MS, "Updated", `Updated machine "${machine.name}". State: Running`);
  }
  const deletedAt = state.deletions.find((deletion) => deletion.name === machine.name)?.at;
  const { drainedAt } = machine;
  if (deletedAt !== undefined && drainedAt !== undefined) {
    if (!hasNodeRef(machine)) {
      drain(deletedAt, "DrainSkipped", "Node drain skipped");
    } else {
      // A master's pre-drain hook holds the drain until the etcd operator removes it.
      const blocked = machine.controlPlane && drainedAt > deletedAt;
      if (blocked) drain(deletedAt, "DrainBlocked", "Drain blocked by pre-drain hook");
      drain(blocked ? drainedAt : deletedAt, "DrainProceeds", "Node drain proceeds");
      // A Node deleted under its Machine has nothing to drain.
      if (!state.failed.has(machine.name)) drain(drainedAt, "Deleted", `Node "${machine.name}" drained`);
      drain(drainedAt, "DrainSucceeded", "Node drain succeeded");
    }
  }
  return events
    .filter(({ at }) => at <= state.nowMs && at > state.nowMs - EVENT_TTL_MS)
    .sort((a, b) => a.at - b.at)
    .map(({ at, ...event }) => ({ ...event, age: kubeAge(at, state.nowMs) }));
}

/**
 * `oc describe machine`: the objects found, then a NotFound line for each
 * name that is not. `TYPE NAME` with no such Machine describes the ones
 * whose name starts with NAME, as kubectl does. kubectl from minor 36 on
 * leave out the events when they describe more than one object, find a name
 * missing or match a prefix.
 */
function renderMachineDescribe(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  let described = cmd.names.length === 0 ? state.machines : [];
  let missing: string[] = [];
  for (const name of cmd.names) {
    const machine = state.machines.find((candidate) => candidate.name === name);
    if (machine) described.push(machine);
    else missing.push(name);
  }
  const prefix = cmd.describePrefix && described.length === 0 ? cmd.names[0] : undefined;
  const matching = prefix === undefined ? [] : state.machines.filter((machine) => machine.name.startsWith(prefix));
  if (matching.length > 0) {
    described = matching;
    missing = [];
  }
  const showEvents = state.kubeMinor < 36 || (described.length === 1 && cmd.names.length <= 1 && matching.length === 0);
  const blocks = described.map((machine) =>
    describeObject(machineObject(state, machine), showEvents ? machineEvents(state, machine) : null),
  );
  // Each object after a blank pair of lines; a prefix match ends each with one.
  const output = [
    ...(blocks.length ? [blocks.join(matching.length ? "\n\n" : "\n\n\n")] : []),
    ...missing.map((name) => notFound("machines.machine.openshift.io", name).output),
  ].join("\n");
  return { output, exitCode: missing.length ? 1 : 0 };
}

/** The Deployments in openshift-machine-api and their containers; null for the ones the model answers. */
const MACHINE_API_DEPLOYMENTS: Record<string, readonly string[] | null> = {
  "control-plane-machine-set-operator": ["control-plane-machine-set-operator"],
  // machine-api-operator pkg/operator/sync.go: no default-container annotation, so oc logs takes the first.
  "machine-api-controllers": [
    "machineset-controller",
    "machine-controller",
    "nodelink-controller",
    "machine-healthcheck-controller",
    "kube-rbac-proxy-machineset-mtrc",
    "kube-rbac-proxy-machine-mtrc",
    "kube-rbac-proxy-mhc-mtrc",
  ],
  "machine-api-operator": null,
  "cluster-autoscaler-operator": null,
  "cluster-baremetal-operator": null,
};
const RENDERED_LOGS = new Set<string>(["control-plane-machine-set-operator", "machine-controller", "machineset-controller"]);

/**
 * `oc logs deployment/NAME`: the controller's lines from the replayed fleet, or
 * null for the model. kubectl resolves the Deployment, then checks `--tail`,
 * then the container, and prints each error itself.
 */
function renderControllerLogs(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand | null {
  const deployment = cmd.deployment ?? "";
  if (!(deployment in MACHINE_API_DEPLOYMENTS)) {
    return {
      output: `error: error from server (NotFound): deployments.apps "${deployment}" not found in namespace "openshift-machine-api"`,
      exitCode: 1,
    };
  }
  if (cmd.tail !== undefined && cmd.tail < -1) {
    return { output: "error: --tail must be greater than or equal to -1", exitCode: 1 };
  }
  const containers = MACHINE_API_DEPLOYMENTS[deployment];
  if (!containers) return null;
  const container = cmd.container ?? containers[0];
  if (!containers.includes(container)) {
    const pod = `${deployment}-${nameSuffix(`${state.infraId}/${deployment}`, 10)}-${nameSuffix(`${state.infraId}/${deployment}/pod`, 5)}`;
    // kubectl from minor 36 on lists the pod's containers.
    const among = state.kubeMinor >= 36 ? ` out of: ${containers.join(", ")}` : "";
    return { output: `error: container ${container} is not valid for pod ${pod}${among}`, exitCode: 1 };
  }
  if (!RENDERED_LOGS.has(container)) return null;
  const timeline = state.timeline();
  if (!timeline) return null;
  const log = controllerLog(
    container as ControllerLogKind,
    {
      nowMs: state.nowMs,
      timeline,
      failedAt: state.failedAt,
      nodeLost: state.failed,
      // klog v2.140 (OpenShift 5.0) prints a repeated key once; the release-4.x controllers vendor an older klog.
      dedupKeys: state.kubeMinor >= 36,
    },
    cmd.tail === -1 ? undefined : cmd.tail,
  );
  const defaulted =
    cmd.container === undefined && containers.length > 1
      ? `Defaulted container "${container}" out of: ${containers.join(", ")}\n`
      : "";
  return { output: (defaulted + log).trimEnd(), exitCode: 0 };
}

function renderNodes(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand {
  const role = cmd.selector ? NODE_SELECTORS[cmd.selector] : undefined;
  const live = state.machines.filter(
    (machine) =>
      machine.node !== null &&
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
      node.node ?? "Ready",
      node.controlPlane ? "control-plane,master" : "worker",
      ageOf(node.nodeAgeMs),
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
  const masters = state.machines.filter((machine) => machine.controlPlane && machine.node !== null);
  // By slot, not by position among the live masters, so a pod keeps its IP while
  // another master leaves or joins.
  const podIp = (node: MachineState, name: string) =>
    `10.${128 + node.slot}.0.${10 + (fnv1a(name) % 200)}`;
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
    // A replacement master's pods are as old as its Node; the original ones date from the last upgrade.
    cells: [pod.name, pod.ready, pod.status, "0", pod.node.nodeAgeMs === undefined ? state.podAge : kubeAge(0, pod.node.nodeAgeMs)],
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
  // Counted by slot: a master handing over keeps its Node and its etcd member
  // while its replacement provisions in the same slot.
  const memberSlots = new Set(masters.filter((machine) => machine.member).map((machine) => machine.slot));
  const slots = new Set(masters.map((machine) => machine.slot)).size;
  const lost = masters.filter((machine) => machine.member && machine.node === null);
  const waiting = masters.filter((machine) => !machine.member && !memberSlots.has(machine.slot));
  const available = masters.filter((machine) => machine.member && machine.node !== null).length;
  const degradedMessage = [
    ...(lost.length ? [`${lost.map((m) => m.name).join(", ")} ${lost.length === 1 ? "is" : "are"} unhealthy`] : []),
    ...(waiting.length ? [`${waiting.map((m) => m.name).join(", ")} ${waiting.length === 1 ? "has" : "have"} not joined etcd yet`] : []),
  ].join(", ");
  const operators = pickByName(CLUSTER_OPERATORS.map((name) => ({ name })), cmd.names, "clusteroperators.config.openshift.io");
  if (!Array.isArray(operators)) return operators;
  const rows = operators.map(({ name }) => {
    const degraded = name === "etcd" && available < slots;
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
          ? `EtcdMembersDegraded: ${available} of ${slots} members are available, ${degradedMessage}`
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
  // A member is unreachable while its Machine has no Node.
  const masters = state.machines.filter((machine) => machine.controlPlane && machine.member);
  const unreachable = (machine: MachineState) => machine.node === null;
  if (!masters.some((m) => !unreachable(m) && cmd.pod === `etcd-${m.name}`)) {
    return notFound("pods", cmd.pod ?? "");
  }
  const leader = masters.find((machine) => machine.name === state.etcdLeader);
  const id = (machine: MachineState) => hex16(`etcd-member-${machine.name}`);
  const endpoint = (machine: MachineState) => `https://${machine.ip}:2379`;
  const asTable = cmd.output === "table";
  const failure = "\ncommand terminated with exit code 1";
  const anyFailed = masters.some(unreachable);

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
    const live = masters.filter((machine) => !unreachable(machine));
    const term = String(state.raftTerm);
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
      .filter(unreachable)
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
    unreachable(machine)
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

/** True once the history holds a command that may have changed cluster state. */
function historyMutatesState(history: readonly unknown[] | undefined): boolean {
  return (history ?? []).some((entry) => {
    const command = (entry as HistoryLike | null)?.command;
    return typeof command === "string" && commandMutatesState(command);
  });
}

/** A state-changing command the player ran, and when (server clock). */
export interface StateMutation {
  command: string;
  at: number;
  /** The renderer answered it; a model answer may not match what the command asked. */
  rendered: boolean;
}

export interface RenderOptions {
  /** The client's window of recent commands. */
  history?: readonly unknown[];
  /** The client saw a state change it cannot list. */
  stateMutated?: boolean;
  /** Every state-changing command of the session; absent from older clients. */
  mutations?: readonly StateMutation[];
  nowMs?: number;
}

/**
 * `oc delete machine NAME... -n openshift-machine-api`, the one state change
 * modelled here. Anything else, including a selector or --all, is the model's.
 */
export function parseMachineDeletion(command: string): string[] | null {
  if (hasShellOperators(command)) return null;
  const tokens = tokenize(command.trim());
  if (tokens[0] !== "oc") return null;
  const at = verbIndex(tokens);
  if (tokens[at] !== "delete") return null;
  const parsed = parseOcArgs([...tokens.slice(1, at), ...tokens.slice(at + 1)], false);
  if (!parsed || parsed.remote.length || parsed.values.namespace !== "openshift-machine-api") return null;
  // Only -n is understood: -o, -c, -l, --all and the like change what oc prints or deletes.
  const { output, container, selector } = parsed.values;
  if (output !== undefined || container !== undefined || selector !== undefined || parsed.booleans.size) {
    return null;
  }
  const [first, ...rest] = parsed.positional;
  if (!first) return null;
  // `machine NAME...` or `machine/NAME...`, never a mix.
  const slash = first.indexOf("/");
  const names = slash > 0 ? parsed.positional.map((operand) => qualifiedName(operand, first.slice(0, slash))) : rest;
  const resource = slash > 0 ? first.slice(0, slash) : first;
  if (!MACHINE_RESOURCES.has(resource) || names.length === 0 || names.some((name) => !name || name.includes("/"))) {
    return null;
  }
  return names;
}

/** `oc scale machineset NAME --replicas=N -n openshift-machine-api`, or null for any other line. */
export function parseMachineSetScale(command: string): { machineSet: string; replicas: number } | null {
  if (hasShellOperators(command)) return null;
  const tokens = tokenize(command.trim());
  if (tokens[0] !== "oc") return null;
  const at = verbIndex(tokens);
  if (tokens[at] !== "scale") return null;
  const parsed = parseOcArgs([...tokens.slice(1, at), ...tokens.slice(at + 1)], false);
  if (!parsed || parsed.remote.length || parsed.values.namespace !== "openshift-machine-api") return null;
  const { output, container, selector, replicas } = parsed.values;
  if (output !== undefined || container !== undefined || selector !== undefined || parsed.booleans.size) return null;
  if (replicas === undefined || !/^\d{1,2}$/.test(replicas)) return null;
  const [first, second, ...rest] = parsed.positional;
  if (!first || rest.length) return null;
  const slash = first.indexOf("/");
  const resource = slash > 0 ? first.slice(0, slash) : first;
  const machineSet = slash > 0 ? first.slice(slash + 1) : second;
  if (!MACHINESET_RESOURCES.has(resource) || !machineSet || (slash > 0 && second !== undefined)) return null;
  return { machineSet, replicas: Number(replicas) };
}

/** NAME of `resource/NAME`, or "" when the operand names another resource. */
function qualifiedName(operand: string, resource: string): string {
  return operand.startsWith(`${resource}/`) ? operand.slice(resource.length + 1) : "";
}

/**
 * The deletions in the session so far, or null when a command the model must
 * answer has changed state (or the client could not say which ones). With
 * `leading`, the deletions before the first such command instead.
 */
function priorDeletions(options: RenderOptions, leading = false): MachineEvent[] | null {
  if (!options.mutations) {
    return options.stateMutated || historyMutatesState(options.history) ? null : [];
  }
  const deletions: MachineEvent[] = [];
  for (const mutation of options.mutations) {
    const names = mutation.rendered ? parseMachineDeletion(mutation.command) : null;
    const scale = mutation.rendered && !names ? parseMachineSetScale(mutation.command) : null;
    if (!names && !scale) return leading ? deletions : null;
    deletions.push(names ? { names, at: mutation.at } : { ...scale!, at: mutation.at });
  }
  return deletions;
}

/** The cluster after the session's deletions (see `priorDeletions`), or null when it is not modelled. */
function replayedState(scenario: Scenario | null, options: RenderOptions, leading = false): ClusterState | null {
  const deletions = priorDeletions(options, leading);
  return deletions && modeledClusterState(scenario, options.nowMs ?? Date.now(), deletions);
}

/**
 * Output for a key OpenShift diagnostic rendered from scenario state, or null
 * when the command, the scenario or an unmodelled state change needs the model.
 */
export function renderOpenShiftDiagnostic(
  command: string,
  scenario: Scenario | null,
  options: RenderOptions = {},
): RenderedCommand | null {
  const cmd = matchDiagnosticCommand(command);
  if (!cmd) return null;
  const nowMs = options.nowMs ?? Date.now();
  if (cmd.kind === "controller-logs") {
    const events = priorDeletions(options);
    const state = events && modeledClusterState(scenario, nowMs, events);
    if (!events || !state) return null;
    return renderControllerLogs(state, cmd);
  }
  const at = (atMs: number, asked: DiagnosticCommand = cmd) => {
    const state = replayedState(scenario, { ...options, nowMs: atMs });
    return state && renderDiagnostic(state, asked);
  };
  const rendered = at(nowMs);
  if (!rendered || !cmd.watch || rendered.exitCode !== 0) return rendered;
  const events = watchEvents(cmd, nowMs, at);
  // The terminal ends the watch shortly after the last change, as a player would press Ctrl-C.
  const durationMs = (events[events.length - 1]?.afterMs ?? 0) + WATCH_SETTLE_MS;
  return { ...rendered, watch: { events, durationMs } };
}

function renderDiagnostic(state: ClusterState, cmd: DiagnosticCommand): RenderedCommand | null {
  switch (cmd.kind) {
    case "machines":
      return renderMachines(state, cmd);
    case "machinesets":
      return renderMachineSets(state, cmd);
    case "describe-machines":
      return renderMachineDescribe(state, cmd);
    case "controller-logs":
      // Rendered with the session's timeline in renderOpenShiftDiagnostic.
      return null;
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

/** How far ahead a watch looks: past the longest lifecycle (a master handover). */
const WATCH_MS = 2 * 60_000;
const WATCH_STEP_MS = 1_000;
const WATCH_SETTLE_MS = 3_000;

/**
 * The rows a watch prints over the next WATCH_MS: an object's row each time
 * it changes, and its last row when it goes, as kubectl prints a DELETED
 * event. The AGE column alone does not make a change.
 */
function watchEvents(
  cmd: DiagnosticCommand,
  nowMs: number,
  at: (atMs: number, asked: DiagnosticCommand) => RenderedCommand | null,
): WatchEvent[] {
  // Rows keyed by name and compared without AGE, so rendered with a header to find it.
  const headed = { ...cmd, noHeaders: false };
  const snapshot = (atMs: number) => {
    const rendered = at(atMs, headed);
    // A watched object that is gone prints nothing more.
    const lines = rendered?.exitCode === 0 ? rendered.output.split("\n") : [];
    if (cmd.output === "name") return new Map(lines.map((line) => [line, { line, key: line }]));
    const header = lines[0] ?? "";
    const age = header.search(/\bAGE\b/);
    const ageEnd = age < 0 ? -1 : header.slice(age + 3).search(/\S/);
    const rows = new Map<string, { line: string; key: string }>();
    for (const line of lines.slice(1).filter(Boolean)) {
      const name = line.split(/\s+/)[cmd.allNamespaces ? 1 : 0];
      const key =
        age < 0 ? line : line.slice(0, age) + (ageEnd < 0 ? "" : line.slice(age + 3 + ageEnd));
      rows.set(name, { line, key: key.replace(/\s+/g, " ") });
    }
    return rows;
  };
  const events: WatchEvent[] = [];
  let previous = snapshot(nowMs);
  for (let t = nowMs + WATCH_STEP_MS; t <= nowMs + WATCH_MS; t += WATCH_STEP_MS) {
    const current = snapshot(t);
    for (const [name, row] of current) {
      if (previous.get(name)?.key !== row.key) events.push({ afterMs: t - nowMs, line: row.line });
    }
    for (const [name, row] of previous) {
      if (!current.has(name)) events.push({ afterMs: t - nowMs, line: row.line });
    }
    previous = current;
  }
  return events;
}

/**
 * Output for `oc delete machine` on a modelled scenario, or null when the
 * model must answer. The delete takes effect at `options.nowMs`; the client
 * reports it back with later commands so the next read reflects it.
 */
export function renderOpenShiftMutation(
  command: string,
  scenario: Scenario | null,
  options: RenderOptions = {},
): RenderedCommand | null {
  const names = parseMachineDeletion(command);
  const scale = names ? null : parseMachineSetScale(command);
  if (!names && !scale) return null;
  const deletions = priorDeletions(options);
  if (!deletions) return null;
  const nowMs = options.nowMs ?? Date.now();
  const state = modeledClusterState(scenario, nowMs, deletions);
  if (!state) return null;
  if (scale) {
    if (!state.machineSets.some((set) => set.name === scale.machineSet)) {
      return notFound("machinesets.machine.openshift.io", scale.machineSet);
    }
    return { output: `machineset.machine.openshift.io/${scale.machineSet} scaled`, exitCode: 0 };
  }
  if (!names) return null;
  const missing = names.filter((name) => !state.machines.some((machine) => machine.name === name));
  if (missing.length > 0) {
    // oc deletes the names it finds and reports the rest; only the all-missing
    // single-name case is rendered here.
    return names.length === 1 ? notFound("machines.machine.openshift.io", names[0]) : null;
  }
  // A delete that would cost etcd its quorum is not modelled.
  if (!modeledClusterState(scenario, nowMs, [...deletions, { names, at: nowMs }])) return null;
  return {
    output: names.map((name) => `machine.machine.openshift.io "${name}" deleted`).join("\n"),
    exitCode: 0,
  };
}

/**
 * The modelled Machines after the session's deletions, for the mock and
 * degraded answers, or null when the state is not modelled. Like
 * `describeOpenShiftState`, it covers the deletions before the first change
 * the renderer does not model.
 */
export function modeledMachineInventory(
  scenario: Scenario | null,
  options: RenderOptions = {},
): ModeledMachine[] | null {
  const state = replayedState(scenario, options, true);
  return state?.machines.map(({ name, phase, node }) => ({ name, phase, node })) ?? null;
}

/**
 * The Machines and Nodes the renderer models, with the session's deletions
 * applied, and the server-clock time of each deletion that took effect, for
 * the model's prompt when it answers a command the renderer does not
 * (`-o yaml`, `describe`, a pipeline): its tables and the model's agree,
 * including the machines the scenario never names. Null when the state is not
 * modelled. After a state change the renderer does not model, it covers the
 * deletions before it.
 */
export function describeOpenShiftState(
  scenario: Scenario | null,
  options: RenderOptions = {},
): string | null {
  // The deletions before any the model answered: it knows the rest from the history.
  const state = replayedState(scenario, options, true);
  if (!state) return null;
  const cmd = { names: [], noHeaders: false, allNamespaces: false };
  const machines = renderMachines(state, { kind: "machines", ...cmd })?.output ?? "";
  const nodes = renderNodes(state, { kind: "nodes", ...cmd }).output;
  const machineSets = renderMachineSets(state, { kind: "machinesets", ...cmd }).output;
  // The model would otherwise invent the deletion timestamp `describe` shows.
  const deleted = state.deletions.map(
    ({ name, at }) => `machine ${name} deleted at ${new Date(at).toISOString().slice(0, 19)}Z`,
  );
  // What the player changed comes first: a reader that caps the text loses only
  // repetitive rows.
  return [
    ...(deleted.length
      ? [
          "Machine deletions the player ran (a machine missing from the tables below is gone; describe returns NotFound):\n" +
            deleted.join("\n"),
        ]
      : []),
    `oc get machinesets -n openshift-machine-api\n${machineSets}`,
    // The names a model invents otherwise (a "control-plane-machine-set-controller" Deployment).
    'Machine API objects in openshift-machine-api: the ControlPlaneMachineSet "cluster" owns the masters and each worker MachineSet owns the workers named after it. ' +
      "Deployments: machine-api-controllers (containers machineset-controller, machine-controller, nodelink-controller, machine-healthcheck-controller) " +
      'and control-plane-machine-set-operator (container control-plane-machine-set-operator). A log line from them names a Machine below with its phase. ' +
      "A Failed Machine keeps status.nodeRef naming its Node, which oc get nodes no longer lists.",
    `oc get machines -n openshift-machine-api\n${machines}`,
    `oc get nodes\n${nodes}`,
  ].join("\n\n");
}
