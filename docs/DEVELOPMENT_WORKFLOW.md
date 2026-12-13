# Default Development Workflow

This is the default flow for any non-trivial change in this repository,
including changes driven by an AI agent. It exists so that parallel work stays
isolated, disk usage stays bounded, review quality stays high, and the
mandatory browser gate is never bypassed.

Deviating from this flow is allowed only when the change is a single-file
documentation edit or an emergency rollback, and the deviation must be stated
explicitly in the pull request body.

## 1. Always start from fresh `main`

```bash
git fetch origin --prune
git -C . rev-parse origin/main
```

Never branch from a stale local `main`, and never stack a new change on an
unmerged branch unless the dependency is real and documented in the pull
request body.

## 2. One worktree per change, under `./.worktrees/`

Each independent change gets its own git worktree so that several changes can
progress in parallel without cross-contaminating the working tree:

```bash
git worktree add -b chore/my-change .worktrees/my-change origin/main
```

`.worktrees/` is git-ignored (see `.gitignore`).

Rules:

- One worktree, one branch, one pull request, one reviewable concern.
- Two parallel worktrees must not own the same file. If two planned changes
  both touch, for example, `backend/Dockerfile`, sequence them instead of
  running them in parallel, and rebase the second one after the first merges.
- Agents working in a worktree stay inside that worktree. The main checkout at
  the repository root is never used as a scratch area for branch work.

## 3. Share caches, do not duplicate data on disk

Worktrees multiply build artifacts very quickly (`node_modules`, `.next`,
`dist`, container layers). Always reuse the shared, user-level caches instead
of creating per-worktree copies:

- Package manager cache: the global cache directory (`~/.npm`, and
  `~/.bun/install/cache` when Bun is used) is shared automatically. Do not
  override it to a worktree-local path. This cache only avoids repeated
  *downloads*; it does not replace `node_modules`. A worktree that has to run
  lint, tests, or a build still needs its own installed dependency tree —
  `make install` installs into `frontend/` and `backend/` separately.
  When a worktree's change does not alter the dependency tree, you may reuse
  the main checkout's `node_modules` instead of installing a second copy — but
  only after proving the two trees actually match, because Section 1 creates
  worktrees from freshly fetched `origin/main` while the main checkout may be
  stale:

  ```bash
  MAIN_CHECKOUT=/path/to/SRESimulator          # the main checkout
  MAIN_REV="$(git -C "$MAIN_CHECKOUT" rev-parse HEAD)"

  # from the worktree; must print nothing
  git diff --quiet HEAD "$MAIN_REV" -- \
    frontend/package.json frontend/bun.lock \
    backend/package.json backend/bun.lock || \
    echo "lockfiles differ: install in the worktree instead"
  ```

  If the lockfiles differ, or if you are unsure, install in the worktree. The
  shared download cache already makes that install cheap.
- Container builds: reuse the shared BuildKit builder
  (`AKS_E2E_CACHE_BUILDER`, default `sre-e2e-cache`) and the registry layer
  cache enabled by `AKS_E2E_IMAGE_CACHE`. See
  [docs/operations/azure/README.md](operations/azure/README.md).
- Do not install dependencies in a worktree whose change is configuration or
  documentation only.
- Delete large intermediates (`.next`, `dist`, throwaway images) as soon as a
  validation step is done.

## 4. Validate locally before pushing

Prefer the `make` targets over ad-hoc commands, and run the smallest set that
actually covers the change:

```bash
make lint
make test
make test-shell
```

Shell and deploy-script behaviour is covered by `scripts/*.test.sh`, which use
fake `docker`/`kubectl` binaries and therefore do not need a cluster.

## 5. Open one pull request per worktree

The pull request body must state what changed, why, how it was validated, and
the rollback plan. Use Conventional Commit messages.

## 6. Automated review loop until clean

Every pull request is reviewed by GitHub Copilot code review (Balanced),
requested through the GitHub GraphQL API:

```bash
OWNER=<repository-owner>   # e.g. the value of `gh repo view --json owner`
REPO=<repository-name>
PR=<pull-request-number>

PR_NODE_ID=$(gh api graphql -f query='
  query($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){
      pullRequest(number:$number){ id }
    }
  }' -F owner="$OWNER" -F repo="$REPO" -F number="$PR" \
  --jq .data.repository.pullRequest.id)

# Bot id of copilot-pull-request-reviewer[bot]; read it once from any PR that
# Copilot has already reviewed. Filter by login: `.[0]` may be a human review.
#   gh api repos/$OWNER/$REPO/pulls/$PR/reviews \
#     --jq 'map(select(.user.login=="copilot-pull-request-reviewer[bot]"))
#           | .[0].user.node_id'
COPILOT_BOT_ID=<bot-node-id>

gh api graphql -f query='
  mutation($pullRequestId:ID!,$botIds:[ID!]){
    requestReviews(input:{
      pullRequestId:$pullRequestId, botIds:$botIds, union:true
    }){ pullRequest { number } }
  }' -F pullRequestId="$PR_NODE_ID" -f botIds="$COPILOT_BOT_ID"
```

`RequestReviewsInput` exposes `userIds`, `botIds`, `teamIds` and `union`;
Copilot is a `Bot` actor, so it must be passed through `botIds`. The equivalent
REST call, already documented in `.cursor/rules/pr-lifecycle.mdc`, is a valid
fallback:

