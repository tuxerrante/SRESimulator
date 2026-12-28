#!/usr/bin/env bash
# OCI k3s deployment helpers. Sourced (not executed) by Make recipes.
#
# The free-tier box runs single-node k3s on an aarch64 Always Free A1.Flex
# instance, so this flavor differs from aks/aro in three ways that matter:
#
#   * there is no cloud login at all — the operator already holds a kubeconfig
#     (typically through `make oci-kubeconfig` plus an SSH
#     tunnel), so cluster_login() must never reach for Azure credentials;
#   * images are pulled from GHCR rather than built in-cluster, so
#     prepare_release_images() builds nothing and instead refuses a tag whose
#     manifest carries no linux/arm64 leg;
#   * exposure is a Traefik Ingress terminating TLS on the box, not a Route or
#     an Azure Gateway.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KUBE_CLI=kubectl
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/kube-deploy-common.sh"

OCI_IMAGE_REGISTRY="${OCI_IMAGE_REGISTRY:-ghcr.io}"
OCI_IMAGE_OWNER="${OCI_IMAGE_OWNER:-tuxerrante}"
OCI_REQUIRED_PLATFORM="${OCI_REQUIRED_PLATFORM:-linux/arm64}"
# `make oci-kubeconfig` writes a kubeconfig whose server is this address,
# which only the SSH tunnel serves, and whose context it renames to
# OCI_KUBE_CONTEXT. The address alone is not unique (Rancher Desktop and any
# other local tunnel use it too), so both are checked.
OCI_KUBE_API_SERVER="${OCI_KUBE_API_SERVER:-https://127.0.0.1:6443}"
OCI_KUBE_CONTEXT="${OCI_KUBE_CONTEXT:-sre-simulator-oci}"
# What sits in front of Traefik. `cloudflare`: a proxied DNS record and an NSG
# that admits only Cloudflare, so the app keys clients on CF-Connecting-IP.
# `direct`: the A record points at the box, and values-oci-direct.yaml keys
# clients on the address Traefik sees instead.
OCI_EDGE="${OCI_EDGE:-cloudflare}"
OCI_DIRECT_VALUES_FILE="./helm/sre-simulator/values-oci-direct.yaml"
# Keys the release reads from its Secrets. helm_deploy_sre checks them before
# Helm runs, and scripts/oci-secrets.sh creates them.
OCI_DB_SECRET_KEY=connection-string
OCI_AUTH_REQUIRED_KEYS=(auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key)
OCI_AUTH_GITHUB_KEYS=(github-client-id github-client-secret)

require_oci_edge() {
  case "$OCI_EDGE" in
    cloudflare|direct) ;;
    *)
      echo "OCI_EDGE must be 'cloudflare' or 'direct', got '${OCI_EDGE}'." >&2
      return 1
      ;;
  esac
}

# Checked at the start of the deploy targets, before anything touches the
# cluster. OCI_BACKEND_IMAGE_REPOSITORY replaces the backend's repository only;
# the tag stays TAG and the digest is resolved from it, so neither may be in
# the value. The registry host is required: without it a two-part name would
# mean Docker Hub.
require_oci_image_settings() {
  local repo="${OCI_BACKEND_IMAGE_REPOSITORY:-}" secret="${OCI_IMAGE_PULL_SECRET:-}"
  local host_re='^([a-z0-9-]+(\.[a-z0-9-]+)+|localhost)(:[0-9]+)?/'
  local repo_re='^[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*)+$'
  local name_re='^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'

  if [ -n "$repo" ]; then
    if [[ "$repo" == *@* || "${repo##*/}" == *:* ]]; then
      echo "OCI_BACKEND_IMAGE_REPOSITORY must not contain a tag or digest, got '${repo}'." >&2
      echo "Pass the repository alone (ghcr.io/example/custom-backend); TAG selects the tag of both images." >&2
      return 1
    fi
    if ! [[ "$repo" =~ $host_re && "$repo" =~ $repo_re ]]; then
      echo "OCI_BACKEND_IMAGE_REPOSITORY is not a full lowercase image repository, got '${repo}'." >&2
      echo "Expected <registry host>/<path>, for example ghcr.io/example/custom-backend." >&2
      return 1
    fi
  fi
  if [ -n "$secret" ] && ! [[ "$secret" =~ $name_re ]]; then
    echo "OCI_IMAGE_PULL_SECRET must be the name of a Secret, got a value that is not a Kubernetes name." >&2
    return 1
  fi
}

