import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SERVER_VERSION } from "../dist/version.js";
import { fakeCompilerPath, makeTempDir, removeDir, writeProjectSource } from "./helpers/env.mjs";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

test("CLI --version and --help exit cleanly", () => {
  const version = execFileSync(process.execPath, [entry, "--version"], { encoding: "utf8" });
  assert.equal(version.trim(), SERVER_VERSION);
  const help = execFileSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
  assert.match(help, /MCP server \(stdio\)/);
  assert.match(help, /COMPACT_LAB_COMPILER/);
});

test("stdio entry serves a full MCP session without polluting stdout", async () => {
  const dir = makeTempDir();
  writeProjectSource(dir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      ...process.env,
      COMPACT_LAB_COMPILER: fakeCompilerPath,
      FAKE_COMPACT_MODE: "success",
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const client = new Client({ name: "compact-lab-stdio-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 6);

    const compiled = await client.callTool({
      name: "compile_contract",
      arguments: { source_path: "contract/hello.compact", working_dir: dir },
    });
    assert.ok(!compiled.isError);
    assert.equal(compiled.structuredContent?.ok, true);
    assert.equal(compiled.structuredContent?.circuits?.length, 2);
    assert.match(compiled.content?.[0]?.text ?? "", /Compilation: ok/);
    const outputDir = compiled.structuredContent.outputDir;

    const stats = await client.callTool({ name: "circuit_stats", arguments: { output_dir: outputDir } });
    assert.equal(stats.structuredContent?.ok, true);
    assert.equal(stats.structuredContent?.totals?.okFiles, 12);
  } finally {
    await client.close().catch(() => {});
    removeDir(dir);
  }
  assert.ok(stderr.includes(`compact-lab-mcp ${SERVER_VERSION} running on stdio`));
});
