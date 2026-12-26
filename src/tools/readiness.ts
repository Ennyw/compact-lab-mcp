import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BudgetError,
  evaluateBudget,
  parseBudget,
  type BudgetGateResult,
  type ParsedBudget,
} from "../lib/budget.js";
import {
  checkHttpUrl,
  probeDevnet,
  resolveDevnetEndpoints,
  type DevnetStatusResult,
} from "../lib/devnet.js";
import { formatDiagnostics } from "../lib/format.js";
import { evaluateCostGate, type CostGateResult } from "../lib/gate.js";
import {
  computeCircuitStats,
  computeStatsDelta,
  type CircuitStatsResult,
  type StatsDeltaResult,
} from "../lib/stats.js";
import { compileContract, type CompileContractOptions, type CompileStructuredResult } from "./compile.js";

export const readinessInputSchema = {
  source_path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Path to a .compact source file. When given, the contract is compiled first (into output_dir or the " +
        "<source dir>/managed/<basename> default) and the fresh artifacts are checked.",
    ),
  source_file: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Artifact mode only: path to the .compact source used for the staleness check when source_path is omitted. " +
        "Ignored when source_path is given (a fresh compile is always up to date).",
    ),
  output_dir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Compiled output directory to inspect. Required when source_path is omitted; when source_path is given, " +
        "artifacts are compiled into this directory instead of the default managed path.",
    ),
  working_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Directory used to resolve relative paths. Defaults to the MCP server's current working directory."),
  skip_zk: z
    .boolean()
    .optional()
    .describe("With source_path: pass --skip-zk (faster, but no proving keys are produced; default false)."),
  compiler_version: z
    .string()
    .min(1)
    .optional()
    .describe("With source_path: toolchain version (+v) passed to the compact CLI, e.g. +0.37.0."),
  compile_timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(600000)
    .optional()
    .describe("With source_path: compiler timeout in milliseconds (default 180000, max 600000)."),
  baseline_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Optional baseline compiled output for cost deltas and fail_on_growth."),
  budget_file: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional nite-zk style zk-budget.json with per-circuit maxK ceilings. In artifact mode, a budget covering " +
        "several contracts also needs source_file.",
    ),
  max_k: z.number().int().min(0).max(100).optional().describe("Cost gate: fail if any circuit's k exceeds this value."),
  max_prover_bytes: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe("Cost gate: fail if total prover key size exceeds this many bytes."),
  fail_on_growth: z
    .boolean()
    .optional()
    .describe("Cost gate: fail if any shared circuit grew vs baseline_dir (requires baseline_dir)."),
  check_devnet: z
    .boolean()
    .optional()
    .describe(
      "Probe the node/indexer/proof server as part of readiness (default true). Set false to check only the contract.",
    ),
  node_url: z.string().min(1).optional().describe("Node JSON-RPC URL (default http://localhost:9944 or MIDNIGHT_NODE_URL)."),
  indexer_url: z
    .string()
    .min(1)
    .optional()
    .describe("Indexer GraphQL URL (default http://localhost:8088/api/v4/graphql or MIDNIGHT_INDEXER_URL)."),
  proof_server_url: z
    .string()
    .min(1)
    .optional()
    .describe("Proof server URL (default http://localhost:6300 or MIDNIGHT_PROOF_SERVER_URL)."),
  devnet_timeout_ms: z
    .number()
    .int()
    .min(250)
    .max(30000)
    .optional()
    .describe("Per-request devnet probe timeout in milliseconds (default 2500)."),
};

export interface ReadinessInput {
  source_path?: string;
  source_file?: string;
  output_dir?: string;
  working_dir?: string;
  skip_zk?: boolean;
  compiler_version?: string;
  compile_timeout_ms?: number;
  baseline_dir?: string;
  budget_file?: string;
  max_k?: number;
  max_prover_bytes?: number;
  fail_on_growth?: boolean;
  check_devnet?: boolean;
  node_url?: string;
  indexer_url?: string;
  proof_server_url?: string;
  devnet_timeout_ms?: number;
}