# Usage: oci_image_repository <component>
oci_image_repository() {
  local component=$1
  if [ "$component" = backend ] && [ -n "${OCI_BACKEND_IMAGE_REPOSITORY:-}" ]; then
    printf '%s\n' "$OCI_BACKEND_IMAGE_REPOSITORY"
    return 0
  fi
  printf '%s/%s/sre-simulator-%s\n' \
    "$OCI_IMAGE_REGISTRY" "$OCI_IMAGE_OWNER" "$component"
}

cluster_login() {
  require_cli kubectl

  if [ -z "${KUBECONFIG:-}" ] && [ ! -f "${HOME}/.kube/config" ]; then
    echo "KUBECONFIG is not set and ~/.kube/config does not exist." >&2
    echo "Fetch the k3s kubeconfig first: make oci-kubeconfig" >&2
    return 1
  fi

  # Every OCI target acts on the current context, and oci-down deletes a
  # namespace whose default name is common to every flavor. Refuse any context
  # but the one oci-kubeconfig wrote, so a stale AKS, k3d or Rancher Desktop
  # context is never the one deployed to or deleted from. helm is pinned to
  # the same context in helm_deploy_sre, because it honours HELM_KUBECONTEXT
  # where kubectl does not.
  local context server
  context=$(kubectl config current-context 2>/dev/null || true)
  server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)
  if [ "$context" != "$OCI_KUBE_CONTEXT" ] || [ "$server" != "$OCI_KUBE_API_SERVER" ]; then
    echo "The current kubeconfig context does not target the OCI box." >&2
    echo "  context:  ${context:-(none)} (expected $OCI_KUBE_CONTEXT)" >&2
    echo "  server:   ${server:-(none)} (expected $OCI_KUBE_API_SERVER)" >&2
    echo "  Use the kubeconfig from make oci-kubeconfig, or set OCI_KUBE_CONTEXT / OCI_KUBE_API_SERVER." >&2
    return 1
  fi

  # The kubeconfig points at 127.0.0.1:6443 through an SSH tunnel, because the
  # k3s API is deliberately closed at the NSG. A refused connection here almost
  # always means the tunnel is down rather than the cluster being unhealthy, so
  # say that instead of leaking a raw dial error.
  if ! kubectl get nodes >/dev/null 2>&1; then
    echo "Cannot reach the k3s API server." >&2
    echo "Port 6443 is closed at the NSG by design; open the tunnel first:" >&2
    echo "  ssh -N -L 6443:127.0.0.1:6443 <operator>@<public-ip>" >&2
    echo "  (make oci-kubeconfig prints the exact command for this box)" >&2
    return 1
  fi
}

print_cluster_login_summary() {
  local context server nodes total ready
  context=$(kubectl config current-context 2>/dev/null || printf '(none)')
  server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || printf '(unknown)')
  # STATUS can read "Ready,SchedulingDisabled", so compare its first field.
  nodes=$(kubectl get nodes --no-headers 2>/dev/null || true)
  total=$(printf '%s\n' "$nodes" | awk 'NF { n++ } END { print n + 0 }')
  ready=$(printf '%s\n' "$nodes" | awk '{ split($2, s, ","); if (s[1] == "Ready") n++ } END { print n + 0 }')

  echo "Kubeconfig context: $context"
  echo "Kubernetes API: $server"
  echo "Nodes ready: $ready/$total"
}

