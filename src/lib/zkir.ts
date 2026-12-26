import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  shellQuote,
  toWslPath,
  wslBaseArgs,
  type CompilerKind,
  type ResolvedCompiler,
} from "./compiler.js";
import type { CircuitCompileInfo } from "./diagnostics.js";
import { cleanOutput, runCommand, type RunResult } from "./run.js";

/**
 * Circuit cost metrics (k and rows) produced by the `zkir` tool that ships
 * inside every Compact toolchain.
 *
 * Compact compiler 0.37 no longer prints per-circuit `k`/`rows` lines during
 * `compact compile`; the canonical source is `zkir mock-compile-many <zkirDir>`
 * from the same toolchain version that produced the artifacts. `zkir` writes
 * its report to stderr, and different IR majors require different binaries
 * (`zkir` for IR 2, `zkir-v3` for IR 3, `zkir-v4` for IR 4).
 */
export interface ZkirMeasurement {
  name: string;
  k: number;
  rows: number;
}

export interface ZkirCompilerHint {
  kind?: CompilerKind | string;
  command?: string;
  wslDistro?: string;
}

export interface MeasureCircuitsOptions {
  /** Directory containing the compiled contract (with a `zkir/` subdirectory). */
  outputDir: string;
  /** Toolchain version, e.g. "0.37.0". Read from compiler artifacts when omitted. */
  toolchainVersion?: string;
  /** The compiler that produced the artifacts; used to reach WSL toolchains. */
  compiler?: ZkirCompilerHint;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ZkirMeasurementResult {
  ok: boolean;
  circuits: ZkirMeasurement[];
  hadZkirFiles: boolean;
  binary?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Names for the `.zkir` files under `<outputDir>/zkir`, sorted for determinism. */
export function listZkirFiles(zkirDir: string): string[] {
  try {
    return fs
      .readdirSync(zkirDir)
      .filter((name) => name.toLowerCase().endsWith(".zkir"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** IR major version declared in the first `.zkir` file, if readable. */
export function detectZkirIrMajor(zkirDir: string, files?: string[]): number | undefined {
  const list = files ?? listZkirFiles(zkirDir);
  for (const file of list) {
    try {
      const full = path.join(zkirDir, file);
      const fd = fs.openSync(full, "r");
      try {
        const buffer = Buffer.alloc(4096);
        const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
        const text = buffer.subarray(0, read).toString("utf8");
        const match = /"version"\s*:\s*\{\s*"major"\s*:\s*(\d+)/.exec(text);
        if (match) {
          const major = Number.parseInt(match[1]!, 10);
          if (Number.isFinite(major) && major > 0) return major;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Try the next file.
    }
  }
  return undefined;
}

function candidateBinaries(irMajor: number | undefined): string[] {
  let names: string[];
  if (irMajor === 2) names = ["zkir"];
  else if (irMajor === 3) names = ["zkir-v3"];
  else if (irMajor === 4) names = ["zkir-v4"];
  else names = ["zkir-v3", "zkir", "zkir-v4"];
  if (process.platform === "win32") {
    names = [...names, ...names.map((name) => `${name}.exe`)];
  }
  return names;
}

/** Read the Compact toolchain version from the compiled artifacts. */
export function readCompiledToolchainVersion(outputDir: string): string | undefined {
  const root = path.resolve(outputDir);
  for (const rel of [
    ["compiler", "contract-info.json"],
    ["compiler", "contract-manifest.json"],
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, ...rel), "utf8")) as Record<
        string,
        unknown
      >;
      const version = parsed?.["compiler-version"];
      if (typeof version === "string" && version.trim()) return version.trim();
    } catch {
      // Try the next artifact.
    }
  }
  return undefined;
}

const TOOLCHAIN_VERSION = /^\+?[0-9A-Za-z][0-9A-Za-z._+-]*$/;

export function isValidToolchainVersion(raw: string): boolean {
  return TOOLCHAIN_VERSION.test(raw.trim());
}

function normalizeVersion(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return isValidToolchainVersion(raw) ? raw.trim().replace(/^\+/, "") : undefined;
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : false;
}

function toolchainRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const add = (candidate: string | undefined): void => {
    if (!candidate || !candidate.trim()) return;
    const resolved = path.resolve(candidate.trim());
    if (!roots.some((root) => samePath(root, resolved))) roots.push(resolved);
  };
  const home = os.homedir();
  add(env["COMPACT_DIRECTORY"]);
  add(path.join(home, ".compact"));
  const xdgData = env["XDG_DATA_HOME"]?.trim() || path.join(home, ".local", "share");
  add(path.join(xdgData, "compact"));
  add(path.join(home, ".local", "share", "compact"));
  return roots;
}

function findBinaryInTree(
  dir: string,
  candidates: ReadonlySet<string>,
  depth: number,
): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if ((entry.isFile() || entry.isSymbolicLink()) && candidates.has(entry.name)) {
      return path.join(dir, entry.name);
    }
  }
  if (depth <= 0) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = findBinaryInTree(path.join(dir, entry.name), candidates, depth - 1);
    if (hit) return hit;
  }
  return undefined;
}

interface LocateResult {
  binary?: string;
  searched: string[];
  note?: string;
}

function locateNativeBinary(
  version: string,
  candidates: string[],
  compilerCommand: string | undefined,
  env: NodeJS.ProcessEnv,
): LocateResult {
  const searched: string[] = [];
  const candidateSet = new Set(candidates);

  const override = env["COMPACT_LAB_ZKIR"]?.trim();
  if (override) {
    searched.push(override);
    if (fs.existsSync(override)) return { binary: override, searched };
    return { searched, note: `COMPACT_LAB_ZKIR points to a missing file: ${override}` };
  }

  // A `compactc` wrapper prepends its own directory to PATH for zkir; look
  // there first when the compiler was invoked directly.
  if (compilerCommand) {
    const dir = path.dirname(path.resolve(compilerCommand));
    searched.push(dir);
    const hit = findBinaryInTree(dir, candidateSet, 0);
    if (hit) return { binary: hit, searched };
  }

  for (const root of toolchainRoots(env)) {
    const versionDir = path.join(root, "versions", version);
    searched.push(versionDir);
    const hit = findBinaryInTree(versionDir, candidateSet, 2);
    if (hit) return { binary: hit, searched };
  }

  // Fall back to PATH only after the version-pinned toolchain directories.
  const pathValue = env["PATH"] ?? env["Path"] ?? "";
  for (const raw of pathValue.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        if (fs.statSync(full).isFile()) {
          searched.push(dir);
          return { binary: full, searched };
        }
      } catch {
        // Not present in this PATH entry.
      }
    }
  }

