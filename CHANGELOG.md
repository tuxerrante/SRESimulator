# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added (Unreleased)

- The backup restore drill can read its keys from Bitwarden (`bw://item/field`), not
  only from 1Password. `scripts/read-secret.sh` reads one for the other commands.

### Removed (Unreleased)

- The SQL Server (Azure SQL) storage backend. `STORAGE_BACKEND=mssql` now stops
  the backend at startup; use `STORAGE_BACKEND=postgres`.

## [0.11.9] - 2027-01-02

### Security (0.11.9)

- Another site can no longer sign a player out.
- The Terminal no longer invents an AI assistant that explains the incident.

### Added (0.11.9)

- The tutorial says that an AI model writes the Terminal, and how often that model
  was wrong in our test.

### Changed (0.11.9)

- On OCI the Terminal runs on Mistral 5 Flash. On 120 recorded commands it made
  36 mistakes, Mistral Small 4 made 98. **Before `make oci-refresh`, run `git pull`
  on `main` and set these two lines in your `.env.oci`:**
  `OCI_OPENROUTER_MODEL_COMMAND=mistralai/mistral-5-flash` and
  `OCI_OPENROUTER_FALLBACK_MODEL=nvidia/nemotron-3-super-120b-a12b`. The chart comes
  from your checkout, and it now asks for a reasoning effort that Mistral Small 4
  does not support.
  Keep `OCI_OPENROUTER_MODEL_SCENARIO=mistralai/mistral-small-2603`: without it the
  scenarios use the Terminal's model.
- `.env.oci.example` names another fallback model, `nvidia/nemotron-3-super-120b-a12b`.
  The previous one, Mistral Small 4, does not support the reasoning effort of the
  chat and of the Terminal, and it left the scenarios without a fallback.

## [0.11.8] - 2027-01-01

### Security (0.11.8)

- The daily guest game groups addresses in the same way as the per-minute
  limits.
- The browser no longer receives scenario fields that the Dashboard does not
  show, and the scenario id it receives is random. After a rollback to v0.11.7,
  games opened on this version do not continue.
- Malformed requests no longer write their text to the log.

### Changed (0.11.8)

- The workflow "Deploy Production" is now "Deploy to Azure (archived)" and no
  longer starts with every release. Production on OCI is updated with
  `make oci-refresh`.

### Fixed (0.11.8)

- After a fix, the Terminal less often still shows the problem.

## [0.11.7] - 2027-01-01

### Changed (0.11.7)

- A safety penalty of a single point no longer costs the 20 points of the final
  safety bonus too.

### Fixed (0.11.7)

- Until somebody changes the cluster, the Terminal contradicts the incident less
  often: fewer errors on valid commands and fewer wrong values.
- The Dungeon Master is told to record a fix that another team made, so that the
  win keeps its final bonuses.
- `oc secrets link`, `oc policy add-role-to-user`, `oc tag`, `oc import-image`,
  `oc expose`, `oc rollout latest` and `kubectl autoscale` count as a fix.
- The Dungeon Master and the Terminal no longer forget the fix after many more
  commands: the Dungeon Master asked for it again, and the Terminal showed the
  problem again.
- Before the first command, the alerts and events of a Dashboard that the player
  has not opened no longer choose the Dungeon Master's notes.
- A test with `wget` or `pg_isready` in a pod no longer counts as a fix.
- A reply that ends with a question in quotes or brackets no longer closes a
  game in which nothing was changed.

## [0.11.6] - 2027-01-01

### Added (0.11.6)

- On a touch screen, a tap on a line of Terminal output quotes it in the chat
  message.
- A player's own message keeps its line breaks.

### Changed (0.11.6)

- When a medium or hard game cannot be generated and the catalog has no scenario
  for it, the player is asked to try again or to play an easy one.
- `SCENARIO_SOURCE=catalog` now needs a full catalog in `SCENARIO_CATALOG_DIR`.
  Without it the backend refuses to start and says why.

### Removed (0.11.6)

- The medium and hard scenario files. This repository ships only easy
  scenarios; `docs/CONTENT_BOUNDARY.md` says what is public and how to use an
  external catalog.

### Fixed (0.11.6)

- The Dungeon Master is told to correct a fact the player misread, knows
  everything the Dashboard shows, and gives a command for the rest.
- The Terminal no longer writes last year in the `describe` dates of the last
  day for a Pod, a Node or another built-in object, and is told to keep an
  OpenShift operator's configuration in line with its ClusterOperator.
- A game no longer ends on a reply that still gives a command or asks a question
  when nothing was changed on the cluster yet.
- The Dungeon Master no longer tells what the Dashboard shows, in answer to the
  first question, to a player who has not opened it.
- The Terminal asks the model again when it answers a command with a Forbidden
  error: the player is administrator of the cluster.
- The Terminal lists the Ready pods of a Service as its endpoints while a
  NetworkPolicy blocks them, and no longer says that an OpenShift platform
  namespace does not exist.
- On a phone the Hall of Fame scrolls sideways instead of hiding the last
  columns.

## [0.11.5] - 2026-12-31

### Added (0.11.5)

- A release can be tagged from GitHub Actions, also from a phone.
- `make oci-refresh` shows the pods while it waits for them, and the registry's
  answer when it cannot read an image.

### Changed (0.11.5)

- `make` runs its recipes with the first `bash` in `PATH`, not `/bin/bash`.

### Fixed (0.11.5)

- A score that is not on the leaderboard says why: below the player's own best,
  or outside the top 10.
- The Dungeon Master leaves the cause to the player until they have the right
  theory, and points a stuck player to an output they overlooked.
- The Dungeon Master and the Terminal name the real monitoring configuration
  objects and the right storage provisioner.
- A fix made with `az` or `helm` earns the resolution bonuses, and a command
  that only reads, such as `oc adm node-logs`, no longer counts as the fix.
- The penalties for too many or too early commands are only for commands the
  player asked for, not for the ones the Dungeon Master proposed.
- The Dungeon Master suggests `az` and `helm` commands for the Terminal instead
  of sending the player to the Azure portal, and scores only the player's part.
- Other teams and the customer answer through the Dungeon Master in the same
  reply, and the Terminal shows the changes they make outside the cluster.
- The incident closes as soon as the cause is named and the fix has run, also
  when the player goes on checking.
- `rollout status` and `auth can-i` inside a sentence have a Run button.
- The Terminal keeps showing the new state after a fix made with `oc adm`, such
  as an approved certificate request.
- The Dungeon Master praises the player less often for its own ideas, or for
  checks that never ran.
- The spoiler filter no longer cuts the Dungeon Master's confirmation after a
  fix.

### Security (0.11.5)

- Crafted commands, scenarios and chat histories can no longer keep the game
  server busy for seconds. Terminal commands are limited to 4,000 characters.
- `ws`, used only by the tests, is updated to 8.23.4 for GHSA-8862-65x6-997w and
  GHSA-25qv-j4h4-x525.

## [0.11.4] - 2026-12-31

### Added (0.11.4)

- Read commands that the Dungeon Master writes inside a sentence have a Run
  button and appear among the suggested commands.
- A red notice tells players when the game server does not respond, and goes
  away when it is back.

### Fixed (0.11.4)

- The Dungeon Master gives the command together with a question that needs one,
  and does not bring up suspects that only the knowledge base mentions.
- `-o yaml` output lists the top-level fields in the order the real tools use,
  and prints `spec` and `status` once.
- The usage exporter starts on the cluster instead of exiting at once.

### Security (0.11.4)

- `glob` is updated to 15.0.20 for GHSA-ph72-6qx5-m2gq.

## [0.11.3] - 2026-12-30

