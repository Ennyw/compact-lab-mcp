import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  fingerprintCompiledArtifacts,
  readCompileCache,
  writeCompileCache,
  type CompileCacheFingerprint,
} from "./cache.js";
import { measureCircuitsWithZkir } from "./zkir.js";

export type ArtifactRole =
  | "compiler"
  | "contract"
  | "prover"
  | "verifier"
  | "zkir"
  | "bzkir"
  | "other";

export type ArtifactStatus =
  | "ok"
  | "mismatch"
  | "missing"
  | "lfs-pointer"
  | "unlisted"
  | "computed";

export interface ArtifactFileStat {
  path: string;
  role: ArtifactRole;
  circuit?: string;
  bytes: number | null;
  expectedBytes?: number;
  sha256?: string;
  expectedSha256?: string;
  status: ArtifactStatus;
}

export interface CircuitArgument {
  name: string;
  type: string;
}

export interface CircuitArtifactSizes {
  proverBytes: number;
  verifierBytes: number;
  zkirBytes: number;
  bzkirBytes: number;
  totalBytes: number;
}

export interface CircuitStats {
  name: string;
  pure: boolean;
  proof: boolean;
  arguments: CircuitArgument[];
  resultType: string;
  k?: number;
  rows?: number;
  artifacts: {
    prover?: ArtifactFileStat;
    verifier?: ArtifactFileStat;
    zkir?: ArtifactFileStat;
    bzkir?: ArtifactFileStat;
  };
  bytes: CircuitArtifactSizes;
}

export interface CircuitStatsTotals {
  circuits: number;
  files: number;
  bytesOnDisk: number;
  manifestBytes: number | null;
  proverBytes: number;
  verifierBytes: number;
  zkirBytes: number;
  bzkirBytes: number;
  contractBytes: number;
  compilerBytes: number;
  otherBytes: number;
  okFiles: number;
  mismatchedFiles: number;
  missingFiles: number;
  lfsPointerFiles: number;
  unlistedFiles: number;
}

export interface CircuitStatsResult {
  outputDir: string;
  /** Set when a source file was supplied for the staleness check. */
  sourcePath?: string;
  /** True when sourcePath is newer than every artifact in the output directory. */
  stale?: boolean;
  compiler: {
    version?: string;
    commit?: string;
    languageVersion?: string;
    runtimeVersion?: string;
  };
  manifestVersion?: string;
  circuits: CircuitStats[];
  files: ArtifactFileStat[];
  totals: CircuitStatsTotals;
  warnings: string[];
}

export class StatsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StatsError";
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

function asIntegerString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return value;
  return undefined;
}

/**
 * JSON numbers are IEEE-754 doubles, so values above 2^53 (e.g. Compact's
 * u64 `maxval: 18446744073709551615`) are silently rounded by JSON.parse.
 * Quote unsafe integer tokens outside strings before parsing so their exact
 * decimal text survives; asIntegerString() accepts either form.
 */
