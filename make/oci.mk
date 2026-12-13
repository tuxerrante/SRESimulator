##@ OCI (single-node k3s on the free-tier box)

# OCI free-tier route (single-node k3s on an Always Free A1.Flex box).
# Deliberately parallel to the Azure route rather than a CLUSTER_FLAVOR of it:
# e2e-azure-route-up calls aoai_fetch_creds unconditionally and
# E2E_REQUIRED_VARS mandates the four AZURE_/AOAI_ names, none of which exists
# on this path. Every knob is OCI_-prefixed so it cannot collide with the
# wholesale-exported AKS_* block above.
OCI_NAMESPACE ?= sre-simulator
OCI_METADATA_FILE ?= data/oci-route.env
OCI_INGRESS_HOST ?=
# cloudflare (proxied DNS, Cloudflare-only NSG) or direct (A record straight
# at the box; adds values-oci-direct.yaml). See docs/operations/oci/README.md.
# Empty means cloudflare for oci-up, and the edge oci-up recorded in
# OCI_METADATA_FILE for oci-refresh.
OCI_EDGE ?=
# oci-dns-check reads the box address from the infra/oci Terraform state
# unless this is set.
OCI_PUBLIC_IP ?=
# 1 skips the public readiness probe at the end of oci-up / oci-refresh, for a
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

.PHONY: oci-secrets oci-up oci-refresh oci-down oci-dns-check oci-status tf-oci-bootstrap tf-oci-init \
        tf-oci-init-local tf-oci-validate tf-oci-fmt tf-oci-test tf-oci-plan tf-oci-plan-replace \
        tf-oci-apply tf-oci-destroy tf-oci-kubeconfig tf-oci-ssh tf-oci-output

# ──────────────────────────────────────────────
# OCI free-tier route (single-node k3s, GHCR release images, Traefik ingress)
# ──────────────────────────────────────────────
# On the OCI box there is no separate e2e namespace: OCI_NAMESPACE is the
# production namespace, so oci-down borrows prod-down's confirmation token
# rather than e2e-azure-route-down's "refuse if it equals PROD_NAMESPACE".
oci-secrets: ## Create the Secrets oci-up needs, prompting for values (OCI_SECRETS_REPLACE=<name> replaces one)
	@bash scripts/oci-secrets.sh

oci-up: ## Deploy released GHCR images to the OCI k3s box and print the public URL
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
		echo "OCI namespace '$$NS' does not exist. Run 'make oci-up' to create it."; \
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
# OCI free-tier infrastructure (delegates to infra/oci/Makefile)
#
# A separate Terraform root, not a flavor of the Azure one: different
# providers, different state, different lifecycle.
# ──────────────────────────────────────────────
tf-oci-bootstrap: ## Create the OCI Object Storage bucket for Terraform state (one-time)
	$(MAKE) -C infra/oci tf-oci-bootstrap

tf-oci-init: ## Terraform init for the OCI root (see infra/oci/Makefile)
	$(MAKE) -C infra/oci tf-oci-init

tf-oci-init-local: ## Terraform init for the OCI root without remote backend
	$(MAKE) -C infra/oci tf-oci-init-local

tf-oci-validate: ## Validate the OCI Terraform configuration
	$(MAKE) -C infra/oci tf-oci-validate

tf-oci-fmt: ## Format the OCI Terraform files
	$(MAKE) -C infra/oci tf-oci-fmt

tf-oci-test: ## Run OCI Terraform unit tests (no credentials needed)
	$(MAKE) -C infra/oci tf-oci-test

tf-oci-plan: ## Terraform plan for the OCI free-tier box
	$(MAKE) -C infra/oci tf-oci-plan

tf-oci-plan-replace: ## Terraform plan that rebuilds the OCI box (wipes the cluster)
	$(MAKE) -C infra/oci tf-oci-plan-replace

# infra/oci/Makefile refuses these two goals together, but each wrapper above
# starts its own sub-make with one goal, so the refusal has to be repeated
# here: otherwise the second plan overwrites the first one's tfplan (or, under
# -j, both write it at once).
ifneq ($(filter tf-oci-plan,$(MAKECMDGOALS)),)
ifneq ($(filter tf-oci-plan-replace,$(MAKECMDGOALS)),)
$(error tf-oci-plan and tf-oci-plan-replace each write tfplan; run one of them)
endif
endif

tf-oci-apply: ## Terraform apply for the OCI free-tier box
	$(MAKE) -C infra/oci tf-oci-apply

tf-oci-destroy: ## Terraform destroy for the OCI free-tier box
	$(MAKE) -C infra/oci tf-oci-destroy

tf-oci-kubeconfig: ## Fetch a kubeconfig for the OCI box (via SSH tunnel)
	$(MAKE) -C infra/oci tf-oci-kubeconfig

tf-oci-ssh: ## SSH into the OCI free-tier box
	$(MAKE) -C infra/oci tf-oci-ssh

tf-oci-output: ## Show all OCI Terraform outputs
	$(MAKE) -C infra/oci tf-oci-output
