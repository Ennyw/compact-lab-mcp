/**
 * Static MCP resources and prompt templates. These give agents a short,
 * always-available operating guide and reusable workflows without adding
 * another tool to the tool list.
 */

export const GUIDE_URI = "compact-lab://guide";
export const BUDGET_SCHEMA_URI = "compact-lab://zk-budget.schema.json";
export const LAST_COMPILE_URI = "compact-lab://last-compile";
export const LAST_COMPILE_DIAGNOSTICS_URI = "compact-lab://last-compile/diagnostics";

export const GUIDE_TEXT = `# Compact Lab guide

Compact Lab is the build-integrity and cost-guardrail layer for the Midnight
Compact dev loop. It runs the real Compact compiler, turns the output into
structured numbers, and answers whether a contract is ready to prove or deploy.

## Tools

- \`compile_contract\` — compile a .compact file with \`compact compile\`. Returns
  structured diagnostics (file/line/column), circuits with k and rows, and the
  full artifact stats. On Compact 0.37+ (which no longer prints k/rows),
  Compact Lab measures them with the toolchain's own \`zkir\` binary.
- \`circuit_stats\` — inspect a compiled output directory without modifying it:
  per-circuit prover/verifier/zkir/bzkir sizes, manifest hash checks (SHA-256,
  LFS pointers, missing/mismatch/unlisted files), stale-build detection,
  baseline deltas, cost gates (\`max_k\`, \`max_prover_bytes\`, \`fail_on_growth\`)
  and nite-zk \`zk-budget.json\` per-circuit \`maxK\` ceilings.
- \`readiness\` — one compound verdict (READY / NOT_READY) across compile,
  artifact integrity, staleness, cost gates, budgets and devnet health.
- \`compare_designs\` — compile two .compact designs in isolated temp dirs and
  report which is cheaper (k-first, then artifact bytes) with a verdict.
- \`compiler_info\` — which compiler will be used, its version, platform hints;
  with \`self_test: true\` it compiles a tiny probe and verifies its artifacts.
- \`devnet_status\` — probe node, indexer and proof server; reports chain,
  peers/sync state, block height and proof-server version with tokens redacted.

## Typical workflow

1. \`compile_contract({ source_path })\` — fix diagnostics until \`ok: true\`.
2. \`circuit_stats({ output_dir, source_path, budget_file })\` — inspect cost,
   integrity, staleness and gates.
3. \`readiness({ source_path, budget_file })\` — one verdict before proving or
   deploying.
4. \`compare_designs({ source_a, source_b })\` — before committing an alternative
   data model or circuit layout.

Paths may be absolute or relative to \`working_dir\`. A violated cost/budget gate
still returns the full stats with \`gate.ok: false\` / \`budgetGate.ok: false\`
and sets the MCP result \`isError: true\`. A gate also fails when it cannot be
checked, for example when k could not be measured or \`skip_zk\` left no prover keys.

Read \`compact-lab://last-compile\` to see the last compile's circuits and stats
again without recompiling, or \`compact-lab://last-compile/diagnostics\` for just
its errors and warnings.

## CLI

The same operations are subcommands:

\`\`\`
compact-lab-mcp compile <source> [options]
compact-lab-mcp stats <outputDir> [options]
compact-lab-mcp check <source|outDir> [options]
compact-lab-mcp compare <a.compact> <b.compact> [options]
compact-lab-mcp doctor [--self-test] [--json]
compact-lab-mcp devnet [options]
\`\`\`

Exit codes: 0 success, 1 failure, 2 cost/budget gate violation or usage error.

## Environment

- \`COMPACT_LAB_COMPILER\` — compiler executable or wrapper (.cmd/.mjs supported).
- \`COMPACT_LAB_COMPILER_KIND\` — \`compact\` (default) or \`compactc\`.
- \`COMPACT_LAB_WSL_DISTRO\` — WSL distro on Windows.
- \`COMPACT_LAB_ZKIR\` — explicit zkir/zkir-v3/zkir-v4 binary for k/rows.
- \`MIDNIGHT_NODE_URL\`, \`MIDNIGHT_INDEXER_URL\`, \`MIDNIGHT_PROOF_SERVER_URL\` —
  defaults for \`devnet_status\`.

## Example budget

\`\`\`json
{
  "toolchain": "0.37.x",
  "circuits": {
    "storeMessage": { "maxK": 6 }
  }
}
\`\`\`

Files written by \`nite-zk save\` work too. They list circuits per contract, so
pass the contract's source when the file covers more than one.

See the \`compact-lab://zk-budget.schema.json\` resource for the schema.`;

