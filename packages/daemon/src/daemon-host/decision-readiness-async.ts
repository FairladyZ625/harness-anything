import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { DecisionReadinessProjection } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { projectDecisionReadinessAsync, type AsyncDecisionReadinessSource } from "@harness-anything/storage";
import { runGitLines, runProcessExitAsync } from "./process-port.ts";
import type { DaemonDecisionListResult } from "./protocol/daemon-protocol-results.ts";
import { withBoundedGitSlot } from "./task-delivery-diff-async.ts";

export const DECISION_READINESS_CACHE_LIMIT = storageReadPolicy.defaultValue.pageSizes.sessions;

export interface AsyncDecisionReadinessGitResult {
  readonly ok: boolean;
  readonly stdout: string;
}

export type AsyncDecisionReadinessGitRunner = (
  rootDir: string,
  args: readonly string[],
  allowNoMatch?: boolean,
  signal?: AbortSignal,
  line?: (value: string) => void,
) => Promise<AsyncDecisionReadinessGitResult>;

interface ReadinessEntry {
  readonly rows: readonly DecisionReadinessProjection[];
  readonly snapshot: AsyncDecisionReadinessSource["prior"];
}
export function createDecisionReadinessCache(maxEntries = DECISION_READINESS_CACHE_LIMIT) {
  const entries = new Map<string, ReadinessEntry & { bytes: number }>();
  const remove = Map.prototype.delete;
  let bytes = 0;
  return {
    get(key: string) {
      const hit = entries.get(key);
      if (hit) {
        remove.call(entries, key);
        entries.set(key, hit);
      }
      return hit;
    },
    set(key: string, entry: ReadinessEntry) {
      const size =
        Buffer.byteLength(key) +
        Buffer.byteLength(
          JSON.stringify(entry, (_, value: unknown) =>
            value instanceof Map || value instanceof Set ? [...value] : value,
          ),
        );
      const prev = entries.get(key);
      if (prev) {
        bytes -= prev.bytes;
        remove.call(entries, key);
      }
      const { maxBytes } = storageReadPolicy.defaultValue.watermarkReadCache;
      if (size > maxBytes || maxEntries <= 0) return;
      while (entries.size >= maxEntries || bytes + size > maxBytes) {
        const oldest = entries.keys().next().value!;
        bytes -= entries.get(oldest)!.bytes;
        remove.call(entries, oldest);
      }
      entries.set(key, { ...entry, bytes: size });
      bytes += size;
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
  };
}
export type DecisionReadinessCache = ReturnType<typeof createDecisionReadinessCache>;

const defaultDecisionReadinessCache = createDecisionReadinessCache();

const defaultAsyncGitReadinessRunner: AsyncDecisionReadinessGitRunner = (
  rootDir,
  args,
  allowNoMatch = false,
  signal,
  line,
) => {
  if (!existsSync(rootDir)) return Promise.resolve({ ok: false, stdout: "" });
  return withBoundedGitSlot(
    async () => {
      if (line) {
        const code = await runGitLines(rootDir, args, line, storageReadPolicy.defaultValue.deadlines.query, signal);
        return { ok: code === 0 || (allowNoMatch && code === 1), stdout: "" };
      }
      const outcome = await runProcessExitAsync("git", args, rootDir, undefined, undefined, signal, {
        timeoutMs: storageReadPolicy.defaultValue.deadlines.query,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (outcome.exitCode === 0) return { ok: true, stdout: outcome.stdout.trim() };
      return { ok: allowNoMatch && outcome.exitCode === 1, stdout: "" };
    },
    signal,
    "Decision readiness git queue is full.",
  );
};

// Git replaces loose refs atomically. Read their contents on every request, even
// when timestamps coincide. Leave packed refs, gitfiles and other layouts to Git.
async function looseHead(rootDir: string, signal?: AbortSignal): Promise<AsyncDecisionReadinessGitResult> {
  const unresolved = { ok: false, stdout: "" };
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return unresolved;
  const gitDir = path.join(rootDir, ".git");
  const readRef = async (name: string) => {
    const file = path.join(gitDir, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4096) return "";
    return (await readFile(file, { encoding: "utf8", signal })).trimEnd();
  };
  try {
    const head = await readRef("HEAD");
    if (/^[0-9a-f]{40}$/u.test(head)) return { ok: true, stdout: head };
    const ref = /^ref: (refs\/heads\/[\w.-]+(?:\/[\w.-]+)*)$/u.exec(head)?.[1];
    if (!ref || ref.split("/").some((part) => part.startsWith("."))) return unresolved;
    const sha = await readRef(ref);
    if (/^[0-9a-f]{40}$/u.test(sha) && (await readRef("HEAD")) === head) return { ok: true, stdout: sha };
    return unresolved;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return unresolved;
  }
}

function decisionScopeHash(
  decisions: readonly {
    readonly decisionId: string;
    readonly proposedAt: string;
    readonly appliesTo: {
      readonly modules: readonly string[];
      readonly productLines: readonly string[];
    };
  }[],
): string {
  const parts: string[] = [];
  for (const decision of decisions) {
    parts.push(
      `${decision.decisionId}\0${decision.proposedAt}\0${decision.appliesTo.modules.join("\x1f")}\0${decision.appliesTo.productLines.join("\x1f")}`,
    );
  }
  return parts.join("\x1e");
}

export async function completeDecisionListReadiness<T extends DaemonDecisionListResult>(
  repoId: string,
  rootDir: string,
  result: T,
  signal?: AbortSignal,
  runGit: AsyncDecisionReadinessGitRunner = defaultAsyncGitReadinessRunner,
  cache: DecisionReadinessCache = defaultDecisionReadinessCache,
): Promise<T> {
  if (result.projection === "summary" || result.decisions.length === 0) return result;
  const fullDecisions = result.decisions;
  signal?.throwIfAborted();
  let available = true;
  const query: AsyncDecisionReadinessSource["query"] = async (dir, args, allowNoMatch, line) => {
    try {
      const observation = await runGit(dir, args, allowNoMatch, signal, line);
      signal?.throwIfAborted();
      available &&= observation.ok;
      return observation;
    } catch (error) {
      signal?.throwIfAborted();
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (
        failure.name === "AbortError" ||
        !(
          failure.killed ||
          failure.signal ||
          ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ETIMEDOUT", "ENOENT", "EACCES", "E2BIG"].includes(failure.code ?? "")
        )
      )
        throw error;
      available = false;
      return { ok: false, stdout: "" };
    }
  };
  const loose = runGit === defaultAsyncGitReadinessRunner ? await looseHead(rootDir, signal) : null;
  const head = loose?.ok ? loose : await query(rootDir, ["rev-parse", "HEAD"]);
  const headSha = head.ok ? head.stdout : "";
  const cacheKey = `${repoId}\0${rootDir}\0${decisionScopeHash(fullDecisions)}`;
  const cached = cache.get(cacheKey);
  let snapshot: ReadinessEntry["snapshot"];
  const hit = cached?.rows[0]?.basisCommitSha === headSha ? cached.rows : undefined;
  const readiness =
    hit ??
    (await projectDecisionReadinessAsync(
      { rootDir, commitSha: headSha, decisions: fullDecisions },
      {
        query,
        ...(runGit === defaultAsyncGitReadinessRunner
          ? {
              prior: cached?.snapshot,
              save: (state) => {
                snapshot = state;
              },
            }
          : {}),
      },
    ));
  if (!hit && available && headSha) cache.set(cacheKey, { rows: readiness, snapshot });
  return {
    ...result,
    decisions: fullDecisions.map((row, index) => ({
      ...row,
      readiness: readiness[index]!,
    })),
  };
}
