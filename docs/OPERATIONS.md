# Operations Runbook

This document is the cloud-neutral operator runbook: local setup, the merge-blocking
browser gate, `helm test` behaviour and release links. Azure (AKS/ARO) deploys,
E2E namespaces and shared-edge hostname work live in
[docs/operations/azure/README.md](operations/azure/README.md).

## Setup and Operations

Technical setup and operational commands are documented here so
`README.md` can stay customer-focused.

## Prerequisites

| Requirement | Version |
| --- | --- |
| Node.js | >= 20, with npm CLI available for existing `npm run`/`npx` scripts |
| Bun | Version pinned in `.bun-version` |
| gcloud | Optional for Vertex provider |
| Managed AI endpoint | Vertex or Azure OpenAI/Foundry |
| Helm | 4+ |

## Local development

```bash
make install   # bun install --frozen-lockfile in frontend/ and backend/
make dev       # Node/Next runtime path remains unchanged
```

## AI runtime configuration

For provider options, environment variables, and runtime behavior, use:

- [docs/AI_RUNTIME.md](AI_RUNTIME.md)
- [docs/CONTENT_BOUNDARY.md](CONTENT_BOUNDARY.md)
- [docs/ARO_AI_CONNECTIVITY_SPIKE.md](ARO_AI_CONNECTIVITY_SPIKE.md)

## Useful Make targets

| Command | Description |
| --- | --- |
| `make lint` | Lint + typecheck validation |
| `make test` | Unit tests with coverage |
| `make test-integration` | Integration tests |
| `make test-e2e-live` | Authenticated live Playwright flows for all platforms |
| `make security` | Security checks |

## Mandatory pull-request browser gate

Every PR must pass the `free-e2e` CI job, unless the `changes` job classifies
the diff as inert — `run_e2e=false`, a docs or repo-meta change touching none
of the allowlisted paths. In that case `ci-gate` prints "Browser E2E
intentionally skipped" and passes; it never reads a missing `free-e2e` result
as a success. It runs entirely on a GitHub-hosted
runner: it builds both images with buildx, creates a single-node k3d cluster,
deploys the real chart with `values.yaml` + `values-oci.yaml` +
`values-ci-k3d.yaml` plus mock-AI/JSON-storage overrides, and runs
`make test-e2e-live` against the bundled Traefik ingress on
`http://sre-simulator.localhost`. It consumes no cloud credentials, no
repository secret and no GitHub Environment, so it also gates fork PRs and
Dependabot PRs, and `scripts/live-e2e-gate.test.sh` asserts that property by
scanning the job block for `secrets.`, `environment:` and `azure/login`, every
local composite action the block `uses:` for the first and third, and
`scripts/e2e-local.sh` for the first two plus a cloud login or a read of
`GITHUB_TOKEN`/`GITHUB_ENV`. Both images are rebuilt inside the job: `docker-build` neither pushes nor exports
its images, and publishing them from a PR-head workflow would need exactly the
registry credentials this gate does without.

k3d rather than kind on purpose: it is the same k3s distribution as the OCI
box. Be precise about what that buys. The gate is a regression test for the
chart-side half of `values-oci.yaml` — the Ingress object, `className:
traefik`, the Traefik annotation derivation, `local-path` and the replica
pins. It does **not** exercise the OCI Traefik deployment shape: k3d keeps
ServiceLB and the stock Traefik `Service`, while the box runs
`--disable=servicelb` with `hostNetwork: true` and `service.enabled: false`.
That combination is the load-bearing decision for client-IP integrity and
remains unverified until a real VM exists.

`values-oci.yaml` is the production profile: Neon Postgres and live
OpenRouter, each read from a Secret (`neon-db`, `openrouter`) that the gate
does not have. `values-ci-k3d.yaml` therefore switches it back to JSON storage
and mock AI and clears both Secret names. It also replaces the profile's
`sre-simulator-auth` Secret with the `free-e2e-runtime` one the job generates,
runs Turnstile in local test mode, and turns proxy trust off: k3d has no
Cloudflare to set `CF-Connecting-IP`. `initStorage()` accepts JSON in a pod
only when `ALLOW_DEPLOYED_JSON_STORAGE_FOR_TESTS` and `AI_MOCK_MODE` are both
true — the test-only pair the overlay sets and a real deploy must not.
`helm-validate` asserts both directions on the rendered manifests: the profile
renders `STORAGE_BACKEND=postgres`, `AI_PROVIDER=openrouter` and no mock mode,
and the overlay renders the test pair and no reference to either Secret. The
gate's Postgres phase then redeploys onto an in-cluster Postgres, which covers
the chart's database wiring but not Neon itself.

### The gate host must be a `*.localhost` name