export interface ReadinessCheck {
  id: "compile" | "artifacts" | "freshness" | "costGate" | "budget" | "devnet";
  ok: boolean;
  blocking: boolean;
  summary: string;
  details?: string[];
}

export interface ReadinessResult {
  ok: boolean;
  verdict: "READY" | "NOT_READY";
  summary: string;
  sourcePath?: string;
  outputDir?: string;
  checks: ReadinessCheck[];
  blockers: string[];
  warnings: string[];
  stats?: CircuitStatsResult;
  baseline?: StatsDeltaResult;
  gate?: CostGateResult;
  budgetGate?: BudgetGateResult;
  devnet?: DevnetStatusResult;
  compile?: CompileStructuredResult;
}

export interface ReadinessFailure {
  ok: false;
  verdict: "NOT_READY";
  error: string;
  checks: ReadinessCheck[];
  blockers: string[];
  warnings: string[];
  outputDir?: string;
}

export type ReadinessOutcome = ReadinessResult | ReadinessFailure;

function failure(error: string, outputDir?: string): ReadinessFailure {
  return {
    ok: false,
    verdict: "NOT_READY",
    error,
    checks: [],
    blockers: [error],
    warnings: [],
    ...(outputDir !== undefined ? { outputDir } : {}),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

export function formatReadinessText(outcome: ReadinessOutcome): string {
  if ("error" in outcome) return `Readiness: NOT READY — ${outcome.error}`;
  const lines: string[] = [`Readiness: ${outcome.summary}`];
  if (outcome.outputDir) lines.push(`Output: ${outcome.outputDir}`);
  if (outcome.sourcePath) lines.push(`Source: ${outcome.sourcePath}`);
  if (outcome.checks.length > 0) {
    lines.push("Checks:");
    for (const check of outcome.checks) {
      const marker = check.ok ? " ok " : check.blocking ? "FAIL" : "warn";
      lines.push(`  [${marker}] ${check.id}: ${check.summary}`);
      for (const detail of check.details ?? []) lines.push(`      - ${detail}`);
    }
  }
  if (outcome.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of outcome.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}

export async function getReadiness(
  input: ReadinessInput,
  options: CompileContractOptions = {},
): Promise<{ result: ReadinessOutcome; isError: boolean; text: string }> {
  if (input.source_path === undefined && input.output_dir === undefined) {
    const failed = failure("Provide source_path (compile first) or output_dir (inspect existing artifacts).");
    return { result: failed, isError: true, text: formatReadinessText(failed) };
  }

  const baseDir = input.working_dir !== undefined ? path.resolve(input.working_dir) : process.cwd();
  const sourcePath = input.source_path !== undefined ? path.resolve(baseDir, input.source_path) : undefined;
  const outputDir =
    input.output_dir !== undefined
      ? path.resolve(baseDir, input.output_dir)
      : sourcePath !== undefined
        ? path.join(path.dirname(sourcePath), "managed", path.basename(sourcePath, path.extname(sourcePath)))
        : undefined;

  if (outputDir === undefined) {
    const failed = failure("Could not determine an output directory.");
    return { result: failed, isError: true, text: formatReadinessText(failed) };
  }

  const checks: ReadinessCheck[] = [];
  const warnings: string[] = [];

  let compile: CompileStructuredResult | undefined;
  let stats: CircuitStatsResult | undefined;
  let baseline: StatsDeltaResult | undefined;
  let gate: CostGateResult | undefined;
  let budgetGate: BudgetGateResult | undefined;
  let devnet: DevnetStatusResult | undefined;

  // 1. Compile when a source file was given; otherwise inspect existing output.
  if (sourcePath !== undefined) {
    compile = await compileContract({
      source_path: sourcePath,
      output_dir: outputDir,
      ...(input.working_dir !== undefined ? { working_dir: baseDir } : {}),
      ...(input.compile_timeout_ms !== undefined ? { timeout_ms: input.compile_timeout_ms } : {}),
      ...(input.skip_zk !== undefined ? { skip_zk: input.skip_zk } : {}),
      ...(input.compiler_version !== undefined ? { compiler_version: input.compiler_version } : {}),
    }, options);
    if (!compile.ok) {
      const details = [
        ...formatDiagnostics(compile.diagnostics),
        ...(compile.hint ? [`Hint: ${compile.hint}`] : []),
      ];
      const summary = compile.error ?? "Compilation failed";
      checks.push({ id: "compile", ok: false, blocking: true, summary, ...(details.length > 0 ? { details } : {}) });
      const result: ReadinessResult = {
        ok: false,
        verdict: "NOT_READY",
        summary: `NOT READY — compile failed: ${summary}`,
        sourcePath,
        outputDir,
        checks,
        blockers: [`compile: ${summary}`],
        warnings: dedupe(warnings),
        compile,
      };
      return { result, isError: true, text: formatReadinessText(result) };
    }
    const seconds = compile.durationMs !== undefined ? (compile.durationMs / 1000).toFixed(2) : "?";
    checks.push({
      id: "compile",
      ok: true,
      blocking: true,
      summary: `compiled in ${seconds}s — ${compile.circuits.length} circuit(s)`,
    });
    stats = compile.stats;
    if (!stats) {
      try {
        stats = await computeCircuitStats(outputDir, options);
      } catch (error) {
        const summary = `artifacts could not be inspected after compile: ${messageOf(error)}`;
        checks.push({ id: "artifacts", ok: false, blocking: true, summary });
        const result: ReadinessResult = {
          ok: false,
          verdict: "NOT_READY",
          summary: `NOT READY — ${summary}`,
          sourcePath,
          outputDir,
          checks,
          blockers: [`artifacts: ${summary}`],
          warnings: dedupe(warnings),
          compile,
        };
        return { result, isError: true, text: formatReadinessText(result) };
      }
    }
  } else {
    try {
      const sourceFile =
        input.source_file !== undefined ? path.resolve(baseDir, input.source_file) : undefined;
      stats = await computeCircuitStats(outputDir, {
        ...(sourceFile !== undefined ? { sourcePath: sourceFile } : {}),
        ...options,
      });
    } catch (error) {
      const failed = failure(`Artifact inspection failed: ${messageOf(error)}`, outputDir);
      return { result: failed, isError: true, text: formatReadinessText(failed) };
    }
  }

  warnings.push(...stats.warnings);

  // 2. Artifact integrity (manifest sizes + SHA-256, LFS pointers).
  const t = stats.totals;
  const integrityFailures = t.mismatchedFiles + t.missingFiles + t.lfsPointerFiles;
  const manifestPresent = t.manifestBytes !== null || integrityFailures > 0 || t.okFiles > 0;
  if (!manifestPresent) {
    checks.push({
      id: "artifacts",
      ok: false,
      blocking: true,
      summary: "no compiler/contract-manifest.json found; artifact integrity could not be verified",
    });
  } else if (integrityFailures > 0) {
    const bits = [
      `${t.mismatchedFiles} mismatched`,
      `${t.missingFiles} missing`,
      `${t.lfsPointerFiles} LFS pointer${t.lfsPointerFiles === 1 ? "" : "s"}`,
    ];
    checks.push({
      id: "artifacts",
      ok: false,
      blocking: true,
      summary: `artifact integrity failed: ${bits.join(", ")}`,
      ...(stats.warnings.length > 0 ? { details: [...stats.warnings] } : {}),
    });
  } else {
    checks.push({
      id: "artifacts",
      ok: true,
      blocking: true,
      summary:
        `manifest verified: ${t.okFiles} file(s) ok` +
        `${t.unlistedFiles > 0 ? `, ${t.unlistedFiles} unlisted warning(s)` : ""}`,
    });
  }

  // 3. Staleness (artifact mode only, when source_file was supplied). A fresh
  // compile in source mode is always current, so no check is emitted there.
  if (stats.stale === true) {
    checks.push({
      id: "freshness",
      ok: false,
      blocking: true,
      summary: "source file is newer than the compiled artifacts (stale build)",
      details: [`Source: ${stats.sourcePath ?? sourcePath ?? "(unknown)"}`],
    });
  } else if (stats.stale === false) {
    checks.push({ id: "freshness", ok: true, blocking: true, summary: "artifacts are newer than the source" });
  } else if (sourcePath === undefined && input.source_file !== undefined) {
    checks.push({
      id: "freshness",
      ok: false,
      blocking: true,
      summary: "source_file could not be read, so the build could not be checked against it",
      details: [`Source: ${stats.sourcePath ?? input.source_file}`],
    });
  }

  const unprovable = stats.circuits.filter((circuit) => circuit.proof && circuit.bytes.proverBytes === 0);
  if (unprovable.length > 0) {
    warnings.push(
      `No prover key for ${unprovable.length} circuit(s) (${unprovable.map((circuit) => circuit.name).join(", ")}); ` +
        "compile without --skip-zk before proving or deploying.",
    );
  }

  // 4. Baseline + cost gates.
  if (input.baseline_dir !== undefined) {
    const baselineDir = path.resolve(baseDir, input.baseline_dir);
    try {
      const baselineStats = await computeCircuitStats(baselineDir, options);
      baseline = computeStatsDelta(stats, baselineStats);
    } catch (error) {
      const failed = failure(`Baseline comparison failed: ${messageOf(error)}`, outputDir);
      return { result: failed, isError: true, text: formatReadinessText(failed) };
    }
  }

  const gateRequested =
    input.max_k !== undefined ||
    input.max_prover_bytes !== undefined ||
    input.fail_on_growth === true ||
    input.budget_file !== undefined;
  if (gateRequested) {
    const thresholdBits: string[] = [];
    if (input.max_k !== undefined) thresholdBits.push(`max-k ${input.max_k}`);
    if (input.max_prover_bytes !== undefined) thresholdBits.push(`max-prover-bytes ${input.max_prover_bytes}`);
    if (input.fail_on_growth === true) thresholdBits.push("fail-on-growth");
    if (input.budget_file !== undefined) thresholdBits.push("budget");

    if (input.max_k !== undefined || input.max_prover_bytes !== undefined || input.fail_on_growth === true) {
      gate = evaluateCostGate(stats, baseline, {
        ...(input.max_k !== undefined ? { maxK: input.max_k } : {}),
        ...(input.max_prover_bytes !== undefined ? { maxProverBytes: input.max_prover_bytes } : {}),
        ...(input.fail_on_growth ? { failOnGrowth: true } : {}),
      });
      const details = [...gate.violations.map((violation) => violation.message), ...gate.notes.map((note) => `note: ${note}`)];
      checks.push({
        id: "costGate",
        ok: gate.ok,
        blocking: true,
        summary: gate.ok
          ? `passed (${thresholdBits.filter((bit) => bit !== "budget").join(", ")})`
          : `${gate.violations.length} violation${gate.violations.length === 1 ? "" : "s"}`,
        ...(details.length > 0 ? { details } : {}),
      });
    }

    if (input.budget_file !== undefined) {
      const budgetPath = path.resolve(baseDir, input.budget_file);
      let parsed: ParsedBudget;
      try {
        const raw = fs.readFileSync(budgetPath, "utf8");
        const budgetSource = sourcePath ?? stats.sourcePath;
        parsed = parseBudget(raw, budgetPath, {
          ...(budgetSource !== undefined ? { sourcePath: budgetSource } : {}),
          baseDirs: [path.dirname(budgetPath), baseDir],
        });
      } catch (error) {
        const message =
          error instanceof BudgetError
            ? error.message
            : `Could not read budget file ${budgetPath}: ${messageOf(error)}`;
        const failed = failure(message, outputDir);
        return { result: failed, isError: true, text: formatReadinessText(failed) };
      }
      budgetGate = evaluateBudget(stats, parsed);
      const details = [...budgetGate.violations.map((violation) => violation.message), ...budgetGate.notes.map((note) => `note: ${note}`)];
      checks.push({
        id: "budget",
        ok: budgetGate.ok,
        blocking: true,
        summary: budgetGate.ok
          ? `passed (${path.basename(budgetPath)})`
          : `${budgetGate.violations.length} violation${budgetGate.violations.length === 1 ? "" : "s"} (${path.basename(budgetPath)})`,
        ...(details.length > 0 ? { details } : {}),
      });
    }
  }

  // 5. Devnet readiness (optional but on by default).
  if (input.check_devnet !== false) {
    const endpoints = resolveDevnetEndpoints({
      ...(input.node_url !== undefined ? { node: input.node_url } : {}),
      ...(input.indexer_url !== undefined ? { indexer: input.indexer_url } : {}),
      ...(input.proof_server_url !== undefined ? { proofServer: input.proof_server_url } : {}),
    });
    const urlChecks: Array<[string, string]> = [
      ["node_url", endpoints.node],
      ["indexer_url", endpoints.indexer],
      ["proof_server_url", endpoints.proofServer],
    ];
    for (const [label, value] of urlChecks) {
      const checked = checkHttpUrl(value);
      if (!checked.ok) {
        const failed = failure(`devnet probe: ${label}: ${checked.error}`, outputDir);
        return { result: failed, isError: true, text: formatReadinessText(failed) };
      }
    }
    devnet = await probeDevnet({
      endpoints,
      ...(input.devnet_timeout_ms !== undefined ? { timeoutMs: input.devnet_timeout_ms } : {}),
    });
    const healthy = devnet.endpoints.filter((probe) => probe.healthy).length;
    const unhealthy = devnet.endpoints.filter((probe) => !probe.healthy).map((probe) => probe.name);
    const details = devnet.endpoints.map((probe) => {
      const state = probe.healthy ? "ok" : probe.reachable ? "unhealthy" : "unreachable";
      return `${probe.name}: ${state}${probe.detail ? ` — ${probe.detail}` : probe.error ? ` — ${probe.error}` : ""}`;
    });
    if (devnet.hint) details.push(`Hint: ${devnet.hint}`);
    checks.push({
      id: "devnet",
      ok: devnet.ok,
      blocking: true,
      summary: devnet.ok
        ? `READY (${healthy}/${devnet.endpoints.length} endpoints healthy)`
        : `NOT READY (${healthy}/${devnet.endpoints.length} endpoints healthy): ${unhealthy.join(", ")}`,
      details,
    });
  }

  const failedChecks = checks.filter((check) => check.blocking && !check.ok);
  const ok = failedChecks.length === 0;
  const blockers = failedChecks.map((check) => `${check.id}: ${check.summary}`);
  const summary = ok
    ? `READY — all ${checks.length} required check${checks.length === 1 ? "" : "s"} passed`
    : `NOT READY — ${failedChecks.length} blocking issue${failedChecks.length === 1 ? "" : "s"}: ` +
      failedChecks.map((check) => check.id).join(", ");

  const result: ReadinessResult = {
    ok,
    verdict: ok ? "READY" : "NOT_READY",
    summary,
    ...(stats.sourcePath !== undefined || sourcePath !== undefined
      ? { sourcePath: stats.sourcePath ?? sourcePath }
      : {}),
    outputDir: stats.outputDir,
    checks,
    blockers: dedupe(blockers),
    warnings: dedupe(warnings),
    stats,
    ...(baseline ? { baseline } : {}),
    ...(gate ? { gate } : {}),
    ...(budgetGate ? { budgetGate } : {}),
    ...(devnet ? { devnet } : {}),
    ...(compile ? { compile } : {}),
  };
  return { result, isError: !ok, text: formatReadinessText(result) };
}
