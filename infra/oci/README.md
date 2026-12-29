# OCI free-tier Terraform root

Provisions the single Oracle Cloud Always Free box that hosts the SRE
Simulator: one `VM.Standard.A1.Flex` (aarch64) running single-node k3s, with
the bundled Traefik bound directly to the host network.

This is a **separate root** from `infra/`, not a flavor of it. Different
providers, different state, different lifecycle. Nothing here touches the Azure
configuration, and `infra/` continues to work unchanged.

## What it creates

| Resource | Notes |
| --- | --- |
| VCN + internet gateway + route table | `10.0.0.0/16` by default; must not overlap k3s pod `10.42.0.0/16` or service `10.43.0.0/16` |
| One public subnet | `10.0.0.0/24` |
| Network security group on the instance VNIC | The firewall. See below. |
| `VM.Standard.A1.Flex` instance | 2 OCPU / 12 GB / 60 GB by default — the entire Always Free A1 allowance |
| Reserved public IP | Survives stop/start and instance replacement so the DNS A record stays valid |
| cloud-init | Installs pinned k3s, writes the Traefik config, flushes the host firewall, adds swap |

Everything is inside the Always Free envelope (2 OCPU / 12 GB / 200 GB block
storage per tenancy — Oracle grants 1,500 OCPU-hours and 9,000 GB-hours a
month, which is one A1 instance at 2 OCPU / 12 GB running continuously). The
default sizing therefore spends the whole compute allowance and leaves room for
no second instance. The variable validations refuse to exceed it unless
`allow_billable_shape = true` says charges are acceptable.

## Prerequisites

1. `oci setup config` — the provider authenticates from `~/.oci/config`, so no
   private key ever lands in a tfvars file or in Terraform state.
2. Terraform >= 1.10 (`use_lockfile` on the S3 backend; `versions.tf` pins the
   same floor, and the cross-variable validation below needs 1.9 of it).
