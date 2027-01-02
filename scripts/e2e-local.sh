#!/usr/bin/env bash
# The free-e2e browser gate as one script, run by `make test-e2e-local` on a
# laptop and by the free-e2e job in .github/workflows/ci.yml, so the two cannot
# drift apart.
#
# It builds both images, creates a throwaway single-node k3d cluster on the
# k3s release versions.env pins, deploys the chart with values.yaml +
# values-oci.yaml + values-ci-k3d.yaml (mock AI, JSON storage), runs
# `make test-e2e-live` through the bundled Traefik on http://$E2E_HOST, then
# redeploys onto an in-cluster Postgres and checks the backend migrated it.
# The cluster is deleted on exit unless KEEP=1.
#
# It needs no credential of any kind: every secret it uses is generated here
# for this run and lives only in the throwaway cluster.
#
# Inputs (all optional):
#   E2E_RELEASE       Helm release, default sre-simulator
#   E2E_NAMESPACE     namespace, default sre-free-e2e
#   E2E_K3D_CLUSTER   cluster name, default sre-e2e-<random> (unique per run)
#   E2E_IMAGE_TAG     local image tag, default pr
#   E2E_SKIP_BUILD    1 = use already-built sre-simulator-{frontend,backend}:$E2E_IMAGE_TAG
#                     (CI builds them with a GHA layer cache first)
#   KEEP              1 = keep the cluster and its kubeconfig for debugging
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# The host values-ci-k3d.yaml gives the ingress (exposure.host), and with it
# the chart's public origin and CORS origin; not a knob, because changing it
# here alone would only produce 404s. It has to stay *.localhost, not
# *.localtest.me: both resolve to loopback, but only *.localhost is a browser
# "secure context". Off a secure context Chromium hides crypto.randomUUID and
# crypto.subtle, which the chat (hooks/useChat.ts) and the anonymous
# fingerprint (lib/auth/fingerprint.ts) call unguarded - the suite then fails
# with no 5xx, no failed request and no console error.
readonly E2E_HOST=sre-simulator.localhost
E2E_RELEASE="${E2E_RELEASE:-sre-simulator}"
E2E_NAMESPACE="${E2E_NAMESPACE:-sre-free-e2e}"
E2E_IMAGE_TAG="${E2E_IMAGE_TAG:-pr}"
E2E_SKIP_BUILD="${E2E_SKIP_BUILD:-}"
KEEP="${KEEP:-}"

in_ci() { [ "${GITHUB_ACTIONS:-}" = "true" ]; }
err() {
  if in_ci; then echo "::error::$*" >&2; else echo "ERROR: $*" >&2; fi
}
mask() { if in_ci; then echo "::add-mask::$1"; fi; }
step() { echo; echo "==> $*"; }

# --- prerequisites, all named at once -------------------------------------
missing=()
for cmd in docker k3d helm kubectl node npx openssl curl; do
  command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
done
if [ "${#missing[@]}" -gt 0 ]; then
  err "missing prerequisites: ${missing[*]} (needs docker, k3d, helm, kubectl, node/npx, openssl, curl)"
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  err "the docker daemon is not reachable; start Docker (OrbStack) first"
  exit 1
fi
if [ ! -d "$ROOT_DIR/frontend/node_modules/playwright" ]; then
  err "frontend/node_modules/playwright is missing; run make install first"
  exit 1
fi
# Traefik is published on host port 80, which the browser reaches as
# http://$E2E_HOST with no port: the chart's public origin has none either.
# Refuse rather than collide with whatever already holds it.
if (exec 3<>/dev/tcp/127.0.0.1/80) 2>/dev/null; then
  holders="$(docker ps --filter publish=80 --format '{{.Names}}' | tr '\n' ' ')"
  err "host port 80 is already in use${holders:+ (containers: ${holders})}; stop it, or delete the k3d cluster that holds it"
  exit 1
fi

