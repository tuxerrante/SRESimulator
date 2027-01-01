# Azure (AKS / ARO) Operations

Azure-specific operator runbook. Azure access is currently gone; these paths are
kept for reference until the AKS/ARO deploy tooling is removed. The cloud-neutral
runbook is [docs/OPERATIONS.md](../../OPERATIONS.md). Releases after v0.11.7 no
longer support Azure SQL, so an archived Azure deployment needs v0.11.7 or
older, or a Postgres database.

## Root Make Targets

Use the root `Makefile` instead of ad-hoc shell commands. Every Azure target is
`azure-*` and lives in `make/azure.mk`.

- `make azure-test`
  Runs the tests of this tooling. CI does not run them, so run them before you
  change or revive it.
- `make azure-env-check`
  Verifies the required local env/bootstrap values are present before any live deploy target runs.
- `make azure-aks-login`
  Refreshes the AKS kube context used by the deployment helpers.
- `make azure-e2e-up`
  Creates a fresh E2E namespace, deploys the app, and records metadata in `data/e2e-azure-route.env`.
- `make azure-e2e-refresh`
  Refreshes the current E2E namespace from `NS=...` or `data/e2e-azure-route.env`.
- `make azure-e2e-down`
  Removes the current E2E namespace recorded in `data/e2e-azure-route.env`.
- `make azure-prod-deploy`
  Deploys the stable namespace using `TAG=latest` on AKS. With `TAG=vX.Y.Z` it
  deploys that semver-tagged image when the tagged GHCR artifacts exist.
- `make azure-prod-status`
  Shows pods, deployments, and the active public exposure objects for the stable namespace.
- `make azure-prod-check NS=...`
  Confirms the frontend edge exists and the backend remains internal-only,
  that the deployed backend is in Azure SQL mode, and that the database can be
  reached from the deployed namespace path. `azure-prod-deploy` runs it after
  every rollout.

## Local Env And Bootstrap

Live deploy targets load their configuration from:

1. `backend/.env.local` when present
2. `backend/.env` as a fallback
3. explicit shell overrides when provided

`make azure-env-check` should be the first live-deploy step because it confirms the variables needed by the chosen cluster flavor. For AKS E2E this includes:

- `AZURE_SUBSCRIPTION_ID`
- `AKS_RG`
- `AKS_CLUSTER`
- `AOAI_RG`
- `AOAI_ACCOUNT`
- `AOAI_DEPLOYMENT`

The E2E flow also depends on gitignored local material that must never be committed:

- `backend/.env.local` for live runtime values
- `infra/.tf-backend.env` for Terraform backend commands
- `data/e2e-azure-route.env` as a runtime metadata file written by the Make targets

When running from WSL against a Windows-authenticated kube context, export `KUBECONFIG=/mnt/c/Users/<user>/.kube/config` before calling the Make target so the shell helpers do not fall back to `localhost:8080`.

### Command-route fast model (avoid the "Error: timeout" degraded mock)

The command route only formats deterministic CLI/KQL output, so it runs on a
small fast model (`reasoning_effort=low`) rather than the heavy chat/scenario
model. If it is left on the global deployment, a `describe`/`logs`-sized dump
routinely exceeds `AI_COMMAND_TIMEOUT_MS` (12s) and the backend degrades to a
mock response whose terminal output ends in `Error: timeout` / `exit code: 1`.

Wiring the fast model is a **two-step coupling** — provisioning (Terraform) and
deploy config (Helm/env) are decoupled, and nothing cross-checks them, so both
must be done:

1. **Provision the deployment (Terraform).** `infra/ai.tf` declares
   `azurerm_cognitive_deployment.command` (default model `gpt-5-mini`, controlled
   by the `aoai_command_*` variables). `deploy-prod.yml` does **not** run
   Terraform — apply it manually:

   ```bash
   terraform -chdir=infra apply
   terraform -chdir=infra output -raw aoai_command_deployment_name
   ```

2. **Point the app at it (deploy).** `make azure-prod-deploy` reads `AOAI_DEPLOYMENT_COMMAND`
   and passes it to Helm as `ai.azureOpenai.routeDeployments.command`. Set it to
   the deployment name from step 1 (the `env_file_snippet` Terraform output
   emits both `AOAI_DEPLOYMENT_COMMAND` and `AI_AZURE_OPENAI_DEPLOYMENT_COMMAND`
   ready to paste into `backend/.env.local`).

`make azure-env-check` prints a non-fatal warning when `AOAI_DEPLOYMENT_COMMAND` is
unset so the silent fallback to the heavy model is visible before deploy.

## AKS Exposure Modes

The AKS helpers support three exposure modes through `AKS_EXPOSURE_MODE`.

### `none`

