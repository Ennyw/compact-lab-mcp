import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  buildDevnetHint,
  checkHttpUrl,
  redactText,
  redactUrl,
  resolveDevnetEndpoints,
} from "../dist/lib/devnet.js";
import { getDevnetStatus } from "../dist/tools/devnet.js";
import { withEnv } from "./helpers/env.mjs";

function startServer(handler) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = http.createServer(handler);
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

/** A fake node + indexer + proof server that answer the way the docs describe. */
function goodStack() {
  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body = await readBody(req);
    if (url.pathname === "/") {
      let parsed = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        // fallthrough to the generic JSON-RPC error
      }
      if (parsed.method === "system_chain") {
        return sendJson(res, 200, { jsonrpc: "2.0", id: parsed.id ?? 1, result: "Midnight Local Test" });
      }
      if (parsed.method === "system_health") {
        return sendJson(res, 200, {
          jsonrpc: "2.0",
          id: parsed.id ?? 1,
          result: { peers: 3, isSyncing: false, shouldHavePeers: true },
        });
      }
      return sendJson(res, 200, {
        jsonrpc: "2.0",
        id: parsed.id ?? 1,
        error: { code: -32601, message: "Method not found" },
      });
    }
    if (url.pathname === "/api/v4/graphql" && req.method === "POST") {
      const parsed = JSON.parse(body || "{}");
      assert.match(parsed.query, /block\s*\{\s*height\s*\}/);
      return sendJson(res, 200, { data: { block: { height: 42, hash: "0xabc" } } });
    }
    if (url.pathname === "/health") return sendJson(res, 200, { status: "ok" });
    if (url.pathname === "/ready") {
      return sendJson(res, 200, { status: "ready", jobsProcessing: 0, jobsPending: 0, jobCapacity: 4 });
    }
    if (url.pathname === "/version") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("7.1.0\n");
    }
    return sendJson(res, 404, { error: "not found" });
  };
}

async function closedPortUrl() {
  const server = await startServer((req, res) => res.end());
  const url = server.url;
  await server.close();
  return url;
}

test("devnet status reports a healthy stack with chain, block height and proof server version", async () => {
  const server = await startServer(goodStack());
  try {
    const outcome = await getDevnetStatus({
      node_url: server.url,
      indexer_url: `${server.url}/api/v4/graphql`,
      proof_server_url: server.url,
      timeout_ms: 1500,
    });
    assert.equal(outcome.isError, false);
    const result = outcome.result;
    assert.equal(result.ok, true);
    assert.equal(result.chain, "Midnight Local Test");
    assert.equal(result.blockHeight, 42);
    assert.equal(result.proofServerVersion, "7.1.0");
    assert.equal(result.hint, undefined);

    assert.deepEqual(
      result.endpoints.map((probe) => [probe.name, probe.reachable, probe.healthy, probe.statusCode]),
      [
        ["node", true, true, 200],
        ["indexer", true, true, 200],
        ["proof-server", true, true, 200],
      ],
    );
    const node = result.endpoints[0];
    assert.match(node.detail, /chain "Midnight Local Test"/);
    assert.match(node.detail, /peers=3/);
    assert.match(node.detail, /syncing=no/);
    assert.equal(result.endpoints[1].detail, "block height 42");
    assert.equal(result.endpoints[2].detail, "status=ok, version 7.1.0");

    assert.match(outcome.text, /Devnet: READY \(3\/3 endpoints healthy\)/);
    assert.match(outcome.text, /Chain: Midnight Local Test, block height 42/);
    assert.match(outcome.text, /node\s+ok\s+\(\d+ ms, HTTP 200\)\s+http:\/\/127\.0\.0\.1:\d+ — chain "Midnight Local Test", peers=3, syncing=no/);
    assert.match(outcome.text, /indexer\s+ok\s+.* — block height 42/);
    assert.match(outcome.text, /proof-server\s+ok\s+.* — status=ok, version 7\.1\.0/);
    assert.doesNotMatch(outcome.text, /Hint:/);
  } finally {
    await server.close();
  }
});

