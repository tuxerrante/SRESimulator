.PHONY: help install install-backend clean cleanup-worktrees-dry-run cleanup-worktrees install-weekly-worktree-cleanup uninstall-weekly-worktree-cleanup \
       fmt fmt-check \
       lint lint-ts lint-backend lint-unused-exports lint-yaml lint-md \
       typecheck typecheck-backend validate \
       security audit lockfile-lint gitleaks grype require-mssql-sa-password require-mssql-database-url require-postgres-database-url \
       test test-shell test-integration test-e2e-live playwright-install test-mssql test-postgres dev-db dev-db-mssql smoke-backend-mssql smoke-backend-postgres smoke-local-vertex release-prepare verify-release-version env-check cluster-capacity-report aro-login aks-login e2e-azure-route e2e-azure-route-up e2e-azure-route-refresh e2e-azure-route-down \
       oci-secrets oci-up oci-refresh oci-down oci-status oci-dns-check \
       prod-up prod-up-tag prod-down prod-status public-exposure-audit db-mode-check db-port-forward-check db-inspect db-inspect-live db-admin-stats db-admin-stats-live geneva-suppression-check prod-up-final \
       build dev start capture-readme-hero \
       docker-build-frontend docker-build-backend docker-build \
       pre-commit all \
       tf-bootstrap tf-pull-secret tf-preflight tf-init tf-init-local tf-init-isolated tf-validate tf-fmt tf-test tf-plan tf-apply tf-destroy tf-kubeconfig tf-output \
       tf-oci-bootstrap tf-oci-init tf-oci-init-local tf-oci-validate tf-oci-fmt tf-oci-test tf-oci-plan tf-oci-plan-replace tf-oci-apply tf-oci-destroy tf-oci-kubeconfig tf-oci-ssh tf-oci-output

SHELL := /bin/bash

FRONTEND_DIR := frontend
BACKEND_DIR := backend
E2E_PRIMARY_ENV_FILE ?= $(BACKEND_DIR)/.env.local
E2E_FALLBACK_ENV_FILE ?= $(BACKEND_DIR)/.env
E2E_ENV_FILE ?= $(if $(wildcard $(E2E_PRIMARY_ENV_FILE)),$(E2E_PRIMARY_ENV_FILE),$(if $(wildcard $(E2E_FALLBACK_ENV_FILE)),$(E2E_FALLBACK_ENV_FILE),$(E2E_PRIMARY_ENV_FILE)))
-include $(E2E_ENV_FILE)
SECURITY_FAIL_LEVEL ?= high
# `bun audit` is held one notch tighter than grype. The five advisories this
# separate knob exists for were all `moderate`, so auditing the backend at
# `high` would have reported clean on the exact findings it was added to catch.
# grype stays at SECURITY_FAIL_LEVEL: it scans the same trees plus the OS layer
# and reports findings with no upstream fix, where `--only-fixed` is the filter
# doing the work rather than the severity. Set this to `high` to relax it.
BUN_AUDIT_FAIL_LEVEL ?= moderate
GRYPE_VERSION ?= v0.110.0
GRYPE_IMAGE ?= anchore/grype:$(GRYPE_VERSION)@sha256:af65fbc0c664691067788fe95ff88760b435543e45595eb2ca6f102fc476fbe1
GITLEAKS_VERSION ?= v8.30.0
GITLEAKS_IMAGE ?= ghcr.io/gitleaks/gitleaks:$(GITLEAKS_VERSION)@sha256:691af3c7c5a48b16f187ce3446d5f194838f91238f27270ed36eef6359a574d9
BUN_VERSION ?= $(strip $(shell if [ -s .bun-version ]; then tr -d '\n' < .bun-version; fi))
WORKTREE_CLEANUP_ROOT ?= $(shell dirname "$$(git rev-parse --path-format=absolute --git-common-dir)")
WORKTREE_CLEANUP_DAYS ?= 14
WORKTREE_CLEANUP_LABEL ?= com.tuxerrante.sresimulator.worktree-cleanup
WORKTREE_CLEANUP_PLIST ?= $(HOME)/Library/LaunchAgents/$(WORKTREE_CLEANUP_LABEL).plist
WORKTREE_CLEANUP_LOG_DIR ?= $(HOME)/Library/Logs/sresimulator
AZURE_SUBSCRIPTION_ID ?=
CLUSTER_FLAVOR ?= aks
ARO_RG ?=
ARO_CLUSTER ?=
AKS_RG ?=
AKS_CLUSTER ?=
AKS_FRONTEND_PUBLIC_IP_NAME ?= $(if $(strip $(AKS_CLUSTER)),$(AKS_CLUSTER)-aks-frontend-pip,)
AKS_FRONTEND_PUBLIC_HOST ?=
AKS_FRONTEND_PUBLIC_ORIGIN_SCHEME ?= http
AKS_EXPOSURE_MODE ?= gateway
# AKS e2e targets fall back to local port-forwarding unless an operator
# explicitly overrides AKS_EXPOSURE_MODE for the command they are running.
AKS_E2E_EXPOSURE_MODE ?= none
AKS_SKIP_GATEWAY_BOOTSTRAP ?= false
AKS_LOCAL_PORT_FORWARD_PORT ?= 38080
AKS_E2E_PUSH_DEV_IMAGES ?= false
AKS_E2E_IMAGE_CACHE ?= false
AKS_E2E_DEV_IMAGE_TAG ?=
AKS_E2E_DEV_IMAGE_TAG_SUFFIX ?= dev
AKS_E2E_DEV_IMAGE_PLATFORM ?= linux/amd64
AKS_GATEWAY_HOST ?= play.sresimulator.osadev.cloud
AKS_GATEWAY_CLASS_NAME ?= eg
AKS_GATEWAY_TLS_SECRET_NAME ?= sre-simulator-gateway-tls
AKS_CLUSTER_ISSUER_NAME ?= letsencrypt-azuredns-prod
AKS_DNS_ZONE_NAME ?= osadev.cloud
AKS_DNS_ZONE_RESOURCE_GROUP ?= dns
AKS_CERT_MANAGER_IDENTITY_NAME ?= $(if $(strip $(AKS_CLUSTER)),$(AKS_CLUSTER)-cert-manager-dns,)
# Required when bootstrapping or reconciling the shared AKS Gateway issuers.
AKS_CERT_MANAGER_ACME_EMAIL ?=
AKS_FRONTEND_IMAGE_REPO ?= ghcr.io/tuxerrante/sre-simulator-frontend
AKS_BACKEND_IMAGE_REPO ?= ghcr.io/tuxerrante/sre-simulator-backend
GHCR_IMAGE_PULL_SECRET ?=
AOAI_RG ?=
AOAI_ACCOUNT ?=
AOAI_DEPLOYMENT ?=
AOAI_DEPLOYMENT_CHAT ?=
AOAI_DEPLOYMENT_COMMAND ?=
AOAI_DEPLOYMENT_SCENARIO ?=
AOAI_DEPLOYMENT_PROBE ?=
E2E_NAMESPACE_PREFIX ?= sre-manual-e2e
E2E_RELEASE ?= sre-simulator
E2E_METADATA_FILE ?= data/e2e-azure-route.env
LIVE_E2E_BASE_URL ?=
LIVE_E2E_AUTH_SESSION_SECRET ?=
LIVE_E2E_ARTIFACT_DIR ?= data/playwright-live-e2e
LIVE_E2E_VIEWER_PREFIX ?= live-e2e
MIN_FREE_CPU_PERCENT ?= 15
MIN_FREE_MEMORY_PERCENT ?= 15
CAPACITY_STRICT ?= true
E2E_REQUIRED_VARS := AZURE_SUBSCRIPTION_ID AOAI_RG AOAI_ACCOUNT AOAI_DEPLOYMENT $(if $(filter aks,$(CLUSTER_FLAVOR)),AKS_RG AKS_CLUSTER,ARO_RG ARO_CLUSTER)
PROD_NAMESPACE ?= sre-simulator
PROD_METADATA_FILE ?= data/prod-route.env
GENEVA_SUPPRESSION_RULE_ACTIVE ?= false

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
# Treat command-line and environment-provided values as explicit operator overrides.
AKS_EXPOSURE_MODE_EXPLICIT := $(filter-out default file undefined automatic,$(origin AKS_EXPOSURE_MODE))
# Optional: when set with DB_SECRET_NAME, copy the DB secret from this namespace into the E2E namespace before Helm.
# If unset, the copy step uses PROD_NAMESPACE (same default as stable prod): $(PROD_NAMESPACE)
DB_SECRET_SOURCE_NAMESPACE ?=

export AZURE_SUBSCRIPTION_ID CLUSTER_FLAVOR ARO_RG ARO_CLUSTER
export AKS_RG AKS_CLUSTER AKS_FRONTEND_PUBLIC_IP_NAME AKS_FRONTEND_PUBLIC_HOST AKS_FRONTEND_PUBLIC_ORIGIN_SCHEME AKS_FRONTEND_IMAGE_REPO AKS_BACKEND_IMAGE_REPO GHCR_IMAGE_PULL_SECRET
export AKS_EXPOSURE_MODE AKS_E2E_EXPOSURE_MODE AKS_GATEWAY_HOST AKS_GATEWAY_CLASS_NAME
export AKS_GATEWAY_TLS_SECRET_NAME AKS_CLUSTER_ISSUER_NAME
export AKS_DNS_ZONE_NAME AKS_DNS_ZONE_RESOURCE_GROUP
export AKS_CERT_MANAGER_IDENTITY_NAME AKS_CERT_MANAGER_ACME_EMAIL
export AKS_SKIP_GATEWAY_BOOTSTRAP AKS_LOCAL_PORT_FORWARD_PORT
export AKS_E2E_PUSH_DEV_IMAGES AKS_E2E_IMAGE_CACHE AKS_E2E_DEV_IMAGE_TAG AKS_E2E_DEV_IMAGE_TAG_SUFFIX AKS_E2E_DEV_IMAGE_PLATFORM
export AOAI_RG AOAI_ACCOUNT AOAI_DEPLOYMENT
export AOAI_DEPLOYMENT_CHAT AOAI_DEPLOYMENT_COMMAND AOAI_DEPLOYMENT_SCENARIO AOAI_DEPLOYMENT_PROBE
export OCI_EDGE OCI_INGRESS_HOST OCI_PUBLIC_IP OCI_SKIP_PUBLIC_PROBE OCI_SECRETS_REPLACE
export E2E_RELEASE BUN_VERSION
export PROD_NAMESPACE DB_SECRET_NAME DB_SECRET_SOURCE_NAMESPACE
export OCI_NAMESPACE OCI_INGRESS_HOST OCI_IMAGE_REGISTRY OCI_IMAGE_OWNER OCI_REQUIRED_PLATFORM OCI_KUBE_API_SERVER OCI_KUBE_CONTEXT
export OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_SECRET_KEY OCI_OPENROUTER_MODEL OCI_AUTH_SECRET_NAME OCI_OPENROUTER_MODEL_CHAT OCI_OPENROUTER_MODEL_COMMAND OCI_OPENROUTER_MODEL_SCENARIO OCI_OPENROUTER_MODEL_PROBE

