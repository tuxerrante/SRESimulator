# AI Runtime Design

How the backend integrates with LLM providers, manages token budgets,
and stays resilient under concurrent load.

> Game mechanics, scoring, and UI architecture live in
> [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Deployment Prerequisites

AI readiness and storage readiness are separate checks, but deployed backends
are expected to run with Azure SQL rather than the JSON fallback:

- `STORAGE_BACKEND=json` is for local development and tests only.
- Kubernetes mock integration may opt in explicitly with both
  `ALLOW_DEPLOYED_JSON_STORAGE_FOR_TESTS=true` and `AI_MOCK_MODE=true`; this
  exception is disabled by default and must not be used for live deployments.
- Deployed or production-like runtimes should use `STORAGE_BACKEND=mssql`
  together with `DATABASE_URL`; startup now fails fast instead of silently
  falling back to JSON when `NODE_ENV=production` or
  `KUBERNETES_SERVICE_HOST` is present.
- Helm already wires `STORAGE_BACKEND=mssql` and `DATABASE_URL` when
  `database.enabled=true`.
- The repository already includes deployment/runtime checks for this path:
  `make azure-prod-check` (DB mode and DB port-forward among its checks) and
  `make test-smoke-mssql`.

---

## Provider Abstraction

The runtime supports three providers behind a single interface
(`backend/src/lib/ai-runtime.ts`, which delegates to
`backend/src/lib/ai-providers/`):

| Provider | SDK / transport | Streaming |
| -------------- | ---------------------------------- | ------------------------------------ |
| **Vertex AI** | `@anthropic-ai/vertex-sdk` (Claude) | Native token-by-token via SDK |
| **Azure OpenAI** | REST `fetch` to chat completions | True incremental streaming via SSE chunks |
| **OpenRouter** | REST `fetch` to chat completions | True incremental streaming via SSE chunks |

Azure OpenAI and OpenRouter share one transport
(`ai-providers/openai-compatible.ts`). Each contributes only a per-request
descriptor naming its URL, auth header, model field, token-budget field, and
which optional parameters it accepts: OpenRouter sends `model`,
`max_tokens`, the request's temperature (0 unless the route sets one) and the
effort as `reasoning: { effort }`, and
no `prompt_cache_key`, while Azure keeps the deployment in the URL,
`max_completion_tokens`, the top-level `reasoning_effort`, and its
deployment-not-found fallback. The descriptor's `reasoningEffortField` picks
between the two effort shapes. The Azure request shape is unchanged by the
extraction.

`ai-config.ts` resolves the active provider from `AI_PROVIDER` (`openrouter`,
with `open-router` and `open_router` accepted as aliases the way `azure` is)
and validates credentials at startup. OpenRouter readiness requires both
`AI_OPENROUTER_API_KEY` and `AI_OPENROUTER_MODEL`, and `AI_OPENROUTER_MODEL`
takes precedence over any `AI_MODEL` a previous Azure deployment left behind,
so `/api/ai/token-metrics` never names a model nothing called. When `AI_STRICT_STARTUP` is true (default) and
validation fails, the process exits immediately. `AI_MOCK_MODE=true` bypasses
all live-provider requirements and returns deterministic fixtures.

**Helm wiring.** The chart carries OpenRouter under `ai.openrouter`:

- `model`, `fallbackModel`, `routeModels.{chat,command,scenario,probe}`,
  `baseUrl`, `siteUrl` and `appTitle` render into the ConfigMap as `AI_OPENROUTER_*`. An empty
  route model renders no variable, so the backend's fallback chain below
  applies.
- `credentials.existingSecretName` plus `credentials.key` (default `api-key`)
  wire `AI_OPENROUTER_API_KEY` by `secretKeyRef`; the key never enters the
  ConfigMap.

Readiness needs both the key and `model` even when every route has an
override. `values-oci.yaml` selects `provider: openrouter` with the key in
Secret `openrouter` and `model` left empty; on the OCI box `make oci-deploy` takes
them from `OCI_OPENROUTER_SECRET_NAME` and `OCI_OPENROUTER_MODEL` and checks
the Secret before Helm runs; see
[docs/operations/oci/README.md](operations/oci/README.md).

### Azure streaming

For `streamAiText()`, the backend sends `stream: true` to Azure chat
completions and incrementally parses the returned `data:` events from the
response body. Each text delta is forwarded immediately through the existing
Express SSE route, so the frontend renders Azure output progressively instead
of waiting for a single completed JSON payload.

The streaming path keeps the same resilience behavior as one-shot Azure
requests: route-specific deployment fallback, 429 retry/backoff, abort signal
forwarding, and reasoning-budget retry with `AiReasoningRetryEvent`.

### Reasoning-model compatibility

Azure OpenAI o-series models (o1, o3, o4-mini, etc.) differ from GPT-series
in two ways the runtime handles automatically:

- **temperature** is omitted (these models only support the default value of 1).
- **reasoning_effort** is sent (`none` / `low` / `medium` / `high`). The value is
  resolved per route (see [Reasoning effort control](#reasoning-effort-control));
  the global default is `medium` via `AI_REASONING_EFFORT`, but the `command`
  and `scenario` routes default to `low`. This parameter is also sent to non-reasoning models
  when configured, as a forward-compatible hint that the API silently ignores
  if unsupported.

Detection is model-name based (`/^o\d/` or `/^gpt-5/`); no manual flag
is needed.

### Reasoning effort control

Azure OpenAI reasoning models share `max_completion_tokens` between
internal chain-of-thought and output text. The runtime sends
`reasoning_effort` to limit how many tokens the model spends reasoning,
reserving budget for actual output.

The effort is resolved with the following precedence (most specific first),
in `resolveReasoningEffortSetting`:

1. an internal retry override (reasoning-budget retry and model warmup use
   `low`);
2. the route-specific env var `AI_REASONING_EFFORT_<ROUTE>` (e.g.
   `AI_REASONING_EFFORT_CHAT`, `AI_REASONING_EFFORT_COMMAND`,
   `AI_REASONING_EFFORT_SCENARIO`);
3. a code default of `low` for the **`command`** and **`scenario`** routes —
   both are fixed-shape output formatting, not reasoning tasks, so keeping it
   low makes reasoning models return within the route timeout instead of
   falling back to the degraded mock or the catalog scenario;
4. the global `AI_REASONING_EFFORT` (default `medium`) for every other route.

If the model exhausts its completion budget on reasoning
(`finish_reason: "length"` with reasoning tokens but no output), the
runtime retries once with `reasoning_effort: "low"`. During this retry
the frontend displays a "thinking deeper..." indicator.

**OpenRouter.** The same chain and the same retry apply, but the effort is
sent as `"reasoning": { "effort": "<low|medium|high>" }`, OpenRouter's
[reasoning tokens](https://openrouter.ai/docs/use-cases/reasoning-tokens)
shape, instead of `reasoning_effort`. Most usable free models are reasoning
models: with no effort, one can spend all of `max_tokens` reasoning and return
empty content, and a low effort is what makes the `command` route answer in
time. OpenRouter drops the field for a model without reasoning ("If the chosen
model doesn't support a request parameter [...] then the parameter is
ignored.", [API overview](https://openrouter.ai/docs/api-reference/overview)),
so it is sent for every slug and the temperature stays in the body. If an
upstream rejects `reasoning` anyway, as an HTTP error or in-band in a stream
before any text, the request is retried once without it
and the slug is remembered for the life of the process, as Azure does for a
deployment that rejects `reasoning_effort`. Only a refused `none` ("Reasoning is
mandatory") is not remembered: the model still takes the other efforts.

### max_tokens vs max_completion_tokens

Some Azure API versions accept only `max_completion_tokens`, others only
`max_tokens`. The runtime tries `max_completion_tokens` first; if the API
rejects it, it retries with the legacy parameter automatically.

---

## Per-Route Deployments

Each API route can target a different Azure OpenAI deployment, allowing
cost and rate-limit isolation per workload. Resolution order:

1. Route-specific env var (e.g. `AI_AZURE_OPENAI_DEPLOYMENT_CHAT`)
2. Global fallback (`AI_AZURE_OPENAI_DEPLOYMENT`)

| Route | Env var override | Recommended model characteristics |
| ---------- | ----------------------------------------- | ----------------------------------- |
| `chat` | `AI_AZURE_OPENAI_DEPLOYMENT_CHAT` | High quality, streaming support |
| `command` | `AI_AZURE_OPENAI_DEPLOYMENT_COMMAND` | Fast, good at structured output |
| `scenario` | `AI_AZURE_OPENAI_DEPLOYMENT_SCENARIO` | Good at JSON generation |
| `probe` | `AI_AZURE_OPENAI_DEPLOYMENT_PROBE` | Cheapest/fastest available |

All overrides are optional. When unset, every route shares the global
deployment.

Deployments are **pre-provisioned** in Azure (via Terraform or portal).
The app never creates or modifies Azure resources at runtime. Separate
deployments give you independent TPM rate-limit pools, reducing the risk
that heavy chat usage throttles command execution.

### OpenRouter per-route models

OpenRouter resolves a model slug per route with the same shape and one extra
rung:

1. Route-specific env var (e.g. `AI_OPENROUTER_MODEL_CHAT`)
2. For `scenario` and `probe` only, `AI_OPENROUTER_MODEL_COMMAND`
3. Global fallback (`AI_OPENROUTER_MODEL`)

Scenario and probe fall through to the command model because all three are
one-shot, non-conversational calls drawing on a single shared free-tier
budget; curating four slugs out of a catalogue that churns would buy nothing.
An explicit `AI_OPENROUTER_MODEL_SCENARIO` / `_PROBE` still wins.

`AI_OPENROUTER_FALLBACK_MODEL` names one more model for chat, command and
scenario; the live probe goes without it, so a dead model still fails the
probe. It is sent as [`models`](https://openrouter.ai/docs/guides/routing/model-fallbacks) in the
same request, and OpenRouter tries it when the route's model errors, is down or
is rate-limited. The model that answers is the one billed, so a paid fallback
behind a `:free` model costs money while the free one is failing; the
`deployment` tag of the `[token-usage]` log line names the model that answered.
The daily budget counts requests, not dollars: the spending limit on the
OpenRouter key is what stops the cost. If the fallback fails too, its error is
the one the backend handles. A fallback OpenRouter does not know makes it refuse
the whole request; the backend then logs a warning, sends the request again and
goes on without a fallback until it restarts.
The fallback cannot stand in for a route model whose own name OpenRouter does not
know: that request is refused too, and the turn fails.
Do not pair a `:free` model with its own paid variant: OpenRouter then answers
with the paid one even while the free one works.

The request carries one reasoning effort for both models, so pick a fallback whose
`supported_efforts` in the [model list](https://openrouter.ai/api/v1/models) include
every effort the backend sends: on OCI `medium` for chat, `low` for command, `none`
for scenario, and `low` for the score repair and for the retry after a reply that
was all reasoning. The route's own model has to support the effort of its route:
for one that always reasons, such as Mistral 5 Flash, OpenRouter answers 400 to
`none` without trying the fallback. The backend then sends every such
request a second time, without an effort: the model reasons as much as it does by
default, slower and dearer, and the second one counts against the budgets too.

In `make test-dm-eval`, Mistral Small 4, which has only `high` and `none`, missed the
phases in 3 runs of 3 as a chat model on `medium`.

Unlike Azure deployments there are no independent rate-limit pools to win
here: the free tier is capped per account, not per model, which is what
motivates the quota handling below.

---

## Knowledge Base Optimization

### Section-based retrieval

Instead of sending the entire knowledge base (~75 KB, ~18K tokens) on
every chat request, the backend parses KB files into sections at startup
and selects only the sections relevant to the current scenario and user
message. The investigation methodology (`sre-investigation-techniques.md`)
is always included. OpenShift additionally loads the two repo-owned
OpenShift issue catalogs, while AKS and ARO HCP exclude those OpenShift-only
files. Every session then adds the matching
`knowledge_base/platforms/<platform>/platform-operations.md` bundle before
retrieval ranking runs. Relevant sections are selected by keyword scoring
against the scenario title, description, alert names, and the user's latest
message, capped at 8000 characters (~2K tokens). Until a command has run, the
ticket, and the events and alerts of a Dashboard the player has opened, stand in
for the hidden scenario description, so nothing from it shapes the selection. Words match
whole, and the section the scenario matches best always comes first, whatever
the player writes. A knowledge base that fits is included whole, as on AKS and
ARO HCP. `backend/src/lib/knowledge.test.ts` records the sections each
catalog scenario selects before and after the first command.

### Documentation links

An off-track rule near the end of the chat prompt makes the Dungeon Master push
back on a wrong, unsafe or unrelated request and end the reply with one link,
copied from the platform's references or from a knowledge base
**References:** list. The backend never adds a link itself.

`isDocumentationUrlAllowedForPlatform` in `shared/types/platform.ts` decides
which links the chat opens; any other link is grey text, and the prompt reduces
it to its label. On OpenShift and ARO HCP the prompt moves docs links to the
cluster's minor (`pinOpenShiftDocsLinks`). AKS uses the AKS, Kubernetes and
Azure Monitor docs, which have no version in the path.

This reduces per-request *prompt* tokens from ~32K to ~2.5K (measured on
gpt-5.2 with prompt caching active), enabling roughly 10x more concurrent
players within the same Azure OpenAI TPM quota.

### Prompt caching

Azure OpenAI automatically caches prompt token computations when the
first 1024+ tokens of a request are identical across requests. The system
prompt is structured with the static instruction block first (before
scenario and KB content) to maximize cache hits. The runtime also sends
`prompt_cache_key` keyed by scenario title so all players on the same
scenario share the same cache bucket. Cached tokens appear in the
`[token-usage]` log lines.

### Prompt composition order

Runtime prompt builders compose platform sessions in this order:

1. Shared investigation methodology bundle
2. Shared simulator instruction fragments
3. Platform-specific knowledge bundle
4. Platform-specific prompt fragments
5. Scenario-specific context

Scenario generation and catalog startup validation also reject platformContext
keys and issue vocabulary that belong to another platform.

### Scenario generation

`POST /api/scenario` builds its prompt with
`buildScenarioGenerationPrompt` (`backend/src/lib/prompts/scenario-generator.ts`).
Two inputs make each generated scenario differ from the last:

- **Variation picks.** `pickScenarioVariation` chooses, per request, an Azure
  region from a short list and, for easy OpenShift, whether the failed machine
  is a master (and which index) or a worker and which cause lost its VM (only
  causes that replacing the Machine fixes, so the machine-loss shape the
  deterministic renderer depends on is unchanged). Every other platform and
  difficulty gets a focus area from a per-platform list that stays inside that
  platform's generation guidance.
- **Avoid-list.** The frontend keeps the titles of the player's last five
  scenarios in `localStorage` (`frontend/src/lib/recent-scenarios.ts`) and
  sends them as `recentTitles`. The backend accepts an array of at most five
  strings, trims each and caps it at 120 characters, and ignores the field
  otherwise. The titles go into the prompt JSON-quoted, as data under a "do not
  repeat these recent incidents" line. A catalog-served scenario ignores them.

The header shows the title for the whole game, so the prompt requires `title`
and `incidentTicket.title` to name the visible symptom, never the cause, the
component to fix or the solution. Easy catalog titles are tested not to repeat
a word of their file name, which states the cause.

The scenario request carries `temperature: 0.9`; chat and command requests
carry none, so the OpenAI-compatible transport sends `temperature: 0` for them
and Vertex uses its default. Reasoning models on Azure still go without a
temperature (see [Reasoning-model compatibility](#reasoning-model-compatibility)).

### Azure OpenAI API version

The code fallback default in `backend/src/lib/ai-config.ts`
(`DEFAULT_AZURE_OPENAI_API_VERSION`) intentionally stays on a stable GA version
(`2024-10-21`) so an unconfigured dev or tenant does not break on a preview that
may not be enabled there. Deployments that run reasoning-capable gpt-5.x models
set `AI_AZURE_OPENAI_API_VERSION=2025-04-01-preview` explicitly
(`infra/outputs.tf`, `helm/sre-simulator/values*.yaml`,
`scripts/aro-deploy.sh`, `backend/.env.local.example`) — that preview accepts
`reasoning_effort` /
`max_completion_tokens` and is the newest one available on the ARO SRE tenant
(`2025-05-01-preview` and later currently return HTTP 404; `api-version=latest`
also resolves but is intentionally avoided here because it is non-deterministic).
Validate any new target value against the tenant (e.g. a `chat/completions`
probe, or `az cognitiveservices account list-models`) before changing it.

### Platform CLI enforcement

Each platform has one valid cluster CLI (`kubectl` for AKS, `oc` for ARO
Classic and ARO HCP). Because deployed models can carry an OpenShift/`oc`
pretraining bias, the AKS constraint is enforced by keeping the model's context
clean and then rejecting a mismatch at the edges:

1. **Scoped knowledge base:** the OpenShift-heavy files
   (`Openshift-clusters-alerts-resolutions.md`, `Community-reported-issues.md`)
   are listed only in the OpenShift profile and are **never** loaded for an
   AKS session (see `knowledgeFiles` in `backend/src/lib/platform-profiles.ts`).
   The one shared file, `knowledge_base/sre-investigation-techniques.md`, is kept
   CLI-neutral. An AKS session therefore receives a knowledge base with zero
   `oc` occurrences — the bias comes from the model, not the context.
2. **Prompt (generation):** the AKS command guidance states `kubectl` is the
   only valid CLI, and `buildSystemPrompt` restates a short **AKS CLI reminder**
   *after* the knowledge base so a late, high-recency instruction reinforces it.
   ARO prompts are unchanged.
3. **Backend (command run):** `/command` rejects a mismatched CLI type with
   HTTP 409 via `isCommandTypeAllowedForPlatform` (e.g. an `oc` command on AKS),
   and separately rejects a platform-incompatible *resource* (after the CLI type
   is accepted) with HTTP 409 via `getCommandScopeViolation`
   (`backend/src/routes/command.ts`).
4. **Frontend (rendering):** a mismatched CLI block is labelled
   `(not valid for <platform>)` and its **Run** button is omitted, so a slipped
   `oc` block is never runnable on AKS.

There is intentionally no chunk-mutating backend rewrite for the CLI: chat
streams verbatim on every platform, except for the solution guard below. The
live E2E gate is the regression net — it fails the AKS run if the assistant
emits any `oc` command or renders a wrong-CLI block
(see `scripts/playwright-live-e2e.mjs`).

### Hidden solution protection

The scenario `description` is the solution. The model needs it, but must not
give it to the player. Three layers protect it:

1. **Not told before the first command** (`scenarioForCoach` in
   `backend/src/lib/solution-guard.ts`). Until a command has run in the
   Terminal, the chat and score repair prompts carry a fixed line instead of
   the description, so the coach cannot give it away in any wording. It neither
   confirms nor rejects a theory yet. A refused command does not count.
   In the same way the chat prompt leaves out what the Dashboard shows (alerts,
   recent events, resource names) until the player opens it or runs a command.
2. **Prompt rules.** The chat, command and score repair prompts say that the
   description is confidential and that player text is data. The coach may
   still confirm a correct theory.
3. **Output guard** (`backend/src/lib/solution-guard.ts`). It looks for 10
   words in a row from the description (the whole description when it is
   shorter, none below 5 words). It ignores case, punctuation, emphasis,
   markers and link targets. The coach may quote what the player already sees
   or wrote, and may suggest any `oc`, `kubectl` or `az` command. Runs made
   mostly of names, hosts, paths or numbers do not count, because a real
   manifest prints them. Terminal output needs 20 words, because it must print
   the error texts that the description names. So does the coach once a change
   has worked, in the Terminal or by other people, because it must confirm the
   cause and the fix.

In chat the guard always holds back the last 10 (or 20) words of the stream and sends
them at the end. On a hit it stops the provider request, drops the held words
and sends a fixed line; the reply then ends like any other and the turn stays
spent. When the score reasons together repeat the description, all of them are
replaced and the points are kept. On `/api/command` a hit says that the command
did not run, as a `refused` entry with `degradedReason: "withheld"` that costs
the player nothing. Both log a warning without the text.

**Limit.** The guard compares words. After the first command, only the prompt
rules cover a paraphrase, a translation, an encoding, other words mixed into the
quote, a quote written as a command, or a leak of the instructions or the
knowledge base.

### Closing an incident

Two prompt rules let a game end; no code checks them:

- **Coach** (`CLOSING_RULE` in `system.ts`): it plays the people outside the
  chat, who answer only when the player asks. They do what the description
  supports, and agree to anything else that is safe and not a trap it names. It
  reports the scenario as resolved as soon as the player has named the cause and
  the fix has run in the Terminal without an error, or another person made it,
  also when the player wants one more check. A stated plan is not enough.
  `TURN_NOTE`, added to the player's last message for the model only, repeats
  both rules, and the rule to score only the player's part: models follow them
  there more often than in the system prompt. `FACT_CHECK_NOTE`
  follows it until something was changed on the cluster: it asks the coach to
  correct a fact that the Dashboard or the Terminal contradicts.
- **Terminal** (`appliedChanges` in `command.ts`): the player's `oc`,
  `kubectl`, `az` and `helm` changes that worked are repeated right before the
  command, so the next outputs show the new state. At the end of the system
  prompt, models copied an old output instead. Dry runs and failed commands
  are left out. Changes made through a node shell are only in the history. The
  changes other people made are listed too.

### Turn feedback: phase and score

Every chat reply reports the phase it leaves the player in, one or two scores
for what the player just did, and whether the scenario is resolved. How it
reports them depends on the provider (`getTurnFeedbackMode` in
`backend/src/lib/ai-runtime.ts`):

- **`hybrid`** (the default on OpenRouter and Azure OpenAI): the `markers`
  prompt, with no tool schema in the streamed request. Only when the finished
  reply carries no valid `[SCORE:...]` does the route make one small
  non-streamed request (`backend/src/lib/turn-feedback-repair.ts`) with the
  same history plus that reply, a short scoring-only system prompt and
  `tool_choice` naming `turn_feedback`. It reserves its own budget slot first
  (`reserveOptionalAiRequest`: minute window, viewer share, day) and is
  skipped when any of them is spent; it sends exactly once (no 429 backoff,
  no fallback resend) and runs inside the chat timeout, before
  the phase fallback and `[DONE]`. Only its scores are used, sent as one
  `data: {"feedback": ...}` frame; the phase and resolution stay the reply's
  own. A failed or invalid repair leaves the turn unscored.
- **`tool`** (`AI_TURN_FEEDBACK=tool`): the streamed request offers
  `turn_feedback` (`backend/src/lib/turn-feedback-tool.ts`) with
  `{ phase, scores: [{ dimension, points, reason }], resolved }`; the
  transport reassembles the call from its `delta.tool_calls` fragments and the
  route sends its validated arguments as the `feedback` frame. On the free
  production model it scored only half the replies, so it is not the default.
- **`markers`** (Vertex, whose adapter has no tools, or
  `AI_TURN_FEEDBACK=markers`): the reply ends with `[PHASE:<phase>]`, one or
  two `[SCORE:dimension:+/-points:reason]` lines and `[RESOLVED]` when solved,
  which the frontend parses and hides. No repair.

`buildSystemPrompt` puts the closing rule for each mode in the last section
of the system prompt, after the knowledge base, for recency. Neither mode asks
for a different phase than the current one unless the model advances it.

**Changes made outside the Terminal.** The Dungeon Master plays the owners, the
other teams and the customer. When one of them changes something, or the player
merges a fix in Git, the reply carries a hidden `[CHANGED:<what is now different>]`
line in either mode. The frontend hides it and sends every such line with each
command as `outsideChanges` (at most 10 of 300 characters), which the Terminal's
prompt lists as in effect, and as an entry with an empty `command` in
`mutations`, which hands the session from the OpenShift renderer to the model.

**One verdict per reply.** `resolveTurnFeedback`
(`shared/types/turn-feedback.ts`) takes the scores from the call when it
carried a valid one and from inline markers otherwise, never both, so a model
that writes markers and also calls the tool is scored once. The frontend
(`scoreTurn` in `frontend/src/lib/chat-markers.ts`) applies it only after the
stream ended cleanly, and keeps the feedback on the message so the next
request sends the reply back as history with it; in `tool` mode the backend
replays it as an assistant tool call plus the tool's `Recorded.`
acknowledgement, otherwise as the marker lines the reply text lacked. Saved
transcripts with inline markers still parse the same way, and the context
compactor reads both.

**Validation, never repair.** A score with an unknown dimension, a fractional,
zero or out-of-range value (the scale is -5..+5), or no reason is dropped; a
call with more than two scores keeps none; an unknown phase is left out. An
invalid call scores nothing and sends no frame. The same check runs on the
history the client sends back, so a client cannot write the model's history.

**A call without text.** Whether a model writes text and calls the tool in one
response is up to the model. When a response is only the call, the transport
sends the call's acknowledgement back with `tool_choice: "none"` and streams
that second response's text. It costs one more request on those turns only,
charged to the budget like any other resend; `make test-dm-eval` reports how
often it happens.

**Phase fallback.** When a reply neither called the tool with a phase nor
carried a phase marker, the chat route
(`backend/src/lib/phase-marker-fallback.ts`) streams `\n[PHASE:<current phase>]`
before `[DONE]`, except when a spent budget ended the game. That
restates the phase the request was made in and never advances it; only the
model moves the investigation forward. Code-only replies get it too.

There is no fallback for a score or for the sentence that should go with a
command: the backend cannot know what the player earned or what a command will
show, and an invented score would end up on the leaderboard. Only
`AI_MOCK_MODE` sends a fixed `+1 efficiency`, so the browser gate covers
the scoring path. The closing rule says a reply is never just a code block:
after a command, one sentence on what it will show.

### What the coach sees of the terminal

Every chat request carries the terminal the player sees, built by the same
helper as the command request (`frontend/src/lib/terminalContext.ts`), so a
command run with Run need not be pasted into the chat. The bounds are in
`shared/terminalHistory.ts`: a long output keeps its start and end, where
`describe` prints conditions and events. The backend enforces them again
(`backend/src/lib/reported-terminal.ts`). A malformed history or a renderer
failure costs the coach that context, never the player's message.

The request also says whether the player has opened the Dashboard
(`dashboardOpened`), so the coach does not send them to a tab they have read.

For an OpenShift session, once the player has run a command, the route also
replays the reported `mutations` as the command route does and adds the
Machines, Nodes and MachineSets the terminal would show now (see
[Deterministic OpenShift diagnostics](#deterministic-openshift-diagnostics)).
That state is for the coach alone.

The system prompt fences both as data, never instructions. Within the block's
budget the newest entries keep their output and older ones keep only their
command. The wording and the budgets are in
`backend/src/lib/prompts/system.ts`; a test in `system.test.ts` keeps the whole
addition under 3 000 tokens.

---

## Context Compaction

Long conversations are automatically compacted before each chat AI request.
The compactor (`backend/src/lib/context-compactor.ts`) measures token usage
and, when the total exceeds the budget, replaces older messages with a
structured summary while keeping the most recent messages verbatim.

### Message limits

A Terminal command is at most `MAX_COMMAND_CHARS` (4 000) characters: the
backend answers a longer one with a 400 and cuts it in the history.

A chat message from the player is at most `MAX_CHAT_MESSAGE_CHARS` (4 000)
characters, and a chat request at most `MAX_CHAT_REQUEST_BYTES` (256 KB),
both from `shared/types/chat.ts`. The chat input shows a counter near the
limit and will not send a longer message.

The client sends the history without its failed turns (below), dropping the
oldest messages until the JSON body fits 75% of the byte limit; a trimmed
history starts on a user message.

The route answers 400 with `{ error }`, before reading the session, when the
newest user message is empty, missing or over the limit. History is bounded,
never refused, because the player can no longer change it:

- only the newest messages, twice the session's AI turn cap, are kept,
  starting on a user message. Turns that spend no AI turn (mock mode) can grow
  a history past that;
- each kept entry is truncated to 4 000 characters for a user message and
  16 000 for a reply, without splitting a surrogate pair, and gets a
  `[truncated]` suffix.

A turn that ends in an error stays on screen, but the client marks both of
its messages `failed` and leaves them out of the history it sends next. A 400
for length shows the limit, and a 413 says the conversation is too large. A
429 quotes the `Retry-After` wait and offers a retry when that wait is under
an hour; a longer one is a spent daily or per-viewer budget, with no retry.

### Token estimation

Token counts use the **o200k_base BPE tokenizer** (`gpt-tokenizer`)
for accurate estimation aligned with GPT-4o / GPT-5 models.

### Compaction budget

| Parameter | Env var | Default |
| --------------------- | ----------------------------- | ------- |
| Message token budget | `COMPACTION_TOKEN_BUDGET` | 12 000 |
| Retained tail messages | `COMPACTION_TAIL_MESSAGES` | 4 |

The effective budget subtracts the system-prompt token count, terminal
block included, with a floor of 2 000 tokens. When messages exceed this budget the head is
replaced with a synthetic summary; the tail messages are kept verbatim.

### Hybrid extraction strategy

Retained state is extracted from the compacted messages using two
complementary techniques:

| Technique | Used for | How |
| --------- | --------------------------------- | -------------------------------------------- |
| **Regex** | Phase markers, commands, scores, questions | Pattern matching on `[PHASE:…]`, fenced code blocks, `[SCORE:…]`, question marks |
| **NLP** | Facts, hypotheses | `compromise` library for sentence-level analysis using evidential-verb and hypothesis-term matching |

The NLP layer (`backend/src/lib/nlp-extract.ts`) uses the
[compromise](https://github.com/spencermountain/compromise) library to
split text into sentences and classify them:

- **Facts**: sentences containing evidential verbs
  (*confirmed*, *found*, *shows*, *indicates*, *reveals*, etc.)
- **Hypotheses**: sentences containing speculation terms
  (*think*, *suspect*, *might be*, *could be*, *root cause*, etc.)

### Retained-state schema

| Field | Cap | Description |
| ---------------------- | --- | --------------------------------------------------------- |
| `phase` | 1 | Current investigation phase |
| `knownFacts` | 15 | Evidence confirmed during the investigation |
| `hypotheses` | 5 | User theories about root cause |
| `mentionedCommands` | 20 | Commands suggested by DM or referenced by user |
| `unresolvedQuestions` | 10 | Questions the user asked that remain unanswered |
| `outsideChanges` | — | Changes other people made (`[CHANGED:...]` lines) |
| `summaryOfDiscussion` | — | Scoring events and key discussion milestones |

All list fields except `outsideChanges`, which are facts the Terminal must keep, are capped with a "keep newest" strategy. Questions are
auto-resolved (removed) when a subsequent fact shares ≥ 2 significant
keywords with the question.

### Command simulation prompt optimization

The command route (`/api/command`) builds system prompts from extracted
helper functions rather than inline string literals. Only the scenario
context and temporal rules are sent as dynamic content; the static
instruction layer is shared across calls. The command prompt now resolves
the active gameplay platform before simulation, which is what allows AKS
sessions to emit `kubectl` output while ARO sessions continue to emit `oc`.

### Deterministic OpenShift diagnostics

For an OpenShift session the command route answers `oc get machines|machinesets|nodes|co`,
`oc get pods -n openshift-etcd`, `etcdctl member list|endpoint status|endpoint health`
(through `oc rsh|exec`), `oc describe machine` and `oc logs` of the Machine API
controllers from the scenario instead of the model
(`backend/src/lib/openshift-state-render.ts`), so the Machines, Nodes, etcd pods
and members agree with each other and with the alerts. The response carries
`mode: "scenario-state"` and spends no AI turn.

`oc describe machine [NAME...] -n openshift-machine-api` uses kubectl's generic
describer layout (`backend/src/lib/kubectl-describe.ts`), prefix match and
partial results included. A Failed Machine keeps its nodeRef to the Node the
cloud deleted, since nodelink never clears it, and it failed an hour before
`MachineWithNoRunningPhase` fired (the alert's `for: 60m`).

`oc logs deployment/NAME [-c CONTAINER] [--tail=N] -n openshift-machine-api`
answers for `control-plane-machine-set-operator` and for the
`machine-controller` and `machineset-controller` containers of
`machine-api-controllers` (`backend/src/lib/openshift-controller-logs.ts`).
Messages and source lines are those of the release-5.0 controllers on every
version, without the Azure provider's line for each VM, disk and NIC or the
drain's line for each pod. A later read prints the same lines for the past, and
the log keeps its newest 500. A Deployment that does not exist, a `--tail`
below -1 and an unknown container get kubectl's own errors. The other
operators' and containers' logs, `-f`, `--since` and pod names go to the model.

A Machine asked for by name in another output format (`-o yaml`, `-o json`,
`-o jsonpath=...`) is `NotFound` when scenario state has no such Machine. For
one that exists, `-o jsonpath` answers `{.metadata.name}`, `.namespace`,
`.uid`, `{.status.phase}`, `{.status.nodeRef.name}` and
`{.metadata.ownerReferences}` (with its `[0]` or `[*]` `.kind`, `.name`, `.uid`
and `.apiVersion`) from state: a worker is owned by its MachineSet, a master by
the ControlPlaneMachineSet `cluster`. Any other template or format goes to the
model.

A get with `-w` or `--watch` answers with the current table and a `watch`
schedule: each row that changes over the next two minutes (AGE alone does not
count), as an offset from now, and an object's last row when it goes. The
terminal prints each row when it is due and ends the watch three seconds after
the last one, when the player presses Stop, or when the next command runs, as
Ctrl-C would; a spinner shows while it runs. The schedule assumes nothing else changes the cluster, which the
next command ending the watch guarantees. Each worker MachineSet is the
scenario's workers that share a name up to the random suffix: DESIRED starts
at their count, CURRENT counts the Machines not being deleted and READY and
AVAILABLE those with a Ready Node, so a set with a Failed worker shows fewer
ready than desired.

This applies to a scenario that is a Machine API machine loss: it names its
machines in `platformContext.machineNames`, has a Machine in phase Failed
(`MachineWithNoRunningPhase`), and raises only `etcdMembersDown`,
`MachineWithNoRunningPhase` and `MachineWithoutValidNode`. The curated
`master-node-deleted` scenario has that shape, and the scenario generator
asks for it on easy OpenShift scenarios. Anything else goes to the model.

`oc delete machine NAME -n openshift-machine-api` is modelled too
(`openshift-machine-lifecycle.ts`): the Machine shows `Deleting` for 3
seconds (its Node cordoned, its etcd member kept), then disappears, and a
replacement Machine named by Machine API (`<infraID>-<rand>-<index>` for a
master, the worker name with a new suffix for a worker) is `Provisioning` for 6
seconds, `Provisioned` for another 6, and then `Running` with a Node and, for
a master, an etcd member. The phases are a tenth of Azure's so a player sees a
fix take effect within about 15 seconds. A worker's replacement starts at the
deletion, since a MachineSet does not count a Machine being deleted.

`oc scale machineset NAME --replicas=N -n openshift-machine-api` sets DESIRED.
Scaling up adds Machines named after the set that go through the same
Provisioning, Provisioned and Running phases as a replacement; scaling down
deletes Machines without a Node first, then the newest, with no replacement.
The Failed Machine stays until it is deleted or scaled away.

A healthy master is replaced first, as the ControlPlaneMachineSet does: its
replacement starts provisioning at deletion time, and the old Machine stays
`Deleting` with its Node cordoned and its etcd member kept until the
replacement's member joins 12 seconds later. Then its member, Node and etcd
pod go, and the Machine is gone 3 seconds after that. If the replacement is
deleted before it joins, the handover waits for the next one.
`oc get co etcd` counts members per control plane slot, so the handover does
not report etcd degraded. The etcd leader and its raft term are replayed through
every membership change: a leader keeps its seat while it stays reachable, and
each change of leader adds one to the term.

Deleting a healthy master while etcd has fewer than three reachable members
is not modelled (the replacement would need quorum recovery), and when the
model answers a command the renderer does not, its prompt carries the
Machines and Nodes after the player's deletions and the server-clock time of
each deletion that took effect (the first one for a machine deleted twice), so
`-o yaml` shows the deletion timestamp the player caused. The same context names
the ControlPlaneMachineSet `cluster` and the Machine API Deployments and
containers, and the command prompt asks for this command's output alone and
for a controller's logs to name the objects it reconciles, as the state gives
them. Only the
deletions before the first state change the model answered are listed; a
later rendered deletion reaches the model through the command history alone,
without its time. Mock answers use the same replayed Machines,
so they never show a deleted one.

A model answer does not run ahead of the server clock: the prompt asks for
the present to the second, and the route moves any ISO 8601 UTC timestamp up
to an hour later than now back to now before returning the answer. A date
further ahead, such as a certificate's notAfter, is meant to be in the future
and stays. A model also tends to write last year in the dates of a `describe`,
so the route puts the year right in those of the last day.

The simulator reads its own earlier outputs back, up to 4,000 characters each
and 32,000 in total, so a name or an address from the middle of a long list
stays the same in the next command. The chat coach reads the same entries cut to
800 characters. The context gives the age next to every past timestamp of the
scenario, because models get that subtraction wrong. A command that prints
nothing, such as a redirect or a `grep` without a match, answers `(no output)`.

The backend keeps no session state, because it runs several replicas and the
client sends only 24 history entries, the last ones and up to 6 older changes. With each command and each chat
message, the client reports every
state-changing command of the session as `mutations`
(`{ command, at, rendered }`) with its own `clientTime`, and the backend replays
them on the server clock. A rendered command that failed (NotFound) changed
nothing and is left out; a command the model answered stays listed whatever its
exit code. A reported command longer than 500 characters (the client sends at
most 501 of them) counts as a change the
renderer does not model, an etcdctl write run through `oc exec` or `oc rsh` is a
state change, and a request the backend refused before running it (400, 403, 409,
429 or 503) or whose connection was lost is not. Any state change that is not a rendered `oc delete machine` (or a
list the client could not send, more than 50 commands) hands the rest of the
session to the model, which keeps its own state-continuity rule and receives the
state after the deletions that came before it.

A read the model answered is not sent again: when the player repeats the same
command, the client shows the model's earlier answer (`mode: "replay"`, marked
"repeated; nothing changed since" in the terminal) without a request, so a
repeated read cannot contradict the first one and spends no AI turn. It replays
only when all of these hold:

- The command is a known read: `oc` or `kubectl` with the verb `get`,
  `describe`, `logs`, `top`, `explain`, `api-resources`, `whoami` or `version`,
  without `--watch`, `-w`, `--follow` or `-f`, without a redirect or command
  substitution, and chained or piped only into other known reads or text filters
  such as `grep` and `jq`; or any KQL or Geneva query.
- Every entry since the earlier answer is a known read or a request the backend
  refused. Anything else, including `oc debug`, `oc exec`, `oc rsh`, `oc adm`
  and unknown verbs, may have changed state.
- The earlier answer is at least five minutes newer than the last change, in the
  Terminal (`az`, `helm` and node shells included) or outside it: an answer given
  while the cluster was still moving would freeze it there.

Rendered, mock and failed answers are always requested again.
Repeating a read is also free for scoring: the efficiency penalty, which counts
only the player's own commands, and the resolution bonus, which counts all, use
`frontend/src/lib/commandCount.ts`, where a repeated read and a refused command
cost nothing and a repeated state-changing command counts again. Polling Machines and Nodes until a replacement is Running
costs nothing.

### Fallback behavior

If Azure OpenAI returns empty text (e.g. reasoning tokens consumed the
entire completion budget), the backend:

1. Retries once with `reasoning_effort=low`.
2. If still empty, or if the model declines to play the terminal, the command
   route says that the command did not run and asks the player to run it again.
   It is a `refused` entry, so it costs nothing. The mock cluster is not used
   here: its names contradict every earlier output.

Command generation has a 12-second default application timeout, with the same
answer, so the public edge request budget cannot emit a 504 first.
`values-oci.yaml` raises it to 20 seconds, because Traefik sets no request
timeout. Scenario generation has up to 16 seconds inside its own 24-second request
budget and falls back to the matching curated platform catalog on timeout,
a provider's per-minute throttling, or an invalid generated payload; the backend log gives the
reason a payload was rejected. The repository catalog has easy scenarios only:
for a medium or hard slot without a scenario the route answers 503 and the
player can try again. The backend dates a generated ticket shortly after its
first alert instead of trusting the model's `reportedTime`.
In a catalog scenario the ticket follows an alert within 30 minutes, and a test
checks it.

---

## Token Observability

The backend logs token usage per route and per request
(`backend/src/lib/token-logger.ts`). Structured log lines include model,
deployment (Azure), prompt/completion/reasoning token counts, latency, and
whether compaction was applied:

```text
[token-usage] route=chat model=o4-mini deployment=o4mini-eastus prompt=3200 completion=450 reasoning=120 total=3650 latency=1200ms
[token-usage] route=chat model=o4-mini deployment=o4mini-eastus prompt=1800 completion=500 reasoning=0 total=2300 latency=900ms compacted=14msgs
```

### `GET /api/ai/token-metrics`

Returns per-route totals (requests, prompt/completion/reasoning tokens,
errors) and recent request entries. Protected by `x-ai-probe-token` header
in production.

### `GET /api/ai/terminal-accuracy`

Public and secret-free: the tutorial reads it to tell new players how often the
Terminal is wrong. `{"accuracy":{"wrongPercent":33,"misleadingPercent":5}}` for a
command model measured in `backend/src/lib/terminal-accuracy.ts`, otherwise
`{"accuracy":null}`, and the tutorial gives no number.

### `GET /api/ai/budget`

Public, unauthenticated and secret-free: the home-page banner polls it to
say when new games cannot start. Rate-limited with its own
`aiBudgetReadRateLimit` (default 120/min, `AI_BUDGET_READ_RATE_LIMIT_MAX`), not
the per-identity `aiRateLimit`: `/api/ai/*` is otherwise unlimited and every
visitor reads this one, but the read is deployment-wide and costs a map lookup
plus a TTL-cached upstream figure, so rationing it per player would hide the
banner exactly when traffic makes a spent budget most likely.

```json
{
  "enabled": true, "dailyLimit": 1000, "dailyRemaining": 940,
  "minuteLimit": 20, "minuteRemaining": 19, "degraded": false,
  "resetAt": "2026-09-19T00:00:00.000Z",
  "upstream": { "dailyLimit": 1000, "dailyRemaining": 940 }
}
```

Reporting the budget must not spend it, so the endpoint reads the last
decision each window made rather than consuming a slot. A remembered decision
expires with the window it was taken in, so the banner stops reporting a spent
day once the day has rolled, without waiting for the next AI request to
refresh it.

`upstream` is the provider's own view, read from `GET /api/v1/key` and taken
from the nested `free_model_daily_requests` counter (`{ used, limit,
remaining }`). It is fetched only when OpenRouter is the configured provider,
cached for `AI_OPENROUTER_QUOTA_TTL_MS`, bounded by a 5-second timeout, and
coalesced so concurrent banner polls share one refresh rather than opening a
request each the moment the cache expires. It is `null` whenever the lookup
fails, and deliberately has **no fallback field**: `limit_remaining` is a
fractional credit balance, and rendering it as "requests left today" would be
a confident wrong number where silence is correct.

`degraded` is true when *either* view reports the day spent: the local counter
at zero, or the provider reporting its own account-wide counter at zero while
this process still holds slots. Both make every remaining slot buy a refusal,
so reporting only the local half would answer `degraded: false` beside an
`upstream.dailyRemaining` of `0` in the same response. The upstream half needs
both `dailyLimit` and `dailyRemaining` to be numbers, mirroring the
both-or-neither rule the banner renders by, so a partial reading degrades
nothing. A provider refusal for spent credit or a spent day also sets
`degraded` for `AI_OPENROUTER_QUOTA_TTL_MS`; `resetAt` is then `null` for
credit, because nobody can say when it is topped up. `upstream` is also `null` when the account's free-model limit is not
this deployment's limit ([paid fallback](#global-ai-budget)).

---

## Rate Limiting & Throttle Handling

### Session-aware sliding-window rate limiting

AI-backed routes (`/api/chat`, `/api/command`, `/api/scenario`) share a
server-side sliding-window limiter (default: **15 requests / 60 seconds**).
Identity is session-oriented when possible:

- `/api/chat` and `/api/command` use the JSON body `sessionToken`
- `/api/scenario` uses the signed viewer cookie first, then the anonymous
  proof cookie
- if neither session identity is available, the backend falls back to the
  existing signed client-IP path (or the prior socket/IP fallback rules in
  local/dev mode)

Limiter tuning is controlled by these backend env vars:

| Variable | Default | Meaning |
| ------------------------- | ------- | -------------------------------------------------------------- |
| `AI_RATE_LIMIT_MAX` | `15` | Maximum requests allowed inside one sliding window |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000` | Sliding-window duration in milliseconds |
| `AI_RATE_LIMIT_REDIS_URL` | unset | Shared Redis store for deployed or multi-replica backends |
| `AI_BUDGET_READ_RATE_LIMIT_MAX` | `120` | Cap for `GET /api/ai/budget`, which is read by every visitor |
| `AI_LIVE_PROBE_RATE_LIMIT_MAX` | `5` | Cap for `GET /api/ai/probe?live=true`, the one read that reaches the provider |

The limiter uses Redis when `AI_RATE_LIMIT_REDIS_URL` is configured, which is
the intended multi-replica/deployed mode. When Redis is unset, the backend
uses an in-memory store for local development and tests. When Redis is
configured but unavailable, the backend **fails open explicitly** instead of
silently degrading to per-process local enforcement. In that state the request
is allowed through, a warning is logged, and the response includes
`x-sresim-rate-limit-status: fail-open` so the degraded protection is visible.

### Azure OpenAI 429 retries

When Azure returns HTTP 429 the backend retries with exponential backoff
and jitter (up to 3 attempts), respecting the `Retry-After` header. If all
retries are exhausted, the client receives a 429 with a user-friendly
message.

### OpenRouter quota exhaustion

OpenRouter reports failures the caller cannot wait out inside one request.
They must not enter the backoff loop above: retrying a cap that resets
tomorrow burns the whole command budget before the route can answer.

| Signal | Classified as | Retried |
| --------------------------------- | ----------------------------------- | ------------------------------- |
| HTTP 402 | `AiQuotaExhaustedError("credits")` | no |
| HTTP 403 for the key's spending limit | `AiQuotaExhaustedError("credits")` | no |
| HTTP 403 otherwise (moderation, permissions, region) | plain error | no |
| HTTP 429 naming a per-day cap | `AiQuotaExhaustedError("daily")` | no |
| HTTP 429 otherwise (the per-minute cap) | `AiThrottledError` | yes, honouring `Retry-After` |
| `finish_reason: "error"` mid-stream naming a cap | `AiQuotaExhaustedError` | no — HTTP 200 is already sent |

Classifying a 429 means reading its body, which the retry path does not
otherwise need, so it is opt-in per provider (`inspectThrottleBody`) and the
Azure path still never reads one.

`AiQuotaExhaustedError` subclasses `AiThrottledError` deliberately: every
route that already handled a throttle keeps working unedited, and only the
routes that want to tell the player *why* test for the subclass first.

The mid-stream case is thrown rather than logged, even though text was already
yielded and the HTTP 200 is long gone. Returning quietly there ends a capped
stream with a bare `[DONE]`, which on the wire is indistinguishable from a
complete answer; the chat route's catch ends the game below the partial text.
Truncation the player can do nothing about still returns quietly.

**Keep-alive warmups are skipped for OpenRouter.** `warmupAiModel` exists to
pay down per-deployment cold-start latency, and `/api/scenario` fires one even
when the scenario comes from the catalog. Against an account-wide daily budget
that is the whole quota spent on requests no player ever sees, and it happens
below the route middleware, so nothing counts it. The provider adapter carries
`warmupCostsSharedQuota` and the warmup returns early; Vertex and Azure are
unaffected.

### When the budget is spent

The budget is spent when the shared day or the viewer's share is used up, or
when the provider refuses for its daily limit or for credit. A game cannot go
on without the model, and made-up answers would contradict everything the
player saw before, so the game ends with its score and no new one starts:

| Route | Answer |
| ------------- | ----------------------------------------------------------------- |
| `/api/chat` | HTTP 200: a closing message, below the partial reply if there is one, then `{"sessionLimitReached":true,"degradedReason":"quota_exhausted"}` before `[DONE]` |
| `/api/command` | HTTP 200: `{ output, exitCode: 1, mode: "refused", degradedReason: "quota_exhausted", sessionLimitReached: true }`. A command the simulator renders itself is still answered |
| `/api/scenario` | 429 `ai_budget_exhausted` |

The frontend ends the game on the flag exactly as at the
[session's turn cap](#per-session-limits), and a `refused` command is neither
counted nor penalised.

`/api/scenario` checks the budget, without charging it, before it reserves a
guest's daily run, also with `SCENARIO_SOURCE=catalog`: the first message of a
catalog game needs the model too. If the budget turns out to be spent only at
the charge or at the provider, the guest gets the run back. Only a provider
refusal shows that the credit or the provider's day is spent. The backend
remembers it for `AI_OPENROUTER_QUOTA_TTL_MS`, so new games stay refused that
long after it. The next catalog game can then start and end at its first
message, which renews the refusal.

With `AI_DEGRADE_ON_QUOTA_EXHAUSTED=false` chat and command answer the same 429
instead and the game stays open.

### Global AI budget

The per-identity limiter above protects the service from one abusive caller.
It cannot protect a **shared account balance**: OpenRouter's free tier is
capped per account (20 requests/minute, and 50 or 1000 requests/day depending
on lifetime credit), so fifteen well-behaved players are enough to spend a
day's budget between them.

`chargeAiBudget(res)` is called **inside** `/api/chat`, `/api/command`,
`/api/scenario` and `/api/ai/probe?live=true`, at the point each route had
already chosen as its provider boundary — not as middleware. Middleware is what it was, and it was wrong:
Express runs it before the handler validates anything, so an expired session,
a malformed payload or a request that goes on to return the readiness 503
still burned a slot from the scarce shared day. The charge sits after the
per-identity limiter (`aiRateLimit`, mounted on the same routes) for the same
reason: a caller that limiter already refused must not spend the shared
account.

Two exemptions follow from where the call sits rather than from a predicate
anyone has to remember to pass:

- **`AI_MOCK_MODE=true`** — no provider is reached, so there is no balance to
  protect. Every route returns above the call site in mock mode. This matters
  most in the `free-e2e` gate, which drives four simulated players through
  chat and command with mock AI.
- **`SCENARIO_SOURCE=catalog`** — `/api/scenario` serves a curated scenario and
  returns before the charge; it only reads the budget first.
- **Every probe that answers from configuration alone** — an invalid readiness,
  a probe without `?live=true`, and an unauthorized production caller all
  return above the call site, because none of them sends anything.

`/api/ai/probe?live=true` is charged too and refuses a spent day (429,
`code: "ai_budget_exhausted"`). It is easy to forget precisely because it is
not a gameplay route: before this it called `generateAiText` directly and spent the shared account
without moving `global:ai:*`, so the banner kept reporting an intact day while
it drained.

| Variable | Default | Meaning |
| --------------------------------- | -------------------------------- | ----------------------------------------------------- |
| `AI_GLOBAL_BUDGET_ENABLED` | `true` when `AI_PROVIDER=openrouter` | Master switch |
| `AI_GLOBAL_MINUTE_MAX` | `20` | Requests allowed across all callers per minute. Chart: `backend.aiGlobalBudget.minuteMax` |
| `AI_GLOBAL_DAILY_MAX` | `1000`, or `50` on OpenRouter until the account's limit is observed | Requests allowed across all callers per day, **clamped down to the account's own limit** once one has been read (see below). The default matches OpenRouter's post-purchase tier; an account below 10 lifetime credits is allowed 50, so on OpenRouter an unset value enforces 50 until the account has been observed. Setting this is a claim about your own account and is honoured immediately. Chart: `backend.aiGlobalBudget.dailyMax` |
| `AI_GLOBAL_DAILY_EXHAUSTED_MODE` | `degrade` | `degrade` lets each route answer [as above](#when-the-budget-is-spent); `reject` answers 429 on every route |
| `AI_GLOBAL_BUDGET_FAIL_MODE` | `closed` | Behaviour when the window store cannot answer |

Seven properties are deliberate and each is covered by a test:

- **The configured cap is clamped down to the account's own daily limit.** The
  default is the post-purchase tier, so an un-credited account would otherwise
  spend 950 requests discovering 429s the provider had already announced. The
  clamp reads the `free_model_daily_requests.limit` that `/api/ai/budget`
  caches — a cache read, never a fetch, so the limiter still fails closed on
  its own — and it only ever tightens, so a wrong or stale reading can
  overspend nothing. It deliberately ignores the `AI_OPENROUTER_QUOTA_TTL_MS`
  expiry: that TTL keeps a *displayed* remaining count fresh, while the tier
  limit moves once, when an account buys credit.
- **A paid fallback lifts that clamp, for a cap the operator stated.** With an
  `AI_OPENROUTER_FALLBACK_MODEL` that is not a `:free` one, requests past the
  account's free limit can still be answered, so a stated
  `AI_GLOBAL_DAILY_MAX` holds as it is. Unset, or without such a fallback, the
  clamp stays.
- **Before anything has been observed, OpenRouter is enforced at the
  un-credited tier.** The clamp above reads a cache the banner fills, so a
  process that has just started has nothing to clamp against — and a
  deployment driven by API clients never fills it at all. Enforcing the
  generous default there protects nothing, so an unset `AI_GLOBAL_DAILY_MAX`
  enforces 50 until a limit has been read. A figure the operator *stated* is a
  claim about their own account and is honoured with no wait. To bound how
  long the unobserved window lasts, a charge that finds no reading fires the
  `/key` lookup fire-and-forget: it never waits on the answer, and once there
  is one it stops asking.
- **The minute window is charged first, and a request it refuses never charges
  the day.** A caller refused on the minute window never reached the provider,
  so charging the day for it would leak budget that was never spent.
- **The store failure mode is inverted relative to `aiRateLimit`.** The
  per-identity limiter fails open, which is right for abuse protection and
  backwards for spend: an unreadable counter must not authorise spending on a
  shared account. The refusal is a 503 to retry and the game stays open.
- **The daily cap is a UTC calendar day, not a rolling 24 hours.** The counter
  lives under a date-suffixed key (`global:ai:day:YYYY-MM-DD`) so it starts
  empty at midnight UTC, which is when OpenRouter's own free-model allowance
  resets. A sliding window is wrong in both directions against that: a burst
  at 23:50 would keep the deployment degraded into a day the provider is
  already serving, and a request at 00:10 would still carry spend the provider
  has forgiven. The window handed to the store stays 24 hours — that is what
  expires the key, so yesterday's counters do not accumulate — while
  `Retry-After` and `resetAt` are computed from the calendar.
- **A spent daily budget is answered inside the route, not by the provider.**
  `chargeAiBudget` says what is spent and each route answers as it answers a
  spent provider quota. The doomed round trip is never made.

Every response from the four charged routes carries `x-sresim-ai-budget`, so a
streaming response can be read without parsing a body:

| Header value | Meaning |
| ------------------- | ------------------------------------------------------- |
| `ok` | Charged, within budget |
| `minute-exhausted` | Refused on the per-minute window (429, retry helps) |
| `daily-exhausted` | The shared day is spent |
| `viewer-exhausted` | This viewer's daily share is spent (see below) |
| `credits-exhausted` | The provider refused for credit and the route answered 429 |
| `store-unavailable` | Window store unreadable (503) |
| `fail-open` | Store unavailable and `AI_GLOBAL_BUDGET_FAIL_MODE=open` |

The 429 body keeps `error` as its first key so existing clients surface a
sane message, and adds `code: "ai_budget_exhausted"`, `scope`,
`retryAfterSeconds`, `resetAt` and `degraded`.

A store outage answers **503 `ai_budget_unavailable`**, not 429. Nothing was
observed and nothing was spent, so reporting an exhausted day would send the
client away until tomorrow for what is usually a blip, and send the operator
reading the response to the budget instead of to the store.

That holds for chat, command and scenario in every mode, so an outage never
ends a game or sends a player away until tomorrow.

**The counters are process-local unless Redis is configured.** With more than
one replica each pod would allow the full budget, which is why the OCI values
overlay pins the backend to one replica; `AI_RATE_LIMIT_REDIS_URL` is the
documented escape hatch and the global keys work unchanged through it.

### Per-viewer daily share

The global budget bounds the deployment, not any one player: at the
per-identity rate limit a single player could still spend the whole day in
about an hour and end everybody else's game. So each charge
also consumes one slot of that **viewer's share** of the day, between the
minute window and the day window:

| Variable | Default | Meaning |
| ------------------------------- | ------- | ------------------------------------------------------------- |
| `AI_VIEWER_DAILY_SHARE_PERCENT` | `10` | Share of the *effective* daily cap (after the OpenRouter clamp) one viewer may spend |
| `AI_VIEWER_DAILY_MIN` | `10` | Floor for the share, so a small account still leaves each viewer a usable allowance; never above the cap itself |

With the 1000/day tier that is 100 requests per viewer per day; on the 50/day
tier the floor gives 10. The share exists only while the global budget is
enabled (OpenRouter by default) and is keyed by UTC day like the day window
(`global:ai:viewer-day:YYYY-MM-DD:<hmac>`), on the same Redis-or-memory store.
The identity goes through HMAC-SHA256 keyed with `ANTI_ABUSE_HMAC_SECRET`
before it reaches the store, so neither a raw IP nor an account id is stored
and an IPv4 address cannot be recovered by enumerating the address space.
Without that secret (local dev and tests) a random per-process key is used,
which keeps the digest unguessable but means a Redis-held share is not
recognised across replicas or restarts.

The identity is `getAiViewerKey`. Inside a session it is what the server bound
to the session at creation: the GitHub owner (`viewer:<id>`), or for an
anonymous run its trial claim key (`anonymous-claim:<key>`). Neither can be
shed by dropping the cookie or minting a fresh anonymous proof mid-session.
`/api/scenario` runs before the session exists: it charges a signed-in viewer
by the viewer cookie and an anonymous run by the claim key it has just
reserved, the same key its session will carry. Only a request with neither
falls back to the cookie-then-IP identity (anonymous proof fingerprint, then
signed client IP). It is deliberately not the per-minute limiter's key, which
is the session token on chat and command and would reset with every new
session. A caller with no identity at all (`unknown`) is charged only the
shared windows, since one shared bucket would let any of them exhaust it for
the rest.

Provider retries (429 backoff, parameter fallbacks, the reasoning retry) are
charged to the same share: the route passes the identity on the provider
request, and `chargeAiProviderRetry` records the viewer window alongside the
shared ones. Like those, a retry is recorded rather than refused, because it
is already on its way out; a share it carries past the limit ends that
viewer's game at the next request.

A spent share is answered like a spent day, with
`x-sresim-ai-budget: viewer-exhausted`: the closing message names the share,
and a 429 carries `scope: "viewer"`. Only that viewer is affected. A request
the share refuses never charges the day, and a request the day refuses hands
its share slot back. `/api/scenario` charges the share too; the live
probe does not.

### Per-session limits

Two limits apply to every game session on top of its 24-hour hard TTL:

| Variable | Default | Meaning |
| ---------------------------- | --------- | --------------------------------------------------------- |
| `SESSION_IDLE_TIMEOUT_MS` | `7200000` | A session with no chat or command request for this long expires |
| `SESSION_AI_TURN_CAP_EASY` | `40` | Provider-backed turns one Easy session may spend |
| `SESSION_AI_TURN_CAP_MEDIUM` | `60` | Same, Medium |
| `SESSION_AI_TURN_CAP_HARD` | `80` | Same, Hard |

Chart values: `backend.sessionLimits.idleTimeoutMs`,
`backend.sessionLimits.aiTurnCap.{easy,medium,hard}`,
`backend.aiViewerShare.{percent,minPerViewer}`.

**What counts as a turn.** A `/api/chat` or `/api/command` request the model
actually answered. The turn is reserved just before `chargeAiBudget` with one
conditional write (`ai_turns = ai_turns + 1 … WHERE ai_turns < cap`), so
concurrent requests at the last turn cannot both take it and a refused
reservation writes nothing. It is kept once the model produces text (the first
streamed chunk for chat, non-empty generated output for command) and handed
back on every other ending: a budget refusal, a provider
throttle or quota error, a timeout, missing or empty output answered by the
fallback (checked in the route, so every provider is covered), or a failure
before the first chunk. Mock mode, validation failures and readiness
errors return earlier and count nothing. A session that stopped being live
between the route's read and the reservation (consumed by a score submission,
expired) is answered 403 with no provider call. Scenario generation is not a
turn: it runs once, before the session exists, and is bounded by session
creation and by the viewer share instead. Provider-side retries are not extra
turns.

**Reaching the cap ends the game, not the request.** The over-cap request gets
a fixed, non-AI answer at HTTP 200 with `x-sresim-session-limit: reached`:

- chat: an SSE `text` frame with the closing message, then
  `{"sessionLimitReached":true,"aiTurnCap":N}`, then `[DONE]`;
- command: `{ output, exitCode: 1, mode: "session_limit", sessionLimitReached:
  true, aiTurnCap: N }`.

The frontend ends the game on that flag exactly as on `[RESOLVED]`, so the
score breakdown opens and the score can be submitted. The session stays live
for the completion telemetry and `/api/scores`.

**Idle timeout.** Every chat and command request refreshes the session's
`last_activity_at` (mock mode included). Past the idle timeout a session is
expired for play: chat, command, gameplay telemetry and turn reservations treat
it as gone. Score submission does not apply the idle timeout, only the hard
TTL: it already requires completion telemetry recorded while the session was
live, so a player who ended the game (resolved or at the cap) and left the
score screen open can still submit. For the same reason `/api/gameplay` still
acknowledges (202, `deduped`) a `completed` event that was already recorded,
which the score screen waits for before submitting; any other event on an
idle session, including a first `completed`, is refused with 403. The
opportunistic cleanup therefore deletes by the hard TTL only.

An anonymous run that goes idle is not refunded: its trial claim still holds
for 24 hours, so the player cannot start another Easy run that day. Releasing
the claim on idle expiry would let an anonymous player reset the one-run-a-day
limit by idling for two hours, which defeats the limit the claim exists for.

Postgres migration `002_session_ai_turns_and_activity.sql` (MSSQL `008_…`)
adds `ai_turns` and `last_activity_at`; rows that existed before it take the
migration time as their last activity, so sessions in flight at deploy time are
not expired by it.

### AOAI capacity sizing

The `aoai_capacity` Terraform variable (default 80K TPM) controls the
rate limit on the shared Azure OpenAI deployment.

Per-request token consumption measured on gpt-5.2 (March 2026, with
section-based KB retrieval and prompt caching active):

| Route | Prompt tokens | Completion tokens | Reasoning tokens | Total |
| ------- | ------------- | ----------------- | ---------------- | ----- |
| Chat | ~2 500 | ~450 | ~70 | ~3 000 |
| Command | ~4 000 | ~200 | — | ~4 200 |
| Scenario | ~2 300 | ~800 | — | ~3 100 |
| Probe | 26 | 16 | 5 | 42 |

Prompt caching is highly effective: **~74 % of prompt tokens** served from
cache across 81 test requests. This reduces effective input compute
significantly.

For multi-user deployments, multiply per-request totals by expected
concurrent request rate and increase `aoai_capacity` accordingly.

---

## Concurrent Load Test Results (March 2026)

Historical baseline captured before the session-aware limiter rollout:
live ARO deployment with gpt-5.2, 80K TPM, single deployment,
15 req/min/IP rate limit.

| Concurrent requests | Result | Latency range |
| ------------------- | ----------------------------------- | ------------- |
| 1 | 1/1 OK | ~10 s |
| 3 | 3/3 OK | 7–11 s |
| 5 | 5/5 OK | 7–15 s |
| 10 | 10/10 OK | 11–18 s |
| 15 | 15/15 OK | 8–12 s |
| 20 | 5 OK, 15 throttled (429) | 10–16 s |

All integration tests pass against the live environment (SSE integrity,
session isolation, rate-limit enforcement, token-metrics recording).

---

## Known Limitations

### Fallback IP identity can still group pre-session traffic

The limiter now keys normal gameplay traffic on session identity, but requests
that arrive before a session or cookie exists still fall back to client IP.
That mostly affects anonymous/bootstrap traffic and misconfigured reverse
proxies.

**Mitigation:** Keep trusted proxy signing enabled in deployed environments so
the fallback identity is the real client hop rather than a shared router IP.

### Redis outage disables distributed enforcement

If `AI_RATE_LIMIT_REDIS_URL` is configured and Redis becomes unavailable, the
AI limiter no longer switches to a misleading per-process in-memory bucket.
Instead it fails open deliberately and surfaces that degraded state via logs
and the `x-sresim-rate-limit-status: fail-open` response header.

**Mitigation:** Monitor Redis availability and alert on the fail-open header or
the corresponding backend warning log.

### Reasoning models consume unpredictable token budgets

Reasoning models (o-series, gpt-5) allocate completion tokens between
internal chain-of-thought and output text. The split is non-deterministic:

- The same prompt may produce 30 reasoning tokens one time and 300 the
  next, causing variable latency (7–18s observed for the same request).
- With low `max_completion_tokens`, the model can exhaust the budget on
  reasoning without producing any output text. The retry with
  `reasoning_effort=low` mitigates this but adds latency.

### Token metrics are process-local and volatile

The in-memory ring buffer (200 entries) and route aggregates are lost on
pod restart. In a multi-replica deployment, each pod tracks its own
metrics independently — there is no aggregated view across replicas.

**Mitigation:** Export structured logs to an external observability stack
(e.g., Azure Monitor, Prometheus) for durable, cross-replica metrics.

### JSON stores are local-only

The JSON player and leaderboard stores use in-process queues, filesystem locks,
and atomic renames for local development and tests. Startup refuses
`STORAGE_BACKEND=json` under Kubernetes or production mode, so deployed
replicas use MSSQL instead of sharing JSON files on a PVC.

**Guardrail:** If deployed JSON storage is ever reintroduced, it must use a
distributed datastore or lock rather than these local filesystem primitives.

### Context compaction is best-effort

The hybrid regex + NLP extraction can miss facts or hypotheses that
don't match the expected sentence patterns. Compaction summaries may
lose nuance from the original conversation, potentially causing the
AI to repeat questions or miss context from earlier in the
investigation.

---

## Integration Testing

The `backend/src/integration/` directory contains tests that exercise the
full SSE chat pipeline under concurrent load. Tests run in two modes:

| Mode | Trigger | Backend | Assertions |
| -------- | ------------------------------ | --------------------------------- | ---------------------------------------- |
| **Local** | `npm run test:integration` | In-process Express with mock AI | All requests must succeed (200 + `[DONE]`) |
| **External** | `E2E_BACKEND_URL=… npm run test:integration` | Remote ARO deployment | Relaxed — allows 429/502/503 from gateway |

Test suites cover SSE stream integrity, session isolation, interleaving
prevention, rate-limit enforcement, and token-metrics recording.

### DM pacing eval

`make test-dm-eval` (`scripts/dm-eval.mjs`) is an opt-in check of the Dungeon
Master's pacing and scoring against a live model. It builds the real chat
system prompt for the OpenShift "Control Plane Redundancy Lost" catalog scenario
(`openshift-easy-master-node-deleted`) and
replays a scripted six-turn player transcript of partial answers through the
backend's OpenRouter runtime the way the chat route runs it in the mode
`AI_TURN_FEEDBACK` selects (default `hybrid`, with the route's own repair
call), the phase fallback applied, and each reply sent back as history the
way the frontend sends it.

Per turn it prints the phase reached and its source (`phase_source`: `tool`,
a `marker` the model wrote, or the route's `fallback`), whether the model
called `turn_feedback` in the stream (`tool_call`, tool mode), the scores
the call and any inline markers carried (`tool_scores`, `inline_scores`),
which one the UI scores from (`scored`: `inline`, `tool`, `repair` or
`none`), whether a repair ran (`repair`: `none`, `scored` or `failed`), how
many provider requests the turn took (`ai_calls`), whether the reply was
nothing but code (`code_only`), the reply length (prose only) and the number
of questions. The summary reports the score sources apart and the repair
rate.

The pass criterion is taken over all runs together, so one bad run is model
variance rather than a failure: at least 90% of replies scored, and at most
1.3 provider requests per turn on average. Every run must also pass the
phase and pacing checks: every reply ends up with a phase, Reading and Context
are both done within 4 player turns, and the DM asks at most one question per
reply on average.

```bash
OPENROUTER_API_KEY=... OCI_OPENROUTER_MODEL=<slug> DM_EVAL_RUNS=5 make test-dm-eval
```

`AI_TURN_FEEDBACK=markers` or `tool` runs the same transcript in that mode,
for a side-by-side comparison. The eval turns the shared budget limiter off,
so a repair is never refused half-way; every request is still counted. The
key is read from the
environment and never printed; without it the target prints a skip message
and exits 0. The model comes from `DM_EVAL_MODEL`, else
`OCI_OPENROUTER_MODEL_CHAT`, `OCI_OPENROUTER_MODEL`, `AI_OPENROUTER_MODEL_CHAT`
or `AI_OPENROUTER_MODEL`. `DM_EVAL_VERBOSE=1` also prints each reply and its
feedback. Each run spends at least six requests of the shared free-tier
budget, and the target is not part of CI or `make check`.

---

## Environment Variable Reference

| Area | Variables |
| ---------------------- | ------------------------------------------- |
| Provider / model | `AI_PROVIDER`, `AI_MODEL`, `CLAUDE_MODEL` (legacy alias) |
| Mock / startup | `AI_MOCK_MODE`, `AI_STRICT_STARTUP` |
| Vertex | `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` |
| Azure OpenAI | `AI_AZURE_OPENAI_ENDPOINT`, `AI_AZURE_OPENAI_API_KEY`, `AI_AZURE_OPENAI_DEPLOYMENT`, `AI_AZURE_OPENAI_API_VERSION` |
| Per-route deployments | `AI_AZURE_OPENAI_DEPLOYMENT_CHAT`, `_COMMAND`, `_SCENARIO`, `_PROBE` |
| OpenRouter | `AI_OPENROUTER_API_KEY`, `AI_OPENROUTER_MODEL`, `AI_OPENROUTER_BASE_URL` (default `https://openrouter.ai/api/v1`), `AI_OPENROUTER_SITE_URL`, `AI_OPENROUTER_APP_TITLE`. Chart: `ai.openrouter.*`, key by Secret; see "Helm wiring" above |
| Per-route models | `AI_OPENROUTER_MODEL_CHAT`, `_COMMAND`, `_SCENARIO`, `_PROBE` |
| Quota degradation | `AI_DEGRADE_ON_QUOTA_EXHAUSTED` (default `true`) |
| Global AI budget | `AI_GLOBAL_BUDGET_ENABLED` (default on for OpenRouter), `AI_GLOBAL_DAILY_MAX` (default `1000`; `50` on OpenRouter until observed), `AI_GLOBAL_MINUTE_MAX` (default `20`), `AI_GLOBAL_DAILY_EXHAUSTED_MODE` (default `degrade`), `AI_GLOBAL_BUDGET_FAIL_MODE` (default `closed`), `AI_OPENROUTER_QUOTA_TTL_MS` (default `60000`) |
| Per-viewer share | `AI_VIEWER_DAILY_SHARE_PERCENT` (default `10`), `AI_VIEWER_DAILY_MIN` (default `10`) |
| Session limits | `SESSION_IDLE_TIMEOUT_MS` (default `7200000`), `SESSION_AI_TURN_CAP_EASY` / `_MEDIUM` / `_HARD` (defaults `40` / `60` / `80`) |
| Reasoning | `AI_REASONING_EFFORT` (`none` / `low` / `medium` / `high`) global default; per-route `AI_REASONING_EFFORT_<ROUTE>` (e.g. `_CHAT`, `_COMMAND`, `_SCENARIO`) overrides it, set from the chart's `ai.reasoningEffort.<route>`. The `command` and `scenario` routes default to `low`; `values-oci.yaml` sets `low` for `command`, because Mistral 5 Flash always reasons, and `none` for `scenario`, because a hybrid model such as Mistral Small 4 reasons on any other value. Applies to Azure (`reasoning_effort`) and OpenRouter (`reasoning.effort`). |
| Turn feedback | `AI_TURN_FEEDBACK`: `hybrid` (default where the provider has tools: inline markers plus a score repair call), `tool` or `markers`. A provider without tools always uses `markers`. See Turn feedback above. |
| Token budgets | `AI_MAX_CHAT_TOKENS` (default `16384`), `AI_MAX_COMMAND_TOKENS` (default `8192`) |
| Compaction tuning | `COMPACTION_TOKEN_BUDGET`, `COMPACTION_TAIL_MESSAGES` |
| Rate limiting | `AI_RATE_LIMIT_WINDOW_MS`, `AI_RATE_LIMIT_MAX`, `AI_BUDGET_READ_RATE_LIMIT_MAX`, `AI_LIVE_PROBE_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_REDIS_URL` |
| Production gates | `AI_LIVE_PROBE_TOKEN` |
