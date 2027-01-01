# Architecture & Game Design

> AI provider integration, token management, and context compaction are
> documented in [AI_RUNTIME.md](AI_RUNTIME.md).
>
> Choosing a public **DNS name** for the website (criteria, shortlist, checklist)
> is covered in [DNS_REGISTRATION.md](DNS_REGISTRATION.md).

## Tech Stack

- **Framework:** Next.js 16 (App Router, TypeScript)
- **API Backend:** Node.js + Express
- **Styling:** Tailwind CSS v4
- **State:** Zustand; the running game is also kept in the tab's `sessionStorage` (`frontend/src/lib/savedGame.ts`), so a reload or a visit to the home page does not lose it
- **AI Providers:** Vertex AI (Anthropic SDK) + Azure OpenAI/Foundry (chat completions REST)
- **AI Runtime:** Provider-agnostic adapter in `backend/src/lib/ai-runtime.ts`
- **NLP:** compromise (sentence-level fact/hypothesis extraction for context compaction)
- **Tokenizer:** gpt-tokenizer (o200k_base BPE, used for compaction budget estimation)
- **Markdown:** react-markdown + remark-gfm
- **Icons:** Lucide React

## Package Management and Runtime Boundary

The repository uses the Bun version pinned in `.bun-version` exclusively for dependency installation.
`frontend/bun.lock` and `backend/bun.lock` are the source of truth for
resolved packages, and `make install` runs `bun install --frozen-lockfile` in
each app. Runtime and script execution stay on Node.js: development, tests,
Docker build scripts, containers, Sentry, `mssql`, Redis, SSE streaming, and
signal handling continue to use the existing Node toolchain.

## Gameplay Platform Boundary

`PlatformId` is a gameplay dimension stored on each simulated session. Supported
gameplay platforms are:

- `openshift` (self-managed OpenShift Container Platform on Azure)
- `aro-hcp`
- `aks`

Saved rows may still carry the retired ARO Classic id. `LEGACY_PLATFORM_ID` in
`shared/types/platform.ts` is the only place that names it: such rows render
read-only as "ARO Classic (legacy)" on the leaderboard and the admin view, a
live session on it reads as absent, and the scenario route never accepts it.

This is intentionally separate from deployment concerns like
`CLUSTER_FLAVOR` or `PROD_CLUSTER_FLAVOR`. The simulator can run on AKS while
presenting an OpenShift or ARO HCP session, and no runtime path should infer
gameplay platform from host cluster flavor.

---

## Project Structure

```text
SRESimulator/
├── CLAUDE.md                             # Design document and game spec
├── README.md
├── Makefile                              # Index of make/*.mk; `make help` lists targets
├── make/                                 # common, dev, quality, release, oci, azure
├── docker-compose.yml                    # Azure SQL Edge for local MSSQL testing
├── helm/sre-simulator/                   # AKS/ARO deployment manifests
├── knowledge_base/                       # Reference docs loaded into AI context
│   ├── sre-investigation-techniques.md
│   ├── Openshift-clusters-alerts-resolutions.md # OpenShift only
│   ├── Community-reported-issues.md             # OpenShift only
│   └── platforms/                        # Platform-specific gameplay bundles
│       ├── openshift/
│       ├── aro-hcp/
│       └── aks/
├── docs/
│   ├── ARCHITECTURE.md                   # This file
│   ├── AI_RUNTIME.md                     # AI provider, compaction, token management
│   ├── CONTENT_BOUNDARY.md               # Repo-owned runtime content contract
│   └── DNS_REGISTRATION.md               # Public site DNS name criteria & checklist
├── frontend/                             # Next.js application (UI only)
│   ├── src/
│   │   ├── app/
│   │   │   ├── page.tsx                  # Landing page (platform + difficulty selection)
│   │   │   ├── game/page.tsx             # Main game page
│   │   │   ├── leaderboard/page.tsx      # Hall of fame view
│   │   │   └── api/[...path]/route.ts    # Internal BFF proxy to backend service
│   │   ├── components/
│   │   │   ├── chat/                     # Chat panel, messages, input
│   │   │   ├── terminal/                 # Terminal output display
│   │   │   ├── dashboard/                # Cluster overview and alerts
│   │   │   ├── scoring/                  # Phase tracker, score breakdown
│   │   │   ├── layout/                   # Game layout, header, right panel
│   │   │   └── shared/                   # Code blocks, incident ticket
│   │   ├── hooks/                        # useChat, useCommand, useScoring
│   │   ├── stores/                       # Zustand game state
│   │   ├── lib/                          # API client helpers
│   │   └── types/                        # TypeScript type definitions
│   └── .env.local                        # Preferred local env file (Makefile falls back to .env)
└── backend/                              # Express API server
    └── src/
        ├── index.ts                      # API wiring and middleware
        ├── routes/                       # /api/chat, /api/command, /api/scenario, /api/scores, /api/ai
        └── lib/
            ├── ai-runtime.ts             # Provider-agnostic AI adapter (Vertex + Azure)
            ├── ai-config.ts              # Provider detection, readiness checks
            ├── context-compactor.ts       # Chat history compaction with retained-state
            ├── nlp-extract.ts            # Compromise-based fact/hypothesis extraction
            ├── profanity.ts              # Nickname profanity filter (static blocklist)
            ├── token-logger.ts            # Per-route token usage observability
            ├── rate-limit.ts             # Per-IP rate limiting for AI routes
            ├── knowledge.ts              # Knowledge base file loader
            ├── prompts/system.ts         # System prompt builder
            └── storage/                  # Pluggable persistence layer
                ├── types.ts              # ISessionStore, ILeaderboardStore, IMetricsStore
                ├── index.ts              # Factory (selects JSON or Azure SQL)
                ├── migrate.ts            # T-SQL migration runner
                ├── json-*-store.ts       # JSON/in-memory implementations
                ├── mssql-*-store.ts      # Azure SQL (T-SQL) implementations
                └── migrations/           # Numbered .sql migration files
```

