import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  buildCompilePlan,
  getCompilerVersion,
  interpretWslProbe,
  parseWslDistroList,
  resolveCompiler,
  shellQuote,
} from "../dist/lib/compiler.js";
import { planSpawn, runCommand } from "../dist/lib/run.js";
import { fakeCompilerPath, makeTempDir, removeDir } from "./helpers/env.mjs";

test("COMPACT_LAB_COMPILER override resolves Node-script wrappers", async () => {
  const env = { ...process.env, COMPACT_LAB_COMPILER: fakeCompilerPath };
  const resolution = await resolveCompiler(env);
  assert.ok(resolution.compiler);
  assert.equal(resolution.compiler.kind, "compact");
  assert.equal(resolution.compiler.command, path.resolve(fakeCompilerPath));
  assert.equal(resolution.compiler.viaEnv, true);
  assert.deepEqual(resolution.checked, ["COMPACT_LAB_COMPILER"]);

  const version = await getCompilerVersion(resolution.compiler, env);
  assert.equal(version.version, "compact 0.5.3 (fake)");
  assert.equal(version.error, undefined);

  const plan = await buildCompilePlan(resolution.compiler, {
    sourcePath: "C:\\work\\hello.compact",
    outputDir: "C:\\work\\out",
    skipZk: true,
    version: "0.37.0",
  });
  assert.equal(plan.kind, "compact");
  assert.deepEqual(plan.args, [
    "compile",
    "+0.37.0",
    "--skip-zk",
    "C:\\work\\hello.compact",
    "C:\\work\\out",
  ]);
  assert.deepEqual(plan.warnings, []);
});

test("COMPACT_LAB_COMPILER_KIND=compactc uses raw compactc arguments and ignores +version", async () => {
  const env = {
    ...process.env,
    COMPACT_LAB_COMPILER: fakeCompilerPath,
    COMPACT_LAB_COMPILER_KIND: "compactc",
  };
  const resolution = await resolveCompiler(env);
  assert.ok(resolution.compiler);
  assert.equal(resolution.compiler.kind, "compactc");
  const plan = await buildCompilePlan(resolution.compiler, {
    sourcePath: "/work/hello.compact",
    outputDir: "/work/out",
    skipZk: true,
    version: "0.37.0",
  });
  assert.equal(plan.kind, "compactc");
  assert.deepEqual(plan.args, ["--skip-zk", "/work/hello.compact", "/work/out"]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /compilerVersion was ignored/);
});

test("an invalid COMPACT_LAB_COMPILER override fails fast instead of falling back", async () => {
  const resolution = await resolveCompiler({
    ...process.env,
    PATH: "",
    PATH_EXT: "",
    COMPACT_LAB_COMPILER: "/definitely/missing/compact",
  });
  assert.equal(resolution.compiler, null);
  assert.deepEqual(resolution.checked, ["COMPACT_LAB_COMPILER"]);
  assert.match(resolution.envError ?? "", /does not point to an executable file/);
  assert.match(resolution.hint ?? "", /Fix COMPACT_LAB_COMPILER/);
});

test("WSL compile plan translates Windows paths and quotes shell arguments", async () => {
  const compiler = {
    kind: "wsl",
    command: "compact-lab-missing-wsl-executable",
    label: "compact",
    wslDistro: "Ubuntu",
  };
  const plan = await buildCompilePlan(compiler, {
    sourcePath: "C:\\work dir\\contract\\hello.compact",
    outputDir: "C:\\work dir\\out\\hello",
    skipZk: true,
    version: "0.37.0",
  });
  assert.equal(plan.kind, "wsl");
  assert.deepEqual(plan.args.slice(0, 4), ["-d", "Ubuntu", "--exec", "bash"]);
  assert.equal(plan.args[4], "-lc");
  const script = plan.args[5];
  assert.ok(script.startsWith("compact "));
  assert.match(script, /\+0\.37\.0/);
  assert.match(script, /--skip-zk/);
  assert.match(script, /'\/mnt\/c\/work dir\/contract\/hello\.compact'/);
  assert.match(script, /'\/mnt\/c\/work dir\/out\/hello'/);
  assert.match(plan.display, /wsl -d Ubuntu compact compile --skip-zk/);

  const defaultDistroPlan = await buildCompilePlan(
    { ...compiler, wslDistro: undefined },
    { sourcePath: "C:\\a.compact", outputDir: "C:\\out", skipZk: false },
  );
  assert.deepEqual(defaultDistroPlan.args.slice(0, 3), ["--exec", "bash", "-lc"]);
});