- Intended for local operator verification only.
- The Make target deploys the namespace, then creates a local `kubectl port-forward`.
- The resulting URL is local to the operator machine.
- This is the default for `AKS_E2E_EXPOSURE_MODE`.

### `publicService`

- Exposes the frontend service as an Azure LoadBalancer service.
- Reuses the configured public IP and can be useful when host-based gateway routing is not required.
- The backend must remain `ClusterIP` only.
- No ingress objects should exist in this mode.

### `gateway`

- Exposes the frontend through Gateway API resources and TLS.
- The frontend service stays `ClusterIP`.
- The helper expects a Gateway, HTTPRoutes, and a certificate for the TLS secret.
- This is the stable-path default for AKS (`AKS_EXPOSURE_MODE ?= gateway`).
- When anonymous verification is configured, the profile enables Envoy
  client-IP detection, signed frontend-to-backend IP forwarding, and strict
  IP-backed trial enforcement. If that edge identity is unavailable, anonymous
  Easy mode fails closed.

## Shared-Edge Direct E2E Hostnames

The stable host `play.sresimulator.osadev.cloud` must stay healthy throughout any E2E hostname work.

The direct E2E hostname path used here was additive:

1. Read and back up the current Gateway, HTTPRoutes, certificates, and DNS state.
2. Leave the stable hostname route untouched.
3. Add a new hostname on the existing shared public edge.
4. Scope the new listeners so only explicitly labeled E2E namespaces can attach.
5. Create E2E-only `HTTPRoute` objects for the new hostname.
6. Add certificate coverage for the new hostname.
7. Add the DNS record for the new hostname.
8. Verify the stable host before changes, after each material change, and at the end.

This keeps the shared public IP reusable while preventing accidental takeover of the stable host path.

## Artifact Reality On AKS

AKS deploys consume GHCR images directly. The current helper behavior is important:

- By default, `scripts/aks-deploy.sh` consumes GHCR images directly during `make azure-e2e-up` and `make azure-e2e-refresh`.
- `TAG=latest` uses whatever GHCR currently serves as `latest`.
- `TAG=vX.Y.Z` requires those semver-tagged GHCR images to exist first.
- If `AKS_E2E_PUSH_DEV_IMAGES=true`, the E2E targets switch to a dev-only GHCR publish path before Helm runs.
- If `AKS_E2E_IMAGE_CACHE=true`, that publish path reuses the previous build's
  layers through a `:buildcache` registry cache instead of rebuilding from
  scratch. It stays **opt-in** and defaults to `false`: GHCR write permission
  is not scoped per tag, so a cache ref written by less-trusted code would feed
  a build that then deploys with real auth, database, and AI secrets. The cache needs a BuildKit
  `docker-container` builder, which the script creates on demand, and write
  access to the image repository. If builder creation fails, the helper falls
  back to the original `docker build` plus `docker push`; cache export failures
  are ignored, so a cold or unavailable cache only costs the normal build time.
- The trusted release publish in `.github/workflows/build-push.yml` deliberately
  uses **no** build cache, for the same reason.
- `helm-integration` uses `type=gha` instead. The GitHub Actions cache is
  scoped per branch, so a pull-request run cannot overwrite what trusted paths
  read.

This means a repo merge alone does not guarantee E2E will run the new app build. Always verify the required GHCR tags first.

## AKS Dev-Image Fallback

Use the dev-image fallback when:

- GitHub workflows cannot yet be trusted to publish the build you need for E2E
- you need a fresh non-prod image without overwriting `latest`
- you want the E2E namespace to consume a clearly non-production tag

Prerequisites:

- `gh` authenticated for a user that can push to `ghcr.io/tuxerrante/*`
- a local container CLI in PATH: `docker` or `podman`
- enough local resources to build both `frontend/Dockerfile` and `backend/Dockerfile`

Configuration knobs:

- `AKS_E2E_PUSH_DEV_IMAGES=true`
- optional `AKS_E2E_DEV_IMAGE_TAG=<custom-nonprod-tag>`
- optional `AKS_E2E_DEV_IMAGE_TAG_SUFFIX=dev` when you want a different required suffix such as `preview` or `alpha`
- optional `GHCR_USERNAME=<github-login>` if GHCR login should not be inferred from `gh api user`
- optional `AKS_E2E_IMAGE_CACHE=true` to opt in to the registry layer cache for
  a dev-image publish, accepting the trust-boundary caveat above

Default generated tag format:

- `e2e-<timestamp>-<shortsha>-dev`
- if git metadata is unavailable in the shell, the fallback uses `manual` in the tag rather than failing

Safety rules enforced by the helper:

- it refuses to publish `latest`
- it refuses to publish a production-looking semver tag such as `v0.3.0`
- the tag must end in the configured dev suffix

