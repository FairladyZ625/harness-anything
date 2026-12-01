import { existsSync } from "node:fs";
import {
  dedupeKbReadRefs,
  validateKbReadRefV1,
  type KbReadRefV1,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { appendDispatchStreamRecord, dispatchStreamPath, readDispatchStream } from "./dispatch-stream.ts";

const MAX_TRACKED_DISPATCHES = 256;
const MAX_REFS_PER_DISPATCH = 256;
const executionReadRefsByDispatch = new Map<string, KbReadRefV1[]>();

function rememberInMemory(dispatchId: string, readRef: KbReadRefV1): readonly KbReadRefV1[] {
  let bucket = executionReadRefsByDispatch.get(dispatchId);
  if (!bucket) {
    if (executionReadRefsByDispatch.size >= MAX_TRACKED_DISPATCHES) {
      const oldest = executionReadRefsByDispatch.keys().next().value;
      if (typeof oldest === "string") executionReadRefsByDispatch.delete(oldest);
    }
    bucket = [];
    executionReadRefsByDispatch.set(dispatchId, bucket);
  }
  const deduped = [...dedupeKbReadRefs([...bucket, readRef])].slice(-MAX_REFS_PER_DISPATCH);
  executionReadRefsByDispatch.set(dispatchId, deduped);
  return deduped;
}

/**
 * Record a sanitized KB read citation (`<docId>@<revision>`, zero host paths) for an active
 * execution dispatch. Only writes to disk when the dispatch's live stream file already exists so
 * read-only / G38 probes perform zero write syscalls.
 */
export function recordExecutionKbReadRef(
  rootDir: string,
  dispatchId: string,
  readRef: KbReadRefV1,
  occurredAt: string,
): readonly KbReadRefV1[] {
  const issues = validateKbReadRefV1(readRef);
  if (issues.length > 0) {
    throw new Error(`Refusing to record invalid KB readRef: ${issues.join("; ")}`);
  }
  const accumulated = rememberInMemory(dispatchId, readRef);
  if (/^dispatch_[a-f0-9]{24}$/u.test(dispatchId)) {
    const streamFile = dispatchStreamPath(rootDir, dispatchId);
    if (existsSync(streamFile)) {
      appendDispatchStreamRecord(streamFile, {
        kind: "kb_read_ref",
        occurredAt,
        readRef,
      });
    }
  }
  return accumulated;
}

/** Collect deduplicated sanitized KB readRefs recorded across an execution's dispatches. */
export function readExecutionKbReadRefs(rootDir: string, dispatchIds: readonly string[]): readonly KbReadRefV1[] {
  const collected: KbReadRefV1[] = [];
  for (const dispatchId of dispatchIds) {
    const inMem = executionReadRefsByDispatch.get(dispatchId);
    if (inMem) collected.push(...inMem);
    if (/^dispatch_[a-f0-9]{24}$/u.test(dispatchId)) {
      const stream = readDispatchStream(rootDir, dispatchId);
      if (stream) {
        for (const record of stream.records) {
          if (record.kind !== "kb_read_ref") continue;
          const candidate = record.readRef;
          if (validateKbReadRefV1(candidate).length === 0) {
            collected.push(candidate as KbReadRefV1);
          }
        }
      }
    }
  }
  return dedupeKbReadRefs(collected);
}
