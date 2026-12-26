import fsp from "node:fs/promises";
import path from "node:path";
import { renderReportPage } from "./lib/report-page.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";
import { compareDesigns } from "./tools/compare.js";
import { compileContract, formatCompileResultText } from "./tools/compile.js";
import { getCompilerInfo } from "./tools/compiler-info.js";
import { getDevnetStatus } from "./tools/devnet.js";
import { getReadiness } from "./tools/readiness.js";
import { getCircuitStats } from "./tools/stats.js";

export const USAGE = `${SERVER_NAME} ${SERVER_VERSION}

MCP server (stdio) and CLI for the Midnight Compact dev loop: compile
contracts, inspect circuit/key costs, compare builds and designs, gate cost
budgets, run a compiler self-test and probe the local devnet.

Usage:
  compact-lab-mcp                              Start the MCP server (stdio transport)
  compact-lab-mcp compile <source> [options]   Compile a .compact file
  compact-lab-mcp stats <outputDir> [options]  Inspect compiled artifacts / diff a baseline
  compact-lab-mcp check <source|outDir> [opts] One-verdict readiness check (artifacts + gates + devnet)
  compact-lab-mcp compare <a.compact> <b.compact> [options]  Compile and compare two designs
  compact-lab-mcp report <outputDir> [--out <file>]  Draw what each proof costs, as a web page
  compact-lab-mcp doctor [--self-test] [--json]  Check compiler setup / run compile self-test
  compact-lab-mcp devnet [options]             Probe node, indexer and proof server
  compact-lab-mcp --help | --version

Compile options:
  --output-dir <dir>        Target directory (default: <source dir>/managed/<name>)
  --skip-zk                 Skip proving/verifying key generation
  --compiler-version <v>    Toolchain version (+v) for the compact CLI
  --timeout-ms <n>          Timeout in milliseconds (1000-600000)
  --json                    Print structured JSON instead of text

Stats options:
  --baseline <dir>          Compare against another compiled output
  --source <file>           Flag stale builds (source newer than artifacts)
  --budget <file>           Enforce nite-zk style zk-budget.json per-circuit maxK ceilings
  --max-k <n>               Fail if any circuit's k exceeds n
  --max-prover-bytes <n>    Fail if total prover key size exceeds n bytes
  --fail-on-growth          Fail if any circuit present in both builds grew vs --baseline
  --json                    Print structured JSON

Check options (target ending in .compact is compiled first; anything else is an output dir):
  --output-dir <dir>        Compiled output directory (with a .compact target)
  --skip-zk                 Faster compile without proving keys (with a .compact target)
  --compiler-version <v>    Toolchain version (+v) for the compact CLI (with a .compact target)
  --compile-timeout-ms <n>  Compiler timeout in milliseconds (1000-600000, with a .compact target)
  --source <file>           Flag stale builds when checking an output dir against its .compact source
  --baseline <dir>          Compare against another compiled output
  --budget <file>           Enforce zk-budget.json per-circuit maxK ceilings
  --max-k <n>               Fail if any circuit's k exceeds n
  --max-prover-bytes <n>    Fail if total prover key size exceeds n bytes
  --fail-on-growth          Fail if any shared circuit grew vs --baseline
  --no-devnet               Skip the node/indexer/proof-server probes
  --node-url / --indexer-url / --proof-server-url <url>  Devnet endpoints
  --timeout-ms <n>          Devnet probe timeout per request (250-30000)
  --json                    Print structured JSON

Compare options:
  --skip-zk                 Faster compile without proving keys
  --compiler-version <v>    Toolchain version (+v) for the compact CLI
  --timeout-ms <n>          Per-compile timeout in milliseconds (1000-600000)
  --json                    Print structured JSON

Report options:
  --out <file>              Where to write the page (default: compact-report.html)

Devnet options:
  --node-url <url>          Node JSON-RPC URL        (env MIDNIGHT_NODE_URL, default http://localhost:9944)
  --indexer-url <url>       Indexer GraphQL URL      (env MIDNIGHT_INDEXER_URL, default http://localhost:8088/api/v4/graphql)
  --proof-server-url <url>  Proof server URL         (env MIDNIGHT_PROOF_SERVER_URL, default http://localhost:6300)
  --timeout-ms <n>          Per-request timeout in milliseconds (250-30000)
  --json                    Print structured JSON

Exit codes: 0 success, 1 failure, 2 cost gate violated or usage error.

Environment:
  COMPACT_LAB_COMPILER         Path to a compact-compatible compiler executable
                               (or to a .mjs/.js wrapper; also set
                               COMPACT_LAB_COMPILER_KIND=compactc if it is the
                               raw compactc compiler rather than the compact CLI)
  COMPACT_LAB_WSL_DISTRO       WSL distro to use on Windows (default: WSL default)
  COMPACT_LAB_COMPILER_KIND    "compact" or "compactc" for COMPACT_LAB_COMPILER
  MIDNIGHT_NODE_URL            Default node URL for devnet
  MIDNIGHT_INDEXER_URL         Default indexer URL for devnet
  MIDNIGHT_PROOF_SERVER_URL    Default proof server URL for devnet

MCP client configuration (e.g. Claude Desktop / Claude Code / Cursor):
  command: node
  args: ["<path-to>/compact-lab-mcp/dist/index.js"]
`;