  return { searched };
}

function clip(text: string, max = 600): string {
  const collapsed = text.trim();
  if (collapsed.length <= max) return collapsed || "(no output)";
  return `… ${collapsed.slice(collapsed.length - max)}`;
}

/**
 * Parse the output of `zkir mock-compile-many`. Returns an error for empty or
 * truncated reports so partial measurements are never mistaken for complete
 * ones.
 */
export function parseZkirReport(raw: string): {
  circuits: ZkirMeasurement[];
  headerCount?: number;
  error?: string;
} {
  const text = cleanOutput(raw);
  const circuits: ZkirMeasurement[] = [];
  let headerCount: number | undefined;

  for (const line of text.split("\n")) {
    const header = /^\s*Mock compiling\s+(\d+)\s+circuits?\s*:/i.exec(line);
    if (header) {
      headerCount = Number.parseInt(header[1]!, 10);
      continue;
    }
    const circuitMatch =
      /^\s*circuit\s+"?([^"\s(]+)"?\s+\(k=(\d+),\s*rows=(\d+)\)\s*$/i.exec(line);
    if (!circuitMatch) continue;
    const name = circuitMatch[1]!;
    const k = Number.parseInt(circuitMatch[2]!, 10);
    const rows = Number.parseInt(circuitMatch[3]!, 10);
    const existing = circuits.find((circuit) => circuit.name === name);
    if (existing) {
      existing.k = k;
      existing.rows = rows;
    } else {
      circuits.push({ name, k, rows });
    }
  }

  const result: { circuits: ZkirMeasurement[]; headerCount?: number; error?: string } = { circuits };
  if (headerCount !== undefined) result.headerCount = headerCount;

  if (circuits.length === 0) {
    result.error = `zkir produced no circuit metrics (output: ${clip(text)})`;
    return result;
  }
  if (headerCount !== undefined && headerCount !== circuits.length) {
    result.error = `zkir announced ${headerCount} circuit(s) but only ${circuits.length} were reported; refusing partial results (output: ${clip(text)})`;
  }
  return result;
}

