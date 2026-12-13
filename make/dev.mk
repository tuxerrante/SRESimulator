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

.PHONY: cleanup-worktrees install-weekly-worktree-cleanup uninstall-weekly-worktree-cleanup dev \
        capture-readme-hero dev-db dev-db-mssql

cleanup-worktrees: ## Remove generated artifacts from worktrees older than WORKTREE_CLEANUP_DAYS (DRY_RUN=1 previews)
	bash scripts/cleanup-old-worktrees.sh --root "$(WORKTREE_CLEANUP_ROOT)" --days "$(WORKTREE_CLEANUP_DAYS)"$(if $(DRY_RUN), --dry-run)

# Skips with a message off macOS. The `exit 0` ends this recipe line only.
define launchd_only
@if [ "$$(uname -s)" != "Darwin" ]; then \
		echo "$@ is only supported on macOS; skipping."; \
		exit 0; \
	elif ! command -v launchctl >/dev/null 2>&1; then \
		echo "launchctl not found; $@ requires macOS launchd. Skipping."; \
		exit 0; \
	fi
endef

install-weekly-worktree-cleanup: ## Install and load a weekly launchd cleanup job
	$(launchd_only)
	bash scripts/install-worktree-cleanup-launchd.sh --repo-root "$(WORKTREE_CLEANUP_ROOT)" --output "$(WORKTREE_CLEANUP_PLIST)" --log-dir "$(WORKTREE_CLEANUP_LOG_DIR)" --label "$(WORKTREE_CLEANUP_LABEL)"
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	launchctl bootstrap "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Installed weekly worktree cleanup at $(WORKTREE_CLEANUP_PLIST)"

uninstall-weekly-worktree-cleanup: ## Unload and remove the weekly launchd cleanup job
	$(launchd_only)
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	rm -f "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Removed weekly worktree cleanup from $(WORKTREE_CLEANUP_PLIST)"

dev: ## Start Next.js dev server
	cd $(FRONTEND_DIR) && npm run dev

capture-readme-hero: ## Generate README gameplay hero GIF from local mock flow
	node scripts/capture-readme-hero.mjs

dev-db: ## Start the local Postgres container (the default storage backend)
	@set -e; \
	docker compose up -d --wait postgres; \
	echo "Postgres is ready at $(POSTGRES_LOCAL_URL)"; \
	echo "backend/.env.local.example sets STORAGE_BACKEND=postgres and this DATABASE_URL."

dev-db-mssql: ## Start the Azure SQL Edge container for local MSSQL tests (needs MSSQL_SA_PASSWORD)
	@if [ -z "$${MSSQL_SA_PASSWORD:-}" ]; then \
		echo "MSSQL_SA_PASSWORD is required for local SQL Edge flows."; \
		echo "Set it in your shell or an untracked env file such as $(BACKEND_DIR)/.env.local."; \
		exit 1; \
	fi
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
