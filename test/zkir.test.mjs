import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compileCachePath } from "../dist/lib/cache.js";
import { computeCircuitStats } from "../dist/lib/stats.js";
import { measureCircuitsWithZkir, parseZkirReport } from "../dist/lib/zkir.js";
import { compileContract } from "../dist/tools/compile.js";
import {
  fakeCompilerPath,
  fakeZkirPath,
  makeTempDir,
  removeDir,
  withEnv,
  writeProjectSource,
} from "./helpers/env.mjs";

test("parseZkirReport parses circuit metrics and rejects empty or truncated reports", () => {
  const ok = parseZkirReport(
    'zkir binary: /home/x/.compact/versions/0.37.0/x/zkir-v3\n' +
      'Mock compiling 2 circuits:\n' +
      '  circuit "increment" (k=11, rows=1200)\n' +
      '  circuit "reset" (k=8, rows=200)\n',
  );
  assert.equal(ok.error, undefined);
  assert.equal(ok.headerCount, 2);
  assert.deepEqual(ok.circuits, [
    { name: "increment", k: 11, rows: 1200 },
    { name: "reset", k: 8, rows: 200 },
  ]);

  assert.match(parseZkirReport("").error ?? "", /no circuit metrics/);
  assert.match(
    parseZkirReport('Mock compiling 2 circuits:\n  circuit "increment" (k=11, rows=1200)\n').error ?? "",
    /only 1/,
  );
});

test("compileContract measures k/rows with zkir when the compiler omits them", async () => {
  const dir = makeTempDir();
  try {
    writeProjectSource(dir);
    const log = path.join(dir, "zkir.log");
    await withEnv(
      {
        COMPACT_LAB_COMPILER: fakeCompilerPath,
        COMPACT_LAB_ZKIR: fakeZkirPath,
        FAKE_COMPACT_MODE: "no-metrics",
        FAKE_ZKIR_LOG: log,
      },
      async () => {
        const result = await compileContract({
          source_path: "contract/hello.compact",
          output_dir: "out/a",
          working_dir: dir,
        });
        assert.equal(result.ok, true);
        assert.deepEqual(result.warnings, []);
        const increment = result.circuits.find((circuit) => circuit.name === "increment");
        const reset = result.circuits.find((circuit) => circuit.name === "reset");
        assert.equal(increment?.k, 11);
        assert.equal(increment?.rows, 1200);
        assert.equal(reset?.k, 8);
        assert.equal(reset?.rows, 200);
        assert.equal(result.stats?.circuits.find((circuit) => circuit.name === "increment")?.k, 11);
        assert.equal(result.stats?.circuits.find((circuit) => circuit.name === "reset")?.rows, 200);

        const calls = fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].args[0], "mock-compile-many");
        assert.notEqual(calls[0].args[1], path.join(result.outputDir, "zkir"), "zkir runs on a copy");

        // Cache hit: stats needs no second zkir run.
        const outputDir = path.join(dir, "out", "a");
        const cached = await computeCircuitStats(outputDir);
        assert.equal(cached.circuits.find((circuit) => circuit.name === "increment")?.k, 11);

        // Cache removed: stats falls back to measuring the .zkir files itself.
        fs.rmSync(compileCachePath(outputDir), { force: true });
        const fallback = await computeCircuitStats(outputDir);
        assert.equal(fallback.circuits.find((circuit) => circuit.name === "increment")?.k, 11);
        assert.equal(fallback.circuits.find((circuit) => circuit.name === "increment")?.rows, 1200);
        assert.equal(fallback.circuits.find((circuit) => circuit.name === "reset")?.k, 8);
      },
    );
  } finally {
    removeDir(dir);
  }
});

test("compileContract warns (but still succeeds) when zkir measurement fails", async () => {
  const dir = makeTempDir();
  try {
    writeProjectSource(dir);
    await withEnv(
      {
        COMPACT_LAB_COMPILER: fakeCompilerPath,
        COMPACT_LAB_ZKIR: path.join(dir, "no-such-zkir"),
        FAKE_COMPACT_MODE: "no-metrics",
      },
      async () => {
        const result = await compileContract({
          source_path: "contract/hello.compact",
          output_dir: "out/b",
          working_dir: dir,
        });
        assert.equal(result.ok, true);
        assert.equal(result.circuits.find((circuit) => circuit.name === "increment")?.k, undefined);
        assert.ok(result.warnings.some((warning) => /Could not measure circuit k\/rows with zkir/.test(warning)));
        assert.ok(result.warnings.some((warning) => /no-such-zkir/.test(warning)));
      },
    );

    // Truncated zkir reports are rejected rather than partially applied.
    await withEnv(
      {
        COMPACT_LAB_COMPILER: fakeCompilerPath,
        COMPACT_LAB_ZKIR: fakeZkirPath,
        FAKE_COMPACT_MODE: "no-metrics",
        FAKE_ZKIR_MODE: "truncated",
      },
      async () => {
        const result = await compileContract({
          source_path: "contract/hello.compact",
          output_dir: "out/c",
          working_dir: dir,
        });
        assert.equal(result.ok, true);
        assert.equal(result.circuits.find((circuit) => circuit.name === "increment")?.k, undefined);
        assert.ok(result.warnings.some((warning) => /only 1 were reported/.test(warning)));
      },
    );
  } finally {
    removeDir(dir);
  }
});

test("measuring k/rows leaves the build directory untouched", async () => {
  const dir = makeTempDir();
  try {
    const source = writeProjectSource(dir);
    await withEnv(
      { COMPACT_LAB_COMPILER: fakeCompilerPath, COMPACT_LAB_ZKIR: fakeZkirPath, FAKE_COMPACT_MODE: "no-metrics" },
      async () => {
        const { outputDir } = await compileContract({ source_path: source });
        const zkirDir = path.join(outputDir, "zkir");
        // A build made without keys has no .bzkir files.
        for (const name of fs.readdirSync(zkirDir)) if (name.endsWith(".bzkir")) fs.rmSync(path.join(zkirDir, name));
        const before = fs.readdirSync(zkirDir);
        const measured = await measureCircuitsWithZkir({ outputDir });
        assert.equal(measured.ok, true, measured.error);
        assert.deepEqual(fs.readdirSync(zkirDir), before);
      },
    );
  } finally {
    removeDir(dir);
  }
});
