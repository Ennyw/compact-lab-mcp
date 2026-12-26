/**
 * Probe a Midnight network stack (node RPC + indexer + proof server) over HTTP.
 *
 * Defaults match the local `undeployed` devnet:
 *   node          http://localhost:9944
 *   indexer       http://localhost:8088/api/v4/graphql
 *   proof server  http://localhost:6300
 *
 * No SDK, wallet or Docker dependency: this only answers "is the stack up and
 * what is it serving", which is the first question of any deploy/call workflow.
 */

export interface DevnetEndpoints {
  node: string;
  indexer: string;
  proofServer: string;
}

export const DEFAULT_DEVNET_ENDPOINTS: DevnetEndpoints = {
  node: "http://localhost:9944",
  indexer: "http://localhost:8088/api/v4/graphql",
  proofServer: "http://localhost:6300",
};

export type DevnetEndpointName = "node" | "indexer" | "proof-server";

export interface EndpointProbe {
  name: DevnetEndpointName;
  /** URL that was probed, with any credentials/tokens redacted. */
  url: string;
  /** Some HTTP server answered on the URL. */
  reachable: boolean;
  /** The service answered the way that service should. */
  healthy: boolean;
  statusCode?: number;
  latencyMs: number;
  detail?: string;
  error?: string;
}

export interface DevnetStatusResult {
  ok: boolean;
  endpoints: EndpointProbe[];
  chain?: string;
  blockHeight?: number;
  proofServerVersion?: string;
  hint?: string;
}

export interface DevnetStatusFailure {
  ok: false;
  error: string;
  endpoints: [];
}

const SECRET_QUERY_KEY = /^(project_id|projectid|token|apikey|api_key|api-key|access_token|key|secret|password)$/i;

/** Mask token-looking query values and URL credentials, even in strings that are not valid URLs. */
export function redactText(text: string): string {
  return text
    .replace(/((?:project_id|projectid|token|apikey|api_key|api-key|access_token|key|secret|password)=)([^&\s"']+)/gi, "$1***")
    .replace(/(\/\/[^/\s:@]*:)[^/\s@]+@/g, "$1***@")
    .replace(/(\/\/)[^/\s:@]+@/g, "$1***@");
}

export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY_KEY.test(key) && url.searchParams.get(key) !== "***") {
        url.searchParams.set(key, "***");
        changed = true;
      }
    }
    if (url.password) {
      url.password = "***";
      changed = true;
    } else if (url.username) {
      // A lone username is how some providers carry an access token.
      url.username = "***";
      changed = true;
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function oneLine(text: string | undefined, max = 160): string {
  const collapsed = (text ?? "").replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Strip trailing slashes and validate that a URL is http(s). */
export function checkHttpUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: `not a valid URL: ${redactText(value)}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `expected an http:// or https:// URL, got ${parsed.protocol}//` };
  }
  return { ok: true, url: value };
}

export function resolveDevnetEndpoints(
  overrides: Partial<DevnetEndpoints> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DevnetEndpoints {
  const pick = (override: string | undefined, envName: string, fallback: string): string => {
    const value = override?.trim();
    if (value) return value;
    const fromEnv = env[envName]?.trim();
    if (fromEnv) return fromEnv;
    return fallback;
  };
  return {
    node: pick(overrides?.node, "MIDNIGHT_NODE_URL", DEFAULT_DEVNET_ENDPOINTS.node),
    indexer: pick(overrides?.indexer, "MIDNIGHT_INDEXER_URL", DEFAULT_DEVNET_ENDPOINTS.indexer),
    proofServer: pick(overrides?.proofServer, "MIDNIGHT_PROOF_SERVER_URL", DEFAULT_DEVNET_ENDPOINTS.proofServer),
  };
}

export function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return `timed out after ${timeoutMs} ms`;
    }
    const cause = (error as { cause?: unknown }).cause;
    const causeRecord = isRecord(cause) ? cause : undefined;
    let code = asString(causeRecord?.code);
    if (!code && Array.isArray(causeRecord?.errors)) {
      // Happy-eyeballs failures (localhost -> ::1 and 127.0.0.1) surface as an
      // AggregateError; the first inner error carries the useful code.
      const first = causeRecord.errors.find((entry) => isRecord(entry) && asString(entry.code));
      if (isRecord(first)) code = asString(first.code);
    }
    if (code === "ECONNREFUSED") return "connection refused (service is not running or not listening on this port)";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host not found";
    if (code === "ECONNRESET") return "connection reset";
    if (code === "CERT_HAS_EXPIRED" || code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "SELF_SIGNED_CERT_IN_CHAIN") {
      return `TLS error (${code})`;
    }
    if (code) return code;
    return redactText(error.message || error.name);
  }
  return redactText(String(error));
}

