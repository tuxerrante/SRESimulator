# ARO Managed Service Issues (legacy)

> **Not loaded by any platform.** These entries need the ARO managed service
> (Hive, PUCM, `arosvc.azurecr.io`, the ARO resource provider, deny
> assignments) and do not apply to self-managed OpenShift, ARO HCP or AKS.
> Kept for reference after ARO Classic was retired from the game.

## Hive Install Failure (OCPBUGS-35300)

- **Version:** 4.14 (fixed in 4.14.39+)
- **Symptoms:** HiveClusterInstallFailure with an "Unknown Error" in the Hive cluster logs.
- **Root Cause:** Traced to OpenShift bug OCPBUGS-35300. The bug is related to the Machine Config Daemon (MCD) on Azure — specifically, the MCD pull service starts before networking is fully available. The fix (PR `openshift/machine-config-operator#4423`) ensures the MCD pull service runs after the `network-online.target` systemd unit.
- **Workaround:** Fixed in 4.14.39+. Previously: delete and recreate the cluster using a prior version.
- **Diagnostic Tips:** Each install attempt runs in a pod in the same namespace as the ClusterDeployment. Filter with `-l hive.openshift.io/job-type=provision` to find provision pods and check their logs.
- **References:**
  - [OCPBUGS-35300 on Red Hat Jira](https://issues.redhat.com/browse/OCPBUGS-35300)
  - [Hive Troubleshooting Guide](https://github.com/openshift/hive/blob/master/docs/troubleshooting.md)

## ARM Template Zonal Allocation Failure

- **Version:** Unknown
- **Symptoms:** Master VM creation failed in westus2 and centralindia with an ARM error: "expects all elements to be of type...".
- **Root Cause:** An abrupt change in ARM's validation logic began rejecting the Availability Zone parameter when passed as a string (e.g., "1") instead of an integer (e.g., 1). This broke the RP's ARM templates for master node deployment in specific regions.

## Install Failure (ARO-10654)

- **Version:** 4.14 (patched Sep 2024; resolved in 4.14.38+)
- **Symptoms:** Cluster install failure where the customer saw an "Internal Server Error".
- **Root Cause:** Identified as a bug tracked by ARO-10654. The failure was related to specific networking configurations (UDR) in 4.14 installer logic. Specifically, the ARO gateway proxy was not active early enough in the machine boot sequence — the `machine-config-daemon-pull` service attempted to pull an image before the ARO-provisioned dnsmasq service started. In clusters dependent on the RP Gateway Service (private clusters with UDR), the ACR image pull would fail with a timeout.
- **Resolution:** As of September 5, 2024, all new cluster installs have been patched. Fleet-wide maintenance completed October 25, 2024. Safe upgrade edges: 4.13.51, 4.13.52, 4.14.38, 4.14.39.
- **Previous Workaround:** Add an Internet route for `arosvc.azurecr.io` or add a `0.0.0.0/0` Internet route to the route table.
- **References:**
  - [Red Hat Solution 7074686: Troubleshooting ARO 4.14.z / 4.13.40 Install Failures](https://access.redhat.com/solutions/7074686)

## Hive Install Failure (ClusterDeployment Controller)

- **Version:** Unknown
- **Symptoms:** HiveClusterInstallFailure with log messages pointing to errors in the clusterdeployment-controller.
- **Root Cause:** The error was related to an invalid ARM template or resource ID issue where the automation workflow failed to populate the resource ID correctly, masking the true error.

## Post-PUCM Cluster Issues

- **Version:** Unknown
- **Symptoms:** The cluster experienced issues immediately following a Pre-Upgrade Cluster Maintenance (PUCM) run.
- **Root Cause:** The cluster was PUCM'd using an older, incompatible version of the maintenance script. It required a re-run with the correct payload to fix the state.

## Pull Secret / Operator Update Failure

- **Version:** 4.x (any version; originally observed on 4.12)
- **Symptoms:** The ARO Operator update failed. One worker pod successfully pulled image 0116:01, but another failed to pull 0116:06 with an unauthorized error.
- **Root Cause:** The image pull secret used by the ARO operator was invalid or expired. The cluster required a specific PUCM update to rotate the ACR token and fix the secrets/certs.
- **Technical Details:** The cluster pull secret (in `openshift-config/pull-secret`) contains an `arosvc.azurecr.io` auth entry that is critical for cluster operation. The `imagecontentsourcepolicies` are configured with digest mirrors pointing to `arosvc.azurecr.io` as mirrors for upstream `quay.io` sources. If this auth entry expires or is corrupted, image pulls fail with `unauthorized` errors.
- **Warning:** Never remove or alter the `arosvc.azurecr.io` entry from the pull secret — it is required for the cluster to function properly.
- **References:**
  - [Microsoft: Add or Update Pull Secret on ARO](https://learn.microsoft.com/en-us/azure/openshift/howto-add-update-pull-secret)
  - [Red Hat Solution 6656861: Failed to pull image from azurecr.io in ARO](https://access.redhat.com/solutions/6656861)

## Preconfigured NSG Reset during PUCM

- **Version:** Unknown
- **Symptoms:** `az aro update` commands failed for the customer. SREs noted the cluster appeared to have preconfiguredNSG disabled despite being enabled previously.
- **Root Cause:** A critical bug in the PUCM logic caused the preconfiguredNSG flag in the cluster document to be reverted to disabled (from enabled) during maintenance. This put the cluster in a state where the RP attempted to manage NSGs that the customer owned, causing updates to fail.
- **Technical Details:** In the platform control-plane implementation, `PreconfiguredNSG` is a string field with values `"Enabled"` or `"Disabled"`. The REST API default is `"Disabled"`. If the PUCM maintenance path does not explicitly preserve this field during cluster document updates, it reverts to the default, causing the ARO operator's subnets controller to attempt managing customer-owned NSGs.
- **References:**
  - [Microsoft: Bring your own NSG to ARO](https://learn.microsoft.com/en-us/azure/openshift/howto-bring-nsg)
  - Public implementation notes (internal reference)

## Image Pull Errors (arosvc unreachable)

- **Version:** Unknown
- **Symptoms:** arosvc.azurecr.io Unreachable / Image pull errors.
- **Root Cause:** The cluster was unable to authenticate to the ARO service container registry due to an invalid pull secret or authentication issue to the mirror.
- **Technical Details:** The cluster has `imagecontentsourcepolicies` configured with repository digest mirrors pointing to `arosvc.azurecr.io/openshift-release-dev/ocp-release` and `arosvc.azurecr.io/openshift-release-dev/ocp-v4.0-art-dev` as mirrors for upstream `quay.io` sources. Errors typically appear as: `"dial tcp: lookup arosvc.[region].data.azurecr.io: no such host"` or `unauthorized: authentication required`.
- **Diagnostic Commands:**

  ```bash
  oc get secrets pull-secret -n openshift-config -o template='{{index .data ".dockerconfigjson"}}' | base64 -d | jq .
  oc get imagecontentsourcepolicy -o yaml
  ```

- **Warning:** Never remove or alter the `arosvc.azurecr.io` entry from the pull secret — it is required for the cluster to function.
- **References:**
  - [Red Hat Solution 6656861: Failed to pull image from azurecr.io in ARO](https://access.redhat.com/solutions/6656861)
  - [Microsoft: Add or Update Pull Secret on ARO](https://learn.microsoft.com/en-us/azure/openshift/howto-add-update-pull-secret)

## Guardrails Crashlooping

- **Version:** Unknown
- **Symptoms:** Guardrails pods were crashlooping.
- **Root Cause:** The customer installed Guardrails via Helm/OLM before it was officially supported or fully integrated in ARO, causing permission issues or configuration conflicts with the managed service.

## PV Deletion Blocked by Deny Assignment

- **Version:** Unknown
- **Symptoms:** Customer unable to delete Persistent Volumes (PVs).
- **Root Cause:** The ARO Deny Assignment prevents customers from directly deleting PV resources to protect the storage backend. They must delete the Persistent Volume Claim (PVC) instead, which triggers the PV deletion.
- **Technical Details:** In ARO, a DenyAssignment is attached to the auto-generated resource group (e.g., `aro-infra-xxxxxxx-clustername`). Only the Cluster Service Principal is excluded from this deny assignment. The error when trying to delete directly is: `"The client <USER-ID> has permission to perform action Microsoft.Compute/disks/delete; however, the access is denied because of the deny assignment."` If a PV is deleted before the PVC, the backend Azure disk is orphaned and cannot be manually deleted due to the deny assignment — a support case is required.
- **Microsoft policy:** "Don't circumvent the deny assignment that is configured as part of the service, or perform administrative tasks normally prohibited by the deny assignment."
- **Correct procedure:** Always delete the **PVC** first, which triggers OpenShift to automatically clean up the PV and the underlying Azure disk.
- **References:**
  - [Red Hat Solution 6540431: Unable to delete backend Azure disk after deleting the PV](https://access.redhat.com/solutions/6540431)
  - [Red Hat Solution 6990216: Deny assignment error when trying to delete Azure disk](https://access.redhat.com/solutions/6990216)
  - [Microsoft: ARO Support Policies](https://learn.microsoft.com/en-us/azure/openshift/support-policies-v4)

## SLA Breach Warning

- **Version:** Unknown
- **Symptoms:** Customer flagged a potential SLA breach.
- **Root Cause:** Confusion regarding the MCS SLA vs ARO SLA. The service was actually fine, but the customer misinterpreted the metrics/status.

## False Active Alerts (MDM Bug)

- **Version:** N/A
- **Symptoms:** False active alerts and Ingestion Heartbeat failure.
- **Root Cause:** A bug in the MDM (Monitoring Data Manager) service caused "Failed to read HTTP status line" errors. It was an internal MDM bug, not a network issue.

## Cosmos DB 429 / Monitor Panic

- **Version:** N/A
- **Symptoms:** Cosmos DB 429 throttling / Region instability in West Europe.
- **Root Cause:** The ARO Monitor service was crashlooping due to a nil pointer exception (dereference) when processing a specific cluster's data. This crashloop caused a massive spike in requests to Cosmos DB, consuming all RUs and throttling the entire region.

## GatewayAvailability / Geneva Blip

- **Version:** N/A
- **Symptoms:** GatewayAvailability / DBTokenDegraded alerts.
- **Root Cause:** False positives due to a Geneva blip (heartbeat failure) or MDM statsd socket broken pipe. The underlying services were healthy, but the monitoring agent failed to report.
