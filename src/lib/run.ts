import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Stops the command (and everything it started) when aborted. */
  signal?: AbortSignal;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** True when the caller's AbortSignal stopped the command. */
  cancelled: boolean;
  durationMs: number;
  error?: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

interface SpawnPlan {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function quoteForCmd(value: string): string {
  // cmd.exe has its own quoting rules; wrapping in double quotes and escaping
  // embedded quotes is enough for the paths and compiler flags we pass.
  return `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Node cannot spawn `.cmd`/`.bat` files directly and cannot execute `.mjs`
 * scripts by path on Windows. Normalise both here so the rest of the code can
 * just talk about "the compiler command".
 */
export function planSpawn(command: string, args: string[]): SpawnPlan {
  const ext = path.extname(command).toLowerCase();

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { file: process.execPath, args: [command, ...args] };
  }

  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    const line = `"${[command, ...args].map(quoteForCmd).join(" ")}"`;
    return {
      file: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", line],
      windowsVerbatimArguments: true,
    };
  }

  return { file: command, args };
}

/** Characters that end a quoted cmd.exe argument and could start another command. */
const CMD_UNSAFE = /["\r\n]/;

const running = new Set<ChildProcess>();
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Kill a command together with everything it started. `compact` runs `compactc`,
 * which runs `zkir`; killing only the first leaves the others using CPU.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    spawnSync(path.join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5_000,
    });
  } else {
    try {
      // The child leads its own process group (see `detached` below).
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group has already exited.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

function killAllRunning(): void {
  for (const child of running) killTree(child);
}

function onExitSignal(signal: NodeJS.Signals): void {
  killAllRunning();
  for (const name of EXIT_SIGNALS) process.removeListener(name, onExitSignal);
  process.kill(process.pid, signal);
}

/**
 * Commands run in their own process group, so Ctrl-C no longer reaches them by
 * itself. While any are running, take them down with this process.
 */
function track(child: ChildProcess): void {
  if (running.size === 0) {
    process.on("exit", killAllRunning);
    for (const name of EXIT_SIGNALS) process.on(name, onExitSignal);
  }
  running.add(child);
}

function untrack(child: ChildProcess): void {
  if (!running.delete(child) || running.size > 0) return;
  process.removeListener("exit", killAllRunning);
  for (const name of EXIT_SIGNALS) process.removeListener(name, onExitSignal);
}

/**
 * Run a child process, capture stdout/stderr, enforce a timeout and never
 * reject for a non-zero exit code.
 */
export function runCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const plan = planSpawn(command, args);
    // Decoded once at the end: a chunk can end in the middle of a character.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;

    const append = (chunk: Buffer, which: "stdout" | "stderr") => {
      if (which === "stdout") {
        if (stdoutBytes >= maxOutputBytes) {
          stdoutTruncated = true;
          return;
        }
        const room = maxOutputBytes - stdoutBytes;
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stdoutBytes += slice.length;
        stdoutChunks.push(slice);
        if (chunk.length > room) stdoutTruncated = true;
      } else {
        if (stderrBytes >= maxOutputBytes) {
          stderrTruncated = true;
          return;
        }
        const room = maxOutputBytes - stderrBytes;
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
        stderrBytes += slice.length;
        stderrChunks.push(slice);
        if (chunk.length > room) stderrTruncated = true;
      }
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      error?: string,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (child) untrack(child);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        signal,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt,
        ...(error !== undefined ? { error } : {}),
        stdoutTruncated,
        stderrTruncated,
      });
    };

    const stop = (reason: string): void => {
      if (child) killTree(child);
      // Give the close event a moment, but do not hang forever if something
      // outside the process tree still holds the pipes open.
      setTimeout(() => finish(null, null, reason), 2_000).unref();
    };

    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      stop("Cancelled");
    };

    if (options.signal?.aborted) {
      cancelled = true;
      finish(null, null, "Cancelled");
      return;
    }
    if (plan.windowsVerbatimArguments && args.some((arg) => CMD_UNSAFE.test(arg))) {
      finish(null, null, "Refusing to pass an argument containing quotes or line breaks to a .cmd/.bat file");
      return;
    }

    try {
      child = spawn(plan.file, plan.args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        windowsHide: true,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: plan.windowsVerbatimArguments ?? false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(null, null, error instanceof Error ? error.message : String(error));
      return;
    }

    track(child);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "stderr"));

    child.on("error", (error) => finish(null, null, error.message));
    // taskkill makes Windows report exit code 1 for a command we stopped, which
    // would look like the command's own result.
    child.on("close", (code, signal) => finish(timedOut || cancelled ? null : code, signal));

    timer = setTimeout(() => {
      timedOut = true;
      stop(`Timed out after ${timeoutMs} ms`);
    }, timeoutMs);
  });
}

/**
 * Normalise process output for parsing: strip BOMs/NULs (WSL and some Windows
 * tools emit UTF-16-ish output), CRLF and ANSI escapes.
 */
export function cleanOutput(value: string): string {
  return stripAnsi(value.replace(/^\uFEFF/, "").replace(/\0/g, "")).replace(/\r\n?/g, "\n");
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, "");
}
