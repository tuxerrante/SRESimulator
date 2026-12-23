/**
 * Machine lifecycle for the deterministic OpenShift renderer: what the Machine
 * API shows after `oc delete machine`. Pure state math over the player's
 * deletions and the clock, so every replica answers the same way for the same
 * history.
 *
 * A deleted Machine sits in phase Deleting until its finalizers run, then is
 * gone, and its MachineSet (workers) or the ControlPlaneMachineSet (masters)
 * creates a replacement that moves through Provisioning and Provisioned before
 * the Node joins and the Machine is Running.
 *
 * A healthy master is replaced first: the ControlPlaneMachineSet creates its
 * replacement at deletion time, and the etcd operator's deletion hook keeps the
 * old Machine and its etcd member until the replacement's member has joined.
 * A Failed master's member is unreachable: the etcd operator removes it, and
 * then the hook, shortly after the deletion.
 */

type MachinePhase = "Running" | "Failed" | "Deleting" | "Provisioning" | "Provisioned";

export interface MachineState {
  name: string;
  controlPlane: boolean;
  phase: MachinePhase;
  /** The Node's STATUS, or null when the Machine has no Node. */
  node: "Ready" | "Ready,SchedulingDisabled" | null;
  /** Whether the Machine is an etcd member (control plane only). */
  member: boolean;
  zone: number;
  ip: string;
  /** Position among the control plane (or worker) slots; a replacement keeps its predecessor's. */
  slot: number;
  /** Milliseconds since the Machine was created; undefined for the original fleet. */
  ageMs?: number;
  /** Milliseconds since the Node joined; undefined for the original fleet. */
  nodeAgeMs?: number;
  /**
   * For a Deleting Machine, when the drain controller let it go on: at once
   * without a nodeRef, once the etcd operator's pre-drain hook is gone for a
   * master, after the drain otherwise.
   */
  drainedAt?: number;
}

export interface MachineDeletion {
  names: string[];
  /** Server-clock time the delete ran. */
  at: number;
}

/** `oc scale machineset NAME --replicas=N`. */
export interface MachineSetScale {
  machineSet: string;
  replicas: number;
  /** Server-clock time the scale ran. */
  at: number;
}

export type MachineEvent = MachineDeletion | MachineSetScale;

const WORKER_SUFFIX = /-[a-z0-9]{5}$/;

/** The MachineSet that owns a worker Machine: its name without the random suffix; null for a master. */
export function machineSetOf(machine: Pick<MachineState, "name" | "controlPlane">): string | null {
  return machine.controlPlane || !WORKER_SUFFIX.test(machine.name) ? null : machine.name.replace(WORKER_SUFFIX, "");
}

const DELETING_MS = 3_000;
export const PROVISIONING_MS = 6_000;
const PROVISIONED_MS = 12_000;
/** How long the drain controller takes to drain a Node. */
const DRAIN_MS = 900;
/** How long the etcd operator takes to remove an unreachable member of a deleted master. */
const MEMBER_REMOVAL_MS = 1_500;

interface Tracked {
  machine: MachineState;
  /** Null for the original fleet. */
  createdAt: number | null;
  deletion: {
    at: number;
    /** Until when the Machine keeps its etcd member (and, for a healthy master, its Node): the handover. */
    memberUntil: number;
    /** When the Machine is gone. */
    goneAt: number;
  } | null;
  /** The healthy master this replacement takes over from, while that handover is pending. */
  replaces: Tracked | null;
}

/** Whether status.nodeRef is set: once a Node joined, and never cleared. */
export function hasNodeRef(machine: Pick<MachineState, "ageMs" | "nodeAgeMs">): boolean {
  return machine.ageMs === undefined || machine.nodeAgeMs !== undefined;
}