E2E_ENV_FILE_KEYS := $(strip $(shell if [ -f "$(E2E_ENV_FILE)" ]; then awk -F '=' '/^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=/{ sub(/^[[:space:]]*/, "", $$1); print $$1 }' "$(E2E_ENV_FILE)"; fi))

define e2e_env_file_status
$(if $(findstring environment,$(origin E2E_ENV_FILE)),$(E2E_ENV_FILE) (environment override$(if $(wildcard $(E2E_ENV_FILE)),,; file missing)),$(if $(findstring command line,$(origin E2E_ENV_FILE)),$(E2E_ENV_FILE) (command line override$(if $(wildcard $(E2E_ENV_FILE)),,; file missing)),$(if $(wildcard $(E2E_PRIMARY_ENV_FILE)),$(E2E_PRIMARY_ENV_FILE),$(if $(wildcard $(E2E_FALLBACK_ENV_FILE)),$(E2E_FALLBACK_ENV_FILE) (fallback from $(E2E_PRIMARY_ENV_FILE)),$(E2E_PRIMARY_ENV_FILE) (missing; fallback $(E2E_FALLBACK_ENV_FILE) also missing)))))
endef

define e2e_var_source
$(if $(findstring environment,$(origin $(1))),shell,$(if $(findstring command line,$(origin $(1))),shell (command line),$(if $(filter $(1),$(E2E_ENV_FILE_KEYS)),$(E2E_ENV_FILE),make ($(origin $(1))))))
endef

E2E_MISSING_VARS := $(strip \
  $(if $(strip $(AZURE_SUBSCRIPTION_ID)),,AZURE_SUBSCRIPTION_ID) \
  $(if $(strip $(AOAI_RG)),,AOAI_RG) \
  $(if $(strip $(AOAI_ACCOUNT)),,AOAI_ACCOUNT) \
  $(if $(strip $(AOAI_DEPLOYMENT)),,AOAI_DEPLOYMENT) \
  $(if $(filter aks,$(CLUSTER_FLAVOR)),$(if $(strip $(AKS_RG)),,AKS_RG) $(if $(strip $(AKS_CLUSTER)),,AKS_CLUSTER),$(if $(strip $(ARO_RG)),,ARO_RG) $(if $(strip $(ARO_CLUSTER)),,ARO_CLUSTER)))

ARO_LOGIN_MISSING_VARS := $(strip \
  $(if $(strip $(AZURE_SUBSCRIPTION_ID)),,AZURE_SUBSCRIPTION_ID) \
  $(if $(strip $(ARO_RG)),,ARO_RG) \
  $(if $(strip $(ARO_CLUSTER)),,ARO_CLUSTER))

AKS_LOGIN_MISSING_VARS := $(strip \
  $(if $(strip $(AZURE_SUBSCRIPTION_ID)),,AZURE_SUBSCRIPTION_ID) \
  $(if $(strip $(AKS_RG)),,AKS_RG) \
  $(if $(strip $(AKS_CLUSTER)),,AKS_CLUSTER))

CLUSTER_LOGIN_MISSING_VARS := $(strip \
  $(if $(filter aks,$(CLUSTER_FLAVOR)),$(AKS_LOGIN_MISSING_VARS),$(ARO_LOGIN_MISSING_VARS)))

