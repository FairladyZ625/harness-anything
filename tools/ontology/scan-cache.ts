import { hash as sha256 } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import ts from "typescript";
import { listWorktreeFiles } from "../gates/git.mjs";
import { scanOntologyText } from "../gates/ontology-closure-scan.mjs";

const CACHE_REL_PATH = "node_modules/.cache/ontology-scan-v1.json";

export function readPerFileDiskCache(rootDir: string, cacheName: string): Record<string, any> | null {
  if (!existsSync(path.join(rootDir, "node_modules"))) return null;
  const cacheFile = path.join(rootDir, "node_modules/.cache", cacheName);
  if (!existsSync(cacheFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writePerFileDiskCache(rootDir: string, cacheName: string, data: Record<string, any>): void {
  if (!existsSync(path.join(rootDir, "node_modules"))) return;
  const cacheFile = path.join(rootDir, "node_modules/.cache", cacheName);
  try {
    mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(data), "utf8");
  } catch {
    // Non-fatal cache write error
  }
}

function ontologyScanTargets(rootDir: string): string[] {
  return listWorktreeFiles(rootDir, ["packages", "tools"]).filter(
    (file) =>
      /\.[cm]?[jt]sx?$/u.test(file) &&
      !/\.d\.[cm]?ts$/u.test(file) &&
      !/\.(?:test|spec|vitest)\.[cm]?[jt]sx?$/u.test(file) &&
      !/(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|node_modules|dist|build|coverage)\//u.test(file) &&
      !/^(?:packages\/gui\/(?:e2e|test-support)|tools\/gui-e2e)\//u.test(file),
  );
}

function runWorkerChunk(
  rootDir: string,
  files: string[],
): Promise<Array<{ file: string; digest: string; candidates: any[] }>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { rootDir, files },
    });
    let payload: any = null;
    worker.on("message", (msg) => {
      payload = msg;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`ontology scan worker exited with ${code}`));
      else resolve(payload ?? []);
    });
  });
}

export async function scanOntologySourcesFast(
  rootDir: string,
  readTextFn?: (rel: string) => string,
  getSourceFileFn?: (rel: string) => ts.SourceFile,
): Promise<{ filesScanned: number; candidates: any[] }> {
  const files = ontologyScanTargets(rootDir);
  const cacheFile = path.join(rootDir, CACHE_REL_PATH);
  const useDiskCache = existsSync(path.join(rootDir, "node_modules"));
  let diskCache: Record<string, { digest: string; candidates: any[] }> = {};
  if (useDiskCache && existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (parsed && typeof parsed === "object") diskCache = parsed;
    } catch {
      diskCache = {};
    }
  }

  const hits = new Map<string, any[]>();
  const misses: string[] = [];
  const digests = new Map<string, string>();
  for (const file of files) {
    const text = readTextFn ? readTextFn(file) : readFileSync(path.join(rootDir, file), "utf8");
    const digest = sha256("sha256", text);
    digests.set(file, digest);
    const cached = diskCache[file];
    if (cached && cached.digest === digest && Array.isArray(cached.candidates)) {
      hits.set(file, cached.candidates);
    } else {
      misses.push(file);
    }
  }

  if (misses.length > 0) {
    if (misses.length >= 64) {
      const concurrency = Math.max(2, Math.min(8, availableParallelism()));
      const chunkSize = Math.ceil(misses.length / concurrency);
      const chunks: string[][] = [];
      for (let i = 0; i < misses.length; i += chunkSize) {
        chunks.push(misses.slice(i, i + chunkSize));
      }
      const chunkResults = await Promise.all(chunks.map((chunk) => runWorkerChunk(rootDir, chunk)));
      for (const rows of chunkResults) {
        for (const row of rows) {
          hits.set(row.file, row.candidates);
          diskCache[row.file] = { digest: row.digest, candidates: row.candidates };
        }
      }
    } else {
      for (const file of misses) {
        const textOrAst = getSourceFileFn
          ? getSourceFileFn(file)
          : readTextFn
            ? readTextFn(file)
            : readFileSync(path.join(rootDir, file), "utf8");
        const candidates = scanOntologyText(file, textOrAst);
        hits.set(file, candidates);
        diskCache[file] = { digest: digests.get(file)!, candidates };
      }
    }

    if (useDiskCache) {
      try {
        mkdirSync(path.dirname(cacheFile), { recursive: true });
        writeFileSync(cacheFile, JSON.stringify(diskCache), "utf8");
      } catch {
        // Non-fatal cache write error
      }
    }
  }

  return {
    filesScanned: files.length,
    candidates: files.flatMap((file) => hits.get(file) ?? []),
  };
}

if (!isMainThread && workerData?.files) {
  const { rootDir, files } = workerData as { rootDir: string; files: string[] };
  const results = files.map((file) => {
    const text = readFileSync(path.join(rootDir, file), "utf8");
    const digest = sha256("sha256", text);
    const candidates = scanOntologyText(file, text);
    return { file, digest, candidates };
  });
  parentPort?.postMessage(results);
}
