import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BudgetError, evaluateBudget, formatBudgetGateText, parseBudget } from "../dist/lib/budget.js";
import { compileContract } from "../dist/tools/compile.js";
import { compareDesigns } from "../dist/tools/compare.js";
import { getReadiness } from "../dist/tools/readiness.js";
import { runSelfTest } from "../dist/tools/selftest.js";
import { getCircuitStats } from "../dist/tools/stats.js";
import {
  fakeCompilerPath,
  makeTempDir,
  removeDir,
  withEnv,
  writeProjectSource,
} from "./helpers/env.mjs";

const execFileAsync = promisify(execFile);
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const projectRoot = path.dirname(path.dirname(entry));

const cleanEnv = {
  MIDNIGHT_NODE_URL: "",
  MIDNIGHT_INDEXER_URL: "",
  MIDNIGHT_PROOF_SERVER_URL: "",
  COMPACT_LAB_COMPILER: "",
  COMPACT_LAB_COMPILER_KIND: "",
  COMPACT_LAB_WSL_DISTRO: "",
  FAKE_COMPACT_MODE: "",
};

async function runCli(args, { cwd = projectRoot, env = {} } = {}) {
  const merged = { ...process.env, ...cleanEnv, ...env };
  for (const [key, value] of Object.entries(merged)) {
    if (value === "") delete merged[key];
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [entry, ...args], {
      cwd,
      env: merged,
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

test("budget parsing accepts nite-zk format and rejects malformed budgets", () => {
  const budget = parseBudget(
    JSON.stringify({
      toolchain: "0.31.x",
      circuits: { proveMembership: { maxK: 16 }, setConfig: 9 },
    }),
    "zk-budget.json",
  );
  assert.equal(budget.toolchain, "0.31.x");
  assert.deepEqual([...budget.circuits.entries()], [
    ["proveMembership", { maxK: 16 }],
    ["setConfig", { maxK: 9 }],
  ]);
  assert.deepEqual(budget.warnings, []);

  // Bare map form (no top-level "circuits" key).
  const bare = parseBudget(JSON.stringify({ increment: { maxK: 11 }, reset: { max_k: 8 } }), "bare.json");
  assert.deepEqual([...bare.circuits.keys()], ["increment", "reset"]);
  assert.equal(bare.circuits.get("reset")?.maxK, 8);

  assert.throws(() => parseBudget("not json", "b.json"), BudgetError);
  assert.throws(() => parseBudget("{}", "b.json"), /does not declare any circuit ceilings/);
  assert.throws(
    () => parseBudget(JSON.stringify({ circuits: { x: { maxK: 200 } } }), "b.json"),
    /does not declare any circuit ceilings/,
  );
});

async function compileFake(dir, relSource = "contract/hello.compact", outputRel = "out/hello") {
  writeProjectSource(dir, relSource);
  const result = await compileContract({
    source_path: relSource,
    output_dir: outputRel,
    working_dir: dir,
  });
  assert.equal(result.ok, true, result.error);
  assert.ok(result.stats);
  return { result, stats: result.stats, outputDir: path.join(dir, "out", "hello") };
}

// Shape written by `nite-zk save` 0.2.0+ (budgetFrom in nite-zk-profiler).
function niteZkBudget(contracts) {
  return JSON.stringify({
    tool: "nite-zk-profiler 0.2.6",
    toolchain: "compactc 0.37.0",
    generated: "2026-12-23T12:00:00.000Z",
    contracts: Object.fromEntries(
      Object.entries(contracts).map(([source, circuits]) => [
        source,
        {
          circuits: Object.fromEntries(
            Object.entries(circuits).map(([name, maxK]) => [
              name,
              { maxK, rows: 36, capacity: 2 ** maxK, relativeCost: 1 },
            ]),
          ),
        },
      ]),
    ),
  });
}

test("budget parsing picks the right contract from a nite-zk per-contract budget", () => {
  const raw = niteZkBudget({ "src/pool.compact": { deposit: 14 }, "src/mint.compact": { mint: 11 } });
  const base = path.resolve("budget-root");
  const parse = (sourcePath, baseDirs = [base]) => parseBudget(raw, "b.json", { sourcePath, baseDirs });

  const mint = parse(path.join(base, "src", "mint.compact"));
  assert.deepEqual([...mint.circuits.entries()], [["mint", { maxK: 11 }]]);
  assert.equal(mint.toolchain, "compactc 0.37.0");
  assert.deepEqual(mint.warnings, []);

  // Older nite-zk versions wrote paths relative to the working directory.
  const other = path.resolve("elsewhere");
  assert.deepEqual([...parse(path.join(base, "src", "pool.compact"), [other, base]).circuits.keys()], ["deposit"]);

  // Same file name in another directory is a different contract.
  assert.throws(() => parse(path.join(base, "other", "mint.compact")), /has no entry for .*src\/pool\.compact/);
  assert.throws(() => parseBudget(raw, "b.json"), /covers 2 contracts .* pass the contract's source file/);
});

test("budget parsing handles single, Windows-style, unnamed and malformed per-contract budgets", () => {
  const base = path.resolve("budget-root");
  const only = parseBudget(niteZkBudget({ "src/a.compact": { x: 9 } }), "b.json");
  assert.equal(only.circuits.get("x")?.maxK, 9);
  assert.ok(only.warnings.some((warning) => warning.includes('"src/a.compact"')));

  // A single entry is still not used for a different, named source.
  const options = { sourcePath: path.join(base, "src", "b.compact"), baseDirs: [base] };
  assert.throws(() => parseBudget(niteZkBudget({ "src/a.compact": { x: 9 } }), "b.json", options), /has no entry for/);

  const windows = parseBudget(niteZkBudget({ "src\\b.compact": { y: 8 } }), "b.json", options);
  assert.equal(windows.circuits.get("y")?.maxK, 8);
  const unnamed = parseBudget(niteZkBudget({ "": { z: 7 } }), "b.json", options);
  assert.equal(unnamed.circuits.get("z")?.maxK, 7);

  assert.throws(() => parseBudget('{"contracts":{}}', "b.json"), BudgetError);
  assert.throws(() => parseBudget('{"contracts":{"a.compact":{}}}', "b.json"), /no "circuits" object/);
  assert.throws(() => parseBudget(niteZkBudget({ "a.compact": {} }), "b.json"), /does not declare any circuit ceilings/);
});

test("circuit_stats and readiness enforce a nite-zk per-contract budget", async () => {
  const dir = makeTempDir();
  try {
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      await compileFake(dir);
      const write = (maxK) =>
        fs.writeFileSync(
          path.join(dir, "zk-budget.json"),
          niteZkBudget({ "contract/hello.compact": { increment: maxK, reset: 8 }, "contract/other.compact": { increment: 1 } }),
          "utf8",
        );
      const stats = (extra) =>
        getCircuitStats({ output_dir: "out/hello", budget_file: "zk-budget.json", working_dir: dir, ...extra });
      const ready = (extra) =>
        getReadiness({ budget_file: "zk-budget.json", working_dir: dir, check_devnet: false, ...extra });

      write(11);
      const passed = await stats({ source_path: "contract/hello.compact" });
      assert.equal(passed.result.budgetGate?.ok, true, passed.text);
      assert.equal(passed.isError, false);
      const noSource = await stats({});
      assert.equal(noSource.result.ok, false);
      assert.match(noSource.text, /covers 2 contracts/);

      write(10);
      const failed = await stats({ source_path: "contract/hello.compact" });
      assert.equal(failed.result.budgetGate?.ok, false);
      assert.equal(failed.result.budgetGate?.violations[0]?.circuit, "increment");
      const artifacts = await ready({ output_dir: "out/hello", source_file: "contract/hello.compact" });
      assert.equal(artifacts.result.budgetGate?.ok, false);
      const compiled = await ready({ source_path: "contract/hello.compact" });
      assert.equal(compiled.result.budgetGate?.ok, false);
    });
  } finally {
    removeDir(dir);
  }
});

test("budget evaluation enforces per-circuit maxK, fails on unknown k, and notes stale and undeclared circuits", async () => {
  const dir = makeTempDir();
  try {
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const { stats, outputDir } = await compileFake(dir);

      const failing = evaluateBudget(
        stats,
        parseBudget(JSON.stringify({ circuits: { increment: { maxK: 10 }, ghost: { maxK: 5 } } })),
      );
      assert.equal(failing.ok, false);
      assert.equal(failing.violations.length, 1);
      assert.equal(failing.violations[0].circuit, "increment");
      assert.equal(failing.violations[0].actualK, 11);
      assert.match(failing.violations[0].message, /k=11 exceeds budget maxK 10/);
      assert.ok(failing.notes.some((note) => note.includes('"ghost"') && note.includes("stale entry")));
      assert.ok(failing.notes.some((note) => note.includes('"reset"') && note.includes("not declared")));
      assert.match(formatBudgetGateText(failing), /Budget gate: FAILED \(1 violation/);

      const passing = evaluateBudget(
        stats,
        parseBudget(
          JSON.stringify({
            toolchain: "0.37.x",
            circuits: { increment: { maxK: 11 }, reset: { maxK: 8 } },
          }),
        ),
      );
      assert.equal(passing.ok, true);
      assert.match(formatBudgetGateText(passing), /Budget gate: PASSED \(.*toolchain 0\.37\.x/);
      assert.ok(passing.notes.every((note) => !note.includes("not declared")));
      const undeclared = evaluateBudget(
        stats,
        parseBudget(JSON.stringify({ circuits: { increment: { maxK: 11 } } })),
      );
      assert.equal(undeclared.ok, true);
      assert.ok(undeclared.notes.some((note) => note.includes('"reset"') && note.includes("not declared")));

      // Copy elsewhere: compile cache is keyed by output path, so k is unknown.
      const copyDir = path.join(dir, "out", "copy");
      fs.cpSync(outputDir, copyDir, { recursive: true });
      const { computeCircuitStats } = await import("../dist/lib/stats.js");
      const copied = await computeCircuitStats(copyDir);
      assert.equal(copied.circuits[0].k, undefined);
      const unknown = evaluateBudget(
        copied,
        parseBudget(JSON.stringify({ circuits: { increment: { maxK: 11 } } })),
      );
      assert.equal(unknown.ok, false);
      assert.equal(unknown.violations[0].actualK, null);
      assert.match(unknown.violations[0].message, /"increment": k is unknown/);
    });
  } finally {
    removeDir(dir);
  }
});

test("stale artifact detection compares source mtime with the newest artifact", async () => {
  const dir = makeTempDir();
  try {
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const { outputDir } = await compileFake(dir);
      const sourcePath = path.join(dir, "contract", "hello.compact");
      const { computeCircuitStats } = await import("../dist/lib/stats.js");

      const withoutSource = await computeCircuitStats(outputDir);
      assert.equal(withoutSource.stale, undefined);

      const fresh = await computeCircuitStats(outputDir, { sourcePath });
      assert.equal(fresh.stale, false);
      assert.equal(fresh.sourcePath, sourcePath);

      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(sourcePath, future, future);
      const stale = await computeCircuitStats(outputDir, { sourcePath });
      assert.equal(stale.stale, true);
      assert.ok(stale.warnings.some((warning) => warning.includes("possible stale build")));

      const outcome = await getCircuitStats({
        output_dir: "out/hello",
        source_path: "contract/hello.compact",
        working_dir: dir,
      });
      assert.equal(outcome.isError, false);
      assert.equal(outcome.result.ok, true);
      assert.equal(outcome.result.stale, true);
      assert.match(outcome.text, /possible stale build/);

      const missingSource = await getCircuitStats({
        output_dir: "out/hello",
        source_path: "contract/nope.compact",
        working_dir: dir,
      });
      assert.equal(missingSource.isError, false);
      assert.equal(missingSource.result.ok, true);
      assert.equal(missingSource.result.stale, undefined);
      assert.match(missingSource.text, /Could not read source_path for the staleness check/);
    });
  } finally {
    removeDir(dir);
  }
});

