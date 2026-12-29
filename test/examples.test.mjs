import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileContract } from "../dist/tools/compile.js";
import {
  fakeCompilerPath,
  makeTempDir,
  removeDir,
  withEnv,
} from "./helpers/env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("example contracts compile with fake compiler and produce valid circuits", async () => {
  for (const name of ["counter", "vote"]) {
    const source = path.join(repoRoot, "examples", `${name}.compact`);
    assert.ok(fs.existsSync(source), `${name}.compact exists in examples/`);
    const content = fs.readFileSync(source, "utf8");
    assert.ok(content.includes("pragma language_version 0.29;"),
      `${name}.compact declares language_version 0.29`);

    const dir = makeTempDir();
    try {
      const sourcePath = path.join(dir, `${name}.compact`);
      fs.writeFileSync(sourcePath, content, "utf8");
      await withEnv(
        { COMPACT_LAB_COMPILER: fakeCompilerPath, FAKE_COMPACT_MODE: "success" },
        async () => {
          const result = await compileContract({ source_path: sourcePath, working_dir: dir });
          assert.equal(result.ok, true, `${name}.compact compiles: ${JSON.stringify(result.diagnostics)}`);
          assert.equal(result.exitCode, 0);
          assert.ok(Array.isArray(result.circuits) && result.circuits.length > 0,
            `${name}.compact produces at least one circuit`);
        }
      );
    } finally {
      removeDir(dir);
    }
  }
});
