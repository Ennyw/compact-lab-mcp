# Strategy: making Compact Lab worth adopting upstream

This document captures where Compact Lab sits in the Midnight tooling landscape, what is genuinely different about it, and what still has to be true before it is worth merging into Midnight's own developer tooling.

## The gap

Midnight already has strong **knowledge** and **network** tools for agents:

| Project | What it is | Gaps Compact Lab targets |
| --- | --- | --- |
| **Midnight Expert** (`midnightntwrk/midnight-expert`) | Official Claude Code plugin: 16 plugins covering compile/verify, devnet management/health, circuit-cost knowledge. | Claude-only; POSIX-only (Windows explicitly unsupported); rules/knowledge-heavy rather than an MCP tool surface any agent can call. |
| **nite-zk-profiler** (`@nite-framework/nite-zk-profiler`, CLI `nite-zk`) | Circuit cost profiler: `k`, rows, capacity, relative cost, `zk-budget.json` `maxK` gate, CI exit codes, git-ref diff. | Single-purpose CLI; no MCP; no artifact-integrity verification; toolchain pinned to 0.31.x (reports `k` from `zkir` output, not from a managed compile). |
| **midnight-cast** | Read-only CLI + MCP for network/proof/indexer health, error decoding, tx. | Network operations only; nothing about the contract build. |
| **midnight-local-devnet** | CLI + MCP for Docker devnet lifecycle. | Runtime lifecycle only; no compile/cost tooling. |
| **midnight-doctor** | Health probes for indexer/RPC/proof. | Probes only. |
| **midnight-mcp** (npm) | Deprecated July 2026, replaced by Kapa + Midnight Expert. | — |

No one currently ships a **cross-platform, any-agent MCP server + CLI for Compact build integrity and cost guardrails**. That is Compact Lab's lane.

## What Compact Lab does that the others do not

1. **Any-agent MCP server, not a Claude plugin.** Works over stdio with Claude Code/Desktop, Cursor, and any other MCP client; the same operations are CLI subcommands for CI.
2. **Cross-platform by construction, Windows-first.** It detects and ignores Windows' built-in `System32\compact.exe` collision (the same trap Midnight Expert warns about), auto-detects WSL, plans WSL paths/commands safely, and runs `.cmd`/`.mjs` wrapper compilers with correct quoting. No other tool in the landscape supports Windows.
3. **Artifact integrity as a first-class output.** Every file in `compiler/contract-manifest.json` is checked for size + SHA-256 and classified as `ok`, `mismatch`, `missing`, `lfs-pointer`, or `unlisted`. This catches corrupted installs, Git-LFS pointer stubs committed instead of keys, and stale files left from earlier builds — none of which compile-only tools see.
4. **One-verdict `readiness`.** Agents should not have to orchestrate five checks themselves. `readiness` composes compile → integrity → staleness → cost gates → `zk-budget.json` → devnet health into `READY` / `NOT_READY` with per-check blockers and warnings. No competitor offers a compound verdict across build and runtime.
5. **Design A/B comparison.** `compare_designs` compiles two `.compact` files in isolated temp directories and answers "which design is cheaper?" with `k`-first reasoning (each `k` step ≈ 2× prover work), byte deltas, added/removed circuits, and a verdict (`A`, `B`, `equal`, `mixed`). `nite-zk` compares git refs; Compact Lab compares arbitrary design alternatives before a commit exists.
6. **Interoperable, not competitive, with `nite-zk`.** Reads the same `zk-budget.json` (`{ "circuits": { "<name>": { "maxK": N } } }`, the per-contract `contracts` layout, and bare maps) and adds explanatory notes for stale budget entries and undeclared circuits. A declared circuit whose `k` cannot be measured fails the budget. Existing `zk-budget.json` files work unchanged.
7. **Compiler self-test with paste-able report.** `compiler_info({ self_test: true })` / `doctor --self-test` compiles a generated probe contract and verifies its artifacts end-to-end. It turns "it doesn't work on my machine" into a one-screen report, and gives CI an honest pass/fail.
8. **Never crashes the protocol.** Compile errors, bad paths, malformed budgets, and gate violations are normal MCP results with `isError: true` and structured content; CLI exit codes are stable (`0` ok, `1` failed, `2` gate violated/usage).

## Why it is merge-worthy (and where it could land)

Compact Lab is deliberately a **complement** to Midnight Expert and `nite-zk`, not a replacement. Natural upstream paths, in order of increasing commitment:

1. **Linked from Midnight docs/tooling as the cross-platform workbench MCP.** Lowest friction; no ownership change. Useful immediately to Windows developers who are currently told they are unsupported.
2. **Merged into the official Midnight Expert plugin bundle as its MCP tool layer.** Midnight Expert already teaches the cost/compile/devnet workflow; Compact Lab supplies a callable, testable implementation any MCP client can use. The tool names and schemas are stable and dependency-light (MCP SDK + zod only).
3. **Absorbed into `nite-zk`'s ecosystem via the shared `zk-budget.json` contract** and cross-linking. Budgets written for one work in the other.
4. **Standalone Midnight-org package** if upstream prefers a separate MCP surface.

### Licensing and governance

- MIT license, no copyleft, no network services, no telemetry.
- No native dependencies; Node.js 20+ only.
- Package name `compact-lab-mcp` was verified available on npm (404); note there is an unrelated browser IDE named **CompactLab** (compactlab.dev) — upstream naming should avoid confusion and never claim that domain.