```bash
gh api "repos/$OWNER/$REPO/pulls/$PR/requested_reviewers" \
  --method POST -f 'reviewers[]=copilot'
```

The loop is:

1. Request a review.
2. Fix every finding of **Medium severity or higher**.
3. Reply to each review thread with an explanation of the fix, or of why the
   finding does not apply, and resolve the thread.
4. Request a new review.
5. Repeat until a full review pass produces no Medium-or-higher finding.

A pull request is not merge-ready while any Medium-or-higher finding is open
or any review thread is unresolved and unexplained.

## 7. Mandatory browser gate

The merge-blocking browser end-to-end gate described in
[CLAUDE.md](../CLAUDE.md) and [docs/OPERATIONS.md](OPERATIONS.md) applies
without exception:

- Every pull request, Dependabot and forks included, must pass `free-e2e`
  (k3d, mock AI, no credentials) as reported by the required `ci-gate` check.
- `make test-e2e-local` runs the same gate on your machine (docker, k3d, helm,
  kubectl; `KEEP=1` keeps the cluster). The CI job calls that target too.
- A pull request whose gate is pending or failing, or skipped for any reason
  other than the inert-diff classification, is not merge-ready.

Dependency update pull requests come from two bots with disjoint scopes.
Dependabot ([`.github/dependabot.yml`](../.github/dependabot.yml)) covers the
Bun lockfiles and GitHub Actions. Renovate ([`renovate.json`](../renovate.json))
covers only the pins in the root `versions.env`, each annotated with a
`# renovate:` comment on the line above; its `enabledManagers` is limited to
that custom manager so it never opens a pull request Dependabot already owns.
Both kinds of pull request go through the same gate and review as any other.

## 8. Clean up after the merge

Cleanup is part of the change, not an optional follow-up. The repository merges
pull requests with **squash** only, so the topic branch tip never becomes an
ancestor of `main` and `git branch -d` will refuse to delete it. Confirm the
pull request actually merged first, then force-delete the local branch. Run
this block from the **main checkout**, not from the task worktree: a worktree
cannot remove itself, and `.worktrees/my-change` would otherwise resolve
relative to the worktree you are standing in.

```bash
MAIN_CHECKOUT=/path/to/SRESimulator   # the main checkout, not .worktrees/*
cd "$MAIN_CHECKOUT"

# Guard: abort unless the PR actually merged. `gh pr view` exits 0 for an open
# PR, so printing the state is not a check.
test "$(gh pr view <PR> --json mergedAt --jq '.mergedAt // empty')" != "" || {
  echo "PR is not merged; refusing to clean up"; exit 1
}

git fetch origin --prune
git worktree remove .worktrees/my-change
git worktree prune
git branch -D chore/my-change
```

Then reclaim build storage that the change created. Two details matter here.
First, the deployment path supports a Podman-only machine
(`scripts/aks-deploy.sh` selects `docker` or `podman`), so resolve the CLI
instead of assuming Docker. Second, `buildx prune` only prunes the *currently
selected* builder, while `scripts/aks-deploy.sh` builds with
`buildx build --builder ${AKS_E2E_CACHE_BUILDER:-sre-e2e-cache}` without ever
selecting it, so that builder must be targeted explicitly:

```bash
CLI="$(command -v docker || command -v podman)" || {
  echo "no container CLI in PATH"; exit 1
}

# Buildx (and therefore the shared builder) only exists on the docker CLI.
if [ "$(basename "$CLI")" = "docker" ] && "$CLI" buildx version >/dev/null 2>&1; then
  BUILDER="${AKS_E2E_CACHE_BUILDER:-sre-e2e-cache}"
  if "$CLI" buildx inspect "$BUILDER" >/dev/null 2>&1; then
    "$CLI" buildx prune --builder "$BUILDER" --filter until=168h -f
  fi
  "$CLI" buildx prune --filter until=168h -f   # default builder
fi

"$CLI" image prune -f
```

Leave the shared package-manager caches in place: they are the mechanism that
keeps the next worktree cheap.

## 9. Manual verification session

To exercise the merged result in a browser against a real deployment, refresh
the personal end-to-end namespace instead of testing against production.

A merge alone does **not** publish new images: on AKS the target defaults to
`TAG=latest`, which only moves when a semver release is published, and
`docs/operations/azure/README.md` warns that a repository merge does not
guarantee E2E runs the new build. So either verify that a GHCR tag containing
the merged commit already exists and pass it explicitly, or build and publish
a dev image from a checkout that is actually on the merged commit:

```bash
git checkout main && git pull --ff-only

# Option A - a release tag containing the merged commit already exists:
make azure-e2e-refresh TAG=vX.Y.Z

# Option B - no release yet: publish a dev-only image from this checkout.
AKS_E2E_PUSH_DEV_IMAGES=true make azure-e2e-refresh
```

`make azure-e2e-refresh` with no arguments and no published tag
redeploys the old `latest` image and proves nothing about the merged commit.
The Makefile does print a warning when `TAG=latest` on AKS, so the failure mode
is visible — but the command still succeeds, so read the warning.

See [docs/operations/azure/README.md](operations/azure/README.md) for prerequisites, exposure modes, the
dev-image tag rules, and the safety rails that forbid targeting the production
namespace.
