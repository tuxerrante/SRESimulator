/**
 * `oc logs` of the Machine API controllers, derived from the replayed Machine
 * fleet so the lines name the Machines and phases `oc get machines` shows.
 *
 * Messages, source lines (release-5.0) and verbosity follow the public sources:
 * - machine-controller (machine-api-operator pkg/controller/machine, with its
 *   drain controller and machine-api-provider-azure's actuator), klog at --v=3;
 * - machineset-controller (machine-api-operator pkg/controller/machineset), --v=3;
 * - control-plane-machine-set-operator (pkg/controllers/controlplanemachineset),
 *   klog textlogger at -v=2, RollingUpdate strategy, requeue every 5 seconds
 *   while it waits for a Machine.
 *
 * Every line comes from a fixed time: a lifecycle change, a requeue chained to
 * one, or a 10-minute resync or a retry since the incident. So two reads print
 * the same lines for the past they share; the log keeps the newest
 * MAX_LOG_LINES of them, as a rotated container log would.
 */
import { fnv1a, uuidOf } from "./stable-hash";
import { hasNodeRef, machineSetOf, type FleetTimeline, type MachineState } from "./openshift-machine-lifecycle";

type FleetSnapshot = ReturnType<FleetTimeline["at"]>;

export type ControllerLogKind = "control-plane-machine-set-operator" | "machine-controller" | "machineset-controller";

export interface ControllerLogInput {
  nowMs: number;
  /** The fleet over the session. */
  timeline: FleetTimeline;
  /** When the scenario's Machines went Failed. */
  failedAt: number;
  /** Machines whose Node was deleted under them: their nodeRef names a Node that is gone. */
  nodeLost: ReadonlySet<string>;
  /** Whether klog prints a repeated key once (klog v2.140 and later). */
  dedupKeys: boolean;
}

/** A line before its klog header is formatted: only the kept ones are. */
interface LogLine {
  atUs: number;
  severity: "I" | "W" | "E";
  source: string;
  message: string;
}

const NAMESPACE = "openshift-machine-api";
const RESYNC_MS = 10 * 60_000;
const CPMS_REQUEUE_MS = 5_000;
/** controller-runtime's per-item backoff ceiling, which a reconcile failing since the incident has reached. */
const ERROR_BACKOFF_MS = 1_000_000;
/** A container log keeps its newest lines: kubelet rotates the rest away. */
export const MAX_LOG_LINES = 500;

/** klog's header: `I1223 10:04:05.123456       1 controller.go:173] `. */
function header(severity: "I" | "W" | "E", atUs: number, source: string): string {
  const date = new Date(Math.floor(atUs / 1000));
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return (
    `${severity}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(atUs % 1_000_000, 6)}` +
    ` ${"1".padStart(7)} ${source}] `
  );
}

/** A burst of lines from one reconcile, a few microseconds apart, starting just after `atMs`. */
class Burst {
  private us: number;
  constructor(
    private readonly out: LogLine[],
    atMs: number,
    seed: string,
  ) {
    this.us = atMs * 1000 + 200 + (fnv1a(`${seed}@${atMs}`) % 700);
  }
  line(source: string, message: string, severity: "I" | "W" | "E" = "I"): this {
    this.us += 30 + (fnv1a(`${message}@${this.us}`) % 400);
    this.out.push({ atUs: this.us, severity, source, message });
    return this;
  }
}

interface Transition {
  at: number;
  before: MachineState | undefined;
  after: MachineState | undefined;
  prev: FleetSnapshot;
  next: FleetSnapshot;
}

/**
 * Every Machine that appears, changes phase, Node or etcd membership, or goes,
 * at the lifecycle's breakpoints: between two of them nothing changes. Later
 * ones are included, so a line scheduled from one is known before it is due.
 */
function transitions(snapshot: (at: number) => FleetSnapshot, timeline: FleetTimeline): Transition[] {
  const out: Transition[] = [];
  for (const at of timeline.breakpoints) {
    const prev = snapshot(at - 1);
    const next = snapshot(at);
    const before = new Map(prev.machines.map((machine) => [machine.name, machine]));
    const after = new Map(next.machines.map((machine) => [machine.name, machine]));
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      const [was, is] = [before.get(name), after.get(name)];
      if (was && is && was.phase === is.phase && was.node === is.node && was.member === is.member) continue;
      out.push({ at, before: was, after: is, prev, next });
    }
  }
  return out;
}

