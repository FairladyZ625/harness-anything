import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel/internal/layout/index.ts";
import { runtimeErrorCode, runtimeErrorMessage } from "./runtime-spawn-errors.ts";
import { watchLinuxWorkspace } from "./runtime-workspace-watch-linux.ts";

export type WorkspaceMonitorObservation =
  | { readonly kind: "workspace_activity"; readonly occurredAt: string }
  | { readonly kind: "workspace_removed" }
  | { readonly kind: "workspace_observation_failed"; readonly code: string | null; readonly message: string };

const IGNORED_WORKSPACE_DIRS = new Set([
  ".harness-test-logs",
  ".test-runtime",
  ".runtime-cache",
  ".cache",
  ".tmp",
  ".git",
  "node_modules",
  ".harness",
  "test-results",
  "playwright-report",
  "downloads",
  "tmp",
  "temp",
]);

const IS_WIN32 = process.platform === "win32";
const NEEDS_SEP_NORMALIZE = path.sep !== "/";

function matchesIgnoredSegment(normalized: string): boolean {
  let start = 0;
  while (start < normalized.length) {
    const slash = normalized.indexOf("/", start);
    const end = slash === -1 ? normalized.length : slash;
    if (end > start) {
      const segment = normalized.slice(start, end);
      if (IGNORED_WORKSPACE_DIRS.has(IS_WIN32 ? segment.toLowerCase() : segment)) return true;
    }
    if (slash === -1) break;
    start = slash + 1;
  }
  return false;
}

/** Noise directories (test logs, downloaded runtimes, VCS metadata, dependencies) never reflect coding progress. */
export function isIgnoredWorkspacePath(relativePath: string, ignoredRoot = ""): boolean {
  const normalized =
    NEEDS_SEP_NORMALIZE && relativePath.includes(path.sep) ? relativePath.replaceAll(path.sep, "/") : relativePath;
  return (
    normalized !== "" &&
    ((ignoredRoot !== "" &&
      (normalized === ignoredRoot ||
        (normalized.length > ignoredRoot.length &&
          normalized.charCodeAt(ignoredRoot.length) === 47 &&
          normalized.startsWith(ignoredRoot)))) ||
      matchesIgnoredSegment(normalized))
  );
}

/** Only coalesced workspace observations cross from the watcher to the repository writer. */
export function observeRuntimeWorkspace(
  rootDir: string,
  cwd: string,
  append: (record: WorkspaceMonitorObservation) => void,
  noteActivity: (occurredAt: number) => void = () => undefined,
): { close: () => void } {
  const relativeRoot = path.relative(cwd, resolveHarnessLayout(rootDir).localRoot),
    ignoredRoot = (
      relativeRoot === "" || relativeRoot === "." ? path.join("runtime", "dispatches") : relativeRoot
    ).replaceAll(path.sep, "/"),
    activityIntervalMs = daemonRuntimePolicy.defaultValue.runtime.workspaceActivityIntervalMs;
  let watcher: Pick<FSWatcher, "close" | "unref" | "on"> | ReturnType<typeof watchLinuxWorkspace> | null = null,
    timer: NodeJS.Timeout | null = null,
    pendingRename = false,
    pendingActivity: number | null = null,
    lastEmittedAt = -Infinity,
    closed = false;
  const removed = (): boolean => !statSync(cwd, { throwIfNoEntry: false });
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    watcher?.close();
    watcher = null;
  };
  const fail = (error: unknown): void => {
    if (closed) return;
    const code = runtimeErrorCode(error);
    if ((code === "ENOENT" || code === "EPERM") && removed()) {
      close();
      append({ kind: "workspace_removed" });
      return;
    }
    close();
    append({ kind: "workspace_observation_failed", code, message: runtimeErrorMessage(error) });
  };
  const flush = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    const renamed = pendingRename,
      changed = pendingActivity;
    pendingRename = false;
    pendingActivity = null;
    const rootRemoved = renamed && removed();
    if (rootRemoved) {
      close();
      append({ kind: "workspace_removed" });
    } else if (changed !== null) {
      lastEmittedAt = Date.now();
      append({ kind: "workspace_activity", occurredAt: new Date(changed).toISOString() });
    }
  };
  const onChange = (eventType: string, filename: string | Buffer | null): void => {
    if (closed) return;
    const raw = typeof filename === "string" ? filename : filename === null ? "" : filename.toString();
    if (raw !== "" && isIgnoredWorkspacePath(raw, ignoredRoot)) return;
    if (eventType === "rename") pendingRename = true;
    const now = Date.now();
    if (raw !== "" && now !== pendingActivity) {
      pendingActivity = now;
      noteActivity(now);
    }
    if (timer) return;
    const remaining = lastEmittedAt + activityIntervalMs - now;
    if (remaining <= 0) flush();
    else {
      timer = setTimeout(flush, remaining);
      timer.unref();
    }
  };
  if (removed()) {
    append({ kind: "workspace_removed" });
    return { close };
  }
  try {
    watcher =
      process.platform === "linux"
        ? watchLinuxWorkspace(cwd, onChange, (relative) => isIgnoredWorkspacePath(relative, ignoredRoot))
        : watch(cwd, { recursive: true }, onChange);
    watcher.on("error", fail);
    watcher.unref?.();
  } catch (error) {
    const code = runtimeErrorCode(error);
    if ((code === "ENOENT" || code === "EPERM") && removed()) {
      close();
      append({ kind: "workspace_removed" });
      return { close };
    }
    throw error;
  }
  return {
    close: () => {
      if (!closed && (pendingRename || pendingActivity !== null)) flush();
      close();
    },
  };
}
