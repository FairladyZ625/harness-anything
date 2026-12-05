import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { createBytesDigestAccumulator } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import type { FleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";

const ivSize = 12;
const tagSize = 16;

export function fleetBackupKey(value: string | undefined): Buffer {
  if (value === undefined || !/^[0-9a-f]{64}$/iu.test(value))
    throw new Error(
      "Fleet backup requires a 256-bit hexadecimal encryption key in the configured environment variable.",
    );
  return Buffer.from(value, "hex");
}

export async function* verifyBackupBytes(
  input: AsyncIterable<Uint8Array>,
  expected: FleetBackupObject,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const hash = createBytesDigestAccumulator("sha256");
  let received = 0;
  for await (const chunk of input) {
    signal?.throwIfAborted();
    received += chunk.length;
    if (received > expected.size) throw new Error("Fleet backup exceeds the declared object size.");
    hash.feed(chunk);
    yield chunk;
  }
  signal?.throwIfAborted();
  if (received !== expected.size || hash.digest() !== `sha256:${expected.sha256}`)
    throw new Error("Fleet backup object digest or length mismatch.");
}

export async function* sealBackupBytes(
  bytes: AsyncIterable<Uint8Array>,
  key: Buffer,
  aad: string,
): AsyncGenerator<Uint8Array> {
  const iv = randomBytes(ivSize),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  yield iv;
  yield* Readable.from(bytes).compose(createGzip()).compose(cipher);
  yield cipher.getAuthTag();
}

export async function* openBackupBytes(file: string, key: Buffer, aad: string): AsyncGenerator<Uint8Array> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat(),
      tagOffset = size - tagSize,
      iv = Buffer.alloc(ivSize),
      tag = Buffer.alloc(tagSize);
    if (
      tagOffset <= ivSize ||
      (await handle.read(iv, 0, ivSize, 0)).bytesRead !== ivSize ||
      (await handle.read(tag, 0, tagSize, tagOffset)).bytesRead !== tagSize
    )
      throw new Error("Incomplete encrypted Fleet backup object.");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(tag);
    yield* handle
      .createReadStream({ start: ivSize, end: tagOffset - 1, autoClose: false })
      .compose(decipher)
      .compose(createGunzip());
  } finally {
    await handle.close();
  }
}
