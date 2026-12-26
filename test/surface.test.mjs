import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCompactLabServer, SERVER_NAME, SERVER_VERSION } from "../dist/server.js";
import {
  BUDGET_SCHEMA_URI,
  GUIDE_URI,
  LAST_COMPILE_DIAGNOSTICS_URI,
  LAST_COMPILE_URI,
} from "../dist/surface.js";
import { fakeCompilerPath, makeTempDir, removeDir, withEnv, writeProjectSource } from "./helpers/env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function connectClient() {
  const server = createCompactLabServer();
  const client = new Client({ name: "compact-lab-surface-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

test("MCP server exposes the guide and zk-budget schema resources", async () => {
  const { server, client } = await connectClient();
  try {
    const listed = await client.listResources();
    const uris = listed.resources.map((resource) => resource.uri).sort();
    assert.deepEqual(
      uris,
      [BUDGET_SCHEMA_URI, GUIDE_URI, LAST_COMPILE_URI, LAST_COMPILE_DIAGNOSTICS_URI].sort(),
    );
    const guideMeta = listed.resources.find((resource) => resource.uri === GUIDE_URI);
    assert.equal(guideMeta?.mimeType, "text/markdown");
    assert.match(guideMeta?.description ?? "", /workflow/i);

    const guide = await client.readResource({ uri: GUIDE_URI });
    const guideText = guide.contents?.[0]?.text ?? "";
    assert.match(guideText, /compile_contract/);
    assert.match(guideText, /circuit_stats/);
    assert.match(guideText, /zk-budget\.json/);
    assert.match(guideText, /compact-lab-mcp compare/);

    const schema = await client.readResource({ uri: BUDGET_SCHEMA_URI });
    assert.equal(schema.contents?.[0]?.mimeType, "application/json");
    const parsed = JSON.parse(schema.contents?.[0]?.text ?? "{}");
    assert.match(parsed.title, /zk-budget/);
    assert.deepEqual(parsed.anyOf, [{ required: ["circuits"] }, { required: ["contracts"] }]);
    assert.ok(parsed.properties.contracts.additionalProperties.properties.circuits);
    assert.equal(parsed.properties.circuits.additionalProperties.properties.maxK.maximum, 100);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP server exposes workflow prompts with validated arguments", async () => {
  const { server, client } = await connectClient();
  try {
    const listed = await client.listPrompts();
    assert.deepEqual(
      listed.prompts.map((prompt) => prompt.name).sort(),
      ["audit_contract_cost", "compare_contract_designs", "preflight_contract"],
    );
    const auditMeta = listed.prompts.find((prompt) => prompt.name === "audit_contract_cost");
    assert.ok(auditMeta?.arguments?.some((arg) => arg.name === "source_path" && arg.required));

    const audit = await client.getPrompt({
      name: "audit_contract_cost",
      arguments: {
        source_path: "contract/hello.compact",
        working_dir: "/tmp/project",
        budget_file: "zk-budget.json",
      },
    });
    const auditText = audit.messages?.[0]?.content?.text ?? "";
    assert.match(auditText, /contract\/hello\.compact/);
    assert.match(auditText, /\/tmp\/project/);
    assert.match(auditText, /zk-budget\.json/);
    assert.match(auditText, /compile_contract/);
    assert.match(auditText, /circuit_stats/);
    assert.match(auditText, /readiness/);

    const compare = await client.getPrompt({
      name: "compare_contract_designs",
      arguments: { design_a: "a.compact", design_b: "b.compact" },
    });
    const compareText = compare.messages?.[0]?.content?.text ?? "";
    assert.match(compareText, /compare_designs/);
    assert.match(compareText, /a\.compact/);
    assert.match(compareText, /b\.compact/);

    const preflight = await client.getPrompt({
      name: "preflight_contract",
      arguments: { source_path: "hello.compact", check_devnet: "false" },
    });
    const preflightText = preflight.messages?.[0]?.content?.text ?? "";
    assert.match(preflightText, /check_devnet to false/);
    assert.match(preflightText, /NOT_READY/);

    // Missing required arguments must be an MCP error, not a crash.
    await assert.rejects(() => client.getPrompt({ name: "audit_contract_cost", arguments: {} }));
  } finally {
    await client.close();
    await server.close();
  }
});

test("package metadata, registry manifest and built CLI agree on version and identity", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const serverJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "server.json"), "utf8"));

  assert.equal(pkg.name, SERVER_NAME);
  assert.equal(pkg.version, SERVER_VERSION);
  assert.equal(serverJson.version, pkg.version);
  assert.equal(serverJson.packages?.[0]?.version, pkg.version);
  assert.equal(serverJson.packages?.[0]?.identifier, pkg.name);
  assert.equal(serverJson.packages?.[0]?.transport?.type, "stdio");
  assert.equal(serverJson.packages?.[0]?.registryType, "npm");
  assert.equal(serverJson.name, pkg.mcpName);
  assert.match(pkg.mcpName, /^io\.github\.Ennyw\/[a-z0-9._-]+$/);
  assert.ok(typeof serverJson.description === "string" && serverJson.description.length > 0);
  assert.ok(serverJson.description.length <= 100, "MCP Registry description limit is 100 characters");
  assert.match(serverJson.$schema, /server\.schema\.json$/);
  assert.equal(serverJson.repository?.source, "github");

  const files = pkg.files ?? [];
  for (const required of ["dist", "README.md", "LICENSE", "server.json", "CHANGELOG.md", "SECURITY.md"]) {
    assert.ok(files.includes(required), `package.json files should include ${required}`);
  }
  assert.deepEqual(pkg.bin, { "compact-lab-mcp": "dist/index.js" });
  const cli = fs.readFileSync(path.join(repoRoot, "dist", "index.js"), "utf8");
  assert.ok(cli.startsWith("#!/usr/bin/env node"), "dist/index.js must keep its shebang for npm bin");
});

test("last-compile resources follow the most recent compile in the session", async () => {
  const dir = makeTempDir();
  const { server, client } = await connectClient();
  const read = async (uri) => JSON.parse((await client.readResource({ uri })).contents[0].text);
  try {
    assert.equal((await read(LAST_COMPILE_URI)).compiled, false);
    assert.equal((await read(LAST_COMPILE_DIAGNOSTICS_URI)).compiled, false);

    writeProjectSource(dir, "ok.compact");
    writeProjectSource(dir, "fails.compact");
    await withEnv({ COMPACT_LAB_COMPILER: fakeCompilerPath }, async () => {
      await client.callTool({ name: "compile_contract", arguments: { source_path: "ok.compact", working_dir: dir } });
      const last = await read(LAST_COMPILE_URI);
      assert.equal(last.result.ok, true);
      assert.deepEqual(last.result.circuits.map((circuit) => [circuit.name, circuit.k]), [["increment", 11], ["reset", 8]]);

      // A compile that runs inside `readiness` counts too.
      await client.callTool({
        name: "readiness",
        arguments: { source_path: "fails.compact", working_dir: dir, check_devnet: false },
      });
      const diagnostics = await read(LAST_COMPILE_DIAGNOSTICS_URI);
      assert.equal(diagnostics.ok, false);
      assert.match(diagnostics.sourcePath, /fails\.compact$/);
      assert.equal(diagnostics.diagnostics[0].line, 7);
    });
  } finally {
    await client.close();
    await server.close();
    removeDir(dir);
  }
});
