##@ General

FRONTEND_DIR := frontend
BACKEND_DIR := backend

# Local settings for every deploy target, OCI and Azure alike: backend/.env.local,
# falling back to backend/.env. It is read as makefile syntax, so its KEY=value
# lines become make variables and win over the `?=` defaults in make/*.mk.
E2E_PRIMARY_ENV_FILE ?= $(BACKEND_DIR)/.env.local
E2E_FALLBACK_ENV_FILE ?= $(BACKEND_DIR)/.env
E2E_ENV_FILE ?= $(if $(wildcard $(E2E_PRIMARY_ENV_FILE)),$(E2E_PRIMARY_ENV_FILE),$(if $(wildcard $(E2E_FALLBACK_ENV_FILE)),$(E2E_FALLBACK_ENV_FILE),$(E2E_PRIMARY_ENV_FILE)))

# The keys make/oci.mk reads from .env.oci. .env.oci never beats the
# environment, so which of them the environment set is recorded here, with
# its value: the include below turns an environment value it also sets into a
# file one.
override OCI_ENV_VARS := DB_SECRET_NAME OCI_INGRESS_HOST OCI_EDGE OCI_PUBLIC_IP \
  OCI_NAMESPACE OCI_IMAGE_TAG OCI_BACKEND_IMAGE_REPOSITORY OCI_IMAGE_PULL_SECRET \
  OCI_KUBE_API_SERVER OCI_KUBE_CONTEXT OCI_AUTH_SECRET_NAME \
  OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_SECRET_KEY OCI_OPENROUTER_MODEL \
  OCI_OPENROUTER_MODEL_CHAT OCI_OPENROUTER_MODEL_COMMAND OCI_OPENROUTER_MODEL_SCENARIO \
  OCI_OPENROUTER_MODEL_PROBE OCI_OPENROUTER_FALLBACK_MODEL OCI_AI_MINUTE_MAX OCI_AI_DAILY_MAX OCI_GRAFANA_PROM_URL OCI_GRAFANA_PROM_USER OCI_GRAFANA_LOKI_URL \
  OCI_GRAFANA_LOKI_USER OCI_BACKUP_R2_ACCOUNT_ID OCI_BACKUP_R2_BUCKET OCI_BACKUP_R2_ENDPOINT \
  OCI_BACKUP_AGE_RECIPIENT OCI_BACKUP_OP_AGE_KEY OCI_BACKUP_OP_R2_READ_ITEM OCI_USAGE_GITHUB_USER
override OCI_ENV_FROM_ENV := $(foreach v,$(OCI_ENV_VARS),$(if $(filter environment%,$(origin $(v))),$(v)))
$(foreach v,$(OCI_ENV_FROM_ENV),$(eval override OCI_ENV_SAVED_$(v) := $$(value $(v))))

-include $(E2E_ENV_FILE)

BUN_VERSION ?= $(strip $(shell if [ -s .bun-version ]; then tr -d '\n' < .bun-version; fi))
# Helm release name used by every deploy target.
E2E_RELEASE ?= sre-simulator
export E2E_RELEASE BUN_VERSION DB_SECRET_NAME

.PHONY: help install clean

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} \
		/^##@ / {printf "\n\033[1m%s\033[0m\n", substr($$0, 5); next} \
		/^[a-zA-Z0-9-]+:.*## / {printf "  \033[36m%-26s\033[0m %s\n", $$1, $$2}' \
		$(filter make/%.mk,$(MAKEFILE_LIST))

# WORKSPACES narrows the install, e.g. CI jobs that only run backend suites.
WORKSPACES ?= $(FRONTEND_DIR) $(BACKEND_DIR)

install: ## Install Bun dependencies (WORKSPACES=backend for one) and the git hooks
	for dir in $(WORKSPACES); do (cd "$$dir" && bun install --frozen-lockfile) || exit 1; done
	@if [ "$$CI" = "true" ]; then \
		echo "CI detected; skipping pre-commit hook installation"; \
	elif command -v pre-commit >/dev/null 2>&1; then \
		pre-commit install --hook-type pre-commit --hook-type pre-push; \
	else \
		echo "pre-commit is required to install the mandatory local quality gate."; \
		echo "Install it with: python3 -m pip install --user pre-commit"; \
		exit 1; \
	fi

clean: ## Remove build artifacts and node_modules
	rm -rf $(FRONTEND_DIR)/.next $(FRONTEND_DIR)/node_modules
	rm -rf $(BACKEND_DIR)/dist $(BACKEND_DIR)/node_modules
