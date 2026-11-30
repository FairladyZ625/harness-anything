// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  mapWithBoundedConcurrency,
  objectPrefixNames,
  prepareObjectPrefixDirectories,
  REPLICA_OBJECT_REUSE_CONCURRENCY,
  tryReuseExistingObject,
} from "../src/daemon-host/fleet/walreceiver.ts";

function hexSha(prefix: string, restFill: string): string {
  return `${prefix}${restFill.repeat(31)}`.slice(0, 64);
}

test("object reuse pre-creates hex prefixes and hardlinks concurrently without duplicating bytes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-object-reuse-"));
  const staged = path.join(root, "staged");
  const sourceObjects = path.join(root, "existing");
  mkdirSync(staged);
  await prepareObjectPrefixDirectories(staged);
  const prefixes = readdirSync(staged)
    .filter((name) => /^[0-9a-f]{2}$/u.test(name))
    .sort();
  assert.deepEqual(prefixes, [...objectPrefixNames()]);

  const entries = Array.from({ length: 20 }, (_, index) => {
    const sha256 = hexSha(index.toString(16).padStart(2, "0"), index.toString(16).padStart(2, "0"));
    const body = Buffer.from(`object-${index}`);
    const source = path.join(sourceObjects, sha256.slice(0, 2), sha256.slice(2));
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, body);
    return { sha256, size: body.length, source, body };
  });
  const reused = await mapWithBoundedConcurrency(entries, REPLICA_OBJECT_REUSE_CONCURRENCY, (entry) =>
    tryReuseExistingObject(staged, [sourceObjects], entry.sha256, entry.size),
  );
  assert.deepEqual(
    reused,
    entries.map(() => true),
  );
  for (const entry of entries) {
    const stagedFile = path.join(staged, entry.sha256.slice(0, 2), entry.sha256.slice(2));
    assert.equal(statSync(stagedFile).ino, statSync(entry.source).ino);
    assert.equal(readFileSync(stagedFile).toString(), entry.body.toString());
    assert.equal(await tryReuseExistingObject(staged, [sourceObjects], entry.sha256, entry.size), true);
    assert.equal(statSync(stagedFile).ino, statSync(entry.source).ino);
  }

  const missing = hexSha("ff", "ab");
  assert.equal(await tryReuseExistingObject(staged, [sourceObjects], missing, 4), false);
  assert.equal(exists(path.join(staged, "ff", missing.slice(2))), false);

  const duplicateSha = entries[0]!.sha256;
  const raced = await mapWithBoundedConcurrency([duplicateSha, duplicateSha, duplicateSha], 3, (sha256) =>
    tryReuseExistingObject(staged, [sourceObjects], sha256, entries[0]!.size),
  );
  assert.deepEqual(raced, [true, true, true]);

  const wrong = entries[1]!;
  const wrongTarget = path.join(staged, wrong.sha256.slice(0, 2), wrong.sha256.slice(2));
  unlinkSync(wrongTarget);
  writeFileSync(wrongTarget, Buffer.from("x"));
  assert.equal(await tryReuseExistingObject(staged, [sourceObjects], wrong.sha256, wrong.size), true);
  assert.equal(readFileSync(wrongTarget).toString(), wrong.body.toString());
});

test("bounded object reuse never exceeds the requested concurrency", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const results = await mapWithBoundedConcurrency(
    Array.from({ length: 20 }, (_, index) => index),
    4,
    async (value) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return value * 2;
    },
  );
  assert.deepEqual(
    results,
    Array.from({ length: 20 }, (_, index) => index * 2),
  );
  assert.ok(maxInFlight > 1 && maxInFlight <= 4, `max in flight ${maxInFlight}`);
});

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}
