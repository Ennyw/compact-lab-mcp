import fs from "node:fs";
import path from "node:path";
import { cleanOutput, runCommand } from "./run.js";

export type CompilerKind = "compact" | "compactc" | "wsl";

export interface ResolvedCompiler {
  kind: CompilerKind;
  /** Executable that will actually be spawned (native compiler or wsl.exe). */
  command: string;
  /** Name of the compiler inside WSL (always "compact" today). */
  label: string;
  /** Distro passed to `wsl.exe -d`; undefined means the default distro. */
  wslDistro?: string;
  viaEnv: boolean;
}

export interface WslInfo {
  checked: boolean;
  executable: string | null;
  available: boolean;
  distros: string[];
  error?: string;
}

export interface CompilerResolution {
  compiler: ResolvedCompiler | null;
  /** Human-readable list of places that were probed, for diagnostics. */
  checked: string[];
  windows: {
    compactExeCollision: boolean;
    wsl: WslInfo;
  };
  hint?: string;
  envOverride?: string;
  envError?: string;
}

const INSTALL_URL = "https://docs.midnight.network/getting-started/installation";

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    const ext = path.extname(candidate).toLowerCase();
    if (platform !== "win32") {
      // Node scripts are launched through `node`, so they do not need the
      // executable bit set (handy for test doubles and checked-in wrappers).
      if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs") {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function findOnPath(
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  for (const dir of pathDirs(env)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isWindowsSystemCompact(candidate: string): boolean {
  if (process.platform !== "win32") return false;
  if (path.basename(candidate).toLowerCase() !== "compact.exe") return false;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  return (
    samePath(candidate, path.join(systemRoot, "System32", "compact.exe")) ||
    samePath(candidate, path.join(systemRoot, "SysWOW64", "compact.exe"))
  );
}

// A real distribution name is a single token such as "Ubuntu", "Ubuntu-24.04"
// or "docker-desktop". Requiring that shape rejects help/usage text that the
// inbox wsl.exe prints instead of a list when no distro is installed.
const RE_WSL_DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function looksLikeWslUsage(text: string): boolean {
  return /\bUsage:\s*wsl(?:\.exe)?\b/i.test(text) || /--install\s+<Options>/i.test(text);
}

export function parseWslDistroList(raw: string): string[] {
  return cleanOutput(raw)
    .split("\n")
    .map((line) => line.replace(/^\*\s*/, "").replace(/\r/g, "").trim())
    .filter((line) => RE_WSL_DISTRO_NAME.test(line));
}

export interface WslProbe {
  distros: string[];
  error?: string;
}

/**
 * Interpret the result of `wsl.exe -l -q`. Output is unreliable across WSL
 * versions: without a distribution the inbox stub prints its full help text on
 * stdout (UTF-16LE) and exits 1, while newer builds print a message on stderr
 * and exit 0. Only an exit code 0 with at least one plausible distro name means
 * WSL can actually be used.
 */
export function interpretWslProbe(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  timedOut = false,
): WslProbe {
  if (timedOut) return { distros: [], error: "wsl.exe -l -q timed out" };
  const out = cleanOutput(stdout);
  const err = cleanOutput(stderr);
  const firstLine = (text: string): string | undefined =>
    text
      .split("\n")
      .map((line) => line.replace(/\r/g, "").trim())
      .find((line) => line.length > 0);

  if (looksLikeWslUsage(out) || looksLikeWslUsage(err)) {
    return {
      distros: [],
      error:
        "WSL is installed but has no usable Linux distribution (wsl.exe -l -q printed usage/help instead of a distribution list)",
    };
  }

  const distros = exitCode === 0 ? parseWslDistroList(out) : [];
  if (exitCode === 0 && distros.length > 0) return { distros };

  const error =
    exitCode !== 0
      ? (firstLine(err) ?? firstLine(out) ?? `wsl.exe -l -q exited with code ${exitCode ?? "unknown"}`)
      : (firstLine(err) ?? "no WSL distributions are installed");
  return { distros: [], error };
}

export async function inspectWsl(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WslInfo> {
  if (process.platform !== "win32") {
    return { checked: false, executable: null, available: false, distros: [] };
  }

  const systemRoot = env.SystemRoot ?? env.WINDIR ?? "C:\\Windows";
  const explicit = path.join(systemRoot, "System32", "wsl.exe");
  const executable = fs.existsSync(explicit) ? explicit : findOnPath(["wsl.exe"], env, "win32");
  if (!executable) {
    return {
      checked: true,
      executable: null,
      available: false,
      distros: [],
      error: "wsl.exe not found",
    };
  }

  const result = await runCommand(executable, ["-l", "-q"], {
    env,
    timeoutMs: 8_000,
    maxOutputBytes: 64 * 1024,
  });
  const probe = interpretWslProbe(result.stdout, result.stderr, result.exitCode, result.timedOut);
  return {
    checked: true,
    executable,
    available: probe.distros.length > 0,
    distros: probe.distros,
    ...(probe.error ? { error: probe.error } : {}),
  };
}

function windowsPathHint(hasCollision: boolean, wsl: WslInfo): string {
  const parts: string[] = [];
  if (hasCollision) {
    parts.push(
      "`compact` on PATH resolves to Windows' built-in compact.exe (a filesystem compression tool), not the Midnight Compact compiler.",
    );
  }
  parts.push(
    "The Midnight Compact compiler has no native Windows build. Install WSL2 with a Linux distro, then install the Compact toolchain inside WSL " +
      `(${INSTALL_URL}). Compact Lab runs \`compact compile\` through WSL automatically ` +
      "(set COMPACT_LAB_WSL_DISTRO to pick a distro). Alternatively set COMPACT_LAB_COMPILER to a wrapper executable.",
  );
  if (wsl.checked && !wsl.available && wsl.error) {
    parts.push(`WSL probe: ${wsl.error}`);
  }
  return parts.join(" ");
}

function resolveEnvCompiler(env: NodeJS.ProcessEnv): {
  compiler: ResolvedCompiler | null;
  error?: string;
} {
  const raw = (env.COMPACT_LAB_COMPILER ?? "").trim();
  if (!raw) return { compiler: null };
  const unquoted = raw.replace(/^"(.*)"$/, "$1");
  const hasPathSeparator = /[\\/]/.test(unquoted) || /^[A-Za-z]:/.test(unquoted);
  let command: string | null = null;

  if (hasPathSeparator || fs.existsSync(unquoted)) {
    const absolute = path.resolve(unquoted);
    if (isExecutableFile(absolute, process.platform)) command = absolute;
  }
  if (!command) command = findOnPath([unquoted], env, process.platform);
  if (!command) {
    return { compiler: null, error: `COMPACT_LAB_COMPILER does not point to an executable file: ${raw}` };
  }

  const kindOverride = (env.COMPACT_LAB_COMPILER_KIND ?? "").trim().toLowerCase();
  const base = path.basename(command).toLowerCase();
  const kind: CompilerKind =
    kindOverride === "compactc" || (kindOverride !== "compact" && base.startsWith("compactc"))
      ? "compactc"
      : "compact";
  return {
    compiler: {
      kind,
      command,
      label: kind,
      viaEnv: true,
    },
  };
}

export async function resolveCompiler(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CompilerResolution> {
  const checked: string[] = [];
  const windows = {
    compactExeCollision: false,
    wsl: { checked: false, executable: null, available: false, distros: [] } as WslInfo,
  };

  const envOverride = env.COMPACT_LAB_COMPILER;
  const envCompiler = resolveEnvCompiler(env);
  if (envCompiler.compiler) {
    return { compiler: envCompiler.compiler, checked: ["COMPACT_LAB_COMPILER"], windows, envOverride };
  }
  if (envCompiler.error) {
    return {
      compiler: null,
      checked: ["COMPACT_LAB_COMPILER"],
      windows,
      envOverride,
      envError: envCompiler.error,
      hint:
        `${envCompiler.error} Fix COMPACT_LAB_COMPILER (or unset it to auto-detect the Compact compiler). ` +
        `The Compact compiler can be installed from ${INSTALL_URL}.`,
    };
  }

  if (process.platform === "win32") {
    const preferred = pathDirs(env).flatMap((dir) => [
      path.join(dir, "compact.cmd"),
      path.join(dir, "compact.exe"),
      path.join(dir, "compact.bat"),
    ]);
    // Identify the built-in compact.exe even if a later candidate wins.
    for (const candidate of preferred) {
      if (isExecutableFile(candidate, "win32") && isWindowsSystemCompact(candidate)) {
        windows.compactExeCollision = true;
      }
    }
    for (const dir of pathDirs(env)) {
      for (const name of ["compact.cmd", "compact.exe", "compact.bat"]) {
        const candidate = path.join(dir, name);
        if (!isExecutableFile(candidate, "win32")) continue;
        if (isWindowsSystemCompact(candidate)) continue;
        checked.push(candidate);
        return {
          compiler: { kind: "compact", command: candidate, label: "compact", viaEnv: false },
          checked,
          windows,
          ...(envCompiler.error ? { envError: envCompiler.error } : {}),
        };
      }
      for (const name of ["compactc.cmd", "compactc.exe", "compactc.bat"]) {
        const candidate = path.join(dir, name);
        if (!isExecutableFile(candidate, "win32")) continue;
        checked.push(candidate);
        return {
          compiler: { kind: "compactc", command: candidate, label: "compactc", viaEnv: false },
          checked,
          windows,
          ...(envCompiler.error ? { envError: envCompiler.error } : {}),
        };
      }
    }

    windows.wsl = await inspectWsl(env);
    if (windows.wsl.available && windows.wsl.executable) {
      const distro = (env.COMPACT_LAB_WSL_DISTRO ?? "").trim() || undefined;
      const compiler: ResolvedCompiler = {
        kind: "wsl",
        command: windows.wsl.executable,
        label: "compact",
        viaEnv: false,
        ...(distro ? { wslDistro: distro } : {}),
      };
      checked.push(
        distro
          ? `wsl.exe -d ${distro} compact compile`
          : "wsl.exe (default distro) compact compile",
      );
      return { compiler, checked, windows };
    }

    return {
      compiler: null,
      checked,
      windows,
      hint: windowsPathHint(windows.compactExeCollision, windows.wsl),
      ...(envCompiler.error ? { envError: envCompiler.error } : {}),
    };
  }

  // macOS / Linux: prefer the `compact` CLI, then the raw `compactc` compiler.
  for (const [name, kind] of [
    ["compact", "compact"],
    ["compactc", "compactc"],
  ] as const) {
    const found = findOnPath([name], env, process.platform);
    if (found) {
      checked.push(found);
      return {
        compiler: { kind, command: found, label: name, viaEnv: false },
        checked,
        windows,
        ...(envCompiler.error ? { envError: envCompiler.error } : {}),
      };
    }
  }

  return {
    compiler: null,
    checked,
    windows,
    hint:
      `Compact compiler not found on PATH. Install the Compact toolchain (${INSTALL_URL}), ` +
      "restart the MCP server so it picks up the updated PATH, or set COMPACT_LAB_COMPILER to the compiler executable.",
    ...(envCompiler.error ? { envError: envCompiler.error } : {}),
  };
}

/**
 * Arguments that select the distro. Follow them with `--exec`, not `--`: `--`
 * hands the command line to the distro's default shell, which strips the
 * backslashes from Windows paths and expands `$variables` a second time.
 */
export function wslBaseArgs(compiler: ResolvedCompiler): string[] {
  return compiler.wslDistro ? ["-d", compiler.wslDistro] : [];
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function manualWindowsToWslPath(winPath: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(winPath);
  if (match) {
    return `/mnt/${match[1]!.toLowerCase()}/${match[2]!.replace(/\\/g, "/")}`;
  }
  return winPath.replace(/\\/g, "/");
}

export async function toWslPath(compiler: ResolvedCompiler, winPath: string): Promise<string> {
  const result = await runCommand(
    compiler.command,
    [...wslBaseArgs(compiler), "--exec", "wslpath", "-a", "-u", winPath],
    { timeoutMs: 10_000, maxOutputBytes: 16 * 1024 },
  );
  const translated = cleanOutput(result.stdout).trim();
  if (result.exitCode === 0 && result.stderr.trim() === "" && translated.startsWith("/")) {
    return translated;
  }
  return manualWindowsToWslPath(winPath);
}

export interface CompilerVersionInfo {
  version?: string;
  error?: string;
}

export async function getCompilerVersion(
  compiler: ResolvedCompiler,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CompilerVersionInfo> {
  const result =
    compiler.kind === "wsl"
      ? await runCommand(
          compiler.command,
          [...wslBaseArgs(compiler), "--exec", "bash", "-lc", "compact --version"],
          { env, timeoutMs: 15_000, maxOutputBytes: 64 * 1024 },
        )
      : await runCommand(compiler.command, ["--version"], {
          env,
          timeoutMs: 15_000,
          maxOutputBytes: 64 * 1024,
        });

  const output = cleanOutput(`${result.stdout}\n${result.stderr}`)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (result.exitCode === 0 && output.length > 0) {
    return { version: output[0] };
  }
  const error = result.error
    ? result.error
    : result.timedOut
      ? "compiler --version timed out"
      : output[0] ?? `compiler --version exited with code ${result.exitCode ?? "unknown"}`;
  return { error };
}

export interface CompilePlanOptions {
  sourcePath: string;
  outputDir: string;
  skipZk: boolean;
  version?: string;
}

export interface CompilePlan {
  command: string;
  args: string[];
  kind: CompilerKind;
  /** Human-readable command that was (or would be) run. */
  display: string;
  warnings: string[];
}

export async function buildCompilePlan(
  compiler: ResolvedCompiler,
  options: CompilePlanOptions,
): Promise<CompilePlan> {
  const warnings: string[] = [];
  const flags = options.skipZk ? ["--skip-zk"] : [];
  const version = options.version?.trim();

  if (compiler.kind === "wsl") {
    const source = await toWslPath(compiler, options.sourcePath);
    const target = await toWslPath(compiler, options.outputDir);
    const cliArgs = ["compile"];
    if (version) cliArgs.push(`+${version.replace(/^\+/, "")}`);
    cliArgs.push(...flags, source, target);
    const script = `compact ${cliArgs.map(shellQuote).join(" ")}`;
    return {
      command: compiler.command,
      args: [...wslBaseArgs(compiler), "--exec", "bash", "-lc", script],
      kind: compiler.kind,
      display: `wsl ${compiler.wslDistro ? `-d ${compiler.wslDistro} ` : ""}compact compile${flags.length ? " --skip-zk" : ""}`,
      warnings,
    };
  }

  if (compiler.kind === "compactc") {
    if (version) {
      warnings.push("compilerVersion was ignored because the compiler is invoked directly as compactc.");
    }
    return {
      command: compiler.command,
      args: [...flags, options.sourcePath, options.outputDir],
      kind: compiler.kind,
      display: "compactc",
      warnings,
    };
  }

  const args = ["compile"];
  if (version) args.push(`+${version.replace(/^\+/, "")}`);
  args.push(...flags, options.sourcePath, options.outputDir);
  return {
    command: compiler.command,
    args,
    kind: compiler.kind,
    display: compiler.viaEnv ? `COMPACT_LAB_COMPILER compile${flags.length ? " --skip-zk" : ""}` : "compact compile",
    warnings,
  };
}

export function describeCompiler(compiler: ResolvedCompiler | null): string | null {
  if (!compiler) return null;
  if (compiler.kind === "wsl") return "WSL compact compiler";
  return compiler.viaEnv ? `COMPACT_LAB_COMPILER (${compiler.kind})` : compiler.command;
}
