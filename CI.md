# CI and first real-toolchain verification

The repository is public at `https://github.com/Ennyw/compact-lab-mcp` with `.github/workflows/ci.yml` enabled. See the release checklist below for npm, MCP Registry and upstream outreach status.

## What the workflow runs

| Job | Runner | What it proves |
| --- | --- | --- |
| `test` | `ubuntu-latest`, `windows-latest`, `macos-latest` (Node 22), plus Node 20 and 24 on Ubuntu | TypeScript build + the full test suite against the `fake-compact.mjs`/`fake-zkir.mjs` test doubles on all three operating systems, plus an `npm pack` + installed-binary smoke test on Ubuntu. |
| `real-toolchain` | `ubuntu-latest` (0.37.0 and 0.38.0), `macos-latest` (0.38.0) | Installs the **real Compact toolchain** via `midnightntwrk/setup-compact-action` (commit-pinned to the revision used by `midnight-examples`), then runs `doctor --self-test`, a real compile of `examples/hello.compact` with `--compiler-version`, `stats` (manifest integrity, staleness, cache-backed `k`/`rows`), nite-zk budget gates (pass **and** fail-with-exit-2), `check` (readiness), `compare`, and a deliberately failing compile of `examples/broken.compact` asserting structured diagnostics and `NOT_READY` with exit code 1. JSON outputs are uploaded as `real-toolchain-artifacts-<os>-<version>`. |
| `windows-wsl` | `windows-latest` | Installs Compact 0.38.0 inside a WSL2 Ubuntu 24.04 distro, then runs `doctor --self-test`, a compile into a path with a space, `stats` with a gate, and a failing compile from Node on Windows. |
| `live-devnet` | `ubuntu-latest` | Pulls `midnightntwrk/proof-server:9.0.2` (pinned in Midnight docs as of December 2026), waits for its `/health`, and runs `devnet` against the public Preview node + indexer plus the local proof server, asserting 3/3 healthy endpoints. |

The original pins were based on the current Midnight docs and `midnight-examples` toolchain table (December 2026): Compact CLI 0.5.3, compiler 0.37.0, language 0.29, runtime 0.22, proof server 9.0.2, Node 22.

## Verification results

