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

const DELETING_MS = 30_000;
const PROVISIONING_MS = 60_000;
const PROVISIONED_MS = 120_000;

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
  if (deletion === null) {
    const state = lifeStateAt(tracked, nowMs);
    return state ? [state] : [];
  }
  if (nowMs >= deletion.goneAt) return [];
  const before = lifeStateAt(tracked, deletion.at);
  if (!before) return [];
  const handingOver = nowMs < deletion.memberUntil;
  return [
    {
      ...before,
      phase: "Deleting",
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
  const name = deleted.controlPlane
    ? `${infraId}-${seed}-${index}`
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
  naming: { infraId: string; suffix: (seed: string) => string },
): MachineFleet {
  let unmodelled = false;
  const applied: { name: string; at: number }[] = [];
  const tracked: Tracked[] = fleet.map((machine) => ({
    machine,
    createdAt: null,
    deletion: null,
    replaces: null,
  }));
  const desired = new Map<string, number>();
  for (const machine of fleet) {
    const set = machineSetOf(machine);
    if (set) desired.set(set, (desired.get(set) ?? 0) + 1);
  }
  let added = 0;
  for (const deletion of [...deletions].sort((a, b) => a.at - b.at)) {
    if ("machineSet" in deletion) {
      const { machineSet, replicas, at } = deletion;
      // The set's live Machines: created by now and not being deleted.
      const owned = tracked.filter(
        (entry) =>
          entry.deletion === null &&
          machineSetOf(entry.machine) === machineSet &&
          (entry.createdAt === null || entry.createdAt <= at),
      );
      const template = owned[0]?.machine ?? fleet.find((machine) => machineSetOf(machine) === machineSet);
      if (!template) continue;
      desired.set(machineSet, replicas);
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
      deleted.deletion = { at: deletion.at, memberUntil: handover ? joinedAt : goneAt, goneAt };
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
    machineSets: [...desired].map(([name, count]) => ({ name, desired: count })),
  };
}