test("shellQuote safely single-quotes POSIX shell arguments", () => {
  assert.equal(shellQuote("plain"), "'plain'");
  assert.equal(shellQuote("it's a path"), "'it'\\''s a path'");
});

// wsl.exe writes UTF-16LE when stdout/stderr are redirected. runCommand decodes
// bytes as UTF-8, which leaves a NUL after each ASCII character; these fixtures
// reproduce that shape.
const utf16ish = (text) => [...text].map((char) => `${char}\0`).join("");

const INBOX_WSL_HELP =
  "\r\nCopyright (c) Microsoft Corporation. All rights reserved.\r\n\r\n" +
  "Usage: wsl.exe [Argument]\r\n\r\nArguments:\r\n\r\n" +
  "    --install <Options>\r\n        Install Windows Subsystem for Linux features.\r\n" +
  "    --list, -l [Options]\r\n        Lists distributions.\r\n" +
  "    --status\r\n        Show the status of Windows Subsystem for Linux.\r\n";

test("WSL probe treats the inbox wsl.exe usage/help output as 'no distribution'", () => {
  // This is what `wsl.exe -l -q` prints on a Windows machine where the WSL
  // optional feature is absent: full help on stdout plus exit code 1.
  const probe = interpretWslProbe(utf16ish(INBOX_WSL_HELP), "", 1);
  assert.deepEqual(probe.distros, []);
  assert.match(probe.error ?? "", /no usable Linux distribution/);
  assert.doesNotMatch(probe.error ?? "", /Usage:/);

  // Some builds report success while still printing help; never accept it.
  const probeZero = interpretWslProbe(utf16ish(INBOX_WSL_HELP), "", 0);
  assert.deepEqual(probeZero.distros, []);
  assert.match(probeZero.error ?? "", /no usable Linux distribution/);
});

test("WSL probe accepts real distribution lists in UTF-16-ish and UTF-8 output", () => {
  const probe = interpretWslProbe(utf16ish("Ubuntu-24.04\r\ndocker-desktop\r\n"), "", 0);
  assert.deepEqual(probe, { distros: ["Ubuntu-24.04", "docker-desktop"] });

  const plain = interpretWslProbe("Ubuntu\r\nDebian\r\n", "", 0);
  assert.deepEqual(plain, { distros: ["Ubuntu", "Debian"] });
  assert.deepEqual(parseWslDistroList(utf16ish("Ubuntu\r\n*\r\n")), ["Ubuntu"]);
});

test("WSL probe rejects help fragments as distribution names", () => {
  assert.deepEqual(
    parseWslDistroList(
      [
        "Arguments:",
        "    --install <Options>",
        "--install",
        "Install Windows Subsystem for Linux features.",
        "Options:",
        "wsl.exe [Argument]",
        "Ubuntu",
        "Ubuntu-22.04",
        "docker-desktop",
      ].join("\r\n"),
    ),
    ["Ubuntu", "Ubuntu-22.04", "docker-desktop"],
  );
});