/** The Machine as it looks at `at`, ignoring deletion; null before it exists. */
function lifeStateAt(tracked: Tracked, at: number): MachineState | null {
  const { machine, createdAt } = tracked;
  if (createdAt === null) return machine;
  const elapsed = at - createdAt;
  if (elapsed < 0) return null;
  if (elapsed < PROVISIONING_MS) {
    return { ...machine, phase: "Provisioning", node: null, member: false, ageMs: elapsed };
  }
  if (elapsed < PROVISIONED_MS) {
    return { ...machine, phase: "Provisioned", node: null, member: false, ageMs: elapsed };
  }
  return {
    ...machine,
    phase: "Running",
    node: "Ready",
    member: machine.controlPlane,
    ageMs: elapsed,
    nodeAgeMs: elapsed - PROVISIONED_MS,
  };
}

function materialise(tracked: Tracked, nowMs: number): MachineState[] {
  const { deletion } = tracked;
  // A deletion still to come, in a replay of the whole session read at an earlier time.
  if (deletion === null || nowMs < deletion.at) {
    const state = lifeStateAt(tracked, nowMs);
    return state ? [state] : [];
  }
  if (nowMs >= deletion.goneAt) return [];
  const before = lifeStateAt(tracked, deletion.at);
  if (!before) return [];
  const handingOver = nowMs < deletion.memberUntil;
  const nodeRef = hasNodeRef(before);
  return [
    {
      ...before,
      phase: "Deleting",
      drainedAt: !nodeRef
        ? deletion.at
        : before.controlPlane && before.member
          ? deletion.memberUntil
          : deletion.at + DRAIN_MS,
      member: before.member && handingOver,
      // A master that handed over has left etcd and drained: its Node is gone.
      node: before.node && handingOver ? "Ready,SchedulingDisabled" : null,
      ageMs: tracked.createdAt === null ? undefined : nowMs - tracked.createdAt,
      nodeAgeMs:
        tracked.createdAt === null || before.nodeAgeMs === undefined
          ? undefined
          : nowMs - tracked.createdAt - PROVISIONED_MS,
    },
  ];
}

/** The Machine a MachineSet or the control plane machine set creates for a deleted one. */
function replacementFor(deleted: MachineState, seed: string, infraId: string): MachineState {
  const index = deleted.name.match(/-(\d+)$/)?.[1] ?? "0";
  // The ControlPlaneMachineSet names it <cluster ID>-<role>-<random>-<index>.
  const name = deleted.controlPlane
    ? `${infraId}-master-${seed}-${index}`
    : deleted.name.replace(WORKER_SUFFIX, `-${seed}`);
  return { ...deleted, name, phase: "Running", node: "Ready", member: deleted.controlPlane };
}

/** etcd keeps quorum while two of its three voters are reachable. */
const MIN_REACHABLE_VOTERS = 2;

interface MachineFleet {
  machines: MachineState[];
  /**
   * True when a deletion would leave etcd without quorum. Replacing a member
   * then needs recovery the model has to improvise, so the caller hands the
   * session over instead of showing a replacement that could not happen.
   */
  unmodelled: boolean;
  /** The etcd leader at the time asked for, replayed through every membership change. */
  etcdLeader: string | null;
  /** Its raft term: one more for each change of leader. */
  raftTerm: number;
  /** Each worker MachineSet's desired replicas, in the order first seen. */
  machineSets: { name: string; desired: number }[];
  /** The deletions that took effect, oldest first: a repeat or an unknown name is not one. */
  applied: { name: string; at: number }[];
}

/** A reachable etcd voter. */
function isVoter(machine: MachineState): boolean {
  return machine.controlPlane && machine.member && machine.node !== null;
}

/** The member that wins an election: an original by slot, else the longest joined. */
function electLeader(machines: readonly MachineState[]): MachineState | null {
  return (
    machines
      .filter(isVoter)
      .sort((a, b) => (b.ageMs ?? Infinity) - (a.ageMs ?? Infinity) || a.slot - b.slot)[0] ?? null
  );
}