### Added (0.11.3)

- The backend logs a `[chat-failure]` line, with the reason, for a chat message
  that gets no complete reply, and a `[gameplay]` line for every game event.
  Neither contains player text.
- Saved games record how many replies failed, why the last one did, and whether
  the player left with a message unanswered.

### Fixed (0.11.3)

- The model call stops when the player leaves the chat during a reply, instead
  of spending AI budget on text nobody reads.
- The hidden cause no longer influences which knowledge base sections the
  Dungeon Master receives before the first command.
- The Dungeon Master does not receive the simulated cluster state while every
  command so far was refused.

## [0.11.2] - 2026-12-30

### Added (0.11.2)

- Both images are labelled with the repository, commit and build run they come
  from. `make oci-deploy` and `oci-refresh` copy these labels to the Deployments
  as annotations.
- `oci-deploy`, `oci-refresh` and `oci-status` list the workloads in the
  namespace that no `make` target installed. They do not touch them.
- The chart accepts `frontend.annotations` and `backend.annotations`.

### Changed (0.11.2)

- A game without penalties scores higher: the safety bonus goes from 10 to 20
  points, and the bonus for at most 5 commands from 10 to 15. Grade thresholds
  stay the same.
- `helm get values` no longer lists every chart default as a chosen value.
- Next.js, Sentry, Helmet and other dependencies are updated.

### Fixed (0.11.2)

- The Dungeon Master no longer gives the cause away at the start: it does not
  receive the hidden description until a command has run in the Terminal.

## [0.11.1] - 2026-12-30

### Added (0.11.1)

- The game is kept in the browser tab: after a reload or the back arrow the home
  page offers to resume it, and a reply that was cut off can be retried.
- A Privacy section on the About page, a link preview, an icon, a 404 page, and
  links to the source and to report a problem.
- `OCI_AI_MINUTE_MAX` and `OCI_AI_DAILY_MAX` set the shared AI limits. A daily
  limit above the free-model allowance holds only with a paid fallback model.

### Changed (0.11.1)

- When the shared AI budget is spent, the game ends with a plain message and the
  score so far, instead of simulated answers. New games are refused before they
  use a guest's daily run, and no longer fall back to the catalog.
- `GET /api/ai/budget` no longer returns `exhaustedBehaviour`.
- Resolving the incident earns bonuses for the cause, the method and safety, so a
  short, correct game no longer ends with an F.
- GitHub sign-in no longer asks for the email address, which was never used.

### Fixed (0.11.1)

- The game can be played on a phone: one full-width panel at a time, with a Chat /
  Tools switch. The score dialog keeps its buttons on screen.
- The incident ticket and the recent events show times in the player's zone,
  next to the UTC time and the age, instead of a raw UTC timestamp.
- The Dungeon Master knows when the player has opened the Dashboard and no
  longer sends them there again.
- A command that never ran costs no points, and a skipped Dashboard costs its
  points only once.
- An unreadable budget store answers 503 with a retry and never ends a game.
- The easy AKS and ARO HCP scenarios state their cause and fix, so the Dungeon
  Master can judge an answer.

### Security (0.11.1)

- Pages send three more security headers and no longer send `X-Powered-By`.

## [0.11.0] - 2026-12-29

### Added (0.11.0)

- `make oci-deploy` and `oci-refresh` can use another backend image
  (`OCI_BACKEND_IMAGE_REPOSITORY`) and a pull secret for a private one
  (`OCI_IMAGE_PULL_SECRET`).
- `AI_OPENROUTER_FALLBACK_MODEL` (`OCI_OPENROUTER_FALLBACK_MODEL` on OCI) names a
  backup model that answers when a route's own OpenRouter model is down or rate
  limited.
- A weekly bot opens a pull request that moves OpenShift and ARO HCP scenarios
  to the newest patches of the same minor, and reports support windows that a
  person has to update.
- The incident ticket collapses to its header, like the suggested commands, to
  leave more room for the chat.

### Fixed (0.11.0)

- An incident ticket is dated minutes after an alert of its scenario,
  not days before the failure it reports. In two catalog scenarios the recent
  events no longer show the symptom before its cause.
- Generated scenarios get 16 seconds and, on OCI, simulated commands 20 before
  the simulator falls back, and the backend logs why it rejects a scenario.
- When a scenario cannot be generated, the catalog avoids the ones the player had
  last, and the chat says that the incident is ready-made.
- Opening the Dashboard after the first command no longer earns the bonus for
  checking it before any command.
- The simulated terminal contradicts itself less between commands. It rereads
  its earlier outputs up to 4,000 characters instead of 800, gets the age of
  every scenario event, remembers the changes made with `az` and `helm`, and
  keeps names from a fallback cluster out. When the
  model does not answer, the terminal asks to run the command again instead of
  printing another cluster, and that attempt costs nothing.
- When the OpenRouter key reaches its spending limit, players get simulated
  answers, as when the account is out of credit, instead of an error.
- Two quick clicks on Next no longer close the tour.
- The spoiler filter no longer cuts a reply that suggests a command in a code
  block without repeating the tool name.
- The Dungeon Master no longer scores the Dashboard check a second time, and
  explains a check that exits non-zero because it found a problem.
- The OCI profile saves the scores of players signed in with GitHub to the
  leaderboard, and the score screen says when and why a score was not saved.
- Chat messages are limited to 4,000 characters. The chat input shows a
  counter near the limit and will not send a longer message, and the backend
  answers one, or an empty one, with a 400. History is bounded instead of
  refused: the client drops its oldest messages to stay under the 256 KB
  body limit, and the backend keeps the newest and truncates long entries.
  A turn that fails is no longer sent back as history, so one oversized
  paste no longer makes every later turn fail with "JSON payload too large".
  A 429 offers a retry with the wait the server asks for, unless that wait
  is an hour or more.
- The Dungeon Master knows what the player ran in the terminal. Each chat
  message carries the last commands with their exit code and output, and for
  an OpenShift machine-loss scenario the backend adds the cluster state after
  the player's deletions and scaling, so a command run with Run, such as
  `oc delete machine`, no longer has to be pasted into the chat.
  A long output keeps its start and end, so the events of `oc describe` are
  not lost.
- When a player asks for something wrong, unsafe or out of place, the Dungeon
  Master pushes back and ends the reply with one official documentation link.
  OpenShift docs links follow the cluster's version, and the chat opens links
  to Red Hat solutions and OpenShift runbooks.
- Knowledge base retrieval matches whole words and always keeps the section
  that fits the scenario best. AKS and ARO HCP sessions get their whole platform
  guide, and the AKS one links to the page for each kind of incident.
- On a machine-loss scenario, `oc describe machine` and the logs of the control
  plane machine set operator, machine-controller and machineset-controller come
  from scenario state instead of a model answer, so they name the Failed Machine
  and its replacement with the phases `oc get machines` shows. A Failed
  Machine's `-o wide` STATE is `Unknown`, and it keeps the name of its deleted
  Node. A deleted worker is replaced at once, not after it is gone.
- The backend and the maintenance command no longer print the `pg` warning about
  `sslmode=require`. They ask for `verify-full`, which is what `pg` already did.
- The backend no longer crashes when a chat reply is aborted between two
  chunks of the provider stream, for example when the player closes the page.
- A game can be finished. The coach answers for people outside the chat when the
  player asks them, and closes the incident once the cause is named and the fix
  has run. The Terminal keeps showing the changes the player made.
- Scenario titles no longer give away the cause. The three easy catalog
  scenarios are now named after what the player sees, and generated scenarios
  must title the visible symptom, never the cause, the component to fix or the
  solution.

### Security (0.11.0)

