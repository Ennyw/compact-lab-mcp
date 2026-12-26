import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  fingerprintCompiledArtifacts,
  writeCompileCache,
} from "../lib/cache.js";
import {
  buildCompilePlan,
  describeCompiler,
  getCompilerVersion,
  resolveCompiler,
} from "../lib/compiler.js";
import {
  combineRawOutput,
  fallbackDiagnostic,
  parseCompilerOutput,
  type CircuitCompileInfo,
  type Diagnostic,
} from "../lib/diagnostics.js";
import {
  formatDiagnostics,
  formatStatsText,
} from "../lib/format.js";
import { runCommand } from "../lib/run.js";
import { computeCircuitStats, type CircuitStatsResult } from "../lib/stats.js";
import {
  isValidToolchainVersion,
  listZkirFiles,
  measureCircuitsWithZkir,
  mergeCircuitMetrics,
  readCompiledToolchainVersion,
} from "../lib/zkir.js";

export const compileContractInputSchema = {
  source_path: z
    .string()
    .min(1)
    .describe("Path to the .compact source file (absolute, or relative to working_dir)."),
  output_dir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Target directory for compiled artifacts. Defaults to <source dir>/managed/<source basename> (the Midnight convention).",
    ),
  working_dir: z
    .string()
    .min(1)
    .optional()
    .describe("Directory used to resolve relative paths. Defaults to the MCP server's current working directory."),
  skip_zk: z
    .boolean()
    .optional()
    .describe(
      "Pass --skip-zk: generate contract JS/TS and zkir but skip proving/verifying keys. Faster for typechecking; default false.",
    ),
  compiler_version: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Exact Compact toolchain version (e.g. 0.37.0), passed as +0.37.0 to `compact compile`. Requires the compact CLI.",
    ),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(600000)
    .optional()
    .describe("Compiler timeout in milliseconds (default 180000, max 600000)."),
};

export interface CompileContractInput {
  source_path: string;
  output_dir?: string;
  working_dir?: string;
  skip_zk?: boolean;
  compiler_version?: string;
  timeout_ms?: number;
}

export interface CompileStructuredResult {
  ok: boolean;
  errorCode?:
    | "invalid_input"
    | "source_not_found"
    | "compiler_not_found"
    | "compile_failed"
    | "timeout"
    | "cancelled";
  error?: string;
  hint?: string;
  sourcePath: string;
  outputDir?: string;
  compiler: {
    detected: string | null;
    kind?: string;
    command?: string;
    version?: string;
    versionError?: string;
    viaEnv?: boolean;
    wslDistro?: string;
  };
  checked?: string[];
  durationMs?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  announcedCircuits?: number;
  circuits: CircuitCompileInfo[];
  diagnostics: Diagnostic[];
  warnings: string[];
  rawOutput?: string;
  rawOutputTruncated?: boolean;
  stats?: CircuitStatsResult;
}

function rawTail(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return `… [earlier output omitted]\n${raw.slice(raw.length - maxChars)}`;
}

function countDiagnostics(diagnostics: Diagnostic[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") errors += 1;
    else if (diagnostic.severity === "warning") warnings += 1;
  }
  return { errors, warnings };
}

function mergeCircuits(
  stats: CircuitStatsResult | undefined,
  parsedCircuits: CircuitCompileInfo[],
): CircuitCompileInfo[] {
  const merged: CircuitCompileInfo[] = [];
  const byName = new Map<string, CircuitCompileInfo>();
  const add = (circuit: CircuitCompileInfo): void => {
    const existing = byName.get(circuit.name);
    if (existing) {
      if (circuit.k !== undefined) existing.k = circuit.k;
      if (circuit.rows !== undefined) existing.rows = circuit.rows;
      return;
    }
    const copy: CircuitCompileInfo = { name: circuit.name };
    if (circuit.k !== undefined) copy.k = circuit.k;
    if (circuit.rows !== undefined) copy.rows = circuit.rows;
    byName.set(circuit.name, copy);
    merged.push(copy);
  };

  for (const circuit of parsedCircuits) add(circuit);
  if (stats) {
    for (const circuit of stats.circuits) {
      add({ name: circuit.name, ...(circuit.k !== undefined ? { k: circuit.k } : {}), ...(circuit.rows !== undefined ? { rows: circuit.rows } : {}) });
    }
  }
  return merged;
}

