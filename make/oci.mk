##@ OCI (single-node k3s on the free-tier box)

# Single-node k3s on an Always Free A1.Flex box, GHCR release images, Traefik
# ingress. Deliberately parallel to the Azure targets rather than a
# CLUSTER_FLAVOR of them: azure-e2e-up calls aoai_fetch_creds unconditionally
# and E2E_REQUIRED_VARS mandates the four AZURE_/AOAI_ names, none of which
# exists on this path. Every knob is OCI_-prefixed so it cannot collide with
# the wholesale-exported AKS_* block in make/azure.mk.

# Optional, gitignored home for the OCI deploy inputs below, so they need not
# live in backend/.env.local beside the backend's own dev settings: copy
# .env.oci.example to .env.oci. It holds names, hosts and model ids; secret
# values stay in the cluster's Secrets.
#
# Read as KEY=VALUE data, never as makefile text, and only the keys in
# OCI_ENV_VARS (make/common.mk). Read only when a goal in OCI_ENV_GOALS runs,
# so a typo in it never blocks oci-infra-*, and bound to those goals alone as
# target-specific variables, so `make azure-prod-deploy oci-status` still
# hands azure-prod-deploy its own DB_SECRET_NAME. Precedence: command line,
# environment, .env.oci, backend/.env.local, the defaults below.
OCI_ENV_FILE ?= .env.oci
override OCI_OBSERVABILITY_GOALS := oci-observability-secret oci-observability-deploy \
  oci-observability-template oci-observability-status oci-observability-down
override OCI_BACKUP_GOALS := oci-backup-secret oci-backup-deploy oci-backup-template oci-backup-run \
  oci-backup-status oci-backup-restore-drill
override OCI_USAGE_EXPORTER_GOALS := oci-usage-exporter-secret oci-usage-exporter-deploy \
  oci-usage-exporter-template oci-usage-exporter-status oci-usage-exporter-down
override OCI_ENV_GOALS := oci-secrets oci-deploy oci-refresh oci-down oci-dns-check oci-status \
  oci-maintenance-on oci-maintenance-off $(OCI_OBSERVABILITY_GOALS) $(OCI_BACKUP_GOALS) \
  $(OCI_USAGE_EXPORTER_GOALS)
# `\#` stays a backslash inside a function call from GNU make 4.3 on, and `#`
# starts a comment there before it; a variable holding `#` works in both.
override OCI_HASH := \#
override OCI_EMPTY :=
override OCI_SPACE := $(OCI_EMPTY) $(OCI_EMPTY)
override OCI_ENV_LINE := ^[[:blank:]]*(export[[:blank:]]+)?($(subst $(OCI_SPACE),|,$(strip $(OCI_ENV_VARS))))[[:blank:]]*=[[:blank:]]*([A-Za-z0-9._:/@+-]*)[[:blank:]]*($(OCI_HASH).*)?$$

# $(1) is a key name, never a value: the generated assignment calls for the
# value, so nothing read from the file is parsed as makefile text. Keys the
# environment or the command line set are left alone: they are bound below or
# already beat any binding.
define oci_env_bind
ifneq ($$(word 2,$$(filter $(1)=%,$$(OCI_ENV_PAIRS))),)
$$(error $(1) is set more than once in $$(OCI_ENV_FILE))
endif
ifeq ($$(filter $(1),$$(OCI_ENV_FROM_ENV)),)
ifneq ($$(filter undefined file,$$(origin $(1))),)
$$(OCI_ENV_GOALS): $(1) := $$(patsubst $(1)=%,%,$$(filter $(1)=%,$$(OCI_ENV_PAIRS)))
endif
endif
endef

ifneq ($(filter $(OCI_ENV_GOALS),$(MAKECMDGOALS)),)
# Every key the environment set gets its own value back for these goals,
# whether or not .env.oci names it: backend/.env.local's include may have
# replaced it globally.
$(foreach v,$(OCI_ENV_FROM_ENV),$(eval $$(OCI_ENV_GOALS): $(v) := $$(OCI_ENV_SAVED_$(v))))
ifneq ($(wildcard $(OCI_ENV_FILE)),)
override OCI_ENV_BAD := $(shell tr -d '\r' < $(OCI_ENV_FILE) | \
  grep -n -E -v -e '^[[:blank:]]*($(OCI_HASH)|$$)' -e '$(OCI_ENV_LINE)' | cut -d: -f1 | tr '\n' ' ')