test("circuit_stats budget_file gates over-budget output and reports budget read errors", async () => {
  const dir = makeTempDir();
  try {
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      await compileFake(dir);
      const budgetPath = path.join(dir, "zk-budget.json");
      fs.writeFileSync(budgetPath, JSON.stringify({ circuits: { increment: { maxK: 10 } } }), "utf8");

      const failed = await getCircuitStats({
        output_dir: "out/hello",
        budget_file: "zk-budget.json",
        working_dir: dir,
      });
      assert.equal(failed.isError, true);
      assert.equal(failed.result.ok, true);
      assert.equal(failed.result.budgetGate?.ok, false);
      assert.equal(failed.result.budgetGate?.violations[0]?.circuit, "increment");
      assert.match(failed.text, /Budget gate: FAILED \(1 violation/);

      fs.writeFileSync(budgetPath, JSON.stringify({ circuits: { increment: { maxK: 11 } } }), "utf8");
      const passed = await getCircuitStats({
        output_dir: "out/hello",
        budget_file: "zk-budget.json",
        working_dir: dir,
      });
      assert.equal(passed.isError, false);
      assert.equal(passed.result.budgetGate?.ok, true);
      assert.match(passed.text, /Budget gate: PASSED/);

      fs.writeFileSync(budgetPath, "{ nope", "utf8");
      const bad = await getCircuitStats({
        output_dir: "out/hello",
        budget_file: "zk-budget.json",
        working_dir: dir,
      });
      assert.equal(bad.result.ok, false);
      assert.equal(bad.isError, true);
      assert.match(bad.result.error, /is not valid JSON/);

      const missing = await getCircuitStats({
        output_dir: "out/hello",
        budget_file: "nope.json",
        working_dir: dir,
      });
      assert.equal(missing.result.ok, false);
      assert.match(missing.result.error, /Could not read budget file/);
    });
  } finally {
    removeDir(dir);
  }
});

