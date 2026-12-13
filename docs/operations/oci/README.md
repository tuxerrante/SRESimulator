# OCI (k3s) Operations

Operator runbook for the single-node k3s box on an OCI Always Free A1.Flex
instance. The box itself is built by the Terraform root in `infra/oci/`; this
page covers deploying the app onto it. The cloud-neutral runbook is
[docs/OPERATIONS.md](../../OPERATIONS.md).

## Profile

`helm/sre-simulator/values-oci.yaml` deploys the backend on Neon Postgres
(`database.driver: postgres`, connection string in Secret `neon-db`, key
`connection-string`) and live OpenRouter (key in Secret `openrouter`, key
`api-key`). It leaves `ai.openrouter.model` empty: the base model is a deploy
input, and `make oci-deploy` passes it from `OCI_OPENROUTER_MODEL` together with
the Secret names below, which override the profile's defaults.

Both components read runtime auth from one Secret, `sre-simulator-auth`:

| Key | Required | Meaning |
| --- | --- | --- |
| `auth-session-secret` | yes | Signs viewer session cookies and the OAuth state; random |
| `anti-abuse-hmac-secret` | yes | Signs the anonymous proof cookie and the client IP the frontend forwards to the backend; random. Without it anonymous Easy answers 503 |
| `turnstile-site-key` | yes | Cloudflare Turnstile widget site key (public) |
| `turnstile-secret-key` | yes | Cloudflare Turnstile secret, checked by the backend. Without the pair anonymous Easy cannot pass verification |
| `turnstile-expected-hostname` | no | Rejects Turnstile tokens minted for another hostname |
| `github-client-id`, `github-client-secret` | no | GitHub OAuth app; both or neither |
| `github-callback-url` | no | The OAuth app's callback; login is disabled if it differs from the deployed one |

GitHub login is off in the profile. `make oci-deploy` turns it on only when the
Secret holds both OAuth keys. Without them the home page shows **Sign in with
GitHub** as a disabled grey button, `/api/auth/github/login` answers 503, and
only the anonymous Easy run (one a day) is playable; Medium and Hard answer
403 `github_required`.

