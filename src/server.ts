import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";
import {
  auditContractCostPrompt,
  BUDGET_SCHEMA_URI,
  compareDesignsPrompt,
  GUIDE_TEXT,
  LAST_COMPILE_DIAGNOSTICS_URI,
  LAST_COMPILE_URI,
  GUIDE_URI,
  preflightPrompt,
  ZK_BUDGET_SCHEMA,
} from "./surface.js";
import { compileContract, compileContractInputSchema, formatCompileResultText, type CompileContractInput, type CompileStructuredResult } from "./tools/compile.js";
import { circuitStatsInputSchema, getCircuitStats, type CircuitStatsInput } from "./tools/stats.js";
import { compilerInfoInputSchema, getCompilerInfo, type CompilerInfoInput } from "./tools/compiler-info.js";
import { devnetStatusInputSchema, getDevnetStatus, type DevnetStatusInput } from "./tools/devnet.js";
import { getReadiness, readinessInputSchema, type ReadinessInput } from "./tools/readiness.js";
import { compareDesigns, compareDesignsInputSchema, type CompareDesignsInput } from "./tools/compare.js";

export { SERVER_NAME, SERVER_VERSION };

const NO_COMPILE_YET = "Nothing has been compiled in this session yet. Call compile_contract first.";

function asStructured<T extends object>(value: T): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export function createCompactLabServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Compact Lab gives agents hands-on tools for Midnight Compact contracts: compile source with the " +
        "Compact compiler, parse diagnostics, inspect/diff compiled circuit artifacts (k, rows, proving-key and " +
        "zkir sizes) with manifest integrity + staleness checks, enforce cost gates and nite-zk zk-budget.json " +
        "ceilings, compare two contract designs, answer whether a contract is actually ready to prove/deploy " +
        "(`readiness`), check the compiler setup (optionally with a real compile self-test), and probe the " +
        "Midnight devnet (node, indexer, proof server). On Compact 0.37+, where the compiler no longer prints " +
        "k/rows, they are measured with the toolchain's zkir binary. Paths may be absolute or relative to " +
        "working_dir. Read the compact-lab://guide resource for the recommended workflow and reusable prompts.",
    },
  );

  // Kept in memory for this session only, so it never outlives the client.
  let lastCompile: { finishedAt: string; result: CompileStructuredResult } | undefined;
  const rememberCompile = (result: CompileStructuredResult | undefined): void => {
    if (result === undefined || result.errorCode === "cancelled") return;
    lastCompile = { finishedAt: new Date().toISOString(), result };
  };

  server.registerTool(
    "compile_contract",
    {
      title: "Compile Compact contract",
      description:
        "Compile a .compact source file with the Midnight Compact compiler (`compact compile`). " +
        "Returns structured diagnostics with file/line/column, circuits with k and rows, and artifact stats. " +
        "On Windows, automatically runs through WSL when a distro is installed; " +
        "the native Windows compact.exe is ignored. Use skip_zk=true for a faster typecheck without proving keys.",
      inputSchema: compileContractInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, { signal }) => {
      const result = await compileContract(args as CompileContractInput, { signal });
      rememberCompile(result);
      const text = formatCompileResultText(result);
      return {
        content: [{ type: "text", text }],
        structuredContent: asStructured(result),
        ...(result.ok ? {} : { isError: true }),
      };
    },
  );

  server.registerTool(
    "circuit_stats",
    {
      title: "Inspect compiled circuit stats",
      description:
        "Inspect a directory produced by `compact compile`: lists circuits from contract-info.json with " +
        "per-circuit prover/verifier/zkir/bzkir sizes, k/rows (from a Compact Lab compile cache or measured from " +
        "the .zkir files with the installed toolchain's zkir binary), and verifies files against " +
        "contract-manifest.json (size + SHA-256). Provide baseline_dir to compute cost deltas " +
        "between two compiled outputs (e.g. before/after a contract change). Optional source_path flags stale builds " +
        "(source newer than artifacts). Optional cost gate thresholds (max_k, max_prover_bytes, fail_on_growth) and " +
        "nite-zk compatible budget_file (per-circuit maxK ceilings) return gate verdicts; a violated gate still returns " +
        "the stats but sets gate.ok=false / budgetGate.ok=false and the tool result isError=true.",
      inputSchema: circuitStatsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, { signal }) => {
      const outcome = await getCircuitStats(args as CircuitStatsInput, { signal });
      return {
        content: [{ type: "text", text: outcome.text }],
        structuredContent: asStructured(outcome.result),
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "readiness",
    {
      title: "Check whether a contract is ready to prove/deploy",
      description:
        "One compound verdict for agents: is this Compact contract actually ready? Optionally compiles source_path " +
        "first, then checks artifact integrity (manifest sizes + SHA-256, LFS pointers), staleness, cost gates " +
        "(max_k, max_prover_bytes, fail_on_growth) and nite-zk budget_file ceilings, and probes the node/indexer/proof " +
        "server (on by default; set check_devnet=false to skip). Returns verdict READY/NOT_READY with per-check " +
        "blockers and warnings; isError=true when NOT READY.",
      inputSchema: readinessInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, { signal }) => {
      const outcome = await getReadiness(args as ReadinessInput, { signal });
      if ("compile" in outcome.result) rememberCompile(outcome.result.compile);
      return {
        content: [{ type: "text", text: outcome.text }],
        structuredContent: asStructured(outcome.result),
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare two Compact contract designs",
      description:
        "Compile two .compact source files independently (in temporary directories) and report which design is " +
        "cheaper: per-circuit k/rows changes (k dominates proving cost), artifact byte deltas, added/removed circuits, " +
        "and a verdict (A, B, equal or mixed). Use it to decide between data-model or circuit alternatives before " +
        "committing. A compile failure in either design returns isError=true with structured diagnostics.",
      inputSchema: compareDesignsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, { signal }) => {
      const outcome = await compareDesigns(args as CompareDesignsInput, { signal });
      return {
        content: [{ type: "text", text: outcome.text }],
        structuredContent: asStructured(outcome.result),
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "compiler_info",
    {
      title: "Check Compact compiler environment",
      description:
        "Report which Compact compiler Compact Lab will use (native compact/compactc, COMPACT_LAB_COMPILER " +
        "override, or WSL on Windows), its version, and environment hints when no compiler is available. " +
        "Set self_test=true to also compile a tiny generated probe contract and verify its artifacts end-to-end " +
        "(returns selfTest.ok and a paste-able report).",
      inputSchema: compilerInfoInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const { result, text } = await getCompilerInfo((args ?? {}) as CompilerInfoInput);
      return {
        content: [{ type: "text", text }],
        structuredContent: asStructured(result),
      };
    },
  );

  server.registerTool(
    "devnet_status",
    {
      title: "Probe Midnight devnet endpoints",
      description:
        "Check whether a Midnight node, indexer and proof server are up and healthy. Defaults to the local " +
        "devnet (node http://localhost:9944, indexer http://localhost:8088/api/v4/graphql, proof server " +
        "http://localhost:6300) or MIDNIGHT_NODE_URL / MIDNIGHT_INDEXER_URL / MIDNIGHT_PROOF_SERVER_URL. " +
        "Reports chain name, peers/sync state, indexer block height and proof server status/version; " +
        "tokens in URLs are redacted. Read-only network probes with a per-request timeout.",
      inputSchema: devnetStatusInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const outcome = await getDevnetStatus(args as DevnetStatusInput);
      return {
        content: [{ type: "text", text: outcome.text }],
        structuredContent: asStructured(outcome.result),
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  );

  server.registerResource(
    "guide",
    GUIDE_URI,
    {
      title: "Compact Lab guide",
      description: "Operating guide: tools, typical workflow, CLI commands, environment variables and budget format.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: GUIDE_TEXT }],
    }),
  );

  server.registerResource(
    "zk-budget-schema",
    BUDGET_SCHEMA_URI,
    {
      title: "nite-zk zk-budget.json schema",
      description: "JSON Schema for the nite-zk compatible per-circuit maxK budget file.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: ZK_BUDGET_SCHEMA }],
    }),
  );

  server.registerResource(
    "last-compile",
    LAST_COMPILE_URI,
    {
      title: "Last compile",
      description:
        "Full result of the last compile_contract (or compiling readiness) call in this session: circuits, k/rows, " +
        "artifact stats and diagnostics.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            lastCompile ? { compiled: true, ...lastCompile } : { compiled: false, message: NO_COMPILE_YET },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerResource(
    "last-compile-diagnostics",
    LAST_COMPILE_DIAGNOSTICS_URI,
    {
      title: "Last compile diagnostics",
      description: "Errors and warnings from the last compile in this session, with file, line and column.",
      mimeType: "application/json",
    },
    async (uri) => {
      const result = lastCompile?.result;
      const body =
        lastCompile && result
          ? {
              compiled: true,
              finishedAt: lastCompile.finishedAt,
              ok: result.ok,
              sourcePath: result.sourcePath,
              ...(result.error !== undefined ? { error: result.error } : {}),
              ...(result.hint !== undefined ? { hint: result.hint } : {}),
              diagnostics: result.diagnostics,
              warnings: result.warnings,
            }
          : { compiled: false, message: NO_COMPILE_YET };
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
    },
  );

  server.registerPrompt(
    "audit_contract_cost",
    {
      title: "Audit Compact contract cost",
      description:
        "Compile a contract, inspect k/rows, artifact integrity and gates, then report a readiness verdict.",
      argsSchema: {
        source_path: z.string().min(1).describe("Path to the .compact source file."),
        working_dir: z.string().optional().describe("Directory used to resolve relative paths."),
        budget_file: z.string().optional().describe("Optional nite-zk zk-budget.json to enforce."),
      },
    },
    (args) => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: auditContractCostPrompt(args) },
        },
      ],
    }),
  );

  server.registerPrompt(
    "compare_contract_designs",
    {
      title: "Compare two Compact designs",
      description: "Compile two designs in isolated directories and explain which is cheaper.",
      argsSchema: {
        design_a: z.string().min(1).describe("Path to design A (.compact)."),
        design_b: z.string().min(1).describe("Path to design B (.compact)."),
        working_dir: z.string().optional().describe("Directory used to resolve relative paths."),
      },
    },
    (args) => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: compareDesignsPrompt(args) },
        },
      ],
    }),
  );

  server.registerPrompt(
    "preflight_contract",
    {
      title: "Preflight a Compact contract",
      description: "Run readiness checks and report blockers before proving or deploying.",
      argsSchema: {
        source_path: z.string().min(1).describe("Path to the .compact source file."),
        working_dir: z.string().optional().describe("Directory used to resolve relative paths."),
        budget_file: z.string().optional().describe("Optional nite-zk zk-budget.json to enforce."),
        check_devnet: z
          .string()
          .optional()
          .describe('Set to "false" to skip the node/indexer/proof-server probe.'),
      },
    },
    (args) => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: preflightPrompt(args) },
        },
      ],
    }),
  );

  return server;
}