test("devnet status marks a refused stack NOT READY and explains how to start it", async () => {
  const dead = await closedPortUrl();
  const outcome = await getDevnetStatus({
    node_url: dead,
    indexer_url: `${dead}/api/v4/graphql`,
    proof_server_url: dead,
    timeout_ms: 1200,
  });
  assert.equal(outcome.isError, false);
  assert.equal(outcome.result.ok, false);
  for (const probe of outcome.result.endpoints) {
    assert.equal(probe.reachable, false);
    assert.equal(probe.healthy, false);
    assert.match(probe.error ?? "", /connection refused|timed out|ECONNREFUSED/);
    assert.equal(probe.statusCode, undefined);
  }
  assert.match(outcome.text, /Devnet: NOT READY \(0\/3 endpoints healthy\)/);
  assert.match(outcome.text, /unreachable/);
  assert.match(outcome.result.hint ?? "", /Not healthy: node, indexer, proof-server/);
  assert.match(outcome.result.hint ?? "", /midnight-examples/);
  assert.match(outcome.text, /Hint:/);
});

test("devnet status distinguishes reachable-but-unhealthy services", async () => {
  const server = await startServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body = await readBody(req);
    if (url.pathname === "/rpc") {
      return sendJson(res, 200, {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "Missing method" },
      });
    }
    if (url.pathname === "/graphql") {
      res.writeHead(500, { "content-type": "text/plain" });
      return res.end("indexer exploded\n");
    }
    if (url.pathname === "/proof/health") return sendJson(res, 404, { error: "not found" });
    if (url.pathname === "/proof/ready") {
      return sendJson(res, 200, { status: "warming", jobsPending: 5, jobCapacity: 4 });
    }
    void body;
    return sendJson(res, 404, { error: "not found" });
  });
  try {
    const outcome = await getDevnetStatus({
      node_url: `${server.url}/rpc`,
      indexer_url: `${server.url}/graphql`,
      proof_server_url: `${server.url}/proof`,
      timeout_ms: 1500,
    });
    assert.equal(outcome.result.ok, false);
    const [node, indexer, proof] = outcome.result.endpoints;
    assert.equal(node.reachable, true);
    assert.equal(node.healthy, false);
    assert.equal(node.statusCode, 200);
    assert.equal(node.error, "RPC error from system_chain: Missing method");

    assert.equal(indexer.reachable, true);
    assert.equal(indexer.healthy, false);
    assert.equal(indexer.statusCode, 500);
    assert.match(indexer.error, /HTTP 500: indexer exploded/);

    assert.equal(proof.reachable, true);
    assert.equal(proof.healthy, false);
    assert.equal(proof.statusCode, 200);
    assert.match(proof.error, /status "warming" \(not ready\)/);
    assert.equal(proof.detail, "status=warming");

    assert.equal(outcome.result.chain, undefined);
    assert.equal(outcome.result.blockHeight, undefined);
    assert.equal(outcome.result.proofServerVersion, undefined);
    assert.match(outcome.text, /Devnet: NOT READY \(0\/3 endpoints healthy\)/);
    assert.match(outcome.text, /Hint: Not healthy: node, indexer, proof-server/);
  } finally {
    await server.close();
  }
});

test("devnet status falls back to proof server /ready and reports GraphQL errors", async () => {
  const server = await startServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body = await readBody(req);
    if (url.pathname === "/rpc") {
      if (body.includes("system_chain")) {
        return sendJson(res, 200, { jsonrpc: "2.0", id: 1, result: "Midnight Preview" });
      }
      // A node that refuses system_health but still serves chain info is usable.
      res.writeHead(500);
      return res.end("health unavailable");
    }
    if (url.pathname === "/graphql") {
      return sendJson(res, 200, {
        errors: [{ message: "Cannot query field \"block\" on type \"Query\"." }],
      });
    }
    if (url.pathname === "/ready") {
      return sendJson(res, 200, { status: "ready", jobsProcessing: 1, jobsPending: 0, jobCapacity: 4 });
    }
    if (url.pathname === "/version") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("8.0.0");
    }
    return sendJson(res, 404, { error: "not found" });
  });
  try {
    const outcome = await getDevnetStatus({
      node_url: `${server.url}/rpc`,
      indexer_url: `${server.url}/graphql`,
      proof_server_url: server.url,
      timeout_ms: 1500,
    });
    const [node, indexer, proof] = outcome.result.endpoints;
    assert.equal(node.healthy, true);
    assert.equal(node.detail, 'chain "Midnight Preview"');

    assert.equal(indexer.reachable, true);
    assert.equal(indexer.healthy, false);
    assert.match(indexer.error, /^GraphQL error: Cannot query field/);

    assert.equal(proof.healthy, true);
    assert.equal(proof.detail, "status=ready, version 8.0.0");
    assert.equal(outcome.result.proofServerVersion, "8.0.0");
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.chain, "Midnight Preview");

    assert.match(outcome.text, /Devnet: NOT READY \(2\/3 endpoints healthy\)/);
    assert.match(outcome.result.hint ?? "", /Not healthy: indexer/);
  } finally {
    await server.close();
  }
});

