##@ General

FRONTEND_DIR := frontend
BACKEND_DIR := backend
E2E_PRIMARY_ENV_FILE ?= $(BACKEND_DIR)/.env.local
E2E_FALLBACK_ENV_FILE ?= $(BACKEND_DIR)/.env
E2E_ENV_FILE ?= $(if $(wildcard $(E2E_PRIMARY_ENV_FILE)),$(E2E_PRIMARY_ENV_FILE),$(if $(wildcard $(E2E_FALLBACK_ENV_FILE)),$(E2E_FALLBACK_ENV_FILE),$(E2E_PRIMARY_ENV_FILE)))
-include $(E2E_ENV_FILE)
BUN_VERSION ?= $(strip $(shell if [ -s .bun-version ]; then tr -d '\n' < .bun-version; fi))
E2E_RELEASE ?= sre-simulator
export E2E_RELEASE BUN_VERSION DB_SECRET_NAME

.PHONY: help install install-backend clean

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} \
		/^##@ / {printf "\n\033[1m%s\033[0m\n", substr($$0, 5); next} \
		/^[a-zA-Z0-9-]+:.*## / {printf "  \033[36m%-26s\033[0m %s\n", $$1, $$2}' \
		$(filter make/%.mk,$(MAKEFILE_LIST))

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