interface FetchOutcome {
  response?: Response;
  text?: string;
  latencyMs: number;
  error?: string;
}

const MAX_BODY_BYTES = 64 * 1024;

/** Read at most MAX_BODY_BYTES; probes only need a small JSON document. */
async function readBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the rest of the download.
  for await (const chunk of response.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BODY_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8");
}

/** fetch() rejects URLs with credentials, so send them as a Basic auth header. */
function splitCredentials(raw: string): { url: string; headers: Record<string, string> } {
  const url = new URL(raw);
  if (!url.username && !url.password) return { url: raw, headers: {} };
  const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  url.username = "";
  url.password = "";
  return { url: url.toString(), headers: { authorization: `Basic ${Buffer.from(credentials).toString("base64")}` } };
}

async function fetchSafe(url: string, init: { method: string; headers: Record<string, string>; body?: string }, timeoutMs: number): Promise<FetchOutcome> {
  const startedAt = Date.now();
  try {
    const target = splitCredentials(url);
    const response = await fetch(target.url, {
      ...init,
      headers: { ...init.headers, ...target.headers },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Error pages can echo the request URL, so never keep a token from one.
    const text = redactText(await readBody(response));
    return { response, text, latencyMs: Date.now() - startedAt };
  } catch (error) {
    return { latencyMs: Date.now() - startedAt, error: describeFetchError(error, timeoutMs) };
  }
}

async function probeNode(url: string, timeoutMs: number): Promise<{ probe: EndpointProbe; chain?: string }> {
  const startedAt = Date.now();
  const rpc = (method: string): Promise<FetchOutcome> =>
    fetchSafe(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
      },
      timeoutMs,
    );

  const [chainRes, healthRes] = await Promise.all([rpc("system_chain"), rpc("system_health")]);
  const base = { name: "node" as const, url: redactUrl(url) };

  if (!chainRes.response) {
    return {
      probe: {
        ...base,
        reachable: false,
        healthy: false,
        latencyMs: Date.now() - startedAt,
        error: chainRes.error ?? "no response",
      },
    };
  }

  const status = chainRes.response.status;
  const json = parseJson(chainRes.text);
  const record = isRecord(json) ? json : undefined;
  const rpcError = isRecord(record?.error) ? record.error : undefined;
  const chain = asString(record?.result);

  if (!chainRes.response.ok) {
    const body = oneLine(chainRes.text);
    return {
      probe: {
        ...base,
        reachable: true,
        healthy: false,
        statusCode: status,
        latencyMs: Date.now() - startedAt,
        error: `HTTP ${status}${body ? `: ${body}` : ""}`,
      },
    };
  }
  if (rpcError) {
    const message = asString(rpcError.message) ?? "unknown RPC error";
    return {
      probe: {
        ...base,
        reachable: true,
        healthy: false,
        statusCode: status,
        latencyMs: Date.now() - startedAt,
        error: `RPC error from system_chain: ${message}`,
      },
    };
  }
  if (!chain) {
    const body = oneLine(chainRes.text);
    return {
      probe: {
        ...base,
        reachable: true,
        healthy: false,
        statusCode: status,
        latencyMs: Date.now() - startedAt,
        error: `unexpected response to system_chain (expected a JSON-RPC result)${body ? `: ${body}` : ""}`,
      },
    };
  }

  const healthParts: string[] = [`chain "${chain}"`];
  const healthJson = parseJson(healthRes.text);
  const health = isRecord(healthJson) && isRecord(healthJson.result) ? healthJson.result : undefined;
  if (health) {
    const peers = asNumber(health.peers);
    const syncing = typeof health.isSyncing === "boolean" ? health.isSyncing : undefined;
    if (peers !== undefined) healthParts.push(`peers=${peers}`);
    if (syncing !== undefined) healthParts.push(`syncing=${syncing ? "yes" : "no"}`);
  }

  return {
    probe: {
      ...base,
      reachable: true,
      healthy: true,
      statusCode: status,
      latencyMs: Date.now() - startedAt,
      detail: healthParts.join(", "),
    },
    chain,
  };
}

const INDEXER_QUERY = "{ block { height } }";

async function probeIndexer(url: string, timeoutMs: number): Promise<{ probe: EndpointProbe; blockHeight?: number }> {
  const startedAt = Date.now();
  const res = await fetchSafe(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query: INDEXER_QUERY }),
    },
    timeoutMs,
  );
  const base = { name: "indexer" as const, url: redactUrl(url) };
  if (!res.response) {
    return {
      probe: { ...base, reachable: false, healthy: false, latencyMs: Date.now() - startedAt, error: res.error ?? "no response" },
    };
  }

  const status = res.response.status;
  const latencyMs = Date.now() - startedAt;
  if (!res.response.ok) {
    const body = oneLine(res.text);
    return {
      probe: {
        ...base,
        reachable: true,
        healthy: false,
        statusCode: status,
        latencyMs,
        error: `HTTP ${status}${body ? `: ${body}` : ""}`,
      },
    };
  }

  const json = parseJson(res.text);
  const record = isRecord(json) ? json : undefined;
  const data = isRecord(record?.data) ? record.data : undefined;
  const block = isRecord(data?.block) ? data.block : undefined;
  const height = asNumber(block?.height);
  if (height !== undefined) {
    return {
      probe: {
        ...base,
        reachable: true,
        healthy: true,
        statusCode: status,
        latencyMs,
        detail: `block height ${height}`,
      },
      blockHeight: height,
    };
  }

  const errors = Array.isArray(record?.errors) ? record.errors : [];
  const firstError = errors.map((entry) => (isRecord(entry) ? asString(entry.message) : undefined)).find(Boolean);
  const error = firstError
    ? `GraphQL error: ${firstError}`
    : `unexpected response (expected data.block.height; is this the indexer GraphQL endpoint?): ${oneLine(res.text) || "(empty body)"}`;
  return {
    probe: { ...base, reachable: true, healthy: false, statusCode: status, latencyMs, error },
  };
}

