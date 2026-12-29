# Compact Lab MCP

[![CI](https://github.com/Ennyw/compact-lab-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Ennyw/compact-lab-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

This project extends the Midnight Network with additional developer tooling.

An MCP server and CLI that gives AI coding agents **hands-on tools for the Midnight Compact dev loop** — not just answers about Compact, but the ability to compile contracts, parse diagnostics, measure and gate circuit cost, and check whether the local devnet is ready.

Most Midnight MCP servers are knowledge bases (docs, search, Q&A). Compact Lab is the workbench next to them: it runs the compiler, turns its output into structured, diffable numbers an agent can act on, and probes the node/indexer/proof-server stack before deploy or call work.

| Tool | What it does |
| --- | --- |
| `compile_contract` | Compiles a `.compact` file with the real Compact compiler, returns structured diagnostics (`file:line:column`), circuits with `k`/`rows`, and artifact stats. |
| `circuit_stats` | Inspects a compiled output directory: per-circuit prover/verifier/zkir/bzkir sizes, manifest integrity (size + SHA-256, LFS pointers, unlisted files), stale-build detection against the source, cost deltas against a baseline build, cost gates (`max_k`, `max_prover_bytes`, `fail_on_growth`) and nite-zk `zk-budget.json` per-circuit `maxK` ceilings. |
| `readiness` | One compound verdict for agents: compiles (or inspects) a contract, verifies artifacts, flags stale builds, enforces cost gates and budget ceilings, and probes the node/indexer/proof server. Returns `READY` / `NOT_READY` with per-check blockers. |
| `compare_designs` | Compiles two `.compact` designs (A and B) in isolated temp directories and says which is cheaper: per-circuit `k`/rows deltas (with approximate proving-work factor), artifact byte deltas, added/removed circuits, `A`, `B`, `equal` or `mixed` verdict. |
| `compiler_info` | Reports which compiler Compact Lab will use, its version, and install hints when none is available. With `self_test: true`, also compiles a tiny generated probe contract and verifies its artifacts end-to-end, producing a paste-able report. |
| `devnet_status` | Probes a Midnight node, indexer and proof server over HTTP and reports chain, peers/sync state, block height and proof server status/version, with URL tokens redacted. |

The same functionality is available as CLI subcommands (`compile`, `stats`, `check`, `compare`, `doctor`, `devnet`), handy for local checks and CI. `doctor --self-test` produces a paste-able report for bug reports; `check` is the one-command readiness gate (`exit 2` on cost/budget violation, `1` on other failures). See [STRATEGY.md](STRATEGY.md) for how Compact Lab complements Midnight Expert, nite-zk and midnight-cast, and [SUPPORT.md](SUPPORT.md) for the verified support matrix.

## Quick start

Requirements: Node.js 20+ and the Midnight Compact toolchain (`compact` CLI). The compiler has no native Windows build — see [Using it on Windows](#using-it-on-windows). Docker is only needed if you want to run the local Midnight devnet that `devnet_status` checks.

```bash
cd compact-lab-mcp
npm install
npm run build
npm test

# Print version / help
node dist/index.js --version

# Run as an MCP server (stdio transport)
node dist/index.js
```

Try it from the CLI against the bundled example (with the compiler installed):

```bash
node dist/index.js compile examples/hello.compact           # compile into examples/managed/hello
node dist/index.js stats examples/managed/hello             # inspect the artifacts
node dist/index.js check examples/hello.compact --no-devnet # compile + verify + gate: READY or NOT_READY
node dist/index.js stats examples/managed/hello --source examples/hello.compact --budget examples/zk-budget.example.json
node dist/index.js compare a.compact b.compact              # which design is cheaper?
node dist/index.js doctor --self-test                       # find compiler + run a real compile probe
node dist/index.js devnet                                   # probe the local devnet stack
```

### See what each proof costs

```bash
node dist/index.js compile examples/raffle.compact --output-dir raffle-build --skip-zk
node dist/index.js report raffle-build --out raffle.html
```

![The report for examples/raffle.compact: five glass boxes, the biggest for enterBonusRound, each filled to the rows it uses](docs/report.png)

A proof always covers a power of two rows, full or not, so you pay for the box and not for what's in it. The report draws every circuit at its true size, says how many rows to cut for a proof half as big, and lets you drag the row count to see where the next jump is. It says so when rows aren't what sets `k`, because then trimming them may not help. The page is one file that loads nothing from the internet.

`compare` compiles into temporary directories that are cleaned up afterwards; `check <source>` compiles into `<source dir>/managed/<name>` (or `--output-dir`); `stats` and `check <dir>` are read-only.

Output lands in `examples/managed/hello/` by default, matching the `managed/<contract>` layout used by Midnight tooling. The equivalent MCP call is:

```jsonc
// MCP tool call: compile_contract
{ "source_path": "examples/hello.compact" }
```

CLI exit codes: `0` success, `1` operation failed (compile error, missing compiler, missing directory, unhealthy devnet, `check` NOT READY without a gate violation), `2` usage error or a violated cost/budget gate in `stats` or `check`.

## Connecting an MCP client

Any stdio MCP client works. Example configuration (Claude Desktop, Claude Code, Cursor, etc.):

```json
{
  "mcpServers": {
    "compact-lab": {
      "command": "node",
      "args": ["C:/path/to/compact-lab-mcp/dist/index.js"],
      "env": {
        "COMPACT_LAB_COMPILER": "optional override, see below"
      }
    }
  }
}
```

With Claude Code you can also run:

```bash
claude mcp add compact-lab -- node /absolute/path/to/compact-lab-mcp/dist/index.js
```

`npx -y compact-lab-mcp` also works as the command (published on npm). For shared or team configs, pin an exact
version so upgrades are a deliberate change (replace `VERSION` with one from
[npm](https://www.npmjs.com/package/compact-lab-mcp?activeTab=versions)):

```json
{
  "mcpServers": {
    "compact-lab": { "command": "npx", "args": ["-y", "compact-lab-mcp@VERSION"] }
  }
}
```

`stdout` is reserved for JSON-RPC; all logging goes to `stderr`, so the server is safe to embed in any client.

### MCP resources and prompts

- **Resources:** `compact-lab://guide` (tools, workflow, CLI, environment and budget reference) and `compact-lab://zk-budget.schema.json` (JSON Schema for nite-zk budget files).
- **Last compile:** `compact-lab://last-compile` (circuits, `k`/`rows`, artifact stats and diagnostics) and `compact-lab://last-compile/diagnostics` (errors and warnings only). Both are JSON, live in memory for the current session, and cover `compile_contract` and `readiness` calls that compile.
- **Prompts:** `audit_contract_cost`, `compare_contract_designs`, and `preflight_contract` — reusable workflows that tell the agent which tools to call in which order and how to report the result.

## Tools

Every tool returns both human-readable text (`content[0].text`) and machine-readable `structuredContent`. A failed compile or invalid input is returned as a normal tool result with `isError: true` and a structured error — never as a protocol crash.

### `compile_contract`

Compiles a `.compact` source file.

| Input | Type | Notes |
| --- | --- | --- |
| `source_path` | string, required | Absolute, or relative to `working_dir`. Must be a `.compact` file. |
| `output_dir` | string, optional | Target directory. Defaults to `<source dir>/managed/<source basename>`. |
| `working_dir` | string, optional | Base for relative paths. Defaults to the server process cwd. |
| `skip_zk` | boolean, optional | Passes `--skip-zk`: generates JS/TS and ZKIR but skips proving/verifying keys. Faster typecheck loop. |
| `compiler_version` | string, optional | Passes `+<version>` to `compact compile` (e.g. `0.37.0`). Not supported for raw `compactc`. |
| `timeout_ms` | integer, optional | 1,000–600,000 ms; default 180,000. |

What comes back:

- **Diagnostics** parsed from both streams: `Exception: file.compact line 48 char 15:` blocks with their indented explanation, `file:line:col-col: error: message`, Windows drive-letter paths, generic `Error:`/`Warning:` lines. ANSI codes, UTF-16-ish NUL bytes, BOM and CRLF are normalised; duplicates across stdout/stderr are merged.
- **Circuits**: `name`, `k`, `rows` merged with the artifact view. `k`/`rows` come from compiler output (`circuit "name" (k=…, rows=…)`); when the compiler does not print them (Compact 0.37+), Compact Lab measures them with the `zkir` binary shipped in the same toolchain (`zkir mock-compile-many`).
- **Artifact stats** (same shape as `circuit_stats`) on success.
- **Compiler identity**: command, kind (`compact` / `compactc` / `wsl`), resolved version.
- **Raw output** when compilation fails, so the agent can always see the original transcript (capped and flagged when truncated).

Failure `errorCode` values: `invalid_input`, `source_not_found`, `compiler_not_found`, `compile_failed`, `timeout`, `cancelled`. A compile failure still includes all parsed diagnostics and any circuit announcements printed before the error.

### `circuit_stats`

Reads a directory produced by `compact compile` **without modifying it**.

| Input | Type | Notes |
| --- | --- | --- |
| `output_dir` | string, required | Directory containing `compiler/`, `contract/`, `keys/`, `zkir/`. |
| `baseline_dir` | string, optional | Second compiled output to diff against. |
| `source_path` | string, optional | `.compact` source file. Flags a stale build when the source is newer than every artifact (`stale: true` plus a warning). A missing source file is a warning, not a failure — artifact inspection still completes. |
| `budget_file` | string, optional | nite-zk style `zk-budget.json` with per-circuit `maxK` ceilings. Violations set `budgetGate.ok: false` and the tool result `isError: true`. |
| `max_k` | integer, optional | Cost gate: fail if any circuit's `k` exceeds this value. |
| `max_prover_bytes` | integer, optional | Cost gate: fail if total prover-key size exceeds this many bytes. |
| `fail_on_growth` | boolean, optional | Cost gate: fail if any shared circuit grew in `k`, `rows`, prover/verifier/zkir bytes or total circuit artifacts vs `baseline_dir`. A baseline is required. |
| `working_dir` | string, optional | Base for relative paths. |

It combines two sources of truth:

1. **`compiler/contract-info.json`** — circuit names, purity/proof flags, typed arguments, result types, compiler/language/runtime versions.
2. **`compiler/contract-manifest.json`** — expected path, size and SHA-256 for every generated file.

Each file on disk is hashed and classified as `ok`, `mismatch` (wrong size or hash), `missing` (listed in manifest, absent on disk), `lfs-pointer` (a Git LFS pointer stub instead of the real key), or `unlisted` (on disk but not in the manifest — possibly stale). Warnings summarise every problem and are duplicated in the text output.

Per circuit you get `artifacts.prover / verifier / zkir / bzkir` with byte sizes and statuses, plus totals for prover, verifier, ZKIR, BZIR, contract code, compiler metadata and disk usage.

If the manifest is absent, directories are scanned and sizes reported as `computed` with warnings. If `contract-info.json` is absent, the circuit list is derived from artifact filenames.

**k and rows:** `k` and `rows` are not stored in the compiled artifacts. Compact Lab gets them in two ways:

1. **From compiler output** (`circuit "name" (k=…, rows=…)`), cached in a per-user directory under the OS temp directory, keyed by the absolute output path. `circuit_stats` reads the cache back only if `contract-info.json`, `contract-manifest.json` and the `.zkir` files are byte-identical to when the cache entry was written.
2. **By measuring the `.zkir` files** with `zkir mock-compile-many` from the same Compact toolchain version (picked by the `.zkir` IR major version: `zkir` for IR 2, `zkir-v3` for IR 3, `zkir-v4` for IR 4). This is required for Compact 0.37+, whose `compact compile` prints only `Compiling N circuits:`. `compile_contract` does this automatically after a build; `circuit_stats` does it on demand for outputs built elsewhere (e.g. copied artifacts) when the toolchain is installed. Measurement failures are non-fatal: `k`/`rows` stay unknown (noted by gates/budgets) and the compile itself still succeeds.

**Baseline diff:** with `baseline_dir`, the result gains a `baseline` object listing added/removed/changed/unchanged circuits with deltas for `k`, `rows`, prover/verifier/zkir bytes, plus total deltas for prover/verifier/zkir/bzkir/contract bytes and disk usage. This is the raw material for "did my contract change make proving more expensive?" or a CI cost gate.

**Cost gates:** with any of `max_k`, `max_prover_bytes`, `fail_on_growth`, the result gains a `gate` object:

```json
{
  "ok": false,
  "thresholds": { "maxK": 11, "maxProverBytes": 3072, "failOnGrowth": true },
  "violations": [
    { "code": "growth", "circuit": "increment", "message": "circuit \"increment\": k grew 11 -> 12 (+1)" }
  ],
  "notes": []
}
```

Violation codes are `max-k`, `max-prover-bytes`, `growth` and `missing-baseline`, plus `unknown-k`, `missing-prover-keys` and `growth-unverified` when a threshold could not be checked. Only circuits present in both builds count as growth; `fail_on_growth` requires `baseline_dir`. **A gate never passes because something was not measured:** it fails if a circuit's `k` is unknown, or if `max_prover_bytes` is set on a build without prover keys (`--skip-zk`). Pure circuits produce no proof and are exempt. An added circuit is noted, not treated as growth. A failed gate still returns the full stats and `structuredContent.ok: true`, `gate.ok: false`; the MCP tool result sets `isError: true` and the CLI exits with code `2`. A passing gate prints e.g. `Cost gate: PASSED (max-k 11, max-prover-bytes 3.0 KB)`.

**nite-zk budget interop:** `budget_file` reads the same format as [`@nite-framework/nite-zk-profiler`](https://www.npmjs.com/package/@nite-framework/nite-zk-profiler):

```json
{
  "toolchain": "0.37.x",
  "circuits": {
    "increment": { "maxK": 11 },
    "reset": { "maxK": 8 }
  }
}
```

Files written by `nite-zk save` (0.2.0 and later) list circuits per contract, keyed by source path relative to the budget file:

```json
{
  "contracts": {
    "src/pool.compact": { "circuits": { "deposit": { "maxK": 14 } } },
    "src/mint.compact": { "circuits": { "mint": { "maxK": 11 } } }
  }
}
```

Compact Lab uses the entry for the contract you are checking, so pass its source (`source_path`, `source_file` for `readiness` on existing artifacts, or `--source` on the CLI). Without a source, a budget with one contract is used with a note, and a budget with several is an error. A source the budget does not list is also an error, so a contract is never checked against another contract's ceilings.

A bare `{ "<circuit>": { "maxK": N } }` (or `{ "<circuit>": N }`) map is also accepted. Result shape: `budgetGate: { ok, budget, toolchain, declared, violations, notes }`. Unlike a binary pass/fail, it also tells the agent what could be checked: circuits declared in the budget but absent from the contract (stale entries) and contract circuits not declared in the budget (not enforced). A declared circuit whose `k` could not be measured is a violation with `actualK: null`. A violation makes the tool result `isError: true` and CLI exit `2`; a malformed or unreadable budget is a normal failure (`ok: false`).

**Staleness:** with `source_path`, the result gains `sourcePath` and `stale` (`true` when any artifact is older than the source or no artifact is readable). Staleness is a warning, not a gate failure — use `readiness` if you want it to block.

### `readiness`

The compound "can I prove/deploy this right now?" tool. Inputs: `source_path` (compile first) or `output_dir` (inspect existing), plus `working_dir`, `source_file` (artifact mode only: source used for the staleness check), `skip_zk`, `compiler_version` and `compile_timeout_ms` (source mode only), `baseline_dir`, `budget_file`, `max_k`, `max_prover_bytes`, `fail_on_growth`, and devnet options (`check_devnet`, default `true`; `node_url`, `indexer_url`, `proof_server_url`, `devnet_timeout_ms`).

Checks, in order:

| Check id | Blocking? | Fails when |
| --- | --- | --- |
| `compile` | yes | Compilation fails (only when `source_path` was given). Diagnostics are included in the check details. |
| `artifacts` | yes | No `compiler/contract-manifest.json`, or any file is mismatched/missing/an LFS pointer. Unlisted files remain warnings. |
| `freshness` | yes | Artifact mode only, when `source_file` is supplied and artifacts are older than the source, or the source cannot be read. Omitted in source mode (a fresh compile is always current). |
| `costGate` | yes | Any threshold in `max_k`, `max_prover_bytes`, `fail_on_growth` is violated or cannot be checked, or a baseline is missing. |
| `budget` | yes | Any `budget_file` `maxK` ceiling is exceeded or cannot be checked. |
| `devnet` | yes | Any probed endpoint is unreachable or unhealthy (skipped with `check_devnet: false`). |

The result is `{ ok, verdict: "READY" | "NOT_READY", summary, checks[], blockers[], warnings[] }` plus the underlying `stats`, `baseline`, `gate`, `budgetGate`, `devnet` and `compile` objects when available. Any blocking failure sets `isError: true`; the CLI exits `2` when a cost/budget gate failed and `1` otherwise.

### `compare_designs`

Compiles two `.compact` files (`source_a`, `source_b`) independently in fresh temp directories and answers "which design is cheaper?". Inputs: `source_a`, `source_b`, optional `working_dir`, `skip_zk`, `compiler_version`, `timeout_ms`.

The verdict is decided in this order:

1. **k first** — `k` is the dominant cost driver (each +1 doubles the proving domain, reported as e.g. `about 2x more prover work`).
2. **Total circuit artifact bytes** when `k` is unchanged.
3. **Rows** are reported but do not decide the verdict on their own.
4. Added/removed circuits count as costlier/cheaper. Results are `cheaper: "a" | "b" | "equal" | "mixed"` with per-circuit `reasons` and total byte deltas. `delta` is oriented A → B, so `before` is design A and `after` is design B.

A compile failure on either side returns `ok: false`, `errorCode: "compile_failed_a" | "compile_failed_b"`, both sides' diagnostics and `isError: true`.

### `devnet_status`

Read-only HTTP probes for a Midnight network stack. No Docker or Midnight SDK dependency — it answers "is the stack up and what is it serving?" before deploy/call work.

| Input | Type | Notes |
| --- | --- | --- |
| `node_url` | string, optional | Node JSON-RPC URL (http/https). Default `MIDNIGHT_NODE_URL` or `http://localhost:9944`. |
| `indexer_url` | string, optional | Indexer GraphQL URL. Default `MIDNIGHT_INDEXER_URL` or `http://localhost:8088/api/v4/graphql`. |
| `proof_server_url` | string, optional | Proof server base URL. Default `MIDNIGHT_PROOF_SERVER_URL` or `http://localhost:6300`. |
| `timeout_ms` | integer, optional | Per-request timeout, 250–30000 ms (default 2500). |

What each probe does:

- **Node** — JSON-RPC `system_chain` (required) and `system_health` (optional). Reports the chain name, peer count and sync flag. A reachable node that returns an RPC error or non-JSON response is reported `unhealthy`, not silently treated as up.
- **Indexer** — GraphQL `{ block { height } }`, reporting the latest block height, HTTP errors and GraphQL error messages.
- **Proof server** — `GET /health` (falls back to `/ready` only if `/health` is missing), requires a JSON `status` of `ok`/`ready`/`healthy`, then reads `/version` when ready.

For each endpoint the result has `name`, redacted `url`, `reachable` (some HTTP server answered), `healthy` (answered as the right service should), `statusCode`, `latencyMs`, `detail` or `error`. Top level has `ok` (all three healthy), optional `chain`, `blockHeight`, `proofServerVersion`, and a `hint` with local-devnet startup instructions or environment overrides when not healthy.

URL credentials and token-like query values (`project_id`, `token`, `apikey`, `api_key`, `access_token`, `key`) are masked as `***` in all output — including invalid-URL errors. Invalid inputs (non-http(s) URL, bad timeout) return an MCP `isError: true` failure; a reachable-but-unhealthy or refused stack is a successful probe result with `ok: false` (CLI exit `1`).

Example text output against a local stack:

```text
Devnet: READY (3/3 endpoints healthy)
Chain: Midnight Local Test, block height 42
  node          ok        (12 ms, HTTP 200)  http://localhost:9944 — chain "Midnight Local Test", peers=3, syncing=no
  indexer       ok        (8 ms, HTTP 200)  http://localhost:8088/api/v4/graphql — block height 42
  proof-server  ok        (5 ms, HTTP 200)  http://localhost:6300 — status=ok, version 9.0.2
```

A not-ready stack prints `Devnet: NOT READY (0/3 endpoints healthy)`, per-endpoint `unreachable`/`unhealthy` reasons and a hint. To start a local network (Docker required), run an example's `npm run env:up` from [midnight-examples](https://github.com/midnightntwrk/midnight-examples) (e.g. `cd examples/hello-world && npm run env:up`), or start just the proof server with `docker run -p 6300:6300 midnightntwrk/proof-server:9.0.2`; point the tool at other networks with URLs or the `MIDNIGHT_*` environment variables. (`midnight-local-dev` is archived as of October 2026.)

Public networks:

- **Preview** is token-free: node `https://rpc.preview.midnight.network`, indexer `https://indexer.preview.midnight.network/api/v4/graphql`.
- **Preprod / Mainnet** are served by Blockfrost: use the Blockfrost node RPC and `/api/v0` indexer URLs with `?project_id=<token>` on both (the token is redacted in output). See [Networks and environments](https://docs.midnight.network/guides/networks-and-environments) for current endpoints.
- The proof server is always local (`http://localhost:6300`), even when the node and indexer are public. This is why an otherwise healthy Preview probe reports only `proof-server` as unhealthy when no local proof server is running, and the hint says so.

Live check against Preview (node + indexer, no proof server running) returned `Chain: Midnight Preview`, current block height, peer count/sync state for the node, and `Devnet: NOT READY (2/3 endpoints healthy)` with only the proof server unreachable.

### `compiler_info` and `doctor --self-test`

No required inputs. Returns platform, Node version, the resolved compiler (or `available: false`), which locations were checked, Windows-specific notes (`compact.exe` collision, WSL probe result), relevant environment variables, and an install hint when nothing is found.

Optional `self_test` boolean: with `self_test: true` (CLI: `doctor --self-test`), it compiles a tiny generated contract (`pragma language_version >= 0.20`, one `storeMessage` circuit) with `--skip-zk` and verifies its artifacts, then returns `selfTest: { ok, compiler, probe, report, ... }`. The report is plain text designed for pasting into bug reports and CI logs and always ends with `result: PASS` or `result: FAIL`. On a machine with no compiler it fails cleanly with the Windows/WSL hint rather than throwing. CLI exit code: `0` when compiler + probe pass, `1` otherwise.

## How the compiler is found

Resolution order:

| Platform | Order |
| --- | --- |
| Linux / macOS | `compact` on `PATH`, then `compactc` on `PATH`. |
| Windows | `compact.cmd` / `compact.exe` / `compact.bat` on `PATH` (skipping `C:\Windows\System32\compact.exe`), then `compactc.cmd` / `compactc.exe` / `compactc.bat`, then WSL (`wsl.exe -l -q` must report at least one distro, and compilation runs `compact compile` inside WSL). |
| Any | `COMPACT_LAB_COMPILER` overrides auto-detection completely. |

### Environment variables

| Variable | Purpose |
| --- | --- |
| `COMPACT_LAB_COMPILER` | Path (or PATH command) of a compiler executable. If set but invalid, Compact Lab fails with a clear message instead of silently falling back. `.js` / `.mjs` / `.cjs` files are run with the current Node binary, which makes wrapper scripts easy. |
| `COMPACT_LAB_COMPILER_KIND` | `compact` (default) or `compactc` for the `COMPACT_LAB_COMPILER` target. Determines whether `compile` / `+version` arguments are added. |
| `COMPACT_LAB_WSL_DISTRO` | Windows only: distro passed to `wsl.exe -d` instead of the default. |
| `COMPACT_LAB_ZKIR` | Optional explicit path to the `zkir`/`zkir-v3`/`zkir-v4` binary used to measure `k`/`rows`. By default Compact Lab searches the compiler's own directory, then the installed toolchain directories (`$COMPACT_DIRECTORY`, `~/.compact/versions/<version>/…`, `~/.local/share/compact/…`), then `PATH` (or the same locations inside WSL when the compiler is a WSL compiler). |
| `MIDNIGHT_NODE_URL` | Default node JSON-RPC URL for `devnet_status` / `devnet`. |
| `MIDNIGHT_INDEXER_URL` | Default indexer GraphQL URL for `devnet_status` / `devnet`. |
| `MIDNIGHT_PROOF_SERVER_URL` | Default proof server URL for `devnet_status` / `devnet`. |

### Using it on Windows

The Midnight Compact compiler is currently shipped for Linux and macOS only. On Windows there is also a name collision: `compact.exe` in `System32` is a built-in NTFS compression tool. Compact Lab detects that collision, ignores the built-in executable, and never runs it as a compiler.

Two working setups on Windows:

1. **WSL2 (automatic).** Install a WSL2 distro, then install the Compact toolchain inside it (`https://docs.midnight.network/getting-started/installation`). Compact Lab translates Windows paths with `wslpath` (with a `/mnt/<drive>` fallback) and invokes `wsl.exe --exec bash -lc "compact compile …"`. If WSL is missing or has no distro, Compact Lab reports that clearly rather than claiming a compiler exists. Note that WSL's inbox `wsl.exe` sometimes prints its full help text and exits 1 for `-l -q`; that output is never mistaken for a distro list.
2. **Remote/container wrapper.** Put any executable wrapper on `COMPACT_LAB_COMPILER` that accepts `compile <source> <output>` (e.g. a script that forwards to a Linux container or machine). `.cmd` shims are supported and run through `cmd.exe` with full argument quoting, including paths with spaces and `&`.

## Example output

Text returned by `compile_contract` (paths shortened; produced with the test double used in the test suite, so the numbers are illustrative):

```text
Compilation: ok (0.32s)
Source: C:\work\contract\hello.compact
Compiler: compiler 0.37.0, language 0.29.0, runtime 0.22.0, manifest v1
Output: C:\work\contract\managed\hello
Circuits (2):
  increment(amount: Uint<65535>)  k=11  rows=1200  prover 2.0 KB  verifier 512 B  zkir 300 B  bzkir 80 B
  reset                           k=8  rows=200  prover 1.0 KB  verifier 256 B  zkir 120 B  bzkir 40 B
Totals: prover 3.0 KB, verifier 768 B, bzkir 120 B, zkir 420 B, contract 604 B; 12 files, 5.7 KB on disk
Integrity: manifest 12 ok, 0 mismatched, 0 missing, 0 LFS pointers
```

`circuit_stats` with `baseline_dir` appends:

```text
Baseline: C:\work\out\base
  increment: changed; k 11 -> 12 (+1); rows 1200 -> 1500 (+300); prover 2.0 KB -> 4.0 KB (+2.0 KB); zkir 300 B -> 450 B (+150 B)
  reset: unchanged
Totals delta: prover +2.0 KB, zkir +150 B, bzkir +10 B, disk +2.2 KB
```

A compiler diagnostic looks like:

```text
Compilation failed (exit code 255, 0.45s)
Source: C:\work\contract\bad.compact
Output: C:\work\contract\managed\bad
Error: Compilation failed with exit code 255
Diagnostics (1 error):
  error: bad.compact:7:15: potential witness-value disclosure must be declared but is not:
    witness value potentially disclosed:
      the value of parameter amount of exported circuit revealBid at line 3 char 26
    nature of the disclosure:
      ledger operation might disclose the witness value
Raw compiler output:
[stderr]
Compiling 2 circuits:
Exception: bad.compact line 7 char 15:
  potential witness-value disclosure must be declared but is not:
    ...
```

## Project layout

```text
src/
  index.ts              CLI/MCP entry (shebang, stdio server when run with no args)
  cli.ts                CLI subcommands (compile, stats, check, compare, doctor, devnet) and exit codes
  server.ts             McpServer wiring, tool schemas, annotations, resources and prompts
  surface.ts            MCP resource texts (guide, budget schema) and prompt templates
  version.ts            Server name/version constants
  lib/
    run.ts              cross-platform process spawning (.mjs/.cmd shims), timeouts, output capture
    compiler.ts         compiler discovery (PATH / env override / WSL), version, compile command planning
    diagnostics.ts      compiler stdout/stderr parser (circuits + structured diagnostics)
    cache.ts            per-user k/rows cache under the OS temp directory
    stats.ts            artifact inspection, manifest integrity, staleness, baseline delta computation
    gate.ts             pure cost-gate evaluation (max k, max prover bytes, growth)
    budget.ts           nite-zk zk-budget.json parsing and per-circuit maxK enforcement
    devnet.ts           HTTP probes for node/indexer/proof server + URL token redaction
    format.ts           human-readable text formatters
  tools/
    compile.ts          compile_contract orchestration
    stats.ts            circuit_stats orchestration (including cost gate + budget interop)
    readiness.ts        readiness compound check (compile/artifacts/freshness/gates/budget/devnet)
    compare.ts          compare_designs (A/B compile comparison and verdict)
    selftest.ts         compiler self-test (tiny generated probe compile + paste-able report)
    compiler-info.ts    compiler_info (including self_test)
    devnet.ts           devnet_status
test/
  helpers/fake-compact.mjs   test double mimicking compiler stdout, exit codes and artifact layout
  helpers/fake-zkir.mjs      test double for the toolchain's zkir measurement binary
  helpers/env.mjs            temp dirs, fake-compiler env, subprocess log helpers
  *.test.mjs                 node:test suites (unit, tool, CLI, MCP, packaging, stdio end-to-end)
examples/hello.compact      minimal valid contract
examples/broken.compact     intentionally invalid contract for failure-path verification
examples/counter.compact    simple counter contract (increment / reset)
examples/vote.compact       simple voting contract (tally a choice)
examples/zk-budget.example.json
.github/workflows/ci.yml    cross-platform tests + real toolchain (Linux/macOS) + live proof server
.github/workflows/release.yml  tagged releases to npm with provenance
server.json                 MCP Registry manifest
CHANGELOG.md  CONTRIBUTING.md  RELEASING.md  SECURITY.md
CI.md  STRATEGY.md  SUPPORT.md
```

## Example contracts

`examples/counter.compact` and `examples/vote.compact` are small, realistic Compact
contracts beyond `hello.compact`:

| Contract | Circuits | What it does |
| --- | --- | --- |
| `counter.compact` | `increment`, `reset` | A counter with `increment(amount)` and `reset()` circuits |
| `vote.compact` | `vote` | A single-choice vote with `vote(choice)` circuit |

Expected `k`/`rows` under Compact 0.37 are measured by CI with the real Compact toolchain
(the toolchain's `zkir` binary, since Compact 0.37 omits per-circuit metrics from
`compact compile` output). They are not hardcoded here; `hello.compact` measured
`k=6`, `rows=36` on the real 0.37 toolchain in CI. Both new contracts are compiled in
`test/examples.test.mjs` against the fake compiler to verify they produce valid circuits,
and are candidates for the real-toolchain CI job so their `k`/`rows` are tracked as the
toolchain evolves.

Design notes:

- **No shell interpolation for native compilers.** Executables are spawned directly as argv arrays; WSL commands are POSIX single-quoted. `.cmd`/`.bat` shims are normalized through `cmd.exe /d /s /c`.
- **Bounded.** Compilation has a timeout (stops the compiler and everything it started, then reports `timeout`; cancelling the MCP request does the same) and output capture is capped at 4 MB per stream. `structuredContent.rawOutput` is capped at 20,000 characters with a `rawOutputTruncated` flag.
- **Side-effect free inspection.** `circuit_stats` only reads; its cache and the copy that `zkir` measures live in the OS temp dir, not in the compiled output.

## Testing and current verification status

```bash
npm test   # builds, then runs node --test test/*.test.mjs
```

Every pull request runs the tests plus real compiles with Compact 0.37.0 and 0.38.0 on Linux, and with 0.38.0 on macOS and on Windows through WSL2 ([CI runs](https://github.com/Ennyw/compact-lab-mcp/actions/workflows/ci.yml)). The numbers below come from the first full run (run [`50019105455`](https://github.com/Ennyw/compact-lab-mcp/actions/runs/50019105455), December 2026):

- **Tests on Ubuntu, Windows and macOS (Node 22):** all 67 tests passed on each OS (the packaging and resource/prompt surface tests run everywhere). The first run caught a real macOS bug (temp dirs reported as `/var/…` while the CLI realpaths to `/private/var/…`), now fixed in the test helper. The test job also builds the npm tarball, installs it and runs the installed `compact-lab-mcp` binary.
- **Real Compact toolchain 0.37.0 on Ubuntu and macOS:** `doctor --self-test` passed on both (real compile probe, manifest verified); a real compile of `examples/hello.compact` produced `storeMessage` with **`k=6`, `rows=36`**; `stats` read the same values back from the compile cache with 8/8 manifest files ok, `stale: false` and no warnings; `zk-budget.json` gates passed with exit 0 for `maxK: 6` and failed with exit 2 for `maxK: 5` (`circuit "storeMessage": k=6 exceeds budget maxK 5`); `check --no-devnet` returned `READY`; `compare` ran cleanly and returned `equal`.
- **Real failing compile:** `examples/broken.compact` returns exit code 1 with a structured diagnostic (`broken.compact:7:3: mismatch between actual return type Boolean and declared return type Field of circuit`, raw compiler output preserved), and `check` reports `NOT_READY` with exit 1 on both Ubuntu and macOS.
- **Live devnet probe (Linux):** with the `midnightntwrk/proof-server:9.0.2` Docker image running, `devnet` reported 3/3 healthy endpoints — Preview node (`Midnight Preview`, 14 peers, not syncing), Preview indexer (block height 579134 at probe time) and local proof server (`status=ok, version 9.0.2`).

The first real run found two genuine drift points that the test double had hidden, both now fixed: Compact 0.37 no longer prints per-circuit `k`/`rows` during `compact compile` (earlier compiler versions did), so Compact Lab now measures them with the toolchain's own `zkir` binary as described above; and the proof-server Docker image name was missing its trailing `k` (`midnightntwrk/proof-server`). A second CI pass added `compiler_version` forwarding to `readiness`/`check` so the failing-compile check could select the real toolchain.

The test suite covers: diagnostics parsing (real Compact output shapes, ANSI/CRLF/UTF-16-ish normalisation, deduplication), compiler resolution (env override, raw `compactc`, WSL command planning, WSL probe quirks), Windows `.cmd` shim execution with spaces and `&` in paths, timeouts and cancellation that stop the whole process tree, the full `compile_contract` → `circuit_stats` flow, `zkir` measurement (report parsing, compiler without `k`/`rows` lines, truncated/failed reports, cache hit and fallback from `circuit_stats`), missing/tampered/LFS/unlisted artifact detection, manifest-less and contract-info-less fallbacks, baseline deltas, u64 `maxval` preservation in contract types, cost gates (thresholds, unknown `k`, missing prover keys, growth/shrink, additions/removals, baseline requirement), stale-build detection, nite-zk `zk-budget.json` parsing/enforcement (including the per-contract layout, stale/undeclared/unknown-`k` notes and malformed budgets), `compare_designs` (equal/changed/failed sides and diagnostics), `readiness` (READY/NOT_READY across compile, integrity, stale, cost gates, budget and devnet), the compiler self-test probe, the CLI (help, exit codes, compile/stats/check/compare/doctor/devnet flags, usage errors), `devnet_status` against local mock HTTP stacks (healthy, refused, reachable-but-unhealthy, GraphQL errors, `/ready` fallback, timeouts, URL validation and token redaction, environment defaults, endpoint-specific hints), the MCP protocol layer (`tools/list`, `tools/call`, structured + text content, `isError` results), MCP resources and prompts (`compact-lab://guide`, budget schema, last compile, workflow prompts, argument validation), package/registry metadata agreement, and a real stdio child-process session.

**Real artifacts checked:** `circuit_stats` was also run against the real compiled `leaderboard` output from `midnightntwrk/midnight-examples` (compiler 0.37.0, language 0.29.0, runtime 0.22.0): all 12 manifest files matched their sizes and SHA-256 hashes, three circuits were reported (including the pure, proof-less `ownerCommitment` with no key files), and 21.51 MB of prover keys were summed correctly. That run caught a real bug — plain `JSON.parse` rounded u64 `maxval: 18446744073709551615` to `18446744073709552000` — which is now fixed by preserving unsafe integer tokens and covered by a regression test.

**Remaining honest limitations:** Windows compilation is verified on one WSL2 distro (Ubuntu 24.04). `devnet_status` is verified live against public Preview and a real local proof server, not yet against a full `midnight-examples` compose devnet or Preprod/Mainnet with a Blockfrost key. `deploy_contract`/`call_circuit` are not implemented.

## Roadmap

Compact Lab is the base layer; natural next tools on the same server:

- **Real-toolchain verification in CI** — done: `.github/workflows/ci.yml` runs the test suite on Ubuntu, Windows and macOS plus `doctor --self-test`, `compile`, `stats`, budget gates, `check`, `compare` and a deliberately failing compile against the real Compact 0.37.0 toolchain on Ubuntu and macOS, and a live proof-server probe on Ubuntu. A WSL2 job compiles with the real compiler on Windows.
- `deploy_contract` / `call_circuit` — drive a local Midnight devnet from the agent and report addresses, transaction ids and decoded errors (wallet/proof-server flow; `devnet_status` is the readiness check that comes first).
- Witness/ledger inspection and cost suggestions (e.g. why a circuit's `k`/rows jumped, with per-circuit baseline trends).
- A hosted demo and a full `midnight-examples` compose-devnet CI job once verified against the real toolchain.

## License

MIT — see [LICENSE](LICENSE).
