# Contributing

Thanks for helping improve Compact Lab. This project is deliberately small: an
MCP server and CLI that run the real Compact toolchain and report structured,
verifiable results.

## Development setup

Requirements: Node.js 20+ (CI uses 22). A real Compact toolchain is optional for
development; the test suite uses `test/helpers/fake-compact.mjs` and
`test/helpers/fake-zkir.mjs`.

```bash
npm ci
npm run build
npm test          # builds, then runs node --test test/*.test.mjs
npm run pack:check
```

On Windows PowerShell, if `npm.ps1` is blocked, use `npm.cmd` (and clear stray
quotes from `PATH` if needed).

Real compiler checks (Linux/macOS or WSL):

```bash
compact update 0.38.0
node dist/index.js doctor --self-test
node dist/index.js compile examples/hello.compact --output-dir build/hello --compiler-version 0.38.0
node dist/index.js stats build/hello --source examples/hello.compact
node dist/index.js stats build/hello --source examples/hello.compact --budget examples/zk-budget.example.json
node dist/index.js check build/hello --source examples/hello.compact --no-devnet
node dist/index.js compile examples/broken.compact --output-dir build/broken # expected: exit 1 with diagnostics
```

## Ground rules

- **Failures are results, not crashes.** MCP tools return `isError: true` with
  structured content; the process never throws across the protocol. CLI exit
  codes stay `0` success, `1` failure, `2` cost/budget gate violation or usage
  error.
- **Never fake a measurement.** If `k`/`rows` cannot be measured, leave them
  absent. A gate or budget that needs them must fail, not pass with a note.
- **No shell interpolation for native commands.** Use argv arrays; quote WSL
  scripts safely.
- **Bounded I/O.** Keep timeouts and output caps on child processes and network
  probes.
- **Redact secrets.** Tokens embedded in URLs must never appear in output.
- **Update docs and the changelog** when a tool, input, output field or exit code
  changes. `SUPPORT.md` distinguishes verified claims from untested ones; keep it
  honest.

## Adding or changing a tool

1. Implement the operation in `src/tools/` (or a `src/lib/` helper).
2. Register it in `src/server.ts` with a clear description, zod input schema and
   MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`).
3. Add CLI support in `src/cli.ts` if it is useful in CI.
4. Add tests under `test/` for success, failure and edge cases.
5. Update `README.md`, `CHANGELOG.md` and, if a verification claim changes,
   `SUPPORT.md`.

## Versioning and release metadata

Three places must agree on the version and identity (a test enforces this):

- `package.json` (`version`, `mcpName`, `bin`, `files`)
- `src/version.ts` (`SERVER_VERSION`)
- `server.json` (`version`, `packages[0].version`, `name` must equal `mcpName`)

The MCP Registry limits `server.json` `description` to 100 characters.

## Pull requests

- Keep changes focused and include tests.
- Run `npm test` locally; CI also runs the real Compact 0.38.0 toolchain on Linux
  and macOS, a live proof-server/Preview probe, and an npm pack smoke test.
- Do not commit secrets, local absolute paths, `node_modules/`, `dist/` or
  compiled contract output.
- By contributing you agree your changes are licensed under the MIT License.
