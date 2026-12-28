# Platform versions

The game shows OpenShift (self-managed OpenShift Container Platform), ARO HCP
and AKS clusters. Every version it shows
comes from one module, [`shared/platform-versions.ts`](../shared/platform-versions.ts):

- `PLATFORM_VERSION_WINDOWS` lists the supported minors per platform
  explicitly (so a window that crosses a major, such as ARO HCP's, does not
  accept minors that no lifecycle page lists), and a pair of real consecutive
  patch releases for mock and demo data;
- `kubernetesMinorOf` maps a cluster version to the Kubernetes minor it runs
  (the OpenShift to Kubernetes table below), so mock node versions follow the
  session scenario's cluster version;
- `PLATFORM_VERSION_CHECK` records when the windows were read from upstream
  and when they are next due for review;
- `OPENSHIFT_DOCS_URL` is the OpenShift documentation version the in-game links
  and the knowledge base point at.

Readers: the scenario generator prompt and the AI scenario validator
(`backend/src/lib/prompts/scenario-generator.ts`, `backend/src/routes/scenario.ts`),
the catalog loader (`backend/src/lib/scenario-catalog.ts`), the mock AI
(`backend/src/lib/mock-ai.ts`), the README demo page
(`frontend/src/app/readme-demo/[state]/page.tsx`) and the platform docs links
(`shared/types/platform.ts`).

These are game content, not infrastructure pins. The k3s and Traefik versions
that run the game live in [`versions.env`](../versions.env); keeping the two
apart means a Renovate bump of k3s never changes what a player sees, and a
platform refresh never touches the deploy.

## Rules

- A minor belongs to a platform window when it is installable or upgradable on
  the check date and its end of life (the latest channel, EUS included) falls
  after `PLATFORM_VERSION_CHECK.reviewBy`. The window then stays valid until
  the next review.
