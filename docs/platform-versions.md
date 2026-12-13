# Platform versions

The game shows ARO Classic, ARO HCP and AKS clusters. Every version it shows
comes from one module, [`shared/platform-versions.ts`](../shared/platform-versions.ts):

- `PLATFORM_VERSION_WINDOWS` holds the supported minor range per platform, a
  pair of real consecutive patch releases for mock and demo data, and the
  Kubernetes minor that release ships;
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
- Every catalog scenario declares `validVersions` (`min` and `max` minors) next
  to its content. The loader refuses to start when that range leaves the
  platform window, or when `clusterContext.version` or an `upgradeHistory`
  version leaves the scenario's range. The range sits in the scenario file
  because it describes that file's failure mode: whoever edits the content
  sees and edits the range in the same diff.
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
| ARO Classic | 4.20 to 4.21 | 4.21.44 to 4.21.45 (Kubernetes 1.34) | 4.21 is the newest installable minor (install availability 2026-08-17, end of life 2027-08-03). 4.20 ends 2027-04-21 on stable and 2027-10-21 on EUS. 4.22 is "Coming soon" for install. 4.19 ends 2026-12-17 and 4.18 (EUS only) ends 2027-02-25, both before the next review. | [ARO support lifecycle](https://learn.microsoft.com/en-us/azure/openshift/support-lifecycle) (updated 2026-11-17), [ARO release notes](https://learn.microsoft.com/en-us/azure/openshift/azure-redhat-openshift-release-notes) (updated 2026-12-12), [Red Hat life cycle API](https://access.redhat.com/product-life-cycles/api/v1/products?name=OpenShift%20Container%20Platform%204) |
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

OpenShift docs links use version 4.21, the newest minor both ARO
architectures support. From 4.20 Red Hat publishes the docs under
`docs.redhat.com/en/documentation/red_hat_openshift/<version>/<topic>`;
`docs.openshift.com` and the `openshift_container_platform/<version>/html/...`
paths now redirect, and the old deep links no longer resolve to the same topic.
Every knowledge base link was checked on 2026-12-13 and returned HTTP 200 with
the expected page title (a made-up topic under the same prefix returns 404).

## Scenario ranges

| Scenario | Failure mode and what it relies on | Valid range | Evidence | Decision |
| --- | --- | --- | --- | --- |
| `aro-classic-easy-master-node-deleted` | A master VM is deleted; the Machine API (`openshift-machine-api`, `oc get machines`) has no healthy replacement. | 4.20 to 4.21 | On 4.21 the Machine API stays authoritative; Cluster API migration needs the `TechPreviewNoUpgrade` feature set ([Machine API to Cluster API resource migration](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/configure-mapi_to_capi_migration_overview)). Control plane machine sets manage only `openshift-machine-api` objects ([CPMS overview](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/administer-cpmso_overview)). | Keep; versions moved to 4.21.44 to 4.21.45. |
| `aro-classic-medium-mco-permissions-drift` | A file mode change under `/etc` on a worker trips Machine Config Daemon drift detection; node and pool go Degraded. | 4.20 to 4.21 | Drift detection checks content and permissions of files a MachineConfig writes, then degrades the node and pool ([configuration drift detection](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/configure-machine_config_drift_detection)). The message is `mode mismatch for file` ([MCO release-4.21 source](https://github.com/openshift/machine-config-operator/blob/release-4.21/pkg/daemon/on_disk_validation.go)). | Adjust: the event now quotes the real MCD message for a MachineConfig-managed file (`/etc/containers/registries.conf`); versions moved to 4.20.48 to 4.20.49. |
| `aro-classic-hard-etcd-quorum-loss` | Power event; one etcd member down and one flapping; quorum lost intermittently; recovery via quorum restore. | 4.20 to 4.21 | [Restoring etcd quorum for HA clusters](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/administer-dr_restoring_etcd_quorum_ha) (`quorum-restore.sh`, two of three members needed). Alert names from [openshift/runbooks](https://github.com/openshift/runbooks/tree/master/alerts/cluster-etcd-operator). | Adjust: two members "unhealthy" with an API that still answers was impossible on a three-member cluster, so one member is down and one flaps; alerts renamed to the real `etcdMembersDown` and `KubeAPIErrorBudgetBurn`; versions moved to 4.20.48 to 4.20.49. |
| `aro-hcp-easy-guest-router-503-networkpolicy` | A deny-all NetworkPolicy in the guest cluster blocks router-to-pod traffic; Route returns 503. | 4.20 to 5.0 | The `allow-from-openshift-ingress` policy with `policy-group.network.openshift.io/ingress` is documented on [4.21](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/networking-nw_networkpolicy_multitenant_isolation) and the same topic exists for 4.20, 4.22 and 5.0. The [5.0 removed features](https://docs.redhat.com/en/documentation/red_hat_openshift/5.0/whats_new-rn_ocp_release_notes_removed_features) touch neither NetworkPolicy nor Routes. | Keep; versions moved to 5.0.3 to 5.0.4. |
| `aro-hcp-medium-nodepool-config-drift` | A node pool taint update reaches only nodes created afterwards; new nodes reject untolerated pods; scheduling skew and Pending pods. | 4.20 to 5.0 | "Label and taint updates apply only to newly created nodes ... doesn't trigger a rolling replacement" ([manage ARO HCP node pools](https://learn.microsoft.com/en-us/azure/openshift/howto-manage-hosted-node-pools)). | Adjust: the old story (a NodePool controller rejecting a setting and pausing a rollout) has no ARO HCP equivalent, because the ARM API validates node pool updates; versions moved to 4.22.24 to 4.22.25. |
| `aro-hcp-hard-guest-cluster-upgrade-boundary-stall` | A customer-started control plane y-stream upgrade stalls because no guest worker is Ready and schedulable; `activeVersions` shows both versions. | 4.20 to 4.22 | Z-stream control plane patches are applied by the service; y-stream upgrades are customer-initiated, one minor at a time, and need at least one healthy, schedulable worker ([upgrade an ARO HCP cluster](https://learn.microsoft.com/en-us/azure/openshift/howto-upgrade-cluster)). | Adjust: the old z-stream stall waiting on the guest contradicts automatic control plane patching; versions now 4.21.45 to 4.22.25 in progress. Capped at 4.22 because a 4.22 to 5.0 control plane path is not documented. |
| `aks-easy-image-pull-backoff` | A deployment cannot pull its image; `ImagePullBackOff` and `ErrImagePull` events. | 1.35 to 1.37 | Version-independent Kubernetes behaviour; the window comes from [AKS supported versions](https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions). | Keep; versions moved to 1.36.3 to 1.36.5. |
| `aks-medium-coredns-egress-break` | An egress firewall change blocks CoreDNS forwarding to the custom VNet DNS servers. | 1.35 to 1.36 | CoreDNS forwards through `/etc/resolv.conf` and is customised with `coredns-custom` ([customize CoreDNS](https://learn.microsoft.com/en-us/azure/aks/coredns-custom)). From 1.37 node pools default to LocalDNS `Preferred`, which changes the workload DNS path ([AKS upgrade options](https://learn.microsoft.com/en-us/azure/aks/upgrade-options#validate-localdns-and-custom-dns-before-upgrading-to-kubernetes-137), [LocalDNS](https://learn.microsoft.com/en-us/azure/aks/localdns-custom)). | Adjust: names the custom VNet DNS server and the firewall change; range stops at 1.36; versions moved to 1.35.7 to 1.35.9. |
| `aks-hard-nodepool-upgrade-pdb-deadlock` | A PDB with zero allowed disruptions plus anti-affinity blocks the drain; the upgrade fails with `UpgradeFailed` and leaves mixed node versions. | 1.35 to 1.37 | Drain timeout defaults to 30 minutes, then the upgrade fails and the pool is `Failed` ([troubleshoot UpgradeFailed from PDBs](https://learn.microsoft.com/en-us/troubleshoot/azure/azure-kubernetes/create-upgrade-delete/error-code-poddrainfailure), [AKS upgrade options](https://learn.microsoft.com/en-us/azure/aks/upgrade-options)). | Adjust: the upgrade now fails after the drain timeout instead of hanging for hours, events quote the real eviction and `UpgradeFailed` messages; versions 1.36.5 to 1.37.1 (failed). The default CNI change to Azure CNI Overlay ([CNI overview](https://learn.microsoft.com/en-us/azure/aks/concepts-network-cni-overview)) does not touch any AKS scenario. |
| `scenario_sleeping_cluster` (`scenarios/easy/`) | Cluster deallocated; control plane offline after restart. | none declared | Not loaded: the loader reads only `scenarios/<platform>/<difficulty>/`, and the file has no `platform` field, so it would be rejected anyway. | Retire candidate (owner decides). |
| `scenario_etcd_quorum_loss` (`scenarios/hard/`) | Duplicate of the ARO Classic etcd quorum scenario. | none declared | Not loaded, as above; superseded by `aro-classic-hard-etcd-quorum-loss`. | Retire candidate (owner decides). |
| `scenario_expired_pull_secret` (`scenarios/medium/`) | Expired ARO pull secret causes `unauthorized` image pulls; fix by rotating the ACR token. | none declared | Not loaded, as above. On ARO the `arosvc.azurecr.io` entry is service-managed and customers must not alter it ([ARO pull secret](https://learn.microsoft.com/en-us/azure/openshift/howto-add-update-pull-secret)), so the "rotate the ACR token" fix is not a customer action. | Retire candidate, or rewrite around a customer-owned Red Hat registry credential if it moves to `aro-classic/`. |

## Knowledge base changes

- Every OpenShift docs link moved from `docs.openshift.com/container-platform/4.18`
  and `openshift_container_platform/4.18/html/...` to the matching 4.21 topic.
- The SDN to OVN-Kubernetes migration reference points at the
  [ARO migration guide](https://learn.microsoft.com/en-us/azure/openshift/howto-sdn-to-ovn):
  the migration only applies to 4.16 and older, so no current docs page fits.
- `EgressNetworkPolicy`, `NetNamespace` and `HostSubnet` belong to OpenShift
  SDN, which is gone from 4.17. The DNS and egress IP entries now use
  `EgressFirewall` (`k8s.ovn.org/v1`, named `default`,
  [EgressFirewall CR](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/networking-nw_egress_firewall_object))
  and the `k8s.ovn.org/egress-assignable` node label
  ([label a node for egress IPs](https://docs.redhat.com/en/documentation/red_hat_openshift/4.21/networking-nw_egress_ips_node)).
- The ARO HCP platform notes gained the upgrade model and the node pool taint
  semantics; the AKS notes gained the `UpgradeFailed` drain behaviour and the
  LocalDNS default from 1.37.

## Not verified

- Whether ARO Classic clusters run the control plane machine set `Active`.
  With it active, a deleted master Machine gets a replacement automatically,
  which would weaken the `master-node-deleted` story. No public ARO page states
  the default.
- The ARO HCP control plane upgrade path from 4.22 to 5.0; the hard HCP
  scenario stays on 4.x until it is documented.
- Alert names that are not in [openshift/runbooks](https://github.com/openshift/runbooks/tree/master/alerts)
  (`ControlPlaneMachineMissing`, `MachineConfigPoolDegraded`,
  `MachineConfigDaemonErrors`, `HostedClusterUpgradeStalled`,
  `VersionSkewRisk`, the AKS alert names) are game-invented labels, not real
  Prometheus alerts.

## Refreshing

Review the windows every quarter, by `PLATFORM_VERSION_CHECK.reviewBy`. After
that date `scripts/game-platform-versions.test.sh` prints a warning in
`make test-shell` (and CI) but does not fail the build.

1. Read the four lifecycle sources in the windows table on the day of the
   check and apply the rule above.
2. Update `PLATFORM_VERSION_WINDOWS`, `PLATFORM_VERSION_CHECK` and, when the
   newest minor supported by both ARO architectures changes, the docs version
   in `shared/platform-versions.ts`. Pick sample patches that exist in the
   OpenShift update graph or the AKS release notes.
3. Run `make test` and `make test-shell`. Every scenario whose range left the
   window fails to load: re-check its failure mode on the new minors and
   update its `validVersions`, versions and this table, or mark it for
   retirement.
4. Re-point the knowledge base docs links if the docs version changed and
   check that each one still opens the same topic.

A Renovate custom datasource does not fit: the windows depend on ARO install
availability and end-of-life dates that lag upstream OpenShift by months, and
moving a bound is only correct after the scenarios are re-checked on the new
minor. A bot that bumps a number would skip exactly the part that matters.