class CliUsageError extends Error {}

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseCommandArgs(argv: string[], valueFlags: string[], booleanFlags: string[]): ParsedArgs {
  const valueSet = new Set(valueFlags);
  const booleanSet = new Set(booleanFlags);
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (booleanSet.has(name)) {
      if (inline !== undefined) throw new CliUsageError(`${name} does not take a value`);
      booleans.add(name);
      continue;
    }
    if (!valueSet.has(name)) throw new CliUsageError(`unknown option: ${name}`);
    if (values.has(name)) throw new CliUsageError(`option ${name} was given more than once`);
    let value = inline;
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CliUsageError(`option ${name} requires a value`);
      }
      index += 1;
    }
    if (value === "") throw new CliUsageError(`option ${name} requires a non-empty value`);
    values.set(name, value);
  }
  return { positionals, values, booleans };
}

function parseIntegerOption(name: string, raw: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw)) throw new CliUsageError(`${name} expects an integer, got "${raw}"`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliUsageError(`${name} must be between ${min} and ${max}, got ${raw}`);
  }
  return value;
}

function writeOut(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function writeErr(text: string): void {
  process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function runCompile(argv: string[]): Promise<number> {
  const { positionals, values, booleans } = parseCommandArgs(
    argv,
    ["--output-dir", "--compiler-version", "--timeout-ms"],
    ["--skip-zk", "--json"],
  );
  if (positionals.length !== 1) throw new CliUsageError("compile expects exactly one <source> path");
  const timeoutRaw = values.get("--timeout-ms");
  const timeoutMs = timeoutRaw !== undefined ? parseIntegerOption("--timeout-ms", timeoutRaw, 1000, 600000) : undefined;
  const outputDir = values.get("--output-dir");
  const compilerVersion = values.get("--compiler-version");

  const result = await compileContract({
    source_path: positionals[0]!,
    ...(outputDir !== undefined ? { output_dir: outputDir } : {}),
    ...(booleans.has("--skip-zk") ? { skip_zk: true } : {}),
    ...(compilerVersion !== undefined ? { compiler_version: compilerVersion } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  });

  if (booleans.has("--json")) writeJson(result);
  else if (result.ok) writeOut(formatCompileResultText(result));
  else writeErr(formatCompileResultText(result));
  return result.ok ? 0 : 1;
}

async function runStats(argv: string[]): Promise<number> {
  const { positionals, values, booleans } = parseCommandArgs(
    argv,
    ["--baseline", "--max-k", "--max-prover-bytes", "--budget", "--source"],
    ["--fail-on-growth", "--json"],
  );
  if (positionals.length !== 1) throw new CliUsageError("stats expects exactly one <outputDir> path");
  const baseline = values.get("--baseline");
  const failOnGrowth = booleans.has("--fail-on-growth");
  if (failOnGrowth && baseline === undefined) {
    throw new CliUsageError("--fail-on-growth requires --baseline <dir>");
  }
  const maxKRaw = values.get("--max-k");
  const maxProverRaw = values.get("--max-prover-bytes");
  const maxK = maxKRaw !== undefined ? parseIntegerOption("--max-k", maxKRaw, 0, 100) : undefined;
  const maxProverBytes =
    maxProverRaw !== undefined ? parseIntegerOption("--max-prover-bytes", maxProverRaw, 0, Number.MAX_SAFE_INTEGER) : undefined;
  const budget = values.get("--budget");
  const source = values.get("--source");
  const json = booleans.has("--json");

  const outcome = await getCircuitStats({
    output_dir: positionals[0]!,
    ...(baseline !== undefined ? { baseline_dir: baseline } : {}),
    ...(source !== undefined ? { source_path: source } : {}),
    ...(budget !== undefined ? { budget_file: budget } : {}),
    ...(maxK !== undefined ? { max_k: maxK } : {}),
    ...(maxProverBytes !== undefined ? { max_prover_bytes: maxProverBytes } : {}),
    ...(failOnGrowth ? { fail_on_growth: true } : {}),
  });

  if (!outcome.result.ok) {
    if (json) writeJson(outcome.result);
    else writeErr(outcome.text);
    return 1;
  }

  if (json) {
    writeJson(outcome.result);
  } else {
    writeOut(outcome.text);
  }
  const gateFailed =
    (outcome.result.gate !== undefined && !outcome.result.gate.ok) ||
    (outcome.result.budgetGate !== undefined && !outcome.result.budgetGate.ok);
  return gateFailed ? 2 : 0;
}

async function runCheck(argv: string[]): Promise<number> {
  const { positionals, values, booleans } = parseCommandArgs(
    argv,
    [
      "--output-dir",
      "--compiler-version",
      "--compile-timeout-ms",
      "--baseline",
      "--budget",
      "--source",
      "--max-k",
      "--max-prover-bytes",
      "--node-url",
      "--indexer-url",
      "--proof-server-url",
      "--timeout-ms",
    ],
    ["--skip-zk", "--fail-on-growth", "--no-devnet", "--json"],
  );
  if (positionals.length !== 1) {
    throw new CliUsageError("check expects exactly one <source.compact | outputDir> path");
  }
  const target = positionals[0]!;
  const maxKRaw = values.get("--max-k");
  const maxProverRaw = values.get("--max-prover-bytes");
  const timeoutRaw = values.get("--timeout-ms");
  const maxK = maxKRaw !== undefined ? parseIntegerOption("--max-k", maxKRaw, 0, 100) : undefined;
  const maxProverBytes =
    maxProverRaw !== undefined ? parseIntegerOption("--max-prover-bytes", maxProverRaw, 0, Number.MAX_SAFE_INTEGER) : undefined;
  const timeoutMs = timeoutRaw !== undefined ? parseIntegerOption("--timeout-ms", timeoutRaw, 250, 30000) : undefined;
  if (booleans.has("--skip-zk") && !target.toLowerCase().endsWith(".compact")) {
    throw new CliUsageError("--skip-zk only applies when the check target is a .compact source");
  }
  const compilerVersion = values.get("--compiler-version");
  if (compilerVersion !== undefined && !target.toLowerCase().endsWith(".compact")) {
    throw new CliUsageError("--compiler-version only applies when the check target is a .compact source");
  }

  const isSource = target.toLowerCase().endsWith(".compact");
  const compileTimeoutRaw = values.get("--compile-timeout-ms");
  if (compileTimeoutRaw !== undefined && !isSource) {
    throw new CliUsageError("--compile-timeout-ms only applies when the check target is a .compact source");
  }
  const compileTimeoutMs =
    compileTimeoutRaw !== undefined
      ? parseIntegerOption("--compile-timeout-ms", compileTimeoutRaw, 1000, 600000)
      : undefined;
  const sourceFile = values.get("--source");
  if (isSource && sourceFile !== undefined) {
    throw new CliUsageError("--source only applies when the check target is an output directory");
  }
  const outputDir = values.get("--output-dir");
  const baseline = values.get("--baseline");
  const budget = values.get("--budget");
  const nodeUrl = values.get("--node-url");
  const indexerUrl = values.get("--indexer-url");
  const proofServerUrl = values.get("--proof-server-url");

  const outcome = await getReadiness({
    ...(isSource ? { source_path: target } : { output_dir: target }),
    ...(sourceFile !== undefined ? { source_file: sourceFile } : {}),
    ...(outputDir !== undefined ? { output_dir: outputDir } : {}),
    ...(booleans.has("--skip-zk") ? { skip_zk: true } : {}),
    ...(compilerVersion !== undefined ? { compiler_version: compilerVersion } : {}),
    ...(baseline !== undefined ? { baseline_dir: baseline } : {}),
    ...(budget !== undefined ? { budget_file: budget } : {}),
    ...(maxK !== undefined ? { max_k: maxK } : {}),
    ...(maxProverBytes !== undefined ? { max_prover_bytes: maxProverBytes } : {}),
    ...(booleans.has("--fail-on-growth") ? { fail_on_growth: true } : {}),
    ...(booleans.has("--no-devnet") ? { check_devnet: false } : {}),
    ...(nodeUrl !== undefined ? { node_url: nodeUrl } : {}),
    ...(indexerUrl !== undefined ? { indexer_url: indexerUrl } : {}),
    ...(proofServerUrl !== undefined ? { proof_server_url: proofServerUrl } : {}),
    ...(compileTimeoutMs !== undefined ? { compile_timeout_ms: compileTimeoutMs } : {}),
    ...(timeoutMs !== undefined ? { devnet_timeout_ms: timeoutMs } : {}),
  });

  if (booleans.has("--json")) writeJson(outcome.result);
  else if (outcome.isError) writeErr(outcome.text);
  else writeOut(outcome.text);

  if (outcome.result.ok) return 0;
  const gateFailed =
    !("error" in outcome.result) &&
    ((outcome.result.gate !== undefined && !outcome.result.gate.ok) ||
      (outcome.result.budgetGate !== undefined && !outcome.result.budgetGate.ok));
  return gateFailed ? 2 : 1;
}

async function runCompare(argv: string[]): Promise<number> {
  const { positionals, values, booleans } = parseCommandArgs(
    argv,
    ["--compiler-version", "--timeout-ms"],
    ["--skip-zk", "--json"],
  );
  if (positionals.length !== 2) {
    throw new CliUsageError("compare expects exactly two <source.compact> paths (A and B)");
  }
  const timeoutRaw = values.get("--timeout-ms");
  const timeoutMs = timeoutRaw !== undefined ? parseIntegerOption("--timeout-ms", timeoutRaw, 1000, 600000) : undefined;
  const compilerVersion = values.get("--compiler-version");

  const outcome = await compareDesigns({
    source_a: positionals[0]!,
    source_b: positionals[1]!,
    ...(booleans.has("--skip-zk") ? { skip_zk: true } : {}),
    ...(compilerVersion !== undefined ? { compiler_version: compilerVersion } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  });

  if (booleans.has("--json")) writeJson(outcome.result);
  else if (outcome.result.ok) writeOut(outcome.text);
  else writeErr(outcome.text);
  return outcome.result.ok ? 0 : 1;
}

async function runReport(argv: string[]): Promise<number> {
  const { positionals, values } = parseCommandArgs(argv, ["--out"], []);
  if (positionals.length !== 1) throw new CliUsageError("report expects exactly one <outputDir> path");
  const { result, text } = await getCircuitStats({ output_dir: positionals[0]! });
  if (!result.ok) {
    writeErr(text);
    return 1;
  }
  const out = path.resolve(values.get("--out") ?? "compact-report.html");
  await fsp.writeFile(out, renderReportPage(path.basename(path.resolve(positionals[0]!)), result), "utf8");
  const measured = result.circuits.filter((circuit) => circuit.k !== undefined && circuit.rows !== undefined).length;
  writeOut(`Wrote ${out} (${measured} of ${result.circuits.length} circuits drawn)`);
  for (const warning of result.warnings) writeErr(`warning: ${warning}`);
  return 0;
}

async function runDoctor(argv: string[]): Promise<number> {
  const { positionals, booleans } = parseCommandArgs(argv, [], ["--json", "--self-test"]);
  if (positionals.length > 0) throw new CliUsageError("doctor takes no positional arguments");
  const { result, text } = await getCompilerInfo({ ...(booleans.has("--self-test") ? { self_test: true } : {}) });
  if (booleans.has("--json")) writeJson(result);
  else writeOut(text);
  if (booleans.has("--self-test")) return result.selfTest?.ok === true ? 0 : 1;
  return result.ok ? 0 : 1;
}

async function runDevnet(argv: string[]): Promise<number> {
  const { positionals, values, booleans } = parseCommandArgs(
    argv,
    ["--node-url", "--indexer-url", "--proof-server-url", "--timeout-ms"],
    ["--json"],
  );
  if (positionals.length > 0) throw new CliUsageError("devnet takes no positional arguments");
  const timeoutRaw = values.get("--timeout-ms");
  const timeoutMs = timeoutRaw !== undefined ? parseIntegerOption("--timeout-ms", timeoutRaw, 250, 30000) : undefined;
  const nodeUrl = values.get("--node-url");
  const indexerUrl = values.get("--indexer-url");
  const proofServerUrl = values.get("--proof-server-url");

  const { result, isError, text } = await getDevnetStatus({
    ...(nodeUrl !== undefined ? { node_url: nodeUrl } : {}),
    ...(indexerUrl !== undefined ? { indexer_url: indexerUrl } : {}),
    ...(proofServerUrl !== undefined ? { proof_server_url: proofServerUrl } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  });

  if (booleans.has("--json")) writeJson(result);
  else if (isError) writeErr(text);
  else writeOut(text);
  return result.ok ? 0 : 1;
}

/**
 * Run a CLI subcommand. Returns the process exit code: 0 success, 1 operation
 * failed (compile error, missing compiler, unhealthy devnet / not ready),
 * 2 usage error or cost/budget gate violation.
 */
export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help") {
    writeOut(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command === "--help" || command === "-h") {
    writeOut(USAGE);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    writeOut(SERVER_VERSION);
    return 0;
  }

  try {
    switch (command) {
      case "compile":
        return await runCompile(rest);
      case "stats":
        return await runStats(rest);
      case "check":
        return await runCheck(rest);
      case "compare":
        return await runCompare(rest);
      case "report":
        return await runReport(rest);
      case "doctor":
        return await runDoctor(rest);
      case "devnet":
        return await runDevnet(rest);
      default:
        throw new CliUsageError(`unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      writeErr(`error: ${error.message}\n\nRun \`compact-lab-mcp --help\` for usage.`);
      return 2;
    }
    writeErr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