- `POST /api/scenario` no longer sends the root cause and fix to the browser.
  Placeholders such as `<worker>` no longer resolve to names that only the
  solution mentions. Games already open keep working.
- The AI must keep the hidden scenario description confidential, and the
  backend stops a chat reply, score reason or command output that repeats it
  word for word. Only the prompt covers a paraphrase or a translation.

## [0.10.0] - 2026-12-22

### Added (0.10.0)

- `oc delete machine` on an OpenShift machine-loss scenario is answered from
  scenario state, without a model call. The Machine is Deleting, then gone,
  and its replacement moves through Provisioning and Provisioned to Running
  with a Node. A healthy master hands over: its etcd member stays until the
  replacement's has joined. Machines, nodes, cluster operators, etcd pods and
  `etcdctl` (leader and raft term included) follow the same state, and the
  mock and degraded answers no longer show a deleted Machine again. A delete
  that would cost etcd its quorum, or any other state change, still hands the
  session to the model.
- Generated easy OpenShift scenarios are machine-loss incidents with the
  shape the renderer models, so generated games reach it.
- A collapsible "Suggested commands" list under the chat header gathers every
  runnable command the Dungeon Master suggested, once each: reads first, then
  the commands that act on the cluster, each in the order first suggested,
  with Copy, Run and how often it ran; a command can be run again.
- Efficiency can be earned: the mentor's score examples include an efficiency
  bonus, and resolving the incident after a command that acted on the cluster
  earns +10 efficiency for 1-5 charged commands, +5 for 6-10, counted the same
  way as the command-count penalty.
- `oc get machineset(s)` and `oc scale machineset NAME --replicas=N` on a
  machine-loss scenario are answered from scenario state: a set with a Failed
  worker shows fewer ready than desired, scaling up adds Provisioning Machines
  and scaling down removes Machines without a Node first, then the newest.
- `oc get ... -w` on a rendered resource is a live watch: the terminal prints
  each row as it changes, with a spinner and a Stop button, and the next
  command ends the watch, as Ctrl-C would.
- Each generated scenario gets a server-side variation (cause, failed machine,
  region), runs at a higher temperature, and avoids the titles of the last
  five scenarios played in the browser.
- When a game ends, a GitHub player can start the next scenario on the same
  platform and difficulty from the score modal; a guest is offered GitHub
  sign-in to keep playing.

### Changed (0.10.0)

- Next.js 16.5.2 and Sentry SDK 11.27 for the frontend and the backend;
  vitest 5 for the test suites.

### Fixed (0.10.0)

- OpenShift machine-loss scenarios no longer contradict themselves across
  commands: `oc get machines`, `oc get nodes`, `oc get pods -n openshift-etcd`,
  `oc get co` and `etcdctl member list` / `endpoint status` / `endpoint health`
  through `oc rsh` or `oc exec` are now rendered from scenario state, without a
  model call, until the player runs a state-changing command.
- Repeating a read the model answered shows the same answer, marked as
  repeated, without a model call, as long as only reads ran since and no state
  change happened in the last 5 minutes.
- The command-count penalty counts distinct commands, so polling is free and
  the penalty never fires twice for one count; running commands during the
  Reading phase costs documentation once per game.
- `oc describe machine` after a deletion shows the time the player ran the
  delete: the model's prompt carries each deletion's time.
- A new game opens on the Guide, and running a command from the chat switches
  to the Terminal.