# ──────────────────────────────────────────────
# Help
# ──────────────────────────────────────────────
help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		LC_ALL=C sort -t ':' -k1,1 | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-24s\033[0m %s\n", $$1, $$2}'

# ──────────────────────────────────────────────
# Setup
# ──────────────────────────────────────────────
install: ## Install all dependencies
	cd $(FRONTEND_DIR) && bun install --frozen-lockfile
	cd $(BACKEND_DIR) && bun install --frozen-lockfile
	@if [ "$$CI" = "true" ]; then \
		echo "CI detected; skipping pre-commit hook installation"; \
	elif command -v pre-commit >/dev/null 2>&1; then \
		pre-commit install --hook-type pre-commit --hook-type pre-push; \
	else \
		echo "pre-commit is required to install the mandatory local quality gate."; \
		echo "Install it with: python3 -m pip install --user pre-commit"; \
		exit 1; \
	fi

install-backend: ## Install backend dependencies
	cd $(BACKEND_DIR) && bun install --frozen-lockfile

clean: ## Remove build artifacts and node_modules
	rm -rf $(FRONTEND_DIR)/.next $(FRONTEND_DIR)/node_modules
	rm -rf $(BACKEND_DIR)/dist $(BACKEND_DIR)/node_modules

cleanup-worktrees-dry-run: ## Preview removable generated artifacts in old worktrees
	bash scripts/cleanup-old-worktrees.sh --root "$(WORKTREE_CLEANUP_ROOT)" --days "$(WORKTREE_CLEANUP_DAYS)" --dry-run

cleanup-worktrees: ## Remove generated artifacts from old worktrees
	bash scripts/cleanup-old-worktrees.sh --root "$(WORKTREE_CLEANUP_ROOT)" --days "$(WORKTREE_CLEANUP_DAYS)"

install-weekly-worktree-cleanup: ## Install and load a weekly launchd cleanup job
	@if [ "$$(uname -s)" != "Darwin" ]; then \
		echo "install-weekly-worktree-cleanup is only supported on macOS; skipping."; \
		exit 0; \
	elif ! command -v launchctl >/dev/null 2>&1; then \
		echo "launchctl not found; install-weekly-worktree-cleanup requires macOS launchd. Skipping."; \
		exit 0; \
	fi
	bash scripts/install-worktree-cleanup-launchd.sh --repo-root "$(WORKTREE_CLEANUP_ROOT)" --output "$(WORKTREE_CLEANUP_PLIST)" --log-dir "$(WORKTREE_CLEANUP_LOG_DIR)" --label "$(WORKTREE_CLEANUP_LABEL)"
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	launchctl bootstrap "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Installed weekly worktree cleanup at $(WORKTREE_CLEANUP_PLIST)"

uninstall-weekly-worktree-cleanup: ## Unload and remove the weekly launchd cleanup job
	@if [ "$$(uname -s)" != "Darwin" ]; then \
		echo "uninstall-weekly-worktree-cleanup is only supported on macOS; skipping."; \
		exit 0; \
	elif ! command -v launchctl >/dev/null 2>&1; then \
		echo "launchctl not found; uninstall-weekly-worktree-cleanup requires macOS launchd. Skipping."; \
		exit 0; \
	fi
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	rm -f "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Removed weekly worktree cleanup from $(WORKTREE_CLEANUP_PLIST)"

# ──────────────────────────────────────────────
# Formatting
# ──────────────────────────────────────────────
fmt: ## Auto-fix formatting (eslint, markdownlint)
	cd $(FRONTEND_DIR) && npx eslint --fix .
	cd $(BACKEND_DIR) && npx eslint --fix .
	npx markdownlint --fix '**/*.md' --ignore '**/node_modules/**'

fmt-check: ## Check formatting without modifying files
	cd $(FRONTEND_DIR) && npx eslint .
	cd $(BACKEND_DIR) && npx eslint .
	npx markdownlint '**/*.md' --ignore '**/node_modules/**'

# ──────────────────────────────────────────────
# Linting
# ──────────────────────────────────────────────
lint: lint-ts lint-backend lint-yaml lint-md ## Run all linters

lint-ts: ## Lint frontend TypeScript/React with eslint
	cd $(FRONTEND_DIR) && npx eslint .

lint-backend: ## Lint backend TypeScript with eslint
	cd $(BACKEND_DIR) && npx eslint .

lint-yaml: ## Lint YAML files with yamllint
	find . \( -path './helm' -o -path './helm/*' -o -path '*/node_modules' -o -path '*/node_modules/*' \) -prune -o -type f \( -name '*.yml' -o -name '*.yaml' \) -print0 | xargs -0 -r yamllint --strict

lint-md: ## Lint Markdown files with markdownlint
	npx markdownlint-cli '**/*.md' --ignore '**/node_modules/**'

lint-unused-exports: ## Check for unused TypeScript exports (backend + shared)
	cd $(BACKEND_DIR) && npx ts-unused-exports tsconfig.json \
		--excludePathsFromReport='shared/types' \
		--ignoreTestFiles \
		--allowUnusedTypes \
		--showLineNumber \
		--exitWithCount

# ──────────────────────────────────────────────
# Type checking & validation
# ──────────────────────────────────────────────
typecheck: ## Run frontend TypeScript type checking
	cd $(FRONTEND_DIR) && rm -rf .next && npx tsc --noEmit

typecheck-backend: ## Run backend TypeScript type checking
	cd $(BACKEND_DIR) && npx tsc --noEmit

validate: lint typecheck typecheck-backend ## Run all linters + type checking

# ──────────────────────────────────────────────
# Security
# ──────────────────────────────────────────────
security: audit lockfile-lint gitleaks grype ## Run all security checks

# Both workspaces. The backend has its own bun.lock and its own dependency tree
# -- express, vitest, the storage drivers -- and none of it was audited, because
# this target named one directory and the directory it named was the frontend.
# Written above the target rather than inside the recipe: make echoes recipe
# lines, comments included, so an in-recipe note prints four lines of prose on
# every run.
audit: ## Audit both Bun workspaces (frontend + backend); severity via BUN_AUDIT_FAIL_LEVEL
	node scripts/frontend-audit-check.mjs --root . --workspace-dir $(FRONTEND_DIR) --audit-level $(BUN_AUDIT_FAIL_LEVEL)
	node scripts/frontend-audit-check.mjs --root . --workspace-dir $(BACKEND_DIR) --audit-level $(BUN_AUDIT_FAIL_LEVEL)

lockfile-lint: ## Validate lockfile integrity (registry & HTTPS)
	node scripts/bun-lockfile-check.mjs frontend/bun.lock backend/bun.lock

gitleaks: ## Scan repository for hardcoded secrets
	@set -e; \
	if command -v gitleaks >/dev/null 2>&1; then \
		gitleaks detect --no-git --source . --config .gitleaks.toml --redact; \
	elif command -v docker >/dev/null 2>&1; then \
		docker run --rm -v "$$(pwd):/work" -w /work "$(GITLEAKS_IMAGE)" detect --no-git --source . --config .gitleaks.toml --redact; \
	else \
		echo "gitleaks scanner requires either gitleaks CLI or docker."; \
		exit 1; \
	fi

grype: ## Scan frontend/backend dependencies with Grype (high/critical)
	@set -eo pipefail; \
	FRONTEND_LOG="$$(mktemp "$${TMPDIR:-/tmp}/grype-frontend.XXXXXX")"; \
	BACKEND_LOG="$$(mktemp "$${TMPDIR:-/tmp}/grype-backend.XXXXXX")"; \
	trap 'rm -f "$$FRONTEND_LOG" "$$BACKEND_LOG"' EXIT INT TERM; \
	mkdir -p "$$HOME/.cache/grype/db"; \
	if command -v grype >/dev/null 2>&1; then \
		GRYPE_DB_CACHE_DIR="$$HOME/.cache/grype/db" GRYPE_DB_AUTO_UPDATE=true grype db update; \
		GRYPE_DB_CACHE_DIR="$$HOME/.cache/grype/db" GRYPE_DB_AUTO_UPDATE=false grype "dir:$(FRONTEND_DIR)" --fail-on $(SECURITY_FAIL_LEVEL) --only-fixed >"$$FRONTEND_LOG" 2>&1 & \
		FRONTEND_PID=$$!; \
		GRYPE_DB_CACHE_DIR="$$HOME/.cache/grype/db" GRYPE_DB_AUTO_UPDATE=false grype "dir:$(BACKEND_DIR)" --fail-on $(SECURITY_FAIL_LEVEL) --only-fixed >"$$BACKEND_LOG" 2>&1 & \
		BACKEND_PID=$$!; \
	elif command -v docker >/dev/null 2>&1; then \
		GRYPE_DOCKER_ARGS=(--rm -e GRYPE_DB_CACHE_DIR=/cache/db -v "$$HOME/.cache/grype:/cache" -v "$$(pwd):/work" -w /work "$(GRYPE_IMAGE)"); \
		docker run "$${GRYPE_DOCKER_ARGS[@]}" db update; \
		docker run -e GRYPE_DB_AUTO_UPDATE=false "$${GRYPE_DOCKER_ARGS[@]}" "dir:$(FRONTEND_DIR)" --fail-on $(SECURITY_FAIL_LEVEL) --only-fixed >"$$FRONTEND_LOG" 2>&1 & \
		FRONTEND_PID=$$!; \
		docker run -e GRYPE_DB_AUTO_UPDATE=false "$${GRYPE_DOCKER_ARGS[@]}" "dir:$(BACKEND_DIR)" --fail-on $(SECURITY_FAIL_LEVEL) --only-fixed >"$$BACKEND_LOG" 2>&1 & \
		BACKEND_PID=$$!; \
	else \
		echo "grype scanner requires either grype CLI or docker."; \
		exit 1; \
	fi; \
	FRONTEND_STATUS=0; \
	BACKEND_STATUS=0; \
	wait "$$FRONTEND_PID" || FRONTEND_STATUS=$$?; \
	wait "$$BACKEND_PID" || BACKEND_STATUS=$$?; \
	echo "=== Grype frontend ==="; \
	cat "$$FRONTEND_LOG"; \
	echo "=== Grype backend ==="; \
	cat "$$BACKEND_LOG"; \
	if [ "$$FRONTEND_STATUS" -ne 0 ] || [ "$$BACKEND_STATUS" -ne 0 ]; then \
		echo "Grype failed: frontend=$$FRONTEND_STATUS backend=$$BACKEND_STATUS"; \
		exit 1; \
	fi

# ──────────────────────────────────────────────
# Testing
# ──────────────────────────────────────────────
test: ## Run backend and frontend unit tests with coverage
	cd $(BACKEND_DIR) && npm run test:coverage
	cd $(FRONTEND_DIR) && npm run test:coverage

test-shell: ## Run shell regression tests
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/aro-login.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/aks-deploy.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/oci-deploy.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/oci-secrets.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/cleanup-old-worktrees.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash infra/scripts/cluster-capacity-report.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/docker-image-slimming.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/e2e-env-file.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/bun-lockfile-check.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/frontend-audit-check.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/helm-integration-trigger.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/helm-platform.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/install-worktree-cleanup-launchd.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/local-mssql-secrets.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/platform-versions.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/live-e2e-gate.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/prod-db-guard.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/release-version-sync.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/security-parallel.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/select-deploy.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash scripts/terraform-gate.test.sh
	env -i PATH="$$PATH" HOME="$$HOME" TMPDIR="$${TMPDIR:-/tmp}" bash infra/scripts/tf-preflight.test.sh

release-prepare: ## Update semver surfaces for a release tag
	@set -euo pipefail; \
	if [ -z "$${TAG:-}" ]; then \
		echo "TAG is required. Example: make release-prepare TAG=v0.1.3"; \
		exit 1; \
	fi; \
	node scripts/release-version-sync.mjs prepare --tag "$$TAG"

verify-release-version: ## Verify semver surfaces for a release tag
	@set -euo pipefail; \
	if [ -z "$${TAG:-}" ]; then \
		echo "TAG is required. Example: make verify-release-version TAG=v0.1.3"; \
		exit 1; \
	fi; \
	node scripts/release-version-sync.mjs verify --tag "$$TAG"

test-integration: test-shell ## Run backend integration tests (full API game flow, mock mode)
	cd $(BACKEND_DIR) && npm run test:integration

quality-gate: validate test test-integration ## Run all required local PR quality gates

playwright-install: ## Install Chromium used by live Playwright validation
	cd $(FRONTEND_DIR) && npx playwright install --with-deps chromium

test-e2e-live: ## Run parallel live browser users across every platform path
	@if [ -z "$(LIVE_E2E_BASE_URL)" ]; then \
		echo "LIVE_E2E_BASE_URL is required."; \
		exit 1; \
	fi
	@if [ -z "$(LIVE_E2E_AUTH_SESSION_SECRET)" ]; then \
		echo "LIVE_E2E_AUTH_SESSION_SECRET is required."; \
		exit 1; \
	fi
	@LIVE_E2E_BASE_URL="$(LIVE_E2E_BASE_URL)" \
		LIVE_E2E_AUTH_SESSION_SECRET="$(LIVE_E2E_AUTH_SESSION_SECRET)" \
		LIVE_E2E_ARTIFACT_DIR="$(LIVE_E2E_ARTIFACT_DIR)" \
		LIVE_E2E_VIEWER_PREFIX="$(LIVE_E2E_VIEWER_PREFIX)" \
		node scripts/playwright-live-e2e.mjs

MSSQL_SA_PASSWORD ?=
MSSQL_DATABASE_URL ?=
export MSSQL_SA_PASSWORD MSSQL_DATABASE_URL

require-mssql-sa-password:
	@if [ -z "$${MSSQL_SA_PASSWORD:-}" ]; then \
		echo "MSSQL_SA_PASSWORD is required for local SQL Edge flows."; \
		echo "Set it in your shell or an untracked env file such as $(BACKEND_DIR)/.env.local."; \
		exit 1; \
	fi

require-mssql-database-url:
	@if [ -n "$${MSSQL_DATABASE_URL:-}" ] || [ -n "$${MSSQL_SA_PASSWORD:-}" ]; then \
		exit 0; \
	fi; \
	echo "Set MSSQL_DATABASE_URL or MSSQL_SA_PASSWORD before running this target."; \
	echo "Use an operator-provided value from your shell or an untracked env file such as $(BACKEND_DIR)/.env.local."; \
	exit 1

require-postgres-database-url:
	@if [ -n "$${POSTGRES_DATABASE_URL:-}" ]; then \
		exit 0; \
	fi; \
	echo "Set POSTGRES_DATABASE_URL before running this target."; \
	echo "Use an operator-provided value from your shell or an untracked env file such as $(BACKEND_DIR)/.env.local."; \
	exit 1

POSTGRES_LOCAL_URL ?= postgres://sresimulator@localhost:5432/sresimulator

dev-db: ## Start the local Postgres container (the default storage backend)
	@set -e; \
	docker compose up -d --wait postgres; \
	echo "Postgres is ready at $(POSTGRES_LOCAL_URL)"; \
	echo "backend/.env.local.example sets STORAGE_BACKEND=postgres and this DATABASE_URL."

test-postgres: dev-db ## Run the store contract suite against the local Postgres container
	cd $(BACKEND_DIR) && STORAGE_BACKEND=postgres \
		DATABASE_URL="$${POSTGRES_DATABASE_URL:-$(POSTGRES_LOCAL_URL)}" \
		npx vitest run -c vitest.integration.config.ts

dev-db-mssql: require-mssql-sa-password ## Start Azure SQL Edge container for local MSSQL development
	@set -e; \
	LOCAL_SERVER_URL="Server=localhost;User Id=sa;Password=$${MSSQL_SA_PASSWORD};TrustServerCertificate=true"; \
	docker compose up -d sqlserver; \
	echo "Waiting for SQL Edge to accept connections..."; \
	until node -e " \
		const s = require('net').createConnection(1433, 'localhost'); \
		s.on('connect', () => { s.end(); process.exit(0); }); \
		s.on('error', () => process.exit(1)); \
		setTimeout(() => process.exit(1), 2000);" 2>/dev/null; do \
		sleep 2; \
	done; \
	echo "TCP ready, waiting for SQL engine..."; \
	until NODE_PATH=$(CURDIR)/$(BACKEND_DIR)/node_modules DATABASE_URL="$$LOCAL_SERVER_URL" node -e " \
		const sql = require('mssql'); \
		sql.connect(process.env.DATABASE_URL) \
		  .then(p => p.request().query('SELECT 1').then(() => p.close())) \
		  .then(() => process.exit(0)) \
		  .catch(() => process.exit(1));" 2>/dev/null; do \
		sleep 2; \
	done; \
	NODE_PATH=$(CURDIR)/$(BACKEND_DIR)/node_modules DATABASE_URL="$$LOCAL_SERVER_URL" node -e " \
		const sql = require('mssql'); \
		sql.connect(process.env.DATABASE_URL) \
		  .then(p => p.request().query(\"IF DB_ID('sresimulator') IS NULL CREATE DATABASE sresimulator\") \
		    .then(() => p.close())) \
		  .then(() => { console.log('Database sresimulator ensured'); process.exit(0); }) \
		  .catch(e => { console.error(e.message); process.exit(1); });"; \
	echo "SQL Edge ready on localhost:1433 (database: sresimulator)"

test-mssql: dev-db-mssql ## Run MSSQL integration tests against local SQL Edge container
	@set -e; \
	DATABASE_URL="$${MSSQL_DATABASE_URL:-}"; \
	if [ -z "$$DATABASE_URL" ]; then \
		DATABASE_URL="Server=localhost;Database=sresimulator;User Id=sa;Password=$${MSSQL_SA_PASSWORD};TrustServerCertificate=true"; \
	fi; \
	cd $(BACKEND_DIR) && STORAGE_BACKEND=mssql \
		DATABASE_URL="$$DATABASE_URL" \
		npx vitest run -c vitest.integration.config.ts

smoke-backend-mssql: require-mssql-database-url ## Start backend with MSSQL and verify DB-backed route responds
	@set -e; \
	PORT="$${PORT:-18081}"; \
	LOG_FILE="$${LOG_FILE:-/tmp/sre-backend-mssql-smoke.log}"; \
	RESPONSE_FILE="$$(mktemp "$${TMPDIR:-/tmp}/sre-db-smoke-response.XXXXXX")"; \
	DATABASE_URL="$${MSSQL_DATABASE_URL:-}"; \
	if [ -z "$$DATABASE_URL" ]; then \
		DATABASE_URL="Server=localhost;Database=sresimulator;User Id=sa;Password=$${MSSQL_SA_PASSWORD};TrustServerCertificate=true"; \
	fi; \
	trap 'rm -f "$$RESPONSE_FILE"' EXIT INT TERM; \
	if ! NODE_PATH="$(CURDIR)/$(BACKEND_DIR)/node_modules" DATABASE_URL="$$DATABASE_URL" node -e " \
		const sql = require('mssql'); \
		sql.connect(process.env.DATABASE_URL) \
		  .then(pool => pool.request().query('SELECT 1').then(() => pool.close())) \
		  .then(() => process.exit(0)) \
		  .catch(() => process.exit(1));"; then \
		echo "MSSQL endpoint is not reachable at DATABASE_URL."; \
		echo "Run 'make dev-db-mssql' locally or provide a reachable MSSQL endpoint."; \
		exit 1; \
	fi; \
	echo "Starting backend with STORAGE_BACKEND=mssql on port $$PORT"; \
	STORAGE_BACKEND=mssql \
	DATABASE_URL="$$DATABASE_URL" \
	AI_MOCK_MODE=true \
	AI_STRICT_STARTUP=true \
	PORT="$$PORT" \
	npm --prefix "$(BACKEND_DIR)" run dev >"$$LOG_FILE" 2>&1 & \
	PID=$$!; \
	trap 'kill $$PID >/dev/null 2>&1 || true; pkill -P $$PID >/dev/null 2>&1 || true; rm -f "$$RESPONSE_FILE"' EXIT INT TERM; \
	READY=0; \
	i=0; \
	while [ $$i -lt 40 ]; do \
		CODE=$$(curl -s -o "$$RESPONSE_FILE" -w '%{http_code}' "http://127.0.0.1:$$PORT/api/scores?difficulty=easy" || true); \
		if [ "$$CODE" = "200" ]; then \
			READY=1; \
			break; \
		fi; \
		i=$$((i + 1)); \
		sleep 1; \
	done; \
	if [ "$$READY" -ne 1 ]; then \
		echo "DB smoke check failed (expected 200 from /api/scores, got $$CODE)."; \
		echo "Backend log: $$LOG_FILE"; \
		exit 1; \
	fi; \
	echo "DB smoke check passed (backend + MSSQL path is healthy)."; \
	kill $$PID >/dev/null 2>&1 || true; \
	pkill -P $$PID >/dev/null 2>&1 || true; \
	rm -f "$$RESPONSE_FILE"

smoke-backend-postgres: require-postgres-database-url ## Start backend with Postgres and verify DB-backed route responds
	@set -e; \
	PORT="$${PORT:-18082}"; \
	LOG_FILE="$${LOG_FILE:-/tmp/sre-backend-postgres-smoke.log}"; \
	RESPONSE_FILE="$$(mktemp "$${TMPDIR:-/tmp}/sre-db-smoke-response.XXXXXX")"; \
	DATABASE_URL="$${POSTGRES_DATABASE_URL}"; \
	trap 'rm -f "$$RESPONSE_FILE"' EXIT INT TERM; \
	if ! NODE_PATH="$(CURDIR)/$(BACKEND_DIR)/node_modules" DATABASE_URL="$$DATABASE_URL" node -e " \
		const { Client } = require('pg'); \
		const client = new Client({ connectionString: process.env.DATABASE_URL }); \
		client.connect() \
		  .then(() => client.query('SELECT 1').then(() => client.end())) \
		  .then(() => process.exit(0)) \
		  .catch(() => process.exit(1));"; then \
		echo "Postgres endpoint is not reachable at POSTGRES_DATABASE_URL."; \
		echo "Start a local postgres container or provide a reachable Postgres endpoint."; \
		exit 1; \
	fi; \
	echo "Starting backend with STORAGE_BACKEND=postgres on port $$PORT"; \
	STORAGE_BACKEND=postgres \
	DATABASE_URL="$$DATABASE_URL" \
	AI_MOCK_MODE=true \
	AI_STRICT_STARTUP=true \
	PORT="$$PORT" \
	npm --prefix "$(BACKEND_DIR)" run dev >"$$LOG_FILE" 2>&1 & \
	PID=$$!; \
	trap 'kill $$PID >/dev/null 2>&1 || true; pkill -P $$PID >/dev/null 2>&1 || true; rm -f "$$RESPONSE_FILE"' EXIT INT TERM; \
	READY=0; \
	i=0; \
	while [ $$i -lt 40 ]; do \
		CODE=$$(curl -s -o "$$RESPONSE_FILE" -w '%{http_code}' "http://127.0.0.1:$$PORT/api/scores?difficulty=easy" || true); \
		if [ "$$CODE" = "200" ]; then \
			READY=1; \
			break; \
		fi; \
		i=$$((i + 1)); \
		sleep 1; \
	done; \
	if [ "$$READY" -ne 1 ]; then \
		echo "DB smoke check failed (expected 200 from /api/scores, got $$CODE)."; \
		echo "Backend log: $$LOG_FILE"; \
		exit 1; \
	fi; \
	echo "DB smoke check passed (backend + Postgres path is healthy)."; \
	kill $$PID >/dev/null 2>&1 || true; \
	pkill -P $$PID >/dev/null 2>&1 || true; \
	rm -f "$$RESPONSE_FILE"

smoke-local-vertex: ## Run local backend live probe using Vertex env from frontend/.env.local
	@set -e; \
	if [ ! -f "$(FRONTEND_DIR)/.env.local" ]; then \
		echo "Missing $(FRONTEND_DIR)/.env.local with Vertex settings"; \
		exit 1; \
	fi; \
	set -a; . "$(FRONTEND_DIR)/.env.local"; set +a; \
	if [ -z "$${CLOUD_ML_REGION:-}" ] || [ -z "$${ANTHROPIC_VERTEX_PROJECT_ID:-}" ]; then \
		echo "CLOUD_ML_REGION and ANTHROPIC_VERTEX_PROJECT_ID must be set in $(FRONTEND_DIR)/.env.local"; \
		exit 1; \
	fi; \
	echo "Starting backend on http://127.0.0.1:8081 (temporary)"; \
	PORT=8081 AI_PROVIDER=vertex AI_MOCK_MODE=false AI_STRICT_STARTUP=true AI_MODEL="$${AI_MODEL:-claude-sonnet-4@20250514}" CLOUD_ML_REGION="$$CLOUD_ML_REGION" ANTHROPIC_VERTEX_PROJECT_ID="$$ANTHROPIC_VERTEX_PROJECT_ID" npm --prefix "$(BACKEND_DIR)" run dev >/tmp/sre-backend-vertex.log 2>&1 & \
	PID=$$!; \
	trap 'kill $$PID >/dev/null 2>&1 || true' EXIT INT TERM; \
	READY=0; \
	i=0; \
	while [ $$i -lt 30 ]; do \
		if curl -fsS -o /dev/null "http://127.0.0.1:8081/readyz"; then \
			READY=1; \
			break; \
		fi; \
		i=$$((i + 1)); \
		sleep 1; \
	done; \
	if [ "$$READY" -ne 1 ]; then \
		echo "Backend did not become ready within 30 seconds"; \
		exit 1; \
	fi; \
	echo "Readiness:"; \
	curl -sS "http://127.0.0.1:8081/api/ai/readiness"; echo; \
	echo "Live probe:"; \
	curl -sS "http://127.0.0.1:8081/api/ai/probe?live=true"; echo; \
	echo "Backend logs are at /tmp/sre-backend-vertex.log"; \
	kill $$PID >/dev/null 2>&1 || true

e2e-azure-route: e2e-azure-route-up ## Create temporary Azure OpenAI-backed route for manual UI testing

env-check: ## Show source of required e2e vars (values hidden)
	@echo "E2E variable source check (values hidden):"
	@echo "  E2E env file: $(call e2e_env_file_status)"
	@echo "  CLUSTER_FLAVOR: $(call e2e_var_source,CLUSTER_FLAVOR)"
	@echo "  AZURE_SUBSCRIPTION_ID: $(call e2e_var_source,AZURE_SUBSCRIPTION_ID)"
	@if [ "$(CLUSTER_FLAVOR)" = "aks" ]; then \
		echo "  AKS_RG: $(call e2e_var_source,AKS_RG)"; \
		echo "  AKS_CLUSTER: $(call e2e_var_source,AKS_CLUSTER)"; \
		echo "  AKS_FRONTEND_PUBLIC_IP_NAME: $(call e2e_var_source,AKS_FRONTEND_PUBLIC_IP_NAME)"; \
		echo "  AKS_EXPOSURE_MODE: $(call e2e_var_source,AKS_EXPOSURE_MODE)"; \
		echo "  AKS_E2E_EXPOSURE_MODE: $(call e2e_var_source,AKS_E2E_EXPOSURE_MODE)"; \
	else \
		echo "  ARO_RG: $(call e2e_var_source,ARO_RG)"; \
		echo "  ARO_CLUSTER: $(call e2e_var_source,ARO_CLUSTER)"; \
	fi
	@echo "  AOAI_RG: $(call e2e_var_source,AOAI_RG)"
	@echo "  AOAI_ACCOUNT: $(call e2e_var_source,AOAI_ACCOUNT)"
	@echo "  AOAI_DEPLOYMENT: $(call e2e_var_source,AOAI_DEPLOYMENT)"
	@echo "  AOAI_DEPLOYMENT_COMMAND: $(if $(strip $(AOAI_DEPLOYMENT_COMMAND)),set ($(call e2e_var_source,AOAI_DEPLOYMENT_COMMAND)),unset - command route falls back to AOAI_DEPLOYMENT)"
	@echo "  PROD_NAMESPACE: $(call e2e_var_source,PROD_NAMESPACE)"
	@echo "  DB_SECRET_NAME: $(if $(strip $(DB_SECRET_NAME)),set ($(call e2e_var_source,DB_SECRET_NAME)),unset - no DB secret copy or Helm DB mode)"
	@echo "  DB_SECRET_SOURCE_NAMESPACE: $(if $(strip $(DB_SECRET_SOURCE_NAMESPACE)),set ($(call e2e_var_source,DB_SECRET_SOURCE_NAMESPACE)),unset - copy uses PROD_NAMESPACE when DB_SECRET_NAME is set)"
	@if [ -z "$(strip $(AOAI_DEPLOYMENT_COMMAND))" ]; then \
		echo "WARNING: AOAI_DEPLOYMENT_COMMAND is unset. The command route will run on the"; \
		echo "         global AOAI_DEPLOYMENT (heavy model), which routinely exceeds the 12s"; \
		echo "         command timeout and degrades to a mock response ending in 'Error: timeout'."; \
		echo "         Set it to the fast command deployment (terraform -chdir=infra output -raw aoai_command_deployment_name)."; \
	fi
	@if [ -n "$(E2E_MISSING_VARS)" ]; then \
		echo "Missing required e2e vars: $(E2E_MISSING_VARS)"; \
		exit 1; \
	fi

cluster-capacity-report: ## Report schedulable cluster headroom (read-only)
	MIN_FREE_CPU_PERCENT="$(MIN_FREE_CPU_PERCENT)" \
	MIN_FREE_MEMORY_PERCENT="$(MIN_FREE_MEMORY_PERCENT)" \
	STRICT="$(CAPACITY_STRICT)" \
	bash infra/scripts/cluster-capacity-report.sh

aro-login: ## Authenticate Azure CLI if needed and log oc into the configured ARO cluster
	@set -eo pipefail; \
	echo "ARO login variable source check (values hidden):"; \
	echo "  AZURE_SUBSCRIPTION_ID: $(call e2e_var_source,AZURE_SUBSCRIPTION_ID)"; \
	echo "  ARO_RG: $(call e2e_var_source,ARO_RG)"; \
	echo "  ARO_CLUSTER: $(call e2e_var_source,ARO_CLUSTER)"; \
	if [ -n "$(ARO_LOGIN_MISSING_VARS)" ]; then \
		echo "Missing required login vars: $(ARO_LOGIN_MISSING_VARS)"; \
		echo "Export them in the shell or set them in $(E2E_ENV_FILE)."; \
		exit 1; \
	fi; \
	. scripts/aro-deploy.sh; \
	ensure_azure_login; \
	aro_login; \
	print_aro_login_summary

aks-login: ## Authenticate Azure CLI if needed and pull kubeconfig for the configured AKS cluster
	@set -eo pipefail; \
	echo "AKS login variable source check (values hidden):"; \
	echo "  AZURE_SUBSCRIPTION_ID: $(call e2e_var_source,AZURE_SUBSCRIPTION_ID)"; \
	echo "  AKS_RG: $(call e2e_var_source,AKS_RG)"; \
	echo "  AKS_CLUSTER: $(call e2e_var_source,AKS_CLUSTER)"; \
	if [ "$(CLUSTER_FLAVOR)" != "aks" ]; then \
		echo "aks-login requires CLUSTER_FLAVOR=aks (current: $(CLUSTER_FLAVOR))."; \
		exit 1; \
	fi; \
	if [ -n "$(AKS_LOGIN_MISSING_VARS)" ]; then \
		echo "Missing required login vars: $(AKS_LOGIN_MISSING_VARS)"; \
		echo "Export them in the shell or set them in $(E2E_ENV_FILE)."; \
		exit 1; \
	fi; \
	. scripts/aks-deploy.sh; \
	cluster_login; \
	print_cluster_login_summary

e2e-azure-route-up: env-check ## Deploy frontend/backend to the selected cluster and print a temporary UI URL
	@set -eo pipefail; \
	if [ -n "$(E2E_MISSING_VARS)" ]; then \
		echo "Missing required env vars. Export: $(E2E_REQUIRED_VARS) (or set them in $(E2E_ENV_FILE))."; \
		exit 1; \
	fi; \
	export TURNSTILE_TEST_MODE="$(TURNSTILE_TEST_MODE)"; \
	export LOCAL_TEST_VERIFICATION_ENABLED="$(LOCAL_TEST_VERIFICATION_ENABLED)"; \
	. scripts/select-deploy.sh; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ -z "$(AKS_EXPOSURE_MODE_EXPLICIT)" ]; then \
		export AKS_EXPOSURE_MODE="$(AKS_E2E_EXPOSURE_MODE)"; \
	fi; \
	TS=$$(date +%Y%m%d-%H%M%S); \
	NS="$(E2E_NAMESPACE_PREFIX)-$$TS"; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ]; then \
		TAG="$${TAG:-latest}"; \
		if aks_e2e_push_dev_images_enabled && [ "$$TAG" = "latest" ]; then \
			SHORT_SHA="$${GIT_SHORT_SHA:-$$(git rev-parse --short=12 HEAD 2>/dev/null || printf manual)}"; \
			TAG="$${AKS_E2E_DEV_IMAGE_TAG:-e2e-$$TS-$$SHORT_SHA-$(AKS_E2E_DEV_IMAGE_TAG_SUFFIX)}"; \
			echo "AKS E2E dev-image fallback enabled; using GHCR tag $$TAG"; \
		fi; \
	else \
		TAG="e2e$$TS"; \
	fi; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ "$$TAG" = "latest" ]; then \
		echo "WARNING: TAG=latest uses GHCR latest, which only updates on semver tag publish."; \
		echo "Publish a fresh semver release tag before e2e when you need the newest main changes."; \
	fi; \
	PROBE_TOKEN="probe-$$TS"; \
	if [ -n "$${TURNSTILE_TEST_MODE:-}" ]; then \
		export LOCAL_TEST_VERIFICATION_ENABLED="$${LOCAL_TEST_VERIFICATION_ENABLED:-true}"; \
	fi; \
	KEEP_PORT_FORWARD=""; \
	stop_port_forward() { \
		if [ -z "$${PORT_FORWARD_PID:-}" ]; then \
			return 0; \
		fi; \
		if ! printf '%s\n' "$$PORT_FORWARD_PID" | grep -Eq '^[0-9]+$$'; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		if ! ps -p "$$PORT_FORWARD_PID" >/dev/null 2>&1; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		PORT_FORWARD_CMD="$$(ps -p "$$PORT_FORWARD_PID" -o args= 2>/dev/null || true)"; \
		if printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])(kubectl|oc)([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])port-forward([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "-n $$NS" && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "svc/$(E2E_RELEASE)-frontend"; then \
			kill "$$PORT_FORWARD_PID" >/dev/null 2>&1 || true; \
		else \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
		fi; \
	}; \
	cleanup_port_forward() { \
		if [ "$$KEEP_PORT_FORWARD" = "true" ]; then \
			return 0; \
		fi; \
		stop_port_forward; \
	}; \
	trap 'cleanup_port_forward' EXIT INT TERM; \
	echo "Using namespace: $$NS"; \
	cluster_login; \
	aoai_fetch_creds; \
	ensure_namespace "$$NS"; \
	create_or_update_aoai_secret "$$NS"; \
	ensure_db_secret_for_e2e_namespace "$$NS"; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	PORT_FORWARD_PID=""; \
	PORT_FORWARD_LOG=""; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ "$${AKS_EXPOSURE_MODE:-}" = "none" ]; then \
		PORT_FORWARD_LOG="/tmp/sre-e2e-$$NS-frontend-port-forward.log"; \
		nohup "$$KUBE_CLI" -n "$$NS" port-forward "svc/$(E2E_RELEASE)-frontend" "$(AKS_LOCAL_PORT_FORWARD_PORT):$(FRONTEND_PORT)" >"$$PORT_FORWARD_LOG" 2>&1 & \
		PORT_FORWARD_PID=$$!; \
		sleep 2; \
		if ! kill -0 "$$PORT_FORWARD_PID" >/dev/null 2>&1; then \
			echo "Local frontend port-forward failed to start."; \
			echo "Port-forward log: $$PORT_FORWARD_LOG"; \
			sed -n '1,120p' "$$PORT_FORWARD_LOG" || true; \
			exit 1; \
		fi; \
	fi; \
	mkdir -p "$$(dirname "$(E2E_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nCLUSTER_FLAVOR=%s\nDEPLOYED_AKS_EXPOSURE_MODE=%s\nPORT_FORWARD_PID=%s\nPORT_FORWARD_LOG=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$(CLUSTER_FLAVOR)" "$${AKS_EXPOSURE_MODE:-}" "$$PORT_FORWARD_PID" "$$PORT_FORWARD_LOG" > "$(E2E_METADATA_FILE)"; \
	probe_readiness "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	KEEP_PORT_FORWARD=true; \
	echo "Manual E2E environment is ready."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Probe status: 200"; \
	echo "Metadata saved to $(E2E_METADATA_FILE)"

e2e-azure-route-refresh: env-check ## Refresh the selected e2e namespace (NS=... or $(E2E_METADATA_FILE))
	@set -eo pipefail; \
	if [ -n "$(E2E_MISSING_VARS)" ]; then \
		echo "Missing required env vars. Export: $(E2E_REQUIRED_VARS) (or set them in $(E2E_ENV_FILE))."; \
		exit 1; \
	fi; \
	export TURNSTILE_TEST_MODE="$(TURNSTILE_TEST_MODE)"; \
	export LOCAL_TEST_VERIFICATION_ENABLED="$(LOCAL_TEST_VERIFICATION_ENABLED)"; \
	if [ -n "$${NS:-}" ]; then \
		TARGET_NS="$$NS"; \
		if [ -f "$(E2E_METADATA_FILE)" ]; then \
			METADATA_NS="$$(sed -n 's/^NS=//p' "$(E2E_METADATA_FILE)")"; \
			if [ "$$METADATA_NS" = "$$TARGET_NS" ]; then \
				PORT_FORWARD_PID="$$(sed -n 's/^PORT_FORWARD_PID=//p' "$(E2E_METADATA_FILE)")"; \
				PORT_FORWARD_LOG="$$(sed -n 's/^PORT_FORWARD_LOG=//p' "$(E2E_METADATA_FILE)")"; \
				DEPLOYED_AKS_EXPOSURE_MODE="$$(sed -n 's/^DEPLOYED_AKS_EXPOSURE_MODE=//p' "$(E2E_METADATA_FILE)")"; \
			fi; \
		fi; \
	elif [ -f "$(E2E_METADATA_FILE)" ]; then \
		. "$(E2E_METADATA_FILE)"; \
		TARGET_NS="$$NS"; \
	else \
		echo "Set NS=<namespace> or run e2e-azure-route-up first (needs $(E2E_METADATA_FILE))."; \
		exit 1; \
	fi; \
	if [ -z "$(strip $(PROD_NAMESPACE))" ]; then \
		echo "REFUSED: PROD_NAMESPACE must be configured before refreshing an E2E namespace."; \
		exit 1; \
	fi; \
	if [ "$$TARGET_NS" = "$(PROD_NAMESPACE)" ]; then \
		echo "REFUSED: e2e-azure-route-refresh cannot target the production namespace $$TARGET_NS."; \
		exit 1; \
	fi; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ -z "$(AKS_EXPOSURE_MODE_EXPLICIT)" ] && [ -n "$${DEPLOYED_AKS_EXPOSURE_MODE:-}" ]; then \
		export AKS_EXPOSURE_MODE="$$DEPLOYED_AKS_EXPOSURE_MODE"; \
	elif [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ -z "$(AKS_EXPOSURE_MODE_EXPLICIT)" ]; then \
		export AKS_EXPOSURE_MODE="$(AKS_E2E_EXPOSURE_MODE)"; \
	fi; \
	. scripts/select-deploy.sh; \
	TS=$$(date +%Y%m%d-%H%M%S); \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ]; then \
		TAG="$${TAG:-latest}"; \
		if aks_e2e_push_dev_images_enabled && [ "$$TAG" = "latest" ]; then \
			SHORT_SHA="$${GIT_SHORT_SHA:-$$(git rev-parse --short=12 HEAD 2>/dev/null || printf manual)}"; \
			TAG="$${AKS_E2E_DEV_IMAGE_TAG:-e2e-$$TS-$$SHORT_SHA-$(AKS_E2E_DEV_IMAGE_TAG_SUFFIX)}"; \
			echo "AKS E2E dev-image fallback enabled; using GHCR tag $$TAG"; \
		fi; \
	else \
		TAG="e2e$$TS"; \
	fi; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ "$$TAG" = "latest" ]; then \
		echo "WARNING: TAG=latest uses GHCR latest, which only updates on semver tag publish."; \
		echo "Publish a fresh semver release tag before e2e when you need the newest main changes."; \
	fi; \
	PROBE_TOKEN="probe-$$TS"; \
	if [ -n "$${TURNSTILE_TEST_MODE:-}" ]; then \
		export LOCAL_TEST_VERIFICATION_ENABLED="$${LOCAL_TEST_VERIFICATION_ENABLED:-true}"; \
	fi; \
	stop_port_forward() { \
		if [ -z "$${PORT_FORWARD_PID:-}" ]; then \
			return 0; \
		fi; \
		if ! printf '%s\n' "$$PORT_FORWARD_PID" | grep -Eq '^[0-9]+$$'; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		if ! ps -p "$$PORT_FORWARD_PID" >/dev/null 2>&1; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		PORT_FORWARD_CMD="$$(ps -p "$$PORT_FORWARD_PID" -o args= 2>/dev/null || true)"; \
		if printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])(kubectl|oc)([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])port-forward([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "-n $$TARGET_NS" && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "svc/$(E2E_RELEASE)-frontend"; then \
			kill "$$PORT_FORWARD_PID" >/dev/null 2>&1 || true; \
		else \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
		fi; \
	}; \
	echo "Refreshing namespace: $$TARGET_NS (image tag $$TAG)"; \
	stop_port_forward; \
	cluster_login; \
	if ! "$$KUBE_CLI" get "namespace/$$TARGET_NS" >/dev/null 2>&1; then \
		echo "Namespace $$TARGET_NS does not exist. Run make e2e-azure-route-up first."; \
		exit 1; \
	fi; \
	aoai_fetch_creds; \
	create_or_update_aoai_secret "$$TARGET_NS"; \
	ensure_db_secret_for_e2e_namespace "$$TARGET_NS"; \
	prepare_release_images "$$TARGET_NS" "$$TAG"; \
	helm_deploy_sre "$$TARGET_NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$TARGET_NS"; \
	PORT_FORWARD_PID=""; \
	PORT_FORWARD_LOG=""; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ "$$AKS_EXPOSURE_MODE" = "none" ]; then \
		PORT_FORWARD_LOG="/tmp/sre-e2e-$$TARGET_NS-frontend-port-forward.log"; \
		nohup "$$KUBE_CLI" -n "$$TARGET_NS" port-forward "svc/$(E2E_RELEASE)-frontend" "$(AKS_LOCAL_PORT_FORWARD_PORT):$(FRONTEND_PORT)" >"$$PORT_FORWARD_LOG" 2>&1 & \
		PORT_FORWARD_PID=$$!; \
		sleep 2; \
		if ! kill -0 "$$PORT_FORWARD_PID" >/dev/null 2>&1; then \
			echo "Local frontend port-forward failed to start."; \
			echo "Port-forward log: $$PORT_FORWARD_LOG"; \
			sed -n '1,120p' "$$PORT_FORWARD_LOG" || true; \
			exit 1; \
		fi; \
	fi; \
	mkdir -p "$$(dirname "$(E2E_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nCLUSTER_FLAVOR=%s\nDEPLOYED_AKS_EXPOSURE_MODE=%s\nPORT_FORWARD_PID=%s\nPORT_FORWARD_LOG=%s\n' "$$TARGET_NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$(CLUSTER_FLAVOR)" "$${AKS_EXPOSURE_MODE:-}" "$$PORT_FORWARD_PID" "$$PORT_FORWARD_LOG" > "$(E2E_METADATA_FILE)"; \
	probe_readiness "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	echo "E2E namespace refreshed."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Probe status: 200"; \
	echo "Metadata saved to $(E2E_METADATA_FILE)"

e2e-azure-route-down: ## Delete temporary Azure OpenAI e2e namespace (uses NS=... or metadata file)
	@set -e; \
	if [ -n "$${NS:-}" ]; then \
		TARGET_NS="$$NS"; \
	elif [ -f "$(E2E_METADATA_FILE)" ]; then \
		. "$(E2E_METADATA_FILE)"; \
		TARGET_NS="$$NS"; \
	else \
		echo "Set NS=<namespace> or run e2e-azure-route-up first."; \
		exit 1; \
	fi; \
	if [ "$$TARGET_NS" = "$(PROD_NAMESPACE)" ]; then \
		echo "REFUSED: $$TARGET_NS is the production namespace."; \
		echo "Use 'make prod-down' (with confirmation) to delete it."; \
		exit 1; \
	fi; \
	stop_port_forward() { \
		if [ -z "$${PORT_FORWARD_PID:-}" ]; then \
			return 0; \
		fi; \
		if ! printf '%s\n' "$$PORT_FORWARD_PID" | grep -Eq '^[0-9]+$$'; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		if ! ps -p "$$PORT_FORWARD_PID" >/dev/null 2>&1; then \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
			return 0; \
		fi; \
		PORT_FORWARD_CMD="$$(ps -p "$$PORT_FORWARD_PID" -o args= 2>/dev/null || true)"; \
		if printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])(kubectl|oc)([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Eq '(^|[[:space:]])port-forward([[:space:]]|$$)' && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "-n $$TARGET_NS" && \
		   printf '%s\n' "$$PORT_FORWARD_CMD" | grep -Fq -- "svc/$(E2E_RELEASE)-frontend"; then \
			kill "$$PORT_FORWARD_PID" >/dev/null 2>&1 || true; \
		else \
			echo "Skipping stale or unexpected port-forward PID $$PORT_FORWARD_PID"; \
		fi; \
	}; \
	stop_port_forward; \
	. scripts/select-deploy.sh; \
	echo "Deleting namespace $$TARGET_NS"; \
	"$$KUBE_CLI" delete namespace "$$TARGET_NS" --wait=false >/dev/null; \
	"$$KUBE_CLI" wait --for=delete "namespace/$$TARGET_NS" --timeout=10m >/dev/null || true; \
	if [ -f "$(E2E_METADATA_FILE)" ]; then rm -f "$(E2E_METADATA_FILE)"; fi; \
	echo "Temporary e2e environment removed."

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
# Production namespace (stable deployment, shared cluster + AOAI)
# ──────────────────────────────────────────────
prod-up: env-check ## Deploy to the stable production namespace on the selected cluster
	@set -e; \
	. scripts/select-deploy.sh; \
	require_prod_db_secret_name; \
	NS="$(PROD_NAMESPACE)"; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ]; then TAG="$${TAG:-latest}"; else TAG="prod$$(date +%Y%m%d-%H%M%S)"; fi; \
	PROBE_TOKEN="probe-prod-$$(date +%s)"; \
	echo "Deploying to PRODUCTION namespace: $$NS"; \
	cluster_login; \
	ensure_namespace "$$NS"; \
	require_db_secret_exists_in_namespace "$$NS"; \
	aoai_fetch_creds; \
	create_or_update_aoai_secret "$$NS"; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	probe_readiness "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	$(MAKE) public-exposure-audit NS="$$NS"; \
	$(MAKE) db-mode-check NS="$$NS"; \
	$(MAKE) db-port-forward-check NS="$$NS"; \
	mkdir -p "$$(dirname "$(PROD_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nCLUSTER_FLAVOR=%s\nDEPLOYED_AKS_EXPOSURE_MODE=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$(CLUSTER_FLAVOR)" "$(if $(filter aks,$(CLUSTER_FLAVOR)),$(AKS_EXPOSURE_MODE),)" > "$(PROD_METADATA_FILE)"; \
	echo "Production deployment ready."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Metadata saved to $(PROD_METADATA_FILE)"

prod-up-tag: env-check ## Deploy to production namespace with explicit semver TAG (e.g. TAG=v0.1.0)
	@set -e; \
	if [ -z "$${TAG:-}" ]; then \
		echo "TAG is required. Example: make prod-up-tag TAG=v0.1.0"; \
		exit 1; \
	fi; \
	if [[ ! "$$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$$ ]]; then \
		echo "TAG must follow semver with v prefix (example: v0.1.0)."; \
		exit 1; \
	fi; \
	. scripts/select-deploy.sh; \
	require_prod_db_secret_name; \
	NS="$(PROD_NAMESPACE)"; \
	PROBE_TOKEN="probe-prod-$$(echo "$$TAG" | tr -cd '[:alnum:]-')-$$(date +%s)"; \
	echo "Deploying semver release $$TAG to PRODUCTION namespace: $$NS"; \
	cluster_login; \
	ensure_namespace "$$NS"; \
	require_db_secret_exists_in_namespace "$$NS"; \
	aoai_fetch_creds; \
	create_or_update_aoai_secret "$$NS"; \
	prepare_release_images "$$NS" "$$TAG"; \
	helm_deploy_sre "$$NS" "$$TAG" "$$PROBE_TOKEN"; \
	wait_for_rollout "$$NS"; \
	probe_readiness "$$DEPLOY_SCHEME" "$$DEPLOY_HOST" "$$PROBE_TOKEN"; \
	$(MAKE) public-exposure-audit NS="$$NS"; \
	$(MAKE) db-mode-check NS="$$NS"; \
	$(MAKE) db-port-forward-check NS="$$NS"; \
	mkdir -p "$$(dirname "$(PROD_METADATA_FILE)")"; \
	printf 'NS=%s\nRELEASE=%s\nURL=%s\nTAG=%s\nCLUSTER_FLAVOR=%s\nDEPLOYED_AKS_EXPOSURE_MODE=%s\n' "$$NS" "$(E2E_RELEASE)" "$$DEPLOY_SCHEME://$$DEPLOY_HOST" "$$TAG" "$(CLUSTER_FLAVOR)" "$(if $(filter aks,$(CLUSTER_FLAVOR)),$(AKS_EXPOSURE_MODE),)" > "$(PROD_METADATA_FILE)"; \
	echo "Production deployment ready."; \
	echo "URL: $$DEPLOY_SCHEME://$$DEPLOY_HOST"; \
	echo "Probe status: 200"; \
	echo "Metadata saved to $(PROD_METADATA_FILE)"

prod-down: ## Delete production namespace (REQUIRES CONFIRMATION – type namespace name)
	@set -e; \
	NS="$(PROD_NAMESPACE)"; \
	echo ""; \
	echo "╔═══════════════════════════════════════════════════════╗"; \
	echo "║  WARNING: You are about to delete the PRODUCTION     ║"; \
	echo "║  namespace '$$NS'.                                   ║"; \
	echo "║                                                       ║"; \
	echo "║  This will destroy ALL resources in that namespace.   ║"; \
	echo "║  The Azure OpenAI deployment will NOT be affected.    ║"; \
	echo "╚═══════════════════════════════════════════════════════╝"; \
	echo ""; \
	printf "Type the namespace name to confirm deletion: "; \
	read CONFIRM; \
	if [ "$$CONFIRM" != "$$NS" ]; then \
		echo "Confirmation failed. Expected '$$NS', got '$$CONFIRM'."; \
		exit 1; \
	fi; \
	. scripts/select-deploy.sh; \
	echo "Deleting production namespace $$NS"; \
	"$$KUBE_CLI" delete namespace "$$NS" --wait=false >/dev/null; \
	"$$KUBE_CLI" wait --for=delete "namespace/$$NS" --timeout=10m >/dev/null || true; \
	if [ -f "$(PROD_METADATA_FILE)" ]; then rm -f "$(PROD_METADATA_FILE)"; fi; \
	echo "Production namespace removed. Azure OpenAI resources remain intact."

prod-status: ## Show production namespace status (pods plus active public edge)
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$(PROD_NAMESPACE)"; \
	EFFECTIVE_AKS_EXPOSURE_MODE="$(AKS_EXPOSURE_MODE)"; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ -z "$(AKS_EXPOSURE_MODE_EXPLICIT)" ] && [ -f "$(PROD_METADATA_FILE)" ]; then \
		DEPLOYED_AKS_EXPOSURE_MODE=""; \
		. "$(PROD_METADATA_FILE)"; \
		if [ -n "$$DEPLOYED_AKS_EXPOSURE_MODE" ]; then \
			EFFECTIVE_AKS_EXPOSURE_MODE="$$DEPLOYED_AKS_EXPOSURE_MODE"; \
		fi; \
	fi; \
	if ! "$$KUBE_CLI" get namespace "$$NS" >/dev/null 2>&1; then \
		echo "Production namespace '$$NS' does not exist. Run 'make prod-up' to create it."; \
		exit 0; \
	fi; \
	echo "Namespace: $$NS"; \
	echo "Cluster flavor: $(CLUSTER_FLAVOR)"; \
	echo ""; \
	echo "Pods:"; \
	"$$KUBE_CLI" -n "$$NS" get pods -o wide 2>/dev/null || echo "  (no pods)"; \
	echo ""; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ "$$EFFECTIVE_AKS_EXPOSURE_MODE" = "gateway" ]; then \
		echo "Gateway resources:"; \
		"$$KUBE_CLI" -n "$$NS" get gateway,httproute,certificate 2>/dev/null || echo "  (no gateway resources)"; \
	elif [ "$(CLUSTER_FLAVOR)" = "aks" ]; then \
		echo "Frontend service:"; \
		"$$KUBE_CLI" -n "$$NS" get "svc/$(E2E_RELEASE)-frontend" 2>/dev/null || echo "  (no frontend service)"; \
	else \
		echo "Route:"; \
		"$$KUBE_CLI" -n "$$NS" get route 2>/dev/null || echo "  (no routes)"; \
	fi; \
	echo ""; \
	echo "Deployments:"; \
	"$$KUBE_CLI" -n "$$NS" get deployments 2>/dev/null || echo "  (no deployments)"

geneva-suppression-check: ## Require explicit confirmation that Geneva suppression is active for ARO only
	@if [ "$(CLUSTER_FLAVOR)" = "aro" ] && [ "$(GENEVA_SUPPRESSION_RULE_ACTIVE)" != "true" ]; then \
		echo "Set GENEVA_SUPPRESSION_RULE_ACTIVE=true after verifying Geneva suppression is active for the target ARO cluster/resource group (ARO_CLUSTER, ARO_RG)."; \
		exit 1; \
	fi

public-exposure-audit: ## Verify frontend edge exists and backend remains private ClusterIP
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$${NS:-$(PROD_NAMESPACE)}"; \
	RELEASE="$${RELEASE:-$(E2E_RELEASE)}"; \
	FRONT_SVC="$$RELEASE-frontend"; \
	BACK_SVC="$$RELEASE-backend"; \
	EFFECTIVE_AKS_EXPOSURE_MODE="$(AKS_EXPOSURE_MODE)"; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ] && [ -z "$(AKS_EXPOSURE_MODE_EXPLICIT)" ] && [ -f "$(PROD_METADATA_FILE)" ]; then \
		DEPLOYED_AKS_EXPOSURE_MODE=""; \
		. "$(PROD_METADATA_FILE)"; \
		if [ -n "$$DEPLOYED_AKS_EXPOSURE_MODE" ]; then \
			EFFECTIVE_AKS_EXPOSURE_MODE="$$DEPLOYED_AKS_EXPOSURE_MODE"; \
		fi; \
	fi; \
	echo "Auditing exposure in namespace $$NS (release $$RELEASE, flavor $(CLUSTER_FLAVOR))"; \
	if [ "$(CLUSTER_FLAVOR)" = "aks" ]; then \
		if "$$KUBE_CLI" -n "$$NS" get "ingress/$$RELEASE" >/dev/null 2>&1; then \
			echo "Unexpected frontend ingress found: $$RELEASE"; \
			exit 1; \
		fi; \
		if "$$KUBE_CLI" -n "$$NS" get "ingress/$$RELEASE-backend" >/dev/null 2>&1; then \
			echo "Unexpected backend ingress found: $$RELEASE-backend"; \
			exit 1; \
		fi; \
		if [ "$$EFFECTIVE_AKS_EXPOSURE_MODE" = "gateway" ]; then \
			"$$KUBE_CLI" -n "$$NS" get "gateway/$$RELEASE" >/dev/null; \
			"$$KUBE_CLI" -n "$$NS" get "httproute/$$RELEASE" >/dev/null; \
			"$$KUBE_CLI" -n "$$NS" get "httproute/$$RELEASE-redirect" >/dev/null; \
			CERT_LIST=$$("$$KUBE_CLI" -n "$$NS" get certificate -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.spec.secretName}{"\n"}{end}'); \
			CERT_FOUND=0; \
			for CERT_ENTRY in $$CERT_LIST; do \
				CERT_SECRET=$${CERT_ENTRY#*|}; \
				if [ "$$CERT_SECRET" = "$(AKS_GATEWAY_TLS_SECRET_NAME)" ]; then \
					CERT_FOUND=1; \
					break; \
				fi; \
			done; \
			if [ "$$CERT_FOUND" -ne 1 ]; then \
				echo "Gateway certificate must exist for TLS secret $(AKS_GATEWAY_TLS_SECRET_NAME) in namespace $$NS"; \
				exit 1; \
			fi; \
			FRONT_TYPE=$$("$$KUBE_CLI" -n "$$NS" get "svc/$$FRONT_SVC" -o jsonpath='{.spec.type}'); \
			if [ "$$FRONT_TYPE" != "ClusterIP" ]; then \
				echo "Frontend service type must be ClusterIP in AKS gateway mode, found $$FRONT_TYPE"; \
				exit 1; \
			fi; \
		else \
			FRONT_TYPE=$$("$$KUBE_CLI" -n "$$NS" get "svc/$$FRONT_SVC" -o jsonpath='{.spec.type}'); \
			if [ "$$FRONT_TYPE" != "LoadBalancer" ]; then \
				echo "Frontend service type must be LoadBalancer on AKS publicService mode, found $$FRONT_TYPE"; \
				exit 1; \
			fi; \
			FRONT_PORT=$$("$$KUBE_CLI" -n "$$NS" get "svc/$$FRONT_SVC" -o jsonpath='{.spec.ports[0].port}'); \
			if [ "$$FRONT_PORT" != "80" ]; then \
				echo "Frontend service port must be 80 on AKS publicService mode, found $$FRONT_PORT"; \
				exit 1; \
			fi; \
		fi; \
	else \
		"$$KUBE_CLI" -n "$$NS" get "route/$$RELEASE" >/dev/null; \
		if "$$KUBE_CLI" -n "$$NS" get "route/$$RELEASE-backend" >/dev/null 2>&1; then \
			echo "Unexpected backend route found: $$RELEASE-backend"; \
			exit 1; \
		fi; \
	fi; \
	SVC_TYPE=$$("$$KUBE_CLI" -n "$$NS" get "svc/$$BACK_SVC" -o jsonpath='{.spec.type}'); \
	if [ "$$SVC_TYPE" != "ClusterIP" ]; then \
		echo "Backend service type must be ClusterIP, found $$SVC_TYPE"; \
		exit 1; \
	fi; \
	echo "Exposure audit passed: frontend edge exists, backend is internal-only."

db-mode-check: ## Verify deployed backend is wired for Azure SQL mode
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$${NS:-$(PROD_NAMESPACE)}"; \
	RELEASE="$${RELEASE:-$(E2E_RELEASE)}"; \
	DEPLOY="$${DEPLOY:-$$RELEASE-backend}"; \
	ERR_FILE="$$(mktemp /tmp/sre-db-mode-check-kube.err.XXXXXX)"; \
	trap 'rm -f "$$ERR_FILE"' EXIT INT TERM; \
	if ! "$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access deployment $$NS/$$DEPLOY."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	STORAGE_BACKEND=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='STORAGE_BACKEND')].value}"); \
	DB_SECRET_NAME=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.name}"); \
	DB_SECRET_KEY=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.key}"); \
	if [ "$$STORAGE_BACKEND" != "mssql" ]; then \
		echo "Expected STORAGE_BACKEND=mssql for $$NS/$$DEPLOY, found '$${STORAGE_BACKEND:-<unset>}'."; \
		exit 1; \
	fi; \
	if [ -z "$$DB_SECRET_NAME" ] || [ -z "$$DB_SECRET_KEY" ]; then \
		echo "DATABASE_URL secret ref not found on deployment $$NS/$$DEPLOY."; \
		echo "Make sure this release uses database.enabled=true."; \
		exit 1; \
	fi; \
	if ! "$$KUBE_CLI" -n "$$NS" get secret "$$DB_SECRET_NAME" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access secret $$NS/$$DB_SECRET_NAME."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	echo "DB mode check passed: $$NS/$$DEPLOY uses STORAGE_BACKEND=mssql with $$DB_SECRET_NAME/$$DB_SECRET_KEY."