`E2E_HOST` in `scripts/e2e-local.sh` and `exposure.host` in
`values-ci-k3d.yaml` are `sre-simulator.localhost`, and changing that
to another loopback alias will break the suite in a way that is very hard to
read. Only loopback addresses and `*.localhost` names are browser **secure
contexts**. Outside one, Chromium hides `crypto.randomUUID` and
`crypto.subtle`, which `frontend/src/hooks/useChat.ts`,
`frontend/src/hooks/useCommand.ts`, `frontend/src/lib/auth/fingerprint.ts` and
`frontend/src/lib/telemetry/request-context.ts` call without a guard. Chat
messages then never enter the transcript and anonymous play cannot start,
while the Playwright run reports no 5xx, no failed request and no console
error, because an unhandled rejection surfaces as `pageerror`. Verified with a
Chromium probe on both macOS and Linux: `sre-simulator.localtest.me` reports
`isSecureContext: false`, `sre-simulator.localhost` reports `true`.

Production is unaffected — the OCI path is HTTPS, hence a secure context.

### Reproducing the gate locally

The job builds both images (with a GHA layer cache) and then runs
`make test-e2e-local`, which is `scripts/e2e-local.sh`: k3d cluster, image
import, chart deploy, PVC and ingress checks, the browser suite, a list of
attacks that must fail (`scripts/pentest-e2e.mjs`), `helm test`,
the Postgres redeploy and its assertions, diagnostics on failure, and the
cluster's deletion. The same target runs it on a laptop:

```bash
make install          # once: the browser suite needs frontend/node_modules
make test-e2e-local   # KEEP=1 keeps the cluster and prints its kubeconfig
```

It needs docker, k3d, helm, kubectl, node and openssl, and names whichever are
missing before it starts. Each run creates a cluster with a unique name
(`sre-e2e-<random>`, or `E2E_K3D_CLUSTER`) and writes its kubeconfig to a
temporary file, so `~/.kube/config` and its current context are untouched.
Traefik is published on host port 80, because the browser must reach
`http://sre-simulator.localhost` with no port; the script refuses to start
when that port is taken. The session, HMAC and Postgres secrets are generated
per run and live only in the throwaway cluster.

Local invocation against an existing environment:

```bash
make test-e2e-install
LIVE_E2E_BASE_URL=https://e2e.example.test \
LIVE_E2E_AUTH_SESSION_SECRET=<session-signing-secret> \
make test-e2e-live
```

Never print the session secret.

## Production and infra guidance

For release/tag policy and CI/CD gating:

- [docs/RELEASES.md](RELEASES.md)

For the OCI k3s box (`make oci-secrets`, `oci-deploy`, `oci-refresh`, `oci-status`, `oci-down`)
and the nightly Neon backup to R2 with its restore drill (`make oci-backup-*`),
see [docs/operations/oci/README.md](operations/oci/README.md).

For Azure deploys, public URL/DNS and the post-apply checklist, see
[docs/operations/azure/README.md](operations/azure/README.md).

### `helm test` on clusters that enforce NetworkPolicy

`templates/networkpolicy.yaml` restricts backend ingress to the frontend and to
the `helm test` pod. Whether that is enforced is up to the CNI: AKS ignores it
unless network policy was enabled on the cluster, and so does `kind`, but k3s
enforces it through the bundled kube-router.

kube-router programs a newly created pod's IP into the allowed-source ipset
asynchronously, and nothing in Kubernetes orders pod start after policy
programming. For roughly the first second the backend therefore rejects the
brand-new test pod outright, and a bare first request fails instantly with
`curl: (7) Failed to connect ... after 1 ms`. This is a startup race, not a
policy mismatch — the pod's labels do match the rule.

The test pod absorbs that window in a `wait-for-network-policy` init container,
which shares the pod's network namespace and IP, so once it gets through the
policy is programmed for the whole pod. The assertions in the test container
then run with no retry, and a failure there is a real failure.

When `helm test` fails, `helm test --logs` shows only the test container, which
never starts if the wait timed out. Read the init container directly:

```bash
kubectl -n <namespace> logs -l app.kubernetes.io/component=helm-test \
  -c wait-for-network-policy
```

Select by label rather than by name: the pod is named from
`sre-simulator.fullname`, so a release installed under a different name or with
`fullnameOverride` set is called something other than `sre-simulator-test` and
the name form returns `NotFound`. Add
`-l app.kubernetes.io/instance=<release>` when several releases share the
namespace.

A timeout there with a healthy backend points at the NetworkPolicy rather than
at the application. Its name is derived the same way the pod name is, so it is
`sre-simulator-backend` only at the default release name -- and unlike the test
pod it cannot be found by label either. The chart gives the policy only
`sre-simulator.labels` (`helm.sh/chart`, `app.kubernetes.io/managed-by`,
`app.kubernetes.io/version`), where `backend-deployment.yaml` and
`backend-service.yaml` also add `sre-simulator.backend.selectorLabels`; the
`app.kubernetes.io/instance` entries in the rendered policy are all inside
`spec`, which `kubectl -l` does not read. That divergence looks unintentional
and is worth closing in the chart, but until it is, list the namespace and take
the name from there:

```bash
kubectl -n <namespace> get networkpolicy
kubectl -n <namespace> describe networkpolicy <name>
```
