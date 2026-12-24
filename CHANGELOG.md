# Changelog

All notable changes to Compact Lab MCP are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.1] — 2026-12-23

### Fixed

- `zk-budget.json` files written by `nite-zk save` 0.2.0 and later, which list
  circuits per contract under `contracts`, are now read by `circuit_stats`,
  `readiness`, `stats` and `check`. 1.0.0 rejected them with "does not declare
  any circuit ceilings". The entry is chosen by the contract's source path; a
  source the budget does not list, or a budget covering several contracts with
  no source given, is an error.
- The `compact-lab://zk-budget.schema.json` resource accepts the same files.

### Changed

- The release workflow checks that the pushed tag matches the `package.json`
  version, and skips `npm publish` when that version is already on npm.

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

[1.0.1]: https://github.com/Ennyw/compact-lab-mcp/releases/tag/v1.0.1
[1.0.0]: https://github.com/Ennyw/compact-lab-mcp/releases/tag/v1.0.0
