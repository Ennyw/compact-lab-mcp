# Support and verification matrix

Compact Lab is tested on Windows, Linux and macOS and written to be platform-neutral. This file separates **what is verified** from **what has not been exercised yet**, per platform, so issues and upstream reviews start from facts.

## Platform support

| Capability | Windows | Linux | macOS |
| --- | --- | --- | --- |
| MCP stdio server, CLI, `circuit_stats`, `readiness` (artifact mode), `devnet_status` | **Verified** (npm test on a Windows machine, Node 26; CI on `windows-latest` Node 22) | **Verified** (CI `ubuntu-latest` Node 22) | **Verified** (CI `macos-latest` Node 22) |
| Compiler discovery | `compact.cmd/.exe/.bat` on `PATH` (ignores `System32\compact.exe`), `compactc.*`, then WSL2; or `COMPACT_LAB_COMPILER` override | **Verified in CI** with the real Compact toolchain (`compact 0.5.3`, compiler 0.37.0) | **Verified in CI** with the real Compact toolchain (`compact 0.5.3`, compiler 0.37.0); or override |
| Compiling through a real Compact compiler | **Verified in CI** through WSL2 (`wsl.exe --exec bash -lc …` with `wslpath`; Ubuntu 24.04, compiler 0.38.0); or a wrapper on `COMPACT_LAB_COMPILER` | **Verified in CI** (`compact compile +0.37.0` on real contracts, `k`/`rows` measured with bundled `zkir-v3`) | **Verified in CI** (same real-toolchain checks as Linux) |
| `.cmd`/`.bat` wrapper compilers | Tested (including spaces and `&` in paths) | Not applicable | Not applicable |
| `.js`/`.mjs`/`.cjs` wrapper compilers | Tested (`fake-compact.mjs` test double) | Supported (same mechanism) | Supported (same mechanism) |
| Local devnet with proof server | Not tested (Docker not available on dev machine); `devnet_status` mock-tested | **Verified in CI** against the real `midnightntwrk/proof-server:9.0.2` Docker image plus public Preview node and indexer (3/3 healthy) | Expected with `midnight-examples` (`npm run env:up`) or the `midnightntwrk/proof-server:9.0.2` Docker image |

The Compact compiler itself is distributed for Linux and macOS only; on Windows it runs inside WSL2 (or a remote/container wrapper). Compact Lab never invokes the unrelated built-in `C:\Windows\System32\compact.exe` compression tool.

## Verification status of each claim