test("compare_designs picks the cheaper design and reports failures with diagnostics", async () => {
  const dir = makeTempDir();
  try {
    writeProjectSource(dir, "a.compact");
    writeProjectSource(dir, "big.compact");
    writeProjectSource(dir, "fail.compact");

    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const forward = await compareDesigns({
        source_a: "a.compact",
        source_b: "big.compact",
        working_dir: dir,
      });
      assert.equal(forward.isError, false);
      assert.equal(forward.result.ok, true);
      assert.equal(forward.result.verdict?.cheaper, "a");
      assert.ok(forward.result.verdict?.reasons.some((reason) => /k 11 -> 12.*B costlier/.test(reason)));
      assert.match(forward.text, /Design A is cheaper/);
      const increment = forward.result.delta?.circuits.find((circuit) => circuit.name === "increment");
      assert.deepEqual(increment?.k, { before: 11, after: 12, delta: 1 });
      assert.equal(forward.result.a.stats?.totals.proverBytes, 3072);
      assert.equal(forward.result.b.stats?.totals.proverBytes, 5120);

      const reverse = await compareDesigns({
        source_a: "big.compact",
        source_b: "a.compact",
        working_dir: dir,
      });
      assert.equal(reverse.result.ok, true);
      assert.equal(reverse.result.verdict?.cheaper, "b");
      assert.match(reverse.text, /Design B is cheaper/);

      const same = await compareDesigns({
        source_a: "a.compact",
        source_b: "a.compact",
        working_dir: dir,
      });
      assert.equal(same.result.ok, true);
      assert.equal(same.result.verdict?.cheaper, "equal");
      assert.deepEqual(same.result.verdict?.reasons, []);
      assert.match(same.text, /No cost difference/);

      const failed = await compareDesigns({
        source_a: "a.compact",
        source_b: "fail.compact",
        working_dir: dir,
      });
      assert.equal(failed.isError, true);
      assert.equal(failed.result.ok, false);
      assert.equal(failed.result.errorCode, "compile_failed_b");
      assert.match(failed.result.error ?? "", /B:.*Compilation failed/);
      assert.equal(failed.result.a.ok, true);
      assert.equal(failed.result.b.ok, false);
      assert.equal(failed.result.b.diagnostics[0]?.line, 7);
      assert.match(failed.text, /Design B diagnostics:/);
      assert.match(failed.text, /potential witness-value disclosure/);
    });
  } finally {
    removeDir(dir);
  }
});

