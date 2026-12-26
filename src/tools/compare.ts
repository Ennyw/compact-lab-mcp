import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CircuitCompileInfo, Diagnostic } from "../lib/diagnostics.js";
import { formatBytes, formatDiagnosticLine, formatSignedBytes } from "../lib/format.js";
import { computeStatsDelta, type StatsDeltaResult } from "../lib/stats.js";
import { compileContract, type CompileContractOptions, type CompileStructuredResult } from "./compile.js";

export const compareDesignsInputSchema = {
  source_a: z.string().min(1).describe("Path to the baseline .compact design (A)."),
  source_b: z.string().min(1).describe("Path to the candidate .compact design (B)."),
  working_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Directory used to resolve relative paths. Defaults to the MCP server's current working directory."),
  skip_zk: z
    .boolean()
    .optional()
    .describe(
      "Pass --skip-zk to both compiles (faster; gives k/rows but no proving/verifying keys, so byte sizes are omitted). Default false.",
    ),
  compiler_version: z
    .string()
    .min(1)
    .optional()
    .describe("Exact Compact toolchain version (e.g. 0.37.0) for both compiles."),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(600000)
    .optional()
    .describe("Per-compile timeout in milliseconds (default 180000, max 600000)."),
};

export interface CompareDesignsInput {
  source_a: string;
  source_b: string;
  working_dir?: string;
  skip_zk?: boolean;
  compiler_version?: string;
  timeout_ms?: number;
}

export interface CompareSide {
  sourcePath: string;
  ok: boolean;
  errorCode?: CompileStructuredResult["errorCode"];
  error?: string;
  compiler: CompileStructuredResult["compiler"];
  durationMs?: number;
  circuits: CircuitCompileInfo[];
  diagnostics: Diagnostic[];
  warnings: string[];
  stats?: CompileStructuredResult["stats"];
}

export interface CompareVerdict {
  /** Which design is cheaper overall; "mixed" means different circuits disagree. */
  cheaper: "a" | "b" | "equal" | "mixed";
  summary: string;
  reasons: string[];
}

export interface CompareDesignsResult {
  ok: boolean;
  error?: string;
  errorCode?: "compile_failed_a" | "compile_failed_b" | "missing_stats";
  a: CompareSide;
  b: CompareSide;
  /** Before = design A, after = design B. */
  delta?: StatsDeltaResult;
  verdict?: CompareVerdict;
}

function sideFromCompile(result: CompileStructuredResult): CompareSide {
  return {
    sourcePath: result.sourcePath,
    ok: result.ok,
    ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    compiler: result.compiler,
    ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    circuits: result.circuits,
    diagnostics: result.diagnostics,
    warnings: result.warnings,
    ...(result.stats ? { stats: result.stats } : {}),
  };
}

function kFactor(deltaK: number): string {
  const factor = 2 ** Math.abs(deltaK);
  const rendered = factor >= 10 ? String(Math.round(factor)) : String(factor);
  return `about ${rendered}x ${deltaK < 0 ? "less" : "more"} prover work`;
}

export function evaluateCompareVerdict(delta: StatsDeltaResult): CompareVerdict {
  const reasons: string[] = [];
  let bCheaper = 0;
  let bCostlier = 0;

  for (const circuit of delta.circuits) {
    if (circuit.status === "unchanged") continue;
    if (circuit.status === "added") {
      bCostlier += 1;
      const size = circuit.totalCircuitBytes.after;
      reasons.push(
        `circuit "${circuit.name}" is added in B` +
          `${size !== null ? ` (total artifacts ${formatBytes(size)})` : ""}`,
      );
      continue;
    }
    if (circuit.status === "removed") {
      bCheaper += 1;
      const size = circuit.totalCircuitBytes.before;
      reasons.push(
        `circuit "${circuit.name}" is removed in B` +
          `${size !== null ? ` (was ${formatBytes(size)})` : ""}`,
      );
      continue;
    }

    // Changed circuit: k is the dominant cost driver, so it decides first.
    const kChanged =
      circuit.k.before !== null &&
      circuit.k.after !== null &&
      circuit.k.delta !== null &&
      circuit.k.delta !== 0;
    if (kChanged && circuit.k.before !== null && circuit.k.after !== null && circuit.k.delta !== null) {
      const better = circuit.k.delta < 0;
      if (better) bCheaper += 1;
      else bCostlier += 1;
      reasons.push(
        `circuit "${circuit.name}": k ${circuit.k.before} -> ${circuit.k.after} ` +
          `(${better ? "B cheaper" : "B costlier"}, ${kFactor(circuit.k.delta)})`,
      );
      continue;
    }

    if (circuit.totalCircuitBytes.delta !== null && circuit.totalCircuitBytes.delta !== 0) {
      const better = circuit.totalCircuitBytes.delta < 0;
      if (better) bCheaper += 1;
      else bCostlier += 1;
      reasons.push(
        `circuit "${circuit.name}": total artifacts ${formatSignedBytes(circuit.totalCircuitBytes.delta)} in B ` +
          `(${better ? "B cheaper" : "B costlier"})`,
      );
      continue;
    }

    if (circuit.rows.delta !== null && circuit.rows.delta !== 0) {
      reasons.push(
        `circuit "${circuit.name}": rows ${circuit.rows.before} -> ${circuit.rows.after} ` +
          "(no k/byte change; rows alone do not predict proving cost)",
      );
    }
  }

  let cheaper: CompareVerdict["cheaper"];
  if (bCheaper === 0 && bCostlier === 0) cheaper = "equal";
  else if (bCheaper > 0 && bCostlier === 0) cheaper = "b";
  else if (bCostlier > 0 && bCheaper === 0) cheaper = "a";
  else cheaper = "mixed";

  const counts = `${bCheaper} circuit${bCheaper === 1 ? "" : "s"} cheaper in B, ` +
    `${bCostlier} costlier in B`;
  const summary =
    cheaper === "equal"
      ? "No cost difference between designs."
      : cheaper === "b"
        ? `Design B is cheaper (${counts}).`
        : cheaper === "a"
          ? `Design A is cheaper (${counts}).`
          : `Mixed result (${counts}); inspect each changed circuit.`;

  return { cheaper, summary, reasons };
}

