#!/usr/bin/env node
// Stand-in for the toolchain's `zkir-v3` binary used only by Compact Lab tests.
// Reads fake `.zkir` JSON files written by fake-compact.mjs in "no-metrics"
// mode and reports k/rows on stderr, matching `zkir mock-compile-many`.
import fs from "node:fs";
import path from "node:path";

const logFile = process.env.FAKE_ZKIR_LOG;
const log = (entry) => {
  if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, "utf8");
};

const args = process.argv.slice(2);
log({ args });

if (process.env.FAKE_ZKIR_MODE === "fail") {
  process.stderr.write("zkir fake failure\n");
  process.exit(1);
}
if (process.env.FAKE_ZKIR_MODE === "truncated") {
  process.stderr.write('Mock compiling 2 circuits:\n  circuit "increment" (k=11, rows=1200)\n');
  process.exit(0);
}

if (args[0] !== "mock-compile-many" || !args[1]) {
  process.stderr.write("fake-zkir: expected `mock-compile-many <dir>`\n");
  process.exit(2);
}

const dir = args[1];
let files;
try {
  files = fs.readdirSync(dir).filter((name) => name.endsWith(".zkir")).sort();
} catch {
  process.stderr.write(`fake-zkir: cannot read ${dir}\n`);
  process.exit(1);
}
if (files.length === 0) {
  process.stderr.write("fake-zkir: no .zkir files\n");
  process.exit(1);
}

const lines = [`Mock compiling ${files.length} circuits:`];
for (const file of files) {
  const raw = fs.readFileSync(path.join(dir, file), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stderr.write(`fake-zkir: invalid zkir JSON: ${file}\n`);
    process.exit(1);
  }
  const name = path.basename(file, ".zkir");
  const k = parsed["fake-k"];
  const rows = parsed["fake-rows"];
  if (typeof k !== "number" || typeof rows !== "number") {
    process.stderr.write(`fake-zkir: missing fake metrics in ${file}\n`);
    process.exit(1);
  }
  // The real binary leaves a .bzkir beside each .zkir it reads.
  fs.writeFileSync(path.join(dir, `${name}.bzkir`), "fake bzkir");
  lines.push(`  circuit "${name}" (k=${k}, rows=${rows})`);
}
// Real zkir writes its report to stderr.
process.stderr.write(`${lines.join("\n")}\n`);