test("readiness gives READY/NOT_READY verdicts across compile, integrity, gates and devnet", async () => {
  const dir = makeTempDir();
  try {
    writeProjectSource(dir, "a.compact");
    writeProjectSource(dir, "fail.compact");

    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const ready = await getReadiness({
        source_path: "a.compact",
        working_dir: dir,
        check_devnet: false,
        max_k: 11,
        max_prover_bytes: 3072,
      });
      assert.equal(ready.isError, false);
      assert.equal(ready.result.ok, true);
      assert.equal(ready.result.verdict, "READY");
      assert.deepEqual(
        ready.result.checks.map((check) => check.id),
        ["compile", "artifacts", "costGate"],
      );
      assert.match(ready.text, /Readiness: READY/);
      assert.match(ready.text, /\[ ok \] compile:/);
      assert.match(ready.text, /\[ ok \] artifacts: manifest verified: 12 file\(s\) ok/);

      // Budget gate integration in readiness.
      fs.writeFileSync(
        path.join(dir, "zk-budget.json"),
        JSON.stringify({ circuits: { increment: { maxK: 10 } } }),
        "utf8",
      );
      const overBudget = await getReadiness({
        source_path: "a.compact",
        working_dir: dir,
        check_devnet: false,
        budget_file: "zk-budget.json",
      });
      assert.equal(overBudget.isError, true);
      assert.equal(overBudget.result.verdict, "NOT_READY");
      assert.ok(overBudget.result.checks.some((check) => check.id === "budget" && !check.ok));
      assert.equal(overBudget.result.budgetGate?.ok, false);

      const compileFailed = await getReadiness({
        source_path: "fail.compact",
        working_dir: dir,
        check_devnet: false,
      });
      assert.equal(compileFailed.isError, true);
      assert.equal(compileFailed.result.verdict, "NOT_READY");
      assert.equal(compileFailed.result.checks[0]?.id, "compile");
      assert.equal(compileFailed.result.checks[0]?.ok, false);
      assert.ok(compileFailed.result.checks[0]?.details?.some((line) => line.includes("potential witness-value disclosure")));
      assert.equal(compileFailed.result.compile?.ok, false);

      const gateFailed = await getReadiness({
        source_path: "a.compact",
        working_dir: dir,
        check_devnet: false,
        max_k: 10,
      });
      assert.equal(gateFailed.result.ok, false);
      assert.equal(gateFailed.result.gate?.ok, false);
      assert.ok(gateFailed.result.blockers.some((blocker) => blocker.startsWith("costGate:")));

      // Artifact mode with source_file: stale build is a blocking freshness failure.
      const freshCompiled = await compileContract({
        source_path: "a.compact",
        output_dir: "out/stale",
        working_dir: dir,
      });
      assert.equal(freshCompiled.ok, true);
      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(dir, "a.compact"), future, future);
      const freshCheck = await getReadiness({
        output_dir: "out/stale",
        source_file: "a.compact",
        working_dir: dir,
        check_devnet: false,
      });
      assert.equal(freshCheck.isError, true);
      assert.equal(freshCheck.result.ok, false);
      const freshness = freshCheck.result.checks.find((check) => check.id === "freshness");
      assert.equal(freshness?.ok, false);
      assert.match(freshness?.summary ?? "", /stale build/);
      assert.ok(freshCheck.result.blockers.some((blocker) => blocker.startsWith("freshness:")));

      // Artifact-mode integrity: tamper with a compiled file.
      const compiled = await compileContract({
        source_path: "a.compact",
        output_dir: "out/tamper",
        working_dir: dir,
      });
      assert.equal(compiled.ok, true);
      const target = path.join(dir, "out", "tamper", "contract", "index.js");
      fs.appendFileSync(target, "// tampered\n");
      const tampered = await getReadiness({
        output_dir: "out/tamper",
        working_dir: dir,
        check_devnet: false,
      });
      assert.equal(tampered.isError, true);
      assert.equal(tampered.result.verdict, "NOT_READY");
      const artifactsCheck = tampered.result.checks.find((check) => check.id === "artifacts");
      assert.equal(artifactsCheck?.ok, false);
      assert.match(artifactsCheck?.summary ?? "", /artifact integrity failed: 1 mismatched/);

      // Devnet unreachable => blocking devnet check.
      const devnetDown = await getReadiness({
        output_dir: "out/tamper",
        working_dir: dir,
        node_url: "http://127.0.0.1:1",
        indexer_url: "http://127.0.0.1:1/api/v4/graphql",
        proof_server_url: "http://127.0.0.1:1",
        devnet_timeout_ms: 500,
      });
      assert.equal(devnetDown.isError, true);
      assert.ok(devnetDown.result.checks.some((check) => check.id === "devnet" && !check.ok));
      assert.ok(devnetDown.result.blockers.some((blocker) => blocker.startsWith("devnet:")));
      assert.match(devnetDown.text, /devnet: NOT READY/);

      const invalid = await getReadiness({});
      assert.equal(invalid.isError, true);
      assert.match(invalid.text, /Provide source_path/);

      const missingOutput = await getReadiness({ output_dir: "out/nope", working_dir: dir, check_devnet: false });
      assert.equal(missingOutput.isError, true);
      assert.match(missingOutput.text, /Artifact inspection failed/);
    });
  } finally {
    removeDir(dir);
  }
});