3. An SSH keypair.
4. For remote state: an R2 bucket and token on the Cloudflare account, and
   `infra/oci/.oci-backend.env` ([State backend](#state-backend)). `curl`
   with `--aws-sigv4` (7.75 or later) for `oci-infra-lock-probe`.
5. Optional but recommended: **upgrade the tenancy to Pay-As-You-Go.** Always
   Free resources stay $0, but the idle-reclamation policy (see below) applies
   only to Always-Free-*only* tenancies.

## Usage

From the repository root:

```sh
cp infra/oci/terraform.tfvars.example infra/oci/terraform.tfvars   # then edit
make test-infra                         # init without a backend, validate, test (both roots)
# for remote state, pass the same OWNER_ALIAS to every target from init on:
make oci-infra-init  OWNER_ALIAS=jdoe
make oci-infra-plan  OWNER_ALIAS=jdoe
make oci-infra-apply OWNER_ALIAS=jdoe CONFIRM_APPLY=jdoe
```

`oci-infra-apply` prints a post-apply checklist covering the steps Terraform
deliberately does not perform: the Cloudflare record, the origin-reachability
check, and the client-IP verification that `requireAnonymousClientIp` (on in
`values-oci.yaml`) depends on.

Each `oci-infra-*` target, `oci-ssh` and `oci-kubeconfig` runs the
same-named short goal of this directory's Makefile (`make -C infra/oci help`:
`init`, `plan`, `rebuild`, …), which holds every guard described below.

### Expect "Out of host capacity"

A1 capacity in `eu-frankfurt-1` is frequently exhausted, and this is the single
most common failure of this build. It is not a misconfiguration. Increment
`availability_domain_index` (0 → 1 → 2) and re-apply; if all three are full,
retry later. Do not "fix" it by switching to a billable shape.

## The firewall

The primary control is the **NSG attached to the instance VNIC**. It is
stateful and enforced in the OCI network fabric, so unlike an iptables chain it
cannot be flushed by anyone who gets root on the box -- for traffic that crosses
that VNIC. See "What the NSG does not cover" below. The subnet security list
keeps only the ICMP rule.

| Dir | Proto | Port | Source | Default |
| --- | --- | --- | --- | --- |
| In | TCP | 80 | Cloudflare ranges | open |
| In | TCP | 443 | Cloudflare ranges | open |
| In | TCP | 22 | `ssh_allowed_cidrs` | **closed** |
| In | TCP | 6443 | `k8s_api_allowed_cidrs` | **closed** |
| In | ICMP | 3/4 | `0.0.0.0/0` | open |
| Out | all | all | `0.0.0.0/0` | open |

Restricting 80/443 to Cloudflare's published ranges (fetched with the `http`
data source at plan time) is what makes `cf-connecting-ip` trustworthy: without
it, anyone who learns the origin IP can bypass the proxy and forge that header.
`restrict_ingress_to_cloudflare = false` opens 80/443 to `0.0.0.0/0` for the
direct edge, where the app trusts Traefik's `X-Real-Ip` instead; see
[docs/operations/oci/README.md](../../docs/operations/oci/README.md#direct-edge-no-cloudflare).

`k8s_api_allowed_cidrs = ["0.0.0.0/0"]` is rejected by a variable validation,
and `ssh_allowed_cidrs = ["0.0.0.0/0"]` requires setting
`allow_ssh_from_anywhere = true` as a separate, deliberate act.

**Be honest about what this buys.** An NSG cannot absorb a volumetric DDoS:
packets still traverse the 50 Mbps-per-OCPU link, and the 10 TB/month egress
cap is an availability *and* a billing risk. Cloudflare's proxy is the actual
mitigation. Layered on top: Traefik `rateLimit` / `inFlightReq` middlewares,
the application's own rate limiter, and Turnstile.

### Operator access: an SSH tunnel, not Tailscale

The Kubernetes API is reached through an SSH tunnel to the box
(`make oci-kubeconfig` writes a kubeconfig for `https://127.0.0.1:6443`, and
`ssh -N -L 6443:127.0.0.1:6443` carries it), with port 22 open in the NSG to
the operator's own `/32` only and 6443 closed. The tunnel replaces Tailscale:
there is no tailnet node on the box.

- **Fewer moving parts.** sshd is already on the box and already the
  break-glass path; the tunnel adds no daemon, no package and no second
  identity to rotate.
- **No third-party control plane.** A tailnet puts the coordination server
  and its ACLs in the path to the API. With the tunnel the trust boundary is
  the NSG rule and one SSH key.
- **The cost, accepted.** Tailscale would need no inbound port at all; the
  tunnel keeps port 22 open to one address. 6443 is closed to the internet
  either way.

Revisit it when the `/32` stops being stable (a home or mobile address that
changes often enough that editing `ssh_allowed_cidrs` and re-applying becomes
routine), when a second operator needs access (each would need their own
address in the NSG and a key on the box), or when something other than a
person, such as CI, has to reach the API.

### Why there is no IPv6

This root is IPv4-only, and that is a decision rather than an omission.
Cloudflare reaches an origin over IPv4 whenever an `A` record exists, so the
box never needs an IPv6 address; giving it one would add a second address
family to reason about in the NSG for no reachability gain.

An earlier revision carried an `enable_ipv6` variable that set
`is_ipv6enabled` on the VCN, added a `::/0` route rule and admitted
Cloudflare's IPv6 ranges — but never assigned the subnet an `ipv6cidr_block`
and never gave the VNIC an address, and left both egress rules IPv4-only.
Turning it on produced ingress rules that could not match anything, which is
strictly worse than not offering the option. It has been removed.

The world-CIDR guards on `ssh_allowed_cidrs` and `k8s_api_allowed_cidrs`
measure how much address space a list actually covers rather than matching
`0.0.0.0/0` as a string. A string match was the whole guard until review
pointed out that `["0.0.0.0/1", "128.0.0.0/1"]` is a pair of ordinary-looking
CIDRs covering every IPv4 host, and that any decomposition works — four `/2`s,
256 `/8`s — so the test has to be coverage, not spelling. Both families are
measured even though the deployment is IPv4-only: the NSG builds its rules with
`source_type = "CIDR_BLOCK"`, which accepts either family without complaint, so
an IPv4-only guard would let `::/0` through to a live rule. `cloudflare_ipv4_ranges`
is measured the same way, because a world-open override there leaves
`restrict_ingress_to_cloudflare` reading as enabled while the origin is open.

### The in-VM firewall is deliberately flushed

OCI's Ubuntu images ship `iptables-persistent` with a default-DROP `INPUT`
chain. cloud-init flushes it and lets the NSG be the single source of truth,
because maintaining two half-synchronised firewalls is how an evening
disappears.

Measured on a local aarch64 VM reproducing this shape, using a genuine
non-loopback source (a pod curling the node IP — loopback and SSH-tunnelled
traffic both hit `-i lo -j ACCEPT` and prove nothing):

| | node:80 from a pod | pod→pod | egress |
| --- | --- | --- | --- |
| `INPUT` flushed | **301** | ok | ok |
| OCI default-REJECT | **000, "Failed to connect after 0 ms"** | ok | ok |

So the hazard is specifically **inbound traffic to the hostNetwork ingress**.
Pod networking and DNS are unaffected either way.

On 24.04 and 26.04 `iptables` is `iptables-nft`, so the flush empties the
nftables `ip filter` table the image's rules load into. A deny shipped as a
native nftables table would survive it, so after the flush and before k3s
starts the bootstrap lists every nftables input hook and fails the boot on any
reject, `policy drop` or drop other than the pod-CIDR SSH rule below, and on
any `jump` or `goto` out of the hooked chain, since it does not follow them.

#### What the NSG does not cover

An NSG filters traffic crossing the instance's VNIC. Traffic from a pod to a
host-bound port never crosses it — it is delivered inside the host's own
network stack — so with `INPUT` flushed, **any workload on this cluster can
reach every port the host listens on**, including 22 and the k3s API on 6443.

The table above is the proof, not a caution: `restrict_ingress_to_cloudflare`
admits port 80 only from Cloudflare's ranges, and the pod sourcing that request
holds a `10.42.0.0/16` address. It got a 301. The NSG therefore never evaluated
that traffic, and nothing about ports 22 or 6443 makes them different.

State the boundary accordingly. "6443 is closed" means *closed to the
internet*, and the SSH tunnel is the supported path **for operators**. It is
not a control against a compromised container, which reaches the API's TCP port
directly and is then held off only by Kubernetes authentication and the
NetworkPolicy the chart ships. If that distinction matters for what you deploy
here, take the two-layer option below rather than assuming the NSG covers it.

#### The one port taken back at the host, and why only one

Of the two administration ports the flush leaves exposed to the pod network,
cloud-init closes 22 and deliberately leaves 6443 open. The difference was
measured on a real cluster, not argued:

| host rule | pod → in-cluster Kubernetes API |
| --- | --- |
| none (baseline) | `401` — reachable |
| `-s 10.42.0.0/16 --dport 22 -j DROP` | `401` — unaffected |
| `-s 10.42.0.0/16 --dport 6443 -j DROP` | **curl timeout, exit 28** |

Nothing in the cluster needs to open a TCP connection to the node's `sshd`, so
the first rule costs nothing and cloud-init inserts it.

The third breaks the cluster because `kubernetes.default.svc` is a ClusterIP
that DNATs to the node's own apiserver port, and kube-proxy deliberately does
*not* masquerade pod-CIDR sources for it:

```text
-A KUBE-SERVICES -d 10.43.0.1/32 -p tcp --dport 443 -j KUBE-SVC-NPX46M4PTMTKRN6Y
-A KUBE-SVC-NPX46M4PTMTKRN6Y ! -s 10.42.0.0/16 ... -j KUBE-MARK-MASQ
-A KUBE-SEP-... -j DNAT --to-destination <node ip>:6443
```

The packet therefore arrives at `INPUT` carrying the pod's own source address
and destination port 6443 — indistinguishable from a pod dialling the node
directly. Dropping it takes out every in-cluster API client, which is most of
the control plane. For a hostile workload the control that applies there is
RBAC on its service account.

The rule goes in at the head of `INPUT`, but k3s and kube-router insert their
own jumps there on start and restart, so its position is best-effort. It is
defence in depth, not the boundary.

If you want two enforcement layers instead, replace the flush in
`cloud-init.yaml.tftpl` with explicit accepts inserted *before* the REJECT:

```sh
iptables -I INPUT -s 10.42.0.0/16 -j ACCEPT     # pods
iptables -I INPUT -s 10.43.0.0/16 -j ACCEPT     # services
iptables -I INPUT -p tcp --dport 80  -j ACCEPT
iptables -I INPUT -p tcp --dport 443 -j ACCEPT
netfilter-persistent save
```

Keep the pod-CIDR accepts above ahead of any narrower drop you add: the
measurement in the previous section applies to this layout too, and a rule that
denies the pod range port 6443 breaks the cluster whichever chain it lands in.

## `traefik-config.yaml` is shared with CI

`traefik-config.yaml` is consumed by exactly two callers, which must stay
byte-identical apart from substituting `ACME_EMAIL_PLACEHOLDER` and
`TRAEFIK_IMAGE_TAG_PLACEHOLDER` (the latter from `TRAEFIK_IMAGE_TAG` in the
root `versions.env`, identical in both):

1. `cloud-init.yaml.tftpl`, which writes it to
   `/var/lib/rancher/k3s/server/manifests/` on the box;
2. the `oci-shape-e2e` job in `.github/workflows/ci.yml`, which installs real
   k3s on an arm64 GitHub-hosted runner and copies the same file into the same
   path.

**Do not fork it.** A private copy in CI would green-light a configuration the
box never runs, which is the entire failure mode the shared file exists to
prevent.

Three of the bugs in this config were found by running the shape on a real
aarch64 VM before any cloud instance existed. They are the original three, not
the complete set: `certResolvers` and the privileged-port binding came later,
out of the `oci-shape-e2e` job, and are documented further down. Each is silent
in a different way, so each is locked by an assertion in
`tests/traefik_config.tftest.hcl` *and* by the CI job:

1. **`redirectTo` was removed in Traefik chart v34** and is a hard install
   failure. Because cloud-init writes the
   manifest before k3s first starts, that failure leaves Traefik at chart
   defaults — `service.enabled: true`, `hostNetwork: false` — with servicelb
   already disabled, i.e. no ingress at all.
2. **`updateStrategy: Recreate` is required.** With `hostNetwork` on a single
   node the default rolling-update surge pod can never schedule
   (`didn't have free ports for the requested pod ports`). The old pod keeps
   serving the *old* config while helm reports success and `kubectl get deploy`
   shows the new args, so every Traefik change after the first silently no-ops.
3. **The key is `updateStrategy`, not `deployment.strategy`.** The chart's
   `templates/deployment.yaml` reads `.Values.updateStrategy`; the other
   spelling is accepted and ignored.

## The cloud-config is gzipped

`compute.tf` sets `user_data = base64gzip(local.cloud_init)`, not
`base64encode`. OCI caps `metadata` plus `extendedMetadata` at 32,000 bytes and
enforces it at launch; the rendered cloud-config is over 32 KB on its own —
mostly the Traefik manifest embedded in it — and plain base64 inflates it by a
third. Gzipped it is about 15 KB, SSH key included.

That refusal would have arrived *after* `terraform apply` had created the VCN,
the subnet, the NSG and the reserved IP, quoting a byte count rather than the
file that grew, so a `precondition` on the instance moves it to plan time. The
check is on the sum, because `ssh_authorized_keys` shares the same budget.

Two things make the compression safe rather than clever:

- cloud-init decompresses user data **before** it decides what the payload is.
  Verified against the cloud-init that ships in Ubuntu 24.04 and 26.04 (26.2),
  not against its documentation: `DataSourceOracle` base64-decodes the
  metadata value and hands the raw bytes to `convert_string`, which runs
  `util.decomp_gzip(bdata, decode=False)` ahead of the MIME/cloud-config test.
  The rendered payload round-trips back to the full cloud-config beginning
  `#cloud-config`.
- `base64gzip` writes a zero mtime into the gzip header, so the value is stable
  across runs. An unstable one would show a `user_data` diff on every plan and
  force a replacement of the instance.

The cost is that the Console no longer shows a readable initialization script.
Read the plaintext locally instead:

```sh
cd infra/oci
echo 'local.cloud_init' | terraform console -var-file=terraform.tfvars
```

`console` evaluates against a backend, so it needs a real `oci-infra-init`;
`make test-infra` initializes with `-backend=false` and console then stops with
"Backend initialization required". If you only want to read the script, use the
same `backend_override.tf` selecting the local backend that the CI render step
drops in — `.gitignore` covers `infra/oci/*_override.tf`, so it cannot be
committed by accident.

### Template changes need a deliberate rebuild

The instance ignores changes to `metadata`, the same way it ignores a newer
Ubuntu image. OCI cannot update `user_data` or `ssh_authorized_keys` in place,
so without that rule any edit to `cloud-init.yaml.tftpl` or
`traefik-config.yaml` plans `oci_core_instance.k3s must be replaced`, and a
replacement wipes the whole k3s cluster: workloads, Secrets and Traefik's ACME
state. It would not even apply the edit to a running box, because cloud-init
runs only at first boot. Rotating the SSH key falls under the same rule, since
the key is in `ssh_authorized_keys` and in `user_data`. The operator account
is fixed to `sre` (`local.operator_username` in `compute.tf`).

A merged template change therefore reaches the box only when you rebuild it on
purpose. `oci-infra-rebuild` is `oci-infra-plan` with
`-replace=oci_core_instance.k3s`, so it loads the same backend credentials and
checksum setting from `.oci-backend.env` and passes the same guards; read the
plan, then apply it with the usual target:

```sh
make oci-infra-rebuild OWNER_ALIAS=jdoe
make oci-infra-apply   OWNER_ALIAS=jdoe CONFIRM_APPLY=jdoe
```

The plan should replace only the instance and update `oci_core_public_ip.k3s`
in place, which keeps the reserved address and the DNS A record valid. If it
replaces the public IP too, update the A record after the apply as
[Idle reclamation](#idle-reclamation) describes for each edge. The new instance
boots the current template into an empty cluster, so redeploy the workloads and
their Secrets afterwards.

## Why apt runs from the bootstrap script

There is no `package_update` / `package_upgrade` / `packages:` block in
`cloud-init.yaml.tftpl`. cloud-init runs its `package-update-upgrade-install`
module **before** `runcmd`, and at that point the instance has no route out:
`compute.tf` launches it with `assign_public_ip = false` and attaches the
reserved public IP immediately afterwards, and there is no NAT gateway.

The failure mode if apt ran there is silent and total. `iptables-persistent`
and `unattended-upgrades` would be missing, `runcmd`'s first item would fail,
and `/opt/bootstrap-k3s.sh` would never run — a box that boots, answers SSH,
and has no k3s on it.

So the apt phase lives in the bootstrap script, immediately after the
connectivity wait that already had to exist for the k3s installer download.
Two details that cloud-init used to handle and the script now handles itself:

- `DEBIAN_FRONTEND=noninteractive`, because `iptables-persistent` asks through
  debconf whether to save the current rules and an unanswered prompt hangs the
  boot;
- retries — `Acquire::Retries=3`, an outer five-attempt loop, and
  `DPkg::Lock::Timeout=300` to absorb the `unattended-upgrades` run Ubuntu
  starts on first boot.

The firewall flush runs *after* the apt phase, because `netfilter-persistent`
comes from `iptables-persistent`. That ordering is safe: the measured table
above shows egress works with the OCI default chain in place.

### The installer is pinned and checksum-verified

cloud-init does **not** pipe `https://get.k3s.io` into a root shell. That
endpoint serves whatever is on the k3s master branch at the moment of the
request, so pinning the k3s version pinned the *binary* and said nothing about
the ~36 KB of shell that selects and installs it — two different files, 38693
vs 36501 bytes when measured.

Instead the bootstrap script downloads the `install.sh` tagged for exactly
`K3S_VERSION` (the `+` percent-encoded, which `raw.githubusercontent.com`
requires), checks it against `K3S_INSTALL_SCRIPT_SHA256`, and refuses to
execute it on a mismatch — printing both digests.

Both values live in the root `versions.env`, which is also where the free-e2e
k3d image (`rancher/k3s`) and the Traefik image pin come from; see that file
for the current versions. The `k3s_version` and `k3s_install_script_sha256`
Terraform variables are optional overrides and default to the file.

**Bumping k3s means bumping both values in `versions.env` in the same
commit.** That friction is deliberate. `scripts/check-k3s-installer-digest.sh`
runs in the `terraform-validate` CI job, downloads the installer for the
current `K3S_VERSION` and, on a mismatch, prints the digest to paste; if that
check were bypassed, the bootstrap would still fail loudly at boot rather than
install an unreviewed script.

## Why these k3s flags

- `--disable=servicelb` is **required**, not an optimisation: Traefik uses
  `hostNetwork`, and the svclb DaemonSet would contend for ports 80 and 443.
- `local-storage` is deliberately **kept** — it provides the `local-path`
  StorageClass that `values-oci.yaml` and Traefik's ACME volume both need.
- `--disable=metrics-server` because HPA is off on a single node.
- `--secrets-encryption` encrypts Secrets at rest with k3s's default
  `aescbc` provider. It is set at first start because enabling it later needs
  a server restart and a re-encrypt of every Secret. Check it on the box with
  `sudo k3s secrets-encrypt status` (`Encryption Status: Enabled`);
  `oci-shape-e2e` asserts the same.
- The Gateway API CRDs (`gateway-api-crd`, bundled by k3s) are deliberately
  **kept**: they are inert without a controller and leave room to move off
  Ingress later.
- `--node-external-ip` is deliberately **not** set. OCI's public IP is 1:1 NAT,
  the OS only ever sees the private address, and k3s documents that setting it
  breaks `externalTrafficPolicy: Local`.

`hostNetwork: true` with `service.enabled: false` is the decision that
preserves the client IP: Traefik binds the host network namespace directly, so
the TCP remote address *is* the client address. Every alternative (ServiceLB,
`externalTrafficPolicy: Local`, `hostPort`) either NATs or loses it.

## TLS

Traefik-native ACME via `certificatesResolvers`, not cert-manager: cert-manager would
add three Deployments plus CRDs to a 12 GB box, and the chart's existing
cert-manager wiring is Gateway-API/Envoy-shaped and does not apply to an
Ingress. Because the certificate never lands in a Kubernetes Secret,
`ingress.tls.enabled` stays `false` and `exposure.scheme: https` is set
explicitly.

For a **first bring-up**, a Cloudflare Origin CA certificate (free, 15-year)
with Cloudflare in Full (strict) mode is simpler than debugging ACME through
the proxy. Switch to `certificatesResolvers` afterwards if you want origin
certificates that do not depend on Cloudflare.

The key name matters. `certResolvers` was removed in Traefik chart v33.0.0 and
its replacement, `certificatesResolvers`, maps straight onto Traefik's static
configuration — so it carries an extra `acme:` level that the old key did not.
Getting the key wrong fails the install outright; getting the nesting wrong is
silent and the resolver simply never issues. Both are locked in
`tests/traefik_config.tftest.hcl` and exercised for real by `oci-shape-e2e`.

### Why Traefik runs as root

`hostNetwork: true` with `service.enabled: false` means Traefik binds :80 and
:443 itself. The chart's default `podSecurityContext` runs it as uid 65532, and
`NET_BIND_SERVICE` does not rescue that: on execve a non-root process gets an
empty effective capability set unless the binary carries file capabilities, and
the Traefik image does not set them. The container crash-loops on
`listen tcp :80: bind: permission denied`.

Docker hides this — it sets `net.ipv4.ip_unprivileged_port_start=0` inside
containers, so the same image binds :80 fine under `docker run --user 65532`.
Kubernetes sets no such sysctl, which is why only `oci-shape-e2e` caught it.

The trade is uid 0 with `ALL` capabilities dropped except `NET_BIND_SERVICE`,
`allowPrivilegeEscalation: false` and `readOnlyRootFilesystem: true`. The
alternative — `net.ipv4.ip_unprivileged_port_start=0` as a node sysctl — was
rejected: it lets every unprivileged process on the box bind low ports, it is a
node-level setting that would have to be duplicated outside the shared config,
and it is the wider grant of the two.

## State backend

The state lives in a Cloudflare R2 bucket on the account that already serves
Turnstile, reached through R2's
[S3-compatible API](https://developers.cloudflare.com/r2/api/s3/api/) at
`https://<account_id>.r2.cloudflarestorage.com` with region `auto`. It is off
OCI on purpose: losing the tenancy must not take the description of the
tenancy with it. The bucket holds this state and nothing else; the Neon
backups have a bucket of their own.

### Bucket and token

Once, in the Cloudflare dashboard, under **R2 object storage**:

1. **Create bucket** `sre-simulator-tfstate`, location Automatic, no
   jurisdiction. A bucket created with a jurisdiction is served from
   `https://<account_id>.<jurisdiction>.r2.cloudflarestorage.com`; put that in
   `OCI_STATE_ENDPOINT`.
2. **Overview → Account Details → API Tokens → Manage → Create Account API
   token**, with permission **Object Read & Write** and **Apply to specific
   buckets only: `sre-simulator-tfstate`**. Not Admin Read & Write, which can
   create and delete buckets. Object Read & Write reads, writes, lists and
   deletes objects in that bucket, which is every call the backend and its
   lock make. A preset expiry is optional; the token then needs replacing
   before it.
3. Copy the **Access Key ID** and **Secret Access Key** it shows. Cloudflare
   shows the secret once.
4. Copy `.oci-backend.env.example` to `.oci-backend.env` beside it, fill in
   `R2_ACCOUNT_ID` (Overview → Account Details), `OCI_STATE_BUCKET`,
   `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, and `chmod 600` it. Every
   target that uses the key pair refuses the file while group or others can
   read it.
5. `make oci-infra-lock-probe` ([State locking](#state-locking)).

Then `make oci-infra-init OWNER_ALIAS=<alias>` on a fresh checkout, or
[the migration](#moving-the-state-off-oci-object-storage) on one that still
uses the OCI bucket.

### Backend settings

`backend.tf` holds the settings that never change; `oci-infra-init` supplies
the rest as `-backend-config` from `.oci-backend.env`. These are the ones in
Cloudflare's own
[R2 backend example](https://developers.cloudflare.com/terraform/advanced-topics/remote-backend/),
plus the lock:

| Setting | Why |
| --- | --- |
| `bucket`, `key`, `region`, `endpoints.s3` | From the env file and the alias at init. `region = "auto"` is the only region R2 has; the endpoint is composed from `R2_ACCOUNT_ID` |
| `use_lockfile = true` | The lock; see below |
| `use_path_style = true` | Bucket in the path of the endpoint URL, not in its host name |
| `skip_region_validation` | `auto` is not an AWS region name |
| `skip_credentials_validation` | No STS to validate the key against |
| `skip_requesting_account_id` | No STS or IAM to look an account ID up in |
| `skip_metadata_api_check` | No EC2 metadata service to find credentials in |
| `skip_s3_checksum = true` | Drops the SHA-256 checksum Terraform asks for; see below |

There is no `key` in `backend.tf`, and no `bucket` or `region` either, so a
bare `terraform init` fails closed instead of picking a shared object. The
flags are the same ones the OCI Object Storage bucket used, which is why
rolling back to it is a re-init with the old env file.

### Checksums

`skip_s3_checksum = true` drops the SHA-256 checksum Terraform asks the AWS
SDK to compute: `x-amz-checksum-sha256` plus `x-amz-sdk-checksum-algorithm`,
measured on Terraform 1.16.3 against a logging stub. R2's API reference lists
SHA-256, CRC-32 and CRC-32C as composite (multipart) checksums only and
CRC-64/NVME as the one full-object checksum, so a single `PutObject` carrying
either of the first two is not a combination R2 documents.

The flag does not leave the request checksum-free. With it set, `PutObject`
still carries the SDK's own default full-object `x-amz-checksum-crc32`
(measured on the same stub). Removing that one is the SDK's business rather
than the backend block's, so the `oci-infra-*` targets export
`AWS_REQUEST_CHECKSUM_CALCULATION=when_required`; on the stub that left no
`x-amz-checksum-*` header at all. A `terraform` command run by hand should
export it too.

### State locking

`use_lockfile = true` is on, which is why `versions.tf` floors at Terraform
1.10. Terraform writes a `<key>.tflock` object with `If-None-Match: *`, reads
it back on release and deletes it, measured on 1.16.3 against a stub; with the
lock held, a second `plan` fails with `412 PreconditionFailed` and `Error
acquiring the state lock`. Without it, two operators sharing one key can apply
concurrently and the second write silently discards the first.

R2 documents `If-None-Match` on `PutObject` as supported and its conditional
headers as "evaluated atomically against the committed bucket state", so the
lock should hold. That is the documentation, not a test of the bucket. Before
relying on it, run:

```bash
make oci-infra-lock-probe
```

It runs the lock's own lifecycle on a throwaway `tflock-probe-*` key: a
conditional create (want `200`), a read (`200`), a second conditional create
(`412`) and a delete (`204`). curl signs the requests itself and gets the key
pair on stdin, never in its argv. The read and the delete also prove the
token may do what releasing a lock needs.

If the second create returns `200`, R2 overwrote instead of refusing, two
simultaneous applies would each believe they hold the lock, and the
protection falls back to the alias-derived key: one operator per key, which is
the ordinary case anyway.

### No versioning, so a backup before every write

R2 does not implement object versioning (`PutBucketVersioning` is in its list
of unimplemented operations), so the bucket cannot hand back a state that a bad
apply overwrote. `oci-infra-apply` and `oci-infra-destroy` therefore run
`terraform state pull` into `infra/oci/.state-backups/<alias>-free-sre-simulator-<UTC time>-<random>.tfstate`
before they touch anything: mode 0600, never overwritten, gitignored. A pull
that fails stops the target before Terraform writes. `make
oci-infra-state-backup OWNER_ALIAS=<alias>` takes one on demand, for example
before a `terraform state` command run by hand.

The backups are local, so they cover a bad write, not a lost laptop; R2 holds
the current state, and the two together survive either loss. Nothing prunes
them. Restoring one is `terraform state push <file>`, which refuses a file
whose serial is lower than the bucket's; `-force` overrides that and is the
deliberate act it should be.

### Moving the state off OCI Object Storage

One time, for a checkout whose `.terraform/` is still bound to the OCI bucket.

1. Move the old file aside and write the new one. `migrate-state` reads the old
   settings from `.oci-backend.env.legacy`:

   ```bash
   cd infra/oci
   mv .oci-backend.env .oci-backend.env.legacy
   cp .oci-backend.env.example .oci-backend.env   # fill in, as above
   chmod 600 .oci-backend.env .oci-backend.env.legacy
   cd ../..
   ```

2. Confirm the baseline, so a non-empty plan afterwards means the migration
   and not older drift:

   ```bash
   make oci-infra-plan OWNER_ALIAS=<alias> OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy
   make oci-infra-lock-probe
   ```

   The plan must say `No changes`.

3. Migrate. This is a single-operator procedure: stop every apply against
   the OCI backend, on every machine, first. No lock spans the two buckets.

   ```bash
   make oci-infra-migrate-state OWNER_ALIAS=<alias>
   ```

   It (1) pulls the state from the old bucket with the legacy key pair into
   `.state-backups/`, (2) re-initialises against R2 with `-reconfigure`,
   (3) `terraform state push`es the backup there, (4) reads it back and
   compares it with the backup, and (5) runs `terraform plan
   -detailed-exitcode`, which must report no changes. Any failure after step 1
   prints the rollback command.

The old bucket is only ever read. Push keeps Terraform's own guards (it
refuses another lineage or a lower serial, and `-force` is never passed), so a
bucket that already holds a different state is not overwritten. Into an empty
key Terraform writes the state under a **new lineage at serial 1**, measured
on 1.16.3 for `state push` and for `init -migrate-state` alike, so the
read-back is compared on everything except lineage, serial and
`terraform_version`.

**Why not `terraform init -migrate-state`.** It opens the old and the new
backend in one process, with one environment, so both read the same
`AWS_ACCESS_KEY_ID`, and the two buckets have different key pairs. Measured on
1.16.3 against two stubs: the migration stops at `InvalidAccessKeyId` listing
the old bucket with the new key. The ways around it put a secret where this
root never puts one: `-backend-config=secret_key=...` lands in argv and, in
plain text, in `.terraform/terraform.tfstate` (measured); a named profile
needs a second credentials file.

**Rollback.** Until the first apply against R2, the old bucket still holds the
current state, so going back is a re-bind:

```bash
make oci-infra-reinit OWNER_ALIAS=<alias> OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy
make oci-infra-plan   OWNER_ALIAS=<alias> OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy
```

After an apply against R2 the old copy is stale. Take
`make oci-infra-state-backup OWNER_ALIAS=<alias>` first, re-bind as above,
then push that backup from `infra/oci` with the legacy key pair in the
environment: `terraform state push -force .state-backups/<file>`. `-force` is
needed because the R2 copy carries the new lineage.

**Other checkouts.** A second machine still bound to the OCI bucket gets
`Backend configuration changed` from `oci-infra-init`. Give it the new
`.oci-backend.env` and run `make oci-infra-reinit OWNER_ALIAS=<alias>`, never
`-migrate-state`: its copy of the old bucket is not newer than R2's.

**Retiring the old bucket**, by hand, once a few applies have gone through R2:
in the OCI console, Object Storage, the state bucket, delete its objects
(versioning was on, so delete the previous versions too, or the bucket will
not delete), then the bucket. Delete the Customer Secret Key under your user
and `infra/oci/.oci-backend.env.legacy`. Nothing in this repository automates
it.

### Credentials

The key pair is the R2 token's S3 credentials. Terraform reads them from the
environment as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`; the Makefile
exports both out of `.oci-backend.env` and never puts them in argv or in
`-backend-config`, which Terraform would write in plain text into
`.terraform/terraform.tfstate`. A bare `terraform init` run by hand has to
export them itself, together with `AWS_REQUEST_CHECKSUM_CALCULATION`, and has
to pass `-backend-config=key=<alias>-free-sre-simulator.tfstate`:
`backend.tf` carries **no default key**, so a manual init that omits it stops
with `The attribute "key" is required by the backend` rather than quietly
picking a shared object. Prefer `make oci-infra-init`, which derives the key.

### `.oci-backend.env` is data, not makefile text

The Makefile reads the file as `KEY=VALUE` lines and binds only these seven
keys: `R2_ACCOUNT_ID`, `OCI_STATE_BUCKET`, `OCI_STATE_ENDPOINT`,
`OCI_STATE_REGION`, `OCI_STATE_NAMESPACE`, `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY`; other keys are ignored. Blank lines, `#` comments, a
trailing `# note`, an `export` prefix, spaces around the equals and CRLF line
endings are all accepted; the value itself may not contain whitespace.

Which bucket the file names follows from which key it sets. `R2_ACCOUNT_ID`
composes `https://<id>.r2.cloudflarestorage.com` with region `auto`;
`OCI_STATE_NAMESPACE`, which only `.oci-backend.env.legacy` should carry,
composes the old Object Storage endpoint with region `eu-frankfurt-1`. A file
with both is refused rather than resolved, and an explicit
`OCI_STATE_ENDPOINT` or `OCI_STATE_REGION` beats either composition. Every
value except the key pair is checked against a character allowlist at parse
time, because it is interpolated into a shell command line; the key pair goes
only into Terraform's and curl's environment and stdin.

Anything else — a `KEY := value` makefile assignment, a bare `$(shell ...)`,
a target — is refused **by line number** rather than ignored, because under
the previous `-include` such a line did something, and half-reading a file
that used to work is worse than refusing it. A key repeated in the file is
refused too: make would otherwise take the last one without saying so. A
command-line `VAR=value` still wins over the file, and the file still wins
over the environment.

This matters beyond tidiness: `-include` *executes* the file as makefile
text, at parse time, with make's privileges. A state file an operator edits
by hand is the one channel into these targets with no other validation on it.

**`oci-infra-init` and `oci-infra-plan` both require `OWNER_ALIAS`, and refuse
without it.** The object key is derived from it —
`<alias>-free-sre-simulator.tfstate` — and `init` is the one target that writes
that key into `.terraform/`, which every later target then reads back. There is
deliberately **no shared default key**: an earlier revision fell back to
`sre-simulator-free.tfstate`, so two operators who each omitted the alias landed
on the same state object and the second `apply` proposed destroying the first
one's box. Documenting that hazard was not enough, because the omission is
silent at the moment it matters.

`oci-infra-plan`, `oci-infra-apply` and `oci-infra-destroy` additionally refuse
when the alias on the command line disagrees with the key `init` recorded in
`.terraform/`. Terraform reads the recorded key, not the flag, so without that
check `oci-infra-init OWNER_ALIAS=jdoe` followed by `oci-infra-plan
OWNER_ALIAS=alice` would plan alice's resources against jdoe's state — and the
apply of a plan computed that way reads as a destroy.

One escape hatch remains, and it is explicit: `make test-infra`
(`terraform init -backend=false`) for validation and `terraform test`, which
need no state at all.

`OCI_STATE_KEY` is **not** a second one, despite looking like it. It is accepted
only as a restatement of the alias-derived key: a value that disagrees with
`OWNER_ALIAS` is refused at parse time, and a value that agrees is exactly what
the Makefile would have derived anyway. Sharing one state object on purpose is
therefore done by sharing the `OWNER_ALIAS` it is derived from — which is the
point, because the key and the resource names the plan carries then cannot say
different things.

## Idle reclamation

OCI reclaims Always Free instances idle for over 7 days (95th-percentile CPU
**and** network **and** memory all below 20%), which is a real risk for a
low-traffic demo.

- Primary mitigation: upgrade the tenancy to Pay-As-You-Go. The policy applies
  only to Always-Free-only tenancies, and Always Free resources remain $0.
- Secondary: this root plus cloud-init makes a rebuild roughly 15 minutes with
  no manual steps: the state is in R2, outside the tenancy, and DNS is at the
  DNS provider. The reserved public IP survives instance replacement, so the
  A record changes only when the public IP resource itself is recreated (a
  full destroy, or a reclaimed
  tenancy). Confirm it after every apply with `make oci-dns-check`; a proxied
  Cloudflare record answers with Cloudflare's addresses, so the check skips
  the Cloudflare edge.

Do not paper over it with a `stress-ng` keepalive cron.

## AIOps read-only identity

`aiops_reader.tf` creates, when `aiops_reader_enabled = true`, an IAM identity
that an assistant or a script can use to look at the tenancy without being
able to change it or read its secrets. It is off by default and adds nothing
to a plan until it is turned on.

| Resource | Notes |
| --- | --- |
| User `<alias>-free-aiops-reader` | In the tenancy's Default identity domain; primary email required. Capabilities: API keys only. Console password, auth token, Customer Secret Key, SMTP credential, database password and OAuth2 client credential are all off, so a leaked key cannot be traded for another credential |
| Group `<alias>-free-aiops-readers` | Same domain, with the user as its only member |
| API key | Takes a **public** key PEM; the private key never leaves the owner's machine and never reaches tfvars, a plan or state |
| Policy `<alias>-free-aiops-reader` | Attached to the tenancy, because one statement is tenancy-wide |

### What the policy grants

The group is named by OCID (`group id <ocid>`)
([policy subject](https://docs.oracle.com/en-us/iaas/Content/Identity/policysyntax/subject.htm)).
`<box>` is `compartment id <compartment_ocid>`, or `tenancy` when
`compartment_ocid` is the tenancy itself.

| Statement | Why |
| --- | --- |
| `inspect all-resources in tenancy` | List anything, "without access to any confidential information or user-specified metadata" ([verbs](https://docs.oracle.com/en-us/iaas/Content/Identity/policieshow/Verbs.htm)) |
| `read instances in <box>` | List the box and its state. Not `instance-family`: see below |
| `read` on `vcns`, `subnets`, `security-lists`, `route-tables`, `network-security-groups`, `internet-gateways`, `nat-gateways`, `public-ips`, `vnics` in `<box>`, one statement each | The box's network. Not `virtual-network-family`: see below |
| `read metrics in <box>` | `SummarizeMetricsData` ([Monitoring policy reference](https://docs.oracle.com/en-us/iaas/Content/Identity/Reference/monitoringpolicyreference.htm)) |
| `read log-groups in <box>` | Log search needs read on the log group as well as on the content ([searching logs](https://docs.oracle.com/en-us/iaas/Content/Logging/Concepts/searchinglogs.htm)) |
| `read log-content in <box>` | `ListSearchLogs` ([Logging policy reference](https://docs.oracle.com/en-us/iaas/Content/Identity/Reference/loggingpolicyreference.htm)) |
| `read audit-events in <box>` | `ListEvents` ([Audit policy reference](https://docs.oracle.com/en-us/iaas/Content/Identity/Reference/auditpolicyreference.htm)) |

Nothing names `secret-family`, vaults, keys, buckets or objects beyond the
tenancy-wide inspect. `tests/aiops_reader.tftest.hcl` pins the exact list and
refuses any write verb or sensitive type, and `scripts/oci-aiops-reader.test.sh`
(run by `make test-shell`) asserts the same on the source without needing the
provider.

**Why `read instances` and not `read instance-family`.** `inspect instances`
covers no instance API at all, and `read instances` (`INSTANCE_READ`) covers
`ListInstances` and `GetInstance`, which "include any user-provided metadata
added to the instance"
([Core Services details](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/corepolicyreference_topic-Details_for_Verb__ResourceType_Combinations.htm)).
No permission separates the metadata from the rest of the instance, so a reader
that can see the box can see its `user_data` and `ssh_authorized_keys`. The
family would add `console-histories` and `instance-images`, which together with
`instances` make `ShowConsoleHistoryData`, the serial console log, readable;
`read instances` alone does not. The consequence is a rule for this root:
**`cloud-init.yaml.tftpl` must never carry a secret.** Today it holds the SSH
public key, the ACME contact address and pinned versions.

**Why networking type by type.** `virtual-network-family` includes
`ipsec-connections`, and `read` on it grants
`IPSEC_CONNECTION_DEVICE_CONFIG_READ`, which covers
`GetIPSecConnectionTunnelSharedSecret`: the VPN pre-shared key
([Core Services details](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/corepolicyreference_topic-Details_for_Verb__ResourceType_Combinations.htm),
[resource types](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/corepolicyreference_topic-ResourceTypes.htm)).
The grants name only the types the box uses; `cpes`, the `drg-*` types,
`ipsec-connections`, cross-connects, virtual circuits and peering stay at
inspect.

**What `inspect all-resources` still shows.** Inspect is not nothing. It lists
object *names* in every bucket (`inspect objects` covers `ListObjects` and
`HeadObject`, not `GetObject`:
[Object Storage reference](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/objectstoragepolicyreference.htm)),
secret names but not their contents (`GetSecretBundle` needs
`SECRET_BUNDLE_READ`:
[Vault reference](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/keypolicyreference.htm)),
policy statements in full, the contents of security lists and route tables, and
users and groups. If any of that is too much, replace the tenancy-wide inspect
with per-family inspects; `oci os object list` on the state bucket is therefore
*allowed* by design, and the acceptance check below refuses `GetObject` instead.

### Identity domains

The user, group and key are `oci_identity_domains_*` resources. Only an
identity-domain user carries every credential capability: the legacy
`oci_identity_user_capabilities_management` can switch off console
passwords, auth tokens, Customer Secret Keys and SMTP credentials, but not
database passwords or OAuth2 client credentials, which a domain user has by
default
([user capabilities](https://docs.oracle.com/en/learn/automate-iam-user-capability-management/index.html)).
So this root needs a tenancy with identity domains, which is every tenancy
created in recent years; a legacy IAM tenancy is not supported. The domain is
the tenancy's `Default`, looked up by name, unless
`aiops_reader_idcs_endpoint` names another; a missing `Default` domain stops
the plan with that explanation.

To see the tenancy's domains and their URLs, list them with your admin
profile
([viewing identity domains](https://docs.oracle.com/en-us/iaas/Content/Identity/domains/to-view-identity-domains.htm)):

```bash
oci iam domain list --compartment-id <tenancy-ocid> --all \
  --query 'data[].{name:"display-name", url:url}' --output table
```

The acceptance check prints the same list as the reader.

### Owner steps

1. Generate the key pair locally. Only the public half goes to Terraform:

   ```bash
   umask 077
   openssl genrsa -out ~/.oci/sre-reader.pem 2048
   openssl rsa -pubout -in ~/.oci/sre-reader.pem -out ~/.oci/sre-reader_public.pem
   ```

2. Turn it on in `terraform.tfvars`, pasting the **public** PEM; a value
   containing `PRIVATE KEY` is refused by validation:

   ```hcl
   aiops_reader_enabled = true
   tenancy_ocid         = "<tenancy-ocid>"   # the tenancy line of ~/.oci/config
   aiops_reader_email   = "<you+aiops@example.com>"
   aiops_reader_api_public_key = <<-EOT
     -----BEGIN PUBLIC KEY-----
     ...
     -----END PUBLIC KEY-----
   EOT
   ```

3. Plan and apply with your admin profile. The plan must show exactly
   `Plan: 4 to add, 0 to change, 0 to destroy`: the domain user, group and
   API key and the policy, and nothing for the box:

   ```bash
   make oci-infra-plan  OWNER_ALIAS=<alias>
   make oci-infra-apply OWNER_ALIAS=<alias> CONFIRM_APPLY=<alias>
   make oci-infra-output
   ```

4. Add the reader profile to `~/.oci/config` from the outputs
   `aiops_reader_user_ocid` and `aiops_reader_fingerprint`:

   ```ini
   [sre-reader]
   user=<aiops_reader_user_ocid>
   fingerprint=<aiops_reader_fingerprint>
   tenancy=<tenancy-ocid>
   region=eu-frankfurt-1
   key_file=~/.oci/sre-reader.pem
   ```

5. Run the acceptance check. IAM changes can take a minute or two to
   propagate, so a first `NotAuthorizedOrNotFound` on an allowed read means
   wait and retry:

   ```bash
   make oci-aiops-reader-check \
     OCI_AIOPS_USER_OCID=<aiops_reader_user_ocid> \
     OCI_AIOPS_COMPARTMENT_OCID=<aiops_reader_compartment_ocid> \
     OCI_STATE_BUCKET=<bucket> OWNER_ALIAS=<alias>
   ```

   It signs only as `[sre-reader]` (`OCI_AIOPS_PROFILE` to rename it), refuses
   `DEFAULT` and any profile whose `user=` is not the reader, and clears every
   `OCI_CLI_*` override. It must show the instance, VCN, metric, audit and log
   group reads allowed, `HEAD` of the state object allowed (proving the object
   exists, since OCI answers a missing object and a refused one alike), and
   `GET` of it refused, as well as a secret bundle, the serial console
   history and a VPN tunnel's pre-shared key when the compartment has one. A
   refusal counts only when OCI answers with an authorization error, and a
   listing that fails (a timeout, a refusal) fails the check rather than
   skipping its probe; `OCI_AIOPS_SECRET_OCID`,
   `OCI_AIOPS_CONSOLE_HISTORY_OCID` and `OCI_AIOPS_IPSEC_TUNNEL_OCID` probe a
   known resource directly. Set
   `OCI_STATE_BUCKET=none` when state is not in OCI Object Storage.

To rotate the key, generate a new pair, replace the public PEM and apply: the
key resource is replaced, and the fingerprint output changes with it. To
remove the identity, set `aiops_reader_enabled = false` and apply.

## Why apply is not automated in CI

Automating `terraform apply` here would mean storing a tenancy-wide API signing
key as a repository secret — a large blast radius for a path one operator runs
by hand a handful of times a year. CI runs only the credential-free
`terraform fmt`, `validate` and `test`.

## What CI does run

`.github/workflows/ci.yml` has two jobs for this root, `terraform-validate`
and `oci-shape-e2e`. `ci-gate` counts both results, so both are
merge-blocking, and neither holds credentials, so both run on fork pull
requests.

`terraform-validate` is the static half:

| Step | Covers |
| --- | --- |
| `terraform fmt -check -recursive` from `infra/` | both roots, including this nested one |
| `init -backend=false`, `validate`, `test` in `infra/` | the Azure root, which no workflow ran before |
| `init -backend=false`, `validate`, `test` here | 137 test cases, all on `mock_provider` |
| render `local.cloud_init`, then `bash -n` + `shellcheck` | the bootstrap script the instance actually boots |

The last step is worth explaining. It renders through `terraform console`
rather than re-invoking `templatefile()` in the workflow, so the script that
gets linted is the output of this root's own `local.cloud_init` and cannot
drift from what cloud-init writes. `console` refuses to run against an
uninitialised backend, so the step drops a `backend_override.tf` selecting the
local backend for that step alone — `.gitignore` covers `infra/oci/*_override.tf`
so a local reproduction cannot commit one. The expression wraps `yamldecode`,
which means the step also fails if the rendered `user_data` stops being
parseable YAML.

`terraform.tfvars.example` doubles as the fixture for that render, so CI also
proves the documented example still satisfies every variable validation.

### `oci-shape-e2e`: the same shape, actually running

Every assertion above is static. None of them can observe a Traefik that
installed cleanly and then refused to update, or a redirect that never fires,
or a source address quietly rewritten on the way in — and those are precisely
the three failures the aarch64 dry-run VM found. So a second merge-blocking
job, `oci-shape-e2e`, boots the real thing.

It runs on `ubuntu-26.04-arm`: a free GitHub-hosted runner for public
repositories, 4 vCPU / 16 GB, the same architecture as A1.Flex and the same
Ubuntu release as `ubuntu_version`. It runs the k3s install block, not the
whole bootstrap: apt, the firewall flush and the swap file run only on the box. The runner
*is* a Linux VM, so k3s is installed directly on it rather than nested inside
another one.

k3s runs there in a network namespace of its own. Some runners already have a
service on `127.0.0.2:443`, and Traefik, which binds `:443` on every address,
crash-looped on them. In the namespace only the box's programs listen, so
`hostNetwork`, the shared config and the install command stay the real ones.

| Step | What only a running cluster can show |
| --- | --- |
| install `traefik-config.yaml` into `manifests/`, then `diff` it back | the file CI runs is the repository's, differing only in the ACME address |
| install k3s with the command extracted from the rendered `local.cloud_init` | the flags cannot drift from the ones the instance boots |
| `rollout status deploy/traefik` | bug 1: an invalid `HelmChartConfig` never produces a rollout |
| no svclb DaemonSet, no `traefik` Service, `hostNetwork: true`, `podIP == hostIP` | the shape that preserves the client IP |
| a pod curls the node IP through a `traefik/whoami` Ingress | `301` from the web entrypoint, and `X-Real-Ip` equal to the caller's own pod IP |
| flip `permanent: true` to `false`, re-apply, wait for a `302` on the wire | bug 2: a deadlocked rolling update keeps serving the old config while helm reports success |

Two details are deliberate. The probe runs **from a pod**, not from the runner:
loopback traffic would prove nothing about client-IP integrity, exactly as on
the box, where `-i lo -j ACCEPT` makes a local `curl` meaningless. And the
re-apply assertion reads the redirect **on the wire** rather than the pod spec,
because bug 2's whole signature is a spec that updates while the process
serving traffic does not.

The manifest is written before k3s is installed, reproducing the fresh-boot
ordering in which a bad config is fatal rather than cosmetic.

CI cannot complete an ACME order — a runner has no public DNS — so Traefik
serves its self-signed default certificate and the HTTPS probe uses `curl -k`.
Real certificate issuance is verified on the box, once, at first bring-up.

**Not covered here:** `helm test` and the Playwright suite. They belong to
`free-e2e`, which runs the application chart on k3d; this job is about the
node-level shape underneath it, and today's images are amd64-only anyway
(PR 3). Once multi-arch images land, running the browser suite against this
arm64 cluster is a worthwhile follow-up.

`scripts/terraform-gate.test.sh` (run by `make test-shell`) locks the wiring of
both jobs: that `ci-gate` counts each result, that neither ever grows a
`secrets.` or `environment:` reference, that both roots stay covered, that
`oci-shape-e2e` keeps consuming the shared `traefik-config.yaml` on an arm64
runner, and that `traefik-config.yaml` keeps the three properties the aarch64
dry-run VM proved it needs.