Examples:

```bash
AKS_E2E_PUSH_DEV_IMAGES=true make azure-e2e-up

AKS_E2E_PUSH_DEV_IMAGES=true \
NS=sre-manual-e2e-20260731-153322 \
make azure-e2e-refresh

AKS_E2E_PUSH_DEV_IMAGES=true \
AKS_E2E_DEV_IMAGE_TAG=e2e-20260731-225500-preview \
AKS_E2E_DEV_IMAGE_TAG_SUFFIX=preview \
NS=sre-manual-e2e-20260731-153322 \
make azure-e2e-refresh
```

If the machine does not have `docker` or `podman`, the Make target now fails early with a clear prerequisite error instead of silently reusing stale `latest`.

## Safe E2E Refresh Procedure

Use this order for a real AKS E2E refresh:

1. `make azure-env-check`
2. Confirm the GHCR tags you plan to deploy actually exist.
   If you are using the local dev-image fallback, this means confirming the freshly pushed dev tag rather than `latest`.
3. Confirm the stable public host still returns healthy responses.
4. Reuse the current namespace when possible:
   `NS=<existing-namespace> make azure-e2e-refresh`
   The refresh target requires a non-empty `PROD_NAMESPACE` and refuses to
   operate on it.
5. For deterministic anonymous browser validation, pass both
   `TURNSTILE_TEST_MODE=true` and `LOCAL_TEST_VERIFICATION_ENABLED=true` as
   Make command-line variables. Never enable either local verification flag
   for production.
6. If you need a direct AKS hostname, set `AKS_EXPOSURE_MODE=gateway` for the refresh and ensure the hostname/cert/DNS path already exists.
7. Re-check:
   - stable host returns `200`
   - direct E2E host returns `200`
   - the footer version matches the intended release state
   - anonymous easy mode/session configuration still works

## GitHub OAuth On Direct E2E Hosts

GitHub OAuth Apps accept one registered callback URL. When `redirect_uri` is
provided, its host and port must match that callback; a different E2E hostname
is not covered by the production app. GitHub documents these constraints in
[Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)
and notes that OAuth Apps cannot have multiple callbacks in
[Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app).

Do not remove `redirect_uri`, relay the production session cookie, or weaken
state validation to work around a callback warning. The callback and state
cookie must remain on the same E2E origin.

For a non-production namespace, the AKS deploy helper enables GitHub sign-in
only when the selected auth Secret contains all of these keys:

- `github-client-id`
- `github-client-secret`
- `auth-session-secret`
- `github-callback-url`

The decoded `github-callback-url` must exactly equal:

```text
<public E2E origin>/api/auth/github/callback
```

When the key is absent or does not match, the deployment keeps the signed
session and anonymous verification configuration but omits the GitHub
credentials from the frontend Pod. The landing page then reports that GitHub
sign-in is unavailable instead of sending users to GitHub with an unassociated
callback.

Required human setup for a direct E2E hostname:

1. Register a separate GitHub OAuth App for the E2E environment. Prefer a
   stable dedicated E2E hostname; an ephemeral hostname requires its own app or
   a callback update whenever the hostname changes.
2. Set its callback to the exact E2E callback, for example
   `https://e2e-20260731-153322.sresimulator.osadev.cloud/api/auth/github/callback`.
3. Create an E2E-specific Kubernetes Secret with the four keys above. The
   `github-callback-url` value must be the same exact URL. Do not reuse the
   production GitHub client credentials.
4. Point the E2E deploy at that Secret with `GITHUB_AUTH_SECRET_NAME` and, when
   needed, `AUTH_SECRET_SOURCE_NAMESPACE`.
5. Refresh the E2E namespace and confirm `/api/auth/session` reports
   `authConfigured: true` before testing sign-in.

## Stable Host Continuous Gate

When touching shared-edge resources:

- probe the stable host before the first change
- probe again after each material DNS/gateway/certificate change
- stop immediately if the stable host degrades
- roll back the most recent additive change before doing anything else

Keep a probe history in the handoff so the next operator can see whether the stable host remained healthy throughout.

## Rollback Notes

Prefer additive, reversible changes only.

Rollback order for direct E2E hostname work:

1. remove or disable the E2E `HTTPRoute` objects for the direct hostname
2. remove the E2E-specific Gateway listeners if they were added
3. remove the E2E hostname certificate coverage
4. remove the DNS record for the direct hostname
5. confirm the stable host still returns healthy responses

For namespace-only rollback:

- `make azure-e2e-down NS=<namespace>` when you intentionally want to remove the temporary E2E namespace
- do not use `azure-prod-down` for E2E cleanup

## Current Release Caveat