db-port-forward-check: ## Verify backend-to-DB path through local oc port-forward fallback
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$${NS:-$(PROD_NAMESPACE)}"; \
	RELEASE="$${RELEASE:-$(E2E_RELEASE)}"; \
	LOCAL_PORT="$${LOCAL_PORT:-18080}"; \
	BACK_PORT="$${BACK_PORT:-8080}"; \
	SVC="$$RELEASE-backend"; \
	echo "Running DB check via port-forward: $$NS/$$SVC -> 127.0.0.1:$$LOCAL_PORT"; \
	"$$KUBE_CLI" -n "$$NS" get "svc/$$SVC" >/dev/null; \
	"$$KUBE_CLI" -n "$$NS" port-forward "svc/$$SVC" "$$LOCAL_PORT:$$BACK_PORT" >/tmp/sre-db-port-forward.log 2>&1 & \
	PID=$$!; \
	trap 'kill $$PID >/dev/null 2>&1 || true' EXIT INT TERM; \
	READY=0; \
	i=0; \
	while [ $$i -lt 40 ]; do \
		CODE=$$(curl -s -o /tmp/sre-db-port-forward-response.json -w '%{http_code}' "http://127.0.0.1:$$LOCAL_PORT/api/scores?difficulty=easy" || true); \
		if [ "$$CODE" = "200" ]; then \
			READY=1; \
			break; \
		fi; \
		i=$$((i + 1)); \
		sleep 1; \
	done; \
	if [ "$$READY" -ne 1 ]; then \
		echo "Port-forward DB check failed (expected 200 from /api/scores, got $$CODE)."; \
		echo "Port-forward log: /tmp/sre-db-port-forward.log"; \
		exit 1; \
	fi; \
	echo "Port-forward DB check passed."