test("self-test runs a compile probe through the resolved compiler", async () => {
  const dir = makeTempDir();
  try {
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const passed = await runSelfTest();
      assert.equal(passed.ok, true);
      assert.equal(passed.compiler.available, true);
      assert.equal(passed.probe.attempted, true);
      assert.equal(passed.probe.ok, true);
      assert.equal(passed.probe.circuits, 2);
      assert.equal(passed.probe.artifactsOkFiles, 8);
      assert.match(passed.report, /Compact Lab self-test/);
      assert.match(passed.report, /compile probe: compiled probe\.compact/);
      assert.match(passed.report, /result: PASS/);
    });

    await withEnv({ COMPACT_LAB_COMPILER: path.join(dir, "no-such-compiler") }, async () => {
      const failed = await runSelfTest();
      assert.equal(failed.ok, false);
      assert.equal(failed.compiler.available, false);
      assert.equal(failed.probe.attempted, false);
      assert.match(failed.report, /compile probe: skipped: no Compact compiler found/);
      assert.match(failed.report, /result: FAIL/);
      assert.match(failed.report, /hint: /);
    });
  } finally {
    removeDir(dir);
  }
});

test("CLI check, compare and doctor --self-test expose the new workflows", async () => {
  const dir = makeTempDir();
  try {
    writeProjectSource(dir, "a.compact");
    writeProjectSource(dir, "big.compact");
    writeProjectSource(dir, "fail.compact");
    const env = { COMPACT_LAB_COMPILER: fakeCompilerPath };

    const ready = await runCli(
      ["check", "a.compact", "--no-devnet", "--max-k", "11", "--compiler-version", "+0.37.0", "--json"],
      {
        cwd: dir,
        env,
      },
    );
    assert.equal(ready.code, 0, ready.stderr);
    const readyJson = JSON.parse(ready.stdout);
    assert.equal(readyJson.verdict, "READY");
    assert.equal(readyJson.ok, true);
    // Default output lives at managed/a.
    assert.equal(readyJson.outputDir, path.join(dir, "managed", "a"));

    // Artifact-mode check of the just-compiled output.
    const artifactCheck = await runCli(["check", "managed/a", "--no-devnet"], { cwd: dir, env });
    assert.equal(artifactCheck.code, 0, artifactCheck.stderr);
    assert.match(artifactCheck.stdout, /Readiness: READY/);

    // --source flags a stale artifact directory (source touched into the future).
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dir, "a.compact"), future, future);
    const staleCheck = await runCli(["check", "managed/a", "--source", "a.compact", "--no-devnet"], {
      cwd: dir,
      env,
    });
    assert.equal(staleCheck.code, 1);
    assert.match(staleCheck.stderr, /freshness.*stale build/);

    const overGate = await runCli(["check", "a.compact", "--no-devnet", "--max-k", "10", "--json"], {
      cwd: dir,
      env,
    });
    assert.equal(overGate.code, 2);
    const overJson = JSON.parse(overGate.stdout);
    assert.equal(overJson.verdict, "NOT_READY");
    assert.equal(overJson.gate.ok, false);

    const failedCompile = await runCli(["check", "fail.compact", "--no-devnet"], { cwd: dir, env });
    assert.equal(failedCompile.code, 1);
    assert.match(failedCompile.stderr, /Readiness: NOT READY — compile failed/);

    const missingDir = await runCli(["check", "out/nope", "--no-devnet", "--json"], { cwd: dir, env });
    assert.equal(missingDir.code, 1);
    assert.equal(JSON.parse(missingDir.stdout).ok, false);

    const compareOk = await runCli(["compare", "a.compact", "big.compact", "--json"], { cwd: dir, env });
    assert.equal(compareOk.code, 0, compareOk.stderr);
    const compareJson = JSON.parse(compareOk.stdout);
    assert.equal(compareJson.ok, true);
    assert.equal(compareJson.verdict.cheaper, "a");

    const compareFail = await runCli(["compare", "a.compact", "fail.compact"], { cwd: dir, env });
    assert.equal(compareFail.code, 1);
    assert.match(compareFail.stderr, /Comparison failed:/);
    assert.match(compareFail.stderr, /Design B diagnostics:/);

    const selfTest = await runCli(["doctor", "--self-test"], { env });
    assert.equal(selfTest.code, 0);
    assert.match(selfTest.stdout, /Compact Lab self-test/);
    assert.match(selfTest.stdout, /result: PASS/);

    const selfTestFail = await runCli(["doctor", "--self-test", "--json"], {
      env: { COMPACT_LAB_COMPILER: path.join(dir, "no-such-compiler") },
    });
    assert.equal(selfTestFail.code, 1);
    assert.equal(JSON.parse(selfTestFail.stdout).selfTest.ok, false);

    for (const [args, pattern] of [
      [["check"], /check expects exactly one <source\.compact \| outputDir> path/],
      [["compare", "a.compact"], /compare expects exactly two <source\.compact> paths/],
      [["check", "managed/a", "--skip-zk"], /--skip-zk only applies when the check target is a \.compact source/],
      [
        ["check", "managed/a", "--compiler-version", "+0.37.0"],
        /--compiler-version only applies when the check target is a \.compact source/,
      ],
      [["check", "a.compact", "--source", "a.compact"], /--source only applies when the check target is an output directory/],
    ]) {
      const usage = await runCli(args, { cwd: dir, env });
      assert.equal(usage.code, 2, `expected exit 2 for ${args.join(" ")}`);
      assert.match(usage.stderr, pattern);
    }
  } finally {
    removeDir(dir);
  }
});
