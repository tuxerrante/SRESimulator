##@ Release and images

.PHONY: release-prepare verify-release-version docker-build-frontend docker-build-backend \
        docker-build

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

docker-build-frontend: ## Build frontend Docker image
	@if [ -z "$(BUN_VERSION)" ]; then echo "BUN_VERSION is required; set BUN_VERSION or provide a non-empty .bun-version." >&2; exit 1; fi
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(FRONTEND_DIR)/Dockerfile -t sre-simulator-frontend .

docker-build-backend: ## Build backend Docker image
	@if [ -z "$(BUN_VERSION)" ]; then echo "BUN_VERSION is required; set BUN_VERSION or provide a non-empty .bun-version." >&2; exit 1; fi
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(BACKEND_DIR)/Dockerfile -t sre-simulator-backend .

docker-build: docker-build-frontend docker-build-backend ## Build all Docker images
