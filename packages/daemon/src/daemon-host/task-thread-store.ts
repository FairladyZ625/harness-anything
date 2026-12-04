import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import {
  isValidTaskThreadRecord,
  type TaskThreadRecord,
} from "@harness-anything/kernel/internal/domain/task-thread.ts";
import { writeFileDurably } from "../../../storage/src/durable-file.ts";

const TASK_THREAD_STORE_SCHEMA = "task-thread-store/v1" as const;

interface PersistedTaskThreadStore {
  readonly schema: typeof TASK_THREAD_STORE_SCHEMA;
  readonly threads: Readonly<Record<string, TaskThreadRecord>>;
}

export function taskThreadStorePath(rootDir: string): string {
  return path.join(resolveHarnessLayout(rootDir).localRoot, "runtime", "task-threads.json");
}

function readAllTaskThreadRecords(rootDir: string): Record<string, TaskThreadRecord> {
  const filePath = taskThreadStorePath(rootDir);
  if (!existsSync(filePath)) return {};
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedTaskThreadStore>;
  if (!raw || raw.schema !== TASK_THREAD_STORE_SCHEMA || !raw.threads || typeof raw.threads !== "object") {
    return {};
  }
  const valid: Record<string, TaskThreadRecord> = {};
  for (const [taskId, candidate] of Object.entries(raw.threads)) {
    if (isValidTaskThreadRecord(candidate) && candidate.taskId === taskId) {
      valid[taskId] = candidate;
    }
  }
  return valid;
}

function writeAllTaskThreadRecords(rootDir: string, records: Readonly<Record<string, TaskThreadRecord>>): void {
  const payload: PersistedTaskThreadStore = {
    schema: TASK_THREAD_STORE_SCHEMA,
    threads: records,
  };
  writeFileDurably(taskThreadStorePath(rootDir), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

export function readTaskThreadRecord(rootDir: string, taskId: string): TaskThreadRecord | null {
  return readAllTaskThreadRecords(rootDir)[taskId] ?? null;
}

export function listTaskThreadRecords(rootDir: string): readonly TaskThreadRecord[] {
  return Object.values(readAllTaskThreadRecords(rootDir));
}

export function saveTaskThreadRecord(rootDir: string, record: TaskThreadRecord): TaskThreadRecord {
  const all = readAllTaskThreadRecords(rootDir);
  all[record.taskId] = record;
  writeAllTaskThreadRecords(rootDir, all);
  return record;
}

export function removeTaskThreadRecord(rootDir: string, taskId: string): void {
  const all = readAllTaskThreadRecords(rootDir);
  if (!(taskId in all)) return;
  delete all[taskId];
  writeAllTaskThreadRecords(rootDir, all);
}
