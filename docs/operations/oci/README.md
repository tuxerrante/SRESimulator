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
  key goes into Secret `openrouter` in step 4.
- **Cloudflare Turnstile**: a
  [widget](https://developers.cloudflare.com/turnstile/get-started/) whose
  hostname is `<host>`. It gives a site key and a secret key for step 4.
  Turnstile works on either edge.
- **GitHub OAuth app** (optional, enables GitHub login and Medium/Hard):
  [create one](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
  with homepage `https://<host>` and authorization callback URL exactly
  `https://<host>/api/auth/github/callback`, no wildcard; leave **Enable
  Device Flow** off. The app asks for `read:user user:email`.

Deploy inputs live in `.env.oci` at the repository root: copy
[.env.oci.example](../../../.env.oci.example) and fill in `OCI_INGRESS_HOST`,
`OCI_OPENROUTER_MODEL` and, for the direct edge, `OCI_EDGE=direct`. It holds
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
ssh sre@<ip> 'sudo cloud-init status --wait; k3s --version; sudo k3s kubectl get nodes'
```

Expect `status: done`, the `K3S_VERSION` from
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

For later releases, `make oci-refresh TAG=vX.Y.Z`; without `TAG` it redeploys
the recorded tag and edge.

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
`"degraded": true` means answers are simulated
([quota exhaustion](../../AI_RUNTIME.md#openrouter-quota-exhaustion)).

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
limits is in the Neon console ([plans](https://neon.com/pricing)).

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
so expect 400 to 600: under a tenth of the cap. To see what grows, in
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

`[token-usage]` usage lines match none of these and arrive unchanged, so
dashboards can parse them. `make test-oci-observability` renders the chart and
runs its pod-log pipeline in the pinned Alloy over
[scripts/fixtures/oci-observability-logs.tsv](../../../scripts/fixtures/oci-observability-logs.tsv),
multiline records included: a line that should be redacted, kept or dropped
and is not fails it.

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
| `OCI_NAMESPACE` | no | Default `sre-simulator` |
| `TAG` / `OCI_IMAGE_TAG` | no | Released image tag; default `latest` |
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

[.env.oci.example](../../../.env.oci.example) lists every key above except
the per-run switches `TAG`, `OCI_SKIP_PUBLIC_PROBE`, `OCI_SECRETS_REPLACE` and
`OCI_MAINTENANCE_*`;
any other key in `.env.oci` is refused, and a malformed line is refused by
number. `.env.oci` is gitignored. make reads it as `KEY=VALUE` data only when
`oci-secrets`, `oci-deploy`, `oci-refresh`, `oci-down`, `oci-dns-check`,
`oci-status`, `oci-maintenance-on`/`-off` or an `oci-observability-*` target
runs, and binds its values to those targets alone: a typo in it
never blocks `oci-infra-*`, and `make azure-prod-deploy oci-status` still
hands Azure its own `DB_SECRET_NAME`. Precedence, highest first: the command
line, the environment, `.env.oci` (`OCI_ENV_FILE=` points elsewhere), then
`backend/.env.local` (`E2E_ENV_FILE`). An empty value in `.env.oci` is
ignored.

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
| `make oci-deploy` | Checks the context, the `linux/arm64` manifests of both images at `TAG`, the three Secrets and their required keys, and the base model; turns GitHub login on when the auth Secret holds both OAuth keys; pins both images to the digest `TAG` resolves to now, so a moved `latest` rolls out; runs `helm upgrade --install` with `values.yaml` + `values-oci.yaml` (+ `values-oci-direct.yaml` when `OCI_EDGE=direct`); waits for rollout and the public probe; records the deployment in `data/oci-route.env`. Shows the maintenance banner from just before Helm until the probe passes |
| `make oci-refresh` | Same, defaulting `TAG` and `OCI_EDGE` to the recorded ones |
| `make oci-maintenance-on` | Checks the context and shows the red maintenance banner on every page for `MINUTES` (default 15, at most 240), with an optional one-line `MESSAGE`; a message containing `$` goes through the environment, since make expands it on the command line |
| `make oci-maintenance-off` | Checks the context and hides the banner now |
| `make oci-dns-check` | Direct edge only (skips on the Cloudflare edge, recorded or default). Resolves the A record of `OCI_INGRESS_HOST` and fails unless it is exactly the box's public IP, naming the address to set |
| `make oci-status` | Lists pods, the Ingress, Traefik middlewares and the recorded deployment |
| `make oci-down` | Asks for the namespace name, then deletes it. Neon and OpenRouter are external and untouched |
| `make oci-observability-secret` | Reads the Grafana Cloud write token from stdin (or a no-echo prompt), refuses an empty or multi-line one before touching the cluster, then checks the context and creates or replaces Secret `grafana-cloud-write` in `monitoring`; prints the key names |
| `make oci-observability-deploy` | Checks the endpoints, the context and the Secret, then installs or upgrades `grafana/k8s-monitoring` at the `versions.env` pin with `helm/k8s-monitoring/values-oci.yaml` and waits for the Alloy DaemonSet |
| `make oci-observability-template` | Renders that release locally, with placeholders when `.env.oci` has no endpoints; no cluster |
| `make oci-observability-status` | Shows the release, the `monitoring` pods and the token Secret's key names |
| `make oci-observability-down` | Asks for the release name, then uninstalls it; the Secret and namespace stay |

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