# Usage: oci_guard_backend_repository <namespace> <metadata-file>
# Refuses a deploy that would move the backend to the default repository only
# because OCI_BACKEND_IMAGE_REPOSITORY was left out this time. The running
# Deployment decides; without one (a rebuilt box) the repository the last
# deploy recorded for this namespace does. A repository named explicitly is
# always honoured, the default one included, which is the way back.
oci_guard_backend_repository() {
  local ns=$1 metadata=$2 deploy="${E2E_RELEASE}-backend"
  local wanted live image pull_secret="" current="" source

  wanted="$(oci_image_repository backend)"
  # --ignore-not-found: no Deployment is an empty answer, so a nonzero status
  # is a failed read, which must not pass for "nothing deployed".
  if ! live=$(kubectl --context "$OCI_KUBE_CONTEXT" -n "$ns" get deployment "$deploy" --ignore-not-found \
      -o 'jsonpath={.spec.template.spec.containers[?(@.name=="backend")].image}{"|"}{.spec.template.spec.imagePullSecrets[*].name}'); then
    echo "Cannot read the running backend image from ${ns}/${deploy}." >&2
    return 1
  fi
  image="${live%%|*}"
  if [ -n "$image" ]; then
    source="the running release"
    pull_secret="${live#*|}"
    current="${image%%@*}"
    # A colon after the last slash is a tag; one before it is a registry port.
    [[ "${current##*/}" != *:* ]] || current="${current%:*}"
  elif [ -f "$metadata" ] && [ "$(sed -n 's/^NS=//p' "$metadata")" = "$ns" ]; then
    source="the last recorded deployment (${metadata})"
    current="$(sed -n 's/^BACKEND_IMAGE_REPOSITORY=//p' "$metadata")"
  fi
  [ -n "$current" ] || return 0

  if [ "$current" != "$wanted" ]; then
    if [ -z "${OCI_BACKEND_IMAGE_REPOSITORY:-}" ]; then
      echo "Refusing to change the backend image repository without being asked." >&2
      echo "  ${source}: ${current}" >&2
      echo "  this deploy: ${wanted} (OCI_BACKEND_IMAGE_REPOSITORY is not set)" >&2
      echo "To keep it, set OCI_BACKEND_IMAGE_REPOSITORY=${current} (and OCI_IMAGE_PULL_SECRET if it is private)," >&2
      echo "in .env.oci so that later deploys have it too." >&2
      echo "To switch on purpose, pass OCI_BACKEND_IMAGE_REPOSITORY=${wanted} once." >&2
      return 1
    fi
    echo "Backend image repository changes from ${current} to ${wanted}."
  elif [ -n "$pull_secret" ] && [ -z "${OCI_IMAGE_PULL_SECRET:-}" ]; then
    echo "Warning: the running release pulls its images with Secret '${pull_secret}', but OCI_IMAGE_PULL_SECRET is" >&2
    echo "not set, so this deploy drops it. A private image then fails with ImagePullBackOff." >&2
  fi
}

# Usage: inspect_release_image <repository> <tag>
# Prints the digest of the multi-arch index the tag points at, after checking
# that the index carries OCI_REQUIRED_PLATFORM. One inspect yields both, so the
# digest that gets pinned is the one whose platforms were checked even if the
# release workflow moves the tag meanwhile.
#
# The A1.Flex box is aarch64. An amd64-only image does not fail at deploy time:
# it schedules, pulls, and then CrashLoopBackOffs with "exec format error",
# which reads as an application bug. Refuse it here, where the cause is still
# visible, and name the workflow that publishes the arm64 leg.
inspect_release_image() {
  local repo=$1 tag=$2 manifest media digest platforms
  local fix="Publish a release so build-push.yml emits the arm64 leg, or pick a tag that already has one."
  if [ "$repo" = "${OCI_BACKEND_IMAGE_REPOSITORY:-}" ]; then
    fix="Publish that tag as a multi-arch index with a ${OCI_REQUIRED_PLATFORM} entry, or pick a tag that has one."
  fi

  require_cli docker || return 1
  require_cli jq || return 1

  if ! manifest=$(docker buildx imagetools inspect "${repo}:${tag}" --format '{{json .Manifest}}' 2>/dev/null) \
      || [ -z "$manifest" ]; then
    echo "Cannot read the image manifest for ${repo}:${tag}." >&2
    echo "Check the tag exists and that you are logged in to ${repo%%/*} on this machine." >&2
    return 1
  fi

  media=$(jq -r '.mediaType // ""' <<<"$manifest")
  digest=$(jq -r '.digest // ""' <<<"$manifest")
  case "$media" in
    *image.index*|*manifest.list*) ;;
    *)
      echo "${repo}:${tag} is a single-platform image (${media:-unknown media type}), not a multi-arch index." >&2
      echo "$fix" >&2
      return 1
      ;;
  esac

  platforms=$(jq -r '.manifests[]? | "\(.platform.os)/\(.platform.architecture)"' <<<"$manifest")
  if ! printf '%s\n' "$platforms" | grep -Fqx "$OCI_REQUIRED_PLATFORM"; then
    echo "${repo}:${tag} advertises no ${OCI_REQUIRED_PLATFORM} manifest." >&2
    echo "Platforms present: $(printf '%s' "$platforms" | grep -v '^$' | tr '\n' ' ')" >&2
    echo "The OCI box is aarch64; an amd64-only image CrashLoopBackOffs with" >&2
    echo "'exec format error'. $fix" >&2
    return 1
  fi

  case "$digest" in
    sha256:*) printf '%s\n' "$digest" ;;
    *)
      echo "Cannot resolve a digest for ${repo}:${tag}." >&2
      return 1
      ;;
  esac
}