// --- machine-controller -----------------------------------------------------

const MACHINE = "controller.go";

function healthyResync(burst: Burst, name: string): void {
  burst
    .line(`${MACHINE}:173`, `${name}: reconciling Machine`)
    .line("actuator.go:247", `${name}: actuator checking if machine exists`)
    .line("reconciler.go:500", `Provisioning state is 'Succeeded' for machine ${name}`)
    .line(`${MACHINE}:357`, `${name}: reconciling machine triggers idempotent update`)
    .line("actuator.go:178", `Updating machine ${name}`);
}

function machineControllerLog(
  input: ControllerLogInput,
  all: readonly Transition[],
  snapshot: (at: number) => FleetSnapshot,
): LogLine[] {
  const out: LogLine[] = [];
  for (const { at, before, after } of all) {
    const name = (after ?? before)!.name;
    if (!before && after?.phase === "Provisioning") {
      // The first reconcile adds the finalizer and returns.
      new Burst(out, at, name).line(`${MACHINE}:173`, `${name}: reconciling Machine`);
      new Burst(out, at + 50, name)
        .line(`${MACHINE}:173`, `${name}: reconciling Machine`)
        .line("actuator.go:247", `${name}: actuator checking if machine exists`)
        .line(`${MACHINE}:417`, `${name}: setting phase to Provisioning and requeuing`)
        .line(`${MACHINE}:496`, `${name}: going into phase "Provisioning"`);
      new Burst(out, at + 150, name)
        .line(`${MACHINE}:173`, `${name}: reconciling Machine`)
        .line("actuator.go:247", `${name}: actuator checking if machine exists`)
        .line(`${MACHINE}:424`, `${name}: reconciling machine triggers idempotent create`)
        .line("actuator.go:90", `Creating machine ${name}`)
        .line(`${MACHINE}:436`, `${name}: created instance, requeuing`);
    } else if (after && (after.phase === "Provisioned" || after.phase === "Running") && before?.phase !== after.phase) {
      const burst = new Burst(out, at, name);
      healthyResync(burst, name);
      burst.line(`${MACHINE}:496`, `${name}: going into phase "${after.phase}"`);
      if (after.phase === "Provisioned") burst.line(`${MACHINE}:385`, `${name}: has no node yet, requeuing`);
    } else if (after?.phase === "Deleting" && before?.phase !== "Deleting") {
      const burst = new Burst(out, at, name)
        .line(`${MACHINE}:173`, `${name}: reconciling Machine`)
        .line(`${MACHINE}:496`, `${name}: going into phase "Deleting"`)
        .line(`${MACHINE}:275`, `${name}: reconciling machine triggers delete`)
        .line(`${MACHINE}:279`, `${name}: waiting for node to be drained before deleting instance`);
      // Without a nodeRef the drain controller skips the drain, and logs nothing.
      if (hasNodeRef(after) && after.drainedAt !== undefined) {
        // The etcd operator's EtcdQuorumOperator pre-drain hook holds a master until its member is gone.
        if (after.controlPlane && after.drainedAt > at) {
          burst.line("drain_controller.go:90", `${name}: not draining machine: lifecycle blocked by pre-drain hook`);
        }
        const drained = new Burst(out, after.drainedAt, `drain-${name}`);
        if (input.nodeLost.has(name)) {
          drained.line("drain_controller.go:133", `Could not find node from noderef, it may have already been deleted: ${name}`);
        } else {
          drained.line("drain_controller.go:191", `drain successful for machine "${name}"`);
        }
      }
    } else if (before && !after) {
      // Once drained, the controller deletes the VM and requeues until Azure has
      // removed it; a Failed Machine's VM is already gone.
      const drainedAt = before.drainedAt ?? at;
      const deleteRequest = (atMs: number) =>
        new Burst(out, atMs, name)
          .line(`${MACHINE}:173`, `${name}: reconciling Machine`)
          .line(`${MACHINE}:275`, `${name}: reconciling machine triggers delete`)
          .line("actuator.go:142", `Deleting machine ${name}`)
          .line("actuator.go:247", `${name}: actuator checking if machine exists`);
      if (!input.nodeLost.has(name) && drainedAt + 100 < at - 400) {
        deleteRequest(drainedAt + 100).line(
          `${MACHINE}:311`,
          `${name}: can't proceed deleting machine while cloud instance is being terminated, requeuing`,
        );
      }
      const burst = deleteRequest(at - 400);
      if (hasNodeRef(before)) {
        burst.line(`${MACHINE}:316`, `${name}: deleting node "${name}" for machine`);
        if (input.nodeLost.has(name)) burst.line(`${MACHINE}:444`, `Node "${name}" not found`);
      }
      burst.line(`${MACHINE}:330`, `${name}: machine deletion successful`);
    }
  }
  // The informer resyncs every 10 minutes and requeues every Machine at once; a
  // Failed one stops there. Shown since the incident.
  const offset = fnv1a("machine-controller-resync") % RESYNC_MS;
  const first = input.failedAt + ((((offset - input.failedAt) % RESYNC_MS) + RESYNC_MS) % RESYNC_MS);
  for (let at = first; at <= input.nowMs; at += RESYNC_MS) {
    const burst = new Burst(out, at, "resync");
    for (const machine of [...snapshot(at).machines].sort((a, b) => a.name.localeCompare(b.name))) {
      if (machine.phase === "Running") healthyResync(burst, machine.name);
      else if (machine.phase === "Failed") {
        burst
          .line(`${MACHINE}:173`, `${machine.name}: reconciling Machine`)
          .line(`${MACHINE}:335`, `${machine.name}: machine has gone "Failed" phase. It won't reconcile`, "W");
      }
    }
  }
  return out;
}