export function formatCompileResultText(result: CompileStructuredResult): string {
  const lines: string[] = [];

  if (!result.ok && (result.errorCode === "source_not_found" || result.errorCode === "invalid_input")) {
    lines.push(`Cannot compile: ${result.error ?? "invalid input"}`);
    lines.push(`Source: ${result.sourcePath}`);
    if (result.outputDir) lines.push(`Output: ${result.outputDir}`);
    if (result.hint) lines.push(`Hint: ${result.hint}`);
    return lines.join("\n");
  }

  if (!result.ok && result.errorCode === "compiler_not_found") {
    lines.push("Cannot compile: Compact compiler not found.");
    if (result.hint) lines.push(`Hint: ${result.hint}`);
    if (result.checked && result.checked.length > 0) {
      lines.push("Checked:");
      for (const entry of result.checked) lines.push(`  - ${entry}`);
    }
    return lines.join("\n");
  }

  const seconds = result.durationMs !== undefined ? (result.durationMs / 1000).toFixed(2) : "?";
  if (result.ok) {
    lines.push(`Compilation: ok (${seconds}s)`);
    lines.push(`Source: ${result.sourcePath}`);
    if (result.stats) {
      lines.push(formatStatsText(result.stats));
    } else {
      lines.push(`Output: ${result.outputDir}`);
      if (result.circuits.length > 0) {
        lines.push("Circuits:");
        for (const circuit of result.circuits) {
          const bits: string[] = [];
          if (circuit.k !== undefined) bits.push(`k=${circuit.k}`);
          if (circuit.rows !== undefined) bits.push(`rows=${circuit.rows}`);
          lines.push(`  ${circuit.name}${bits.length > 0 ? ` (${bits.join(", ")})` : ""}`);
        }
      }
    }
    const compilerWarnings = result.diagnostics.filter((diagnostic) => diagnostic.severity !== "info");
    if (compilerWarnings.length > 0) {
      lines.push("Compiler diagnostics:");
      lines.push(...formatDiagnostics(compilerWarnings));
    }
    const nonStatsWarnings = result.warnings.filter((warning) => !(result.stats?.warnings ?? []).includes(warning));
    if (nonStatsWarnings.length > 0) {
      lines.push("Notes:");
      for (const warning of nonStatsWarnings) lines.push(`  - ${warning}`);
    }
    return lines.join("\n");
  }

  const counts = countDiagnostics(result.diagnostics);
  const exit = result.timedOut ? "timed out" : `exit code ${result.exitCode ?? "unknown"}`;
  lines.push(`Compilation failed (${exit}, ${seconds}s)`);
  lines.push(`Source: ${result.sourcePath}`);
  if (result.outputDir) lines.push(`Output: ${result.outputDir}`);
  if (result.error && !result.diagnostics.some((diagnostic) => diagnostic.message === result.error)) {
    lines.push(`Error: ${result.error}`);
  }
  const diagBits = [`${counts.errors} error${counts.errors === 1 ? "" : "s"}`];
  if (counts.warnings > 0) diagBits.push(`${counts.warnings} warning${counts.warnings === 1 ? "" : "s"}`);
  if (result.diagnostics.length > 0) {
    lines.push(`Diagnostics (${diagBits.join(", ")}):`);
    lines.push(...formatDiagnostics(result.diagnostics));
  }
  if (result.rawOutput) {
    lines.push("Raw compiler output:");
    lines.push(rawTail(result.rawOutput, 4000));
  }
  if (result.hint) lines.push(`Hint: ${result.hint}`);
  return lines.join("\n");
}

/** Explain the most common failure after a toolchain upgrade, which the compiler reports tersely. */
function languageVersionHint(diagnostics: readonly Diagnostic[]): string | undefined {
  for (const diagnostic of diagnostics) {
    const match = /language version (\d+\.\d+)(?:\.\d+)? mismatch/i.exec(diagnostic.message);
    if (!match) continue;
    return (
      `The selected compiler implements Compact language ${match[1]}, which this file's "pragma language_version" does not allow. ` +
      `If the contract is compatible, change the pragma to accept ${match[1]}; otherwise pass compiler_version ` +
      "to use the toolchain it was written for."
    );
  }
  return undefined;
}

export interface CompileContractOptions {
  /** Stops the compiler when the caller no longer wants the result. */
  signal?: AbortSignal;
}