/**
 * The fleet at `nowMs` after the deletions. `naming.suffix` turns the deleted
 * Machine's name into the five random characters Machine API appends to its
 * replacement; it must not depend on the clock, so every read names the
 * replacement the same.
 */
export function applyMachineDeletions(
  fleet: readonly MachineState[],
  deletions: readonly MachineEvent[],
  nowMs: number,
  naming: Naming,
): MachineFleet {
  const { tracked, unmodelled, applied, desiredAt } = replay(fleet, deletions, naming);

  // Replay elections at every moment a member can join, leave or go dark, so
  // the term only grows and a leader keeps its seat while it stays reachable.
  const changes = [
    ...new Set(
      tracked.flatMap((entry) => [
        entry.deletion?.at ?? null,
        entry.deletion?.memberUntil ?? null,
        entry.deletion?.goneAt ?? null,
        entry.createdAt === null ? null : entry.createdAt + PROVISIONED_MS,
      ]),
    ),
  ]
    .filter((at): at is number => at !== null && at <= nowMs)
    .sort((a, b) => a - b);
  const initial = electLeader(fleet);
  let leader = initial?.name ?? null;
  let elections = 0;
  for (const at of changes) {
    const machines = tracked.flatMap((entry) => materialise(entry, at));
    if (machines.some((machine) => machine.name === leader && isVoter(machine))) continue;
    leader = electLeader(machines)?.name ?? null;
    elections++;
  }
  const controlPlane = fleet.filter((machine) => machine.controlPlane).length;
  return {
    machines: tracked.flatMap((entry) => materialise(entry, nowMs)),
    unmodelled,
    etcdLeader: leader,
    raftTerm: 4 + controlPlane + (initial?.slot ?? 0) + elections,
    applied,
    machineSets: desiredAt(Infinity),
  };
}

export interface FleetTimeline {
  /** The Machines, and each worker MachineSet's desired replicas, at a time. */
  at(atMs: number): { machines: MachineState[]; machineSets: { name: string; desired: number }[] };
  /** Every time a Machine appears, changes phase, Node, etcd membership or drain, or goes; oldest first. */
  breakpoints: number[];
}

/**
 * The fleet over the whole session from one replay of its events, or null
 * when they are not modelled. A read at an earlier time sees only the events
 * made by then, as `applyMachineDeletions` would with those events alone.
 */
export function machineTimeline(
  fleet: readonly MachineState[],
  deletions: readonly MachineEvent[],
  naming: Naming,
): FleetTimeline | null {
  const { tracked, unmodelled, desiredAt } = replay(fleet, deletions, naming);
  if (unmodelled) return null;
  const breakpoints = new Set<number>();
  for (const { createdAt, deletion } of tracked) {
    if (createdAt !== null) [0, PROVISIONING_MS, PROVISIONED_MS].forEach((offset) => breakpoints.add(createdAt + offset));
    if (deletion) {
      [deletion.at, deletion.at + DRAIN_MS, deletion.memberUntil, deletion.goneAt].forEach((at) => breakpoints.add(at));
    }
  }
  return {
    at: (atMs) => ({ machines: tracked.flatMap((entry) => materialise(entry, atMs)), machineSets: desiredAt(atMs) }),
    breakpoints: [...breakpoints].sort((a, b) => a - b),
  };
}

type Naming = { infraId: string; suffix: (seed: string) => string };

