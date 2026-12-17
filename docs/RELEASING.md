# Releasing

Use an [app-only release](#app-only-releases) when the Whisper backend has
not changed. Coordinated releases ship the Docker image and both Whisper
installers with the same version number.

A push to `main` runs CI. Push a version tag to publish a release image.

| Tag | Workflow | Publishes |
|---|---|---|
| `v<version>` | `.github/workflows/docker-publish.yml` | `ghcr.io/azuma24/subsmelt:<version>` for Linux amd64 and arm64 |
| `whisper-v<version>` | `.github/workflows/windows-whisper-build.yml` | Windows installer (~1 GB) on the backend GitHub release |
| `whisper-v<version>` | `.github/workflows/macos-whisper-build.yml` | Apple Silicon zip on the same backend GitHub release |

All three also accept `workflow_dispatch`. A manual Docker build on a branch
publishes a commit-specific tag. The newest stable patch updates its minor
tag, such as `1.0`. The highest stable version updates Docker's `latest`.
GitHub's **Latest** release points to the Whisper installers independently.

Before pushing, check the outgoing commit messages, pull request descriptions,
release notes, and screenshots for private data. Use fictional media names,
reserved example addresses, and a GitHub no-reply email. Remove session links,
personal paths, credentials, and details from real libraries.

---

## Cutting a release

Release only when the batch of work the owner named is done. Fixes merge to
`main` as they pass review and wait there for that release; a single small
fix does not get its own version.

**1. Bump the app and backend versions together.**

- `package.json` → `"version"`
- `package-lock.json` → top-level `"version"` and `packages[""].version`
- `backend-whisper/app/version.py` → `_DEFAULT_VERSION`
- `backend-whisper/packaging/windows/installer.iss` → `#define MyAppVersion`

The Windows control GUI and macOS bundle read their version from `app/version.py`.
The macOS workflow checks that this version matches the backend tag.

**2. Update the docs.** Move the unreleased changes into a dated section in
`CHANGELOG.md`. In `README.md`, update the current release link, the pinned
image tag in Quick start, and the Whisper version and download link.

**3. Verify before tagging.** Use a supported Node version and a Python 3.13
environment with the backend test dependencies. The lint commands below use
Ruff 0.17.3, the version pinned in CI. See [dependency reproducibility](dependency-reproducibility.md).

```bash
npm ci
npm run lint && npm test && npm run build
cd backend-whisper
uvx ruff@0.17.3 check . && uvx ruff@0.17.3 format --check . && python -m pytest tests -q
```

**4. Commit to `main`.** The convention is a direct commit, not a PR:

```bash
git commit -am "chore(release): <version>"
git push origin main
```

**5. Tag the same commit twice and push both tags:**

```bash
git tag -a v<version>        -m "SubSmelt <version>"
git tag -a whisper-v<version> -m "SubSmelt Whisper backend <version>"
git push origin v<version> whisper-v<version>
```

**6. [Verify the published image](#verify-the-published-image)** before
announcing it. The `whisper-v*` workflows publish
the backend GitHub release with both installers. Use the corresponding changelog
section for the app's GitHub release and link to the backend release for downloads.
Set `--latest=false` on the app's release to keep GitHub's Latest link on the
backend downloads.

---

## App-only releases

1. Bump the app version in `package.json` and both entries in
   `package-lock.json`. Update the README and changelog. Keep the existing
   Whisper version, installer links, and backend files.
2. Verify and push the release commit as above. Tag that commit with
   `v<version>` and push only that tag.
3. [Verify the published image](#verify-the-published-image). Create the
   app's GitHub release with `--latest=false`. Include the image tag, digest,
   and a link to the Whisper release to keep using.

## Verify the published image

Wait for **Build and Publish Docker Image** to finish. The workflow runs CI,
builds each architecture, and publishes both under one manifest. Until the
merge job succeeds, the package page can still show the previous version.

Inspect the [container package](https://github.com/users/azuma24/packages/container/package/subsmelt)
for the version in the release checkout. Check that both `linux/amd64` and
`linux/arm64` appear. For the newest stable release, the version, minor tag,
and `latest` must have the same top-level digest.

```sh
version=$(node -p "require('./package.json').version")
for tag in "$version" "${version%.*}" latest; do
  docker buildx imagetools inspect "ghcr.io/azuma24/subsmelt:$tag"
done
```

---

## Known constraints

- **Tag pushes may be rejected for automation.** A GitHub App / CI token can
  hold `contents: write` for branch refs and still get **HTTP 403** on a tag
  ref, typically from a tag protection ruleset. If that happens the branch push
  will have succeeded while the tags failed — check `git ls-remote --tags
  origin` before assuming a release went out. Tagging from a local machine with
  your own credentials is the reliable path.
- **The repository needs permission to publish images.** If the Docker
  workflow returns 403, open the container package settings. Under **Manage
  Actions access**, give `azuma24/subsmelt` the **Write** role.
- **The Windows installer is unsigned**, so SmartScreen warns on every download.
  Tracked in [TODO.md](TODO.md).
- **A green build is not a working installer by itself.** The Windows workflow's
  smoke tests (frozen server `/health` and a Whisper `tiny` transcription) are
  the gate; they run on CPU only, so GPU paths need a check on real hardware.
- **Installer dependencies are locked** in
  `backend-whisper/packaging/windows/constraints.txt`. Bump a version there on
  purpose; never unpin to "get the latest".
- **Replacing a published installer** (same version): dispatch the workflow with
  that version, download the artifact, `gh release upload whisper-v<ver> <exe>
  --clobber`, and add a dated note with the new SHA-256 to the release.
- **The installer is ~1 GB** because the cuDNN and cuBLAS wheels are bundled. No
  model weights are included; the model manager downloads those on first use.

---
