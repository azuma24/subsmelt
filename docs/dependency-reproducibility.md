# Dependency reproducibility

The app uses `npm ci` and `package-lock.json`. The supported Node range is `>=26 <27`; CI tests Node 26.0.0 and the latest Node 26 patch, and the Docker image runs `node:26-slim`. Node 22 and 24 are excluded because neither the image nor CI runs them any more. better-sqlite3 13.0.3 loads a bundled Node-API prebuild for the platform, so a Node major upgrade needs no native rebuild; its addon once segfaulted on Node 22.12.0, so check the CI floor leg after any Node or better-sqlite3 change. npm 11, which ships with Node 26, does not run better-sqlite3's inferred `node-gyp rebuild` until it is approved, and the Docker build passes `--ignore-scripts`. CI does not test every patch or platform.

The Python base `requirements.txt` pins direct dependencies, not the entire transitive graph. CI uses `backend-whisper/requirements-ci-linux-py313.txt`, generated from `requirements-ci.in` for Linux x86_64 and Python 3.13, with the existing smoke-tested Windows packaging constraints as a starting point. It includes pytest, Ruff and httpx. Regenerate from the repository root with uv 0.13.6:

```sh
uv pip compile backend-whisper/requirements-ci.in \
  -c backend-whisper/packaging/windows/constraints.txt \
  --python-version 3.13 --python-platform x86_64-manylinux_2_28 \
  --no-header -o backend-whisper/requirements-ci-linux-py313.txt
```

Review the diff and run the backend CI suite after updates. CI installs both the lock and input requirements and runs `pip check`, so conflicting direct changes fail; a newly introduced dependency can still resolve without a lock entry. Regenerate and review the complete graph whenever inputs change. This is a version lock, not a hash lock: it does not pin Python or pip patch versions, indexes, artifacts, OS images, or protect against replaced distributions. It does not lock the Docker backend, macOS or Windows builds, CUDA, model downloads, or optional extras. Windows has separate packaging constraints; macOS packaging uses those constraints where applicable. CI's Linux lock is not a claim those platforms are reproducible.