ifneq ($(strip $(OCI_ENV_BAD)),)
$(error $(OCI_ENV_FILE) line(s) $(strip $(OCI_ENV_BAD)): expected KEY=VALUE with a key from .env.oci.example and a value of letters, digits and ._:/@+-)
endif
override OCI_ENV_PAIRS := $(shell tr -d '\r' < $(OCI_ENV_FILE) | sed -n -E 's/$(OCI_ENV_LINE)/\2=\3/p')
$(foreach kv,$(filter-out %=,$(OCI_ENV_PAIRS)),$(eval $(call oci_env_bind,$(firstword $(subst =, ,$(kv))))))
endif
endif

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
# Backend image from another repository (full name, no tag; TAG applies to both
# images), and the docker-registry Secret in OCI_NAMESPACE that pulls it when it
# is private. Empty means the released image and no pull secret.
OCI_BACKEND_IMAGE_REPOSITORY ?=
OCI_IMAGE_PULL_SECRET ?=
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
# Recursive (=), so a recipe reads it with the per-goal .env.oci values.
OCI_MISSING_VARS = $(strip \
  $(if $(strip $(OCI_INGRESS_HOST)),,OCI_INGRESS_HOST) \
  $(if $(strip $(DB_SECRET_NAME)),,DB_SECRET_NAME) \
  $(if $(strip $(OCI_OPENROUTER_SECRET_NAME)),,OCI_OPENROUTER_SECRET_NAME) \
  $(if $(strip $(OCI_OPENROUTER_MODEL)),,OCI_OPENROUTER_MODEL))

# Grafana Cloud endpoints for oci-observability-deploy: the stack's Prometheus
# remote-write and Loki push URLs and their numeric instance IDs. Not secret,
# but specific to the owner's account, so they live in .env.oci, not here.
OCI_GRAFANA_PROM_URL ?=
OCI_GRAFANA_PROM_USER ?=
OCI_GRAFANA_LOKI_URL ?=
OCI_GRAFANA_LOKI_USER ?=

# Nightly Neon dump to Cloudflare R2 (oci-backup-*). Not secret, but specific
# to the owner's accounts, so they live in .env.oci; scripts/oci-backup.sh
# checks each one. The R2 key pair is not among them: oci-backup-secret reads
# it from stdin, and the drill reads its own from 1Password.
OCI_BACKUP_R2_ACCOUNT_ID ?=
OCI_BACKUP_R2_BUCKET ?=
OCI_BACKUP_R2_ENDPOINT ?=
OCI_BACKUP_AGE_RECIPIENT ?=
OCI_BACKUP_OP_AGE_KEY ?=
OCI_BACKUP_OP_R2_READ_ITEM ?=

# Usage exporter input for oci-usage-exporter-deploy: the GitHub account whose
# Actions billing usage is read. Not secret; empty leaves that source off.
OCI_USAGE_GITHUB_USER ?=

# Maintenance banner around oci-deploy / oci-refresh; see scripts/oci-deploy.sh.
# Empty means the defaults there: on, 15 minutes, a 45-second lead.
OCI_MAINTENANCE_BANNER ?=
OCI_MAINTENANCE_MINUTES ?=
OCI_MAINTENANCE_MESSAGE ?=
OCI_MAINTENANCE_LEAD_SECONDS ?=

export OCI_EDGE OCI_INGRESS_HOST OCI_PUBLIC_IP OCI_SKIP_PUBLIC_PROBE OCI_SECRETS_REPLACE
export OCI_MAINTENANCE_BANNER OCI_MAINTENANCE_MINUTES OCI_MAINTENANCE_MESSAGE OCI_MAINTENANCE_LEAD_SECONDS
export OCI_BACKUP_R2_ACCOUNT_ID OCI_BACKUP_R2_BUCKET OCI_BACKUP_R2_ENDPOINT OCI_BACKUP_AGE_RECIPIENT \
  OCI_BACKUP_OP_AGE_KEY OCI_BACKUP_OP_R2_READ_ITEM
