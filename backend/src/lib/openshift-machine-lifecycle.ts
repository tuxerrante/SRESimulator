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

export type MachinePhase = "Running" | "Failed" | "Deleting" | "Provisioning" | "Provisioned";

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

export const DELETING_MS = 30_000;
export const PROVISIONING_MS = 60_000;
export const PROVISIONED_MS = 120_000;

interface Tracked {
  machine: MachineState;
  /** Null for the original fleet. */
  createdAt: number | null;
  deletedAt: number | null;
  /** When a deleted Machine is gone. */
  goneAt: number | null;
  /** Until when a deleted Machine keeps its etcd member (and, for a healthy master, its Node): the handover. */
  memberUntil: number | null;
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
  if (tracked.deletedAt === null) {
    const state = lifeStateAt(tracked, nowMs);
    return state ? [state] : [];
  }
  if (tracked.goneAt !== null && nowMs >= tracked.goneAt) return [];
  const before = lifeStateAt(tracked, tracked.deletedAt);
  if (!before) return [];
  return [
    {
      ...before,
      phase: "Deleting",
      member: before.member && tracked.memberUntil !== null && nowMs < tracked.memberUntil,
      // A master that handed over has left etcd and drained: its Node is gone.
      node:
        before.node && tracked.memberUntil !== null && nowMs < tracked.memberUntil
          ? "Ready,SchedulingDisabled"
          : null,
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
    : deleted.name.replace(/-[a-z0-9]{5}$/, `-${seed}`);
  return { ...deleted, name, phase: "Running", node: "Ready", member: deleted.controlPlane };
}

/** etcd keeps quorum while two of its three voters are reachable. */
const MIN_REACHABLE_VOTERS = 2;

export interface MachineFleet {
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
  deletions: readonly MachineDeletion[],
  nowMs: number,
  naming: { infraId: string; suffix: (seed: string) => string },
): MachineFleet {
  let unmodelled = false;
  const tracked: Tracked[] = fleet.map((machine) => ({
    machine,
    createdAt: null,
    deletedAt: null,
    goneAt: null,
    memberUntil: null,
    replaces: null,
  }));
  for (const deletion of [...deletions].sort((a, b) => a.at - b.at)) {
    for (const name of deletion.names) {
      const index = tracked.findIndex(
        (candidate) =>
          candidate.machine.name === name &&
          candidate.deletedAt === null &&
          (candidate.createdAt === null || candidate.createdAt <= deletion.at),
      );
      if (index < 0) continue;
      const [target] = materialise(tracked[index], deletion.at);
      if (target?.controlPlane) {
        const others = tracked
          .flatMap((entry) => materialise(entry, deletion.at))
          .filter(
            (machine) =>
              machine.controlPlane &&
              machine.member &&
              machine.node !== null &&
              machine.phase !== "Deleting" &&
              machine.name !== name,
          );
        if (others.length < MIN_REACHABLE_VOTERS) unmodelled = true;
      }
      // A healthy master hands over: its replacement starts now, and it keeps
      // its member until the replacement's has joined.
      const handover = target !== undefined && isVoter(target);
      const createdAt = handover ? deletion.at : deletion.at + DELETING_MS;
      const goneAt = (handover ? createdAt + PROVISIONED_MS : deletion.at) + DELETING_MS;
      const deleted = tracked[index];
      Object.assign(deleted, {
        deletedAt: deletion.at,
        memberUntil: handover ? createdAt + PROVISIONED_MS : goneAt,
        goneAt,
      });
      // A replacement deleted before it joined leaves its predecessor's
      // handover to the next replacement.
      const pending = deleted.replaces;
      const replaces = handover ? deleted : pending;
      if (pending && !handover) {
        pending.memberUntil = createdAt + PROVISIONED_MS;
        pending.goneAt = pending.memberUntil + DELETING_MS;
      }
      deleted.replaces = null;
      tracked.splice(index + 1, 0, {
        machine: replacementFor(deleted.machine, naming.suffix(name), naming.infraId),
        createdAt,
        deletedAt: null,
        goneAt: null,
        memberUntil: null,
        replaces,
      });
    }
  }

  // Replay elections at every moment a member can join, leave or go dark, so
  // the term only grows and a leader keeps its seat while it stays reachable.
  const changes = tracked
    .flatMap((entry) => [
      entry.deletedAt,
      entry.memberUntil,
      entry.goneAt,
      entry.createdAt === null ? null : entry.createdAt + PROVISIONED_MS,
    ])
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
  };
}