const PROOF_READY_STATUSES = new Set(["ok", "ready", "healthy"]);

async function probeProofServer(
  rawUrl: string,
  timeoutMs: number,
): Promise<{ probe: EndpointProbe; version?: string }> {
  const startedAt = Date.now();
  const routeUrl = (route: string): string => {
    const url = new URL(rawUrl.trim());
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${route}`;
    return url.toString();
  };
  const get = (path: string): Promise<FetchOutcome> =>
    fetchSafe(routeUrl(path), { method: "GET", headers: { accept: "application/json, text/plain" } }, timeoutMs);

  let endpoint = "health";
  let res = await get("health");
  let json = res.response ? parseJson(res.text) : undefined;
  let statusField = isRecord(json) ? asString(json.status) : undefined;

  // Some proof-server builds expose /ready instead of /health; fall back only
  // when the first route is missing, never after a real answer.
  if (res.response && statusField === undefined && (res.response.status === 404 || res.response.status === 405)) {
    endpoint = "ready";
    res = await get("ready");
    json = res.response ? parseJson(res.text) : undefined;
    statusField = isRecord(json) ? asString(json.status) : undefined;
  }

  const probeBase = { name: "proof-server" as const, url: redactUrl(rawUrl) };
  if (!res.response) {
    return {
      probe: { ...probeBase, reachable: false, healthy: false, latencyMs: Date.now() - startedAt, error: res.error ?? "no response" },
    };
  }

  const status = res.response.status;
  if (!res.response.ok || statusField === undefined) {
    const error = !res.response.ok
      ? `HTTP ${status} from /${endpoint}`
      : `unexpected response from /${endpoint} (expected a JSON status field)`;
    return {
      probe: { ...probeBase, reachable: true, healthy: false, statusCode: status, latencyMs: Date.now() - startedAt, error },
    };
  }

  const ready = PROOF_READY_STATUSES.has(statusField.toLowerCase());
  const detailParts = [`status=${statusField}`];
  let version: string | undefined;
  if (ready) {
    const versionRes = await get("version");
    if (versionRes.response?.ok) {
      const raw = oneLine(versionRes.text, 80);
      if (raw) {
        version = raw;
        detailParts.push(`version ${raw}`);
      }
    }
  }

  return {
    probe: {
      ...probeBase,
      reachable: true,
      healthy: ready,
      statusCode: status,
      latencyMs: Date.now() - startedAt,
      detail: detailParts.join(", "),
      ...(ready ? {} : { error: `proof server reports status "${statusField}" (not ready)` }),
    },
    ...(version ? { version } : {}),
  };
}

export interface DevnetProbeOptions {
  endpoints: DevnetEndpoints;
  timeoutMs?: number;
}

/** Actionable next steps for whichever endpoints are not healthy. */
export function buildDevnetHint(unhealthy: readonly string[]): string {
  if (unhealthy.length === 1 && unhealthy[0] === "proof-server") {
    return (
      "Not healthy: proof-server. The proof server always runs locally, even when the node/indexer are public: " +
      "start one with Docker (docker run -p 6300:6300 midnightntwrk/proof-server:9.0.2), or run an example's " +
      "local network from midnight-examples (https://github.com/midnightntwrk/midnight-examples: " +
      "cd examples/hello-world && npm run env:up), or point proof_server_url / MIDNIGHT_PROOF_SERVER_URL at a running proof server."
    );
  }
  return (
    `Not healthy: ${unhealthy.join(", ")}. Local stack: run an example's local network from midnight-examples ` +
    "(https://github.com/midnightntwrk/midnight-examples: cd examples/hello-world && npm run env:up), or start the " +
    "proof server alone with Docker (docker run -p 6300:6300 midnightntwrk/proof-server:9.0.2). " +
    "Public Preview (no token): node " +
    "https://rpc.preview.midnight.network, indexer https://indexer.preview.midnight.network/api/v4/graphql. " +
    "Preprod/Mainnet use Blockfrost URLs with ?project_id=... (see https://docs.midnight.network/guides/networks-and-environments). " +
    "Override endpoints with node_url / indexer_url / proof_server_url or MIDNIGHT_NODE_URL, MIDNIGHT_INDEXER_URL and MIDNIGHT_PROOF_SERVER_URL."
  );
}

export async function probeDevnet(options: DevnetProbeOptions): Promise<DevnetStatusResult> {
  const timeoutMs = options.timeoutMs ?? 2500;
  const { endpoints } = options;

  const [node, indexer, proof] = await Promise.all([
    probeNode(endpoints.node, timeoutMs),
    probeIndexer(endpoints.indexer, timeoutMs),
    probeProofServer(endpoints.proofServer, timeoutMs),
  ]);

  const probes: EndpointProbe[] = [node.probe, indexer.probe, proof.probe];
  const ok = probes.every((probe) => probe.healthy);
  const unhealthy = probes.filter((probe) => !probe.healthy).map((probe) => probe.name);
  const result: DevnetStatusResult = {
    ok,
    endpoints: probes,
    ...(node.chain ? { chain: node.chain } : {}),
    ...(indexer.blockHeight !== undefined ? { blockHeight: indexer.blockHeight } : {}),
    ...(proof.version ? { proofServerVersion: proof.version } : {}),
    ...(ok ? {} : { hint: buildDevnetHint(unhealthy) }),
  };
  return result;
}