- A model-answered command no longer shows a time after the terminal's clock:
  the prompt asks for the present to the second, and a timestamp up to an hour
  ahead is moved back to now (a certificate's notAfter stays).
- `oc get machine NAME` in another output format is `NotFound` when the
  Machine does not exist, and `-o jsonpath` answers its name, phase, node and
  owner references (MachineSet for a worker, ControlPlaneMachineSet for a
  master) from scenario state.
- Machine phases settle within seconds (Deleting 3s, Provisioning 6s,
  Provisioned 6s), so a replacement is visible within one watch.

## [0.9.2] - 2026-12-18

### Fixed (0.9.2)

- Generated scenarios still fell back to the catalog on OpenRouter: the
  scenario route forced reasoning effort `low` in code, so the chart's
  `AI_REASONING_EFFORT_SCENARIO=none` never applied. The route now defaults to
  `low` like the command route and honours the per-route setting.

## [0.9.1] - 2026-12-17

### Fixed (0.9.1)

- OpenShift commands timed out and generated scenarios fell back to the
  catalog on OpenRouter: the backend sent `reasoning.effort: low` or
  `medium`, which turns reasoning on for hybrid models such as
  `mistralai/mistral-small-2603`, and the reasoning used the whole token
  budget. `AI_REASONING_EFFORT_<ROUTE>` now accepts `none`, the chart sets it
  from `ai.reasoningEffort.<route>`, and the OCI profile uses `none` for the
  command and scenario routes.

## [0.9.0] - 2026-12-17

### Changed (0.9.0)

- **Breaking:** the `openshift` platform (self-managed OpenShift Container
  Platform on Azure, versions 4.21 to 5.0) replaces ARO Classic in the
  platform picker, the scenario catalog, the prompts, the knowledge base and
  the mock AI. ARO managed-service entries move to
  `knowledge_base/legacy/`, which no platform loads. OpenShift
  docs links move to 5.0. The three catalog scenarios moved to
  `scenarios/openshift/` with real alert names; "Master Node Deleted" now
  follows the control plane machine set: a `Failed` Machine is replaced only
  after it is deleted. Saved `aro-classic` leaderboard, metrics and session
  rows are kept and shown read-only as "ARO Classic (legacy)"; the retired id
  can no longer be selected or generated. Postgres migration
  `004_openshift_platform.sql` and MSSQL `010_openshift_platform.sql` widen
  the platform CHECK constraints and move the column default to `openshift`;
  they apply on backend start and rewrite no rows. ([#458](https://github.com/tuxerrante/SRESimulator/pull/458))

### Fixed (0.9.0)

- OpenShift scenarios follow the real recovery paths and alerts. "Etcd Quorum
  Loss" teaches replacing the failed member while quorum is up, with
  `quorum-restore.sh` as the last resort, and adds the leader-change, no-leader
  and fsync alerts. "Master Node Deleted" adds the lifecycle-hook step, the
  `MachineWithoutValidNode` alert and alert times that match their `for`
  windows. "MCO Permissions Drift" drops the invented kubelet event. Machines
  use `<infraID>-master-N` and `<infraID>-worker-<region><zone>-<rand>` names,
  also in the mock AI, which now lists the scenario's machines, shows the
  failed one as `Failed` and prints the `control-plane,master` node role.
  ([#459](https://github.com/tuxerrante/SRESimulator/pull/459))
- Generic command placeholders (`<machine-name>`, `<master>`,
  `<node-name>`) resolve to the machine with the strongest failure evidence
  among the scenario's declared machines. An explicit name or a
  `<healthy-…>` qualifier is resolved as written, and scenario hints keep
  full Azure IPI machine names. The selection is best effort: without
  failure evidence it falls back to the first extracted machine or the
  cluster name. ([#459](https://github.com/tuxerrante/SRESimulator/pull/459))

## [0.8.0] - 2026-12-14

### Added (0.8.0)

- `make oci-observability-secret`, `-deploy`, `-template`, `-status` and
  `-down` ship the OCI box's k3s metrics and pod logs to Grafana Cloud with
  `grafana/k8s-monitoring` (chart and Alloy image pinned in `versions.env`).
  Metrics are allowlisted to about 500 series; logs are the app namespace plus
  errors from `kube-system`, with provider error bodies, scenario titles,
  session-token prefixes and IP addresses redacted on the node. The write token
  reaches the cluster only from stdin. `make test-oci-observability` proves the
  redaction in a real Alloy. ([#449](https://github.com/tuxerrante/SRESimulator/pull/449))
- Nightly encrypted backup of the Neon database to Cloudflare R2: a CronJob
  on the OCI box runs `pg_dump --format=custom` against Neon's direct host,
  encrypts the dump with age to the owner's public key and uploads it; R2
  lifecycle rules handle retention. `make oci-backup-secret`, `-deploy`,
  `-template`, `-run` and `-status` manage it, and
  `make oci-backup-restore-drill` restores the newest dump into a throwaway
  local Postgres and times it. The R2 key pair reaches the cluster only from
  stdin, and the age private key stays in 1Password. Images and the age
  release are pinned in `versions.env`; CI checks the age tarball digest.
  ([#450](https://github.com/tuxerrante/SRESimulator/pull/450))
- `make oci-usage-exporter-secret`, `-deploy`, `-template`, `-status` and
  `-down` run an hourly usage exporter on the OCI box: GitHub Actions included
  usage (month-to-date, per repository, month-end forecast) and OpenRouter
  credit as `usage_*` metrics that Alloy scrapes and ships to Grafana Cloud.
  It is one dependency-free Node script on the pinned `node` image. The
  runbook (step 10) lists the queries for the cost alerts.
  ([#456](https://github.com/tuxerrante/SRESimulator/pull/456))
- Hybrid Dungeon Master scoring: the reply keeps its inline markers, and only
  when it ends without a valid score the backend makes one repair call that
  forces the `turn_feedback` tool. Scores come only from validated tool
  arguments and are never invented. `AI_TURN_FEEDBACK=markers|tool|hybrid`
  selects the mode (Vertex stays on markers); `make test-dm-eval` gates on
  at least 90% of replies scored and at most 1.3 AI calls per turn.
  ([#453](https://github.com/tuxerrante/SRESimulator/pull/453))
- One source for platform versions, `shared/platform-versions.ts`: ARO
  Classic 4.20–4.21, ARO HCP 4.20–5.0 and AKS 1.35–1.37. Every catalog
  scenario declares `validVersions`, and the loader refuses a version outside
  its window. Six scenarios and the knowledge base now match current platform
  behaviour (OVN-Kubernetes instead of OpenShift SDN, 4.21 docs).
  ([#448](https://github.com/tuxerrante/SRESimulator/pull/448))
- Opt-in read-only OCI identity for AIOps (`aiops_reader_enabled`): an
  identity-domain user with API keys only, `inspect` on the tenancy and
  per-resource `read` in the box's compartment, without VPN pre-shared keys.
  `read instances` includes `user_data`, so cloud-init must stay free of
  secrets. `make oci-aiops-reader-check` proves the reads work and
  that the state object, secret bundles and console history are refused; an
  unauthenticated answer fails the check. Runbook step 11.
  ([#455](https://github.com/tuxerrante/SRESimulator/pull/455))

### Changed (0.8.0)

- **Breaking:** the OCI Terraform state moves to Cloudflare R2. The
  `oci-infra-bootstrap` target and `OCI_STATE_COMPARTMENT_OCID` are removed,
  and `.oci-backend.env` now holds the R2 bucket, endpoint and key pair (it is
  refused if group or others can read it). Run `make oci-infra-lock-probe`,
  then `make oci-infra-migrate-state` once; `apply` and `destroy` first write
  a local state backup because R2 has no object versioning.
  ([#451](https://github.com/tuxerrante/SRESimulator/pull/451))
- The OCI box defaults to Ubuntu 26.04 LTS (`ubuntu_version`); the running
  box keeps 24.04 until a deliberate rebuild. `oci-shape-e2e` runs on
  `ubuntu-26.04-arm`, and the bootstrap fails if an nftables input hook still
  rejects or drops after the iptables flush.
  ([#454](https://github.com/tuxerrante/SRESimulator/pull/454))

- Backend logs write one line per record, an event name and a JSON object of
  picked fields (`backend/src/lib/log-line.ts`), instead of inspected objects
  and errors that spanned several lines. A failed AI call logs the HTTP status
  and the provider's error code and message, never the response body, and the
  scenario route's unexpected-failure log no longer carries the error message
  or the scenario title.
  ([#449](https://github.com/tuxerrante/SRESimulator/pull/449))

### Fixed (0.8.0)

- **Breaking for API clients:** the leaderboard scores the full event list.
  `POST /api/gameplay` truncated `scoringEvents` at about 13 events, so a
  60-event game scored 15 on the leaderboard against 51 in the game. It now
  answers 400 above 200 events or for an invalid event instead of
  truncating, and derives the total and grade server-side with the same
  `shared/types/scoring.ts` the client uses.
  ([#452](https://github.com/tuxerrante/SRESimulator/pull/452))
- The Dungeon Master no longer answers with a bare code block: the prompt
  requires one sentence after a command, so the turn carries its score.
  `make test-dm-eval` reports code-only replies.
  ([#446](https://github.com/tuxerrante/SRESimulator/pull/446))

## [0.7.0] - 2026-12-13

### Added (0.7.0)

- Each game session has an AI turn cap of 40, 60 or 80 for easy, medium and
  hard (`SESSION_AI_TURN_CAP_*`, Helm `backend.sessionLimits.aiTurnCap.*`).
  Only chat and command turns that reach the provider count. At the cap the
  game ends with a closing message and the player keeps their score.
  ([#443](https://github.com/tuxerrante/SRESimulator/pull/443))
- A session idle for 2 hours expires (`SESSION_IDLE_TIMEOUT_MS`, Helm
  `backend.sessionLimits.idleTimeoutMs`), on top of the 24-hour hard TTL.
  Postgres migration `002` and MSSQL migration `008` add the turn counter and
  last-activity columns; both are additive, and sessions in flight at deploy
  time keep a full idle window.
  ([#443](https://github.com/tuxerrante/SRESimulator/pull/443))
- Each viewer gets a daily share of the shared AI budget: 10% of the effective
  daily cap, at least 10 (`AI_VIEWER_DAILY_SHARE_PERCENT`,
  `AI_VIEWER_DAILY_MIN`, Helm `backend.aiViewerShare.*`). A viewer past their
  share gets simulated answers while everyone else keeps live AI. The share
  applies only where the global budget does, which is OpenRouter by default.
  ([#443](https://github.com/tuxerrante/SRESimulator/pull/443))
- A red maintenance banner shows on every page, `/game` included, while the
  OCI site is being updated. `make oci-deploy` and `make oci-refresh` switch it
  on before `helm upgrade` and off after the public probe; a failed deploy
  leaves it on until it expires (`OCI_MAINTENANCE_MINUTES`, default 15), and
  `OCI_MAINTENANCE_BANNER=0` deploys without it. `make oci-maintenance-on
  [MINUTES=] [MESSAGE=]` and `make oci-maintenance-off` switch it by hand.
  The window lives in a `maintenance_window` table (Postgres migration `003`,
  MSSQL migration `009`) and `GET /api/status` reports it. Pages poll it every
  30 seconds while the tab is visible, stop after 3 minutes without input, and
  hide the banner when its window expires. The first deploy of this release
  runs without the banner, because the running image cannot switch it yet.
  ([#445](https://github.com/tuxerrante/SRESimulator/pull/445))
- A direct-edge OCI mode for DNS providers without a Cloudflare proxy.
  `OCI_EDGE=direct` on `make oci-deploy` and `make oci-refresh` applies
  `values-oci-direct.yaml`, which trusts the `X-Real-Ip` Traefik sets from the
  TCP peer instead of `CF-Connecting-IP`, and turns on the Traefik `rateLimit`
  (300 per minute, burst 150) and `inFlightReq` (50) middlewares. The chosen
  edge is recorded so a refresh cannot fall back to Cloudflare mode, and
  `make oci-dns-check` compares the host's A record with the box's public IP.
  ([#435](https://github.com/tuxerrante/SRESimulator/pull/435))
- `make oci-secrets` creates the three Secrets `make oci-deploy` needs. It
  prompts for values without echo, generates the session and HMAC keys, skips
  existing Secrets unless `OCI_SECRETS_REPLACE` names them, and never puts a
  value on the command line or in an annotation.
  ([#439](https://github.com/tuxerrante/SRESimulator/pull/439))
- `.env.oci` (gitignored; template `.env.oci.example`) persists the `oci-*`
  inputs apart from the backend's `backend/.env.local`, which stays a fallback.
  It holds names, hosts and model ids only, is read as data for the OCI deploy
  targets alone, and loses to the environment and the command line.
  ([#440](https://github.com/tuxerrante/SRESimulator/pull/440))
- `make test-e2e-local` runs the `free-e2e` browser gate on a throwaway local
  k3d cluster; the CI job calls the same target (`scripts/e2e-local.sh`), so
  the two cannot drift.
  ([#440](https://github.com/tuxerrante/SRESimulator/pull/440))

### Changed (0.7.0)

- **BREAKING:** make targets are named `<scope>-<action>` and split into
  `make/*.mk`, one file per scope; `make help` lists them by section. Unprefixed
  targets are cloud-neutral (`dev-*`, `lint`, `fmt`, `test-*`, `check`,
  `release-*`, `image-*`); `oci-*` and `azure-*` act on that cloud. Examples:
  `oci-up` is `oci-deploy`, `tf-oci-plan` is `oci-infra-plan`,
  `tf-oci-plan-replace` is `oci-infra-rebuild`, `tf-bootstrap` is
  `azure-infra-bootstrap`, `prod-up` / `prod-up-tag` are `azure-prod-deploy`,
  `e2e-azure-route-up` is `azure-e2e-up`, `quality-gate` is `check`, `validate`
  is `lint`. There are no aliases for the old names; 102 public targets became 68.
  ([#440](https://github.com/tuxerrante/SRESimulator/pull/440))
- The Dungeon Master moves to the next phase once the player names that
  phase's key facts, instead of asking for a full recap. It asks at most one
  follow-up per phase, then says what was missed, scores it and moves on, and
  lets an explicit skip-ahead through with an efficiency note. Pushback on
  destructive actions is unchanged. The opt-in `make test-dm-eval` replays
  partial answers against the live model.
  ([#442](https://github.com/tuxerrante/SRESimulator/pull/442))
- The OCI box runs k3s `v1.37.3+k3s1` with Traefik `v3.7.22` and encrypts
  Secrets at rest (`--secrets-encryption`). A running box keeps its versions
  until it is rebuilt. Platform pins live in one root `versions.env`, read by
  Terraform and CI, and Renovate proposes their bumps.
  ([#438](https://github.com/tuxerrante/SRESimulator/pull/438),
  [#437](https://github.com/tuxerrante/SRESimulator/pull/437))
- `docs/operations/oci/README.md` is a numbered operator runbook, from accounts
  and inputs through rebuild, Secrets, deploy, verification and costs.
  ([#441](https://github.com/tuxerrante/SRESimulator/pull/441))

### Fixed (0.7.0)

- Rollouts no longer return 502s. Pods sleep in `preStop` for
  `termination.drainSeconds` (10) before SIGTERM, the grace period is that
  drain plus `termination.shutdownSeconds`, and rolling updates keep the old
  pod until the new one is ready (`maxSurge: 1`, `maxUnavailable: 0`). After
  SIGTERM the backend closes keep-alive connections, so the frontend stops
  reusing sockets to a stopping pod.
  ([#444](https://github.com/tuxerrante/SRESimulator/pull/444))
- OpenRouter requests carry the reasoning effort as `reasoning.effort`, so free
  reasoning models answer instead of spending the whole token budget on
  reasoning and falling back to simulated output. A provider that rejects the
  field gets one retry without it.
  ([#432](https://github.com/tuxerrante/SRESimulator/pull/432))
- The OCI bootstrap waits for a registered node before `kubectl wait`, so a
  first boot no longer stops before it copies the operator kubeconfig.
  ([#430](https://github.com/tuxerrante/SRESimulator/pull/430))
- Terraform ignores changes to the OCI instance `metadata`, so editing the
  cloud-init template no longer plans a replacement of the box. A deliberate
  rebuild is `make oci-infra-rebuild`.
  ([#436](https://github.com/tuxerrante/SRESimulator/pull/436))

## [0.6.0] - 2026-12-11

### Added (0.6.0)

- OpenRouter is a third AI provider, enabled with `AI_PROVIDER=openrouter` and
  configured through the `AI_OPENROUTER_*` variables. Out-of-credit (402) and
  day-capped 429 responses skip retries and degrade to simulated output labelled
  `quota_exhausted`; `AI_DEGRADE_ON_QUOTA_EXHAUSTED=false` restores the plain
  throttle errors. Azure OpenAI and Vertex behaviour is unchanged.
  ([#405](https://github.com/tuxerrante/SRESimulator/pull/405))
- A global minute/day AI spend budget protects OpenRouter's account-wide free
  tier. When the day is spent, chat and commands answer with simulated output
  and new scenarios come from the curated catalog. `GET /api/ai/budget` reports
  the remaining budget without consuming it, and a home-page banner warns at 20%
  remaining and when answers are simulated. The budget fails closed by default
  (`AI_GLOBAL_BUDGET_FAIL_MODE`) and is active only with `AI_PROVIDER=openrouter`.
  ([#406](https://github.com/tuxerrante/SRESimulator/pull/406))
- A Neon-ready Postgres storage backend, selected with
  `STORAGE_BACKEND=postgres`, alongside MSSQL and JSON. It ships a single
  migration baseline, runs the same store contract suite as MSSQL, and is the
  local `make dev-db` default. The `/readyz` database ping is opt-in
  (`READYZ_DB_CHECK_INTERVAL_MS`) so Neon's free compute can autosuspend.
  ([#409](https://github.com/tuxerrante/SRESimulator/pull/409))
- An OCI k3s deploy flavor: `scripts/oci-deploy.sh` and the `oci-up`,
  `oci-refresh`, `oci-down` and `oci-status` Make targets. It needs only a
  kubeconfig and refuses an image tag without a `linux/arm64` manifest. The
  chart gains `ai.openrouter.*` values and optional Traefik `rateLimit` and
  `inFlightReq` middlewares, all off by default.
  ([#410](https://github.com/tuxerrante/SRESimulator/pull/410))
- `infra/oci/`, a Terraform root for a single Oracle Cloud Always Free A1.Flex
  VM running k3s, with a credential-free `terraform-validate` CI job covering
  both Terraform roots. `terraform apply` stays a manual operator step.
  ([#401](https://github.com/tuxerrante/SRESimulator/pull/401))
- An `oci-shape-e2e` CI job that boots k3s with the instance's Traefik
  configuration on a free arm64 runner and checks the rollout, the
  client-IP-preserving `hostNetwork` shape and the HTTP redirect.
  ([#402](https://github.com/tuxerrante/SRESimulator/pull/402))
- Container images are published for `linux/amd64` and `linux/arm64`, built on
  native runners and tagged once as a multi-arch manifest list.
  ([#403](https://github.com/tuxerrante/SRESimulator/pull/403))
- `frontend.trustedClientIpHeader` (`TRUSTED_CLIENT_IP_HEADER`) selects the
  proxy header the frontend trusts for the client IP. The default stays
  `x-envoy-external-address`, so existing AKS renders are unchanged.
  ([#404](https://github.com/tuxerrante/SRESimulator/pull/404))

### Changed (0.6.0)

- `values-oci.yaml` is a deployable profile: Postgres from the `neon-db` Secret,
  OpenRouter from the `openrouter` Secret, mock AI off, and runtime auth from the
  `sre-simulator-auth` Secret, which the deploy script preflights. Behind
  Cloudflare the client IP comes from `CF-Connecting-IP` and is forwarded to the
  backend HMAC-signed, so per-player limits apply.
  ([#429](https://github.com/tuxerrante/SRESimulator/pull/429))
- The merge-blocking browser gate is `free-e2e`: a credential-free k3d cluster
  that deploys the real chart with mock AI and JSON storage and runs the
  Playwright suite, so fork and Dependabot PRs are gated too.
  ([#397](https://github.com/tuxerrante/SRESimulator/pull/397))
- `@sentry/nextjs` and `@sentry/node` move to 11, and both apps turn off every
  Sentry data-collection category through `SENTRY_DATA_COLLECTION`, because
  request bodies and AI payloads carry player chat.
  ([#428](https://github.com/tuxerrante/SRESimulator/pull/428))
- `make audit` and the pre-commit hook audit both the frontend and backend
  workspaces at `moderate` severity.
  ([#408](https://github.com/tuxerrante/SRESimulator/pull/408))
- `helm-integration.yml` documents why its `localtest.me` host is safe there and
  must not be copied into a browser-facing job.
  ([#400](https://github.com/tuxerrante/SRESimulator/pull/400))

### Fixed (0.6.0)

- Clears the December 2026 dependency advisories (including Next.js, Sentry
  and `proxy-addr`) with in-range lockfile refreshes and the Sentry 11 upgrade,
  plus five moderate backend advisories (`qs`, `vitest`, `@humanfs/node`).
  ([#428](https://github.com/tuxerrante/SRESimulator/pull/428),
  [#408](https://github.com/tuxerrante/SRESimulator/pull/408))
- Raises the frontend `postcss` override to 8.5.28, so `vite` no longer runs
  below its declared minimum.
  ([#396](https://github.com/tuxerrante/SRESimulator/pull/396))
- `scripts/helm-platform.test.sh` no longer leaks temp files when an assertion
  fails, and the operations docs name the correct NetworkPolicy.
  ([#399](https://github.com/tuxerrante/SRESimulator/pull/399))

### Removed (0.6.0)

- The Azure-backed `live-e2e` job, the Dependabot E2E workflows and the weekly
  E2E namespace cleanup, with their scripts, Make targets and repository
  variables. `free-e2e` is the single browser gate for every PR.
  ([#427](https://github.com/tuxerrante/SRESimulator/pull/427))

## [0.5.1] - 2026-08-25

### Changed (0.5.1)

- Made the mandatory live browser gate skip only when every changed file is
  strictly allowlisted as inert documentation or repository metadata. Unknown
  or runtime-relevant changes still fail safe to running `live-e2e`, reducing
  unnecessary cluster use and approval prompts without weakening coverage.
  ([#391](https://github.com/tuxerrante/SRESimulator/pull/391))
- Updated `docker/setup-buildx-action` to 4.3.0 in CI workflows and
  `gpt-tokenizer` to 4.0.0 in the backend, retaining the existing ESM import and
  token-counting behavior.
  ([#379](https://github.com/tuxerrante/SRESimulator/pull/379),
  [#357](https://github.com/tuxerrante/SRESimulator/pull/357))

### Fixed (0.5.1)

- Separated the primary Azure OpenAI deployment alias from its backing model.
  Existing environments can retain a stable alias such as `gpt-5.2` while
  running `gpt-5.6-terra`, so future model changes no longer force an implicit
  deployment rename.
- Provisioned and wired a dedicated fast deployment for the command route so
  simulated `oc`/`kubectl`/`kql` output stops degrading to a mock ending in
  `Error: timeout` / `exit code: 1`. The earlier command-latency fix set the
  fast model only in local `backend/.env.local`. That file can feed a local
  operator's `make prod-up` invocation, but GitHub Actions, Terraform, and an
  already-deployed workload do not consume it, so the deployed command route
  stayed on the heavy global model and kept exceeding the 12s command timeout.
  `infra/ai.tf` now declares
  `azurerm_cognitive_deployment.command` (default `gpt-5-mini`, via the new
  `aoai_command_*` / `enable_aoai_command_deployment` variables), the Terraform
  `env_file_snippet` output emits `AOAI_DEPLOYMENT_COMMAND` /
  `AI_AZURE_OPENAI_DEPLOYMENT_COMMAND`, the Azure Foundry example values wire
  `ai.azureOpenai.routeDeployments.command`, and `make env-check` now warns when
  `AOAI_DEPLOYMENT_COMMAND` is unset (the previously silent fallback to the heavy
  model). See `docs/OPERATIONS.md` for the required two-step (Terraform apply +
  deploy config) coupling. Publishing this release does not apply Terraform or
  update deployment settings automatically; operators must complete both steps
  before the runtime fix takes effect.
  ([#392](https://github.com/tuxerrante/SRESimulator/pull/392))

## [0.5.0] - 2026-08-23

### Added (0.5.0)

- Bound `POST /api/scenario` with an end-to-end application deadline
  (`SCENARIO_REQUEST_BUDGET_MS`, default and hard maximum 24s) shared by
  identity verification, viewer upsert, claim reservation, knowledge and
  catalog reads, AI generation, session persistence and failure cleanup, so the
  composed worst case stays inside the 30-second Envoy Gateway budget.
  Anonymous claim lookup and Turnstile verification now run concurrently, and
  per-stage latencies are recorded and logged when the deadline is exceeded.
  ([#340](https://github.com/tuxerrante/SRESimulator/issues/340))

### Changed (0.5.0)

- Simplified the AKS `kubectl`-only enforcement. The root cause of the
  oc-on-AKS defect ([#381](https://github.com/tuxerrante/SRESimulator/issues/381))
  is the model's pretraining bias, not knowledge-base contamination: the
  OpenShift-heavy KB files are already scoped to ARO Classic only and never
  reach an AKS session. So the deterministic backend rewrite (`enforceAksKubectl`)
  and the whole-response AKS buffering it required were removed — chat now
  streams verbatim on every platform, which restores token-by-token streaming
  on AKS ([#384](https://github.com/tuxerrante/SRESimulator/issues/384)). The
  post-KB `FINAL AKS CLI CONSTRAINT` (which wrongly told the model the AKS KB
  was "OpenShift-centric") is trimmed to a short, accurate **AKS CLI reminder**.
  Correctness now rests on the scoped/CLI-neutral KB, the prompt, the `/command`
  HTTP 409 CLI guards (`isCommandTypeAllowedForPlatform` for the CLI type,
  `getCommandScopeViolation` for platform-incompatible resources), the
  frontend's non-runnable wrong-CLI block, and the live E2E gate as the
  regression net.
  ([#389](https://github.com/tuxerrante/SRESimulator/pull/389))
- Expanded the low-cost AKS node pool autoscaler ceiling from three to five
  nodes while retaining a one-node `Standard_B2s` baseline, providing elastic
  capacity for concurrent E2E workloads without provisioning idle nodes.
- Made anonymous trial enforcement identity-aware by client IP: an opaque
  IP-only claim is persisted alongside browser signals and trusted client IP
  detection is wired through the AKS Gateway path. The anonymous Easy path now
  fails closed when strict anonymous identity is unavailable.
- Derived the trusted client IP from Envoy's connection source address instead
  of `X-Forwarded-For`. The AKS edge is a Layer-4 Azure Load Balancer that
  never sets that header, so trusting it allowed any caller to forge a client
  IP and mint unlimited anonymous trials. `X-Forwarded-For` trust is now
  opt-in (`gateway.clientIpDetection.trustXForwardedFor`), the frontend proxy
  accepts only `x-envoy-external-address`, and the Envoy service is deployed
  with `externalTrafficPolicy: Local` so the real source address survives
  kube-proxy.
- Updated the safe dependency backlog in a single batch: `actions/checkout`
  7.0.1, `step-security/harden-runner` 2.21.0, `vitest` and
  `@vitest/coverage-v8` 4.1.10 in both workspaces, backend
  `typescript-eslint` 8.67.0 and `compromise` 14.16.0, and frontend
  `playwright` 1.62.1. The frontend test toolchain moves `vite` 6.4.3 to 8.2.1
  transitively through `vitest`; it is test-only tooling and every runtime
  image and workflow already runs Node 24.
  ([#351](https://github.com/tuxerrante/SRESimulator/pull/351))
- Refreshed the Azure Foundry runtime configuration: deployments now pin the
  Azure OpenAI `api-version` to `2025-04-01-preview` (the newest version that
  resolves on the ARO SRE tenant and accepts `reasoning_effort` /
  `max_completion_tokens`) across `infra/outputs.tf`,
  `helm/sre-simulator/values*.yaml`, `scripts/aro-deploy.sh` and
  `backend/.env.local.example`, and default to the `gpt-5.6-terra` model. The
  code fallback default stays on the stable GA `2024-10-21` so unconfigured
  dev/tenants do not break.
  ([#385](https://github.com/tuxerrante/SRESimulator/pull/385))

### Fixed (0.5.0)

- Stopped the spurious `Error: timeout` / `exit code: 1` footer under otherwise
  complete simulated command output. The `/command` route now defaults to
  `reasoning_effort=low` with a tighter completion-token cap, so deterministic
  `oc`/`kubectl`/`kql`/`geneva` output returns well inside the command timeout
  instead of falling back to the degraded mock. Reasoning effort is now resolved
  per route (internal retry override → `AI_REASONING_EFFORT_<ROUTE>` → code
  default → global `AI_REASONING_EFFORT`).
  ([#388](https://github.com/tuxerrante/SRESimulator/pull/388))
- Disabled memory-based backend HPA scaling by default so fixed runtime memory
  does not keep idle replicas above the scale-down threshold. Memory scaling
  remains available as an explicit Helm value.
- Removed the Dependabot E2E fallback to a shared namespace. A missing
  namespace-pool setting now fails immediately with provisioning guidance
  instead of silently serializing concurrent runs until they time out.
- Kept the trailing newline in `helm/sre-simulator/Chart.yaml` when preparing a
  release. `appVersion` is the last line of the file and the update pattern
  ended in a greedy `\s*$`, which under the `m` flag consumed the final
  newline, so every release commit tripped the `end-of-file-fixer` pre-commit
  hook and had to be fixed by hand.
- Logged the unclassified failure path of `POST /api/scenario`. Unexpected
  errors were reported only through Sentry, which is disabled in CI and local
  runs, so a generic `Scenario generation failed` response carried no error
  name, message, stack or stage timings anywhere in the logs. Diagnosing an
  intermittent CI failure of this route was impossible as a result. The error
  name and stage timings are always logged; the raw message and stack are
  logged only where Sentry is disabled, so production disclosure is unchanged.
- Fixed the Dependabot E2E browser step, which port-forwarded
  `${E2E_RELEASE}-frontend` while the chart rendered
  `${E2E_RELEASE}-sre-simulator-frontend`, so the service was never found. The
  chart is now pinned with `fullnameOverride` to the release name.
- Made the Dependabot E2E browser step diagnosable: the job now fails fast if
  the namespace identity cannot create `pods/portforward`, and on a
  port-forward failure it dumps the port-forward log, workload state, pod
  descriptions and frontend logs instead of an opaque connection refused.
- Fixed the unprivileged Dependabot E2E image build, which failed with
  "Docker exporter is not supported for the docker driver" and blocked every
  Dependabot pull request at `ci-gate`. The image is now loaded into the local
  daemon and exported with `docker save` instead of a buildx tarball exporter.
- Made stale automatic production release runs skip cleanly before Azure login
  when a newer semver tag appears, while retaining the fail-closed latest-tag
  guard for manual deploys.
- Added a merge-blocking Dependabot browser E2E path that uses trusted
  deployment code, SHA-bound artifacts built by an unprivileged PR workflow,
  mock-only runtime configuration, and a fixed namespace-scoped Kubernetes
  identity without Azure login or production secrets.
- Stopped scenario creation from consuming an anonymous daily claim without
  returning a usable session: stages are never aborted mid-flight, and
  reservations or sessions that settle after the deadline trigger a
  compensating release that cannot delete a claim a newer request has since
  reserved. Failure cleanup is reserved inside the request budget, an overrun
  returns `503` with `Retry-After` (`scenario_request_deadline_exceeded`)
  instead of an edge 504, and a client disconnect aborts provider work and
  releases the reserved claim.
- Stopped the AKS Dungeon Master from emitting OpenShift `oc` commands the
  frontend cannot run. The OpenShift-heavy knowledge base biased the model
  toward `oc` even on AKS; the shared investigation KB is now CLI-neutral, an
  AKS-only "Final AKS CLI Constraint" is appended after the knowledge base so
  recency reinforces `kubectl`, and it instructs the model to propose an
  AKS-appropriate alternative instead of inventing a command when an `oc`
  capability has no `kubectl` equivalent. A deterministic backend guard
  (`enforceAksKubectl`) buffers the AKS chat response and rescopes any slipped
  `oc` code fence to a runnable `kubectl` block. ARO Classic and ARO HCP
  responses are unchanged.
  ([#383](https://github.com/tuxerrante/SRESimulator/pull/383))
- Tightened the live browser E2E gate so the AKS user can never be shown an
  OpenShift `oc` block: the AKS run now fails on any rendered wrong-CLI block,
  and the forbidden-CLI matcher covers every `oc` subcommand used in the
  knowledge base plus `oc <global-flags> <verb>` forms (e.g.
  `oc -n <ns> patch ...`) without tripping on prose.
  ([#386](https://github.com/tuxerrante/SRESimulator/pull/386))

## [0.4.2] - 2026-08-08

### Fixed (0.4.2)

- Gave `/api/scenario` an explicit 30-second Envoy Gateway timeout so the
  backend's 12-second AI fallback can finish verification and session
  persistence instead of returning the gateway's default 504 timeout.
- Updated transitive frontend `js-yaml` and `nanoid` packages to patched
  releases required by the release security gate.

## [0.4.1] - 2026-08-04

### Changed (0.4.1)

- Made GitHub-authenticated callsigns server-authoritative, non-editable, and derived from the GitHub login; anonymous callsigns remain separately persisted. ([#319](https://github.com/tuxerrante/SRESimulator/pull/319))
- Expanded supported authenticated callsign storage to GitHub's 39-character login limit and hardened MSSQL migration and analytics handling. ([#319](https://github.com/tuxerrante/SRESimulator/pull/319))
- Required the full local quality gate before push and updated live E2E coverage for the read-only authenticated callsign. ([#319](https://github.com/tuxerrante/SRESimulator/pull/319))
- Hardened production release preflight check pagination and its shell endpoint assembly. ([#317](https://github.com/tuxerrante/SRESimulator/pull/317), [#318](https://github.com/tuxerrante/SRESimulator/pull/318))

## [0.4.0] - 2026-08-04

### Added (0.4.0)

- Added first-class AKS, ARO Classic, and ARO HCP gameplay paths across scenario selection, prompts, command simulation, telemetry, analytics, storage, and leaderboards. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Added platform-scoped scenario catalogs, knowledge bundles, context metadata, documentation references, and interactive onboarding. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Added a protected mandatory live Playwright PR gate that runs isolated AKS, ARO Classic, and ARO HCP users in parallel and requires distinct scenario evidence. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))

### Changed (0.4.0)

- Enforced platform boundaries for generated incidents, stored sessions, knowledge retrieval, CLI/resource commands, telemetry, and rendered documentation links. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Hardened local JSON persistence with bounded filesystem locks, atomic writes, and serialized anonymous-trial claims across concurrent player, leaderboard, and session workers. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Hardened AKS E2E workflows with authenticated secret handling, `linux/amd64` development images, Helm capability checks, shared-edge reconciliation, and safe port-forward refreshes. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Reduced the command-generation timeout so deterministic degraded output is returned before the public gateway timeout. ([#306](https://github.com/tuxerrante/SRESimulator/commit/8d507664bf8d232a930170991c4c8cc774b0be44))
- Added an edge-safe curated scenario fallback for AI timeouts and provider throttling, preserving platform-specific reservations and degraded-response metadata. ([#308](https://github.com/tuxerrante/SRESimulator/commit/3340841f4410bcacac46e86edf8eaa51e8e6cc12))
- Added the same curated fallback for invalid, non-JSON, or schema-invalid AI payloads so gameplay remains available instead of returning a 502. ([#310](https://github.com/tuxerrante/SRESimulator/commit/d445759d1ed81335d15ce94d2abb9c1a0bf9a19b))
- Accelerated security checks by caching the Grype vulnerability database, removing a duplicate scan pass, and scanning frontend and backend dependencies in parallel. ([#308](https://github.com/tuxerrante/SRESimulator/commit/3340841f4410bcacac46e86edf8eaa51e8e6cc12))
- Aligned infrastructure defaults, examples, tests, and operator guidance with Azure OpenAI `gpt-5.6-terra` (`2026-07-09`) and made SKU guidance model-agnostic. ([#291](https://github.com/tuxerrante/SRESimulator/commit/81e1121e31e3b90318eca08e009303c950e95613))
- Hardened Helm integration validation by allowing deployed JSON storage only for explicit mock tests, probing the actual frontend Service port in connection checks, and updating the vulnerable transitive `ip-address` dependency. ([#311](https://github.com/tuxerrante/SRESimulator/commit/a87dcc95dcd847c326d52b350cd9f93c4a0f92ac))
- Synchronized frontend, backend, Helm, lockfile, and customer-visible release metadata to `v0.4.0`. ([#307](https://github.com/tuxerrante/SRESimulator/commit/83e923c2d79b9a161a7f8a889730ca9850f6e995))
- Tightened landing-page vertical spacing by keeping the content and authentication/footer controls in one centered stack on tall viewports. ([#312](https://github.com/tuxerrante/SRESimulator/commit/59229814807059b4de046341db463d46752e2c7b))
- Hardened GitHub OAuth for non-production environments with a native GET login form, fail-closed callback validation, complete Secret-key requirements, and portable callback-value decoding without leaking errors. ([#314](https://github.com/tuxerrante/SRESimulator/commit/323c8722d496c169b6f8e9bef63130a0ae3c4c56))
- Expanded the mandatory live Playwright gate to four concurrent paths—anonymous start-to-game verification plus AKS, ARO HCP, and ARO Classic users—with double-gated local verification settings, production-namespace refresh refusal, distinct scenarios, and separate fallback diagnostics. ([#315](https://github.com/tuxerrante/SRESimulator/commit/aa55aa283da1e411f3aa8376003d273e2e8327b5))

## [0.3.0] - 2026-07-31

### Changed (0.3.0)

- Hardened Node 24 release validation by isolating slow WSL/Vitest cold-start behavior, deconflicting coverage output, and normalizing deployment shell/chart files to LF so the mainline quality gates pass consistently.
- Updated the default Azure OpenAI/Foundry deployment wiring to `gpt-5.6-terra` and aligned release/e2e metadata for the `v0.3.0` promotion path.

## [0.2.1] - 2026-06-19

### Changed (0.2.1)

- Lowered Azure OpenAI reasoning effort for live scenario generation so the easy-scenario start path is less likely to exhaust its completion budget without returning JSON.
- Streamed Azure OpenAI chat responses, hardened backend Express request handling, and slimmed backend runtime image inputs for the production release line.
- Required explicit local MSSQL secrets and enforced Azure SQL-backed production storage wiring in the deployment path.

## [0.1.4] - 2026-06-05

### Changed (0.1.4)

- Moved Turnstile capability detection to runtime session config so anonymous gating does not depend on frontend build-time environment variables.
- Added local/e2e Turnstile test mode support for anonymous-path validation without external captcha dependency.
- Hardened AKS auth secret wiring and backend data volume permissions to eliminate `/api/scores` failures from `/data` write access regressions.

## [0.2.0] - 2026-05-12

### Added (0.2.0)

- Added gameplay lifecycle analytics surfaces, including admin session summaries and difficulty/scenario breakdown views, with dedicated admin endpoint protection.
- Added server-owned scenario context binding to sessions so chat/command AI paths use trusted stored scenario payloads instead of mutable client context.

### Changed (0.2.0)

- Hardened runtime reliability with bounded timeout/cancellation behavior for scenario generation and chat streaming paths.
- Updated deployment wiring for secure proxy-aware origin handling and configurable admin analytics visibility in frontend and Helm values.
- Updated release/deploy gates so production deployment checks require successful Helm runtime integration checks.

### Security (0.2.0)

- Disabled persistent leaderboard writes by default behind `PERSISTENT_LEADERBOARD_ENABLED` to prevent forged client-submitted scoring from becoming persistent records.

## [0.1.2] - 2026-04-18

### Release Hardening

- Enforced Azure SQL-backed production deploys by requiring `DB_SECRET_NAME`, validating secret presence, and adding post-deploy DB-mode verification to the Makefile and GitHub deploy workflow.
- Added guarded regression coverage for production DB deploy paths so CI catches silent JSON/PVC fallback before merge.
- Refreshed the release metadata on `main` so the next semver tag can promote the current patch safely through CI/CD.

## [0.1.1] - 2026-04-08

### Release Alignment

- Published the latest mainline fixes and refinements as a patch release.
- Aligned release metadata across frontend, backend, Helm chart, and app version for automated CI/CD promotion.

## [0.1.0] - 2026-04-07

### Added

- Launched the complete break-fix gameplay loop with AI-generated incidents across easy, medium, and hard difficulties.
- Added investigation UX modules for chat guidance, command execution, dashboard context gathering, and leaderboard history.
- Introduced phase-aware scoring to measure efficiency, safety, documentation quality, and root-cause accuracy.
- Added ARO deployment flows via Make targets for e2e and production namespaces, including rollout checks and probe validation.

### Changed

- Standardized CI quality gates with linting, type checks, unit tests, integration suites, security scans, Helm validation, and Docker builds.
- Improved cloud AI runtime support for Vertex and Azure OpenAI/Foundry with strict startup checks and live probe endpoints.
- Hardened operational runbooks and Make target conventions for infrastructure workflows and production readiness.

### Security

- Added lockfile and vulnerability scanning safeguards in CI.
- Enforced secret-aware deployment patterns through OpenShift secret injection and environment checks.