function quoteUnsafeIntegers(raw: string): string {
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === '"') {
      const start = index;
      index += 1;
      while (index < raw.length) {
        const inner = raw[index]!;
        index += 1;
        if (inner === "\\") index += 1;
        else if (inner === '"') break;
      }
      out += raw.slice(start, index);
      continue;
    }
    if (char === "-" || (char >= "0" && char <= "9")) {
      const start = index;
      index += 1;
      while (index < raw.length && /[0-9.eE+-]/.test(raw[index]!)) index += 1;
      const token = raw.slice(start, index);
      out += /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? `"${token}"` : token;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function describeType(type: unknown, depth = 0): string {
  if (depth > 4) return "…";
  if (typeof type === "string") return type;
  if (!isRecord(type)) return "unknown";
  const name = asString(type["type-name"]) ?? "unknown";

  switch (name) {
    case "Tuple": {
      const types = Array.isArray(type.types) ? type.types : [];
      return `[${types.map((item) => describeType(item, depth + 1)).join(", ")}]`;
    }
    case "Bytes": {
      const length = asNumber(type.length);
      return length !== undefined ? `Bytes<${length}>` : "Bytes";
    }
    case "Uint": {
      const maxval = asIntegerString(type.maxval);
      return maxval !== undefined ? `Uint<${maxval}>` : "Uint";
    }
    case "Opaque": {
      const inner = type.string ?? type.type ?? type.inner;
      if (typeof inner === "string") return `Opaque<"${inner}">`;
      if (inner !== undefined) return `Opaque<${describeType(inner, depth + 1)}>`;
      return "Opaque";
    }
    case "Struct": {
      const structName = asString(type.name);
      const elements = Array.isArray(type.elements) ? type.elements : [];
      const fields = elements
        .filter(isRecord)
        .map((element) => {
          const fieldName = asString(element.name) ?? "?";
          return `${fieldName}: ${describeType(element.type, depth + 1)}`;
        });
      const rendered = `${structName ? `${structName} ` : ""}{ ${fields.join(", ")} }`;
      return rendered;
    }
    case "Enum": {
      const enumName = asString(type.name);
      const members = Array.isArray(type.members) ? type.members : [];
      const names = members.map((member) =>
        typeof member === "string" ? member : isRecord(member) ? (asString(member.name) ?? "?") : "?",
      );
      return `${enumName ? `${enumName} ` : ""}{ ${names.join(" | ")} }`;
    }
    default: {
      const elements = Array.isArray(type.types) ? type.types : Array.isArray(type.elements) ? type.elements : null;
      if (elements) {
        const renderedElements = elements
          .map((item) => {
            if (isRecord(item) && "type" in item) {
              return `${asString(item.name) ?? "?"}: ${describeType(item.type, depth + 1)}`;
            }
            return describeType(item, depth + 1);
          })
          .join(", ");
        return `${name}<${renderedElements}>`;
      }
      return name;
    }
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

interface ExpectedFile {
  size: number;
  hash: string;
}

function flattenManifestNode(
  node: unknown,
  prefix: string,
  out: Map<string, ExpectedFile>,
): void {
  if (!isRecord(node)) return;
  const type = node.type;
  if (type === "file") {
    const size = asNumber(node.size);
    const hash = asString(node.hash);
    if (size !== undefined && hash !== undefined) {
      out.set(prefix, { size, hash });
    }
    return;
  }
  if (type === "directory") {
    for (const [key, child] of Object.entries(node)) {
      if (key === "type") continue;
      if (key.includes("/") || key.includes("\\") || key === ".." || key === ".") continue;
      flattenManifestNode(child, prefix ? `${prefix}/${key}` : key, out);
    }
  }
}

function parseManifest(raw: string): {
  expected: Map<string, ExpectedFile>;
  topDirs: Set<string>;
  metadata: Record<string, string>;
} {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("manifest root is not an object");
  const expected = new Map<string, ExpectedFile>();
  const topDirs = new Set<string>();
  const metadata: Record<string, string> = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      metadata[key] = value;
      continue;
    }
    if (isRecord(value) && (value.type === "directory" || value.type === "file")) {
      if (value.type === "directory") topDirs.add(key);
      flattenManifestNode(value, key, expected);
    }
  }
  return { expected, topDirs, metadata };
}

function walkFiles(root: string, relDir: string, out: Set<string>): void {
  const absoluteDir = path.join(root, ...relDir.split("/"));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(root, rel, out);
    } else if (entry.isFile()) {
      out.add(rel);
    }
  }
}

function roleForPath(relPath: string): { role: ArtifactRole; circuit?: string } {
  const parts = relPath.split("/");
  const top = parts[0] ?? "";
  const fileName = parts[parts.length - 1] ?? relPath;
  const ext = path.extname(fileName).toLowerCase();
  const stem = fileName.slice(0, fileName.length - ext.length);

  if (top === "compiler") return { role: "compiler" };
  if (top === "contract") return { role: "contract" };
  if (top === "keys") {
    if (ext === ".prover") return { role: "prover", circuit: stem };
    if (ext === ".verifier") return { role: "verifier", circuit: stem };
    return { role: "other" };
  }
  if (top === "zkir") {
    if (ext === ".zkir") return { role: "zkir", circuit: stem };
    if (ext === ".bzkir") return { role: "bzkir", circuit: stem };
    return { role: "other" };
  }
  return { role: "other" };
}

