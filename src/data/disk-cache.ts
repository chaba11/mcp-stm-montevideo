import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { log } from "../utils/log.js";

interface DiskCacheMeta {
  savedAt: number;
}

/**
 * Locate a data file shipped with the code, or null if it isn't there.
 * `import.meta.url` differs per build: src/data/, dist/ (stdio) or dist/api/ (REST).
 */
export function findDataFile(filename: string): string | null {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [dir, join(dir, "data"), join(dir, "../data")]) {
    const path = join(candidate, filename);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Returns the disk cache directory, creating it if needed.
 * Respects XDG_CACHE_HOME on Linux.
 */
export function getCacheDir(): string {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const dir = join(base, "mcp-stm-montevideo");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Write data to the disk cache with a metadata sidecar file.
 * If minLength is set and data is an array shorter than that, the write is
 * skipped to prevent poisoning the cache with partial/test data.
 * Silently fails on any I/O error.
 */
export function writeDiskCache(filename: string, data: unknown, minLength?: number): void {
  try {
    if (minLength != null && Array.isArray(data) && data.length < minLength) {
      log.warn(`Disk cache: refusing to write ${filename} — only ${data.length} rows (min ${minLength})`);
      return;
    }
    const dir = getCacheDir();
    const dataPath = join(dir, filename);
    const metaPath = join(dir, filename.replace(/\.json$/, ".meta.json"));
    writeFileSync(dataPath, JSON.stringify(data), "utf-8");
    const meta: DiskCacheMeta = { savedAt: Date.now() };
    writeFileSync(metaPath, JSON.stringify(meta), "utf-8");
  } catch {
    // Silently fall through — disk cache is best-effort
  }
}

/**
 * Read data from the disk cache if it exists and hasn't expired.
 * If minLength is set and the parsed data is an array shorter than that,
 * the cache entry is treated as poisoned and discarded.
 * Returns null if missing, expired, poisoned, or unreadable.
 */
export function readDiskCache<T>(filename: string, ttlMs: number, minLength?: number): T | null {
  try {
    const dir = getCacheDir();
    const dataPath = join(dir, filename);
    const metaPath = join(dir, filename.replace(/\.json$/, ".meta.json"));

    if (!existsSync(dataPath) || !existsSync(metaPath)) return null;

    const metaRaw = readFileSync(metaPath, "utf-8");
    const meta = JSON.parse(metaRaw) as DiskCacheMeta;

    if (meta.savedAt + ttlMs < Date.now()) return null;

    const dataRaw = readFileSync(dataPath, "utf-8");
    const parsed = JSON.parse(dataRaw) as T;

    if (minLength != null && Array.isArray(parsed) && parsed.length < minLength) {
      log.warn(`Disk cache: discarding ${filename} — only ${parsed.length} rows (min ${minLength})`);
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/** Path of a cached binary file if it exists and is younger than ttlMs, else null. */
export function findCachedFile(filename: string, ttlMs: number): string | null {
  try {
    const path = join(getCacheDir(), filename);
    return statSync(path).mtimeMs + ttlMs >= Date.now() ? path : null;
  } catch {
    return null;
  }
}

/** Delete files this package cached in the past and no longer uses. */
export function removeCachedFiles(...filenames: string[]): void {
  try {
    for (const filename of filenames) rmSync(join(getCacheDir(), filename), { force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Cache a binary file and return its path, or null if the disk isn't writable.
 * Written to a temp name and renamed, so processes reading the old file are unaffected.
 */
export function writeCachedFile(filename: string, data: Buffer): string | null {
  let tmp: string | undefined;
  try {
    const path = join(getCacheDir(), filename);
    tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
    return path;
  } catch {
    if (tmp) rmSync(tmp, { force: true });
    return null;
  }
}
