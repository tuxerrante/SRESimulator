# OpenShift Platform Operations

## Investigation posture

OpenShift sessions assume a self-managed OpenShift Container Platform cluster
installed on Azure virtual machines by the installer (IPI). The customer owns
the control plane, the machines and the upgrades. `oc` is the primary cluster
CLI, while KQL (Azure Monitor and Log Analytics) and the Dashboard surface
operational clues.

## High-signal areas

- Machine API health and machine lifecycle drift. The Machine API stays the
  authoritative API; Cluster API migration is Technology Preview only.
- The `ControlPlaneMachineSet` (`oc get controlplanemachineset -n
  openshift-machine-api`). When it is `Active`, deleting a control plane
  Machine makes the operator create a replacement; a Machine whose VM vanished
  sits in phase `Failed` until someone deletes it or a machine health check
  does.
- Cluster operators such as `machine-config`, `kube-apiserver`, `etcd` and
  `control-plane-machine-set`.
- Routes, ingress canaries, and control plane node readiness.
- Upgrade history when cluster versions or operators appear inconsistent.

## Common clues

- A control plane Machine in phase `Failed` after its VM was deleted outside
  the cluster, with `etcdMembersDown` firing.
- A Machine stuck in `Deleting` because the etcd lifecycle hook waits for the
  member to be removed.
- Machine Config Daemon drift (`mode mismatch for file`) when host permissions
  change by hand.
- Route and ingress symptoms that begin after NetworkPolicy or egress changes.
- Etcd quorum or kube-apiserver latency spikes after host outages.
- One etcd member down and another flapping (`etcdHighNumberOfLeaderChanges`,
  `etcdNoLeader`): replace the failed member while quorum is up, then look at
  the flapping member's fsync latency; `quorum-restore.sh` is the last resort.
- The ClusterOperator is `etcd`; `cluster-etcd-operator` is its deployment in
  `openshift-etcd-operator`.

## Command vocabulary

- Use `oc get nodes`, `oc get machines -n openshift-machine-api -o wide`, and
  `oc describe machine ...` when machine-level evidence is relevant.
- Check `oc get co etcd` and the etcd member list before deleting any control
  plane Machine: replacing one member needs the other two healthy.
- Prefer cluster operator status and events before proposing destructive fixes.
- Treat Dashboard as the canonical read-only surface; legacy Geneva wording may
  appear only in older fixtures.