function isLfsPointer(buffer: Buffer): boolean {
  return buffer
    .subarray(0, 128)
    .toString("utf8")
    .startsWith("version https://git-lfs.github.com/spec/v1");
}

async function sha256File(file: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function inspectFile(
  root: string,
  relPath: string,
  expected: Map<string, ExpectedFile>,
  manifestLoaded: boolean,
): Promise<ArtifactFileStat> {
  const absolute = path.join(root, ...relPath.split("/"));
  const roleInfo = roleForPath(relPath);
  const exp = expected.get(relPath);
  const stat: ArtifactFileStat = {
    path: relPath,
    ...roleInfo,
    bytes: null,
    ...(exp ? { expectedBytes: exp.size, expectedSha256: exp.hash } : {}),
    status: exp ? "missing" : manifestLoaded ? "unlisted" : "computed",
  };

  let fileStat: fs.Stats;
  try {
    fileStat = await fsp.stat(absolute);
    if (!fileStat.isFile()) return stat;
  } catch {
    return stat;
  }

  stat.bytes = fileStat.size;
  let prefix = Buffer.alloc(0);
  try {
    const handle = await fsp.open(absolute, "r");
    try {
      const buffer = Buffer.alloc(128);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      prefix = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    // If the prefix cannot be read, hashing below will either succeed or
    // leave the file as missing/mismatched.
  }

  try {
    stat.sha256 = await sha256File(absolute);
  } catch {
    // Keep bytes from stat; status below reflects whether we could verify.
  }

  if (isLfsPointer(prefix)) {
    stat.status = "lfs-pointer";
  } else if (!manifestLoaded) {
    stat.status = "computed";
  } else if (!exp) {
    stat.status = "unlisted";
  } else if (
    fileStat.size === exp.size &&
    stat.sha256 !== undefined &&
    stat.sha256.toLowerCase() === exp.hash.toLowerCase()
  ) {
    stat.status = "ok";
  } else {
    stat.status = "mismatch";
  }
  return stat;
}

interface ContractInfoCircuit {
  name: string;
  pure: boolean;
  proof: boolean;
  arguments: CircuitArgument[];
  resultType: string;
}

function parseContractInfo(raw: string): {
  metadata: Record<string, string>;
  circuits: ContractInfoCircuit[];
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(quoteUnsafeIntegers(raw));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const metadata: Record<string, string> = {};
  for (const key of ["compiler-version", "compiler-commit", "language-version", "runtime-version"]) {
    const value = asString(parsed[key]);
    if (value) metadata[key] = value;
  }
  const circuits: ContractInfoCircuit[] = [];
  if (Array.isArray(parsed.circuits)) {
    for (const item of parsed.circuits) {
      if (!isRecord(item)) continue;
      const name = asString(item.name);
      if (!name) continue;
      const args: CircuitArgument[] = [];
      if (Array.isArray(item.arguments)) {
        for (const arg of item.arguments) {
          if (!isRecord(arg)) continue;
          args.push({
            name: asString(arg.name) ?? "?",
            type: truncate(describeType(arg.type), 120),
          });
        }
      }
      circuits.push({
        name,
        pure: item.pure === true,
        proof: item.proof !== false,
        arguments: args,
        resultType: truncate(describeType(item["result-type"]), 120),
      });
    }
  }
  return { metadata, circuits };
}

function emptySizes(): CircuitArtifactSizes {
  return { proverBytes: 0, verifierBytes: 0, zkirBytes: 0, bzkirBytes: 0, totalBytes: 0 };
}

function listForWarning(paths: string[], limit = 5): string {
  if (paths.length === 0) return "";
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown}, … (+${paths.length - limit} more)` : shown;
}

export interface CircuitStatsOptions {
  /**
   * Optional .compact source file. When provided, the output is checked for
   * staleness by comparing the source mtime with the newest artifact mtime.
   */
  sourcePath?: string;
  /**
   * When k/rows are unknown for a circuit with a .zkir file, try measuring
   * them with the toolchain's `zkir` binary. Defaults to true; compileContract
   * disables it because it already wrote the measurements to the cache.
   */
  measureWithZkir?: boolean;
  signal?: AbortSignal;
}

/**
 * Inspect a compiled contract directory (the target of `compact compile`) and
 * return per-circuit artifact sizes, manifest integrity and source metadata.
 */
export async function computeCircuitStats(
  outputDir: string,
  options: CircuitStatsOptions = {},
): Promise<CircuitStatsResult> {
  const root = path.resolve(outputDir);
  let rootStat: fs.Stats;
  try {
    rootStat = await fsp.stat(root);
  } catch {
    throw new StatsError(`Compiled output directory does not exist: ${root}`);
  }
  if (!rootStat.isDirectory()) {
    throw new StatsError(`Compiled output path is not a directory: ${root}`);
  }

  const warnings: string[] = [];
  const expected = new Map<string, ExpectedFile>();
  const topDirs = new Set<string>(["compiler", "contract", "keys", "zkir"]);
  const manifestPath = path.join(root, "compiler", "contract-manifest.json");
  let manifestLoaded = false;
  let manifestMetadata: Record<string, string> = {};
  let manifestVersion: string | undefined;

  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = parseManifest(fs.readFileSync(manifestPath, "utf8"));
      manifestLoaded = true;
      expected.clear();
      for (const [key, value] of parsed.expected) expected.set(key, value);
      for (const dir of parsed.topDirs) topDirs.add(dir);
      manifestMetadata = parsed.metadata;
      manifestVersion = parsed.metadata["manifest-version"];
    } catch (error) {
      warnings.push(
        `Could not parse compiler/contract-manifest.json (${error instanceof Error ? error.message : String(error)}); integrity checks were skipped.`,
      );
    }
  } else {
    warnings.push(
      "No compiler/contract-manifest.json found; sizes and SHA-256 hashes were computed from files on disk without integrity verification.",
    );
  }

  const actualPaths = new Set<string>();
  for (const topDir of topDirs) {
    if (topDir.includes("/") || topDir.includes("\\") || topDir === "..") continue;
    walkFiles(root, topDir, actualPaths);
  }
  // The manifest describes the compiler outputs, not itself.
  actualPaths.delete("compiler/contract-manifest.json");

  const allPaths = new Set<string>([...expected.keys(), ...actualPaths]);
  const sortedPaths = [...allPaths].sort();
  const files = await Promise.all(
    sortedPaths.map((relPath) => inspectFile(root, relPath, expected, manifestLoaded)),
  );

  const fileByPath = new Map(files.map((file) => [file.path, file]));

  const contractInfoPath = path.join(root, "compiler", "contract-info.json");
  let rawContractInfo: string | null = null;
  try {
    rawContractInfo = await fsp.readFile(contractInfoPath, "utf8");
  } catch {
    rawContractInfo = null;
  }
  const contractInfo = rawContractInfo !== null ? parseContractInfo(rawContractInfo) : null;
  if (rawContractInfo !== null && contractInfo === null) {
    warnings.push("Could not parse compiler/contract-info.json; circuit metadata may be incomplete.");
  } else if (rawContractInfo === null) {
    warnings.push(
      "compiler/contract-info.json is missing; circuit list was derived from artifact files.",
    );
  }

  let circuitList: ContractInfoCircuit[];
  if (contractInfo) {
    circuitList = contractInfo.circuits;
  } else {
    const names = new Set<string>();
    for (const file of files) {
      if (file.circuit && (file.role === "zkir" || file.role === "prover" || file.role === "verifier")) {
        names.add(file.circuit);
      }
    }
    circuitList = [...names].sort().map((name) => {
      const hasZkir = files.some((file) => file.circuit === name && file.role === "zkir");
      return { name, pure: false, proof: hasZkir, arguments: [], resultType: "unknown" };
    });
  }

  const fingerprint: CompileCacheFingerprint = fingerprintCompiledArtifacts(root);
  const cache = readCompileCache(root, fingerprint);
  const cachedCircuits = new Map((cache?.circuits ?? []).map((circuit) => [circuit.name, circuit]));

  const circuits: CircuitStats[] = [];
  for (const info of circuitList) {
    const artifacts: CircuitStats["artifacts"] = {};
    const artifact = (role: "prover" | "verifier" | "zkir" | "bzkir", suffix: string): ArtifactFileStat | undefined => {
      const key = role === "prover" || role === "verifier" ? `keys/${info.name}.${suffix}` : `zkir/${info.name}.${suffix}`;
      const found = fileByPath.get(key);
      if (found) artifacts[role] = found;
      return found;
    };
    artifact("prover", "prover");
    artifact("verifier", "verifier");
    artifact("zkir", "zkir");
    artifact("bzkir", "bzkir");

    const actualBytes = (file: ArtifactFileStat | undefined): number => file?.bytes ?? 0;
    const bytes = emptySizes();
    bytes.proverBytes = actualBytes(artifacts.prover);
    bytes.verifierBytes = actualBytes(artifacts.verifier);
    bytes.zkirBytes = actualBytes(artifacts.zkir);
    bytes.bzkirBytes = actualBytes(artifacts.bzkir);
    bytes.totalBytes = bytes.proverBytes + bytes.verifierBytes + bytes.zkirBytes + bytes.bzkirBytes;

    const cached = cachedCircuits.get(info.name);
    circuits.push({
      name: info.name,
      pure: info.pure,
      proof: info.proof,
      arguments: info.arguments,
      resultType: info.resultType,
      ...(cached?.k !== undefined ? { k: cached.k } : {}),
      ...(cached?.rows !== undefined ? { rows: cached.rows } : {}),
      artifacts,
      bytes,
    });
  }

  const totals: CircuitStatsTotals = {
    circuits: circuits.length,
    files: files.length,
    bytesOnDisk: files.reduce((sum, file) => sum + (file.bytes ?? 0), 0),
    manifestBytes: manifestLoaded ? files.reduce((sum, file) => sum + (file.expectedBytes ?? 0), 0) : null,
    proverBytes: 0,
    verifierBytes: 0,
    zkirBytes: 0,
    bzkirBytes: 0,
    contractBytes: 0,
    compilerBytes: 0,
    otherBytes: 0,
    okFiles: 0,
    mismatchedFiles: 0,
    missingFiles: 0,
    lfsPointerFiles: 0,
    unlistedFiles: 0,
  };

  for (const file of files) {
    switch (file.role) {
      case "prover":
        totals.proverBytes += file.bytes ?? 0;
        break;
      case "verifier":
        totals.verifierBytes += file.bytes ?? 0;
        break;
      case "zkir":
        totals.zkirBytes += file.bytes ?? 0;
        break;
      case "bzkir":
        totals.bzkirBytes += file.bytes ?? 0;
        break;
      case "contract":
        totals.contractBytes += file.bytes ?? 0;
        break;
      case "compiler":
        totals.compilerBytes += file.bytes ?? 0;
        break;
      default:
        totals.otherBytes += file.bytes ?? 0;
        break;
    }
    switch (file.status) {
      case "ok":
        totals.okFiles += 1;
        break;
      case "mismatch":
        totals.mismatchedFiles += 1;
        break;
      case "missing":
        totals.missingFiles += 1;
        break;
      case "lfs-pointer":
        totals.lfsPointerFiles += 1;
        break;
      case "unlisted":
        totals.unlistedFiles += 1;
        break;
      case "computed":
        break;
    }
  }

  if (manifestLoaded) {
    const missing = files.filter((file) => file.status === "missing").map((file) => file.path);
    const mismatched = files.filter((file) => file.status === "mismatch").map((file) => file.path);
    const lfs = files.filter((file) => file.status === "lfs-pointer").map((file) => file.path);
    const unlisted = files.filter((file) => file.status === "unlisted").map((file) => file.path);
    if (missing.length > 0) {
      warnings.push(`Manifest lists ${missing.length} file(s) missing on disk: ${listForWarning(missing)}`);
    }
    if (lfs.length > 0) {
      warnings.push(
        `${lfs.length} file(s) are Git LFS pointer stubs, not real compiler artifacts: ${listForWarning(lfs)}`,
      );
    }
    if (mismatched.length > 0) {
      warnings.push(
        `${mismatched.length} file(s) do not match contract-manifest.json (size or SHA-256): ${listForWarning(mismatched)}`,
      );
    }
    if (unlisted.length > 0) {
      warnings.push(
        `${unlisted.length} file(s) on disk are not listed in contract-manifest.json (possibly stale): ${listForWarning(unlisted)}`,
      );
    }
  }

  const infoMetadata = contractInfo?.metadata ?? {};
  const pick = (a: string | undefined, b: string | undefined): string | undefined => a ?? b;
  const compiler: CircuitStatsResult["compiler"] = {};
  const version = pick(infoMetadata["compiler-version"], manifestMetadata["compiler-version"]);
  const commit = pick(infoMetadata["compiler-commit"], manifestMetadata["compiler-commit"]);
  const languageVersion = pick(infoMetadata["language-version"], manifestMetadata["language-version"]);
  const runtimeVersion = pick(infoMetadata["runtime-version"], manifestMetadata["runtime-version"]);
  if (version) compiler.version = version;
  if (commit) compiler.commit = commit;
  if (languageVersion) compiler.languageVersion = languageVersion;
  if (runtimeVersion) compiler.runtimeVersion = runtimeVersion;

  // Outputs compiled outside Compact Lab have no cache entry. Measure k/rows
  // with the toolchain's zkir binary when available; failure here is
  // non-fatal (the fields simply stay unknown).
  if (options.measureWithZkir !== false) {
    const needsMetrics = circuits.some(
      (circuit) => circuit.artifacts.zkir && (circuit.k === undefined || circuit.rows === undefined),
    );
    if (needsMetrics) {
      const measured = await measureCircuitsWithZkir({
        outputDir: root,
        ...(version ? { toolchainVersion: version } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (measured.ok) {
        const byName = new Map(measured.circuits.map((circuit) => [circuit.name, circuit]));
        let filled = false;
        for (const circuit of circuits) {
          const metric = byName.get(circuit.name);
          if (!metric) continue;
          if (circuit.k === undefined) {
            circuit.k = metric.k;
            filled = true;
          }
          if (circuit.rows === undefined) {
            circuit.rows = metric.rows;
            filled = true;
          }
        }
        if (filled) {
          writeCompileCache(
            root,
            fingerprint,
            circuits.map((circuit) => ({
              name: circuit.name,
              ...(circuit.k !== undefined ? { k: circuit.k } : {}),
              ...(circuit.rows !== undefined ? { rows: circuit.rows } : {}),
            })),
          );
        }
      }
    }
  }

  // Staleness: artifacts older than the source mean the build does not reflect
  // the current contract. Only meaningful when a source path was supplied.
  let sourcePath: string | undefined;
  let stale: boolean | undefined;
  if (options.sourcePath !== undefined) {
    sourcePath = path.resolve(options.sourcePath);
    try {
      const sourceStat = await fsp.stat(sourcePath);
      let newestArtifactMtime = 0;
      for (const file of files) {
        if (file.bytes === null) continue;
        try {
          const artifactStat = await fsp.stat(path.join(root, ...file.path.split("/")));
          if (artifactStat.mtimeMs > newestArtifactMtime) newestArtifactMtime = artifactStat.mtimeMs;
        } catch {
          // Missing files are already reported by the integrity check.
        }
      }
      if (newestArtifactMtime === 0 || sourceStat.mtimeMs > newestArtifactMtime) {
        stale = true;
        warnings.push(
          `Source file is newer than the compiled artifacts (possible stale build): ${sourcePath}`,
        );
      } else {
        stale = false;
      }
    } catch {
      warnings.push(
        `Could not read source_path for the staleness check: ${sourcePath}; artifacts were still inspected.`,
      );
    }
  }

  return {
    outputDir: root,
    ...(sourcePath ? { sourcePath } : {}),
    ...(stale !== undefined ? { stale } : {}),
    compiler,
    ...(manifestVersion ? { manifestVersion } : {}),
    circuits,
    files,
    totals,
    warnings,
  };
}

export interface MetricDelta {
  before: number | null;
  after: number | null;
  delta: number | null;
}

export interface CircuitDelta {
  name: string;
  status: "added" | "removed" | "changed" | "unchanged";
  k: MetricDelta;
  rows: MetricDelta;
  proverBytes: MetricDelta;
  verifierBytes: MetricDelta;
  zkirBytes: MetricDelta;
  totalCircuitBytes: MetricDelta;
}

export interface StatsDeltaResult {
  baselineDir: string;
  compiler: CircuitStatsResult["compiler"];
  circuits: CircuitDelta[];
  totals: {
    proverBytes: MetricDelta;
    verifierBytes: MetricDelta;
    zkirBytes: MetricDelta;
    bzkirBytes: MetricDelta;
    contractBytes: MetricDelta;
    bytesOnDisk: MetricDelta;
  };
  unchanged: boolean;
}

function metricDelta(before: number | null | undefined, after: number | null | undefined): MetricDelta {
  const b = before ?? null;
  const a = after ?? null;
  return {
    before: b,
    after: a,
    delta: b !== null && a !== null ? a - b : null,
  };
}

/**
 * Compare current stats against a baseline compiled output. Baseline rows/k
 * values are used only when the baseline was compiled through Compact Lab (the
 * compiler prints k/rows but does not store them in artifacts).
 */
export function computeStatsDelta(
  current: CircuitStatsResult,
  baseline: CircuitStatsResult,
): StatsDeltaResult {
  const currentByName = new Map(current.circuits.map((circuit) => [circuit.name, circuit]));
  const baselineByName = new Map(baseline.circuits.map((circuit) => [circuit.name, circuit]));
  const names = [...new Set([...baselineByName.keys(), ...currentByName.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );

  const circuits: CircuitDelta[] = names.map((name) => {
    const before = baselineByName.get(name);
    const after = currentByName.get(name);
    const delta: CircuitDelta = {
      name,
      status: !before ? "added" : !after ? "removed" : "unchanged",
      k: metricDelta(before ? before.k : null, after ? after.k : null),
      rows: metricDelta(before ? before.rows : null, after ? after.rows : null),
      // A missing circuit has zero artifact bytes, so added/removed circuits
      // still produce a meaningful byte delta instead of null.
      proverBytes: metricDelta(before?.bytes.proverBytes ?? 0, after?.bytes.proverBytes ?? 0),
      verifierBytes: metricDelta(before?.bytes.verifierBytes ?? 0, after?.bytes.verifierBytes ?? 0),
      zkirBytes: metricDelta(before?.bytes.zkirBytes ?? 0, after?.bytes.zkirBytes ?? 0),
      totalCircuitBytes: metricDelta(before?.bytes.totalBytes ?? 0, after?.bytes.totalBytes ?? 0),
    };
    if (
      before &&
      after &&
      ((delta.k.delta !== null && delta.k.delta !== 0) ||
        (delta.rows.delta !== null && delta.rows.delta !== 0) ||
        delta.proverBytes.delta !== 0 ||
        delta.verifierBytes.delta !== 0 ||
        delta.zkirBytes.delta !== 0 ||
        // Covers bzkir, which has no per-circuit delta of its own.
        delta.totalCircuitBytes.delta !== 0)
    ) {
      delta.status = "changed";
    }
    return delta;
  });

  const totalsDelta = {
    proverBytes: metricDelta(baseline.totals.proverBytes, current.totals.proverBytes),
    verifierBytes: metricDelta(baseline.totals.verifierBytes, current.totals.verifierBytes),
    zkirBytes: metricDelta(baseline.totals.zkirBytes, current.totals.zkirBytes),
    bzkirBytes: metricDelta(baseline.totals.bzkirBytes, current.totals.bzkirBytes),
    contractBytes: metricDelta(baseline.totals.contractBytes, current.totals.contractBytes),
    bytesOnDisk: metricDelta(baseline.totals.bytesOnDisk, current.totals.bytesOnDisk),
  };

  const unchanged =
    circuits.every((circuit) => circuit.status === "unchanged") &&
    Object.values(totalsDelta).every((metric) => metric.delta === 0);

  return {
    baselineDir: baseline.outputDir,
    compiler: baseline.compiler,
    circuits,
    totals: totalsDelta,
    unchanged,
  };
}