test("devnet status gives a proof-server-specific hint when node and indexer are healthy", async () => {
  const server = await startServer(goodStack());
  try {
    const deadProof = await closedPortUrl();
    const outcome = await getDevnetStatus({
      node_url: server.url,
      indexer_url: `${server.url}/api/v4/graphql`,
      proof_server_url: deadProof,
      timeout_ms: 1500,
    });
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.chain, "Midnight Local Test");
    assert.equal(outcome.result.blockHeight, 42);
    const [node, indexer, proof] = outcome.result.endpoints;
    assert.equal(node.healthy, true);
    assert.equal(indexer.healthy, true);
    assert.equal(proof.reachable, false);
    assert.match(outcome.result.hint ?? "", /^Not healthy: proof-server\. The proof server always runs locally/);
    assert.match(outcome.result.hint ?? "", /midnight-examples/);
    assert.match(outcome.result.hint ?? "", /midnightntwrk\/proof-server:9\.0\.2/);
    assert.match(outcome.result.hint ?? "", /MIDNIGHT_PROOF_SERVER_URL/);
    assert.doesNotMatch(outcome.result.hint ?? "", /Public Preview/);
    assert.match(outcome.text, /Devnet: NOT READY \(2\/3 endpoints healthy\)/);
    assert.match(outcome.text, /Hint: Not healthy: proof-server\./);
  } finally {
    await server.close();
  }
});

test("devnet status generic hint points at the local stack, public Preview and Blockfrost", () => {
  const hint = buildDevnetHint(["node", "indexer"]);
  assert.match(hint, /^Not healthy: node, indexer\./);
  assert.match(hint, /midnight-examples/);
  assert.match(hint, /proof-server:9\.0\.2/);
  assert.match(hint, /https:\/\/rpc\.preview\.midnight\.network/);
  assert.match(hint, /https:\/\/indexer\.preview\.midnight\.network\/api\/v4\/graphql/);
  assert.match(hint, /Blockfrost URLs with \?project_id=/);
  assert.match(hint, /MIDNIGHT_NODE_URL/);
});

test("devnet status enforces per-request timeouts", async () => {
  const server = await startServer(() => {
    // Accept the connection and never answer.
  });
  try {
    const started = Date.now();
    const outcome = await getDevnetStatus({
      node_url: server.url,
      indexer_url: `${server.url}/api/v4/graphql`,
      proof_server_url: server.url,
      timeout_ms: 300,
    });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(outcome.result.ok, false);
    for (const probe of outcome.result.endpoints) {
      assert.equal(probe.reachable, false);
      assert.equal(probe.error, "timed out after 300 ms");
    }
  } finally {
    await server.close();
  }
});

test("devnet URLs reject non-http schemes and redact tokens", async () => {
  const bad = await getDevnetStatus({ node_url: "ftp://example.com/rpc" });
  assert.equal(bad.isError, true);
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.error, /node_url: expected an http:\/\/ or https:\/\/ URL/);
  assert.match(bad.text, /Devnet status failed/);

  const unparsable = await getDevnetStatus({ indexer_url: "not a url?token=supersecret" });
  assert.equal(unparsable.isError, true);
  assert.match(unparsable.result.error, /indexer_url: not a valid URL/);
  assert.doesNotMatch(JSON.stringify(unparsable.result), /supersecret/);
  assert.match(unparsable.result.error, /token=\*\*\*/);

  assert.equal(checkHttpUrl("http://localhost:9944").ok, true);
  assert.equal(checkHttpUrl("  https://rpc.example/path?x=1  ").ok, true);
  assert.equal(checkHttpUrl("file:///etc/passwd").ok, false);

  assert.equal(
    redactUrl("http://user:hunter2@localhost:9944/rpc?project_id=abc123&x=1"),
    "http://user:***@localhost:9944/rpc?project_id=***&x=1",
  );
  assert.equal(redactUrl("http://localhost:9944"), "http://localhost:9944");
  assert.equal(redactUrl("not a url?project_id=shh"), "not a url?project_id=shh");
  assert.equal(redactText("failed for project_id=secret&x=1 token=xyz"), "failed for project_id=***&x=1 token=***");
});