// --- machineset-controller --------------------------------------------------

const MACHINESET_KIND = "machine.openshift.io/v1beta1, Kind=MachineSet";

function machineSetControllerLog(all: readonly Transition[]): LogLine[] {
  const out: LogLine[] = [];
  const created = new Map<string, Transition[]>();
  const scaledDown = new Map<string, Transition[]>();
  for (const transition of all) {
    const { at, before, after, prev, next } = transition;
    const set = machineSetOf((after ?? before)!);
    if (!set) continue;
    const key = `${set}@${at}`;
    if (!before && after) created.set(key, [...(created.get(key) ?? []), transition]);
    const desiredBefore = prev.machineSets.find((entry) => entry.name === set)?.desired;
    const desiredAfter = next.machineSets.find((entry) => entry.name === set)?.desired;
    if (after?.phase === "Deleting" && before?.phase !== "Deleting" && desiredBefore !== undefined && desiredAfter! < desiredBefore) {
      scaledDown.set(key, [...(scaledDown.get(key) ?? []), transition]);
    }
  }
  const owned = (snapshot: FleetSnapshot, set: string) =>
    snapshot.machines.filter((machine) => machineSetOf(machine) === set && machine.phase !== "Deleting").length;
  for (const [key, group] of created) {
    const set = key.slice(0, key.lastIndexOf("@"));
    const { at, prev, next } = group[0];
    const desired = next.machineSets.find((entry) => entry.name === set)?.desired ?? 0;
    const current = owned(prev, set);
    const burst = new Burst(out, at - 1, set).line(
      "controller.go:361",
      `Too few replicas for ${MACHINESET_KIND} ${NAMESPACE}/${set}, need ${desired}, creating ${group.length}`,
    );
    group.forEach((_, i) =>
      burst.line(
        "controller.go:367",
        `Creating machine ${i + 1} of ${group.length}, ( spec.replicas(${desired}) > currentMachineCount(${current}) )`,
      ),
    );
  }
  for (const [key, group] of scaledDown) {
    const set = key.slice(0, key.lastIndexOf("@"));
    const { at, next } = group[0];
    const desired = next.machineSets.find((entry) => entry.name === set)?.desired ?? 0;
    new Burst(out, at - 1, set)
      .line("controller.go:386", `Too many replicas for ${MACHINESET_KIND} ${NAMESPACE}/${set}, need ${desired}, deleting ${group.length}`)
      // An installer MachineSet leaves spec.deletePolicy empty.
      .line("controller.go:393", "Found  delete policy");
  }
  return out;
}