test("WSL probe reports stderr message on exit 0 and handles other failures", () => {
  const noDistros = interpretWslProbe(
    "",
    utf16ish("Windows Subsystem for Linux has no installed distributions.\r\n"),
    0,
  );
  assert.deepEqual(noDistros.distros, []);
  assert.match(noDistros.error ?? "", /has no installed distributions/);

  const nonZero = interpretWslProbe("", "WSL 2 requires an update to its kernel component.\r\n", 1);
  assert.deepEqual(nonZero.distros, []);
  assert.match(nonZero.error ?? "", /requires an update/);

  const silentFailure = interpretWslProbe("", "", 1);
  assert.deepEqual(silentFailure.distros, []);
  assert.match(silentFailure.error ?? "", /exited with code 1/);

  // Even if a stray name is printed, a non-zero exit means WSL is unusable.
  const strayName = interpretWslProbe("Ubuntu\r\n", "error: 0x80370102\r\n", 1);
  assert.deepEqual(strayName.distros, []);
  assert.match(strayName.error ?? "", /0x80370102/);

  const timedOut = interpretWslProbe("", "", null, true);
  assert.deepEqual(timedOut.distros, []);
  assert.match(timedOut.error ?? "", /timed out/);
});

test("planSpawn runs .mjs commands through the current Node binary", () => {
  const plan = planSpawn("C:\\tools\\compact.mjs", ["compile", "a b"]);
  assert.equal(plan.file, process.execPath);
  assert.deepEqual(plan.args, ["C:\\tools\\compact.mjs", "compile", "a b"]);
});

test("runCommand captures output, exit codes and enforces timeouts", async () => {
  const ok = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);"],
    { timeoutMs: 10_000 },
  );
  assert.equal(ok.exitCode, 3);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.stdout, "out");
  assert.equal(ok.stderr, "err");
  assert.equal(ok.error, undefined);

  const started = Date.now();
  const timed = await runCommand(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"],
    { timeoutMs: 200 },
  );
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, null);
  assert.ok(Date.now() - started < 5_000);

  const missing = await runCommand("compact-lab-definitely-missing-command", [], { timeoutMs: 5_000 });
  assert.equal(missing.exitCode, null);
  assert.match(missing.error ?? "", /ENOENT|not found/i);
});

test(
  "Windows .cmd compiler shims run through cmd.exe with spaces and shell metacharacters in paths",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = makeTempDir();
    try {
      // npm installs CLI shims as .cmd files; exercise that exact shape with
      // spaces and cmd metacharacters in both the shim path and arguments.
      const shimDir = path.join(dir, "shim & dir");
      fs.mkdirSync(shimDir, { recursive: true });
      const shim = path.join(shimDir, "compact.cmd");
      fs.writeFileSync(
        shim,
        `@echo off\r\n"${process.execPath}" "${fakeCompilerPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      );
      const log = path.join(dir, "fake.log");
      const source = path.join(dir, "my contract", "hello.compact");
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, "pragma language_version 0.29;\n");
      const outputDir = path.join(dir, "out & more", "hello");

      const env = { ...process.env, COMPACT_LAB_COMPILER: shim, FAKE_COMPACT_MODE: "success", FAKE_COMPACT_LOG: log };
      const resolution = await resolveCompiler(env);
      assert.ok(resolution.compiler);
      assert.equal(resolution.compiler.kind, "compact");
      assert.equal(resolution.compiler.command, shim);

      const version = await getCompilerVersion(resolution.compiler, env);
      assert.equal(version.version, "compact 0.5.3 (fake)");

      const plan = await buildCompilePlan(resolution.compiler, { sourcePath: source, outputDir, skipZk: false });
      const run = await runCommand(plan.command, plan.args, { env, timeoutMs: 20_000 });
      assert.equal(run.error, undefined);
      assert.equal(run.exitCode, 0);
      assert.match(run.stdout, /Compiling 2 circuits:/);
      assert.equal(fs.existsSync(path.join(outputDir, "compiler", "contract-manifest.json")), true);
      assert.equal(fs.existsSync(path.join(outputDir, "keys", "increment.prover")), true);
    } finally {
      removeDir(dir);
    }
  },
);