# Usage: prepare_release_images <namespace> <tag>
# Nothing is built: the box pulls released multi-arch images from GHCR. The
# namespace is still ensured so later steps can create secrets in it.
#
# Each image is pinned to the digest its tag resolves to now. With a mutable
# tag such as `latest` and pullPolicy IfNotPresent, an unchanged pod template
# would keep the cached image and a refresh would report success while still
# running the previous release; a new digest changes the template and rolls.
prepare_release_images() {
  local ns=$1 tag=$2
  ensure_namespace "$ns"

  OCI_FRONTEND_DIGEST="$(inspect_release_image "$(oci_image_repository frontend)" "$tag")" || return 1
  OCI_BACKEND_DIGEST="$(inspect_release_image "$(oci_image_repository backend)" "$tag")" || return 1
  echo "Verified ${OCI_REQUIRED_PLATFORM} manifests for frontend and backend at tag $tag."
  echo "Backend image: $(oci_image_repository backend):${tag}"
  echo "Pinned frontend@${OCI_FRONTEND_DIGEST} backend@${OCI_BACKEND_DIGEST}"
}

# Usage: write_oci_exposure_values
# Prints the path of a temp values file. Mirrors write_aks_exposure_values:
# the caller owns the file and removes it.
write_oci_exposure_values() {
  local values_file
  if [ -z "${OCI_FRONTEND_DIGEST:-}" ] || [ -z "${OCI_BACKEND_DIGEST:-}" ]; then
    echo "Image digests are not resolved; run prepare_release_images first." >&2
    return 1
  fi
  values_file="$(mktemp "${TMPDIR:-/tmp}/sre-oci-exposure.XXXXXX")"
  if ! cat >"$values_file" <<EOF
exposure:
  mode: "ingress"
  host: "${DEPLOY_HOST}"
  scheme: "${DEPLOY_SCHEME}"
frontend:
  image:
    repository: "$(oci_image_repository frontend)"
    tag: "${OCI_IMAGE_TAG}@${OCI_FRONTEND_DIGEST}"
    pullPolicy: "IfNotPresent"
backend:
  image:
    repository: "$(oci_image_repository backend)"
    tag: "${OCI_IMAGE_TAG}@${OCI_BACKEND_DIGEST}"
    pullPolicy: "IfNotPresent"
EOF
  then
    rm -f "$values_file"
    return 1
  fi

  printf '%s\n' "$values_file"
}

