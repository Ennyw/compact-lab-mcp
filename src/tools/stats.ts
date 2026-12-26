import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BudgetError,
  evaluateBudget,
  formatBudgetGateText,
  parseBudget,
  type BudgetGateResult,
  type ParsedBudget,
} from "../lib/budget.js";
import { formatBaselineText, formatStatsText } from "../lib/format.js";
import { evaluateCostGate, formatCostGateText, type CostGateResult } from "../lib/gate.js";
import {
  computeCircuitStats,
  computeStatsDelta,
  StatsError,
  type CircuitStatsResult,
  type StatsDeltaResult,
} from "../lib/stats.js";

export const circuitStatsInputSchema = {
  output_dir: z
    .string()
    .min(1)
    .describe(
      "Directory produced by `compact compile` (the target path containing compiler/, contract/, keys/, zkir/).",
    ),
  baseline_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Optional second compiled output directory to diff against for cost changes."),
  source_path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional .compact source file. When given, the output is checked for staleness (source newer than artifacts).",
    ),
  budget_file: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional nite-zk style zk-budget.json ({ \"circuits\": { \"<name>\": { \"maxK\": N } } }, or the " +
        "per-contract \"contracts\" layout, which needs source_path when it covers several contracts). " +
        "Enforces declared per-circuit maxK ceilings.",
    ),
  max_k: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe("Cost gate: fail if any circuit's k exceeds this value (k must be known from a Compact Lab compile)."),
  max_prover_bytes: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe("Cost gate: fail if the total size of all prover keys exceeds this many bytes."),
  fail_on_growth: z
    .boolean()
    .optional()
    .describe(
      "Cost gate: fail if any circuit present in both builds grew in k, rows, prover/verifier/zkir bytes " +
        "or total circuit artifacts vs baseline_dir. Requires baseline_dir (otherwise the gate fails).",
    ),
  working_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Directory used to resolve relative paths. Defaults to the MCP server's current working directory."),
};

export interface CircuitStatsInput {
  output_dir: string;
  baseline_dir?: string;
  source_path?: string;
  budget_file?: string;
  max_k?: number;
  max_prover_bytes?: number;
  fail_on_growth?: boolean;
  working_dir?: string;
}

export interface CircuitStatsSuccess extends CircuitStatsResult {
  ok: true;
  baseline?: StatsDeltaResult;
  gate?: CostGateResult;
  budgetGate?: BudgetGateResult;
  baselineWarnings?: string[];
}

export interface CircuitStatsFailure {
  ok: false;
  error: string;
  outputDir?: string;
  baselineDir?: string;
}

export type CircuitStatsToolResult = CircuitStatsSuccess | CircuitStatsFailure;

function failure(error: string, outputDir?: string, baselineDir?: string): CircuitStatsFailure {
  return {
    ok: false,
    error,
    ...(outputDir ? { outputDir } : {}),
    ...(baselineDir ? { baselineDir } : {}),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function getCircuitStats(
  input: CircuitStatsInput,
  options: { signal?: AbortSignal } = {},
): Promise<{
  result: CircuitStatsToolResult;
  isError: boolean;
  text: string;
}> {
  const baseDir = input.working_dir !== undefined ? path.resolve(input.working_dir) : process.cwd();
  const outputDir = path.resolve(baseDir, input.output_dir);
  const baselineDir =
    input.baseline_dir !== undefined ? path.resolve(baseDir, input.baseline_dir) : undefined;
  const sourcePath = input.source_path !== undefined ? path.resolve(baseDir, input.source_path) : undefined;

  let current: CircuitStatsResult;
  try {
    current = await computeCircuitStats(outputDir, {
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...options,
    });
  } catch (error) {
    const message = error instanceof StatsError || error instanceof Error ? error.message : String(error);
    return {
      result: failure(message, outputDir, baselineDir),
      isError: true,
      text: `Circuit stats failed: ${message}`,
    };
  }

  let baseline: StatsDeltaResult | undefined;
  let baselineWarnings: string[] | undefined;
  if (baselineDir) {
    try {
      const baselineStats = await computeCircuitStats(baselineDir, options);
      baseline = computeStatsDelta(current, baselineStats);
      baselineWarnings = baselineStats.warnings;
    } catch (error) {
      const message = error instanceof StatsError || error instanceof Error ? error.message : String(error);
      return {
        result: failure(`Baseline comparison failed: ${message}`, outputDir, baselineDir),
        isError: true,
        text: `Circuit stats failed: Baseline comparison failed: ${message}`,
      };
    }
  }

  let budgetGate: BudgetGateResult | undefined;
  if (input.budget_file !== undefined) {
    const budgetPath = path.resolve(baseDir, input.budget_file);
    let parsed: ParsedBudget;
    try {
      const raw = fs.readFileSync(budgetPath, "utf8");
      parsed = parseBudget(raw, budgetPath, {
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        baseDirs: [path.dirname(budgetPath), baseDir],
      });
    } catch (error) {
      const message =
        error instanceof BudgetError
          ? error.message
          : `Could not read budget file ${budgetPath}: ${messageOf(error)}`;
      return {
        result: failure(message, outputDir, baselineDir),
        isError: true,
        text: `Circuit stats failed: ${message}`,
      };
    }
    budgetGate = evaluateBudget(current, parsed);
  }

  const gateRequested =
    input.max_k !== undefined || input.max_prover_bytes !== undefined || input.fail_on_growth === true;
  const gate = gateRequested
    ? evaluateCostGate(current, baseline, {
        ...(input.max_k !== undefined ? { maxK: input.max_k } : {}),
        ...(input.max_prover_bytes !== undefined ? { maxProverBytes: input.max_prover_bytes } : {}),
        ...(input.fail_on_growth ? { failOnGrowth: true } : {}),
      })
    : undefined;

  const success: CircuitStatsSuccess = {
    ok: true,
    ...current,
    ...(baseline ? { baseline } : {}),
    ...(gate ? { gate } : {}),
    ...(budgetGate ? { budgetGate } : {}),
    ...(baselineWarnings && baselineWarnings.length > 0 ? { baselineWarnings } : {}),
  };

  const textParts = [formatStatsText(current)];
  if (baseline) textParts.push("", formatBaselineText(baseline));
  if (baselineWarnings && baselineWarnings.length > 0) {
    textParts.push("", "Baseline warnings:");
    for (const warning of baselineWarnings) textParts.push(`  - ${warning}`);
  }
  if (gate) textParts.push("", formatCostGateText(gate));
  if (budgetGate) textParts.push("", formatBudgetGateText(budgetGate));

  const isError = (gate !== undefined && !gate.ok) || (budgetGate !== undefined && !budgetGate.ok);

  return {
    result: success,
    isError,
    text: textParts.join("\n"),
  };
}
