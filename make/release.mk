##@ Release and images

.PHONY: release-prepare release-verify release-tag image-build

release-prepare: ## Update semver surfaces for a release tag
	@set -euo pipefail; \
	if [ -z "$${TAG:-}" ]; then \
		echo "TAG is required. Example: make release-prepare TAG=v0.1.3"; \
		exit 1; \
	fi; \
	node scripts/release-version-sync.mjs prepare --tag "$$TAG"

release-verify: ## Verify semver surfaces for a release tag
	@set -euo pipefail; \
	if [ -z "$${TAG:-}" ]; then \
		echo "TAG is required. Example: make release-verify TAG=v0.1.3"; \
		exit 1; \
	fi; \
	node scripts/release-version-sync.mjs verify --tag "$$TAG"

release-tag: ## Tag the checked-out commit of main and push the tag
	@TAG="$${TAG:-}" bash scripts/release-tag.sh

image-build: ## Build the frontend and backend Docker images locally
	@if [ -z "$(BUN_VERSION)" ]; then echo "BUN_VERSION is required; set BUN_VERSION or provide a non-empty .bun-version." >&2; exit 1; fi
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(FRONTEND_DIR)/Dockerfile -t sre-simulator-frontend .
	docker build --build-arg BUN_VERSION=$(BUN_VERSION) -f $(BACKEND_DIR)/Dockerfile -t sre-simulator-backend .