db-inspect: install-backend ## Inspect DB rows from deployed backend (set SQL='...' for custom query)
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$${NS:-$(PROD_NAMESPACE)}"; \
	RELEASE="$${RELEASE:-$(E2E_RELEASE)}"; \
	DEPLOY="$${DEPLOY:-$$RELEASE-backend}"; \
	LIMIT="$${LIMIT:-10}"; \
	QUERY="$${SQL:-}"; \
	REPORT_NAME="$${REPORT:-}"; \
	ERR_FILE="$$(mktemp /tmp/sre-db-inspect-kube.err.XXXXXX)"; \
	trap 'rm -f "$$ERR_FILE"' EXIT INT TERM; \
	if ! "$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access deployment $$NS/$$DEPLOY."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	DB_SECRET_NAME=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.name}"); \
	DB_SECRET_KEY=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.key}"); \
	if [ -z "$$DB_SECRET_NAME" ] || [ -z "$$DB_SECRET_KEY" ]; then \
		echo "DATABASE_URL secret ref not found on deployment $$NS/$$DEPLOY."; \
		echo "Make sure this release uses database.enabled=true."; \
		exit 1; \
	fi; \
	if ! "$$KUBE_CLI" -n "$$NS" get secret "$$DB_SECRET_NAME" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access secret $$NS/$$DB_SECRET_NAME."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	ENCODED_DB_URL=$$("$$KUBE_CLI" -n "$$NS" get secret "$$DB_SECRET_NAME" -o jsonpath="{.data['$$DB_SECRET_KEY']}"); \
	if [ -z "$$ENCODED_DB_URL" ]; then \
		echo "Could not read key '$$DB_SECRET_KEY' from secret '$$DB_SECRET_NAME'."; \
		exit 1; \
	fi; \
	DB_URL=$$(printf '%s' "$$ENCODED_DB_URL" | base64 --decode 2>/dev/null || printf '%s' "$$ENCODED_DB_URL" | base64 -D 2>/dev/null || true); \
	if [ -z "$$DB_URL" ]; then \
		echo "Failed to decode DATABASE_URL from secret '$$DB_SECRET_NAME'."; \
		exit 1; \
	fi; \
	echo "Inspecting DB for $$NS/$$DEPLOY (secret: $$DB_SECRET_NAME, key: $$DB_SECRET_KEY)"; \
	NODE_PATH="$(CURDIR)/$(BACKEND_DIR)/node_modules" \
	DATABASE_URL="$$DB_URL" \
	LIMIT="$$LIMIT" \
	REPORT="$$REPORT_NAME" \
	SQL="$$QUERY" \
	node scripts/db-inspect.cjs