# k3d cluster names become container hostnames, so keep it short and unique.
E2E_K3D_CLUSTER="${E2E_K3D_CLUSTER:-sre-e2e-$(openssl rand -hex 3)}"
if k3d cluster get "${E2E_K3D_CLUSTER}" >/dev/null 2>&1; then
  err "a k3d cluster named ${E2E_K3D_CLUSTER} already exists; set E2E_K3D_CLUSTER to another name"
  exit 1
fi

# K3S_IMAGE is derived from versions.env, so the gate runs the k3s release
# the OCI box installs.
K3S_IMAGE="$(bash scripts/platform-versions.sh | sed -n 's/^K3S_IMAGE=//p')"
if [[ -z "${K3S_IMAGE:-}" ]]; then
  err "K3S_IMAGE is not set; versions.env was not loaded."
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/e2e-local.XXXXXX")"
export KUBECONFIG="$WORK_DIR/kubeconfig"
CLUSTER_CREATED=""

diagnostics() {
  set +e
  echo "--- ingress ---"
  kubectl -n "${E2E_NAMESPACE}" get ingress -o wide
  echo "--- workloads ---"
  kubectl -n "${E2E_NAMESPACE}" get deploy,pod,svc,endpoints -o wide
  echo "--- pod detail ---"
  kubectl -n "${E2E_NAMESPACE}" describe pods
  echo "--- frontend logs ---"
  kubectl -n "${E2E_NAMESPACE}" logs "deployment/${E2E_RELEASE}-frontend" --tail=200
  echo "--- backend logs ---"
  kubectl -n "${E2E_NAMESPACE}" logs "deployment/${E2E_RELEASE}-backend" --tail=200
  echo "--- traefik logs ---"
  kubectl -n kube-system logs deploy/traefik --tail=200
  echo "--- postgres logs ---"
  kubectl -n "${E2E_NAMESPACE}" logs deploy/free-e2e-postgres --tail=100
  # `helm test --logs` prints only the test container, which never starts
  # when the wait-for-network-policy init container times out.
  echo "--- helm test pod logs (all containers) ---"
  kubectl -n "${E2E_NAMESPACE}" logs "${E2E_RELEASE}-test" --all-containers=true --tail=200
}

cleanup() {
  local rc=$?
  set +e
  if [ -n "$CLUSTER_CREATED" ]; then
    [ "$rc" -eq 0 ] || diagnostics
    if [ "$KEEP" = "1" ]; then
      echo
      echo "KEEP=1: cluster ${E2E_K3D_CLUSTER} kept."
      echo "  export KUBECONFIG=${KUBECONFIG}"
      echo "  k3d cluster delete ${E2E_K3D_CLUSTER}   # when done"
      exit "$rc"
    fi
    k3d cluster delete "${E2E_K3D_CLUSTER}" >/dev/null 2>&1 ||
      echo "warning: k3d cluster delete ${E2E_K3D_CLUSTER} failed; delete it by hand" >&2
  fi
  rm -rf "$WORK_DIR"
  exit "$rc"
}
trap cleanup EXIT

# --- images ---------------------------------------------------------------
if [ "$E2E_SKIP_BUILD" != "1" ]; then
  step "Build images sre-simulator-{frontend,backend}:${E2E_IMAGE_TAG}"
  bun_version="$(tr -d '\n' <.bun-version)"
  for component in frontend backend; do
    docker build --build-arg "BUN_VERSION=${bun_version}" \
      -f "${component}/Dockerfile" -t "sre-simulator-${component}:${E2E_IMAGE_TAG}" .
  done
fi

# --- cluster --------------------------------------------------------------
step "Create k3d cluster ${E2E_K3D_CLUSTER} (${K3S_IMAGE})"
# --port 80:80@loadbalancer publishes Traefik on host port 80, and Chromium
# maps *.localhost to loopback internally, so the browser reaches the ingress
# with no /etc/hosts edit and no port-forward. The readiness poll below sends
# an explicit Host header to 127.0.0.1 and so needs no name resolution at all.
# metrics-server is disabled to match the single-node OCI install, where there
# is no HPA to feed. The kubeconfig goes to a file of its own: the operator's
# ~/.kube/config and current context are left alone.
CLUSTER_CREATED=1
k3d cluster create "${E2E_K3D_CLUSTER}" \
  --agents 0 \
  --image "${K3S_IMAGE}" \
  --port "80:80@loadbalancer" \
  --k3s-arg "--disable=metrics-server@server:0" \
  --kubeconfig-update-default=false \
  --kubeconfig-switch-context=false \
  --wait \
  --timeout 180s
