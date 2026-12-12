import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { DecisionReadinessProjection } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { projectDecisionReadinessAsync } from "@harness-anything/storage";
import { runProcessExitAsync } from "./process-port.ts";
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
) => Promise<AsyncDecisionReadinessGitResult>;

export interface DecisionReadinessCache {
  get(key: string): readonly DecisionReadinessProjection[] | undefined;
  set(key: string, rows: readonly DecisionReadinessProjection[]): void;
  readonly size: number;
  clear(): void;
}

export function createDecisionReadinessCache(maxEntries = DECISION_READINESS_CACHE_LIMIT): DecisionReadinessCache {
  const entries: Record<string, readonly DecisionReadinessProjection[]> = {};
  const order: string[] = [];
  const promote = (key: string): void => {
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
    order.push(key);
  };
  return {
    get(key: string) {
      if (!Object.hasOwn(entries, key)) return undefined;
      promote(key);
      return entries[key];
    },
    set(key: string, rows: readonly DecisionReadinessProjection[]) {
      if (!Object.hasOwn(entries, key) && order.length >= maxEntries) {
        const oldest = order.shift();
        if (oldest !== undefined) Reflect.deleteProperty(entries, oldest);
      }
      entries[key] = rows;
      promote(key);
    },
    get size() {
      return order.length;
    },
    clear() {
      for (const key of order) Reflect.deleteProperty(entries, key);
      order.length = 0;
    },
  };
}

const defaultDecisionReadinessCache = createDecisionReadinessCache();

const defaultAsyncGitReadinessRunner: AsyncDecisionReadinessGitRunner = (
  rootDir,
  args,
  allowNoMatch = false,
  signal,
) => {
  if (!existsSync(rootDir)) return Promise.resolve({ ok: false, stdout: "" });
  return withBoundedGitSlot(
    async () => {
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
  const loose = runGit === defaultAsyncGitReadinessRunner ? await looseHead(rootDir, signal) : null;
  const head = loose?.ok ? loose : await runGit(rootDir, ["rev-parse", "HEAD"], false, signal);
  const headSha = head.ok ? head.stdout : "";
  const cacheKey = `${repoId}\0${headSha}\0${decisionScopeHash(fullDecisions)}`;
  const cached = cache.get(cacheKey);
  const readiness =
    cached ??
    (await projectDecisionReadinessAsync(
      { rootDir, commitSha: headSha, decisions: fullDecisions },
      { query: (dir, args, allowNoMatch) => runGit(dir, args, allowNoMatch, signal) },
    ));
  if (cached === undefined) cache.set(cacheKey, readiness);
  return {
    ...result,
    decisions: fullDecisions.map((row, index) => ({
      ...row,
      readiness: readiness[index]!,
    })),
  };
}
