# Content Boundary

## What is public

This repository contains:

- the simulator engine (frontend, backend, shared code and deploy files);
- easy demo scenarios, in `scenarios/<platform>/easy/*.json`, at least one per
  platform;
- the base knowledge base, in `knowledge_base/**/*.md`.

Medium and hard scenario files do not belong here: they describe root causes
and fixes, so a published file is a solved game. A test fails when one is added.
Do not copy such content into test fixtures or docs either; tests use small
synthetic scenarios.

## External content

A deployment can use its own content instead, mounted as a volume or baked
into a derived image:

| Variable | Replaces | Expected layout |
| --- | --- | --- |
| `SCENARIO_CATALOG_DIR` | `scenarios/` | `<platform>/<difficulty>/*.json` |
| `KNOWLEDGE_BASE_DIR` | `knowledge_base/` | the same file names as `knowledge_base/` |

- Each variable replaces the whole directory; nothing is merged. Start an
  external directory from a copy of the public one.
- If `SCENARIO_CATALOG_DIR` cannot be read, the backend uses the repository
  catalog and logs nothing. A `<platform>/<difficulty>` directory that is missing
  or cannot be read counts as empty: when generation times out, is throttled or
  returns an invalid scenario, the request gets a 503.
- A missing knowledge base file is left out of the AI context with a warning,
  but the in-game guide needs `sre-investigation-techniques.md`.
- The Helm chart sets `KNOWLEDGE_BASE_DIR` to `/app/knowledge_base` and does not
  set `SCENARIO_CATALOG_DIR`.
- External scenarios pass the same validation as the public ones, including
  the version rules in [platform-versions.md](platform-versions.md).

## Running without external content

The public simulator must run with only what is in this repository:

- With AI generation on (the default), every platform and difficulty is
  playable. If generation fails, the player gets a catalog scenario marked
  `mode: "degraded"`. Without one for that platform and difficulty, the player
  is asked to try again later or to play an easy one.
- With `AI_MOCK_MODE=true` every scenario is a mock, unless
  `SCENARIO_SOURCE=catalog` is also set.
- `SCENARIO_SOURCE=catalog` serves only catalog scenarios, so it needs at least
  one per platform and difficulty. The public catalog does not have that: set
  `SCENARIO_CATALOG_DIR` to a full catalog, or the backend refuses to start.

Runtime content may not depend on:

- `aro-ai-tools`
- git submodules
- MCP lookups
- remote authoring identifiers
- build-time sync scripts that are required for the simulator to start

## Rules for content

Only `sre-investigation-techniques.md` is shared across all platforms.
`Openshift-clusters-alerts-resolutions.md` and
`Community-reported-issues.md` are OpenShift-only inputs. AKS and ARO HCP
sessions may load only their matching `knowledge_base/platforms/<platform>/`
bundle.

Documentation references must come from the platform allowlist in
`shared/types/platform.ts`. Assistant links outside the active platform's
allowlist are rendered as non-clickable text.

All imported incident material must remove customer names, secrets, internal
URLs, and non-public incident identifiers before it is committed here.