const CIRCUITS_SCHEMA = {
  type: "object",
  propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
  additionalProperties: {
    type: "object",
    properties: {
      maxK: {
        type: "integer",
        minimum: 0,
        maximum: 100,
        description: "Maximum allowed proving domain size (k) for this circuit.",
      },
      rows: { type: "number", description: "Recorded by nite-zk; not enforced." },
      capacity: { type: "number", description: "Recorded by nite-zk; not enforced." },
      relativeCost: { type: "number", description: "Recorded by nite-zk; not enforced." },
    },
    required: ["maxK"],
    additionalProperties: false,
  },
};

export const ZK_BUDGET_SCHEMA = JSON.stringify(
  {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "compact-lab://zk-budget.schema.json",
    title: "nite-zk zk-budget.json",
    description:
      "Per-circuit proving-domain ceilings compatible with @nite-framework/nite-zk-profiler. " +
      "Compact Lab also accepts a bare map of circuit name to maxK or { maxK }.",
    type: "object",
    properties: {
      tool: { type: "string", description: "Tool that wrote the budget, e.g. nite-zk-profiler 0.2.6." },
      toolchain: {
        type: "string",
        description: "Toolchain series the budget was written for, e.g. 0.37.x.",
      },
      generated: { type: "string", description: "When the budget was written." },
      source: { type: "string", description: "Contract a single-contract budget describes." },
      circuits: CIRCUITS_SCHEMA,
      contracts: {
        type: "object",
        description: "Ceilings per contract, keyed by source path relative to the budget file (nite-zk 0.2.0+).",
        additionalProperties: {
          type: "object",
          properties: { circuits: CIRCUITS_SCHEMA },
          required: ["circuits"],
          additionalProperties: false,
        },
      },
    },
    anyOf: [{ required: ["circuits"] }, { required: ["contracts"] }],
    additionalProperties: false,
  },
  null,
  2,
);

export interface AuditPromptArgs {
  source_path: string;
  working_dir?: string;
  budget_file?: string;
}

export function auditContractCostPrompt(args: AuditPromptArgs): string {
  const where = args.working_dir ? ` Use working_dir ${JSON.stringify(args.working_dir)}.` : "";
  const budget = args.budget_file
    ? ` Then enforce the budget file ${JSON.stringify(args.budget_file)}.`
    : "";
  return (
    `Audit the Compact contract cost and build health for ${JSON.stringify(args.source_path)}.${where}\n\n` +
    "1. Call compile_contract with that source_path. If it fails, summarise each diagnostic " +
    "(file:line:column, message, suggested fix) and stop.\n" +
    "2. Call circuit_stats with the returned output_dir and source_path set to the source. " +
    "Report per-circuit k, rows and prover/verifier sizes, plus manifest integrity and staleness." +
    budget +
    "\n3. Call readiness with source_path, check_devnet false, and any budget file, then give one " +
    "verdict with blockers and the single most valuable next action.\n\n" +
    "Do not claim costs that the tools did not return; say explicitly when k/rows are unknown."
  );
}

export interface ComparePromptArgs {
  design_a: string;
  design_b: string;
  working_dir?: string;
}

export function compareDesignsPrompt(args: ComparePromptArgs): string {
  const where = args.working_dir ? ` Use working_dir ${JSON.stringify(args.working_dir)}.` : "";
  return (
    `Compare the two Compact contract designs ${JSON.stringify(args.design_a)} (A) and ` +
    `${JSON.stringify(args.design_b)} (B) with compare_designs.${where}\n\n` +
    "Explain which design is cheaper and why, focusing on k changes first (each +1 doubles the " +
    "proving domain), then rows and artifact bytes. Mention added/removed circuits and any " +
    "warnings or compile failures. Finish with a recommendation and the trade-offs an engineer " +
    "should weigh before choosing."
  );
}

export interface PreflightPromptArgs {
  source_path: string;
  working_dir?: string;
  budget_file?: string;
  check_devnet?: string;
}

export function preflightPrompt(args: PreflightPromptArgs): string {
  const where = args.working_dir ? ` Use working_dir ${JSON.stringify(args.working_dir)}.` : "";
  const budget = args.budget_file ? ` Pass budget_file ${JSON.stringify(args.budget_file)}.` : "";
  const devnet = args.check_devnet === "false" ? " Set check_devnet to false." : "";
  return (
    `Run a pre-deploy preflight for ${JSON.stringify(args.source_path)} with the readiness tool.${where}` +
    `${budget}${devnet}\n\n` +
    "Report the READY/NOT_READY verdict, each check that failed or warned (compile, artifacts, " +
    "freshness, gate, budget, devnet), and the concrete command or edit that would clear each " +
    "blocker. Never say the contract is ready if readiness returned isError or NOT_READY."
  );
}