db-inspect-live: ## Inspect DB rows from inside the deployed backend pod (bypasses local SQL firewall)
	@set -e; \
	. scripts/select-deploy.sh; \
	NS="$${NS:-$(PROD_NAMESPACE)}"; \
	RELEASE="$${RELEASE:-$(E2E_RELEASE)}"; \
	DEPLOY="$${DEPLOY:-$$RELEASE-backend}"; \
	LIMIT="$${LIMIT:-10}"; \
	QUERY="$${SQL:-}"; \
	REPORT_NAME="$${REPORT:-}"; \
	DB_SECRET_NAME=""; \
	DB_SECRET_KEY=""; \
	ERR_FILE="$$(mktemp /tmp/sre-db-inspect-live-kube.err.XXXXXX)"; \
	trap 'rm -f "$$ERR_FILE"' EXIT INT TERM; \
	if ! "$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access deployment $$NS/$$DEPLOY."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	DB_SECRET_NAME=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.name}"); \
	DB_SECRET_KEY=$$("$$KUBE_CLI" -n "$$NS" get deployment "$$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name=='DATABASE_URL')].valueFrom.secretKeyRef.key}"); \
	if [ -z "$$DB_SECRET_NAME" ] || [ -z "$$DB_SECRET_KEY" ]; then \
		echo "DATABASE_URL secret ref not found on deployment $$NS/$$DEPLOY."; \
		echo "Make sure this release uses database.enabled=true."; \
		exit 1; \
	fi; \
	if ! "$$KUBE_CLI" -n "$$NS" get secret "$$DB_SECRET_NAME" >/dev/null 2>"$$ERR_FILE"; then \
		echo "Cannot access secret $$NS/$$DB_SECRET_NAME."; \
		cat "$$ERR_FILE"; \
		exit 1; \
	fi; \
	echo "Inspecting DB live for $$NS/$$DEPLOY via in-cluster node (secret: $$DB_SECRET_NAME, key: $$DB_SECRET_KEY)"; \
	"$$KUBE_CLI" -n "$$NS" exec -i "deploy/$$DEPLOY" -- \
		env LIMIT="$$LIMIT" REPORT="$$REPORT_NAME" SQL="$$QUERY" node - < scripts/db-inspect.cjs