k3d kubeconfig write "${E2E_K3D_CLUSTER}" --output "$KUBECONFIG" >/dev/null
kubectl cluster-info
kubectl wait --for=condition=Ready nodes --all --timeout=120s

step "Import images into k3d"
# Save to a finished tarball first. Letting k3d save and import in one go
# races on Docker 29 (containerd image store): ctr reads a half-written tar,
# fails with "short read", and k3d still exits 0.
tarball="${WORK_DIR}/k3d-images.tar"
docker save -o "${tarball}" \
  "sre-simulator-frontend:${E2E_IMAGE_TAG}" \
  "sre-simulator-backend:${E2E_IMAGE_TAG}"
k3d image import "${tarball}" --cluster "${E2E_K3D_CLUSTER}"
rm -f "${tarball}"
# k3d reports success even when ctr fails, so check the node.
node_images="$(docker exec "k3d-${E2E_K3D_CLUSTER}-server-0" crictl images)"
for image in sre-simulator-frontend sre-simulator-backend; do
  if ! grep -q "${image}" <<<"${node_images}"; then
    err "${image}:${E2E_IMAGE_TAG} is missing on the k3d node."
    exit 1
  fi
done

step "Wait for bundled Traefik"
# Traefik arrives via a HelmChart CR, so the Deployment does not exist
# immediately after the cluster reports ready.
for _ in $(seq 1 60); do
  if kubectl -n kube-system get deploy/traefik >/dev/null 2>&1; then
    break
  fi
  sleep 5
done
kubectl -n kube-system rollout status deploy/traefik --timeout=180s

# --- JSON storage + mock AI -----------------------------------------------
step "Deploy chart (OCI profile, mock AI, JSON storage)"
session_secret="$(openssl rand -hex 32)"
anti_abuse_secret="$(openssl rand -hex 32)"
mask "${session_secret}"
mask "${anti_abuse_secret}"

kubectl create namespace "${E2E_NAMESPACE}"
kubectl -n "${E2E_NAMESPACE}" create secret generic \
  free-e2e-runtime \
  --from-literal=auth-session-secret="${session_secret}" \
  --from-literal=anti-abuse-hmac-secret="${anti_abuse_secret}" \
  --from-literal=turnstile-secret-key=free-e2e-test-secret \
  --from-literal=github-client-id=free-e2e-not-a-client \
  --from-literal=github-client-secret=free-e2e-not-a-secret \
  --dry-run=client -o yaml |
  kubectl apply -f -

# values-ci-k3d.yaml swaps the profile's Neon + OpenRouter for the test-only
# JSON + mock-AI pair and points both auth blocks at the free-e2e-runtime
# Secret above, so only the per-run images are set here.
helm upgrade --install "${E2E_RELEASE}" ./helm/sre-simulator \
  --namespace "${E2E_NAMESPACE}" \
  --values ./helm/sre-simulator/values.yaml \
  --values ./helm/sre-simulator/values-oci.yaml \
  --values ./helm/sre-simulator/values-ci-k3d.yaml \
  --set-string "fullnameOverride=${E2E_RELEASE}" \
  --set-string "frontend.image.repository=sre-simulator-frontend" \
  --set-string "frontend.image.tag=${E2E_IMAGE_TAG}" \
  --set frontend.image.pullPolicy=Never \
  --set-string "backend.image.repository=sre-simulator-backend" \
  --set-string "backend.image.tag=${E2E_IMAGE_TAG}" \
  --set backend.image.pullPolicy=Never \
  --wait --timeout 10m