**Run [`50019105455`](https://github.com/Ennyw/compact-lab-mcp/actions/runs/50019105455) (Dec 17, 2026, attempt 2): all six jobs green.**

- `Tests (windows-latest)`, `Tests (ubuntu-latest)`, `Tests (macos-latest)`: pass (67/67). Ubuntu also packs the tarball, installs it and runs the installed binary.
- `Real Compact toolchain (ubuntu-latest)`: pass. Toolchain installed under `/home/runner/.compact/versions/0.37.0/x86_64-unknown-linux-musl/` (`compact 0.5.3`, compiler `0.37.0`). `doctor --self-test` compiled its probe (`ok: true`, `PASS`). Real compile produced `storeMessage` with `k=6`, `rows=36` (measured with bundled `zkir-v3`). `stats --source` verified 8/8 files `ok`, `stale: false`, warnings empty. Budget pass (`maxK: 6`) exited 0; budget fail (`maxK: 5`) exited 2 with `circuit "storeMessage": k=6 exceeds budget maxK 5`. `check --no-devnet` returned `READY` (artifacts, freshness, budget all ok). `compare --skip-zk` returned `equal`.
- `Real Compact toolchain (macos-latest)`: pass, with the same results (`storeMessage` `k=6`, `rows=36`, 8/8 manifest files ok, `READY`, budget pass/fail, `compare` equal, self-test `PASS`). Hosted macOS runners queued for about 5 minutes before starting; the job itself finished in 37 seconds.
- **Failing compile (both Ubuntu and macOS):** `examples/broken.compact` returned exit code 1 with `errorCode: compile_failed`, raw stderr preserved, and a structured diagnostic `broken.compact:7:3: mismatch between actual return type Boolean and declared return type Field of circuit`; `check` returned `NOT_READY` with exit code 1.
- `Live proof server + Preview probe (Linux)`: pass. 3/3 endpoints healthy: node `Midnight Preview` (14 peers, not syncing), indexer block height 579134, local proof server `status=ok, version 9.0.2`.

### Drift found on the first real run (run `50008446476`) and fixed

1. **macOS temp path mismatch.** `fs.mkdtempSync` under `/var/...` vs CLI `realpath` to `/private/var/...` failed 2 tests on `macos-latest`. Fixed by `fs.realpathSync.native` in `test/helpers/env.mjs`.
2. **Compact 0.37 omits per-circuit `k`/`rows` lines.** Real `compact compile` prints only `Compiling N circuits:`; the older `circuit "name" (k=…, rows=…)` lines are gone. Fixed by measuring the generated `.zkir` files with the same toolchain's `zkir mock-compile-many` (`src/lib/zkir.ts`), selecting the binary by `.zkir` IR major (2→`zkir`, 3→`zkir-v3`, 4→`zkir-v4`), with a `COMPACT_LAB_ZKIR` override, a WSL path, non-fatal failures, and a `circuit_stats` fallback for uncached outputs.
3. **Proof-server image typo.** `midnightntwr/proof-server:9.0.2` was missing the trailing `k`; corrected to `midnightntwrk/proof-server:9.0.2` in the workflow.
4. **`check` lacked `--compiler-version`.** The new failing-compile CI step exposed that `readiness`/`check` had no way to forward the toolchain selector to `compact compile`. Added `compiler_version` to `readiness` (MCP + CLI `--compiler-version`, source mode only), with a usage error in artifact mode and a CLI test; all six jobs passed on the rerun.

## Repository setup (already done)

The repo was created with:

```powershell
cd compact-lab-mcp
gh repo create compact-lab-mcp --private --source . --remote origin --push `
  --description "MCP server and CLI for the Midnight Compact dev loop"
```

GitHub Actions is enabled by default on new repositories. No secrets are required: the workflow uses only the automatic `GITHUB_TOKEN` for `setup-compact-action`.

## Watching CI runs

```powershell
gh run list --repo Ennyw/compact-lab-mcp --limit 5
gh run watch <run-id> --repo Ennyw/compact-lab-mcp --exit-status
gh run view <run-id> --repo Ennyw/compact-lab-mcp --log-failed
gh run download <run-id> --repo Ennyw/compact-lab-mcp -n real-toolchain-artifacts-ubuntu-latest -D ci-artifacts
```

## Before making the repo public or publishing

- [x] All jobs green on `main` (run `50019105455`: tests on Ubuntu/Windows/macOS, real Compact toolchain on Ubuntu/macOS, live proof-server/Preview probe).
- [x] `README.md`, `SUPPORT.md`, `CI.md` and `STRATEGY.md` updated to reflect the CI evidence (including the zkir measurement fix, `check --compiler-version` and the failing-compile diagnostics check).
- [x] `package.json` metadata, `server.json` (validated with `mcp-publisher` v1.8.34 and the published schema), changelog, security/contributing/releasing docs, issue/PR templates and the npm provenance release workflow.
- [x] `npm pack` smoke test in CI (Ubuntu) and `npm run pack:check` locally.
- [x] Repository public and `compact-lab-mcp@1.0.0` published to npm.
- [x] `v1.0.0` tag and GitHub release; MCP Registry entry `io.github.Ennyw/compact-lab-mcp` 1.0.0 (run `50269461952`).
- [ ] npm Trusted Publisher configured (see [RELEASING.md](RELEASING.md)).
- [x] Explicit approval before any upstream outreach.
- [x] Awesome Midnight listing PR: [midnight-awesome-dapps#211](https://github.com/midnightntwrk/midnight-awesome-dapps/pull/211) (CLA signed).
- [x] Upstream proposal on `midnightntwrk/midnight-expert`: [#320](https://github.com/midnightntwrk/midnight-expert/issues/320).
- [x] WSL2 compile job on Windows.
- [ ] Optional hardening: a full `midnight-examples` compose devnet probe.

## Drift points to watch if CI breaks after a toolchain bump

- `compact` CLI/compiler install layout (where `zkir`/`zkir-v3`/`zkir-v4` lives) and the `.zkir` IR major version.
- Whether `compact compile` starts or stops printing per-circuit `k`/`rows` lines.
- `contract-info.json`/`contract-manifest.json` shapes and diagnostics wording.
- Proof server `/health` response shape/version string and the Docker image tag.
- Public Preview availability from GitHub runners.

## Running the real-compiler checks locally on Linux/macOS

```bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/midnightntwrk/compact/releases/latest/download/compact-installer.sh | sh
# restart shell or: export PATH="$HOME/.local/bin:$PATH"
compact update 0.38.0
compact compile --version

npm ci && npm run build
node dist/index.js doctor --self-test
node dist/index.js compile examples/hello.compact --output-dir build/hello --compiler-version 0.38.0
node dist/index.js stats build/hello --source examples/hello.compact
node dist/index.js check build/hello --source examples/hello.compact --no-devnet
node dist/index.js compare examples/hello.compact examples/hello.compact --skip-zk
```
