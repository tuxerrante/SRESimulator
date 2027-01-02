##@ Local development

WORKTREE_CLEANUP_ROOT ?= $(shell dirname "$$(git rev-parse --path-format=absolute --git-common-dir)")
WORKTREE_CLEANUP_DAYS ?= 14
WORKTREE_CLEANUP_LABEL ?= com.tuxerrante.sresimulator.worktree-cleanup
WORKTREE_CLEANUP_PLIST ?= $(HOME)/Library/LaunchAgents/$(WORKTREE_CLEANUP_LABEL).plist
WORKTREE_CLEANUP_LOG_DIR ?= $(HOME)/Library/Logs/sresimulator

POSTGRES_LOCAL_URL ?= postgres://sresimulator@localhost:5432/sresimulator

.PHONY: dev-worktrees-clean dev-worktrees-schedule dev-worktrees-unschedule dev dev-readme-hero \
        dev-db

dev-worktrees-clean: ## Remove generated artifacts from worktrees older than WORKTREE_CLEANUP_DAYS (DRY_RUN=1 previews)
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

dev-worktrees-schedule: ## Install and load a weekly launchd cleanup job
	$(launchd_only)
	bash scripts/install-worktree-cleanup-launchd.sh --repo-root "$(WORKTREE_CLEANUP_ROOT)" --output "$(WORKTREE_CLEANUP_PLIST)" --log-dir "$(WORKTREE_CLEANUP_LOG_DIR)" --label "$(WORKTREE_CLEANUP_LABEL)"
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	launchctl bootstrap "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Installed weekly worktree cleanup at $(WORKTREE_CLEANUP_PLIST)"

dev-worktrees-unschedule: ## Unload and remove the weekly launchd cleanup job
	$(launchd_only)
	@launchctl bootout "gui/$$(id -u)" "$(WORKTREE_CLEANUP_PLIST)" >/dev/null 2>&1 || true
	rm -f "$(WORKTREE_CLEANUP_PLIST)"
	@echo "Removed weekly worktree cleanup from $(WORKTREE_CLEANUP_PLIST)"

dev: ## Start Next.js dev server
	cd $(FRONTEND_DIR) && npm run dev

dev-readme-hero: ## Generate README gameplay hero GIF from local mock flow
	node scripts/capture-readme-hero.mjs

dev-db: ## Start the local Postgres container (the default storage backend)
	@set -e; \
	docker compose up -d --wait postgres; \
	echo "Postgres is ready at $(POSTGRES_LOCAL_URL)"; \
	echo "backend/.env.local.example sets STORAGE_BACKEND=postgres and this DATABASE_URL."