Client IP, on the default Cloudflare edge: the NSG admits only Cloudflare,
which overwrites `CF-Connecting-IP`. The frontend trusts exactly that header
(`frontend.trustedClientIpHeader`), signs it with `anti-abuse-hmac-secret`
and forwards only the signed copy, so rate limits and the daily anonymous run
are per visitor rather than shared by everyone behind one Cloudflare edge. The
DNS record must stay proxied: a request without the header gets 400 on chat,
command and scenario, and anonymous Easy gets 503. Without Cloudflare, use the
[direct edge](#direct-edge-no-cloudflare) instead.

## Direct edge (no Cloudflare)

For a DNS provider without a Cloudflare proxy in front, the A record points
straight at the box and `values-oci-direct.yaml` is layered on top of the
profile.

Switch the release before opening the NSG. A Cloudflare-mode release still
trusts `CF-Connecting-IP`, so with 80/443 open a direct caller could set that
header and bypass per-IP limits and the anonymous daily run. On a fresh box
with no release yet, the order of steps 2 and 3 does not matter.

1. At the DNS provider, create an A record for `OCI_INGRESS_HOST` pointing at
   `make oci-infra-output` → `public_ip`. Any provider works; nothing in the
   deploy calls its API.

2. Deploy with `OCI_EDGE=direct OCI_SKIP_PUBLIC_PROBE=1` (`make oci-deploy` or
   `make oci-refresh`). Once step 1 points DNS at the box, the
   Cloudflare-only NSG drops this machine's requests to it, so the public
   readiness probe that ends both targets cannot pass yet. With the flag the
   target ends after the rollout wait, which has confirmed both Deployments
   Ready in-cluster, and prints `Public probe skipped`. Without it, a probe
   that fails here (`Probe failed with status 000` after the rollout
   succeeded) is this NSG, not the release. Then confirm the running
   frontend trusts the Traefik header; this must print `x-real-ip`:

   ```bash
   kubectl -n sre-simulator get deploy sre-simulator-frontend -o \
     jsonpath='{.spec.template.spec.containers[?(@.name=="frontend")].env[?(@.name=="TRUSTED_CLIENT_IP_HEADER")].value}'
   ```

   `oci-refresh` reuses the recorded edge unless `OCI_EDGE` is set.

3. Only then open 80/443 to the internet: set
   `restrict_ingress_to_cloudflare = false` in `infra/oci/terraform.tfvars`,
   then `make oci-infra-plan` and `make oci-infra-apply`. Port 80 stays open only
   for the permanent redirect to HTTPS and for the Let's Encrypt HTTP-01
   challenge. Then run `make oci-refresh` without the flag: it redeploys the
   same tag and edge and runs the public probe, which must print
   `Probe status: 200`.

4. Run `make oci-dns-check OCI_EDGE=direct OCI_INGRESS_HOST=<host>` after every
   `make oci-infra-apply`. The reserved public IP survives instance replacement,
   so the A record changes only if the public IP resource itself is destroyed;
   the check says so when it no longer matches. The check is for the direct
   edge only: a proxied Cloudflare record answers with Cloudflare's addresses,
   so on the Cloudflare edge (recorded, or the default) it skips.

The two client-IP headers, and why each mode trusts only its own:
`CF-Connecting-IP` is written by Cloudflare's edge, `X-Real-Ip` by Traefik on
the box. `CF-Connecting-IP` is trustworthy only while the NSG admits Cloudflare
alone, because Cloudflare overwrites it; once the origin is open, any client
can send its own. Traefik deletes any `X-Real-Ip` a client sends (no entry
point trusts forwarded headers) and writes it from the TCP peer, which with
`hostNetwork` and no proxy in front is the player. Trusting `CF-Connecting-IP`
on a direct edge lets a player forge an identity and mint unlimited anonymous
runs; trusting `X-Real-Ip` behind Cloudflare gives every player the same few
Cloudflare edge addresses, so they share one rate limit and one daily
anonymous run.

The overlay also turns on the Traefik `rateLimit` (300 requests per minute,
5 per second sustained, burst 150) and `inFlightReq` (50 concurrent)
middlewares, keyed on the TCP peer. Both count every request including static
Next.js assets, which with no CDN all reach the box.

Trade-off: there is no DDoS shield in front of the box, and the origin IP is
public. Turnstile keeps working, because it is a separate Cloudflare product
and does not need the proxy.

## Prerequisites

1. The box exists: `make oci-infra-apply` (see `infra/oci/`).
2. A kubeconfig for it: `make oci-kubeconfig` writes
   `~/.kube/sre-simulator-free` with the API server rewritten to
   `https://127.0.0.1:6443`.
3. The SSH tunnel is open, because port 6443 is closed at the NSG:
   `ssh -N -L 6443:127.0.0.1:6443 <user>@<public-ip>` (the kubeconfig target
   prints the exact command).
4. `export KUBECONFIG=~/.kube/sre-simulator-free`.

Every OCI target refuses a kubeconfig context whose API server is not
`OCI_KUBE_API_SERVER` (default `https://127.0.0.1:6443`), so a stale AKS or
k3d context is never deployed to or deleted from. It prints the context and
server it found.

## Inputs

| Variable | Required | Meaning |
| --- | --- | --- |
| `OCI_INGRESS_HOST` | yes | Public hostname Traefik serves and requests an ACME certificate for |
| `DB_SECRET_NAME` | yes | Secret in the namespace holding the Postgres connection string (key `connection-string`, a `postgres://` URL) |
| `OCI_OPENROUTER_SECRET_NAME` | yes | Secret in the namespace holding the OpenRouter key |
| `OCI_OPENROUTER_SECRET_KEY` | no | Key inside that Secret, default `api-key` |
| `OCI_OPENROUTER_MODEL` | yes | Base model every route falls back to; backend readiness requires it |
| `OCI_AUTH_SECRET_NAME` | no | Runtime-auth Secret, default `sre-simulator-auth` |
| `OCI_OPENROUTER_MODEL_{CHAT,COMMAND,SCENARIO,PROBE}` | no | Per-route overrides |
| `OCI_NAMESPACE` | no | Default `sre-simulator` |
| `TAG` / `OCI_IMAGE_TAG` | no | Released image tag; default `latest` |
| `OCI_KUBE_API_SERVER` | no | Expected API server, default `https://127.0.0.1:6443` |
| `OCI_EDGE` | no | `cloudflare` (default) or `direct`; see [Direct edge](#direct-edge-no-cloudflare) |
| `OCI_PUBLIC_IP` | no | Box address for `oci-dns-check`; default `public_ip` from the `infra/oci` Terraform state |
| `OCI_SKIP_PUBLIC_PROBE` | no | `1` ends `oci-deploy` / `oci-refresh` after the in-cluster rollout wait, without the public probe; for the direct-edge switch while the NSG still admits only Cloudflare |
| `OCI_SECRETS_REPLACE` | no | Secret names, space or comma separated, that `oci-secrets` replaces instead of skipping when they exist |

Persist them in `.env.oci` at the repository root: copy `.env.oci.example`,
which lists every key above except the per-run switches `TAG`,
`OCI_SKIP_PUBLIC_PROBE` and `OCI_SECRETS_REPLACE`; any other key is refused.
The file is gitignored and holds only names, hosts and model ids; secret
values stay in the cluster's Secrets. make reads it as `KEY=VALUE` data, only
when `oci-secrets`, `oci-deploy`, `oci-refresh`, `oci-down`, `oci-dns-check` or
`oci-status` runs, and binds its values to those targets alone: a typo in it
never blocks `oci-infra-*`, and `make azure-prod-deploy oci-status` still
hands Azure its own `DB_SECRET_NAME`. A malformed line is refused by number. Precedence, highest first: the command line, the
environment, `.env.oci` (`OCI_ENV_FILE=` points elsewhere), then
`backend/.env.local` (`E2E_ENV_FILE`), which keeps working for setups that
already keep these keys there. For these targets an exported variable beats
`backend/.env.local` too, with or without a `.env.oci`. An empty value in
`.env.oci` is ignored.

All three Secrets must exist in the namespace before a deploy; the targets
check them and every required key before Helm runs and name the missing one.

Create a Turnstile widget first (Cloudflare dashboard, Turnstile, Add widget,
hostname `OCI_INGRESS_HOST`); it gives the site key and the secret key. For
GitHub login, create the OAuth app too ([below](#optional-github-login)).
Then create the Secrets:

```bash
make oci-secrets
```

It passes the same context guard as `oci-deploy` and pins every later kubectl
call to that context, checks which Secrets exist (any error but NotFound
stops it before the first question) and creates the namespace if it is
missing. For each Secret that does not exist yet it
prompts on the terminal, without echo, for the Neon connection string, the
OpenRouter key, both Turnstile keys and the optional GitHub OAuth client ID
and secret (leave both empty for no GitHub login); it generates
`auth-session-secret` and `anti-abuse-hmac-secret`. An empty answer aborts
before anything is written. It ends by printing each Secret's key names,
never the values.

A Secret that exists is skipped unless `OCI_SECRETS_REPLACE` names it, for
example `make oci-secrets OCI_SECRETS_REPLACE=openrouter`. A replace rewrites
the keys the target asks for or generates and keeps every other key, such as
`github-callback-url` and `turnstile-expected-hostname`; empty GitHub answers
keep the current OAuth keys.

After writing a Secret, created or replaced, it restarts the Deployments that
read it, since pods load Secret values only at start: the backend for the DB
and OpenRouter Secrets, frontend and backend together for the auth Secret. It
finds them by the chart's `app.kubernetes.io/instance` (`E2E_RELEASE`) and
`app.kubernetes.io/component` labels. Before the first `oci-deploy` there is
nothing to restart.

Values reach kubectl only as files in a private temp dir that is removed on
exit, never as arguments, and a replace goes through `kubectl replace`, not
`apply`, so no last-applied annotation keeps a copy. `scripts/oci-secrets.sh`
holds the exact commands.

### Optional: GitHub login

Create an OAuth app (GitHub, Settings, Developer settings, OAuth Apps, New
OAuth App) with homepage `https://<OCI_INGRESS_HOST>` and authorization
callback URL `https://<OCI_INGRESS_HOST>/api/auth/github/callback`. The app
asks for `read:user user:email`. `make oci-secrets` asks for its client ID
and a new client secret when it creates the auth Secret. To add them to an
existing Secret without regenerating its keys, patch it, then rerun
`make oci-deploy`:

```bash
read -rs GH_ID && read -rs GH_SECRET && \
  printf '{"stringData":{"github-client-id":"%s","github-client-secret":"%s"}}' \
    "$GH_ID" "$GH_SECRET" |
  kubectl -n sre-simulator patch secret sre-simulator-auth \
    --type merge --patch-file /dev/stdin
unset GH_ID GH_SECRET
```

Rotating `auth-session-secret` signs every player out; rotating
`anti-abuse-hmac-secret` resets the anonymous daily runs. Replacing
`sre-simulator-auth` with `oci-secrets` regenerates both.

## Targets

| Target | What it does |
| --- | --- |
| `make oci-secrets` | Checks the context, then creates the DB, OpenRouter and auth Secrets that do not exist yet, prompting for their values; replaces those named in `OCI_SECRETS_REPLACE`, keeping their other keys; restarts the Deployments that read a written Secret; prints the key names |
| `make oci-deploy` | Checks the context, the arm64 manifests of both images at `TAG`, the three Secrets and their required keys, and the base model; turns GitHub login on when the auth Secret holds both OAuth keys; pins both images to the digest `TAG` resolves to now, so a moved `latest` rolls out; runs `helm upgrade --install` with `values.yaml` + `values-oci.yaml` (+ `values-oci-direct.yaml` when `OCI_EDGE=direct`); waits for rollout and the readiness probe; records the deployment in `data/oci-route.env` |
| `make oci-refresh TAG=...` | Same, defaulting `TAG` and `OCI_EDGE` to the recorded ones |
| `make oci-dns-check` | Direct edge only (skips on the Cloudflare edge, recorded or default). Resolves the A record of `OCI_INGRESS_HOST` (`dig`, else `host`, `nslookup` or `getent`) and fails unless it is exactly the box's public IP, naming the address to set at the DNS provider |
| `make oci-status` | Logs in, then lists pods, the Ingress, Traefik middlewares and the recorded deployment |
| `make oci-down` | Logs in and prints the target, then asks for the namespace name before deleting it. Neon and OpenRouter are external and untouched |

The box is aarch64. A tag whose manifest has no `linux/arm64` entry is refused
before Helm, because it would otherwise schedule and crashloop with
`exec format error`.

## Recovery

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
- **DNS mismatch**: update the A record at the DNS provider to the address
  `make oci-dns-check` prints, wait out the old record's TTL, and rerun it.
- **Anonymous Easy 503 or chat 400 on a direct edge**: the release still
  trusts `CF-Connecting-IP`; rerun with `OCI_EDGE=direct`.
- **Roll back**: `helm -n sre-simulator rollback sre-simulator`, or
  `make oci-refresh TAG=<previous-tag>`.