step "Assert the OCI profile's storage actually bound"
# values-oci.yaml sets storage.storageClass: local-path, and this gate exists
# to be the regression test for that file. Keep the PVC enabled: with
# storage.enabled=false the backend runs on an emptyDir and the profile's
# storage setting is never exercised.
#
# helm --wait does not wait on a PVC, and local-path binds
# WaitForFirstConsumer, so this reads the bound state rather than assuming the
# deploy implies it.
phase="$(kubectl -n "${E2E_NAMESPACE}" get pvc "${E2E_RELEASE}-data" \
  -o jsonpath='{.status.phase}' || true)"
class="$(kubectl -n "${E2E_NAMESPACE}" get pvc "${E2E_RELEASE}-data" \
  -o jsonpath='{.spec.storageClassName}' || true)"
echo "PVC ${E2E_RELEASE}-data: phase=${phase} class=${class}"
if [[ "${phase}" != "Bound" ]]; then
  err "OCI profile PVC is ${phase:-absent}, not Bound."
  exit 1
fi
if [[ "${class}" != "local-path" ]]; then
  err "PVC class is '${class}', expected local-path."
  exit 1
fi

step "Wait for ingress to answer"
ready=0
for _ in $(seq 1 60); do
  if curl -fsS -H "Host: ${E2E_HOST}" http://127.0.0.1/ >/dev/null; then
    ready=1
    break
  fi
  sleep 5
done
if [[ "${ready}" -ne 1 ]]; then
  err "Ingress did not answer on http://${E2E_HOST}/"
  exit 1
fi

step "Run browser E2E"
make --no-print-directory test-e2e-install
# On the command line, not in the environment: a value from backend/.env.local
# (read by make as makefile text) would otherwise win over it.
make --no-print-directory test-e2e-live \
  LIVE_E2E_BASE_URL="http://${E2E_HOST}" \
  LIVE_E2E_AUTH_SESSION_SECRET="${session_secret}"

step "Attacks that must fail"
LIVE_E2E_BASE_URL="http://${E2E_HOST}" LIVE_E2E_AUTH_SESSION_SECRET="${session_secret}" \
  node scripts/pentest-e2e.mjs

step "Helm test"
helm test "${E2E_RELEASE}" --namespace "${E2E_NAMESPACE}" --logs --timeout 4m

# --- Postgres -------------------------------------------------------------
step "Start Postgres in the cluster"
# values-oci.yaml's real database is Neon, which is external and needs a
# credential no PR run may hold, so an in-cluster postgres:17-alpine stands in
# for it. What this phase gates is the chart-side wiring - database.driver
# reaching STORAGE_BACKEND, the DATABASE_URL secret, and initStorage() running
# its migrations from inside the pod. integration-test-postgres covers none of
# that: it drives the stores directly and never boots the chart.
pg_password="$(openssl rand -hex 16)"
mask "${pg_password}"
pg_url="postgres://sresimulator:${pg_password}@free-e2e-postgres:5432/sresimulator"
kubectl -n "${E2E_NAMESPACE}" create secret generic \
  free-e2e-postgres \
  --from-literal=postgres-password="${pg_password}" \
  --from-literal=connection-string="${pg_url}" \
  --dry-run=client -o yaml |
  kubectl apply -f -
kubectl -n "${E2E_NAMESPACE}" apply -f - <<'MANIFEST'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: free-e2e-postgres
spec:
  replicas: 1
  selector:
    matchLabels:
      app: free-e2e-postgres
  template:
    metadata:
      labels:
        app: free-e2e-postgres
    spec:
      containers:
        - name: postgres
          image: postgres:17-alpine
          env:
            - name: POSTGRES_USER
              value: sresimulator
            - name: POSTGRES_DB
              value: sresimulator
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: free-e2e-postgres
                  key: postgres-password
          ports:
            - containerPort: 5432
          readinessProbe:
            exec:
              command:
                - pg_isready
                - -U
                - sresimulator
                - -d
                - sresimulator
            initialDelaySeconds: 5
            periodSeconds: 5
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
      volumes:
        - name: data
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: free-e2e-postgres
spec:
  selector:
    app: free-e2e-postgres
  ports:
    - port: 5432
      targetPort: 5432
