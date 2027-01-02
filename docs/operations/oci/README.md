# OCI (k3s) Operations

Operator runbook for the single-node k3s box on an OCI Always Free A1.Flex
instance: build the box, reach its cluster, create the Secrets, deploy,
verify, check costs, ship metrics and logs. The Terraform root that builds the box, and why it is
shaped the way it is, is described in
[infra/oci/README.md](../../../infra/oci/README.md). The cloud-neutral runbook
is [docs/OPERATIONS.md](../../OPERATIONS.md).

The steps use these placeholders: `<host>` is `OCI_INGRESS_HOST`, `<ip>` the
box's reserved public IP (`make oci-infra-output`, `public_ip`), `<alias>`
your `OWNER_ALIAS`. The box serves one of two edges: `cloudflare` (default,
proxied DNS, NSG admits only Cloudflare) or `direct` (plain A record, NSG open
to the internet); see [Direct edge](#direct-edge-no-cloudflare). Run every
command from the repository root.

## Runbook

### 1. Accounts and inputs

Each account is set up once; the step names where its value ends up.

- **OCI tenancy** with `oci setup config`, Terraform, an SSH keypair and
  `infra/oci/terraform.tfvars`, as in the
  [Terraform root prerequisites](../../../infra/oci/README.md#prerequisites).
  Put your address in `ssh_allowed_cidrs`: port 22 is closed otherwise
  ([firewall](../../../infra/oci/README.md#the-firewall)). Add a
  [budget with an alert](https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/budgetsoverview.htm)
  on the tenancy so a billable resource cannot run unnoticed.
- **DNS A record** for `<host>` pointing at `<ip>`: proxied on Cloudflare, or
  plain at any provider for the [direct edge](#direct-edge-no-cloudflare).
- **Neon** Postgres: the pooled connection string (host contains `-pooler`,
  `sslmode=require`); see
  [Postgres mode](../../ARCHITECTURE.md#postgres-mode-neon-free-tier). It goes
  into Secret `neon-db` in step 4.
- **OpenRouter**: an [API key](https://openrouter.ai/settings/keys) with a
  credit limit set on the key, and a base model id for `OCI_OPENROUTER_MODEL`
  ([per-route models](../../AI_RUNTIME.md#openrouter-per-route-models)). The
  key goes into Secret `openrouter` in step 4. Prefer a limit that resets
  daily: once it is reached, running games end and no new ones are played until
  the reset.
- **Cloudflare Turnstile**: a
  [widget](https://developers.cloudflare.com/turnstile/get-started/) whose
  hostname is `<host>`. It gives a site key and a secret key for step 4.
  Turnstile works on either edge.
- **GitHub OAuth app** (optional, enables GitHub login and Medium/Hard):
  [create one](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
  with homepage `https://<host>` and authorization callback URL exactly
  `https://<host>/api/auth/github/callback`, no wildcard; leave **Enable
  Device Flow** off. The app asks for no scope: it reads only
  the public profile.

Deploy inputs live in `.env.oci` at the repository root: copy
[.env.oci.example](../../../.env.oci.example), which holds the values of the
running deployment except its host, and set your own `OCI_INGRESS_HOST`, `OCI_EDGE` and models. It holds
names, hosts and model ids only ([Inputs](#inputs)). Secret values (the Neon
URL, the OpenRouter key, the Turnstile and OAuth keys) are kept in a password
manager and typed into `make oci-secrets`; they never go into a file in the
repository.

### 2. Build or rebuild the box

Remote state, once. Terraform state lives in a Cloudflare R2 bucket, off the
OCI tenancy it describes
([State backend](../../../infra/oci/README.md#state-backend)). Create the
bucket and an **Object Read & Write** API token scoped to that bucket alone
([steps](../../../infra/oci/README.md#bucket-and-token)), then copy
`infra/oci/.oci-backend.env.example` to `infra/oci/.oci-backend.env`, a
gitignored file of `KEY=VALUE` lines
([format](../../../infra/oci/README.md#oci-backendenv-is-data-not-makefile-text)),
and `chmod 600` it:

```bash
R2_ACCOUNT_ID=<cloudflare-account-id>
OCI_STATE_BUCKET=sre-simulator-tfstate
AWS_ACCESS_KEY_ID=<r2-token-access-key-id>
AWS_SECRET_ACCESS_KEY=<r2-token-secret-access-key>
```

Check that the bucket honours the conditional create the state lock is built
on; the second create must answer `412`:

```bash
make oci-infra-lock-probe
```

The targets also export `AWS_REQUEST_CHECKSUM_CALCULATION=when_required`; a
`terraform` command run by hand must export it too. R2 has no object
versioning, so `oci-infra-apply` and `oci-infra-destroy` save the current
state to `infra/oci/.state-backups/` before they write
([why](../../../infra/oci/README.md#no-versioning-so-a-backup-before-every-write)).

A checkout whose state is still in the OCI Object Storage bucket moves it once
with `make oci-infra-migrate-state OWNER_ALIAS=<alias>`
([steps, verification and rollback](../../../infra/oci/README.md#moving-the-state-off-oci-object-storage)).
This is a single-operator procedure: stop every apply against the OCI
backend, on every machine, before migrating, because no lock spans the two
buckets. Any other checkout already bound to a different bucket re-binds with
`make oci-infra-reinit OWNER_ALIAS=<alias>`.

First build: `oci-infra-init` once per checkout, then plan (details in
[Usage](../../../infra/oci/README.md#usage)):

```bash
make oci-infra-init OWNER_ALIAS=<alias>
make oci-infra-plan OWNER_ALIAS=<alias>
```

To rebuild an existing box, for a merged cloud-init or Traefik template change
or a broken box, plan a replacement instead of `oci-infra-plan`
([why](../../../infra/oci/README.md#template-changes-need-a-deliberate-rebuild)):

```bash
make oci-infra-rebuild OWNER_ALIAS=<alias>
```

A rebuild wipes the cluster: workloads, Secrets and Traefik's certificate
state. Neon and OpenRouter are external and keep their data. Read the plan
before applying it. A rebuild plan must show exactly:

- `Plan: 1 to add, 1 to change, 1 to destroy`;
- `oci_core_instance.k3s` must be replaced;
- `oci_core_public_ip.k3s` updated in-place, with only `private_ip_id`
  changing: the reserved address, and so the A record, stay;
- no NSG rule destroyed.

If the plan differs, stop and find out why before applying. Then apply the
saved plan:

```bash
make oci-infra-apply OWNER_ALIAS=<alias> CONFIRM_APPLY=<alias>
```

A rebuild also moves the box to the newest image of `ubuntu_version`
(26.04 by default): the running instance ignores image changes, so only a
replacement picks up a new release. Check that `terraform.tfvars` does not
pin `ubuntu_version`, and do it in a quiet window, since the site is down
from the apply until the deploy below. The full sequence is
`oci-infra-rebuild` and `oci-infra-apply`, `oci-kubeconfig` (step 3),
`oci-secrets` (step 4) and `oci-deploy TAG=<current tag>` (step 5), then the
deploy target of any add-on running on the box. The reserved IP and the DNS
record survive; the SSH host key does not, so check its fingerprint in step 3.
After the deploy, the box must report `VERSION_ID="26.04"`, the node `Ready`
and the public probe `Probe status: 200`.

"Out of host capacity" is the common failure here; see
[the fix](../../../infra/oci/README.md#expect-out-of-host-capacity). The apply
ends with a post-apply checklist for the chosen edge.

### 3. Reach the cluster

A new instance has a new SSH host key. Check it out of band before trusting
it: cloud-init prints the host key fingerprints to the serial console between
`BEGIN SSH HOST KEY FINGERPRINTS` and `END SSH HOST KEY FINGERPRINTS`. Read
them in the OCI console (the instance, Console history, Capture console
history) or with the CLI:

```bash
# make loads the state-backend credentials; a bare `terraform output` would not.
INSTANCE=$(make -s --no-print-directory oci-infra-output | awk -F'"' '/^instance_id /{print $2}')
ID=$(oci compute console-history capture \
  --instance-id "$INSTANCE" \
  --wait-for-state SUCCEEDED --query 'data.id' --raw-output)
oci compute console-history get-content --instance-console-history-id "$ID" \
  --length 1000000 --file - | sed -n '/BEGIN SSH HOST KEY/,/END SSH HOST KEY/p'
```

Then drop the old entry and connect. Accept the key only if the
`SHA256:...` fingerprint ssh shows for its key type matches the console's;
otherwise answer `no` and find out why:

```bash
ssh-keygen -R <ip>
ssh sre@<ip> 'sudo cloud-init status --wait; grep VERSION_ID /etc/os-release; k3s --version; sudo k3s kubectl get nodes'
```

Expect `status: done`, the `ubuntu_version` release (`VERSION_ID="26.04"`), the `K3S_VERSION` from
[versions.env](../../../versions.env), and the node `Ready`. `make oci-ssh`
opens an interactive shell on the box for the same checks.

Fetch the kubeconfig. It is written to `~/.kube/sre-simulator-free`, with the
API server rewritten to `https://127.0.0.1:6443` and the context named
`sre-simulator-oci`:

```bash
make oci-kubeconfig
```

Port 6443 is closed at the NSG, so the API is reached through an SSH tunnel;
it replaces Tailscale, and there is no tailnet node on the box
([why, and when to revisit](../../../infra/oci/README.md#operator-access-an-ssh-tunnel-not-tailscale)).
Open it in a second terminal and leave it running:

```bash
ssh -N -o ServerAliveInterval=30 -L 6443:127.0.0.1:6443 sre@<ip>
```

Back in the first terminal:

```bash
export KUBECONFIG=~/.kube/sre-simulator-free
kubectl get nodes -o wide
```

Every `oci-*` deploy target refuses a context whose API server is not
`OCI_KUBE_API_SERVER` (default `https://127.0.0.1:6443`) and prints the
context and server it found, so a stale AKS or k3d context is never deployed
to or deleted from.

### 4. Create the Secrets

```bash
make oci-secrets
```

It creates the namespace if missing and, for each of the three Secrets that
does not exist yet, prompts on the terminal without echo. The prompts are
labelled: the Neon connection string, the OpenRouter key, the **Turnstile site
key**, the **Turnstile secret key**, then the optional GitHub OAuth client ID
and secret (leave both empty for no GitHub login). It generates
`auth-session-secret` and `anti-abuse-hmac-secret` itself. An empty required
answer aborts before anything is written. It ends by printing each Secret's
key names, never the values.

Do not swap the two Turnstile keys. The site key is the public one, 24
characters, and is served to every browser; the secret key is longer and only
the backend reads it. Pasting the secret key into the site-key prompt
publishes it in the page.

Rotation: `make oci-secrets OCI_SECRETS_REPLACE=<name>` (space or comma
separated, for example `openrouter`) rewrites the keys the target asks for or
generates and keeps every other key. After writing a Secret it restarts the
Deployments that read it, since pods load Secret values only at start: the
backend for `neon-db` and `openrouter`, frontend and backend for
`sre-simulator-auth`. Replacing `sre-simulator-auth` regenerates both
generated keys, which signs every player out and resets the anonymous daily
runs.

GitHub login is a Helm value, so once the auth Secret holds both OAuth keys
run `make oci-refresh` (the target says so); a pod restart alone leaves login
off. To add the OAuth keys to an existing auth Secret without regenerating its
other keys, patch it, then run `make oci-refresh`:

```bash
read -rs GH_ID && read -rs GH_SECRET && \
  printf '{"stringData":{"github-client-id":"%s","github-client-secret":"%s"}}' \
    "$GH_ID" "$GH_SECRET" |
  kubectl -n sre-simulator patch secret sre-simulator-auth \
    --type merge --patch-file /dev/stdin
unset GH_ID GH_SECRET
```

Values reach kubectl only as files in a private temp dir removed on exit, and
a replace goes through `kubectl replace`, so no last-applied annotation keeps
a copy; [scripts/oci-secrets.sh](../../../scripts/oci-secrets.sh) holds the
exact commands.

### 5. Deploy

```bash
make oci-deploy TAG=vX.Y.Z
```

The other inputs come from `.env.oci`. The target checks the context, the
arm64 images, the Secrets and the base model before Helm, waits for the
rollout, records the deployment in `data/oci-route.env` and ends with a public
probe that must print `Probe status: 200` and the URL. On a fresh box the
probe can fail while Traefik is still obtaining the certificate; wait a minute
or two and run `make oci-refresh`.

For later releases, run `git pull` on `main`, because the chart comes from your
checkout and `TAG` selects only the images. Read the release's section in
`CHANGELOG.md` for changes to `.env.oci`, then run `make oci-refresh TAG=vX.Y.Z`.
Without `TAG` it redeploys the recorded tag and edge.

Both targets show a red maintenance banner on every page for the length of
the rollout. Just before `helm upgrade` they run the backend image's own
`maintenance.js on` inside the running backend pod (so the database
credential never leaves the cluster), wait `OCI_MAINTENANCE_LEAD_SECONDS`
(45) so open pages pick it up before any pod is replaced, and switch it off
once the rollout wait and the public probe pass. The flag carries its own
expiry (`OCI_MAINTENANCE_MINUTES`, 15): a deploy that fails leaves it on,
prints when it clears, and `make oci-maintenance-off` clears it sooner. A
first deploy, or the first rollout of the release that adds the banner, has
no backend that can show it and goes ahead without it.
`OCI_MAINTENANCE_BANNER=0` rolls out without it. For other planned work,
`make oci-maintenance-on MINUTES=30 MESSAGE='Database upgrade'`.

A backend that goes down without a deploy needs no switch: pages in use show
"The game server is not responding" within about a minute (90 s if it hangs
instead of refusing) and drop it when the backend answers again.

### 6. Verify

On both edges, the release, the frontend's trusted client-IP header and the
AI budget:

```bash
make oci-status
kubectl -n sre-simulator get deploy sre-simulator-frontend -o \
  jsonpath='{.spec.template.spec.containers[?(@.name=="frontend")].env[?(@.name=="TRUSTED_CLIENT_IP_HEADER")].value}'; echo
curl -s https://<host>/api/ai/budget
```

The header must be `x-real-ip` on the direct edge and `cf-connecting-ip` on
the Cloudflare edge ([why](#client-ip-headers)). The budget response is
described in [`GET /api/ai/budget`](../../AI_RUNTIME.md#get-apiaibudget);
`"degraded": true` means today's budget is spent and no new game can start
([quota exhaustion](../../AI_RUNTIME.md#when-the-budget-is-spent)).

On the direct edge, also check DNS, the redirect and the certificate:

```bash
make oci-dns-check
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://<host>/
curl -sv -o /dev/null https://<host>/ 2>&1 | grep -E 'HTTP/|issuer|expire'
```

Expect the A record to match the box, `301 https://<host>/`, then `200` with a
Let's Encrypt issuer and a future expiry date. The redirect is permanent:
Traefik answers a GET with 301 and other methods with 308, so `curl -I`
(a HEAD) shows 308.

Rate limit, direct edge only. This sends 400 requests, 25 at a time, each
with a different forged `X-Real-Ip` and `CF-Connecting-IP`, which is more than
the burst of 150 plus the refill of 5 per second can absorb. Some `429`
answers show the limiter keys on the TCP peer: the forged headers do not split
the bucket. All `200` is inconclusive, since requests slower than the refill
never drain the bucket; rerun closer to the box or with more parallelism.
Which header the app trusts is checked separately, by the
`TRUSTED_CLIENT_IP_HEADER` command above. The probe throttles your own IP for
about a minute.

```bash
seq 400 | xargs -P 25 -I{} sh -c 'n=$(({} % 250)); curl -s -o /dev/null -w "%{http_code}\n" \
  -H "X-Real-Ip: 10.9.$n.1" -H "CF-Connecting-IP: 10.8.$n.1" "https://$0/"' <host> \
  | sort | uniq -c
```

Last, play a real anonymous game in a browser: pass Turnstile, start an Easy
scenario, ask one chat question and run one command. Then the backend log
must show a `[token-usage]` line per AI call, with its route and model:

```bash
kubectl -n sre-simulator logs deploy/sre-simulator-backend --since=15m \
  | grep -E '\[token-usage\]|error' | tail -40
```

### 7. Check costs

OCI cost for the current month, by service and SKU. The tenancy OCID is the
`tenancy` line of `~/.oci/config`; the times are midnight UTC:

```bash
oci usage-api usage-summary request-summarized-usages \
  --tenant-id <tenancy-ocid> \
  --time-usage-started <YYYY-MM-01>T00:00:00Z \
  --time-usage-ended <YYYY-MM-DD>T00:00:00Z \
  --granularity MONTHLY --query-type COST \
  --group-by '["service","skuName"]'
```

Every line should be zero. Always Free block storage is 200 GB in total
across the whole tenancy, not per compartment, so boot volumes left over in
other compartments count against it and the excess is billed
([Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)).

OpenRouter spend per key and model is on the
[activity page](https://openrouter.ai/activity). Neon usage against the plan
limits is in the Neon console ([plans](https://neon.com/pricing)). Step 10
exports the OpenRouter numbers and GitHub Actions usage to Grafana Cloud;
Neon and OCI cost stay here.

### 8. Ship metrics and logs to Grafana Cloud

[grafana/k8s-monitoring](https://github.com/grafana/k8s-monitoring-helm)
runs one Alloy pod on the box that scrapes the kubelet, cAdvisor,
kube-state-metrics and node-exporter, tails pod logs, and pushes both to the
Grafana Cloud stack, so dashboards and alerts outlive the box. Its settings
are [helm/k8s-monitoring/values-oci.yaml](../../../helm/k8s-monitoring/values-oci.yaml);
the chart and the Alloy image are pinned in
[versions.env](../../../versions.env) (`K8S_MONITORING_CHART`,
`ALLOY_IMAGE_TAG`).

Once per stack, in Grafana Cloud: an access policy with only `metrics:write`
and `logs:write` and a token for it, kept in the password manager. From the
stack's Prometheus and Loki details pages, put the remote-write URL, the push
URL and each numeric user (instance ID) into `.env.oci` as
`OCI_GRAFANA_PROM_URL`, `OCI_GRAFANA_PROM_USER`, `OCI_GRAFANA_LOKI_URL` and
`OCI_GRAFANA_LOKI_USER`. They are not secret, but they name the stack, so they
stay out of the repository.

The token reaches the cluster only through stdin. With the 1Password CLI:

```bash
op read 'op://<vault>/<item>/credential' | make oci-observability-secret
make oci-observability-deploy
make oci-observability-status
```

With **Bitwarden**, unlock it, then put
`bash scripts/read-secret.sh 'bw://<item>/<field>'` in place of every `op read`, here
and below:

```bash
export BW_SESSION="$(bw unlock --raw)"
bash scripts/read-secret.sh 'bw://<item>/credential' | make oci-observability-secret
```

`<field>` is the name of a custom field, or `password` for the password of a login.

`oci-observability-secret` also prompts without echo when stdin is a
terminal. It refuses an empty or multi-line value before touching the cluster,
then creates Secret `grafana-cloud-write` (key `token`) in namespace
`monitoring`, or replaces it with `kubectl replace` when it exists, and prints
the key names. Rotation is the same command with the new token; Alloy reads
the Secret again within a minute, so nothing restarts.
`oci-observability-deploy` checks the context and the Secret, writes the
endpoints into a values file of its own, runs `helm upgrade --install` and
waits for the Alloy DaemonSet. `make oci-observability-template` renders the
same release locally, without a cluster, to read or diff before a deploy.

Verify in the stack's Explore, a few minutes after the deploy. Metrics:

```promql
count({cluster="sre-simulator-oci"})
up{cluster="sre-simulator-oci"}
```

The first should read 400 to 600 ([Series budget](#series-budget)); every
`up` series should be 1. Logs, then a check that no address got through:

```logql
{cluster="sre-simulator-oci", namespace="sre-simulator"} |= "[token-usage]"
{cluster="sre-simulator-oci"} |~ `\b[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\b`
```

The first lists a line per AI call; the second must return nothing. If data
is missing, the Alloy log says why (a 401 is the token, a 404 the URL):

```bash
kubectl -n monitoring logs ds/grafana-k8s-monitoring-alloy -c alloy --since=15m \
  | grep -E 'level=(error|warn)' | tail -20
```

#### Series budget

The Free tier counts at most 10k active series. Every source runs with an
explicit allowlist instead of the chart's default one, and labels nothing
groups by (`id`, `name`, `uid`, `pod_ip`, `host_ip`, `provider_id`, kernel and
runtime versions, among others) are dropped before the write-ahead log, so
they never become distinct series.

Measured on a k3d cluster with this values file, 12 pods and 13 containers on
one 10-vCPU node: 459 series. kube-state-metrics 240, node-exporter 142 (80
of them `node_cpu_seconds_total`, 8 modes per CPU), cAdvisor 61, kubelet 9,
the chart's own telemetry 7. The box has 2 vCPUs, which turns those 80 into
16, and runs about as many pods (frontend, backend, CoreDNS, local-path,
Traefik, the four monitoring pods, completed `helm-install` jobs), so it sits
near 400. Each further pod adds about 20 (some 16 from kube-state-metrics, 5
per container from cAdvisor), and a rollout briefly doubles the app's pods,
so expect 400 to 600: under a tenth of the cap. The nightly backup
([step 9](#9-back-up-the-database)) adds one series for its CronJob's last
success and keeps the pods of its last three successful and three failed
Jobs, about 16 series each from kube-state-metrics. To see what grows, in
Explore:

```promql
topk(10, count by (__name__) ({cluster="sre-simulator-oci"}))
```

#### What leaves the box

All of the app namespace's pod logs, and only error and warning lines from
`kube-system` and `monitoring` (klog `E`/`W`/`F` lines, or a line with
`error`, `warn`, `fatal`, `panic` or `failed` as a word).

The backend writes each record on one line, through
[backend/src/lib/log-line.ts](../../../backend/src/lib/log-line.ts): an event
name and a JSON object of fields picked for the log (names, codes, counts,
timings). One line matters because the container runtime splits output on
newlines and Alloy ships and redacts each piece on its own, so a value
printed across lines would escape a rule keyed on the line that names it.
The records carry no chat text, scenario text, client IP or AI provider
response body:

- `[token-usage]` lines carry route, model, token counts and latency; a
  failed call adds the HTTP status and the provider's own error code and
  message, never the rest of the body (OpenRouter's moderation refusal puts
  the flagged player text in `metadata.flagged_input`).
- `[chat-failure]` lines, one per player message that reached the AI budget
  check and got no complete reply, carry a `reason` and the error's class name.
  `budget_refused` is the per-minute or the player's own daily AI limit doing
  its job; every other reason needs a look. There is no line for a message
  refused earlier (rate limit, expired session, turn cap, body too large) or a
  failure after the player disconnected.
- `[gameplay]` lines, one per started, completed or abandoned game, carry the
  platform, difficulty, traffic source, grade and counts (messages, commands,
  failed replies, minutes), and `leftUnanswered` when the player left with a
  message the mentor had not answered. They carry no player name, session
  token or scenario title. A page reload counts as abandoned; later ones of the
  same game carry `repeat`, and the database keeps only the first.
- An error that can wrap a provider response is logged by class name and
  stage timings only, plus stack frames without the message line where
  Sentry cannot report. Storage, Redis and filesystem errors also carry a
  one-line message of at most 200 characters.
- Request logging is off.

Alloy then rewrites on the node, as a second line of defence for a log call
that regresses or a framework that prints on its own:

- In the app namespace, a line that starts with whitespace or a quote is
  dropped. It continues a record printed across lines (an inspected object,
  a stack, a quoted string), and would reach Loki without the field name
  that marks it.
- Everything from `metadata` (or a bare `flagged_input`) to the end of the
  line becomes `<redacted>`.
- `scenarioTitle` and a session-token prefix, inspected or JSON, become
  `<redacted>`.
- Every IPv4 and IPv6 address, in any namespace, becomes `<ipv4>` or
  `<ipv6>`.

`[token-usage]`, `[chat-failure]` and `[gameplay]` lines match none of these
and arrive unchanged, so dashboards and alert rules can parse them. `make test-oci-observability` renders the chart and
runs its pod-log pipeline in the pinned Alloy over
[scripts/fixtures/oci-observability-logs.tsv](../../../scripts/fixtures/oci-observability-logs.tsv),
multiline records included: a line that should be redacted, kept or dropped
and is not fails it.

### 9. Back up the database

Only the Neon database is backed up. Everything else is rebuilt rather than
restored: the Secret values are in 1Password, the chart and configuration in
Git, and a lost box is replaced by [step 2](#2-build-or-rebuild-the-box), then
`make oci-secrets`, `make oci-deploy`, `make oci-backup-secret` and
`make oci-backup-deploy`. The k3s datastore is not backed up.

There are two ways back, for different accidents:

- **Neon's own restore window**, first, for a bad migration, a deleted row or
  a wrong `UPDATE`. On the Free plan it reaches back up to 6 hours, limited
  to 1 GB of change history (Launch: 7 days, Scale: 30 days;
  [plans](https://neon.com/docs/introduction/plans)). Restore a branch to a
  point in time in the Neon console
  ([instant restore](https://neon.com/docs/manage/backups)); nothing here is
  involved.
- **The nightly dump in Cloudflare R2**, for anything older, or for losing the
  Neon project or account. It lives on Cloudflare, so it also survives losing
  the OCI tenancy.

A CronJob in the app's namespace (so it can read Secret `neon-db`) runs at
03:17 UTC. Its pod copies two static binaries into an `emptyDir` in an init
container from the pinned rclone image: rclone itself, and the age release
tarball checked against the sha256 in [versions.env](../../../versions.env).
The main container, from the pinned postgres image, then runs
`pg_dump --format=custom` against Neon's direct (unpooled) host, which it
derives from the pooled URL in `neon-db` by dropping `-pooler` from the
endpoint ID, because Neon advises against `pg_dump` through its PgBouncer.
The password is taken out of the URL and handed to `pg_dump` in
`PGPASSWORD`, so it never appears in a process listing.
It pipes the dump straight into `age`, encrypted to your public key, and
uploads the file as `neon/neon-<UTC timestamp>.pgdump.age`. The plaintext
exists only in the pipe; the private key never reaches the cluster. The job
connects to Neon once a night, so the Free compute wakes once and suspends
five idle minutes later; add no other periodic access. Custom format,
because it is compressed, can be listed (`pg_restore --list`, which the drill
uses to read the server version) and lets a restore drop Neon's roles and
grants with `--no-owner --no-privileges` at restore time.

#### Owner setup, once

1. **Enable R2** on the Cloudflare account that holds the Turnstile widget
   (dashboard, R2 Object Storage). The dashboard may ask for a payment method;
   the usage here stays inside the free tier of 10 GB-month of Standard
   storage, 1 million Class A and 10 million Class B operations a month
   ([pricing](https://developers.cloudflare.com/r2/pricing/)).
2. **Create the bucket**, Standard storage class (the free tier does not
   cover Infrequent Access). In the dashboard, or:

   ```bash
   npx wrangler r2 bucket create <bucket>
   ```

3. **Add the lifecycle rule** that deletes dumps after 30 days and cleans up
   uploads that never completed. In the dashboard: the bucket, Settings,
   Object Lifecycle Rules, Add rule, prefix `neon/`. Or:

   ```bash
   npx wrangler r2 bucket lifecycle add <bucket> expire-neon-dumps neon/ \
     --expire-days 30 --abort-multipart-days 1
   ```

   R2 deletes an expired object within about a day
   ([lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)).
   Retention is this rule's job, not the job's: the cluster's token then
   never needs to list or delete. If a lifecycle rule is not an option, the
   same 30 days can be pruned by hand with
   `rclone delete --min-age 30d r2:<bucket>/neon/` and the read and write
   token.

   Optional, recommended: a
   [bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/)
   so that a token stolen from the cluster cannot delete or overwrite the
   last week of dumps. A lock wins over the lifecycle rule, so keep it
   shorter than 30 days:

   ```bash
   npx wrangler r2 bucket lock add <bucket> keep-neon-dumps neon/ --retention-days 7
   ```

4. **Create two R2 API tokens** (R2, Manage API tokens, Create Account API
   token), both with **Specify bucket(s)** set to `<bucket>` only, the
   narrowest scope R2 offers
   ([tokens](https://developers.cloudflare.com/r2/api/tokens/)):
   - `neon-backup-r2`, permission **Object Read & Write**, for the cluster.
     R2 has no write-only permission.
   - `neon-backup-r2-read`, permission **Object Read only**, for the restore
     drill and a recovery.

   Each shows its S3 **Access Key ID** (32 hex characters) and **Secret
   Access Key** (64 hex characters) once. Save each pair in its own
   1Password item, in fields named `access-key-id` and `secret-access-key`,
   without spaces in the item name.
5. **Generate the age key pair straight into 1Password**, so the private key
   never touches a disk, then print its public recipient from there:

   ```bash
   age-keygen 2>/dev/null \
     | jq -Rs '{title: "neon-backup-age", category: "PASSWORD", fields: [{id: "password",
         type: "CONCEALED", purpose: "PASSWORD", label: "password",
         value: (split("\n") | map(select(startswith("AGE-SECRET-KEY-"))) | first)}]}' \
     | op item create --vault <vault> -
   op read op://<vault>/neon-backup-age/password | age-keygen -y
   ```

   `age-keygen` makes a post-quantum hybrid key by default (`age1pq1...`, about
   2000 characters), which suits a backup kept for weeks; it needs age 1.3 or
   later to decrypt. Losing this key loses every dump: 1Password is its only
   copy.
6. **Fill in `.env.oci`** ([.env.oci.example](../../../.env.oci.example)):
   `OCI_BACKUP_R2_ACCOUNT_ID` (dashboard, Account home, Account ID),
   `OCI_BACKUP_R2_BUCKET`, `OCI_BACKUP_AGE_RECIPIENT` (the line the last
   command printed), `OCI_BACKUP_OP_AGE_KEY=op://<vault>/neon-backup-age/password`
   and `OCI_BACKUP_OP_R2_READ_ITEM=op://<vault>/neon-backup-r2-read` (in Bitwarden
   `bw://neon-backup-age/password` and `bw://neon-backup-r2-read`). A
   bucket in the EU jurisdiction also needs
   `OCI_BACKUP_R2_ENDPOINT=https://<account-id>.eu.r2.cloudflarestorage.com`.

#### Deploy and the first run

```bash
{ op read op://<vault>/neon-backup-r2/access-key-id
  op read op://<vault>/neon-backup-r2/secret-access-key; } | make oci-backup-secret
make oci-backup-deploy
make oci-backup-run
make oci-backup-status
```

`oci-backup-secret` reads the ID on the first line and the secret on the
second (or prompts for both, without echo, on a terminal), refuses anything
that is not 32 and 64 hex characters before it touches the cluster, and
stores Secret `neon-backup-r2` the way `make oci-secrets` does: through files
in a private temp dir, never argv. It replaces an existing one; the next run
uses it. `oci-backup-deploy` checks that both Secrets hold their keys, then
applies [infra/oci/neon-backup.yaml](../../../infra/oci/neon-backup.yaml)
with the pinned images and the `.env.oci` values substituted;
`make oci-backup-template` prints the same render without a cluster.

`oci-backup-run` starts one Job from the CronJob, waits for it and prints its
log, which must end with
`neon-backup: uploaded neon/neon-<timestamp>.pgdump.age (<n> bytes) in <s>s`.
This is the one extra wake of the Neon compute. `oci-backup-status` shows the
schedule, the last scheduled and last successful times, the recent Jobs and
the R2 Secret's key names.

`make oci-down` deletes the namespace, the CronJob and `neon-backup-r2` with
it; rerun `oci-backup-secret` and `oci-backup-deploy` after the next deploy.

#### Restore drill

```bash
make oci-backup-restore-drill
```

It needs docker, rclone, age 1.3 or later and a signed-in 1Password CLI, or
Bitwarden's with `jq`. If `bw sync` fails, put `BW_OFFLINE=1` in front of that one
command: it skips the sync and reads the last local copy, which may be old. The drill
lists `neon/` with the read-only token from `OCI_BACKUP_OP_R2_READ_ITEM`,
downloads the newest dump (`OCI_BACKUP_DRILL_OBJECT=<name>` picks another),
reads the age key into its own memory, and pipes the
decrypted archive into a throwaway Postgres container of the major version
the dump was taken from, with no network. It then prints the row count of
every table and the applied migrations, names any migration in this checkout
the dump predates, and ends with the time taken per phase. It refuses a
`DOCKER_HOST` or docker context that is not this machine, calls no kubectl,
and takes no database URL, so it cannot restore into production.

The pinned postgres image restores into a server of its own major. A dump
from Neon Postgres 17 restores into `postgres:17-alpine`, by tag. The drill
refuses a dump from 16 or older, because the pinned `pg_restore` writes SQL
those servers reject. A dump from a newer major means
`NEON_BACKUP_PG_IMAGE_TAG` is behind, and the nightly `pg_dump` fails with
`server version mismatch` before then. The drill checks `DOCKER_HOST` and
the docker context (`DOCKER_CONTEXT` or the current one), and both must be
this machine.

Run the drill after the first backup and after every bump of
`NEON_BACKUP_PG_IMAGE_TAG` or `AGE_VERSION`, and write the total time down:
it is the restore part of the recovery time in
[Recovery](#database-lost-restore-into-a-new-neon-project). Against a local
stand-in for R2 and a seeded database of about 5,000 rows (a 175 KB dump)
the drill takes about 3 seconds, the same on a Postgres 17 or 18 source;
the size of a Neon Free database (0.5 GB at most) keeps it within minutes.

#### Alerts (for the Grafana alert slice)

The alert follows the latest run: it fires when the CronJob's last success is
more than 26 hours old (a night plus slack) and clears at the next success.
Failed Jobs are not a condition of their own, because kube-state-metrics keeps
reporting the three the CronJob retains after a later run succeeds. Suggested
rule, not built here:

```promql
time() - kube_cronjob_status_last_successful_time{namespace="sre-simulator", cronjob="neon-backup"} > 26 * 3600
```

The metric is in the kube-state-metrics allowlist of
[helm/k8s-monitoring/values-oci.yaml](../../../helm/k8s-monitoring/values-oci.yaml)
([step 8](#8-ship-metrics-and-logs-to-grafana-cloud)), which also watches
CronJobs. It has no series until the first success, so start the alert after
`make oci-backup-run`. The same signal from the pod logs, which step 8 ships for
the app namespace:

```logql
absent_over_time({namespace="sre-simulator", container="dump"} |= "neon-backup: uploaded" [26h])
```

### 10. Usage exporter: GitHub Actions and OpenRouter

[helm/usage-exporter](../../../helm/usage-exporter) polls two bills once
an hour and serves them as Prometheus gauges; Alloy from step 8 scrapes it
through its `k8s.grafana.com/scrape` pod annotation and ships the `usage_*`
series (about 40) to Grafana Cloud. The exporter is
[one dependency-free Node script](../../../helm/usage-exporter/files/exporter.mjs)
mounted from a ConfigMap into the official `node` image pinned in
[versions.env](../../../versions.env) (`USAGE_EXPORTER_NODE_IMAGE`), so there
is no image of ours to build or publish. It runs in `OCI_NAMESPACE`, the only
namespace that holds Secret `openrouter`, as a non-root user with a read-only
root filesystem and no service account token; its NetworkPolicy admits only
the `monitoring` namespace and lets out only DNS and HTTPS. It uses about
20 MiB of memory.

| Source | API | Credential |
| --- | --- | --- |
| GitHub Actions | `GET /users/<user>/settings/billing/usage` for the current UTC month, plus `GET /users/<user>/repos` to tell public repositories apart | Fine-grained PAT, Secret `usage-exporter-github` |
| OpenRouter | `GET https://openrouter.ai/api/v1/key` | The app's own key, Secret `openrouter` (`OCI_OPENROUTER_SECRET_NAME` / `_KEY`), mounted read-only |

Neon is left out: it offers no read-only API key, and its narrowest one (a
project-scoped key) still has Editor rights on the project, too broad to keep
in the cluster just to read usage. Check compute hours against the plan in the
[Neon console](https://console.neon.tech) by hand.

OCI cost is not exported. The Usage API needs OCI request signing with an
instance-principal session token, which means the OCI SDK or a hand-written
signer plus a dynamic group and an IAM policy, for a number the €1 budget
alarm already guards. Step 7 stays the way to read it.

#### Tokens the owner creates

- **GitHub**: a fine-grained personal access token on the account, with
  **Account permissions → Plan: Read-only** and nothing else; repository
  access can stay at "Public repositories". The usage report lists every
  repository by name, and the exporter tells the public ones apart from the
  account's public repository list, so no repository permission is needed.
  Set an expiry and a calendar reminder to rotate it.
- **OpenRouter**: none. The exporter reuses the app's key. `limit_remaining`
  exists only when the key has a credit limit, so give the key a limit in the
  OpenRouter dashboard if the credit-low query below should ever fire.

#### Deploy

Put the GitHub account into `.env.oci` as `OCI_USAGE_GITHUB_USER`. Then,
with the 1Password CLI:

```bash
op read 'op://<vault>/<github-item>/token' | make oci-usage-exporter-secret
make oci-usage-exporter-deploy
make oci-observability-deploy   # once, so Alloy picks up the scrape config
make oci-usage-exporter-status
```

`oci-usage-exporter-secret` uses the same code as `oci-observability-secret`:
it reads stdin (or prompts without echo), refuses an empty or multi-line value
before touching the cluster, creates or replaces Secret `usage-exporter-github`
(key `token`) in `OCI_NAMESPACE` and prints the key names. Rotation is the
same command; the exporter reads its credential files on every poll, so it
picks the new token up at the next poll without a restart. A source without
its Secret, key or input is off (`usage_exporter_source_enabled` 0), not an
error. `oci-usage-exporter-deploy` prints which sources are on, by Secret key
name, then runs `helm upgrade --install`. `oci-usage-exporter-template`
renders the chart locally, and `oci-usage-exporter-status` shows the pod, the
sources and the last poll result per source (`source=github result=ok
series=12`, or an HTTP status; never a body or a token).

#### Metrics

Every series carries `cluster="sre-simulator-oci"` and
`job="integrations/usage-exporter"`. Amounts are USD and month-to-date for
the UTC month.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `usage_exporter_source_enabled` | `source` | 1 when the source has its credential and input |
| `usage_exporter_source_up` | `source` | 1 when the last poll succeeded; a failed poll keeps the previous values |
| `usage_exporter_source_last_success_timestamp_seconds` | `source` | Unix time of the last good poll |
| `usage_exporter_source_errors_total` | `source` | Failed polls since the pod started |
| `usage_github_actions_included_used_usd` | | Gross USD of Actions **minutes in private repositories**: what draws on the plan's included $12 |
| `usage_github_actions_included_forecast_usd` | | Linear month-end forecast of the above (absent in a month's first hour) |
| `usage_github_actions_amount_usd` | `sku`, `kind` (`gross`, `discount`, `net`) | All Actions SKUs, public repositories and storage included |
| `usage_github_actions_quantity` | `sku`, `unit` | Gross quantity per SKU (`minutes` for runners) |
| `usage_github_actions_repo_amount_usd`, `usage_github_actions_repo_quantity` | `repository`, `visibility`, `unit` | The per-repository breakdown |
| `usage_openrouter_usage_usd`, `usage_openrouter_byok_usage_usd` | `window` (`all`, `daily`, `weekly`, `monthly`) | Credit used by the key; windows are the current UTC day, week, month |
| `usage_openrouter_limit_usd`, `usage_openrouter_limit_remaining_usd` | | The key's credit limit and what is left; absent when the key has no limit |
| `usage_openrouter_free_tier` | | 1 for a free-tier key |
| `usage_openrouter_free_model_requests` | `kind` (`used`, `limit`, `remaining`) | `:free` model requests in the current UTC day |

#### Queries for dashboards and alert rules

Thresholds are the plan allowances on
[GitHub's Actions billing page](https://docs.github.com/en/billing/concepts/product-billing/github-actions);
change the numbers here when the plan changes.
`max()` collapses the series a restart briefly duplicates.

GitHub Actions, month-to-date and its forecast:

```promql
max(usage_github_actions_included_used_usd{cluster="sre-simulator-oci"})
max(usage_github_actions_included_forecast_usd{cluster="sre-simulator-oci"})
```

The same forecast in PromQL alone, for a panel that should not depend on the
exporter's arithmetic (it divides by zero in a month's first hour):

```promql
max(usage_github_actions_included_used_usd{cluster="sre-simulator-oci"})
  / ((day_of_month() - 1 + hour() / 24) / days_in_month())
```

Alert at 75% of the included $12, the trigger for a self-hosted runner, and
when the month is on course to pass 100%:

```promql
max(usage_github_actions_included_used_usd{cluster="sre-simulator-oci"}) >= 0.75 * 12
max(usage_github_actions_included_forecast_usd{cluster="sre-simulator-oci"}) > 12
```

Where the minutes go:

```promql
sort_desc(max by (repository, visibility) (usage_github_actions_repo_quantity{cluster="sre-simulator-oci", unit="minutes"}))
```

OpenRouter credit low (needs a key limit, see above), and free-model requests
running out for the day:

```promql
min(usage_openrouter_limit_remaining_usd{cluster="sre-simulator-oci"}) < 1
min(usage_openrouter_free_model_requests{cluster="sre-simulator-oci", kind="remaining"}) < 100
```

No data: a source that stopped succeeding, an enabled source that has never
succeeded since the pod started (so it has no last-success series at all), and
the exporter gone altogether.

```promql
time() - max by (source) (usage_exporter_source_last_success_timestamp_seconds{cluster="sre-simulator-oci"}) > 3 * 3600
max by (source) (usage_exporter_source_enabled{cluster="sre-simulator-oci"} == 1)
  unless on (source) max by (source) (usage_exporter_source_last_success_timestamp_seconds{cluster="sre-simulator-oci"})
absent(usage_exporter_refresh_interval_seconds{cluster="sre-simulator-oci"})
```

Give the second rule a `for:` longer than one poll (say 2h), so a pod that has
just started is not reported before its first poll.

GitHub's usage report is not real-time and a month's first days carry little
data, so the forecast swings early on; give the forecast rule a `for:` of a
few hours.

### 11. Optional: a read-only OCI identity for AIOps

For an assistant or a script that should look at the tenancy without your
admin key: an IAM user whose policy lists everything, reads the box's
instance, network, metrics, logs and audit events, and cannot read secrets,
object contents, VPN keys or the serial console. It is off unless
`aiops_reader_enabled = true`. The steps are in
[AIOps read-only identity](../../../infra/oci/README.md#aiops-read-only-identity):

1. generate an RSA key pair locally and keep the private half in `~/.oci`;
2. set `aiops_reader_enabled`, `tenancy_ocid`, `aiops_reader_email` and the
   **public** PEM in `aiops_reader_api_public_key`;
3. plan (exactly 4 to add, nothing for the box) and apply as in step 2;
4. write the `[sre-reader]` profile from `aiops_reader_user_ocid` and
   `aiops_reader_fingerprint` (`make oci-infra-output`);
5. run the acceptance check, which signs only as that profile and fails if a
   read it must be refused succeeds:

```bash
make oci-aiops-reader-check \
  OCI_AIOPS_USER_OCID=<aiops_reader_user_ocid> \
  OCI_AIOPS_COMPARTMENT_OCID=<aiops_reader_compartment_ocid> \
  OCI_STATE_BUCKET=<bucket> OWNER_ALIAS=<alias>
```

## Profile and runtime auth

`helm/sre-simulator/values-oci.yaml` deploys the backend on Neon Postgres
(`database.driver: postgres`, Secret `neon-db`, key `connection-string`) and
live OpenRouter (Secret `openrouter`, key `api-key`). It leaves
`ai.openrouter.model` empty: `make oci-deploy` passes the base model from
`OCI_OPENROUTER_MODEL` and the Secret names from [Inputs](#inputs).

Both components read runtime auth from Secret `sre-simulator-auth`:

| Key | Required | Meaning |
| --- | --- | --- |
| `auth-session-secret` | yes | Signs viewer session cookies and the OAuth state; generated |
| `anti-abuse-hmac-secret` | yes | Signs the anonymous proof cookie and the client IP the frontend forwards to the backend; generated. Without it anonymous Easy answers 503 |
| `turnstile-site-key` | yes | Turnstile widget site key (public) |
| `turnstile-secret-key` | yes | Turnstile secret, checked by the backend. Without the pair anonymous Easy cannot pass verification |
| `turnstile-expected-hostname` | no | Rejects Turnstile tokens minted for another hostname |
| `github-client-id`, `github-client-secret` | no | GitHub OAuth app; both or neither |
| `github-callback-url` | no | The OAuth app's callback; login is disabled if it differs from the deployed one |

GitHub login is off in the profile; `make oci-deploy` turns it on only when
the Secret holds both OAuth keys. Without them the home page shows **Sign in
with GitHub** as a disabled grey button, `/api/auth/github/login` answers 503,
and only the anonymous Easy run (one a day) is playable; Medium and Hard
answer 403 `github_required`.

## Inputs

| Variable | Required | Meaning |
| --- | --- | --- |
| `OCI_INGRESS_HOST` | yes | Public hostname Traefik serves and requests an ACME certificate for |
| `DB_SECRET_NAME` | yes | Secret holding the Postgres connection string (key `connection-string`, a `postgres://` URL) |
| `OCI_OPENROUTER_SECRET_NAME` | yes | Secret holding the OpenRouter key |
| `OCI_OPENROUTER_SECRET_KEY` | no | Key inside that Secret, default `api-key` |
| `OCI_OPENROUTER_MODEL` | yes | Base model every route falls back to; backend readiness requires it |
| `OCI_AUTH_SECRET_NAME` | no | Runtime-auth Secret, default `sre-simulator-auth` |
| `OCI_OPENROUTER_MODEL_{CHAT,COMMAND,SCENARIO,PROBE}` | no | Per-route overrides |
| `OCI_OPENROUTER_FALLBACK_MODEL` | no | Model OpenRouter tries when the chat, command or scenario model fails; a paid slug is billed for the requests it answers. It must support every reasoning effort the backend sends ([details](../../AI_RUNTIME.md#openrouter-per-route-models)) |
| `OCI_AI_MINUTE_MAX` | no | AI requests a minute for all players together, default 20 |
| `OCI_AI_DAILY_MAX` | no | AI requests a UTC day for all players together; default is the account's free-model limit, and only a paid fallback model lets it go higher ([global AI budget](../../AI_RUNTIME.md#global-ai-budget)). The spending limit on the OpenRouter key is what stops the cost |
| `OCI_NAMESPACE` | no | Default `sre-simulator` |
| `TAG` / `OCI_IMAGE_TAG` | no | Released image tag; default `latest` |
| `OCI_BACKEND_IMAGE_REPOSITORY` | no | Another backend image, full repository without a tag; see [Backend image from another registry](#backend-image-from-another-registry) |
| `OCI_IMAGE_PULL_SECRET` | for a private image | Name of the pull Secret in `OCI_NAMESPACE` |
| `OCI_KUBE_API_SERVER` | no | Expected API server, default `https://127.0.0.1:6443` |
| `OCI_EDGE` | no | `cloudflare` (default) or `direct`; see [Direct edge](#direct-edge-no-cloudflare) |
| `OCI_PUBLIC_IP` | no | Box address for `oci-dns-check`; default `public_ip` from the `infra/oci` Terraform state |
| `OCI_SKIP_PUBLIC_PROBE` | no | `1` ends `oci-deploy` / `oci-refresh` after the in-cluster rollout wait, without the public probe |
| `OCI_SECRETS_REPLACE` | no | Secret names, space or comma separated, that `oci-secrets` replaces instead of skipping |
| `OCI_MAINTENANCE_BANNER` | no | `0` deploys without the maintenance banner; default `1` |
| `OCI_MAINTENANCE_MINUTES` | no | How long the deploy's banner lasts if nothing switches it off; default 15, at most 240 |
| `OCI_MAINTENANCE_MESSAGE` | no | Extra line under the deploy banner's default copy; one line, at most 200 characters |
| `OCI_MAINTENANCE_LEAD_SECONDS` | no | Wait between switching the banner on and `helm upgrade`; default 45, `0` skips it |
| `OCI_GRAFANA_PROM_URL`, `OCI_GRAFANA_LOKI_URL` | for `oci-observability-deploy` | The Grafana Cloud stack's Prometheus remote-write and Loki push URLs; `https://` |
| `OCI_GRAFANA_PROM_USER`, `OCI_GRAFANA_LOKI_USER` | for `oci-observability-deploy` | The numeric user (instance ID) of each |
| `OCI_BACKUP_R2_ACCOUNT_ID` | backups | Cloudflare account ID; the R2 endpoint is `https://<id>.r2.cloudflarestorage.com` |
| `OCI_BACKUP_R2_BUCKET` | backups | R2 bucket for the nightly dumps, under prefix `neon/` |
| `OCI_BACKUP_R2_ENDPOINT` | no | Overrides the endpoint, for an EU jurisdiction bucket |
| `OCI_BACKUP_AGE_RECIPIENT` | backups | age public key every dump is encrypted to |
| `OCI_BACKUP_OP_AGE_KEY` | drill | `op://` or `bw://` reference to the age private key |
| `OCI_BACKUP_OP_R2_READ_ITEM` | drill | `op://vault/item` or `bw://item` of the read-only R2 key pair (fields `access-key-id`, `secret-access-key`) |
| `OCI_BACKUP_DRILL_OBJECT` | no | Dump the drill restores instead of the newest, e.g. `neon-20261213T031700Z.pgdump.age` |
| `OCI_USAGE_GITHUB_USER` | for the usage exporter's GitHub source | Account whose Actions billing usage `oci-usage-exporter-deploy` reads; empty leaves that source off |

[.env.oci.example](../../../.env.oci.example) lists every key above except
the per-run switches `TAG`, `OCI_SKIP_PUBLIC_PROBE`, `OCI_SECRETS_REPLACE`,
`OCI_MAINTENANCE_*` and `OCI_BACKUP_DRILL_OBJECT`;
any other key in `.env.oci` is refused, and a malformed line is refused by
number. `.env.oci` is gitignored. make reads it as `KEY=VALUE` data only when
`oci-secrets`, `oci-deploy`, `oci-refresh`, `oci-down`, `oci-dns-check`,
`oci-status`, `oci-maintenance-on`/`-off`, or an `oci-observability-*`,
`oci-backup-*` or `oci-usage-exporter-*` target runs, and binds its values to those targets alone: a typo in it
never blocks `oci-infra-*`, and `make azure-prod-deploy oci-status` still
hands Azure its own `DB_SECRET_NAME`. Precedence, highest first: the command
line, the environment, `.env.oci` (`OCI_ENV_FILE=` points elsewhere), then
`backend/.env.local` (`E2E_ENV_FILE`). An empty value in `.env.oci` is
ignored.

## Backend image from another registry

Set both values in `.env.oci` and keep them there, because a deploy without
them uses the public image:

```bash
OCI_BACKEND_IMAGE_REPOSITORY=ghcr.io/example/custom-backend
OCI_IMAGE_PULL_SECRET=ghcr-pull
```

`TAG` applies to both images, and yours needs a `linux/arm64` entry too. The
pull Secret is only for a private image: run `docker login ghcr.io` on this
machine, then create the Secret with a token that has only `read:packages`. Use
a classic token for both, the only personal token GitHub documents for `ghcr.io`.
Paste the token at the silent prompt; it stays out of the shell history and the
process list:

```bash
read -rs GHCR_TOKEN && printf 'YOUR_GITHUB_USER:%s' "$GHCR_TOKEN" |
  jq -Rs '{auths: {"ghcr.io": {auth: @base64}}}' |
  kubectl -n sre-simulator create secret generic ghcr-pull \
    --type=kubernetes.io/dockerconfigjson --from-file=.dockerconfigjson=/dev/stdin
unset GHCR_TOKEN
```

To rotate the token, delete the Secret and create it again.

## Direct edge (no Cloudflare)

For a DNS provider without a Cloudflare proxy, the A record points straight
at the box, `restrict_ingress_to_cloudflare = false` in
`infra/oci/terraform.tfvars` opens 80/443 to the internet, and
`values-oci-direct.yaml` is layered on top of the profile. Port 80 stays open
only for the permanent redirect to HTTPS and the Let's Encrypt HTTP-01
challenge. The overlay also turns on the Traefik `rateLimit` (300 requests per
minute, 5 per second sustained, burst 150) and `inFlightReq` (50 concurrent)
middlewares, keyed on the TCP peer; both count every request, static Next.js
assets included, since with no CDN all of them reach the box.

Trade-off: there is no DDoS shield in front of the box, and the origin IP is
public. Turnstile keeps working, because it does not need the proxy.

### Client-IP headers

`CF-Connecting-IP` is written by Cloudflare's edge, `X-Real-Ip` by Traefik on
the box, and each edge trusts only its own (`frontend.trustedClientIpHeader`).
The frontend signs the trusted value with `anti-abuse-hmac-secret` and
forwards only the signed copy, so rate limits and the daily anonymous run are
per visitor.

- `CF-Connecting-IP` is trustworthy only while the NSG admits Cloudflare
  alone, because Cloudflare overwrites it; once the origin is open, any client
  can send its own. Behind Cloudflare the DNS record must stay proxied: a
  request without the header gets 400 on chat, command and scenario, and
  anonymous Easy gets 503.
- Traefik deletes any `X-Real-Ip` a client sends (no entry point trusts
  forwarded headers) and writes it from the TCP peer, which with
  `hostNetwork` and no proxy in front is the player.

Trusting `CF-Connecting-IP` on a direct edge lets a player forge an identity
and mint unlimited anonymous runs; trusting `X-Real-Ip` behind Cloudflare
gives every player the same few Cloudflare edge addresses, so they share one
rate limit and one daily anonymous run.

### Switching a running release to the direct edge

Switch the release before opening the NSG: a Cloudflare-mode release still
trusts `CF-Connecting-IP`, so with 80/443 open a direct caller could set that
header and bypass per-IP limits and the anonymous daily run. A fresh box with
no release can follow the [runbook](#runbook) with `OCI_EDGE=direct` in either
order.

1. Point the A record for `<host>` at `<ip>` at the DNS provider. Nothing in
   the deploy calls its API.
2. `make oci-refresh OCI_EDGE=direct OCI_SKIP_PUBLIC_PROBE=1`. The
   Cloudflare-only NSG now drops this machine's requests to `<host>`, so the
   public probe cannot pass yet; with the flag the target ends after the
   in-cluster rollout wait and prints `Public probe skipped`. Without it,
   `Probe failed with status 000` after a successful rollout is this NSG, not
   the release. Confirm the frontend header is `x-real-ip` (the `jsonpath`
   command in [Verify](#6-verify)).
3. Set `restrict_ingress_to_cloudflare = false`, then `make oci-infra-plan`
   and `make oci-infra-apply` with your alias. Then `make oci-refresh` without
   the flag: it redeploys the recorded tag and edge and must print
   `Probe status: 200`.
4. `make oci-dns-check`, and again after every `make oci-infra-apply`. The
   reserved public IP survives instance replacement, so the A record changes
   only if the public IP resource itself is destroyed. On the Cloudflare edge
   the check skips, because a proxied record answers with Cloudflare's
   addresses.

## Targets

| Target | What it does |
| --- | --- |
| `make oci-infra-init` | Terraform init against the R2 state bucket in `infra/oci/.oci-backend.env` (`OWNER_ALIAS=`) |
| `make oci-infra-reinit` | Re-binds this checkout to the bucket in the env file without copying state (`-reconfigure`; `OWNER_ALIAS=`) |
| `make oci-infra-lock-probe` | Checks that the state bucket answers a second `If-None-Match: *` create with `412`, which the state lock relies on |
| `make oci-infra-migrate-state` | One-time: copies the state from the old OCI bucket to R2, reads it back and plans, expecting no changes (`OWNER_ALIAS=`) |
| `make oci-infra-state-backup` | Saves the current state to `infra/oci/.state-backups/`; apply and destroy do this themselves (`OWNER_ALIAS=`) |
| `make oci-infra-plan` | Plans the box (`OWNER_ALIAS=`) |
| `make oci-infra-rebuild` | Plans a replacement of the instance, wiping the cluster (`OWNER_ALIAS=`) |
| `make oci-infra-apply` | Applies the saved plan (`OWNER_ALIAS=`, `CONFIRM_APPLY=`) and prints the post-apply checklist |
| `make oci-infra-destroy` | Destroys the box, its network and the reserved IP (`OWNER_ALIAS=`, `CONFIRM_DESTROY=<alias>-free`) |
| `make oci-infra-output` | Prints the Terraform outputs, `public_ip` among them |
| `make oci-ssh` | Opens a shell on the box |
| `make oci-kubeconfig` | Writes `~/.kube/sre-simulator-free` for the SSH tunnel |
| `make oci-secrets` | Checks the context, creates the DB, OpenRouter and auth Secrets that do not exist yet from prompts, replaces those in `OCI_SECRETS_REPLACE` keeping their other keys, restarts the Deployments that read a written Secret, prints the key names |
| `make oci-deploy` | Checks the context, the `linux/arm64` manifests of both images at `TAG`, the three Secrets and their required keys, and the base model; turns GitHub login on when the auth Secret holds both OAuth keys; pins both images to the digest `TAG` resolves to now, so a moved `latest` rolls out; runs `helm upgrade --install` with `values-oci.yaml` (+ `values-oci-direct.yaml` when `OCI_EDGE=direct`); waits for rollout and the public probe; records the deployment in `data/oci-route.env`. Shows the maintenance banner from just before Helm until the probe passes. Both Deployments get the source repository, commit and build run of their image as `org.opencontainers.image.*` annotations, when the image has these labels. Ends with a list of the workloads in the namespace that no `make` target installed, if there are any |
| `make oci-refresh` | Same, defaulting `TAG` and `OCI_EDGE` to the recorded ones |
| `make oci-maintenance-on` | Checks the context and shows the red maintenance banner on every page for `MINUTES` (default 15, at most 240), with an optional one-line `MESSAGE`; a message containing `$` goes through the environment, since make expands it on the command line |
| `make oci-maintenance-off` | Checks the context and hides the banner now |
| `make oci-dns-check` | Direct edge only (skips on the Cloudflare edge, recorded or default). Resolves the A record of `OCI_INGRESS_HOST` and fails unless it is exactly the box's public IP, naming the address to set |
| `make oci-status` | Lists pods, the Ingress, Traefik middlewares, workloads that no `make` target installed, and the recorded deployment |
| `make oci-down` | Asks for the namespace name, then deletes it. Neon and OpenRouter are external and untouched |
| `make oci-observability-secret` | Reads the Grafana Cloud write token from stdin (or a no-echo prompt), refuses an empty or multi-line one before touching the cluster, then checks the context and creates or replaces Secret `grafana-cloud-write` in `monitoring`; prints the key names |
| `make oci-observability-deploy` | Checks the endpoints, the context and the Secret, then installs or upgrades `grafana/k8s-monitoring` at the `versions.env` pin with `helm/k8s-monitoring/values-oci.yaml` and waits for the Alloy DaemonSet |
| `make oci-observability-template` | Renders that release locally, with placeholders when `.env.oci` has no endpoints; no cluster |
| `make oci-observability-status` | Shows the release, the `monitoring` pods and the token Secret's key names |
| `make oci-observability-down` | Asks for the release name, then uninstalls it; the Secret and namespace stay |
| `make oci-backup-secret` | Reads the R2 Access Key ID and Secret Access Key from stdin (one per line) or a no-echo prompt, checks their shape, creates or replaces Secret `neon-backup-r2` |
| `make oci-backup-deploy` | Checks the `.env.oci` inputs and both Secrets, then applies the nightly backup CronJob with the pinned images |
| `make oci-backup-template` | Prints that CronJob as `oci-backup-deploy` would apply it, without a cluster |
| `make oci-backup-run` | Starts one Job from the CronJob now, waits for it and prints its log |
| `make oci-backup-status` | Shows the schedule, last scheduled and last successful run, recent Jobs and the R2 Secret's key names |
| `make oci-backup-restore-drill` | Downloads the newest dump, decrypts it with the age key from the password manager, restores it into a throwaway local container and prints row counts, migrations and the time taken. Local Docker only, never the cluster |
| `make oci-usage-exporter-secret` | Reads the GitHub token from stdin (or a no-echo prompt), refuses an empty or multi-line one before touching the cluster, then checks the context and creates or replaces Secret `usage-exporter-github` in `OCI_NAMESPACE`; prints the key names |
| `make oci-usage-exporter-deploy` | Checks the inputs, the context and the namespace, reports which sources have their Secret key, then installs or upgrades `helm/usage-exporter` on the pinned `node` image |
| `make oci-usage-exporter-template` | Renders that release locally; no cluster |
| `make oci-usage-exporter-status` | Shows the release, the pod, each source's Secret key and the last poll results |
| `make oci-usage-exporter-down` | Asks for the release name, then uninstalls it; the Secrets stay |

| `make oci-aiops-reader-check` | Signs as the read-only `[sre-reader]` profile only (refuses `DEFAULT` and any other user) and checks that the instance, VCN, metric, audit and log reads work while the state object, secret bundles, console history and VPN keys are refused, and fails if a listing it needs fails ([step 11](#11-optional-a-read-only-oci-identity-for-aiops)) |

The box is aarch64: a tag whose manifest has no `linux/arm64` entry is refused
before Helm, because it would otherwise crashloop with `exec format error`.

## Recovery

- **SSH `REMOTE HOST IDENTIFICATION HAS CHANGED`**: expected only after the
  instance was replaced. Compare the new fingerprint with the serial console
  ([step 3](#3-reach-the-cluster)) before `ssh-keygen -R <ip>`; a mismatch is
  not a rebuild, so do not connect.
- **SSH times out**: your address is not in `ssh_allowed_cidrs`.
- **Context refused**: export the right `KUBECONFIG`, or set
  `OCI_KUBE_API_SERVER` if the tunnel uses another local port.
- **Cannot reach the k3s API**: the tunnel is down; reopen it.
- **Secret not found / key missing**: `make oci-secrets` (with
  `OCI_SECRETS_REPLACE=<name>` for a Secret that exists but lacks a key), then
  rerun.
- **Helm `--wait` timeout**: `make oci-status`, then
  `kubectl -n sre-simulator describe pod -l app.kubernetes.io/component=backend`,
  then the backend log: a bad `connection-string` fails `initStorage()`, and
  an empty model or API key value fails AI strict startup, both before
  readiness. A missing Secret or key fails the pod earlier, with
  `CreateContainerConfigError`; `make oci-deploy` checks for both before Helm.
- **Probe fails right after a fresh deploy**: Traefik is still obtaining the
  certificate; wait, then `make oci-refresh`.
- **DNS mismatch**: set the A record to the address `make oci-dns-check`
  prints, wait out the old record's TTL, and rerun it.
- **Anonymous Easy 503 or chat 400 on a direct edge**: the release still
  trusts `CF-Connecting-IP`; `make oci-refresh OCI_EDGE=direct`.
- **Roll back**: `helm -n sre-simulator rollback sre-simulator`, or
  `make oci-refresh TAG=<previous-tag>`.
- **Nothing in Grafana Cloud**: `make oci-observability-status`, then the
  Alloy log command in [step 8](#8-ship-metrics-and-logs-to-grafana-cloud).
  A 401 means the token or a user ID is wrong (rerun
  `make oci-observability-secret`, or fix `.env.oci` and redeploy); a 404 or
  DNS error means a URL is.
- **Maintenance banner still up after a failed deploy**: expected; it clears
  at the time the deploy printed. Once the site is healthy,
  `make oci-maintenance-off`.
- **Backup Job failed**: `make oci-backup-status`, then
  `kubectl -n sre-simulator logs job/<name> --all-containers`.
  `sha256 mismatch` in the `tools` container: `AGE_VERSION` moved without
  `AGE_LINUX_ARM64_SHA256` (`bash scripts/check-age-release-digest.sh` prints
  the right one). `server version mismatch` from `pg_dump`: Neon runs a newer
  major than `NEON_BACKUP_PG_IMAGE_TAG`; bump it. `403` or `SignatureDoesNotMatch`
  from rclone: the token or its bucket scope; create a new one and rerun
  `make oci-backup-secret`. Then `make oci-backup-run`.
- **Data changed by mistake, minutes or hours ago**: Neon's restore window
  first ([step 9](#9-back-up-the-database)); the R2 dumps are a night apart.

### Database lost: restore into a new Neon project

For a deleted Neon project or a lost Neon account. The cluster is untouched
and only needs the new connection string.

1. `make oci-backup-restore-drill`. It proves the newest dump decrypts and
   restores, and prints its object name, database name and server major.
2. Create a Neon project with that Postgres major or a newer one, and in it a
   database with that name. Copy both connection strings: the direct one
   (Connection pooling off) for the restore, the pooled one (host contains
   `-pooler`) for the app.
3. Restore. The R2 keys and the age key come from 1Password into the
   environment or a pipe; the Neon URL is typed without echo and reaches
   `pg_restore` only inside the container:

   The endpoint is the one the job uploads to, read from its render, so an
   `OCI_BACKUP_R2_ENDPOINT` override in `.env.oci` (an EU-jurisdiction
   bucket) applies here too:

   ```bash
   obj=neon-<timestamp>.pgdump.age   # the name the drill printed
   endpoint=$(make -s oci-backup-template \
     | sed -n '/name: RCLONE_CONFIG_R2_ENDPOINT/{n;s/.*value: "\(.*\)"/\1/p;}')
   dir=$(mktemp -d) && chmod 700 "$dir"
   RCLONE_CONFIG=/dev/null RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
   RCLONE_CONFIG_R2_ENDPOINT="$endpoint" \
   RCLONE_CONFIG_R2_ACCESS_KEY_ID="$(op read op://<vault>/neon-backup-r2-read/access-key-id)" \
   RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$(op read op://<vault>/neon-backup-r2-read/secret-access-key)" \
     rclone copyto "r2:<bucket>/neon/$obj" "$dir/$obj"
   read -rs NEON_DIRECT_URL && export NEON_DIRECT_URL
   age --decrypt --identity <(op read op://<vault>/neon-backup-age/password) "$dir/$obj" \
     | docker run --rm -i -e NEON_DIRECT_URL \
         "docker.io/library/postgres:$(sed -n 's/^NEON_BACKUP_PG_IMAGE_TAG=//p' versions.env)" \
         sh -c 'pg_restore --no-owner --no-privileges --exit-on-error -d "$NEON_DIRECT_URL"'
   unset NEON_DIRECT_URL
   ```

   Then delete `$dir`.
4. Point the app at it: `make oci-secrets OCI_SECRETS_REPLACE=neon-db` with
   the new **pooled** URL. It replaces Secret `neon-db` and restarts the
   backend, whose startup applies any migration the dump predates.
5. `make oci-refresh`, which must end with `Probe status: 200`, then play one
   game. The backup CronJob reads the same Secret, so the next night dumps
   the new project; `make oci-backup-run` confirms it now.

Recovery time: the drill's total (download plus restore) plus about 5 minutes
to create the project, about 5 for `oci-secrets` and `oci-refresh`, and the
time to notice. For a Neon Free database of at most 0.5 GB the expected total
is **15 to 30 minutes once someone is at the keyboard**; the data lost is at
most the day since the last nightly dump (RPO 24 hours). These are the inputs
for the hosting fallback plan.
