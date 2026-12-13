##@ Quality gates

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
LIVE_E2E_BASE_URL ?=
LIVE_E2E_AUTH_SESSION_SECRET ?=
LIVE_E2E_ARTIFACT_DIR ?= data/playwright-live-e2e
LIVE_E2E_VIEWER_PREFIX ?= live-e2e

.PHONY: fmt fmt-check lint lint-ts lint-backend lint-yaml lint-md lint-unused-exports typecheck \
        typecheck-backend validate security audit lockfile-lint gitleaks grype test test-shell \
        test-integration quality-gate playwright-install test-e2e-live test-postgres test-mssql \
        require-mssql-database-url require-postgres-database-url smoke-backend-mssql \
        smoke-backend-postgres pre-commit all

fmt: ## Auto-fix formatting (eslint, markdownlint)
	cd $(FRONTEND_DIR) && npx eslint --fix .
	cd $(BACKEND_DIR) && npx eslint --fix .
	npx markdownlint --fix '**/*.md' --ignore '**/node_modules/**'

fmt-check: ## Check formatting without modifying files
	cd $(FRONTEND_DIR) && npx eslint .
	cd $(BACKEND_DIR) && npx eslint .
	npx markdownlint '**/*.md' --ignore '**/node_modules/**'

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

typecheck: ## Run frontend TypeScript type checking
	cd $(FRONTEND_DIR) && rm -rf .next && npx tsc --noEmit

typecheck-backend: ## Run backend TypeScript type checking
	cd $(BACKEND_DIR) && npx tsc --noEmit

validate: lint typecheck typecheck-backend ## Run all linters + type checking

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

test-postgres: dev-db ## Run the store contract suite against the local Postgres container
	cd $(BACKEND_DIR) && STORAGE_BACKEND=postgres \
		DATABASE_URL="$${POSTGRES_DATABASE_URL:-$(POSTGRES_LOCAL_URL)}" \
		npx vitest run -c vitest.integration.config.ts

test-mssql: dev-db-mssql ## Run MSSQL integration tests against local SQL Edge container
	@set -e; \
	DATABASE_URL="$${MSSQL_DATABASE_URL:-}"; \
	if [ -z "$$DATABASE_URL" ]; then \
		DATABASE_URL="Server=localhost;Database=sresimulator;User Id=sa;Password=$${MSSQL_SA_PASSWORD};TrustServerCertificate=true"; \
	fi; \
	cd $(BACKEND_DIR) && STORAGE_BACKEND=mssql \
		DATABASE_URL="$$DATABASE_URL" \
		npx vitest run -c vitest.integration.config.ts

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

pre-commit: ## Run pre-commit hooks on all files
	pre-commit run --all-files

all: validate security build ## Full CI pipeline: lint + typecheck + security + build