export OCI_NAMESPACE OCI_INGRESS_HOST OCI_IMAGE_REGISTRY OCI_IMAGE_OWNER OCI_BACKEND_IMAGE_REPOSITORY OCI_IMAGE_PULL_SECRET \
  OCI_REQUIRED_PLATFORM OCI_KUBE_API_SERVER OCI_KUBE_CONTEXT
export OCI_GRAFANA_PROM_URL OCI_GRAFANA_PROM_USER OCI_GRAFANA_LOKI_URL OCI_GRAFANA_LOKI_USER
export OCI_USAGE_GITHUB_USER
export OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_SECRET_KEY OCI_OPENROUTER_MODEL OCI_AUTH_SECRET_NAME OCI_OPENROUTER_MODEL_CHAT OCI_OPENROUTER_MODEL_COMMAND OCI_OPENROUTER_MODEL_SCENARIO OCI_OPENROUTER_MODEL_PROBE

.PHONY: oci-secrets oci-deploy oci-refresh oci-down oci-dns-check oci-status oci-maintenance-on \
        oci-maintenance-off $(OCI_OBSERVABILITY_GOALS) $(OCI_BACKUP_GOALS) $(OCI_USAGE_EXPORTER_GOALS) \
        oci-infra-init oci-infra-reinit oci-infra-plan oci-infra-rebuild oci-infra-apply oci-infra-destroy \
        oci-infra-state-backup oci-infra-migrate-state oci-infra-lock-probe \
        oci-infra-output oci-ssh oci-kubeconfig

# On the OCI box there is no separate e2e namespace: OCI_NAMESPACE is the
# production namespace, so oci-down borrows azure-prod-down's confirmation token
# rather than azure-e2e-down's "refuse if it equals PROD_NAMESPACE".
oci-secrets: ## Create the Secrets oci-deploy needs, prompting for values (OCI_SECRETS_REPLACE=<name> replaces one)
	@bash scripts/oci-secrets.sh