export async function compileContract(
  input: CompileContractInput,
  options: CompileContractOptions = {},
): Promise<CompileStructuredResult> {
  const baseDir = input.working_dir !== undefined ? path.resolve(input.working_dir) : process.cwd();
  const sourcePath = path.resolve(baseDir, input.source_path);
  const defaultOutput = path.join(
    path.dirname(sourcePath),
    "managed",
    path.basename(sourcePath, path.extname(sourcePath)),
  );
  const outputDir = input.output_dir !== undefined ? path.resolve(baseDir, input.output_dir) : defaultOutput;

  const baseResult: CompileStructuredResult = {
    ok: false,
    sourcePath,
    outputDir,
    compiler: { detected: null },
    circuits: [],
    diagnostics: [],
    warnings: [],
  };

  if (input.compiler_version !== undefined && !isValidToolchainVersion(input.compiler_version)) {
    return {
      ...baseResult,
      errorCode: "invalid_input",
      error: `compiler_version is not a toolchain version (expected something like 0.38.0): ${input.compiler_version}`,
    };
  }

  if (input.working_dir !== undefined) {
    try {
      if (!fs.statSync(baseDir).isDirectory()) {
        return {
          ...baseResult,
          errorCode: "invalid_input",
          error: `working_dir is not a directory: ${baseDir}`,
        };
      }
    } catch {
      return {
        ...baseResult,
        errorCode: "invalid_input",
        error: `working_dir does not exist: ${baseDir}`,
      };
    }
  }

  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(sourcePath);
  } catch {
    return {
      ...baseResult,
      errorCode: "source_not_found",
      error: `Source file not found: ${sourcePath}`,
    };
  }
  if (!sourceStat.isFile()) {
    return {
      ...baseResult,
      errorCode: "invalid_input",
      error: `source_path is not a file: ${sourcePath}`,
    };
  }
  if (path.extname(sourcePath).toLowerCase() !== ".compact") {
    return {
      ...baseResult,
      errorCode: "invalid_input",
      error: `source_path must point to a .compact file: ${sourcePath}`,
    };
  }

  try {
    if (fs.statSync(outputDir).isFile()) {
      return {
        ...baseResult,
        errorCode: "invalid_input",
        error: `output_dir is an existing file, not a directory: ${outputDir}`,
      };
    }
  } catch {
    // The target directory does not exist yet, which is the normal case.
  }

  const resolution = await resolveCompiler();
  if (!resolution.compiler) {
    // Do not create anything on disk when the compiler is unavailable.
    return {
      ...baseResult,
      errorCode: "compiler_not_found",
      error: "Compact compiler not found.",
      compiler: { detected: null },
      checked: resolution.checked,
      ...(resolution.hint ? { hint: resolution.hint } : {}),
    };
  }

  // Created only once we know there is a compiler to run; the compiler itself
  // creates outputDir.
  fs.mkdirSync(path.dirname(outputDir), { recursive: true });

  const compiler = resolution.compiler;
  const compilerField: CompileStructuredResult["compiler"] = {
    detected: describeCompiler(compiler),
    kind: compiler.kind,
    command: compiler.command,
    ...(compiler.viaEnv ? { viaEnv: true } : {}),
    ...(compiler.wslDistro ? { wslDistro: compiler.wslDistro } : {}),
  };

  const timeoutMs = input.timeout_ms ?? 180_000;
  let plan: Awaited<ReturnType<typeof buildCompilePlan>>;
  try {
    plan = await buildCompilePlan(compiler, {
      sourcePath,
      outputDir,
      skipZk: input.skip_zk === true,
      ...(input.compiler_version ? { version: input.compiler_version } : {}),
    });
  } catch (error) {
    return {
      ...baseResult,
      compiler: compilerField,
      errorCode: "compile_failed",
      error: `Could not prepare compiler command: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const [run, versionInfo] = await Promise.all([
    runCommand(plan.command, plan.args, {
      cwd: baseDir,
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    }),
    getCompilerVersion(compiler),
  ]);

  if (versionInfo.version) compilerField.version = versionInfo.version;
  if (versionInfo.error) compilerField.versionError = versionInfo.error;

  const raw = combineRawOutput(run.stdout, run.stderr, {
    stdoutTruncated: run.stdoutTruncated,
    stderrTruncated: run.stderrTruncated,
  });
  const parsed = parseCompilerOutput(run.stdout, run.stderr);
  const diagnostics = [...parsed.diagnostics];
  const warnings = [...plan.warnings];
  if (versionInfo.error) {
    warnings.push(`Could not determine compiler version: ${versionInfo.error}`);
  }

  const succeeded = run.exitCode === 0 && !run.timedOut && run.error === undefined;
  const structuredRaw = raw.raw.length > 20_000 ? rawTail(raw.raw, 20_000) : raw.raw;
  const rawOutputTruncated = raw.truncated || raw.raw.length > 20_000;

  if (!succeeded) {
    if (run.timedOut) {
      diagnostics.push({
        severity: "error",
        message: `Compilation timed out after ${timeoutMs} ms`,
        source: "stderr",
      });
    }
    if (run.error && !run.timedOut) {
      diagnostics.push({ severity: "error", message: run.error, source: "stderr" });
    }
    if (!diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
      diagnostics.push(fallbackDiagnostic(raw.raw || run.error || "Compilation failed"));
    }
    const errorCode = run.cancelled ? "cancelled" : run.timedOut ? "timeout" : "compile_failed";
    const couldNotStart = run.error !== undefined && !run.timedOut && !run.cancelled;
    const hint = couldNotStart
      ? "The compiler process could not be started. Check COMPACT_LAB_COMPILER or reinstall the toolchain."
      : languageVersionHint(diagnostics);
    const error = run.timedOut
      ? `Compilation timed out after ${timeoutMs} ms`
      : run.error
        ? run.error
        : `Compilation failed with exit code ${run.exitCode ?? "unknown"}`;
    return {
      ok: false,
      errorCode,
      error,
      sourcePath,
      outputDir,
      compiler: compilerField,
      durationMs: run.durationMs,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      ...(parsed.announcedCircuitCount !== undefined ? { announcedCircuits: parsed.announcedCircuitCount } : {}),
      circuits: parsed.circuits,
      diagnostics,
      warnings,
      rawOutput: structuredRaw,
      rawOutputTruncated,
      ...(hint ? { hint } : {}),
    };
  }

  // A successful build: obtain k/rows. Newer Compact compilers (0.37+) do not
  // print per-circuit k/rows lines, so measure them with the toolchain's own
  // `zkir mock-compile-many` when the compiler output did not provide them.
  const zkirFiles = listZkirFiles(path.join(outputDir, "zkir"));
  const needsMeasurement =
    zkirFiles.length > 0 &&
    zkirFiles.some((file) => {
      const name = path.basename(file, ".zkir");
      const circuit = parsed.circuits.find((item) => item.name === name);
      return !circuit || circuit.k === undefined || circuit.rows === undefined;
    });
  if (needsMeasurement) {
    const toolchainVersion = readCompiledToolchainVersion(outputDir) ?? input.compiler_version;
    const measured = await measureCircuitsWithZkir({
      outputDir,
      ...(toolchainVersion ? { toolchainVersion } : {}),
      compiler: {
        kind: compiler.kind,
        command: compiler.command,
        ...(compiler.wslDistro ? { wslDistro: compiler.wslDistro } : {}),
      },
      timeoutMs: Math.min(timeoutMs, 120_000),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (measured.ok) {
      parsed.circuits = mergeCircuitMetrics(parsed.circuits, measured.circuits);
    } else {
      warnings.push(`Could not measure circuit k/rows with zkir: ${measured.error ?? "unknown error"}`);
    }
  }

  // Share k/rows with circuit_stats via the per-output cache, then inspect the
  // artifacts we just produced.
  const fingerprint = fingerprintCompiledArtifacts(outputDir);
  writeCompileCache(outputDir, fingerprint, parsed.circuits);

  let stats: CircuitStatsResult | undefined;
  try {
    stats = await computeCircuitStats(outputDir, { measureWithZkir: false });
  } catch (error) {
    warnings.push(
      `Compilation succeeded, but artifacts could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const circuits = mergeCircuits(stats, parsed.circuits);
  return {
    ok: true,
    sourcePath,
    outputDir,
    compiler: compilerField,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    timedOut: false,
    ...(parsed.announcedCircuitCount !== undefined ? { announcedCircuits: parsed.announcedCircuitCount } : {}),
    circuits,
    diagnostics,
    warnings,
    rawOutput: structuredRaw,
    rawOutputTruncated,
    ...(stats ? { stats } : {}),
  };
}