# Usage: helm_deploy_sre <namespace> <tag> <probe-token>
# Sets DEPLOY_HOST / DEPLOY_SCHEME for the caller.
#
# Unlike the Azure flavors this layers the committed profile files rather than
# passing every knob as --set: values-oci.yaml is the reviewed production
# shape, and re-expressing it here would let the two drift silently.
helm_deploy_sre() {
  local ns=$1 tag=$2 probe_token=$3
  local values_file rc

  if [ -z "${OCI_INGRESS_HOST:-}" ]; then
    echo "OCI_INGRESS_HOST is required (the public hostname Traefik serves)." >&2
    return 1
  fi

  require_oci_image_settings || return 1
  require_oci_edge || return 1
  local edge_values=()
  if [ "$OCI_EDGE" = direct ]; then
    edge_values=(--values "$OCI_DIRECT_VALUES_FILE")
  fi

  DEPLOY_HOST="$OCI_INGRESS_HOST"
  DEPLOY_SCHEME="https"
  OCI_IMAGE_TAG="$tag"

  require_prod_db_secret_name postgres || return 1
  require_db_secret_exists_in_namespace "$ns" || return 1
  # The release reads DATABASE_URL from this key (pinned below with
  # database.secretConnectionStringKey). A Secret without it fails
  # the pod with CreateContainerConfigError, which helm --wait reports only as
  # a timeout.
  if ! secret_has_key "$ns" "$DB_SECRET_NAME" "$OCI_DB_SECRET_KEY"; then
    echo "DB secret '${DB_SECRET_NAME}' has no '${OCI_DB_SECRET_KEY}' key (a postgres:// URL)." >&2
    return 1
  fi

  # The backend's readiness refuses OpenRouter without a base model even when
  # every route has an override, and a missing key Secret fails the pod with
  # CreateContainerConfigError -- which helm --wait reports only after its
  # 15-minute timeout. Check both here, where the cause is still nameable.
  if [ -z "${OCI_OPENROUTER_MODEL:-}" ]; then
    echo "OCI_OPENROUTER_MODEL is required (the base model every route falls back to)." >&2
    return 1
  fi
  if [ -z "${OCI_OPENROUTER_SECRET_NAME:-}" ]; then
    echo "OCI_OPENROUTER_SECRET_NAME is required (the Secret holding the OpenRouter key)." >&2
    return 1
  fi
  local openrouter_key="${OCI_OPENROUTER_SECRET_KEY:-api-key}"
  if ! secret_exists_in_namespace "$ns" "$OCI_OPENROUTER_SECRET_NAME"; then
    echo "OpenRouter secret '${OCI_OPENROUTER_SECRET_NAME}' was not found in namespace '${ns}'." >&2
    echo "Create it with make oci-secrets, then rerun." >&2
    return 1
  fi
  if ! secret_has_key "$ns" "$OCI_OPENROUTER_SECRET_NAME" "$openrouter_key"; then
    echo "OpenRouter secret '${OCI_OPENROUTER_SECRET_NAME}' has no '${openrouter_key}' key." >&2
    return 1
  fi

  # Runtime auth: one Secret for both components. The profile reads these four
  # keys without `optional`, so a missing one is a CreateContainerConfigError,
  # and the app needs all of them for anonymous Easy: the HMAC secret (503
  # without it) and both Turnstile halves (verification cannot pass).
  local auth_secret="${OCI_AUTH_SECRET_NAME:-sre-simulator-auth}" auth_key
  if ! secret_exists_in_namespace "$ns" "$auth_secret"; then
    echo "Auth secret '${auth_secret}' was not found in namespace '${ns}'." >&2
    echo "Create it with make oci-secrets, then rerun." >&2
    return 1
  fi
  for auth_key in "${OCI_AUTH_REQUIRED_KEYS[@]}"; do
    if ! secret_has_key "$ns" "$auth_secret" "$auth_key"; then
      echo "Auth secret '${auth_secret}' has no '${auth_key}' key." >&2
      return 1
    fi
  done
  local auth_flags=(
    --set-string "frontend.auth.existingSecretName=$auth_secret"
    --set-string "backend.auth.existingSecretName=$auth_secret"
  )
  # GitHub login is optional, and off in the profile. Both OAuth keys turn it
  # on; one alone is a half-finished setup, so say so instead of guessing.
  local github_keys=0
  for auth_key in "${OCI_AUTH_GITHUB_KEYS[@]}"; do
    if secret_has_key "$ns" "$auth_secret" "$auth_key"; then
      github_keys=$((github_keys + 1))
    fi
  done
  case "$github_keys" in
    2)
      auth_flags+=(--set frontend.auth.githubOAuthEnabled=true)
      if secret_has_key "$ns" "$auth_secret" github-callback-url; then
        auth_flags+=(--set-string frontend.auth.githubCallbackUrlKey=github-callback-url)
      fi
      echo "GitHub login on: the OAuth app callback must be https://${DEPLOY_HOST}/api/auth/github/callback"
      ;;
    1)
      echo "Auth secret '${auth_secret}' holds only one of github-client-id / github-client-secret; add both or neither." >&2
      return 1
      ;;
    *)
      echo "GitHub login off: '${auth_secret}' has no OAuth keys, so only anonymous Easy is playable."
      ;;
  esac
  if secret_has_key "$ns" "$auth_secret" turnstile-expected-hostname; then
    auth_flags+=(--set-string backend.auth.turnstileExpectedHostnameKey=turnstile-expected-hostname)
  fi

  local ai_flags=(
    --set "ai.openrouter.credentials.existingSecretName=$OCI_OPENROUTER_SECRET_NAME"
    --set-string "ai.openrouter.credentials.key=$openrouter_key"
    --set-string "ai.openrouter.model=$OCI_OPENROUTER_MODEL"
  )
  local route_key var_name
  for route_key in chat command scenario probe; do
    var_name="OCI_OPENROUTER_MODEL_$(printf '%s' "$route_key" | tr '[:lower:]' '[:upper:]')"
    if [ -n "${!var_name:-}" ]; then
      ai_flags+=(--set-string "ai.openrouter.routeModels.${route_key}=${!var_name}")
    fi
  done

  # A private image needs its docker-registry Secret in this namespace. A
  # missing one is only a kubelet warning and then ImagePullBackOff, which helm
  # --wait reports as a timeout. The chart gives it to both Deployments.
  local pull_flags=()
  if [ -n "${OCI_IMAGE_PULL_SECRET:-}" ]; then
    if ! secret_exists_in_namespace "$ns" "$OCI_IMAGE_PULL_SECRET"; then
      echo "Image pull secret '${OCI_IMAGE_PULL_SECRET}' was not found in namespace '${ns}'." >&2
      echo "Create it as described in docs/operations/oci/README.md (Backend image from another registry), then rerun." >&2
      return 1
    fi
    if ! secret_has_key "$ns" "$OCI_IMAGE_PULL_SECRET" .dockerconfigjson; then
      echo "Image pull secret '${OCI_IMAGE_PULL_SECRET}' has no '.dockerconfigjson' key; it must be a docker-registry Secret." >&2
      return 1
    fi
    pull_flags=(--set-string "imagePullSecrets[0]=$OCI_IMAGE_PULL_SECRET")
  fi

  echo "Edge: ${OCI_EDGE}"
  values_file="$(write_oci_exposure_values)" || return 1

  # After every preflight above, so a refused deploy never shows the banner.
  oci_maintenance_begin "$ns"

  # Status captured in an `if` so a failed upgrade under the caller's `set -e`
  # still reaches the cleanup below.
  if helm upgrade --install "$E2E_RELEASE" ./helm/sre-simulator -n "$ns" \
      --kube-context "$OCI_KUBE_CONTEXT" \
      --values ./helm/sre-simulator/values.yaml \
      --values ./helm/sre-simulator/values-oci.yaml \
      ${edge_values[@]+"${edge_values[@]}"} \
      --values "$values_file" \
      --set-string ai.liveProbeToken="$probe_token" \
      --set "database.existingSecretName=$DB_SECRET_NAME" \
      --set-string "database.secretConnectionStringKey=$OCI_DB_SECRET_KEY" \
      "${ai_flags[@]}" \
      "${auth_flags[@]}" \
      ${pull_flags[@]+"${pull_flags[@]}"} \
      --wait --timeout 15m >/dev/null; then
    rc=0
  else
    rc=$?
  fi

  rm -f "$values_file"
  return "$rc"
}