| Claim | How it is verified | Status |
| --- | --- | --- |
| Manifest integrity (size + SHA-256, missing, mismatch, LFS pointer, unlisted) | Unit/integration tests with the test double; real compiled `leaderboard` artifacts from `midnightntwrk/midnight-examples` (compiler 0.37.0) | **Verified on real artifacts** (12/12 manifest files matched) |
| u64 `maxval` precision in `contract-info.json` types | Real `leaderboard` artifacts (exposed and fixed a rounding bug); regression test | **Verified on real artifacts** |
| `k` / `rows` capture and cache | Unit/integration tests with `fake-compact.mjs` (both compiler-printed metrics and the `no-metrics` 0.37 shape) + `fake-zkir.mjs`; real compile 0.37.0 in CI reported `storeMessage` `k=6`, `rows=36` | **Verified against real compiler** (0.37.0) and test double |
| `zkir` measurement fallback (`zkir mock-compile-many`, IR-major binary selection, `COMPACT_LAB_ZKIR` override) | Tests for report parsing, compiler without `k`/`rows` lines, cache hit, `circuit_stats` fallback, failed and truncated reports; real CI compile used bundled `zkir-v3` | **Verified against real compiler** (0.37.0) and test double |
| Diagnostics parsing (`Exception: file line N char M`, `file:line:col`, ANSI/CRLF/NUL/BOM, dedup) | Fixture tests modelled on real compiler output shapes; real compile of `examples/hello.compact` and real failing compile of `examples/broken.compact` in CI (structured diagnostic at `broken.compact:7:3`, raw output preserved, `check` → `NOT_READY`, exit 1) | **Verified against real compiler** (0.37.0, Ubuntu and macOS) |
| Cost gates (`max_k`, `max_prover_bytes`, `fail_on_growth`) | Unit tests on real computed stats + test double builds; CI budget gates pass (exit 0) and fail (exit 2) with the real compiler | **Verified** (real compiler for `zk-budget` gates, test double for threshold gates) |
| `zk-budget.json` interop | Parsing/enforcement tests including the per-contract `contracts` layout, stale, undeclared, unknown-`k` and malformed budgets; CI pass (`maxK: 6`) and fail (`maxK: 5`, `storeMessage` `k=6 > 5`) with the real compiler | **Verified** (incl. real compiler in CI) |
| Stale-build detection (`source_path` / `source_file`) | `mtime` tests with test double builds and touched source files; CI `stats --source` reported `stale: false` on a fresh real build | Verified |
| `compare_designs` verdicts | Tests with test-double builds (different `k`, failures, identical sides); CI runs real `compare --skip-zk` (identical sides → `equal`) | Verified on test double + real compiler (equal case) |
| `readiness` compound verdict | Tests across compile failure, tampered artifacts, stale source, cost/budget gates, unreachable devnet; CI `check --no-devnet` returned `READY` on a real build and `NOT_READY` + exit 1 on the real failing build | Verified on test double + mock devnet + real compiler (READY and NOT_READY) |
| `devnet_status` node + indexer | Live probe of Midnight Preview (`rpc.preview.midnight.network`, `indexer.preview.midnight.network`): chain name, block height, peers, sync state | **Verified live** (Preview, locally and in CI) |
| `devnet_status` proof server, local devnet, unhealthy/timeout paths | CI probe against real `midnightntwrk/proof-server:9.0.2` Docker image (`status=ok, version 9.0.2`); unhealthy/timeout paths against local mock HTTP servers and refused sockets | **Proof server verified live in CI**; unhealthy/timeout paths verified against mocks (full compose devnet not exercised) |
| URL redaction (`project_id`, tokens, credentials) | Unit tests across valid/invalid URLs and env defaults | Verified |
| `doctor --self-test` pass path | Test double compile probe; CI ran it against the real Compact 0.37.0 toolchain (compile probe `ok: true`, report `PASS`) | **Verified against real compiler in CI** and test double |
| `doctor --self-test` no-compiler path | Real Windows machine without a compiler (WSL present, no distro; System32 `compact.exe` ignored) | **Verified on real machine** |
| MCP protocol behavior (`tools/list`, `tools/call`, `isError`, stdio cleanliness) | SDK client tests in-process and over a real child process | Verified |
| CLI exit codes (`0` ok, `1` failed, `2` gate/usage) | Subprocess tests for every subcommand; CI asserts exit 2 for a real budget violation | Verified |

## Running the self-test

```bash
node dist/index.js doctor --self-test
```

Paste the `Compact Lab self-test` block into bug reports. Set `COMPACT_LAB_COMPILER` to your compiler executable (or `.cmd`/`.mjs` wrapper) if auto-detection does not find it, set `COMPACT_LAB_WSL_DISTRO` on Windows to select a WSL distro, and set `COMPACT_LAB_ZKIR` if `k`/`rows` measurement cannot find the toolchain's `zkir` binary.

## Known limitations

- `k`/`rows` measurement needs the toolchain's `zkir`/`zkir-v3`/`zkir-v4` binary (or `COMPACT_LAB_ZKIR`). When it is unavailable, artifacts still get sizes and integrity checks and `k`/`rows` are reported as unknown, and any gate or budget that needs them fails.
- The compile cache is keyed by the absolute output path and stored in a per-user directory under the OS temp directory; `circuit_stats` on copied artifacts gets `k`/`rows` by re-measuring the `.zkir` files with `zkir`, or omits them if no matching toolchain binary is found.
- CI covers one WSL2 distro (Ubuntu 24.04). Linux is verified with Compact 0.37.0 and 0.38.0, macOS and Windows with 0.38.0 ([CI runs](https://github.com/Ennyw/compact-lab-mcp/actions/workflows/ci.yml)). The experimental `--feature-ledger-10` compiler flag cannot be passed through.
- `devnet_status` performs read-only HTTP probes; it does not start Docker or a devnet. A full `midnight-examples` compose devnet and Preprod/Mainnet (with a Blockfrost `project_id`) are not yet exercised in CI.
- MCP transport is local stdio only; there is no hosted/remote HTTP transport.

## Getting help / reporting issues

Include:

1. `node dist/index.js doctor --self-test` output.
2. The exact MCP tool call or CLI command and its `structuredContent` / `--json` output.
3. For Windows: whether you are using WSL2 or a `COMPACT_LAB_COMPILER` wrapper.