/** Every event applied to the fleet, in time order. */
function replay(fleet: readonly MachineState[], deletions: readonly MachineEvent[], naming: Naming) {
  let unmodelled = false;
  const applied: { name: string; at: number }[] = [];
  const scales: MachineSetScale[] = [];
  const tracked: Tracked[] = fleet.map((machine) => ({
    machine,
    createdAt: null,
    deletion: null,
    replaces: null,
  }));
  // Each worker MachineSet's replicas before any scale: its Machines in the fleet.
  const initialDesired = new Map<string, number>();
  for (const machine of fleet) {
    const set = machineSetOf(machine);
    if (set) initialDesired.set(set, (initialDesired.get(set) ?? 0) + 1);
  }
  let added = 0;
  for (const deletion of [...deletions].sort((a, b) => a.at - b.at)) {
    if ("machineSet" in deletion) {
      const { machineSet, replicas, at } = deletion;
      // The set's Machines not being deleted, a replacement still to come included.
      const owned = tracked.filter(
        (entry) => entry.deletion === null && machineSetOf(entry.machine) === machineSet,
      );
      const template = owned[0]?.machine ?? fleet.find((machine) => machineSetOf(machine) === machineSet);
      if (!template) continue;
      scales.push(deletion);
      // Scaling down removes Machines without a Node first, then the newest.
      const doomed = [...owned]
        .sort(
          (a, b) =>
            Number(lifeStateAt(a, at)?.node !== null) - Number(lifeStateAt(b, at)?.node !== null) ||
            (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity),
        )
        .slice(0, Math.max(0, owned.length - replicas));
      for (const entry of doomed) {
        entry.deletion = { at, memberUntil: at + DELETING_MS, goneAt: at + DELETING_MS };
        applied.push({ name: entry.machine.name, at });
      }
      for (let i = owned.length; i < replicas; i++) {
        const name = `${machineSet}-${naming.suffix(`${machineSet}@${at}#${i}`)}`;
        tracked.push({
          machine: {
            ...template,
            name,
            phase: "Running",
            node: "Ready",
            member: false,
            ip: `10.0.129.${4 + added++}`,
          },
          createdAt: at,
          deletion: null,
          replaces: null,
        });
      }
      continue;
    }
    for (const name of deletion.names) {
      const index = tracked.findIndex(
        (candidate) =>
          candidate.machine.name === name &&
          candidate.deletion === null &&
          (candidate.createdAt === null || candidate.createdAt <= deletion.at),
      );
      if (index < 0) continue;
      applied.push({ name, at: deletion.at });
      const deleted = tracked[index];
      const [target] = materialise(deleted, deletion.at);
      if (target?.controlPlane) {
        const others = tracked
          .flatMap((entry) => materialise(entry, deletion.at))
          .filter((machine) => isVoter(machine) && machine.phase !== "Deleting" && machine.name !== name);
        if (others.length < MIN_REACHABLE_VOTERS) unmodelled = true;
      }
      // A healthy master hands over: its replacement starts now, and it keeps
      // its member until the replacement's has joined.
      const handover = target !== undefined && isVoter(target);
      const createdAt = handover ? deletion.at : deletion.at + DELETING_MS;
      const joinedAt = createdAt + PROVISIONED_MS;
      const goneAt = (handover ? joinedAt : deletion.at) + DELETING_MS;
      // A Failed master's unreachable member goes first, then the hook that holds its drain.
      const memberUntil = handover ? joinedAt : target?.controlPlane && target.member ? deletion.at + MEMBER_REMOVAL_MS : goneAt;
      deleted.deletion = { at: deletion.at, memberUntil, goneAt };
      // A replacement deleted before it joined leaves its predecessor's
      // handover to the next replacement.
      const pending = deleted.replaces;
      if (pending?.deletion && !handover) {
        pending.deletion.memberUntil = joinedAt;
        pending.deletion.goneAt = joinedAt + DELETING_MS;
      }
      deleted.replaces = null;
      tracked.splice(index + 1, 0, {
        machine: replacementFor(deleted.machine, naming.suffix(name), naming.infraId),
        createdAt,
        deletion: null,
        replaces: handover ? deleted : pending,
      });
    }
  }

  const desiredAt = (atMs: number) => {
    const counts = new Map(initialDesired);
    for (const scale of scales) if (scale.at <= atMs) counts.set(scale.machineSet, scale.replicas);
    return [...counts].map(([name, count]) => ({ name, desired: count }));
  };
  return { tracked, unmodelled, applied, desiredAt };
}