# Usage: oci_public_probe <scheme> <host> <probe-token>
# The readiness probe through the public hostname. OCI_SKIP_PUBLIC_PROBE=1
# skips it for a deploy this machine cannot reach yet: a release switched to
# the direct edge while the NSG still admits only Cloudflare. The rollout wait
# before it has already confirmed both Deployments Ready in-cluster.
oci_public_probe() {
  require_oci_skip_public_probe || return 1
  if [ "${OCI_SKIP_PUBLIC_PROBE:-}" = 1 ]; then
    echo "Public probe skipped (OCI_SKIP_PUBLIC_PROBE=1); both Deployments are Ready in-cluster."
    echo "Once https://$2 is reachable from here, rerun make oci-refresh to probe it."
    return 0
  fi
  probe_readiness "$@" || return 1
  echo "Probe status: 200"
}

# Checked at the start of the deploy targets too, so a typo stops them before
# anything is deployed rather than after.
require_oci_skip_public_probe() {
  case "${OCI_SKIP_PUBLIC_PROBE:-}" in
    ''|0|1) ;;
    *)
      echo "OCI_SKIP_PUBLIC_PROBE must be 1 or empty, got '${OCI_SKIP_PUBLIC_PROBE}'." >&2
      return 1
      ;;
  esac
}

# --- maintenance banner ---------------------------------------------------
# A red banner on every page while a rollout runs: oci-deploy and oci-refresh
# switch it on just before helm upgrade and off once the rollout wait and the
# public probe pass. The state lives in the app database (one row with an
# expiry), written by the backend image's own script inside the backend pod,
# so no database credential leaves the cluster and every replica, old or new,
# reads the same answer.
#
#   OCI_MAINTENANCE_BANNER=0         roll out without the banner
#   OCI_MAINTENANCE_MINUTES          expiry, default the script's (15); the
#                                    banner clears itself after it even if the
#                                    deploy dies, so make it outlast a rollout
#   OCI_MAINTENANCE_MESSAGE          optional extra line under the default copy
#   OCI_MAINTENANCE_LEAD_SECONDS     wait after switching it on before helm
#                                    runs, default 45: one frontend poll plus
#                                    one backend cache lifetime, so open tabs
#                                    show it before any pod is replaced. The
#                                    timing contract is in
#                                    shared/types/maintenance.ts; a backend
#                                    test fails if this default drops below it
OCI_MAINTENANCE_SCRIPT=dist/backend/src/scripts/maintenance.js

