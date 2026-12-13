##@ OCI (single-node k3s on the free-tier box)

# Single-node k3s on an Always Free A1.Flex box, GHCR release images, Traefik
# ingress. Deliberately parallel to the Azure targets rather than a
# CLUSTER_FLAVOR of them: azure-e2e-up calls aoai_fetch_creds unconditionally
# and E2E_REQUIRED_VARS mandates the four AZURE_/AOAI_ names, none of which
# exists on this path. Every knob is OCI_-prefixed so it cannot collide with
# the wholesale-exported AKS_* block in make/azure.mk.
OCI_NAMESPACE ?= sre-simulator
OCI_METADATA_FILE ?= data/oci-route.env
OCI_INGRESS_HOST ?=
# cloudflare (proxied DNS, Cloudflare-only NSG) or direct (A record straight
# at the box; adds values-oci-direct.yaml). See docs/operations/oci/README.md.
# Empty means cloudflare for oci-deploy, and the edge oci-deploy recorded in
# OCI_METADATA_FILE for oci-refresh.
OCI_EDGE ?=
# oci-dns-check reads the box address from the infra/oci Terraform state
# unless this is set.
OCI_PUBLIC_IP ?=
# 1 skips the public readiness probe at the end of oci-deploy / oci-refresh, for a
# deploy whose hostname this machine cannot reach yet (switching a release to
# the direct edge before the NSG opens). The rollout wait still runs.
OCI_SKIP_PUBLIC_PROBE ?=
OCI_IMAGE_TAG ?= latest
OCI_IMAGE_REGISTRY ?= ghcr.io
OCI_IMAGE_OWNER ?= tuxerrante
OCI_REQUIRED_PLATFORM ?= linux/arm64
OCI_OPENROUTER_SECRET_NAME ?=
OCI_OPENROUTER_SECRET_KEY ?= api-key
OCI_OPENROUTER_MODEL ?=
OCI_AUTH_SECRET_NAME ?= sre-simulator-auth
# Secret names (space or comma separated) that oci-secrets replaces instead of
# skipping when they already exist.
OCI_SECRETS_REPLACE ?=
OCI_KUBE_API_SERVER ?= https://127.0.0.1:6443
OCI_KUBE_CONTEXT ?= sre-simulator-oci
OCI_OPENROUTER_MODEL_CHAT ?=
OCI_OPENROUTER_MODEL_COMMAND ?=
OCI_OPENROUTER_MODEL_SCENARIO ?=
OCI_OPENROUTER_MODEL_PROBE ?=
OCI_REQUIRED_VARS := OCI_INGRESS_HOST DB_SECRET_NAME OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_MODEL
OCI_MISSING_VARS := $(strip \
  $(if $(strip $(OCI_INGRESS_HOST)),,OCI_INGRESS_HOST) \
  $(if $(strip $(DB_SECRET_NAME)),,DB_SECRET_NAME) \
  $(if $(strip $(OCI_OPENROUTER_SECRET_NAME)),,OCI_OPENROUTER_SECRET_NAME) \
  $(if $(strip $(OCI_OPENROUTER_MODEL)),,OCI_OPENROUTER_MODEL))

export OCI_EDGE OCI_INGRESS_HOST OCI_PUBLIC_IP OCI_SKIP_PUBLIC_PROBE OCI_SECRETS_REPLACE
export OCI_NAMESPACE OCI_INGRESS_HOST OCI_IMAGE_REGISTRY OCI_IMAGE_OWNER OCI_REQUIRED_PLATFORM OCI_KUBE_API_SERVER OCI_KUBE_CONTEXT
export OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_SECRET_KEY OCI_OPENROUTER_MODEL OCI_AUTH_SECRET_NAME OCI_OPENROUTER_MODEL_CHAT OCI_OPENROUTER_MODEL_COMMAND OCI_OPENROUTER_MODEL_SCENARIO OCI_OPENROUTER_MODEL_PROBE

.PHONY: oci-secrets oci-deploy oci-refresh oci-down oci-dns-check oci-status oci-infra-bootstrap \
        oci-infra-init oci-infra-plan oci-infra-rebuild oci-infra-apply oci-infra-destroy \
        oci-infra-output oci-ssh oci-kubeconfig