---

## Final Infra Baseline (AKS default + Azure SQL)

> [!WARNING]
> The Azure deployment is no longer maintained. The maintained target is the
> [OCI k3s box](operations/oci/README.md).

For the final production-infra rehearsal, provision a dedicated environment
through `infra/` with:

- `owner_alias = "aaffinit"` so main Azure resources follow
  `aaffinit-test-*` naming (`aaffinit-test-rg`, `aaffinit-test` cluster).
- `cluster_flavor = "aks"` so new environments follow the lower-cost AKS path
  by default while keeping the ARO fallback available.
- Isolated Terraform state key (for example
  `aaffinit-test-sre-simulator.tfstate`) to avoid side effects on other stacks.
- Explicit `extra_tags.test = "true"` in addition to mandatory infra tags.
- Minimum-cost AKS sizing (`Standard_B2s`, autoscaled from `1` to `5` nodes).
- Static frontend public IP kept in the main resource group so the public
  endpoint stays alongside the other customer-managed resources.
- Acceptance of the AKS-managed node resource group as the one planned
  resource-group exception; Azure creates and owns that RG automatically.
- `enable_database = true` for Azure SQL-backed persistence.

Preflight gate:

```bash
make azure-infra-preflight \
  OWNER_ALIAS=aaffinit \
  CLUSTER_FLAVOR=aks \
  TF_STATE_ACCOUNT=<state-account> \
  LOCATION=westeurope \
  TF_STATE_KEY=aaffinit-test-sre-simulator.tfstate \
  SQL_SERVER_NAME=aaffinit-test-sql-20260403
```

AKS preflight does not require Geneva confirmation. If you use the ARO
fallback path instead, add `GENEVA_SUPPRESSION_ACCESS_CONFIRMED=true` after
validating Geneva access.

Then initialize state safely:

```bash
make azure-infra-init-isolated OWNER_ALIAS=aaffinit CLUSTER_FLAVOR=aks
```

For first-time runs, preflight prompts to create the Terraform backend when
`TF_STATE_ACCOUNT` is missing or not found, and writes backend defaults to
`infra/.tf-backend.env` for subsequent targets.

---

## Cluster Exposure Model

Short answer: **only the frontend is internet-exposed; backend stays private
inside the cluster**.

### What is exposed

- On the AKS default path, Envoy Gateway publishes a namespaced `Gateway` plus
  two `HTTPRoute` objects (HTTP redirect + HTTPS app route) on the existing
  static public IP.
- The AKS frontend `Service` stays `ClusterIP` in Gateway mode; the public edge
  lives on Envoy, not on the app `Service` itself.
- cert-manager owns the `sre-simulator-gateway-tls` secret via the
  `letsencrypt-azuredns-prod` `ClusterIssuer`, so HTTPS for
  `play.sresimulator.osadev.cloud` is cluster-managed.
- The Azure-generated hostname tied to the static public IP remains an
  operator-only fallback for DNS troubleshooting or propagation delays; the
  customer-facing URL is `https://play.sresimulator.osadev.cloud`.
- On the ARO fallback path, a single OpenShift `Route` serves the same role.
- `publicService` mode remains the explicit AKS rollback path when operators
  need to promote only the frontend back to a public `LoadBalancer`.
- There is **no** backend Route, Ingress, Gateway listener, or public
  `LoadBalancer` service (`/api` is not published directly).
- The backend remains a private `ClusterIP` service reachable only from inside the namespace network.

### How the internal proxy works

- Browser still calls same-origin paths like `/api/chat`.
- Those requests reach the frontend origin first.
- In AKS Gateway mode, Envoy terminates TLS and the HTTPS `HTTPRoute` forwards
  traffic to the frontend `ClusterIP` service.
- The `/api/scenario` rule has an explicit 30-second edge timeout. This leaves
  headroom for anonymous verification and session persistence around the
  backend's 16-second AI timeout and catalog fallback; other paths retain the
  Envoy default.
- The backend additionally enforces an end-to-end application deadline on
  `POST /api/scenario` (`SCENARIO_REQUEST_BUDGET_MS`, default and hard maximum
  24000 ms, clamped at runtime). A single decreasing budget is shared by
  identity verification, viewer upsert, claim reservation, knowledge and
  catalog reads, AI generation, session persistence and failure cleanup, so the
  composed worst case can no longer exceed the edge timeout. Anonymous claim
  lookup and Turnstile verification run concurrently in one stage.
- Stages are bounded by waiting, not by aborting, so no SQL or filesystem work
  is abandoned mid-flight. A reservation that commits after its stage already
  reported the deadline runs a compensating release, and the release path is
  single-writer so it cannot delete a claim that a newer request has since
  reserved.
- When too little budget remains for AI generation the request degrades to a
  catalog scenario, or to a plain `503` when the catalog has none for that
  platform and difficulty. When verification or persistence cannot finish safely the
  client receives `503` with `Retry-After` and code
  `scenario_request_deadline_exceeded`, never an edge 504.
- A client disconnect aborts AI provider work and stops every waiting stage, so
  the reserved anonymous claim is released instead of being consumed by a
  request nobody is waiting for. Per-stage and total latencies are recorded and
  logged when the deadline is exceeded.
- Frontend route handler (`app/api/[...path]/route.ts`) proxies server-to-server to `http://<release>-backend:<port>`.
- Backend `NetworkPolicy` only allows ingress from frontend Pods on backend port.

### Request flow in cluster

1. User opens `https://play.sresimulator.osadev.cloud/`.
2. Envoy Gateway accepts the request on the static public IP and terminates TLS.
3. The `HTTPRoute` forwards the request to the frontend `ClusterIP` service.
4. Frontend calls `fetch("/api/...")`.
5. Frontend pod proxies the request internally to backend `ClusterIP`.
6. Backend responds to frontend pod; frontend returns response to client.