## What has been proven (and what has not)

Honesty is part of the pitch. As of December 17, 2026:

- **Real compiler execution is verified in CI on Linux and macOS** (run `50019105455`): Compact CLI 0.5.3 + compiler 0.37.0 ran `doctor --self-test` (probe `PASS`), compiled `examples/hello.compact` to `storeMessage` with `k=6`, `rows=36`, verified 8/8 artifact files, passed/failed `zk-budget.json` gates with exit codes 0/2, returned `READY` from `check`, and ran `compare`. It also compiles a deliberately invalid contract (`examples/broken.compact`) and asserts exit code 1, a structured diagnostic at `7:3`, preserved raw output and `NOT_READY` from `check`. This caught real drift the test double had hidden — Compact 0.37 no longer prints per-circuit `k`/`rows` lines — fixed by measuring `.zkir` files with the toolchain's `zkir mock-compile-many`. The test suite (67 tests) passes on Linux, Windows and macOS in CI. Windows real-compiler execution (WSL2) is not yet run in CI.
- **A live local proof server has been probed in CI**: `midnightntwrk/proof-server:9.0.2` in Docker plus public Preview node and indexer all reported healthy (3/3). A full `midnight-examples` compose devnet and Preprod/Mainnet (Blockfrost) are not yet exercised in CI.
- **Real compiled artifacts have been checked locally**: `circuit_stats` was verified against a real compiled `leaderboard` directory from `midnightntwrk/midnight-examples` (compiler 0.37.0, language 0.29.0, runtime 0.22.0; 12/12 manifest files matched, u64 `maxval` bug found and fixed).
- **Published to npm**: `compact-lab-mcp@1.0.0` is live on npm as `latest` (built from commit `730468d`). `npx compact-lab-mcp@1.0.0 --help` works and an MCP stdio `tools/list` returns all 6 tools. `npm pack` is smoke-tested in CI, and `server.json` validates against the MCP Registry schema with `mcp-publisher validate`. Still to do: the npm Trusted Publisher setup, so the next tagged release can publish from CI with provenance.

### CI workflow

The workflow is in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) and runs on GitHub Actions. It:

1. Installs Node.js 22, runs `npm ci`, `npm test` on `ubuntu-latest`, `windows-latest` and `macos-latest`, and smoke-tests the packed npm tarball on Ubuntu.
2. Installs Compact toolchain 0.37.0 via `midnightntwrk/setup-compact-action` (commit-pinned) on `ubuntu-latest` and `macos-latest` and runs `doctor --self-test`, a real compile of `examples/hello.compact`, `stats` with generated pass/fail `zk-budget` files, `check --no-devnet`, `compare`, and a failing compile of `examples/broken.compact` asserting structured diagnostics and `NOT_READY`.
3. Starts `midnightntwrk/proof-server:9.0.2` in Docker, waits for `/health`, and probes the public Preview node/indexer plus the local proof server (3/3 healthy).
4. Uploads `doctor --self-test` reports and JSON outputs as artifacts so failures are diagnosable.

See [CI.md](CI.md) for results, drift points found on the first run, and commands for re-running and downloading artifacts.

## Competitive scorecard

| Capability | Compact Lab | Midnight Expert | nite-zk | midnight-cast | midnight-local-devnet |
| --- | --- | --- | --- | --- | --- |
| MCP server for any agent | Yes (stdio) | Claude plugin only | No | Yes | Yes |
| Works on Windows natively / via WSL | Yes | No (explicitly unsupported) | Unclear / POSIX CLI | Unclear | Docker |
| Compile + structured diagnostics | Yes | Yes (Claude flow) | Compile via zkir | No | No |
| Artifact SHA-256 / manifest / LFS integrity | **Yes** | No | No | No | No |
| Stale build detection | Yes | No | No | No | No |
| Cost gates + `zk-budget.json` interop | Yes | Knowledge only | Yes (`maxK`) | No | No |
| Compound readiness verdict | **Yes** | Partial (health) | No | Health only | Lifecycle only |
| A/B contract design comparison | **Yes** | No | Git-ref diff | No | No |
| Compiler self-test report | **Yes** | Verify flow | No | No | No |
| Network/devnet probes | Yes | Yes | No | Yes | Yes |

Bold entries are capabilities no other tool in this comparison provides.

## Next 90 days (if approved)

1. ~~Run the CI job above on the real toolchain; fix any parser or command-planning drift it reveals.~~ Done (run `50019105455`, Linux + macOS + live proof server); keep the workflow green as toolchain versions move.
2. ~~Publish `compact-lab-mcp` to npm.~~ Done (`1.0.0`). The `v1.0.0` tag, GitHub release and MCP Registry listing (`io.github.Ennyw/compact-lab-mcp`, workflow run `50269461952`) are live. Remaining: configure the npm Trusted Publisher so future tags publish from CI with provenance.
3. ~~Open an issue or PR on `midnightntwrk/midnight-expert` offering either a `compact-lab` plugin (`.mcp.json` + workflow skills) or a docs listing, with the CI results attached.~~ Done: [midnight-expert#320](https://github.com/midnightntwrk/midnight-expert/issues/320). Also submitted for the Awesome Midnight list in [midnight-awesome-dapps#211](https://github.com/midnightntwrk/midnight-awesome-dapps/pull/211) (CLA signed).
4. Add `deploy_contract` / `call_circuit` only once a Docker devnet is available to test against; until then `devnet_status` + `readiness` are the honest boundary.