# On the OCI box there is no separate e2e namespace: OCI_NAMESPACE is the
# production namespace, so oci-down borrows azure-prod-down's confirmation token
# rather than azure-e2e-down's "refuse if it equals PROD_NAMESPACE".
oci-secrets: ## Create the Secrets oci-deploy needs, prompting for values (OCI_SECRETS_REPLACE=<name> replaces one)
	@bash scripts/oci-secrets.sh

oci-deploy: ## Deploy released GHCR images to the OCI k3s box and print the public URL
	@set -eo pipefail; \
	if [ -n "$(OCI_MISSING_VARS)" ]; then \
		echo "Missing required env vars: $(OCI_MISSING_VARS)"; \
		echo "Export: $(OCI_REQUIRED_VARS) (or set them in $(E2E_ENV_FILE))."; \
		exit 1; \
	fi; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	require_oci_edge; require_oci_skip_public_probe; \
	NS="$(OCI_NAMESPACE)"; \
	TAG="$${TAG:-$(OCI_IMAGE_TAG)}"; \
	PROBE_TOKEN="$$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"; \
	echo "Using namespace: $$NS"; \
	cluster_login; \
	print_cluster_login_summary; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	mkdir -p "$$(dirname "$(OCI_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nEDGE=%s\nCLUSTER_FLAVOR=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$$OCI_EDGE" "oci" > "$(OCI_METADATA_FILE)"; \
	oci_public_probe "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	echo "OCI deployment is ready."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Metadata saved to $(OCI_METADATA_FILE)"

oci-refresh: ## Redeploy the OCI namespace at TAG=... (defaults to the recorded tag)
	@set -eo pipefail; \
	if [ -n "$(OCI_MISSING_VARS)" ]; then \
		echo "Missing required env vars: $(OCI_MISSING_VARS)"; \
		echo "Export: $(OCI_REQUIRED_VARS) (or set them in $(E2E_ENV_FILE))."; \
		exit 1; \
	fi; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	NS="$(OCI_NAMESPACE)"; \
	RECORDED_TAG=""; \
	RECORDED_EDGE=""; \
	if [ -f "$(OCI_METADATA_FILE)" ]; then \
		RECORDED_TAG="$$(sed -n 's/^TAG=//p' "$(OCI_METADATA_FILE)")"; \
		RECORDED_EDGE="$$(sed -n 's/^EDGE=//p' "$(OCI_METADATA_FILE)")"; \
	fi; \
	$(if $(strip $(OCI_EDGE)),,OCI_EDGE="$${RECORDED_EDGE:-cloudflare}";) \
	require_oci_edge; require_oci_skip_public_probe; \
	TAG="$${TAG:-$${RECORDED_TAG:-$(OCI_IMAGE_TAG)}}"; \
	PROBE_TOKEN="$$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"; \
	echo "Refreshing namespace $$NS at tag $$TAG (edge $$OCI_EDGE)"; \
	cluster_login; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	mkdir -p "$$(dirname "$(OCI_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nEDGE=%s\nCLUSTER_FLAVOR=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$$OCI_EDGE" "oci" > "$(OCI_METADATA_FILE)"; \
	oci_public_probe "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	echo "OCI deployment refreshed."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Metadata saved to $(OCI_METADATA_FILE)"

oci-down: ## Delete the OCI namespace (REQUIRES CONFIRMATION – type namespace name)
	@set -e; \
	NS="$(OCI_NAMESPACE)"; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	cluster_login; \
	print_cluster_login_summary; \
	echo ""; \
	echo "╔═══════════════════════════════════════════════════════╗"; \
	echo "║  WARNING: this namespace is the live deployment on    ║"; \
	echo "║  the OCI box, not a temporary e2e namespace.          ║"; \
	echo "║                                                       ║"; \
	echo "║  All resources in it are destroyed. Neon Postgres     ║"; \
	echo "║  and OpenRouter are external and are NOT affected.    ║"; \
	echo "╚═══════════════════════════════════════════════════════╝"; \
	echo ""; \
	printf "Type the namespace name to confirm deletion: "; \
	read CONFIRM; \
	if [ "$$CONFIRM" != "$$NS" ]; then \
		echo "Confirmation failed. Expected '$$NS', got '$$CONFIRM'."; \
		exit 1; \
	fi; \
	echo "Deleting namespace $$NS"; \
	"$$KUBE_CLI" delete namespace "$$NS" --wait=false >/dev/null; \
	if ! "$$KUBE_CLI" wait --for=delete "namespace/$$NS" --timeout=10m >/dev/null; then \
		echo "Namespace $$NS is still terminating after 10 minutes (a finalizer, often a PVC)."; \
		echo "Check: kubectl get namespace $$NS -o yaml. Metadata kept at $(OCI_METADATA_FILE)."; \
		exit 1; \
	fi; \
	if [ -f "$(OCI_METADATA_FILE)" ]; then rm -f "$(OCI_METADATA_FILE)"; fi; \
	echo "OCI namespace removed. Neon and OpenRouter resources remain intact."

oci-dns-check: ## Direct edge only: check that OCI_INGRESS_HOST's A record is the OCI box's public IP
	@set -eo pipefail; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	RECORDED_EDGE=""; \
	if [ -f "$(OCI_METADATA_FILE)" ]; then \
		RECORDED_EDGE="$$(sed -n 's/^EDGE=//p' "$(OCI_METADATA_FILE)")"; \
	fi; \
	$(if $(strip $(OCI_EDGE)),,OCI_EDGE="$${RECORDED_EDGE:-cloudflare}";) \
	require_oci_edge; \
	oci_dns_check

oci-status: ## Show OCI namespace status (pods, ingress, Traefik middlewares)
	@set -e; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	NS="$(OCI_NAMESPACE)"; \
	cluster_login; \
	if ! "$$KUBE_CLI" get namespace "$$NS" >/dev/null 2>&1; then \
		echo "OCI namespace '$$NS' does not exist. Run 'make oci-deploy' to create it."; \
		exit 0; \
	fi; \
	echo "Namespace: $$NS"; \
	echo "Cluster flavor: oci"; \
	echo ""; \
	echo "Pods:"; \
	"$$KUBE_CLI" -n "$$NS" get pods -o wide 2>/dev/null || echo "  (no pods)"; \
	echo ""; \
	echo "Ingress:"; \
	"$$KUBE_CLI" -n "$$NS" get ingress 2>/dev/null || echo "  (no ingress)"; \
	echo ""; \
	echo "Traefik middlewares:"; \
	"$$KUBE_CLI" -n "$$NS" get middlewares.traefik.io 2>/dev/null || echo "  (none)"; \
	echo ""; \
	if [ -f "$(OCI_METADATA_FILE)" ]; then \
		echo "Last recorded deployment ($(OCI_METADATA_FILE)):"; \
		cat "$(OCI_METADATA_FILE)"; \
	else \
		echo "No deployment metadata at $(OCI_METADATA_FILE)."; \
	fi

# ──────────────────────────────────────────────
# Terraform root infra/oci: a separate root from the Azure one, with its own
# providers, state and lifecycle. Each target runs the same-named short goal
# of infra/oci/Makefile (`make -C infra/oci help`), which holds the
# OWNER_ALIAS, CONFIRM_* and state-key guards.
# ──────────────────────────────────────────────
oci-infra-bootstrap: ## One-time: create the Object Storage bucket for Terraform state
oci-infra-init: ## Terraform init against the Object Storage backend (OWNER_ALIAS=...)
oci-infra-plan: ## Terraform plan for the box (OWNER_ALIAS=...)
oci-infra-rebuild: ## Terraform plan that replaces the box and wipes the cluster; then oci-infra-apply
oci-infra-apply: ## Apply the saved plan (OWNER_ALIAS=... CONFIRM_APPLY=...)
oci-infra-destroy: ## Destroy the box and its network (OWNER_ALIAS=... CONFIRM_DESTROY=...)
oci-infra-output: ## Show all OCI Terraform outputs
oci-ssh: ## SSH into the box
oci-kubeconfig: ## Fetch a kubeconfig that reaches the API through an SSH tunnel

$(addprefix oci-infra-,bootstrap init plan rebuild apply destroy output): oci-infra-%:
	$(MAKE) -C infra/oci $*

oci-ssh oci-kubeconfig: oci-%:
	$(MAKE) -C infra/oci $*

# infra/oci/Makefile refuses plan and rebuild together, but each target above
# starts its own sub-make with one goal, so the refusal is repeated here:
# otherwise the second plan overwrites the first one's tfplan (or, under -j,
# both write it at once).
ifneq ($(filter oci-infra-plan,$(MAKECMDGOALS)),)
ifneq ($(filter oci-infra-rebuild,$(MAKECMDGOALS)),)
$(error oci-infra-plan and oci-infra-rebuild each write tfplan; run one of them)
endif
endif