// --- control-plane-machine-set-operator -------------------------------------

type KeyValue = [string, string | number];

/**
 * controller-runtime's logr values, as klog's textlogger prints them. With
 * `dedup`, as klog v2.140 does: a repeated identical pair is dropped, and a key
 * given a new value moves to its new place.
 */
function kv(values: readonly KeyValue[], dedup: boolean): string {
  const format = ([key, value]: KeyValue) => `${key}=${typeof value === "number" ? value : JSON.stringify(value)}`;
  if (!dedup) return values.map(format).join(" ");
  const kept: KeyValue[] = [];
  for (const pair of values) {
    const index = kept.findIndex(([key]) => key === pair[0]);
    if (index >= 0 && kept[index][1] === pair[1]) continue;
    if (index >= 0) kept.splice(index, 1);
    kept.push(pair);
  }
  return kept.map(format).join(" ");
}

function cpmsLog(input: ControllerLogInput, all: readonly Transition[], snapshot: (at: number) => FleetSnapshot): LogLine[] {
  const out: LogLine[] = [];
  const { dedupKeys, nodeLost, nowMs } = input;
  // The control plane indexes, as the original masters fill them before any change.
  const indexes = [...new Set(snapshot(-Infinity).machines.filter((machine) => machine.controlPlane).map((machine) => machine.slot))];
  indexes.sort((a, b) => a - b);
  const masterChanges = all.filter((transition) => (transition.after ?? transition.before)!.controlPlane);
  // The reconcile that creates a master does not see it yet.
  const creates = new Map<number, MachineState[]>();
  for (const { at, before, after } of masterChanges) {
    if (!before && after) creates.set(at, [...(creates.get(at) ?? []), after]);
  }
  // Ready as CPMS reads it: a Running Machine with a Ready Node, or a Deleting one whose Node is still there.
  const isReady = (machine: MachineState) =>
    (machine.phase === "Running" && machine.node !== null) || (machine.phase === "Deleting" && hasNodeRef(machine));

  /** One reconcile's lines; true when it waits for a Machine, and so requeues. */
  const reconcile = (at: number): boolean => {
    const created = new Set((creates.get(at) ?? []).map((machine) => machine.name));
    const masters = snapshot(at).machines.filter((machine) => machine.controlPlane && !created.has(machine.name));
    const logger: KeyValue[] = [
      ["controller", "controlplanemachineset"],
      ["reconcileID", uuidOf(`cpms-reconcile@${at}`)],
    ];
    const request: KeyValue[] = [...logger, ["namespace", NAMESPACE], ["name", "cluster"]];
    const message = (text: string, values: readonly KeyValue[]) => `"${text}" ${kv(values, dedupKeys)}`;
    const burst = new Burst(out, at, "cpms").line("controller.go:174", message("Reconciling control plane machine set", request));
    // isMachineReady Gets the Node a nodeRef names, and fails the whole reconcile when it is gone.
    const lost = masters.find((machine) => nodeLost.has(machine.name));
    if (lost) {
      const error =
        `error reconciling control plane machine set: error fetching machine info: could not generate machine info for machine ${lost.name}: ` +
        `error checking machine readiness: failed to get Node "${lost.name}": nodes "${lost.name}" not found`;
      burst
        .line("controller.go:175", message("Finished reconciling control plane machine set", request))
        .line("controller.go:494", message("Reconciler error", [["err", error], ...logger]), "E");
      return false;
    }
    const ready = masters.filter(isReady).length;
    const unavailable = indexes.filter((index) => !masters.some((machine) => machine.slot === index && isReady(machine))).length;
    burst.line(
      "status.go:119",
      message("Observed Machine Configuration", [
        ...request,
        ["observedGeneration", 1],
        ["replicas", masters.length],
        ["readyReplicas", ready],
        ["updatedReplicas", ready],
        ["unavailableReplicas", unavailable],
      ]),
    );
    const strategy: KeyValue[] = [...request, ["updateStrategy", "RollingUpdate"]];
    let waiting = false;
    for (const index of indexes) {
      const inIndex = masters.filter((machine) => machine.slot === index);
      const deleting = inIndex.filter((machine) => machine.phase === "Deleting");
      const readyOnes = inIndex.filter(isReady);
      const pending = inIndex.filter((machine) => !isReady(machine) && machine.phase !== "Deleting");
      const updatedNonDeleted = readyOnes.filter((machine) => machine.phase !== "Deleting");
      const about = (name: string): KeyValue[] => [...strategy, ["index", index], ["namespace", NAMESPACE], ["name", name]];
      if (readyOnes.length === 0 && pending.length > 0 && deleting.length === 0) {
        burst.line("updates.go:298", message("Waiting for machine to become ready", about(pending[0].name)));
        waiting = true;
      } else if (deleting.length > 0 && pending.length > 0) {
        burst.line(
          "updates.go:320",
          message("Waiting for replacement machine to become ready", [...about(deleting[0].name), ["replacementName", pending[0].name]]),
        );
        waiting = true;
      }
      if (deleting.length > 0 && updatedNonDeleted.length > 0) {
        burst.line("updates.go:340", message("Waiting for machine to be removed", about(deleting[0].name)));
      }
      const replacement = (creates.get(at) ?? []).find((machine) => machine.slot === index);
      if (replacement && pending.length === 0 && updatedNonDeleted.length === 0) {
        // An empty index has no Machine to name.
        const replaced = about(inIndex.length === 0 ? "<Unknown>" : deleting[0].name);
        burst
          .line(
            "provider.go:621",
            message("Created machine", [
              ...replaced,
              ["index", index],
              ["machineName", replacement.name],
              ["failureDomain", `AzureFailureDomain{Zone:${replacement.zone}}`],
            ]),
          )
          .line("updates.go:533", message("Created replacement machine", replaced));
      }
    }
    burst.line("controller.go:175", message("Finished reconciling control plane machine set", request));
    return waiting;
  };

  // Reconciles: each master change, the Machine-created event just after a
  // creation, and while a master's Node is lost, the backed-off retries since
  // the incident.
  const triggers = new Set<number>();
  for (const { at } of masterChanges) triggers.add(at);
  for (const at of creates.keys()) triggers.add(at + 20);
  for (let at = input.failedAt; at <= nowMs; at += ERROR_BACKOFF_MS) {
    if (snapshot(at).machines.some((machine) => machine.controlPlane && nodeLost.has(machine.name))) triggers.add(at);
  }
  const times = [...triggers].filter((at) => at <= nowMs).sort((a, b) => a - b);
  // A reconcile that waits requeues 5 seconds later. The queue keeps the
  // earliest pending requeue, so a change in between leaves the chain's grid.
  let requeueAt = Infinity;
  for (let i = 0; ; ) {
    const at = Math.min(times[i] ?? Infinity, requeueAt);
    if (at > nowMs) break;
    if (times[i] === at) i++;
    if (at === requeueAt) requeueAt = Infinity;
    if (reconcile(at)) requeueAt = Math.min(requeueAt, at + CPMS_REQUEUE_MS);
  }
  // A settled control plane logs only when something changes: show the incident's.
  if (out.length === 0) reconcile(input.failedAt);
  return out;
}

/** The container's log lines, oldest first: the last `tail`, and at most MAX_LOG_LINES. */
export function controllerLog(kind: ControllerLogKind, input: ControllerLogInput, tail?: number): string {
  const cache = new Map<number, FleetSnapshot>();
  const snapshot = (at: number) => {
    let found = cache.get(at);
    if (!found) cache.set(at, (found = input.timeline.at(at)));
    return found;
  };
  const all = transitions(snapshot, input.timeline);
  const lines =
    kind === "machine-controller"
      ? machineControllerLog(input, all, snapshot)
      : kind === "machineset-controller"
        ? machineSetControllerLog(all)
        : cpmsLog(input, all, snapshot);
  const keep = Math.min(tail ?? MAX_LOG_LINES, MAX_LOG_LINES);
  if (keep === 0) return "";
  return lines
    .filter((line) => line.atUs <= input.nowMs * 1000)
    .sort((a, b) => a.atUs - b.atUs)
    .slice(-keep)
    .map((line) => header(line.severity, line.atUs, line.source) + line.message)
    .join("\n");
}