# Checked at the start of the deploy targets, like OCI_SKIP_PUBLIC_PROBE.
require_oci_maintenance_settings() {
  case "${OCI_MAINTENANCE_BANNER:-1}" in
    0|1) ;;
    *)
      echo "OCI_MAINTENANCE_BANNER must be 0 or 1, got '${OCI_MAINTENANCE_BANNER}'." >&2
      return 1
      ;;
  esac
  if ! [[ "${OCI_MAINTENANCE_LEAD_SECONDS:-45}" =~ ^[0-9]+$ ]]; then
    echo "OCI_MAINTENANCE_LEAD_SECONDS must be a whole number of seconds, got '${OCI_MAINTENANCE_LEAD_SECONDS}'." >&2
    return 1
  fi
  if ! [[ "${OCI_MAINTENANCE_MINUTES:-15}" =~ ^[0-9]+$ ]]; then
    echo "OCI_MAINTENANCE_MINUTES must be a whole number of minutes, got '${OCI_MAINTENANCE_MINUTES}'." >&2
    return 1
  fi
}

# Usage: oci_maintenance <namespace> on [minutes] [message] | off | status
# Runs the script in the backend pod on the pinned context. Returns 2, after
# saying so, when the namespace has no backend Deployment yet; otherwise the
# script's own status (3: that backend predates the banner).
oci_maintenance() {
  local ns=$1 deploy="${E2E_RELEASE}-backend"
  shift
  if ! kubectl --context "$OCI_KUBE_CONTEXT" -n "$ns" get deployment "$deploy" >/dev/null 2>&1; then
    echo "No backend Deployment ${ns}/${deploy} yet: no maintenance banner to switch."
    return 2
  fi
  kubectl --context "$OCI_KUBE_CONTEXT" -n "$ns" exec "deployment/${deploy}" -c backend -- \
    node "$OCI_MAINTENANCE_SCRIPT" "$@"
}

# Usage: oci_maintenance_begin <namespace>
# Never fails the deploy: a banner that cannot be shown is no reason to hold a
# release back. The first rollout of a release that adds the banner lands here
# with a backend that has no script or table yet, and goes ahead without it.
oci_maintenance_begin() {
  local ns=$1 out rc=0
  OCI_MAINTENANCE_ON=0
  OCI_MAINTENANCE_UNTIL=""
  if [ "${OCI_MAINTENANCE_BANNER:-1}" = 0 ]; then
    echo "Maintenance banner skipped (OCI_MAINTENANCE_BANNER=0)."
    return 0
  fi
  out=$(oci_maintenance "$ns" on "${OCI_MAINTENANCE_MINUTES:-}" "${OCI_MAINTENANCE_MESSAGE:-}" 2>&1) || rc=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  case "$rc" in
    0)
      OCI_MAINTENANCE_ON=1
      OCI_MAINTENANCE_UNTIL=$(printf '%s\n' "$out" | sed -n 's/.* on until \([^ ]*\).*/\1/p')
      # Fires only while the banner is still on, i.e. when the deploy stops
      # before oci_maintenance_end; the shell's exit status is kept.
      trap oci_maintenance_left_on EXIT
      local lead="${OCI_MAINTENANCE_LEAD_SECONDS:-45}"
      if [ "$lead" -gt 0 ]; then
        echo "Waiting ${lead}s so open pages show the banner before pods roll."
        sleep "$lead"
      fi
      ;;
    2) ;;
    *) echo "Maintenance banner not switched on (exit ${rc}); deploying without it." >&2 ;;
  esac
  return 0
}

oci_maintenance_left_on() {
  [ "${OCI_MAINTENANCE_ON:-0}" = 1 ] || return 0
  echo "" >&2
  echo "The maintenance banner is still on; it clears itself at ${OCI_MAINTENANCE_UNTIL:-its expiry}." >&2
  echo "Once the site is healthy, clear it sooner with: make oci-maintenance-off" >&2
}