test("devnet status reads endpoint defaults from MIDNIGHT_* env vars and never leaks tokens", async () => {
  const server = await startServer(goodStack());
  try {
    const token = "project_id=super-secret-token";
    await withEnv(
      {
        MIDNIGHT_NODE_URL: server.url,
        MIDNIGHT_INDEXER_URL: `${server.url}/api/v4/graphql?${token}`,
        MIDNIGHT_PROOF_SERVER_URL: server.url,
      },
      async () => {
        assert.deepEqual(resolveDevnetEndpoints(undefined), {
          node: server.url,
          indexer: `${server.url}/api/v4/graphql?${token}`,
          proofServer: server.url,
        });
        // Explicit arguments win over the environment.
        assert.equal(resolveDevnetEndpoints({ node: "http://example.test" }).node, "http://example.test");

        const outcome = await getDevnetStatus({ timeout_ms: 1500 });
        assert.equal(outcome.result.ok, true);
        assert.equal(outcome.result.blockHeight, 42);
        const serialized = JSON.stringify(outcome.result);
        assert.doesNotMatch(serialized, /super-secret-token/);
        assert.doesNotMatch(outcome.text, /super-secret-token/);
        assert.match(serialized, /project_id=\*{3}/);
        assert.match(outcome.text, /project_id=\*{3}/);
        const indexer = outcome.result.endpoints.find((probe) => probe.name === "indexer");
        assert.ok(indexer);
        assert.match(indexer.url, /\/api\/v4\/graphql\?project_id=\*{3}$/);
      },
    );
  } finally {
    await server.close();
  }
});

test("credentials in endpoint URLs are sent as basic auth and never printed", async () => {
  const seen = new Set();
  const stack = goodStack();
  const server = await startServer((req, res) => {
    seen.add(req.headers.authorization);
    return stack(req, res);
  });
  const withLogin = (url) => url.replace("http://", "http://bob:hunter2@");
  try {
    const up = await getDevnetStatus({
      node_url: withLogin(server.url),
      indexer_url: withLogin(`${server.url}/api/v4/graphql`),
      proof_server_url: withLogin(server.url),
    });
    assert.equal(up.result.ok, true, up.text);
    assert.deepEqual([...seen], [`Basic ${Buffer.from("bob:hunter2").toString("base64")}`]);
    assert.doesNotMatch(up.text + JSON.stringify(up.result), /hunter2/);
  } finally {
    await server.close();
  }
  const down = await getDevnetStatus({ node_url: withLogin(server.url), indexer_url: withLogin(server.url), proof_server_url: withLogin(server.url), timeout_ms: 1000 });
  assert.equal(down.result.ok, false);
  assert.doesNotMatch(down.text + JSON.stringify(down.result), /hunter2/);
  assert.equal(redactText("bad URL http://bob:hunter2@host/x"), "bad URL http://bob:***@host/x");
  assert.equal(redactUrl("https://sometoken@host/rpc"), "https://***@host/rpc");
});

test("proof-server URLs keep their query string on every route, and echoed tokens are masked", async () => {
  const paths = [];
  const server = await startServer((req, res) => {
    paths.push(req.url);
    if (req.url.startsWith("/proof/health")) return sendJson(res, 200, { status: "ok" });
    if (req.url.startsWith("/proof/version")) return res.end("9.0.2");
    res.writeHead(403);
    res.end(`denied: ${req.url}`);
  });
  try {
    const { result, text } = await getDevnetStatus({
      node_url: `${server.url}/?token=s3cret`,
      indexer_url: `${server.url}/?token=s3cret`,
      proof_server_url: `${server.url}/proof/?token=s3cret`,
    });
    assert.equal(result.endpoints.find((entry) => entry.name === "proof-server").healthy, true);
    assert.ok(paths.includes("/proof/health?token=s3cret"));
    assert.doesNotMatch(text + JSON.stringify(result), /s3cret/);
  } finally {
    await server.close();
  }
});