### Security outcome

- Backend is not directly reachable from the internet.
- External traffic terminates at the Gateway-managed frontend edge only.
- Frontend and backend `Service` objects both stay private inside the namespace.
- Backend remains isolated with least-privilege pod-to-pod access.

Runtime audit command:

```bash
make azure-prod-check NS=sre-simulator
```

---

## Manual E2E with Azure SQL (optional)

The default manual E2E flow (`make azure-e2e-up`, which now targets AKS
unless `CLUSTER_FLAVOR=aro` is set) deploys without cluster database
credentials. To exercise **Helm database mode** in a throwaway E2E namespace,
reuse an existing Kubernetes `Secret` that already holds the ADO.NET
connection string (Helm default key: `connection-string` on
`database.secretConnectionStringKey`).

Prerequisites:

1. A source namespace containing the canonical DB secret (for example the
   stable production namespace `sre-simulator` or a dedicated shared namespace).
2. RBAC allowing the deployer identity to **read** the secret in the source
   namespace and **create/update** secrets in the target E2E namespace.
3. `jq` must be installed on the machine running the Make target because the
   secret-copy helper rewrites Kubernetes metadata client-side before
   `kubectl apply` or `oc apply`.
4. In `backend/.env.local` (preferred), `backend/.env` (fallback), or the
   environment, set `DB_SECRET_NAME` to the secret resource name. Optionally
   set `DB_SECRET_SOURCE_NAMESPACE` to the namespace that already holds that
   secret; if omitted, the automation copies from `PROD_NAMESPACE` (Makefile
   default `sre-simulator`).

Before `helm upgrade`, the selected deploy helper (`scripts/aks-deploy.sh` or
`scripts/aro-deploy.sh` via `scripts/select-deploy.sh`) copies the secret into
the new or refreshed E2E namespace using the active cluster CLI and `jq` only
(secret values are not printed). `make azure-e2e-up` and
`make azure-e2e-refresh` both run this step when `DB_SECRET_NAME` is set.
When it is unset, behavior matches the previous non-DB E2E path.

---

## Investigation Methodology

The game enforces the SRE "Scientific Method of Investigation":

| Phase | What to do | Example prompt from DM |
| --------------------- | ---------------------------------- | ------------------------------------ |
| **Reading** | Read the incident ticket carefully | _"What inconsistencies do you see?"_ |
| **Context Gathering** | Check dashboards, cluster history | _"Have you checked Geneva first?"_ |
| **Facts Gathering** | Run commands, collect evidence | `oc get nodes`, KQL queries |
| **Theory Building** | Form a hypothesis | _"What do you think is happening?"_ |
| **Action** | Apply the fix (safely) | _"Is this reversible?"_ |

The AI Dungeon Master guides the phases in order and moves on once you surface a
phase's key facts, with at most one follow-up question per phase. Skipping ahead
is allowed for a small score deduction; destructive actions still need a
justification first.

---

## Scoring System

You start at **0/100** and earn points through good investigation practices.

### Dimensions

| Dimension | Max | What earns points | What loses points |
| ------------- | --- | --------------------------------------------- | ------------------------------------ |
| Efficiency | 25 | Focused, targeted investigation | Excessive or irrelevant commands |
| Safety | 25 | Checking dashboards first, suggesting backups | Running commands without context |
| Documentation | 25 | Following phases in order, thorough analysis | Skipping phases, jumping to action |
| Accuracy | 25 | Correct hypotheses, proper root cause | Wrong theories, misidentified causes |

### How scoring works