- Every catalog scenario declares `validVersions` (`min` and `max` minors,
  nothing else: a plain interval, narrowed by the window's minors) next
  to its content. The loader refuses to start when that range leaves the
  platform window, or when `clusterContext.version` or an `upgradeHistory`
  version leaves the scenario's range or is not one of the window's minors.
  The range sits in the scenario file because it describes that file's
  failure mode: whoever edits the content sees and edits the range in the
  same diff.
- A generated scenario must keep `clusterContext.version` and every
  `upgradeHistory` version inside the platform window. Anything else is
  rejected and the request falls back to the catalog.
- `scripts/game-platform-versions.test.sh` (part of `make test-shell`) fails on
  a platform version literal in app source outside the module and the unit
  tests, and on an OpenShift docs link that is not on `OPENSHIFT_DOCS_URL`'s
  version. Knowledge base prose may still name historical versions
  ("fixed in 4.14.39"): those are facts about the past, not the version the
  game presents.

## Platform windows (verified 2026-12-13, review by 2027-03-13)

| Platform | Window | Sample upgrade | Why these bounds | Sources |
| --- | --- | --- | --- | --- |
| OpenShift | 4.21 to 5.0 | 5.0.3 to 5.0.4 (Kubernetes 1.36) | 5.0 is the latest stable release (GA 2026-11-03, full support to 2027-11-30, maintenance to 2028-11-30). 4.21 (maintenance to 2027-08-03) and 4.22 (GA 2026-06-09, maintenance to 2027-12-31) are still supported, so they stay. 4.20 is left out: it is the oldest supported minor and no scenario needs it. 5.0.3 to 5.0.4 is a direct edge in `stable-5.0`. | [Red Hat OpenShift life cycle](https://access.redhat.com/support/policy/updates/openshift), [life cycle API, OpenShift 5](https://access.redhat.com/product-life-cycles/api/v1/products?name=OpenShift%20Container%20Platform%205) and [OpenShift 4](https://access.redhat.com/product-life-cycles/api/v1/products?name=OpenShift%20Container%20Platform%204) (read 2026-12-14), [update graph `stable-5.0`](https://api.openshift.com/api/upgrades_info/v1/graph?channel=stable-5.0) |
| ARO HCP | 4.20 to 5.0 | 4.22.24 to 4.22.25 (Kubernetes 1.35) | The hosted calendar lists 4.20 (end of life 2027-04-21), 4.21 (2027-08-03), 4.22 (2027-12-31) and 5.0 (2028-11-30). ARO HCP went GA in November 2026 with 5.0 as an install option. | [ARO HCP support lifecycle](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle-hosted) (updated 2026-11-17), [ARO release notes](https://learn.microsoft.com/en-us/azure/openshift/azure-redhat-openshift-release-notes) |
| AKS | 1.35 to 1.37 | 1.36.3 to 1.36.5 | AKS supports N-2 GA minors: 1.37 (GA October 2026), 1.36, 1.35 (end of life March 2027). 1.34 reached end of life in November 2026 and is in platform support only; 1.38 GA is planned for February 2027. | [AKS supported Kubernetes versions](https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions) (updated 2026-10-21), [AKS release 2026-10-25](https://github.com/Azure/AKS/releases/tag/2026-10-25), [AKS release 2026-09-04](https://github.com/Azure/AKS/releases/tag/2026-09-04) |

The Red Hat [OpenShift life cycle page](https://access.redhat.com/support/policy/updates/openshift)
renders its table in the browser, so the dates were read from the life cycle API
linked above (OpenShift 5.0 GA 2026-11-03, 4.22 GA 2026-06-09).

Patch releases come from the OpenShift update graph
(`https://api.openshift.com/api/upgrades_info/v1/graph?channel=stable-4.21`,
and the same for `stable-4.20`, `stable-4.22` and `stable-5.0`); every
scenario upgrade pair below is a direct edge there. The Kubernetes minor per
OpenShift release comes from each release's "About this release" page:
[4.20](https://docs.redhat.com/en/documentation/red_hat_openshift/4.20/whats_new-rn_ocp_release_notes_about_this_release)
uses 1.33, [4.21](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/whats_new-rn_ocp_about_this_release)
1.34, [4.22](https://docs.redhat.com/en/documentation/red_hat_openshift/4.22/whats_new-rn_ocp_about_this_release)
1.35 and [5.0](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/whats_new-rn_ocp_about_this_release)
1.36.

OpenShift docs links use version 5.0, the latest stable release, which both
the OpenShift and the ARO HCP windows include. From 4.20 Red Hat publishes the docs under
`docs.redhat.com/en/documentation/red_hat_openshift/<version>/<topic>`;
`docs.openshift.com` and the `openshift_container_platform/<version>/html/...`
paths now redirect, and the old deep links no longer resolve to the same topic.
Every knowledge base link was checked on 2026-12-13 and returned HTTP 200 with
the expected page title (a made-up topic under the same prefix returns 404).

## Scenario ranges

| Scenario | Failure mode and what it relies on | Valid range | Evidence | Decision |
| --- | --- | --- | --- | --- |
| `openshift-easy-master-node-deleted` | A master VM is deleted in Azure outside the cluster; its Machine goes `Failed`; the `Active` control plane machine set replaces only a Machine that is deleted, so etcd runs on two members until someone deletes the failed Machine (removing its `spec.lifecycleHooks` if it stays `Deleting` over ten minutes). | 4.21 to 5.0 | On 5.0 the Machine API stays authoritative (Cluster API migration is Technology Preview, AWS only: [5.0 migration overview](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/configure-mapi_to_capi_migration_overview)). "When a control plane machine is deleted, the Operator creates a replacement"; a machine health check is what deletes unhealthy ones ([5.0 recovery of failed control plane machines](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/discover-cpmso_control_plane_recovery), [replacing a control plane machine](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/configure-cpmso_feat_replace)). A `Failed` phase and a stuck `Deleting` with the etcd lifecycle hook are documented in [recovering a degraded etcd Operator](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/troubleshoot-cpmso_ts_mhc_etcd_degraded). The lifecycle-hook removal is from [openshift-docs `cpmso-ts-mhc-etcd-degraded`](https://github.com/openshift/openshift-docs/blob/main/modules/cpmso-ts-mhc-etcd-degraded.adoc). Alerts `etcdMembersDown` (for 20m), `MachineWithNoRunningPhase` (for 60m) and `MachineWithoutValidNode` are real ([openshift/runbooks](https://github.com/openshift/runbooks/tree/master/alerts/cluster-etcd-operator), [machine-api-operator alert rules](https://github.com/openshift/machine-api-operator/blob/master/install/0000_90_machine-api-operator_04_alertrules.yaml)). | Rework: the control plane machine set auto-replaces a deleted Machine, so the story is now a VM deleted outside the cluster, a Machine left `Failed`, and a fix that deletes it once two etcd members are healthy; invented `ControlPlaneMachineMissing` replaced; versions 5.0.3 to 5.0.4. |
| `openshift-medium-mco-permissions-drift` | A file mode change under `/etc` on a worker trips Machine Config Daemon drift detection; node and pool go Degraded. | 4.21 to 5.0 | Drift detection validates file contents and permissions on 5.0 ([5.0 configuration drift detection](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/configure-machine_config_drift_detection)). The MCO ships no alert for a degraded pool ([MCO alert rules](https://github.com/openshift/machine-config-operator/blob/master/install/0000_90_machine-config_01_prometheus-rules.yaml)), so the scenario fires the cluster version operator's `ClusterOperatorDegraded` for `machine-config`. | Keep: invented `MachineConfigPoolDegraded` and `MachineConfigDaemonErrors` replaced by `ClusterOperatorDegraded`; versions 5.0.3 to 5.0.4. |
| `openshift-hard-etcd-quorum-loss` | Power event; one etcd member down for good and one flapping on slow fdatasync; quorum returns while the flapping member is up. Fix: replace the failed member inside a quorum window (delete its Machine, lifecycle-hook path), then diagnose the flapping member; `quorum-restore.sh` only if quorum stays lost. | 4.21 to 5.0 | Member replacement through the Machine and its etcd lifecycle hook ([openshift-docs `cpmso-ts-mhc-etcd-degraded`](https://github.com/openshift/openshift-docs/blob/main/modules/cpmso-ts-mhc-etcd-degraded.adoc)). [Restoring etcd quorum for HA clusters on 5.0](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/administer-dr_restoring_etcd_quorum_ha) still uses `quorum-restore.sh`, which can lose writes that were not replicated. Alerts `etcdMembersDown`, `etcdHighNumberOfLeaderChanges`, `etcdNoLeader` and `etcdHighFsyncDurations` and the `members are down (1)` message from [openshift/runbooks](https://github.com/openshift/runbooks/tree/master/alerts/cluster-etcd-operator). | Rework: teaching corrected from quorum restore to member replacement; leader and fsync alerts added; machine names use the `<infraID>-master-N` form; versions 5.0.3 to 5.0.4. |
| `aro-hcp-easy-guest-router-503-networkpolicy` | A deny-all NetworkPolicy in the guest cluster blocks router-to-pod traffic; Route returns 503. | 4.20 to 5.0 | The `allow-from-openshift-ingress` policy with `policy-group.network.openshift.io/ingress` is documented on [4.21](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/networking-nw_networkpolicy_multitenant_isolation) and the same topic exists for 4.20, 4.22 and 5.0. The [5.0 removed features](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/whats_new-rn_ocp_release_notes_removed_features) touch neither NetworkPolicy nor Routes. | Keep; versions moved to 5.0.3 to 5.0.4. |
| `aro-hcp-medium-nodepool-config-drift` | A node pool taint update reaches only nodes created afterwards; new nodes reject untolerated pods; scheduling skew and Pending pods. | 4.20 to 5.0 | "Label and taint updates apply only to newly created nodes ... doesn't trigger a rolling replacement" ([manage ARO HCP node pools](https://learn.microsoft.com/en-us/azure/openshift/howto-manage-hosted-node-pools)). | Adjust: the old story (a NodePool controller rejecting a setting and pausing a rollout) has no ARO HCP equivalent, because the ARM API validates node pool updates; versions moved to 4.22.24 to 4.22.25. |
| `aro-hcp-hard-guest-cluster-upgrade-boundary-stall` | A customer-started control plane y-stream upgrade stalls because no guest worker is Ready and schedulable; `activeVersions` shows both versions. | 4.20 to 4.22 | Z-stream control plane patches are applied by the service; y-stream upgrades are customer-initiated, one minor at a time, and need at least one healthy, schedulable worker ([upgrade an ARO HCP cluster](https://learn.microsoft.com/en-us/azure/openshift/howto-upgrade-cluster)). | Adjust: the old z-stream stall waiting on the guest contradicts automatic control plane patching; versions now 4.21.45 to 4.22.25 in progress. Capped at 4.22 because a 4.22 to 5.0 control plane path is not documented. |
| `aks-easy-image-pull-backoff` | A deployment cannot pull its image; `ImagePullBackOff` and `ErrImagePull` events. | 1.35 to 1.37 | Version-independent Kubernetes behaviour; the window comes from [AKS supported versions](https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions). | Keep; versions moved to 1.36.3 to 1.36.5. |
| `aks-medium-coredns-egress-break` | An egress firewall change blocks CoreDNS forwarding to the custom VNet DNS servers. | 1.35 to 1.36 | CoreDNS forwards through `/etc/resolv.conf` and is customised with `coredns-custom` ([customize CoreDNS](https://learn.microsoft.com/en-us/azure/aks/coredns-custom)). From 1.37 node pools default to LocalDNS `Preferred`, which changes the workload DNS path ([AKS upgrade options](https://learn.microsoft.com/en-us/azure/aks/upgrade-options#validate-localdns-and-custom-dns-before-upgrading-to-kubernetes-137), [LocalDNS](https://learn.microsoft.com/en-us/azure/aks/localdns-custom)). | Adjust: names the custom VNet DNS server and the firewall change; range stops at 1.36; versions moved to 1.35.7 to 1.35.9. |
| `aks-hard-nodepool-upgrade-pdb-deadlock` | A PDB with zero allowed disruptions plus anti-affinity blocks the drain; the upgrade fails with `UpgradeFailed` and leaves mixed node versions. | 1.35 to 1.37 | Drain timeout defaults to 30 minutes, then the upgrade fails and the pool is `Failed` ([troubleshoot UpgradeFailed from PDBs](https://learn.microsoft.com/en-us/troubleshoot/azure/azure-kubernetes/create-upgrade-delete/error-code-poddrainfailure), [AKS upgrade options](https://learn.microsoft.com/en-us/azure/aks/upgrade-options)). | Adjust: the upgrade now fails after the drain timeout instead of hanging for hours, events quote the real eviction and `UpgradeFailed` messages; versions 1.36.5 to 1.37.1 (failed). The default CNI change to Azure CNI Overlay ([CNI overview](https://learn.microsoft.com/en-us/azure/aks/concepts-network-cni-overview)) does not touch any AKS scenario. |

## Knowledge base changes

- OpenShift (self-managed) replaced ARO Classic: the platform notes moved to
  `knowledge_base/platforms/openshift/`, the shared OpenShift files point at
  the Red Hat life cycle page instead of the ARO one, and every OpenShift docs
  link moved from 4.21 to the same topic on 5.0. Each 5.0 link was fetched on
  2026-12-14 and returned HTTP 200 with the expected title.
- Every OpenShift docs link moved from `docs.openshift.com/container-platform/4.18`
  and `openshift_container_platform/4.18/html/...` to the matching 4.21 topic.
- The SDN to OVN-Kubernetes migration reference points at the
  [ARO migration guide](https://learn.microsoft.com/en-us/azure/openshift/howto-sdn-to-ovn):
  the migration only applies to 4.16 and older, so no current docs page fits.
- `EgressNetworkPolicy`, `NetNamespace` and `HostSubnet` belong to OpenShift
  SDN, which is gone from 4.17. The egress IP entry now uses the
  `k8s.ovn.org/egress-assignable` node label
  ([label a node for egress IPs](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/networking-nw_egress_ips_node)).
- The DNS resolution entry no longer injects the failure with a namespace
  egress policy: CoreDNS runs in `openshift-dns`, so a policy in the
  application namespace never touches its upstream forwarding. The entry now
  blocks UDP and TCP port 53 from the cluster subnets to the VNet's custom DNS
  server with an outbound NSG rule, which is the path ARO nodes' dnsmasq and
  CoreDNS actually use ([ARO custom DNS](https://learn.microsoft.com/en-us/azure/openshift/howto-custom-dns),
  [bring your own NSG](https://learn.microsoft.com/en-us/azure/openshift/howto-bring-nsg),
  [`dns-default` DaemonSet on release-4.21](https://github.com/openshift/cluster-dns-operator/blob/release-4.21/pkg/manifests/assets/dns/daemonset.yaml)).
- The ARO HCP platform notes gained the upgrade model and the node pool taint
  semantics; the AKS notes gained the `UpgradeFailed` drain behaviour and the
  LocalDNS default from 1.37.

## Not verified

- That an installer-provisioned Azure cluster on 5.0 generates the control
  plane machine set `Active`. The `master-node-deleted` fix assumes it is:
  with the control plane machine set `Inactive`, deleting the `Failed`
  Machine creates no replacement and the new Machine is created by hand.
- That no stock machine health check covers control plane machines on a new
  5.0 cluster; the scenario assumes none does.
- The ARO HCP control plane upgrade path from 4.22 to 5.0; the hard HCP
  scenario stays on 4.x until it is documented.
- Alert names that are not in [openshift/runbooks](https://github.com/openshift/runbooks/tree/master/alerts)
  (`HostedClusterUpgradeStalled`,
  `VersionSkewRisk`, the AKS alert names) are game-invented labels, not real
  Prometheus alerts.

## Refreshing

`.github/workflows/platform-version-refresh.yml` runs every Monday (and by
hand) and does the mechanical part with
`scripts/refresh-platform-versions.mjs`. Run the same thing locally with:

```bash
node scripts/refresh-platform-versions.mjs --windows --scenarios scenarios --check
```

Drop `--check` to write the changes. `--scenarios <dir>` can be repeated and
can point at a catalog outside this repository, with the same
`<platform>/<difficulty>/*.json` layout. `--data <dir>` reads the upstream
files from a folder instead of the network, and `--report <file>` saves the
report. The exit code is 0 when done, 1 when `--check` finds changes, 2 on an
error.

### What the script changes

| Item | Rule |
| --- | --- |
| Drop a minor | Its end of life is on or before today + 90 days. OpenShift counts Extended Update Support. ARO HCP does not (the hosted calendar has none). AKS counts community support, not LTS. |
| Add a minor | OpenShift and AKS only: it is newer than the window, released, and in support past the next review. OpenShift also needs two patches in its stable channel and a readable Kubernetes minor. Older minors that a person left out stay out. |
| Sample upgrade | Moves to the last two patches of the same OpenShift minor. |
| Docs version | Moves only when a newer OpenShift minor joins the window. |
| Check dates | Move when something above changes, or in the last 30 days before the review. |
| Scenario patches | The story's versions move to the newest patches of the same minor, in the fields and in the text. Steps, order and status stay the same. A patch never goes back. |
| Scenario range | Shrinks to the window. It never grows: a person must confirm that the failure still happens on a new minor. |
| Scenario on a dropped minor | All its minors shift by the same number of releases inside `validVersions`, so an upgrade across minors stays one. If it does not fit, the file stays as it is and the report says so. |

Everything else goes in the report under "Needs a person": new minors that a
scenario does not cover yet (this includes ranges that stop early on purpose),
scenarios with no supported minor left, new minors for ARO HCP, docs links to
move, and the evidence tables above. For a scenario that moved, it also lists
versions in the text that may no longer fit, a patch in the text that the story
moved past (the failure may be fixed there), and a new path across minors. The
bot does not edit this file, so the versions quoted in the tables are the ones
from the last review by hand.

### Data sources and their limits

- Dates: the [OpenShift](https://github.com/endoflife-date/endoflife.date/blob/master/products/red-hat-openshift.md)
  and [AKS](https://github.com/endoflife-date/endoflife.date/blob/master/products/azure-kubernetes-service.md)
  pages of endoflife.date. It is a community copy of the vendor pages, so
  check a dropped or added minor on the vendor page.
- OpenShift patches: the stable channels in
  [cincinnati-graph-data](https://github.com/openshift/cincinnati-graph-data/tree/master/channels).
  They list versions, not dates or upgrade edges. The last two patches are
  real releases, but **the edge between them is not proven**; the same is true
  for a pair that crosses a minor. Check it in the update graph when it
  matters.
- Kubernetes minor of a new OpenShift minor: the version label in the
  `openshift/kubernetes` release branch.
- AKS patches: there is no open list we can trust. A patch stays while its
  minor is supported. A scenario that must move takes the AKS sample pair if
  it fits, otherwise the report asks for a person.

If a page is missing, empty or has an unexpected shape, the script stops and
changes nothing.

### The bot's pull request

The workflow keeps one pull request on `bot/platform-version-refresh`, with the
report and the test result in its body. When only a person can act, the same
report goes to one issue; close the issue once read, and it opens again only
if the list changes. If a person pushes a commit to the bot branch, the
workflow stops updating it until that pull request is merged or closed.

CI does not run by itself on a pull request opened or updated with
`GITHUB_TOKEN`: GitHub holds the runs until a person with write access
[approves them](https://docs.github.com/en/actions/concepts/security/github_token),
so `ci-gate` stays pending. Do one of these, again after each update by the bot:

- select **Approve workflows to run** in the merge box (simplest);
- close and reopen the pull request, if the button is missing;
- push a commit to the branch, for example the docs edits the report asks for.

The repository setting "Allow GitHub Actions to create and approve pull
requests" (Settings, Actions, General) must be on, or opening the pull request
fails.

### By hand

Review the windows every quarter, by `PLATFORM_VERSION_CHECK.reviewBy`. After
that date `scripts/game-platform-versions.test.sh` prints a warning in
`make test-shell` (and CI) but does not fail the build.

1. Read the lifecycle sources in the windows table and compare them with what
   the bot proposed.
2. Work through the "Needs a person" list. For each scenario, re-check its
   failure mode on the new minor, then update its `validVersions` and the
   table above, or retire it.
3. Re-point the knowledge base docs links if the docs version changed and
   check that each one still opens the same topic.
4. Run `make test` and `make test-shell`.

Renovate does not fit: it moves pins, and these are support windows whose
scenarios must be re-checked before a range can grow.