db-admin-stats: ## Show player-only attempt/completion stats by difficulty
	@REPORT=player-completion SQL= $(MAKE) db-inspect NS="$(NS)" RELEASE="$(RELEASE)" DEPLOY="$(DEPLOY)" LIMIT="$(LIMIT)"

db-admin-stats-live: ## Show player-only attempt/completion stats by difficulty inside backend pod
	@REPORT=player-completion SQL= $(MAKE) db-inspect-live NS="$(NS)" RELEASE="$(RELEASE)" DEPLOY="$(DEPLOY)" LIMIT="$(LIMIT)"

prod-up-final: geneva-suppression-check env-check ## Deploy final env then run exposure + DB fallback checks
	@set -e; \
	if [ -z "$(DB_SECRET_NAME)" ]; then \
		echo "DB_SECRET_NAME is required for final deployment with STORAGE_BACKEND=mssql."; \
		exit 1; \
	fi; \
	$(MAKE) prod-up DB_SECRET_NAME="$(DB_SECRET_NAME)"; \
	$(MAKE) public-exposure-audit NS="$(PROD_NAMESPACE)"; \
	$(MAKE) db-mode-check NS="$(PROD_NAMESPACE)"; \
	$(MAKE) db-port-forward-check NS="$(PROD_NAMESPACE)"