function parseReportOrError(raw: string): { circuits: ZkirMeasurement[]; error?: string } {
  const parsed = parseZkirReport(raw);
  if (parsed.error) return { circuits: [], error: parsed.error };
  return { circuits: parsed.circuits };
}

async function measureInWsl(
  compiler: ResolvedCompiler,
  version: string,
  candidates: string[],
  zkirDirWsl: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<RunResult> {
  const names = candidates.map(shellQuote).join(" ");
  const script = [
    "set -u",
    `ver=${shellQuote(version)}`,
    `zkir_dir=${shellQuote(zkirDirWsl)}`,
    `names=(${names})`,
    'bin=""',
    'if [ -n "${COMPACT_LAB_ZKIR:-}" ] && [ -f "$COMPACT_LAB_ZKIR" ]; then bin="$COMPACT_LAB_ZKIR"; fi',
    "roots=()",
    '[ -n "${COMPACT_DIRECTORY:-}" ] && roots+=("$COMPACT_DIRECTORY")',
    'roots+=("$HOME/.compact" "${XDG_DATA_HOME:-$HOME/.local/share}/compact" "$HOME/.local/share/compact")',
    'if [ -z "$bin" ]; then',
    '  for root in "${roots[@]}"; do',
    '    vdir="$root/versions/$ver"',
    '    [ -d "$vdir" ] || continue',
    '    for d in "$vdir"/*/; do',
    '      [ -d "$d" ] || continue',
    '      for name in "${names[@]}"; do',
    '        if [ -f "$d$name" ]; then bin="$d$name"; break; fi',
    "      done",
    '      [ -n "$bin" ] && break',
    "    done",
    '    [ -n "$bin" ] && break',
    "  done",
    "fi",
    'if [ -z "$bin" ]; then',
    '  for name in "${names[@]}"; do',
    '    if command -v "$name" >/dev/null 2>&1; then bin="$(command -v "$name")"; break; fi',
    "  done",
    "fi",
    'if [ -z "$bin" ]; then echo "zkir binary (${names[*]}) not found for toolchain $ver under $HOME/.compact/versions/$ver" >&2; exit 77; fi',
    'echo "zkir binary: $bin" >&2',
    'exec "$bin" mock-compile-many "$zkir_dir"',
  ].join("\n");
  return await runCommand(
    compiler.command,
    [...wslBaseArgs(compiler), "--exec", "bash", "-lc", script],
    { env, timeoutMs, maxOutputBytes: 2 * 1024 * 1024, ...(signal ? { signal } : {}) },
  );
}

/** Run the toolchain's `zkir` binary to measure k/rows for every circuit. */
export async function measureCircuitsWithZkir(
  options: MeasureCircuitsOptions,
): Promise<ZkirMeasurementResult> {
  const env = options.env ?? process.env;
  const outputDir = path.resolve(options.outputDir);
  const zkirDir = path.join(outputDir, "zkir");
  const files = listZkirFiles(zkirDir);
  if (files.length === 0) {
    return { ok: false, circuits: [], hadZkirFiles: false, error: "no .zkir files to measure" };
  }
  const irMajor = detectZkirIrMajor(zkirDir, files);
  if (irMajor === undefined) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      error: "could not determine the .zkir IR version (no JSON version header in zkir files)",
    };
  }
  const version =
    normalizeVersion(options.toolchainVersion) ?? normalizeVersion(readCompiledToolchainVersion(outputDir));
  if (!version) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      error: "Compact toolchain version is unknown (compiler/contract-info.json is missing)",
    };
  }
  const candidates = candidateBinaries(irMajor);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let run: RunResult;
  let binaryLabel: string;
  // zkir writes a .bzkir next to every .zkir it reads. Measure a copy so that
  // inspecting a build never changes it.
  let workDir: string;
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-lab-zkir-"));
  } catch (error) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      error: `could not create a temporary directory for zkir: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    for (const file of files) fs.copyFileSync(path.join(zkirDir, file), path.join(workDir, file));
    if (options.compiler?.kind === "wsl") {
      const compiler: ResolvedCompiler = {
        kind: "wsl",
        command: options.compiler.command ?? "wsl.exe",
        label: "compact",
        viaEnv: false,
        ...(options.compiler.wslDistro ? { wslDistro: options.compiler.wslDistro } : {}),
      };
      const zkirDirWsl = await toWslPath(compiler, workDir);
      binaryLabel = `zkir in WSL (${candidates[0]})`;
      run = await measureInWsl(compiler, version, candidates, zkirDirWsl, env, timeoutMs, options.signal);
    } else {
      const located = locateNativeBinary(version, candidates, options.compiler?.command, env);
      if (!located.binary) {
        return {
          ok: false,
          circuits: [],
          hadZkirFiles: true,
          error:
            located.note ??
            `zkir binary (${candidates.join(", ")}) not found for Compact toolchain ${version}; searched ` +
              (located.searched.length > 0 ? located.searched.join(", ") : "(no directories)"),
        };
      }
      binaryLabel = located.binary;
      run = await runCommand(located.binary, ["mock-compile-many", workDir], {
        env,
        timeoutMs,
        maxOutputBytes: 2 * 1024 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  } catch (error) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      error: `could not prepare the .zkir files for measuring: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory must not fail the measurement.
    }
  }

  const output = cleanOutput(`${run.stderr}\n${run.stdout}`);
  if (run.error && !run.timedOut) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      binary: binaryLabel,
      error: `could not run ${binaryLabel}: ${run.error}`,
    };
  }
  if (run.timedOut) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      binary: binaryLabel,
      error: `zkir mock-compile-many timed out after ${timeoutMs} ms`,
    };
  }
  if (run.exitCode !== 0) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      binary: binaryLabel,
      error: `zkir mock-compile-many exited with code ${run.exitCode ?? "unknown"}: ${clip(output)}`,
    };
  }
  const parsed = parseReportOrError(output);
  if (parsed.error) {
    return {
      ok: false,
      circuits: [],
      hadZkirFiles: true,
      binary: binaryLabel,
      error: parsed.error,
    };
  }
  return { ok: true, circuits: parsed.circuits, hadZkirFiles: true, binary: binaryLabel };
}

/** Merge measured k/rows into compiler-reported circuits, preserving names. */
export function mergeCircuitMetrics(
  existing: readonly CircuitCompileInfo[],
  measured: readonly CircuitCompileInfo[],
): CircuitCompileInfo[] {
  const merged: CircuitCompileInfo[] = existing.map((circuit) => ({ ...circuit }));
  for (const metric of measured) {
    const found = merged.find((circuit) => circuit.name === metric.name);
    if (found) {
      if (metric.k !== undefined) found.k = metric.k;
      if (metric.rows !== undefined) found.rows = metric.rows;
    } else {
      merged.push({
        name: metric.name,
        ...(metric.k !== undefined ? { k: metric.k } : {}),
        ...(metric.rows !== undefined ? { rows: metric.rows } : {}),
      });
    }
  }
  return merged;
}
