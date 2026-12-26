# Changelog

All notable changes to Compact Lab MCP are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `compact-lab-mcp report <outputDir>` draws what each proof costs as a
  self-contained web page. Every circuit is a box whose volume is the size of
  its proof (2^k), filled to the rows it uses, so you can see which circuits are
  a small cut away from a proof half the size.
- `examples/raffle.compact`, a private raffle with circuits of several sizes.

## [1.1.0] — 2026-12-26

### Added

- Compact 0.38 (language 0.30) support, checked in CI next to 0.37.
- `compact-lab://last-compile` and `compact-lab://last-compile/diagnostics`
  resources: read the last compile's circuits, artifact stats and diagnostics
  again without recompiling (#4).
- `readiness` takes `compile_timeout_ms` (CLI: `check --compile-timeout-ms`).
- A failed compile caused by a language version mismatch says how to fix it.
- CI compiles through WSL2 on Windows with the real compiler (#2).

### Changed

- **Gates fail when they cannot be checked.** `max_k` and `zk-budget.json`
  ceilings used to pass with a note when `k` was unknown, `max_prover_bytes`
  passed when `--skip-zk` left no prover keys, and `fail_on_growth` passed when
  neither could be compared. Each is now a violation (CLI exit 2). Pure circuits,
  which produce no proof, are exempt. A budget violation caused by an unknown `k`
  has `actualK: null`.
- `readiness` is `NOT_READY` when `source_file` cannot be read, and warns when
  circuits have no prover keys.
- The release workflow checks that the pushed tag matches the `package.json`
  version, and skips `npm publish` when that version is already on npm.

### Fixed

- `zk-budget.json` files written by `nite-zk save` 0.2.0 and later, which list
  circuits per contract under `contracts`, are now read by `circuit_stats`,
  `readiness`, `stats` and `check`. 1.0.0 rejected them with "does not declare
  any circuit ceilings". The entry is chosen by the contract's source path; a
  source the budget does not list, or a budget covering several contracts with
  no source given, is an error.
- The `compact-lab://zk-budget.schema.json` resource accepts the same files.
- `doctor --self-test` and `examples/hello.compact` failed on a working Compact
  0.38 install because they required language 0.29 exactly.
- A compile that timed out, was cancelled or was interrupted left `compactc` and
  `zkir` running. The whole process tree is now stopped, and cancelling an MCP
  request stops its compile.
- Measuring `k`/`rows` wrote `.bzkir` files into the inspected build, which were
  then reported as "possibly stale". It now works on a temporary copy.
- After a change to a circuit's body, `circuit_stats` could report the previous
  build's `k`/`rows` for compilers that write no manifest (0.30 and earlier).
- `fail_on_growth` missed growth that was only in `.bzkir` files.
- Proof-server URLs with a query string were probed at the wrong address, and
  endpoint URLs with a username and password could not be probed at all.
- Under WSL, commands ran through the distro's default shell first, which could
  change Windows paths and shell variables.

### Security

- A password in a `devnet_status` endpoint URL was printed in the error message.
- On Windows with a `.cmd`/`.bat` compiler wrapper, a crafted `compiler_version`
  or `output_dir` could run another command. Versions are now validated, and
  arguments containing quotes or line breaks are refused.
- The compile cache is kept in a per-user directory, so another user on the same
  machine can no longer supply its contents.

## [1.0.0] — 2026-12-17

First public release: the build-integrity and cost-guardrail layer for the
Midnight Compact dev loop, as an MCP server and CLI.

### Added

- MCP tools: `compile_contract`, `circuit_stats`, `readiness`, `compare_designs`,
  `compiler_info` (with `self_test`), and `devnet_status`.
- CLI subcommands with stable exit codes (`0` success, `1` failure, `2` cost/budget
  gate violation or usage error): `compile`, `stats`, `check`, `compare`, `doctor`,
  `devnet`.
- Artifact inspection: per-circuit prover/verifier/zkir/bzkir sizes, manifest
  integrity (size + SHA-256, missing, mismatch, Git LFS pointer stubs, unlisted
  files), and fallbacks when `contract-manifest.json` or `contract-info.json` is
  absent.
- `k`/`rows` measurement for Compact 0.37+, which no longer prints per-circuit
  costs during `compact compile`: runs the same toolchain's `zkir mock-compile-many`
  (binary chosen by `.zkir` IR major: `zkir`, `zkir-v3`, `zkir-v4`), with a
  `COMPACT_LAB_ZKIR` override, WSL support, and a non-fatal warning when
  measurement fails.
- Stale-build detection against the source file, baseline deltas, cost gates
  (`max_k`, `max_prover_bytes`, `fail_on_growth`), and nite-zk `zk-budget.json`
  interop (per-circuit `maxK`, with stale/undeclared/unknown-`k` notes).
- Compound `readiness` verdict across compile, artifacts, freshness, gates,
  budgets and devnet health (with `compiler_version` forwarded to the compile step).
- `compare_designs` A/B compilation with k-first cost verdicts.
- `compiler_info` / `doctor --self-test` with a paste-able report.
- MCP resources: `compact-lab://guide` and `compact-lab://zk-budget.schema.json`.
- MCP prompts: `audit_contract_cost`, `compare_contract_designs`,
  `preflight_contract`.
- Cross-platform compiler resolution: native `compact`/`compactc`, Windows `.cmd`
  shims, WSL2 command planning, and `COMPACT_LAB_COMPILER` wrappers (`.cmd`,
  `.js`, `.mjs`, `.cjs`).
- npm package metadata, MCP Registry manifest (`server.json`), issue templates and
  a release workflow with npm provenance.

### Fixed

- macOS test failures caused by `/var` vs `/private/var` temp paths.
- Proof-server image name in CI (`midnightntwrk/proof-server:9.0.2`).
- `u64` `maxval` precision when parsing `contract-info.json` (previously rounded
  by plain `JSON.parse`).

### Verified

- Tests on Ubuntu, Windows and macOS (Node 22), including an `npm pack` +
  installed-binary smoke test.
- Real Compact toolchain 0.37.0 in CI on Ubuntu and macOS: `doctor --self-test`,
  compile, `stats`, pass/fail budget gates (exit 0 / exit 2), `readiness`
  (`READY`), `compare`, and a failing compile (`examples/broken.compact`)
  producing a structured diagnostic at `7:3` and `NOT_READY` with exit 1.
- Live probe against `midnightntwrk/proof-server:9.0.2` plus the public Preview
  node and indexer (3/3 endpoints healthy).

[1.1.0]: https://github.com/Ennyw/compact-lab-mcp/releases/tag/v1.1.0
[1.0.0]: https://github.com/Ennyw/compact-lab-mcp/releases/tag/v1.0.0