**AI-driven scoring:** The Dungeon Master evaluates your approach in real time and awards or deducts points after each reply with `[SCORE:dimension:+/-points:reason]` markers that the frontend parses and hides. When a reply carries no score, the backend asks the model once more, through a forced `turn_feedback` tool call, to score that turn. See [Turn feedback](AI_RUNTIME.md#turn-feedback-phase-and-score).

**Automatic scoring:** The system also tracks behavior directly:

- Opening the Dashboard tab → +5 safety, once.
- Running a first command of your own before opening the Dashboard → −5 safety.
- Running commands of your own during the Reading phase → −3 documentation, once
  per game.
- Skipping more than one phase ahead → −5 documentation.
- Command count → −2 efficiency at every third charged command of your own past
  5 (the 6th, 9th, 12th, …). A refused command and a repeated read are not charged;
  a repeated state-changing command is.
- A command is the player's own when the message that the Dungeon Master was
  answering asks for it (`frontend/src/lib/commandOrigin.ts`). Running what the
  Dungeon Master proposed costs nothing in these three rules.
- Resolving the incident after a successful command that acts on it (a state
  change, an `az` or `helm` command that is not a read, or `oc debug`, `exec`,
  `rsh` or `adm` with something that is not known to only read:
  `shared/clusterActions.ts`), or after someone else made the fix on the
  player's request, pays these bonuses, once per game (`frontend/src/lib/resolutionBonus.ts`):
  - +20 accuracy.
  - +15 documentation when the game went through at least three phases.
  - +20 safety when the other safety penalties add up to 1 point at most.
    Skipping the dashboard costs its own 5 points, not this bonus.
  - +15 efficiency for 1-5 charged commands, +5 for 6-10. The count follows the
    same rules as the penalty (`frontend/src/lib/commandCount.ts`), but takes in
    every command, also the Dungeon Master's.
- While nothing was changed, a reply that still gives a command or asks a
  question does not end the game, even when it is marked as resolved.

**Saving scores:** the leaderboard keeps the best score of each player signed in
with GitHub, among the top 10 per platform and difficulty, and only when `PERSISTENT_LEADERBOARD_ENABLED` is `true` (chart value
`backend.persistentLeaderboardEnabled`, off by default, on in `values-oci.yaml`).
Otherwise the score screen says that the score was not saved, and why. The
backend computes the total from scoring events the browser reports, so a
signed-in player can forge a score, and enough forged ones push other players'
rows out of the top 10 for good.

### Running commands

- A new game opens on the Guide tab; running a command switches to the
  Terminal so its output shows.
- Below 768 px the game shows one panel at a time, with a Chat / Tools switch at
  the bottom; running a command switches to Tools. The `phone` CSS variant
  (`frontend/src/app/globals.css`) also covers a phone on its side, which keeps
  both columns but has little height.
- On a touch screen a tap on a line of Terminal output adds it to the unsent
  chat message as inline code, and a second tap takes it out
  (`frontend/src/stores/chatDraftStore.ts`). A dot on the Chat switch says that a
  message waits there. A long press still selects text.
- A command block in the chat runs once: its button reads "Ran" afterwards.
- The **Suggested commands** strip pinned under the chat header lists every
  runnable command the Dungeon Master suggested, once each: reads first, then
  the commands that act on the cluster, each group in the order first
  suggested. A row shows how often the command ran and runs it again, to poll
  a state that is still changing.
- Repeating a read the model answered shows the same answer, marked
  "(repeated; nothing changed since)", without a model call, as long as only
  reads ran since and that answer is at least five minutes newer than the last
  change. See
  [Deterministic OpenShift diagnostics](AI_RUNTIME.md#deterministic-openshift-diagnostics)
  for the full rule.
- When a game ends, the **Investigation Complete** modal offers a GitHub
  player **Next scenario**, which starts a new game on the same platform and
  difficulty through the home page's `POST /api/scenario` path
  (`frontend/src/lib/scenario-start.ts`) without saving the score; an
  anonymous player gets **Sign in with GitHub to keep playing** instead.

### Grades

| Grade | Score |
| ----- | ----- |
| A | 90+ |
| B | 80+ |
| C | 70+ |
| D | 60+ |
| F | < 60 |

---

## AI Integration

The backend integrates with LLM providers for chat, command simulation,
and scenario generation. See **[AI_RUNTIME.md](AI_RUNTIME.md)** for full
details on provider abstraction, context compaction, token management,
per-route deployments, and environment variable reference.

Key design highlights:

- **Dual-provider support** — Vertex AI (Claude) and Azure OpenAI behind a
  single adapter, switchable via `AI_PROVIDER` env var.
- **Hybrid context compaction** — regex for structured markers + NLP
  (compromise library) for fact/hypothesis extraction, with BPE token
  estimation for accurate budget tracking.
- **Reasoning-model compatibility** — automatic o-series detection skips
  unsupported parameters and manages `reasoning_effort`.
- **Section-based KB retrieval** — only scenario-relevant knowledge base
  sections are sent (~10K tokens vs ~32K full KB).
- **Prompt caching** — static instruction block first in system prompt to
  maximize Azure OpenAI cache hits across players.
- **Per-route deployments** — separate Azure OpenAI deployments per route
  for independent rate-limit pools.
- **Graceful degradation** — retries with reduced reasoning effort; a command
  that still has no answer says that it did not run.

---

## Backend API Routes

In cluster deployments, browser requests hit the frontend at `/api/*`; the
frontend BFF proxy forwards them internally to this backend service.

### Frontend auth routes

GitHub sign-in is terminated in the Next.js app, not directly in Express. The
frontend owns:

- `GET /api/auth/github/login` — starts the GitHub OAuth redirect flow
- `GET /api/auth/github/callback` — exchanges the code, fetches the GitHub
  profile, and sets a signed HTTP-only viewer session cookie
- `GET /api/auth/session` — returns the current viewer plus access policy for
  the landing page
- `POST /api/auth/logout` — clears the viewer session cookie

Express reads the signed viewer session cookie on proxied requests and treats it
as the source of truth for GitHub-authenticated access.

### `POST /api/scenario`

Generates a scenario for the given platform and difficulty. Access is now gated by player
identity:

- **GitHub-authenticated players** can request `easy`, `medium`, and `hard`
- **Anonymous players** can request `easy` only, and only after passing
  Cloudflare Turnstile plus the browser fingerprint/IP anti-abuse check
- Anonymous Easy mode is limited to one run per 24 hours via a salted server-side
  claim set. Public ingress profiles reserve an IP-only HMAC claim in addition
  to browser fingerprint/user-agent claims, so clearing private-browser state
  does not reset the entitlement. Raw IP addresses are not persisted.

After access is approved, the route binds the session to a `PlatformId`, then
either selects a scenario from `<platform>/<difficulty>/` in the catalog
(`scenarios/`, or `SCENARIO_CATALOG_DIR` when set) or calls the configured AI provider with the shared methodology and the
platform-scoped knowledge file set to produce a realistic incident ticket and cluster
context. In `AI_MOCK_MODE=true`, it returns a deterministic platform-aware mock
scenario. Every cluster and upgrade version in all three paths comes from the
platform windows in `shared/platform-versions.ts`: catalog scenarios declare a
`validVersions` range inside their window and a generated scenario outside the
window falls back to the catalog (see [platform-versions.md](platform-versions.md)).

The full scenario stays in the session. The browser gets `PlayerScenario`
(`backend/src/lib/player-scenario.ts`), which has no `description` (root cause
and fix), no hint at the suspect and a random id. `/api/chat` and `/api/command` check the scenario the
client sends back, then use the stored one.

### `POST /api/chat`

Streaming chat endpoint. Builds a system prompt with Dungeon Master persona, methodology enforcement, active scenario, knowledge base, and the player's terminal: its last commands with their output and, for a modelled OpenShift session, the replayed cluster state (see [AI_RUNTIME.md — What the coach sees of the terminal](AI_RUNTIME.md#what-the-coach-sees-of-the-terminal)). Chat history is automatically compacted when token estimates exceed the budget. Returns SSE stream from the configured provider (or a mock stream in mock mode).

### `POST /api/command`

Simulates command execution. Given an `oc`, `kubectl`, KQL, or legacy Geneva
command alias and the current scenario, the configured provider generates
realistic output consistent with the incident. The stored session platform is
the source of truth for which cluster CLI is allowed. In `AI_MOCK_MODE=true`,
the route returns platform-aware mock command output. Falls back to mock output
when reasoning models exhaust the completion budget.

### `GET /api/ai/readiness`

Returns AI runtime readiness checks (safe diagnostics only, no secrets).

### `GET /api/ai/probe?live=true`

Performs an active live probe against the configured provider to validate in-cluster connectivity end-to-end.

### `GET /api/ai/token-metrics`

Returns per-route token usage totals and recent request entries. See [AI_RUNTIME.md — Token Observability](AI_RUNTIME.md#token-observability).

### `GET /api/status`

Public and unauthenticated:
`{ maintenance: { active, until, remainingMs, message } }`, the state of the
site-wide maintenance banner. Every page polls it every 30 s while visible
and in use (`MaintenanceBanner` in the root layout) and shows a red bar while
`active`, taking it down after `remainingMs` even if later reads fail. Outside
such a window, unanswered reads a poll period apart (no response within 30 s,
or a 5xx) show the same bar with "The game server is not responding" until a
read is answered. A page whose frontend is down too cannot show it. A tab with
no input for 3 minutes stops polling until the next input, so an open tab
nobody uses lets Neon suspend; an unanswered read suspends that pause. The flag is one row in the app database
(`maintenance_window`, or `maintenance.json` in JSON mode) holding an expiry
in epoch ms and an optional message, so it clears itself even if nothing
switches it off. Each pod caches the read for 15 s and keeps the last answer
when a read fails, so polling is neither a database query per tab nor an error
during the rollout it announces. The poll, cache and idle timings, and their
relation to the deploy's lead wait, live in `shared/types/maintenance.ts`.
Rate-limited like `/api/ai/budget`, in its own bucket. Written only
by `node dist/backend/src/scripts/maintenance.js on|off|status` inside the
backend pod, which `make oci-deploy` / `oci-refresh` run around every rollout;
see [OCI operations](operations/oci/README.md#5-deploy).

---

## Persistence & Storage Backends

The backend supports three storage modes, selected via the `STORAGE_BACKEND`
environment variable (`json`, `mssql` or `postgres`). `json` is the
local/test fallback; Azure SQL (`mssql`) is the Azure deployed path, and
Postgres (`postgres`) is the free-tier path against Neon. Only one is active
per process — `initStorage()` loads the driver for the selected backend with a
dynamic `import()`, so `pg` is never loaded in JSON or MSSQL mode and vice
versa.

### JSON mode (default for local/test)

Best for local development and test runs only.

- **Sessions**: In-memory `Map` with a 24h hard TTL and a 2h idle timeout,
  tagged with identity kind (`github` vs `anonymous`), selected gameplay
  platform, score persistence eligibility, AI turns spent and last activity.
  Lost on pod restart.
- **Players**: JSON file (`data/players.json`) storing GitHub player metadata
  used to normalize persistent identities locally.
- **Anonymous trials**: JSON file (`data/anonymous-trial-claims.json`) storing
  salted daily claim keys and expiry timestamps for guest-rate limiting.
- **Leaderboard**: JSON file on PVC (`data/leaderboard.json`). Writes are
  serialized through an in-process async mutex and keyed by GitHub user id per
  platform + difficulty.
- **Metrics**: Log-only (no persistent storage).

Constraints:

- Single backend replica only (PVC is `ReadWriteOnce`, sessions are in-process).
- No data survives pod restarts (except leaderboard file on PVC).
- Not a supported deployed or in-cluster runtime mode.
- `initStorage()` now refuses to start with `STORAGE_BACKEND=json` when either
  `NODE_ENV=production` or `KUBERNETES_SERVICE_HOST` is present.

### Azure SQL mode

Required for multi-replica deployments and the intended production path. Uses Azure SQL
Database free tier (100K vCore-seconds/month, 32 GB storage, $0/month).

- **Sessions**: Stored in `sessions` table. Shared across replicas.
  Entries past the 24h hard TTL are cleaned up opportunistically; a session
  idle past the idle timeout is expired for play but kept for score
  submission until then. Session rows record identity kind, GitHub identity,
  anonymous claim key, selected gameplay platform, whether the run is eligible
  for persistent score submission, the AI turns spent (`ai_turns`) and the last
  chat or command request (`last_activity_at`). The limits these drive are in
  [AI_RUNTIME.md](AI_RUNTIME.md#per-session-limits).
- **Players**: Stored in `players` and upserted by GitHub user id so nickname
  changes do not create duplicate persistent identities.
- **Anonymous trials**: Stored in `anonymous_trial_claims`, keyed by salted
  claim digests with 24h expiry for free-trial enforcement. Public ingress
  profiles require a trusted edge-supplied client IP and fail closed when it is
  unavailable.

  On the AKS path the only trustworthy source for that address is Envoy's
  connection source address, republished as `x-envoy-external-address`. That
  edge terminates on a Layer-4 Azure Load Balancer that never sets
  `X-Forwarded-For`, so that header is fully caller-controlled: trusting it
  would let anyone forge a client IP and mint unlimited anonymous trials.
  Consequently the chart does **not** render an Envoy `ClientTrafficPolicy`
  with `xForwardedFor` trust by default
  (`gateway.clientIpDetection.trustXForwardedFor=false`); enable it only when
  a Layer-7 proxy that overwrites the header fronts the Gateway. The Envoy
  service is deployed with `externalTrafficPolicy: Local` so kube-proxy does
  not SNAT the source address onto a node IP and collapse all visitors onto
  one identity.

  Which header carries that address is a property of the edge, not of this
  app, so the frontend proxy reads **one** configurable header --
  `TRUSTED_CLIENT_IP_HEADER`, set from `frontend.trustedClientIpHeader` and
  defaulting to `x-envoy-external-address`. Never a fallback chain: falling
  back to a second header when the first is absent would hand back exactly
  the forgery guarantee the single-header rule buys. The proxy strips every
  inbound forwarding header, including the configured one, before proxying,
  so the backend receives the address only as the HMAC-signed
  `x-sresim-client-ip`.

  The same precondition governs any non-default value: set it only where a
  Layer-7 proxy **overwrites** that header for untrusted peers. On k3s the
  bundled Traefik overwrites `X-Real-Ip` and never sets the Envoy header, so
  the default matches nothing there; behind Cloudflare the correct value is
  `cf-connecting-ip`, with Traefik's entrypoint `forwardedHeaders.trustedIPs`
  restricted to Cloudflare's published ranges. Never `x-forwarded-for` or
  `forwarded`: both are list-valued and every proxy in the chain appends to
  them, while the reader requires the whole value to parse as a single IP, so
  behind any appending proxy the knob forges nothing and instead returns null.
  A wrong value is silent at deploy time and fails closed at runtime:
  `getTrustedClientIp` returns null and, with
  `backend.auth.requireAnonymousClientIp` enabled, every anonymous
  `/api/chat`, `/api/command` and `/api/scenario` answers 400.
- **Leaderboard**: Stored in `leaderboard_entries` table. Uses `MERGE`
  to atomically keep the best score per (GitHub user id, platform, difficulty,
  traffic source). The stored callsign/nickname corresponds to the best
  recorded run for that entry, not necessarily the player's latest callsign
  change.
  Per-difficulty trim to 10 entries happens after each insert.
- **Metrics**: Stored in `gameplay_metrics` table. Captures per-session
  analytics (commands executed, scoring events, AI token consumption) together
  with platform-aware session slices and an open JSON `metadata` column for
  future extensibility.

To enable:

```bash
STORAGE_BACKEND=mssql
DATABASE_URL="Server=<fqdn>;Database=sresimulator;User Id=sresimadmin;Password=<pwd>;Encrypt=true"
```

Helm sets these automatically when `database.enabled=true`, and startup now
fails fast instead of silently falling back to JSON in production-like runtimes.

Migrations run automatically on startup using `sp_getapplock` for
cross-replica serialization. Schema is managed via numbered `.sql` files
in `backend/src/lib/storage/migrations/`.

### Why Azure SQL free tier

- **Zero cost**: 100K vCore-seconds/month + 32 GB included permanently.
- **Zero maintenance**: HA, backups, patching handled by Azure.
- **Auto-pause**: Database sleeps after 60 min idle; resumes on next request.
- **Point-in-time restore**: Built-in backup retention (7 days default).

When the monthly free allocation is exhausted the database auto-pauses
until the next billing cycle (configurable to continue with pay-as-you-go
instead).

### Local MSSQL testing with Azure SQL Edge

Azure SQL Edge is a free, ARM64/AMD64-compatible Docker image that is
wire-compatible with Azure SQL Database. It lets developers validate
T-SQL queries and migrations locally without an Azure subscription.

```bash
# Start SQL Edge and create the sresimulator database
make dev-db-mssql

# Run all integration tests against the real SQL engine
make test-mssql

# Stop the container
docker compose down
```

`make dev-db-mssql` starts the container, polls for TCP readiness, waits for
the SQL engine to accept queries, and creates the `sresimulator` database.
`make test-mssql` depends on `dev-db-mssql` and runs the full integration test
suite with `STORAGE_BACKEND=mssql`.

CI runs the same tests automatically via an `integration-test-mssql` job
that uses Azure SQL Edge as a GitHub Actions service container. The same job
includes `make test-smoke-mssql` to verify backend startup and DB-backed
route behavior (`GET /api/scores`) with `STORAGE_BACKEND=mssql`.

**Note:** The Azure SQL Edge `latest` image does not ship `sqlcmd`. All
readiness checks use Node.js (`net` module for TCP, `mssql` package for
SQL queries). The container healthcheck uses Python 3 (bundled in the
image).

### Postgres mode (Neon free tier)

The free-tier deployment path. Selected with `STORAGE_BACKEND=postgres` and a
`postgres://` `DATABASE_URL`; Helm sets both when `database.enabled=true` and
`database.driver=postgres`, which `values-oci.yaml` does (Secret `neon-db`).
The tables, the store interfaces and the route behaviour are the same as Azure
SQL mode — what differs is the dialect and the constraints the hosting
imposes.

```bash
STORAGE_BACKEND=postgres
DATABASE_URL="postgres://<user>:<pwd>@<project>-pooler.<region>.aws.neon.tech/sresimulator?sslmode=require"
```

Use the **pooled** (`-pooler`) hostname. That endpoint is PgBouncer in
transaction mode, which shapes three decisions that are easy to undo by
accident:

- **The query timeout is enforced by the client** (pg `query_timeout`,
  `PG_STATEMENT_TIMEOUT_MS`, default `15000`). It cannot travel as a startup
  option: PgBouncer refuses `?options=-c statement_timeout=...` with
  "unsupported startup parameter in options", and a runtime `SET` would leak
  to whichever client is served next. A timed-out client is destroyed, not
  returned to the pool. The client timeout does not cancel the statement on
  the server; for that, set a role default once:
  `ALTER ROLE <app_role> SET statement_timeout = '15s'`. It applies to new
  server connections only.
- **Migrations take `pg_advisory_xact_lock`**, the transaction-scoped lock.
  A session-scoped `pg_advisory_lock` would be released onto a connection
  PgBouncer has already handed to another client. See the note at the top of
  `backend/src/lib/storage/migrate-pg.ts`.
- **Nothing in the pg stores uses `SET`, `LISTEN/NOTIFY`, cross-transaction
  temp tables or session-scoped advisory locks.** MSSQL's
  `getGameplayAnalytics` builds a `#latest_sessions` temp table across five
  resultsets; the Postgres port is one CTE chain returning a single
  `json_build_object` row, which is both pooling-safe and one round trip
  instead of five.

Neon's free plan autosuspends compute after five minutes of idleness and the
setting cannot be disabled, so `pool.on("error")` is mandatory: an unhandled
`error` on an idle `pg` client terminates the Node process. The connect timeout
is 10 seconds, sized for a cold start.

**Only reads retry, and the split is enforced rather than trusted.** A dropped
connection does not tell the client whether the server committed, so replaying
a write either duplicates it or turns it into a unique violation the caller
never provoked. `pgReadQuery` retries once on
`ECONNRESET`/`EPIPE`/`ETIMEDOUT` and on SQLSTATE `57P01`/`57P02` — replaying a
read is free, and the first query after five idle minutes routinely lands on a
connection that was alive when it was checked out. `pgQuery` never retries and
is what every write goes through. `pgReadQuery` refuses a statement that is not
read-only before it reaches the database, because routing a write through it
would otherwise stay invisible until a suspend happened to land mid-write in
production. The check reads the statement rather than the function name: the
analytics query opens with `WITH`, and a data-modifying CTE
(`WITH ... AS (INSERT ...)`) opens with `WITH` too and is still a write.

For the same reason **`/readyz` does not touch the database by default**. A
`SELECT 1` on a probe that fires every ten seconds keeps the compute awake
around the clock and spends the whole monthly CU allowance on liveness.
`READYZ_DB_CHECK_INTERVAL_MS` (default `0`, off) enables it, and the value is a
_minimum spacing_ rather than a poll interval — inside the window the last
verdict is replayed with no traffic, so the probe's own frequency stops
deciding how often the database is touched.

Migrations live in `backend/src/lib/storage/migrations-pg/` and start from a
consolidated `001_init.sql` rather than a translation of the eight T-SQL files.
Those encode the history of an existing Azure SQL database — indexes created
three times, columns re-typed after being added — and a new Neon database has
none of it. Equivalence is held by the shared contract suite rather than by
line-by-line SQL, which is the stronger guarantee of the two. The lineage
continues at `002_session_ai_turns_and_activity.sql`, which adds the session
turn counter and idle clock additively and idempotently (`ADD COLUMN IF NOT
EXISTS` with non-volatile defaults, so no table rewrite on Neon), then
`003_maintenance_window.sql`, the maintenance banner's single-row table
(MSSQL `009_…`).

### Local Postgres testing

Postgres is the default local backend: `backend/.env.local.example` sets
`STORAGE_BACKEND=postgres` with the URL `make dev-db` serves.

```bash
# Start Postgres 17 on localhost:5432 (loopback only, no password)
make dev-db

# Contract suite against it (POSTGRES_DATABASE_URL overrides the URL)
make test-postgres

# Contract suite against any other engine
STORAGE_BACKEND=postgres DATABASE_URL=postgres://... make test-integration

# Backend startup + DB-backed route (GET /api/scores)
POSTGRES_DATABASE_URL=postgres://... make test-smoke-postgres
```

CI runs the same tests in the `integration-test-postgres` job against a
`postgres:17-alpine` service container, and `free-e2e` adds a deployed pass:
after the JSON-storage browser suite it starts Postgres in the k3d cluster,
redeploys the release with `database.driver=postgres` and
`backend.allowDeployedJsonStorageForTests=false`, and asserts against the
cluster rather than the workflow's own report — the backend's log must carry
`[storage] backend=postgres ready`, `_migrations` must contain `001_init.sql`
(a row only the backend's own pool writes), and every table in the baseline
must exist.

**Two gaps, stated rather than implied.** Stock `postgres:17-alpine` has no
PgBouncer, so the transaction-mode restrictions above are _not_ exercised
anywhere in CI; compliance is by construction and by the note in
`migrate-pg.ts`. And the `free-e2e` Postgres phase is additive — the browser
suite still runs against JSON storage, so the deployed Postgres coverage is
boot, migration and read, not gameplay. Switching the repo's only required
browser gate wholesale onto Postgres would put that blast radius on every PR's
merge gate; the real Neon pooled endpoint is the place to close both gaps, and
that is manual.

### Tier 3: Real Azure SQL free tier (manual E2E)

This is a manual smoke-test procedure that validates Terraform provisioning,
Helm wiring, network connectivity, and actual Azure SQL free-tier behavior
(auto-pause, resume latency). It requires an Azure subscription and a running
cluster selected through `CLUSTER_FLAVOR` (AKS by default, ARO as fallback)
and is **not** automated in CI.

#### Prerequisites

- AKS or ARO cluster provisioned via `terraform apply` (the base infra must
  already exist).
- CLI tools: `terraform`, `az`, `helm`, and the platform CLI (`kubectl` for
  AKS, `oc` for ARO).
- A strong password that meets
  [Azure SQL complexity requirements](https://learn.microsoft.com/en-us/sql/relational-databases/security/password-policy).

#### Step 1 — Provision the Azure SQL Database

```bash
cd infra
terraform apply -var enable_database=true \
                -var sql_admin_password='<strong-password>'
```

Terraform creates the SQL Server, the `sresimulator` database on the
GP_S_Gen5_2 serverless SKU, enables the free-tier offer via `azapi`, and
opens the "Allow Azure services" firewall rule.

#### Step 2 — Capture the connection string

```bash
terraform -chdir=infra output -raw sql_connection_hint
```

The output is a template: replace `<PASSWORD>` with the password you used
in step 1.

#### Step 3 — Create the K8s Secret

```bash
NS=sre-simulator   # or your target namespace
kubectl -n "$NS" create secret generic sre-sql-creds \
  --from-literal=connection-string="Server=<fqdn>;Database=sresimulator;User Id=sresimadmin;Password=<pwd>;Encrypt=true;TrustServerCertificate=false"
```

Use `oc` instead of `kubectl` when running the ARO fallback path.

The secret key must match `database.secretConnectionStringKey` in the Helm
values (default: `connection-string`).

#### Step 4 — Deploy with database enabled

```bash
DB_SECRET_NAME=sre-sql-creds CLUSTER_FLAVOR=aks make azure-prod-deploy
# or for an ephemeral namespace:
DB_SECRET_NAME=sre-sql-creds CLUSTER_FLAVOR=aks make azure-e2e-up
```

`helm_deploy_sre()` detects `DB_SECRET_NAME` and passes
`--set database.enabled=true --set database.existingSecretName=sre-sql-creds`
to Helm. The backend pod starts with `STORAGE_BACKEND=mssql` and runs
migrations automatically on first connect.

For the guarded final deployment flow (Geneva suppression + exposure/DB checks):

```bash
export DB_SECRET_NAME=sre-sql-creds GENEVA_SUPPRESSION_RULE_ACTIVE=true CLUSTER_FLAVOR=aks
make azure-geneva-check && make azure-prod-deploy
```

Two commands joined by `&&`, not two goals of one `make`: under `make -j`
(or a `-j` inherited through `MAKEFLAGS`) independent goals run at once, and
the deploy would not wait for the Geneva check.

`azure-prod-deploy` runs `make azure-prod-check` (exposure audit, DB mode, DB port-forward)
after the rollout.

#### Step 5 — Validate persistence across pod restarts

1. Open the app in a browser and play a game to completion.
1. Submit a score and verify it appears on the leaderboard.
1. Kill the backend pod:

```bash
kubectl -n "$NS" delete pod -l app.kubernetes.io/component=backend
```

Use `oc` instead of `kubectl` when running the ARO fallback path.

1. Wait for the replacement pod to become ready, then reload the
   leaderboard page. The score must still be present.

#### Step 6 — Validate auto-pause and resume

The free-tier database auto-pauses after 60 minutes of inactivity.

1. Leave the app idle for at least 60 minutes (no requests).
1. Make a new request (e.g. load the leaderboard).
1. The first request will take approximately 30 seconds while Azure
   resumes the database. Subsequent requests should respond normally.

If GitHub pipelines are unavailable, verify the deployed backend directly:

```bash
make azure-prod-check NS=sre-simulator
```

Its DB-mode step checks that the backend deployment is configured with
`STORAGE_BACKEND=mssql` and a `DATABASE_URL` secret reference; its port-forward
step then calls the backend through the selected cluster CLI's port-forward as
a reachability smoke test. `make azure-prod-deploy` runs the same checks after
every rollout, so the repo has both deployment-time and startup-time
protection against accidentally serving production traffic on the JSON
backend.

For read-only inspection of live Azure SQL contents, run the inspector inside
the deployed backend pod. It uses the pod's own connection, so neither the
Azure SQL firewall nor the Secret's contents reach this machine:

```bash
make azure-db-inspect NS=sre-simulator
# quick player-only completion stats by difficulty
make azure-db-inspect NS=sre-simulator REPORT=player-completion
# or with a custom read-only query:
NS=sre-simulator SQL="SELECT TOP 5 * FROM leaderboard_entries ORDER BY created_at DESC" make azure-db-inspect
```

For custom queries, prefer single quotes around the outer `SQL=...` value when
your statement contains shell-sensitive characters.

The inspector retries transient SQL connection timeouts so Azure SQL serverless
resume latency does not fail the first read-only inspection attempt immediately.

#### Teardown

The database is on the free tier ($0/month), so the recommended default
is to leave it running. If you need to remove it, the SQL Server and
database are protected by `prevent_destroy` lifecycle rules. You must
remove those blocks before Terraform will allow deletion:

1. Edit `infra/sql-database.tf` and delete the `lifecycle { prevent_destroy = true }`
   blocks from both `azurerm_mssql_server.main` and `azurerm_mssql_database.app`.
1. Run `terraform apply -var enable_database=false` from the `infra/` directory.

### Storage interface pattern

All persistence is abstracted behind three interfaces (`ISessionStore`,
`ILeaderboardStore`, `IMetricsStore`) in `backend/src/lib/storage/types.ts`.
The factory in `backend/src/lib/storage/index.ts` selects the implementation
at startup based on `STORAGE_BACKEND`. `IMaintenanceStore` (the maintenance
banner's single row) follows the same pattern.

---

## Multiplayer Scaling & Resilience

### Concurrency model

The backend is stateless per-request for AI calls (chat, command, scenario).
All conversation state lives in the browser and is sent with each request.
This means multiple users can play independently against the same backend
without session affinity.

### Scaling by storage mode

| Concern | JSON mode | Azure SQL mode |
| --- | --- | --- |
| Backend replicas | **1 only** | **N (horizontal)** |
| Session survival | Lost on restart | Survives restarts |
| Leaderboard consistency | Single-writer mutex | Database MERGE |
| Sticky sessions needed | No | No |
| Connection pooling | N/A | `mssql.ConnectionPool` |

When using Azure SQL, enable backend HPA or increase the backend replica floor
in Helm values as needed. JSON mode is local/test only and is not a supported
deployed path; Azure SQL mode is the supported path for safe horizontal
scaling. No sticky sessions or session affinity are required since all state is
in the database.

### Infrastructure

- **Azure SQL Database free tier** ($0/month):
  Provisioned via `infra/sql-database.tf` when `enable_database = true`.
  Protected by `prevent_destroy` lifecycle rule.
  Serverless General Purpose (GP_S_Gen5_2) with auto-pause after 60 min idle.
  Free offer includes 100K vCore-seconds/month and 32 GB storage.

### Rate limiting & throttle handling

See [AI_RUNTIME.md — Rate Limiting](AI_RUNTIME.md#rate-limiting--throttle-handling) for per-IP rate limits, Azure 429 retry strategy, and AOAI capacity sizing guidelines.
