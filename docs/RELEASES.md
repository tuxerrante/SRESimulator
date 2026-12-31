# Release and Versioning

## Versioning model

- Semantic versioning is required: `vX.Y.Z`.
- Release notes are sourced from `CHANGELOG.md`.
- Home-page customer highlights come from `frontend/src/lib/release.ts`.

## Required release sequence

1. Open a pull request with release changes.
2. Merge the pull request to `main`.
3. Create the release tag from a commit already in `main`.

In short: do not tag feature branches; tags must originate from `main`
history.

## Release checklist

Before tagging:

- Ensure versions are aligned:
  - `frontend/package.json`
  - `backend/package.json`
  - `helm/sre-simulator/Chart.yaml`
  - `frontend/src/lib/release.ts` (`APP_VERSION`)
- Update `CHANGELOG.md` with a section for the target version.
- Run:
  - `make lint`
  - `make test`
  - `make test-integration`

Tag from `main`, in one of two ways:

- On GitHub, also from a phone: **Actions**, **Tag a release**, **Run workflow**,
  then type the tag. It tags the newest commit of `main`, only if `CI` is green
  on it, and the images are built without a second `CI` run.
- On a computer:

  ```bash
  git checkout main
  git pull
  make release-tag TAG=vX.Y.Z
  ```

Both refuse a tag that already exists, a commit outside `main` and, for a final
release, versions that are not aligned. A release candidate, `vX.Y.Z-rc.N`, is
tagged before the release pull request, so its versions are not checked.

When the newest commit changes only documentation, tag it from a computer: `CI`
on `main` skips the integration suites for it, and only a pushed tag runs them.

If the tag exists but the images do not, look at **Build and Push Images**:

- It failed: re-run it.
- It was skipped, or never started: for a tag pushed from a computer, fix and
  re-run the `CI` run of the tag. For a tag made on GitHub, re-run `CI` on that
  commit of `main`, which works only while it is the newest one.

## Automated gates

- `CI` runs on semver tags pushed from a computer and enforces full checks.
- CI rejects semver tags that do not point to commits in `main` history.
- Image publishing runs only for a tagged commit with a successful `CI`.
- GitHub release notes are generated from `CHANGELOG.md`.
- Production deploy is gated to:
  - semver release tags,
  - latest release tag only,
  - successful `ci-gate` result for that tag.

### Overlapping release chains

`workflow_run` events from an older release can finish after a newer semver tag
is published. Automatic production deploys must therefore check the latest
semver tag twice: once while resolving the release and again immediately before
Azure login. A stale automatic run must exit successfully with deployment
steps skipped; it must not authenticate to Azure or fail the workflow. Manual
dispatches for a stale tag remain an error.
