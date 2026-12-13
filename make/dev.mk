##@ Local development

WORKTREE_CLEANUP_ROOT ?= $(shell dirname "$$(git rev-parse --path-format=absolute --git-common-dir)")
WORKTREE_CLEANUP_DAYS ?= 14
WORKTREE_CLEANUP_LABEL ?= com.tuxerrante.sresimulator.worktree-cleanup
WORKTREE_CLEANUP_PLIST ?= $(HOME)/Library/LaunchAgents/$(WORKTREE_CLEANUP_LABEL).plist
WORKTREE_CLEANUP_LOG_DIR ?= $(HOME)/Library/Logs/sresimulator

MSSQL_SA_PASSWORD ?=
MSSQL_DATABASE_URL ?=
export MSSQL_SA_PASSWORD MSSQL_DATABASE_URL

POSTGRES_LOCAL_URL ?= postgres://sresimulator@localhost:5432/sresimulator

.PHONY: cleanup-worktrees-dry-run cleanup-worktrees install-weekly-worktree-cleanup \
        uninstall-weekly-worktree-cleanup dev build start capture-readme-hero dev-db \
        require-mssql-sa-password dev-db-mssql smoke-local-vertex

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

dev: ## Start Next.js dev server
	cd $(FRONTEND_DIR) && npm run dev

build: ## Build the Next.js production bundle
	cd $(FRONTEND_DIR) && npm run build

start: build ## Build and start production server
	cd $(FRONTEND_DIR) && npm run start

capture-readme-hero: ## Generate README gameplay hero GIF from local mock flow
	node scripts/capture-readme-hero.mjs

dev-db: ## Start the local Postgres container (the default storage backend)
	@set -e; \
	docker compose up -d --wait postgres; \
	echo "Postgres is ready at $(POSTGRES_LOCAL_URL)"; \
	echo "backend/.env.local.example sets STORAGE_BACKEND=postgres and this DATABASE_URL."

require-mssql-sa-password:
	@if [ -z "$${MSSQL_SA_PASSWORD:-}" ]; then \
		echo "MSSQL_SA_PASSWORD is required for local SQL Edge flows."; \
		echo "Set it in your shell or an untracked env file such as $(BACKEND_DIR)/.env.local."; \
		exit 1; \
	fi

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
