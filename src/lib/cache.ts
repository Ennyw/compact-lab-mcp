import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CircuitCompileInfo } from "./diagnostics.js";
import { listZkirFiles } from "./zkir.js";

export interface CompileCacheFingerprint {
  contractInfoSha256: string | null;
  manifestSha256: string | null;
  /** Covers builds without a manifest, where a body-only change alters no other hashed file. */
  zkirSha256: string | null;
}

export interface CompileCacheEntry {
  version: 2;
  outputDir: string;
  fingerprint: CompileCacheFingerprint;
  compiledAt: string;
  circuits: CircuitCompileInfo[];
}

function normalizeOutputDir(outputDir: string): string {
  let resolved = path.resolve(outputDir);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Directory may not exist yet; the resolved path is still deterministic.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * The temp directory is shared on multi-user machines, so the cache is kept in
 * a per-user directory that is only used when nobody else can write to it.
 */
function cacheDir(): string {
  const user = process.getuid?.();
  return path.join(os.tmpdir(), user === undefined ? "compact-lab-mcp" : `compact-lab-mcp-${user}`);
}

function isPrivateDir(dir: string): boolean {
  if (process.getuid === undefined) return true;
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

function cacheFileFor(outputDir: string): string {
  const key = createHash("sha256").update(normalizeOutputDir(outputDir)).digest("hex");
  return path.join(cacheDir(), `${key}.json`);
}

export function fingerprintCompiledArtifacts(outputDir: string): CompileCacheFingerprint {
  const sha = (file: string): string | null => {
    try {
      return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    } catch {
      return null;
    }
  };
  const zkirDir = path.join(outputDir, "zkir");
  const zkirFiles = listZkirFiles(zkirDir);
  const zkir = createHash("sha256");
  for (const file of zkirFiles) zkir.update(`${file}\0${sha(path.join(zkirDir, file))}\n`);
  return {
    zkirSha256: zkirFiles.length > 0 ? zkir.digest("hex") : null,
    contractInfoSha256: sha(path.join(outputDir, "compiler", "contract-info.json")),
    manifestSha256: sha(path.join(outputDir, "compiler", "contract-manifest.json")),
  };
}

export function writeCompileCache(
  outputDir: string,
  fingerprint: CompileCacheFingerprint,
  circuits: CircuitCompileInfo[],
): void {
  const entry: CompileCacheEntry = {
    version: 2,
    outputDir: path.resolve(outputDir),
    fingerprint,
    compiledAt: new Date().toISOString(),
    circuits: circuits
      .filter((circuit) => circuit.k !== undefined || circuit.rows !== undefined)
      .map((circuit) => ({ name: circuit.name, k: circuit.k, rows: circuit.rows }))
      .filter((circuit) => circuit.k !== undefined && circuit.rows !== undefined),
  };
  if (entry.circuits.length === 0) return;
  const file = cacheFileFor(outputDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!isPrivateDir(path.dirname(file))) return;
    fs.writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  } catch {
    // Caching is a convenience; failing to write it must never fail a compile.
  }
}

export function readCompileCache(
  outputDir: string,
  fingerprint: CompileCacheFingerprint,
): CompileCacheEntry | null {
  if (fingerprint.contractInfoSha256 === null && fingerprint.manifestSha256 === null) {
    return null;
  }
  try {
    const file = cacheFileFor(outputDir);
    if (!isPrivateDir(path.dirname(file))) return null;
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<CompileCacheEntry>;
    if (parsed.version !== 2 || !parsed.fingerprint || !Array.isArray(parsed.circuits)) {
      return null;
    }
    if (
      parsed.fingerprint.contractInfoSha256 !== fingerprint.contractInfoSha256 ||
      parsed.fingerprint.manifestSha256 !== fingerprint.manifestSha256 ||
      parsed.fingerprint.zkirSha256 !== fingerprint.zkirSha256
    ) {
      return null;
    }
    return parsed as CompileCacheEntry;
  } catch {
    return null;
  }
}

/** Exposed for tests and diagnostics. */
export function compileCachePath(outputDir: string): string {
  return cacheFileFor(outputDir);
}