export function formatCompareDesignsText(result: CompareDesignsResult): string {
  const lines: string[] = ["Design comparison: A vs B"];
  lines.push(
    `  A: ${result.a.sourcePath} — ${result.a.ok ? "compiled" : `failed${result.a.error ? `: ${result.a.error}` : ""}`}`,
  );
  lines.push(
    `  B: ${result.b.sourcePath} — ${result.b.ok ? "compiled" : `failed${result.b.error ? `: ${result.b.error}` : ""}`}`,
  );
  if (!result.ok) {
    lines.push(`Comparison failed: ${result.error ?? "unknown error"}`);
  } else if (result.verdict) {
    lines.push(`Verdict: ${result.verdict.summary}`);
    for (const reason of result.verdict.reasons) lines.push(`  - ${reason}`);
    if (result.delta) {
      const t = result.delta.totals;
      const bits: string[] = [];
      const add = (label: string, delta: number | null): void => {
        if (delta !== null && delta !== 0) bits.push(`${label} ${formatSignedBytes(delta)}`);
      };
      add("prover", t.proverBytes.delta);
      add("verifier", t.verifierBytes.delta);
      add("zkir", t.zkirBytes.delta);
      add("bzkir", t.bzkirBytes.delta);
      add("contract", t.contractBytes.delta);
      add("disk", t.bytesOnDisk.delta);
      lines.push(`Totals delta (B vs A): ${bits.length > 0 ? bits.join(", ") : "no byte-size changes"}`);
    }
  }
  for (const [label, side] of [
    ["A", result.a],
    ["B", result.b],
  ] as const) {
    if (!side.ok && side.diagnostics.length > 0) {
      lines.push(`Design ${label} diagnostics:`);
      for (const diagnostic of side.diagnostics.slice(0, 8)) lines.push(formatDiagnosticLine(diagnostic));
    }
  }
  return lines.join("\n");
}

export async function compareDesigns(
  input: CompareDesignsInput,
  options: CompileContractOptions = {},
): Promise<{
  result: CompareDesignsResult;
  isError: boolean;
  text: string;
}> {
  const baseDir = input.working_dir !== undefined ? path.resolve(input.working_dir) : process.cwd();
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "compact-lab-compare-"));
  const outputA = path.join(tempRoot, "a");
  const outputB = path.join(tempRoot, "b");

  const common = {
    working_dir: baseDir,
    ...(input.skip_zk !== undefined ? { skip_zk: input.skip_zk } : {}),
    ...(input.compiler_version !== undefined ? { compiler_version: input.compiler_version } : {}),
    ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
  };

  let result: CompareDesignsResult;
  try {
    const aRes = await compileContract({
      source_path: input.source_a,
      output_dir: outputA,
      ...common,
    }, options);
    const bRes = await compileContract({
      source_path: input.source_b,
      output_dir: outputB,
      ...common,
    }, options);
    const a = sideFromCompile(aRes);
    const b = sideFromCompile(bRes);

    if (!aRes.ok || !bRes.ok) {
      const failed: string[] = [];
      if (!aRes.ok) failed.push(`A: ${aRes.error ?? "compilation failed"}`);
      if (!bRes.ok) failed.push(`B: ${bRes.error ?? "compilation failed"}`);
      const errorCode = !aRes.ok ? "compile_failed_a" : "compile_failed_b";
      result = {
        ok: false,
        error: failed.join("; "),
        errorCode,
        a,
        b,
      };
    } else if (!aRes.stats || !bRes.stats) {
      result = {
        ok: false,
        error: "Compilation succeeded but artifacts could not be inspected for one or both designs.",
        errorCode: "missing_stats",
        a,
        b,
      };
    } else {
      const delta = computeStatsDelta(bRes.stats, aRes.stats);
      result = {
        ok: true,
        a,
        b,
        delta,
        verdict: evaluateCompareVerdict(delta),
      };
    }
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {
      // Temp cleanup failure must not hide the comparison result.
    });
  }

  return { result, isError: !result.ok, text: formatCompareDesignsText(result) };
}
