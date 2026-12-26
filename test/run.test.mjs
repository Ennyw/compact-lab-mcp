import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { runCommand } from "../dist/lib/run.js";
import { compileContract } from "../dist/tools/compile.js";
import { getReadiness } from "../dist/tools/readiness.js";
import { fakeCompilerPath, makeTempDir, removeDir, withEnv, writeProjectSource } from "./helpers/env.mjs";

const runModule = fileURLToPath(new URL("../dist/lib/run.js", import.meta.url));

/** A command that starts a long-lived child, the way `compact` starts `zkir`. */
function writeNestedCommand(dir) {
  const pidFile = path.join(dir, "grandchild.pid");
  const script = path.join(dir, "parent.mjs");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
  );
  return { script, pidFile };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    // A killed orphan can stay a zombie until the container's init reaps it.
    if (process.platform === "linux") return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail(message);
}

const readPid = (file) => (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0);

test("a timeout kills everything the command started", async () => {
  const dir = makeTempDir();
  try {
    const { script, pidFile } = writeNestedCommand(dir);
    const result = await runCommand(script, [], { timeoutMs: 2000 });
    assert.equal(result.timedOut, true);
    const pid = readPid(pidFile);
    assert.ok(pid > 0, "grandchild started");
    await waitFor(() => !isAlive(pid), "grandchild survived the timeout");
  } finally {
    removeDir(dir);
  }
});

test("an aborted signal stops the command, and an already aborted one never starts it", async () => {
  const dir = makeTempDir();
  try {
    const { script, pidFile } = writeNestedCommand(dir);
    const controller = new AbortController();
    const pending = runCommand(script, [], { signal: controller.signal });
    await waitFor(() => readPid(pidFile) > 0, "grandchild never started");
    controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    await waitFor(() => !isAlive(readPid(pidFile)), "grandchild survived the abort");

    fs.rmSync(pidFile);
    assert.equal((await runCommand(script, [], { signal: controller.signal })).cancelled, true);
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    removeDir(dir);
  }
});

test("interrupting Compact Lab takes a running command down with it", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir();
  try {
    const { script, pidFile } = writeNestedCommand(dir);
    const host = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { runCommand } from ${JSON.stringify(pathToFileURL(runModule).href)}; await runCommand(${JSON.stringify(script)}, []);`,
    ]);
    const exited = new Promise((resolve) => host.on("exit", (code, signal) => resolve(signal)));
    await waitFor(() => readPid(pidFile) > 0, "grandchild never started");
    host.kill("SIGINT");
    assert.equal(await exited, "SIGINT");
    await waitFor(() => !isAlive(readPid(pidFile)), "grandchild survived the interrupt");
  } finally {
    removeDir(dir);
  }
});

test("multi-byte characters split across output chunks are decoded intact", async () => {
  const dir = makeTempDir();
  try {
    const script = path.join(dir, "split.mjs");
    fs.writeFileSync(
      script,
      `const bytes = Buffer.from("caf\u00e9");
process.stdout.write(bytes.subarray(0, 4));
setTimeout(() => process.stdout.write(bytes.subarray(4)), 200);
`,
    );
    assert.equal((await runCommand(script, [])).stdout, "caf\u00e9");
  } finally {
    removeDir(dir);
  }
});

test("compiler_version must look like a version", async () => {
  const dir = makeTempDir();
  try {
    const source = writeProjectSource(dir);
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      for (const bad of ['0.37.0" & calc & "', "0.37.0 --flag", "$(id)"]) {
        const result = await compileContract({ source_path: source, compiler_version: bad });
        assert.equal(result.errorCode, "invalid_input", bad);
      }
      assert.equal((await compileContract({ source_path: source, compiler_version: "+0.38.0" })).ok, true);
    });
  } finally {
    removeDir(dir);
  }
});

test("a language version mismatch explains how to fix it", async () => {
  const dir = makeTempDir();
  try {
    const source = writeProjectSource(dir);
    const compiler = path.join(dir, "compiler.mjs");
    fs.writeFileSync(
      compiler,
      `process.stderr.write("Exception: hello.compact line 1 char 1:\\n  language version 0.30.0 mismatch\\n");
process.exit(255);
`,
    );
    await withEnv({ COMPACT_LAB_COMPILER: compiler }, async () => {
      const result = await compileContract({ source_path: source });
      assert.equal(result.ok, false);
      assert.match(result.hint, /language 0\.30.*pragma/);
    });
  } finally {
    removeDir(dir);
  }
});

test("readiness is NOT_READY when the source it should check against is missing", async () => {
  const dir = makeTempDir();
  try {
    const source = writeProjectSource(dir);
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const { outputDir } = await compileContract({ source_path: source, skip_zk: true });
      const { result } = await getReadiness({ output_dir: outputDir, source_file: "typo.compact", check_devnet: false });
      assert.equal(result.verdict, "NOT_READY");
      assert.deepEqual(result.checks.filter((check) => !check.ok).map((check) => check.id), ["freshness"]);
      assert.ok(result.warnings.some((warning) => /No prover key for 2 circuit/.test(warning)));
    });
  } finally {
    removeDir(dir);
  }
});

test("cached k is not reused after only a circuit body changed in a build without a manifest", async () => {
  const dir = makeTempDir();
  try {
    const source = writeProjectSource(dir);
    const { computeCircuitStats } = await import("../dist/lib/stats.js");
    const { fingerprintCompiledArtifacts, writeCompileCache } = await import("../dist/lib/cache.js");
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      const { outputDir } = await compileContract({ source_path: source });
      fs.rmSync(path.join(outputDir, "compiler", "contract-manifest.json"));
      writeCompileCache(outputDir, fingerprintCompiledArtifacts(outputDir), [{ name: "increment", k: 11, rows: 1200 }]);
      const read = async () => (await computeCircuitStats(outputDir, { measureWithZkir: false })).circuits[0].k;
      assert.equal(await read(), 11);
      fs.appendFileSync(path.join(outputDir, "zkir", "increment.zkir"), "changed");
      assert.equal(await read(), undefined);
    });
  } finally {
    removeDir(dir);
  }
});