oci-deploy: ## Deploy released GHCR images to the OCI k3s box and print the public URL (OCI_BACKEND_IMAGE_REPOSITORY= for another backend image)
	@set -eo pipefail; \
	if [ -n "$(OCI_MISSING_VARS)" ]; then \
		echo "Missing required env vars: $(OCI_MISSING_VARS)"; \
		echo "Export: $(OCI_REQUIRED_VARS) (or set them in $(OCI_ENV_FILE) or $(E2E_ENV_FILE))."; \
		exit 1; \
	fi; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	require_oci_edge; require_oci_image_settings; require_oci_skip_public_probe; require_oci_maintenance_settings; \
	NS="$(OCI_NAMESPACE)"; \
	TAG="$${TAG:-$(OCI_IMAGE_TAG)}"; \
	PROBE_TOKEN="$$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"; \
	echo "Using namespace: $$NS"; \
	cluster_login; \
	print_cluster_login_summary; \
	oci_guard_backend_repository "$$NS" "$(OCI_METADATA_FILE)"; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	mkdir -p "$$(dirname "$(OCI_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nEDGE=%s\nBACKEND_IMAGE_REPOSITORY=%s\nCLUSTER_FLAVOR=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$$OCI_EDGE" "$$(oci_image_repository backend)" "oci" > "$(OCI_METADATA_FILE)"; \
	oci_public_probe "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	oci_maintenance_end "$$NS"; \
	echo "OCI deployment is ready."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Metadata saved to $(OCI_METADATA_FILE)"

oci-refresh: ## Redeploy the OCI namespace at TAG=... (defaults to the recorded tag)
	@set -eo pipefail; \
	if [ -n "$(OCI_MISSING_VARS)" ]; then \
		echo "Missing required env vars: $(OCI_MISSING_VARS)"; \
		echo "Export: $(OCI_REQUIRED_VARS) (or set them in $(OCI_ENV_FILE) or $(E2E_ENV_FILE))."; \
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
	require_oci_edge; require_oci_image_settings; require_oci_skip_public_probe; require_oci_maintenance_settings; \
	TAG="$${TAG:-$${RECORDED_TAG:-$(OCI_IMAGE_TAG)}}"; \
	PROBE_TOKEN="$$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"; \
	echo "Refreshing namespace $$NS at tag $$TAG (edge $$OCI_EDGE)"; \
	cluster_login; \
	oci_guard_backend_repository "$$NS" "$(OCI_METADATA_FILE)"; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	mkdir -p "$$(dirname "$(OCI_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nEDGE=%s\nBACKEND_IMAGE_REPOSITORY=%s\nCLUSTER_FLAVOR=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$$OCI_EDGE" "$$(oci_image_repository backend)" "oci" > "$(OCI_METADATA_FILE)"; \
	oci_public_probe "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	oci_maintenance_end "$$NS"; \
	echo "OCI deployment refreshed."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Metadata saved to $(OCI_METADATA_FILE)"

# MINUTES and MESSAGE reach the script as arguments, never as recipe or shell
# text, so a message may hold quotes; the script refuses anything but one
# printable line of up to 200 characters. make expands `$` in a command-line
# value, so a message with `$` goes through the environment instead:
# MESSAGE='...' make oci-maintenance-on.
oci-maintenance-on: ## Show the red maintenance banner now (MINUTES=15 MESSAGE='...'); it clears itself after MINUTES
	@set -eo pipefail; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	cluster_login; \
	oci_maintenance "$(OCI_NAMESPACE)" on "$${MINUTES:-}" "$${MESSAGE:-}"

oci-maintenance-off: ## Hide the maintenance banner now
	@set -eo pipefail; \
	export CLUSTER_FLAVOR=oci; \
	. scripts/select-deploy.sh; \
	cluster_login; \
	oci_maintenance "$(OCI_NAMESPACE)" off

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

oci-status: ## Show OCI namespace status (pods, images, ingress, Traefik middlewares)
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
	echo "Deployments and images:"; \
	"$$KUBE_CLI" -n "$$NS" get deployments -o wide 2>/dev/null || echo "  (no deployments)"; \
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
# Observability: grafana/k8s-monitoring ships k3s metrics and pod logs to
# Grafana Cloud. scripts/oci-observability.sh does the work; the steps are in
# docs/operations/oci/README.md, step 8.
# ──────────────────────────────────────────────
oci-observability-secret: ## Store the Grafana Cloud write token from stdin (op read ... | make oci-observability-secret)
	@bash scripts/oci-observability.sh secret

oci-observability-deploy: ## Install or upgrade k8s-monitoring with the endpoints from .env.oci
	@bash scripts/oci-observability.sh deploy

oci-observability-template: ## Render k8s-monitoring locally (no cluster), to read or diff before a deploy
	@bash scripts/oci-observability.sh template

oci-observability-status: ## Show the k8s-monitoring release, its pods and the token Secret's key names
	@bash scripts/oci-observability.sh status

oci-observability-down: ## Uninstall k8s-monitoring (REQUIRES CONFIRMATION – type the release name)
	@bash scripts/oci-observability.sh down

# ──────────────────────────────────────────────
# Backups: a nightly CronJob dumps the Neon database, encrypts it with age
# and uploads it to Cloudflare R2. scripts/oci-backup.sh does the work; the
# steps are in docs/operations/oci/README.md, step 9.
# ──────────────────────────────────────────────
oci-backup-secret: ## Store the R2 key pair from stdin, ID then secret ({ op read ...; op read ...; } | make oci-backup-secret)
	@bash scripts/oci-backup.sh secret

oci-backup-deploy: ## Apply the nightly Neon-to-R2 backup CronJob with the inputs from .env.oci
	@bash scripts/oci-backup.sh deploy

oci-backup-template: ## Render the backup CronJob locally (no cluster), to read or diff before a deploy
	@bash scripts/oci-backup.sh template

oci-backup-run: ## Run one backup now, as a Job from the CronJob, and print its log
	@bash scripts/oci-backup.sh run

oci-backup-status: ## Show the backup CronJob, its last success, recent Jobs and the R2 Secret's key names
	@bash scripts/oci-backup.sh status

oci-backup-restore-drill: ## Restore the latest dump into a throwaway local Postgres and time it (never production)
	@bash scripts/oci-backup.sh restore-drill

# ──────────────────────────────────────────────
# Usage exporter: GitHub Actions and OpenRouter usage as metrics that Alloy
# ships to Grafana Cloud. scripts/oci-usage-exporter.sh does the work; the
# steps are in docs/operations/oci/README.md, step 10.
# ──────────────────────────────────────────────
oci-usage-exporter-secret: ## Store the usage exporter's GitHub token from stdin (op read ... | make oci-usage-exporter-secret)
	@bash scripts/oci-usage-exporter.sh secret

oci-usage-exporter-deploy: ## Install or upgrade the usage exporter in OCI_NAMESPACE
	@bash scripts/oci-usage-exporter.sh deploy

oci-usage-exporter-template: ## Render the usage exporter locally (no cluster)
	@bash scripts/oci-usage-exporter.sh template

oci-usage-exporter-status: ## Show the usage exporter release, pod, its sources' Secret key names and last polls
	@bash scripts/oci-usage-exporter.sh status

oci-usage-exporter-down: ## Uninstall the usage exporter (REQUIRES CONFIRMATION – type the release name)
	@bash scripts/oci-usage-exporter.sh down

# ──────────────────────────────────────────────
# Terraform root infra/oci: a separate root from the Azure one, with its own
# providers, state and lifecycle. Each target runs the same-named short goal
# of infra/oci/Makefile (`make -C infra/oci help`), which holds the
# OWNER_ALIAS, CONFIRM_* and state-key guards.
# ──────────────────────────────────────────────
oci-infra-init: ## Terraform init against the R2 state bucket (OWNER_ALIAS=...)
oci-infra-reinit: ## Re-point this checkout at the bucket in the env file, copying no state (OWNER_ALIAS=...)
oci-infra-plan: ## Terraform plan for the box (OWNER_ALIAS=...)
oci-infra-rebuild: ## Terraform plan that replaces the box and wipes the cluster; then oci-infra-apply
oci-infra-apply: ## Apply the saved plan (OWNER_ALIAS=... CONFIRM_APPLY=...)
oci-infra-destroy: ## Destroy the box and its network (OWNER_ALIAS=... CONFIRM_DESTROY=...)
oci-infra-state-backup: ## Copy the current state to infra/oci/.state-backups/ (OWNER_ALIAS=...)
oci-infra-migrate-state: ## One-time: copy the state from the old OCI bucket to R2 and plan (OWNER_ALIAS=...)
oci-infra-lock-probe: ## Check the state bucket honours If-None-Match, which state locking needs
oci-infra-output: ## Show all OCI Terraform outputs
oci-ssh: ## SSH into the box
oci-kubeconfig: ## Fetch a kubeconfig that reaches the API through an SSH tunnel

$(addprefix oci-infra-,init reinit plan rebuild apply destroy state-backup migrate-state lock-probe output): oci-infra-%:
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

# ──────────────────────────────────────────────
# Read-only AIOps identity (infra/oci, aiops_reader_enabled). Signs only as
# the reader profile and refuses DEFAULT; every input reaches the script
# through the environment, never through recipe text. See
# infra/oci/README.md, "AIOps read-only identity".
# ──────────────────────────────────────────────
.PHONY: oci-aiops-reader-check
oci-aiops-reader-check: ## Check the AIOps reader profile: reads allowed, state object, secrets and console history refused (OCI_AIOPS_USER_OCID= OCI_AIOPS_COMPARTMENT_OCID= OCI_STATE_BUCKET= OWNER_ALIAS=)
	@bash scripts/oci-aiops-reader-check.sh