# ──────────────────────────────────────────────
# Build & Run
# ──────────────────────────────────────────────
build: ## Build the Next.js production bundle
	cd $(FRONTEND_DIR) && npm run build

dev: ## Start Next.js dev server
	cd $(FRONTEND_DIR) && npm run dev

start: build ## Build and start production server
	cd $(FRONTEND_DIR) && npm run start

capture-readme-hero: ## Generate README gameplay hero GIF from local mock flow
	node scripts/capture-readme-hero.mjs

# ──────────────────────────────────────────────
# Docker
# ──────────────────────────────────────────────
docker-build-frontend: ## Build frontend Docker image
	@if [ -z "$(BUN_VERSION)" ]; then echo "BUN_VERSION is required; set BUN_VERSION or provide a non-empty .bun-version." >&2; exit 1; fi
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(FRONTEND_DIR)/Dockerfile -t sre-simulator-frontend .

docker-build-backend: ## Build backend Docker image
	@if [ -z "$(BUN_VERSION)" ]; then echo "BUN_VERSION is required; set BUN_VERSION or provide a non-empty .bun-version." >&2; exit 1; fi
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(BACKEND_DIR)/Dockerfile -t sre-simulator-backend .

docker-build: docker-build-frontend docker-build-backend ## Build all Docker images

# ──────────────────────────────────────────────
# Aggregate targets
# ──────────────────────────────────────────────
pre-commit: ## Run pre-commit hooks on all files
	pre-commit run --all-files

all: validate security build ## Full CI pipeline: lint + typecheck + security + build

# ──────────────────────────────────────────────
# Infrastructure (delegates to infra/Makefile)
# ──────────────────────────────────────────────
tf-bootstrap: ## Create Azure Storage for Terraform remote state (one-time)
	$(MAKE) -C infra tf-bootstrap

tf-pull-secret: ## Extract pull secret JSON from a private env source for Terraform
	$(MAKE) -C infra tf-pull-secret

tf-preflight: ## Run Azure preflight checks for final isolated environment
	$(MAKE) -C infra tf-preflight

tf-init: ## Terraform init (see infra/Makefile for options)
	$(MAKE) -C infra tf-init

tf-init-local: ## Terraform init without remote backend (validation/testing only)
	$(MAKE) -C infra tf-init-local

tf-init-isolated: ## Terraform init with per-owner isolated state key
	$(MAKE) -C infra tf-init-isolated

tf-validate: ## Validate Terraform configuration
	$(MAKE) -C infra tf-validate

tf-fmt: ## Format Terraform files
	$(MAKE) -C infra tf-fmt

tf-test: ## Run Terraform unit tests (no credentials needed)
	$(MAKE) -C infra tf-test

tf-plan: ## Terraform plan
	$(MAKE) -C infra tf-plan

tf-apply: ## Terraform apply
	$(MAKE) -C infra tf-apply

tf-destroy: ## Terraform destroy
	$(MAKE) -C infra tf-destroy

tf-kubeconfig: ## Extract kubeconfig from ARO cluster
	$(MAKE) -C infra tf-kubeconfig

tf-output: ## Show all Terraform outputs
	$(MAKE) -C infra tf-output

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