If GHCR `latest` still serves an older frontend footer than expected, the public E2E host is not on the intended release build even if routing is correct. In that case the blocker is artifact publication, not namespace wiring.

### Cluster capacity monitoring

The Terraform baseline keeps the `Standard_B2s` node shape and lets the
cluster autoscaler grow the system pool from one to five nodes. Increasing the
maximum does not provision idle nodes: AKS adds a node only when pending pods
cannot fit from their declared requests, then removes unneeded nodes. This
provides burst room for concurrent E2E namespaces without raising the
one-node steady-state floor.

Prefer changing `aks_node_count_min` and `aks_node_count_max` in Terraform and
reviewing `make azure-infra-plan`. For read-only inspection or an emergency live
adjustment, use parameterized Azure CLI commands and never paste subscription
IDs, resource names, or command output into public documentation:

```bash
az aks nodepool show \
  --subscription "$AZURE_SUBSCRIPTION_ID" \
  --resource-group "$AKS_RG" \
  --cluster-name "$AKS_CLUSTER" \
  --name system \
  --query '{count:count,min:minCount,max:maxCount,autoscaling:enableAutoScaling}'

az aks nodepool update \
  --subscription "$AZURE_SUBSCRIPTION_ID" \
  --resource-group "$AKS_RG" \
  --cluster-name "$AKS_CLUSTER" \
  --name system \
  --update-cluster-autoscaler \
  --min-count 1 \
  --max-count 5
```

The update command changes live state and can create Terraform drift. Reflect
the same bounds in Terraform and run `make azure-infra-plan` before the next apply.

Node utilisation alone is a misleading capacity signal. AKS reserves part of
each node before workloads run, while the kubelet, container runtime and page
cache add a fixed floor that deleting application pods cannot reclaim.
Increasing VM size from utilisation alone can therefore buy capacity that the
scheduler does not need.

The number that actually constrains this repository is *schedulable* headroom,
because a new E2E namespace has to fit in what pod requests have not already
reserved. Requested and used resources can differ substantially, so the
cluster can refuse to schedule a pull request while looking almost idle.

`make azure-capacity-report` reports that headroom, estimates how many more
E2E namespaces still fit, and lists requested versus actually used resources
per namespace so over-requesting is visible. It is strictly read-only; the
test suite fails if any mutating `kubectl` verb ever appears in it.

```bash
make azure-capacity-report                      # fails below the thresholds
CAPACITY_STRICT=false make azure-capacity-report # report only
MIN_FREE_CPU_PERCENT=25 make azure-capacity-report
```

Run it by hand before adding load. An in-cluster Prometheus and Grafana
stack would consume several hundred Mi on nodes that have little to spare,
making the problem it observes worse, and no third-party monitoring service
gets access to this cluster.

### Public URL and DNS

The canonical public URL for the AKS production path is
`https://play.sresimulator.osadev.cloud`.

- Exposure modes and the frontend-only public edge are described in
  [docs/ARCHITECTURE.md](../../ARCHITECTURE.md) under "Cluster Exposure Model".
- Gateway TLS, DNS zone, and certificate automation details are captured in
  [docs/superpowers/specs/2026-04-24-aks-gateway-tls-design.md](../../superpowers/specs/2026-04-24-aks-gateway-tls-design.md).
- After Terraform changes, use
  [infra/POST_APPLY_CHECKLIST.md](../../../infra/POST_APPLY_CHECKLIST.md)
  to sequence DNS verification, certificate checks, and the final deploy flow.

For AKS, `publicService` remains the rollback exposure mode when operators need
to temporarily expose only the frontend through a `LoadBalancer` service. ARO
still uses the Route-based fallback described in the architecture doc.

## Live platform-session verification

For impactful gameplay changes, run the full deployed platform-session probe:

1. Bootstrap local gitignored env files into the worktree when they exist:
   `backend/.env.local`, `infra/.tf-backend.env`, and (only when intentionally
   reusing a namespace) `data/e2e-azure-route.env`.
2. Verify required local settings:
   `make azure-env-check`
3. Deploy the temporary environment:
   `make azure-e2e-up`
4. Load local secrets into the shell without printing them and source the
   route metadata from `data/e2e-azure-route.env`.
5. Run deployed integration coverage with:
   `E2E_BACKEND_URL="$URL" E2E_AUTH_SESSION_SECRET="$AUTH_SESSION_SECRET" E2E_GAMEPLAY_ADMIN_TOKEN="$GAMEPLAY_ADMIN_TOKEN" make test-integration`
6. Confirm the platform-session suite covers `openshift`, `aro-hcp`, and
   `aks`, including score submission and platform-filtered analytics.
7. Keep the temporary namespace until reviewer signoff, then tear it down with
   `NS="$NS" make azure-e2e-down`.
