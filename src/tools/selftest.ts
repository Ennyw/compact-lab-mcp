import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  describeCompiler,
  getCompilerVersion,
  resolveCompiler,
  type CompilerKind,
} from "../lib/compiler.js";
import { formatDiagnosticLine } from "../lib/format.js";
import { SERVER_NAME, SERVER_VERSION } from "../version.js";
import { compileContract } from "./compile.js";

/**
 * Minimal contract used only by the compile self-test. Mirrors
 * examples/hello.compact. The pragma is open-ended because an exact version makes
 * the probe fail on every new language release, on a perfectly good toolchain.
 */
export const SELF_TEST_SOURCE = `pragma language_version >= 0.20;

export ledger message: Opaque<"string">;

export circuit storeMessage(newMessage: Opaque<"string">): [] {
  message = disclose(newMessage);
}
`;

export interface SelfTestProbe {
  attempted: boolean;
  ok: boolean;
  message: string;
  durationMs?: number;
  circuits?: number;
  artifactsOkFiles?: number;
  artifactsTotalFiles?: number;
  error?: string;
  diagnostics?: string[];
}

export interface SelfTestResult {
  ok: boolean;
  server: { name: string; version: string };
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  compiler: {
    available: boolean;
    kind?: CompilerKind;
    detected?: string;
    command?: string;
    version?: string;
    hint?: string;
  };
  probe: SelfTestProbe;
  /** Paste-able plain-text report for bug reports and CI logs. */
  report: string;
}

export async function runSelfTest(options: { timeoutMs?: number } = {}): Promise<SelfTestResult> {
  const resolution = await resolveCompiler();
  const compiler: SelfTestResult["compiler"] = { available: false };

  if (resolution.compiler) {
    const versionInfo = await getCompilerVersion(resolution.compiler);
    compiler.available = true;
    compiler.kind = resolution.compiler.kind;
    compiler.detected = describeCompiler(resolution.compiler) ?? resolution.compiler.label;
    compiler.command = resolution.compiler.command;
    if (versionInfo.version) compiler.version = versionInfo.version;
  }
  if (resolution.hint) compiler.hint = resolution.hint;

  let probe: SelfTestProbe;
  if (!resolution.compiler) {
    probe = { attempted: false, ok: false, message: "skipped: no Compact compiler found" };
  } else {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "compact-lab-selftest-"));
    try {
      const sourcePath = path.join(tempRoot, "probe.compact");
      await fsp.writeFile(sourcePath, SELF_TEST_SOURCE, "utf8");
      const result = await compileContract({
        source_path: sourcePath,
        output_dir: path.join(tempRoot, "out"),
        skip_zk: true,
        ...(options.timeoutMs !== undefined ? { timeout_ms: options.timeoutMs } : {}),
      });
      if (result.ok) {
        const seconds = result.durationMs !== undefined ? (result.durationMs / 1000).toFixed(2) : "?";
        const okFiles = result.stats?.totals.okFiles;
        const totalFiles = result.stats?.totals.files;
        probe = {
          attempted: true,
          ok: true,
          message:
            `compiled probe.compact in ${seconds}s — ${result.circuits.length} circuit(s)` +
            (result.stats ? `, ${okFiles ?? 0}/${totalFiles ?? 0} manifest file(s) verified` : ""),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          circuits: result.circuits.length,
          ...(okFiles !== undefined ? { artifactsOkFiles: okFiles } : {}),
          ...(totalFiles !== undefined ? { artifactsTotalFiles: totalFiles } : {}),
        };
      } else {
        const diagnostics = result.diagnostics.slice(0, 5).map((diagnostic) => formatDiagnosticLine(diagnostic));
        probe = {
          attempted: true,
          ok: false,
          message: `compile probe failed: ${result.error ?? "unknown error"}`,
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
        };
      }
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {
        // Temp cleanup failure must not turn a passing probe into a failure.
      });
    }
  }

  const ok = compiler.available && probe.ok;
  const lines: string[] = [
    "Compact Lab self-test",
    `server: ${SERVER_NAME} ${SERVER_VERSION}`,
    `platform: ${process.platform} ${process.arch}, Node ${process.version}`,
    `compiler: ${
      compiler.available
        ? `${compiler.detected ?? "found"}${compiler.version ? ` (${compiler.version})` : ""}`
        : "NOT FOUND"
    }`,
    `compile probe: ${probe.message}`,
    ...(probe.diagnostics ?? []).map((line) => `  ${line}`),
    `result: ${ok ? "PASS" : "FAIL"}`,
    ...(!compiler.available && compiler.hint ? [`hint: ${compiler.hint}`] : []),
  ];

  return {
    ok,
    server: { name: SERVER_NAME, version: SERVER_VERSION },
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    compiler,
    probe,
    report: lines.join("\n"),
  };
}