MANIFEST
kubectl -n "${E2E_NAMESPACE}" rollout status deploy/free-e2e-postgres --timeout=180s

step "Redeploy on the Postgres backend"
# --reuse-values keeps the entire flag set the first deploy already proved, so
# the storage backend is the only difference between the two releases.
# allowDeployedJsonStorageForTests goes back to false deliberately: with a real
# database attached, a silent fall back to the JSON stores would make every
# assertion below vacuous.
#
# This phase has to stay after the PVC assertion, not before it:
# templates/pvc.yaml renders only when database.enabled is false, so the
# redeploy deletes the claim. Measured on k3d - the release goes from 8
# rendered resources to 7 and the backend loses its /data mount, which is the
# chart working as intended and not something to wait on here.
helm upgrade "${E2E_RELEASE}" ./helm/sre-simulator \
  --namespace "${E2E_NAMESPACE}" \
  --reuse-values \
  --set database.enabled=true \
  --set-string database.driver=postgres \
  --set-string database.existingSecretName=free-e2e-postgres \
  --set backend.allowDeployedJsonStorageForTests=false \
  --wait --timeout 5m

step "Assert the backend really is on Postgres"
# Read what changed state, not what describes it. A Deployment spec carrying
# STORAGE_BACKEND=postgres proves only that helm rendered it; these read the
# running pod's own log and then the database it wrote to.
# Pick the pod explicitly. `kubectl logs deployment/...` chooses an arbitrary
# pod when more than one matches, and the JSON-storage pod is still
# terminating right after the upgrade, so the deployment form can replay the
# previous release's log and report success whatever the new pod did. Proven
# by control: with the backend reverted to JSON storage the deployment form
# still passed every assertion below.
backend_pod="$(kubectl -n "${E2E_NAMESPACE}" get pod \
  -l app.kubernetes.io/component=backend \
  --field-selector=status.phase=Running \
  --sort-by=.metadata.creationTimestamp \
  -o jsonpath='{.items[-1:].metadata.name}')"
echo "backend pod: ${backend_pod}"
log="$(kubectl -n "${E2E_NAMESPACE}" logs "${backend_pod}" --tail=400)"
for line in \
  "[storage] Postgres connection verified" \
  "[storage] migrations complete" \
  "[storage] backend=postgres ready"; do
  if ! grep -qF "${line}" <<<"${log}"; then
    err "backend log is missing: ${line}"
    tail -50 <<<"${log}"
    exit 1
  fi
done

pg_pod="$(kubectl -n "${E2E_NAMESPACE}" get pod \
  -l app=free-e2e-postgres \
  -o jsonpath='{.items[0].metadata.name}')"
run_sql() {
  kubectl -n "${E2E_NAMESPACE}" exec "${pg_pod}" -- \
    psql -U sresimulator -d sresimulator -tAc "$1"
}

# _migrations is written by the backend's own pool, so a row here is the one
# thing in this phase that proves a write reached the database rather than
# only that the app said it had.
applied="$(run_sql "SELECT name FROM _migrations ORDER BY name")"
echo "applied migrations: ${applied}"
if ! grep -qF "001_init.sql" <<<"${applied}"; then
  err "the backend recorded no migration"
  exit 1
fi

for table in sessions leaderboard_entries gameplay_metrics \
  players anonymous_trial_claims; do
  sql="SELECT to_regclass('public.${table}') IS NOT NULL"
  if [[ "$(run_sql "${sql}")" != "t" ]]; then
    err "table ${table} is absent after migration"
    exit 1
  fi
done

step "Helm test (Postgres backend)"
helm test "${E2E_RELEASE}" --namespace "${E2E_NAMESPACE}" --logs --timeout 4m

echo
echo "free-e2e gate passed on cluster ${E2E_K3D_CLUSTER}."
