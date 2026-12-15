// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { storageReadPolicy, validateStorageReadWindow } from "../../src/domain/storage-read-policy.ts";

test("storage read windows preserve endpoint ceilings and reject invalid rows and revisions", () => {
  for (const [, maximum] of [
    ["standard", 500],
    ["summaries", 2048],
    ["sessions", 64],
  ] as const) {
    assert.equal(validateStorageReadWindow(1, maximum, 0), true);
    assert.equal(validateStorageReadWindow(maximum, maximum, Number.MAX_SAFE_INTEGER), true);
    assert.equal(validateStorageReadWindow(maximum + 1, maximum, 0), false);
    for (const rows of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.equal(validateStorageReadWindow(rows, maximum), false);
    for (const revision of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(validateStorageReadWindow(1, maximum, revision), false);
      assert.equal(validateStorageReadWindow(1, maximum, 0, revision), false);
    }
    assert.equal(validateStorageReadWindow(1, maximum, 0, 0), true);
    assert.equal(validateStorageReadWindow(1, maximum, 0, 64), true);
  }
  assert.equal(validateStorageReadWindow(Number.MAX_SAFE_INTEGER), true);
});

test("canonical event pages have a 4 MiB soft limit", () => {
  assert.equal(storageReadPolicy.defaultValue.canonicalEventPageMaxBytes, 4 * 1024 * 1024);
});

test("storage read policy declares per-worker SQLite read-runtime LRU capacity (dec_25C40712521008951E7EBDF56B/CH1)", () => {
  assert.equal(storageReadPolicy.defaultValue.readRuntimeCache.sqliteMaxPerWorker, 8);
});

test("storage read policy declares daemon watermark read-cache limits (dec_25C40712521008951E7EBDF56B/CH1)", () => {
  assert.equal(storageReadPolicy.defaultValue.watermarkReadCache.maxBytes, 64 * 1024 * 1024);
  assert.equal(storageReadPolicy.defaultValue.watermarkReadCache.maxEntries, 512);
  assert.equal(storageReadPolicy.defaultValue.watermarkReadCache.maxEntryBytes, 4 * 1024 * 1024);
});

test("storage read policy declares home overview per-repo bounded concurrency (dec_25C40712521008951E7EBDF56B/CH1)", () => {
  assert.equal(storageReadPolicy.defaultValue.homeOverview.maxConcurrency, 6);
});