# Usage: oci_maintenance_end <namespace>
# After the rollout wait and the public probe. A failure here is reported, not
# fatal: the release is out, and the banner expires on its own.
oci_maintenance_end() {
  [ "${OCI_MAINTENANCE_ON:-0}" = 1 ] || return 0
  if oci_maintenance "$1" off; then
    OCI_MAINTENANCE_ON=0
    return 0
  fi
  oci_maintenance_left_on
  OCI_MAINTENANCE_ON=0
  return 0
}

# Usage: oci_resolve_a <host>
# Prints the host's IPv4 A records, one per line, following any CNAME. Uses
# dig when present and falls back to host, nslookup, then getent. Returns 2
# when none of them is installed, and 3 when dig cannot reach a resolver
# (dig exits 0 for NXDOMAIN, so only a failed query is nonzero; the fallbacks
# cannot tell the two apart and report both as no records).
oci_resolve_a() {
  local host=$1 answer ipv4='^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'
  if command -v dig >/dev/null 2>&1; then
    answer=$(dig +short A "$host" 2>/dev/null) || return 3
  elif command -v host >/dev/null 2>&1; then
    answer=$(host -t A "$host" 2>/dev/null | awk '/ has address / { print $NF }')
  elif command -v nslookup >/dev/null 2>&1; then
    # The resolver's own "Address:" line comes before the first "Name:".
    answer=$(nslookup -type=A "$host" 2>/dev/null \
      | awk '/^Name:/ { found = 1 } found && /^Address:/ { print $2 }')
  elif command -v getent >/dev/null 2>&1; then
    answer=$(getent ahostsv4 "$host" 2>/dev/null | awk '{ print $1 }')
  else
    echo "No DNS lookup tool found (dig, host, nslookup or getent)." >&2
    return 2
  fi
  # awk, not grep: no match is an empty answer, not a failure under pipefail.
  printf '%s\n' "$answer" | awk -v re="$ipv4" '$0 ~ re' | sort -u
}

# Usage: oci_dns_check [host] [expected-ip]
# Direct edge only. Compares the host's A records with the box's reserved
# public IP. Defaults: OCI_INGRESS_HOST, and OCI_PUBLIC_IP or the infra/oci
# public_ip output. Passes only when that one address is the whole answer.
oci_dns_check() {
  local host="${1:-${OCI_INGRESS_HOST:-}}" expected="${2:-${OCI_PUBLIC_IP:-}}"
  local resolved rc=0

  require_oci_edge || return 1
  if [ "$OCI_EDGE" != direct ]; then
    echo "DNS check skipped: the edge is cloudflare. A proxied record answers"
    echo "with Cloudflare's edge addresses, never the origin IP; check the"
    echo "record's origin in the Cloudflare dashboard. Pass OCI_EDGE=direct to"
    echo "check a direct-edge A record."
    return 0
  fi

  if [ -z "$host" ]; then
    echo "OCI_INGRESS_HOST is required (the public hostname to check)." >&2
    return 1
  fi
  if ! [[ "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then
    echo "OCI_INGRESS_HOST '${host}' is not a DNS hostname." >&2
    return 1
  fi
  if [ -z "$expected" ]; then
    # Through infra/oci's Makefile, not a bare `terraform output`: that
    # Makefile is what loads the R2 state-bucket credentials from
    # .oci-backend.env, and without them the remote state cannot be read.
    require_cli terraform || return 1
    if ! expected=$("${MAKE:-make}" -s --no-print-directory -C "${SCRIPT_DIR}/../infra/oci" \
          output-public-ip 2>/dev/null) \
        || [ -z "$expected" ]; then
      echo "Cannot read public_ip from the infra/oci Terraform state." >&2
      echo "Run make oci-infra-init first, or pass OCI_PUBLIC_IP=<address>." >&2
      return 1
    fi
  fi

  resolved=$(oci_resolve_a "$host") || rc=$?
  case "$rc" in
    0) ;;
    3)
      echo "DNS lookup for ${host} failed: dig could not reach a resolver." >&2
      return 1
      ;;
    *) return 1 ;;
  esac

  if [ "$resolved" = "$expected" ]; then
    echo "DNS OK: ${host} -> ${expected}"
    return 0
  fi

  if [ -z "$resolved" ]; then
    echo "DNS MISMATCH: ${host} has no A record; the box is at ${expected}." >&2
  else
    echo "DNS MISMATCH: ${host} resolves to ${resolved//$'\n'/, } but the box is at ${expected}." >&2
  fi
  echo "Update the A record for ${host} at your DNS provider so that ${expected}" >&2
  echo "is its only address, then rerun once the old record's TTL has expired." >&2
  return 1
}
