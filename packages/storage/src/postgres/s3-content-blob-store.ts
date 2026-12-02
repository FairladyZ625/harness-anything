import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandOutput,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { sha256Bytes } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { validateContentRange } from "../content-blob-range.ts";
import {
  POSTGRES_INLINE_BLOB_STORE,
  formatS3ContentBlobKey,
  normalizeContentBlobAddress,
  normalizeS3Prefix,
  parseContentBlobStoreConfig,
  type ContentBlobAddress,
  type ContentBlobStat,
  type ContentBlobStore,
  type ContentBlobStoreConfig,
  type S3BlobStoreConfig,
  type S3BlobStoreCredentialsConfig,
} from "./content-blob-store.ts";

type S3CommandOutcome<Response> =
  | { readonly outcome: "found"; readonly response: Response }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "invalid_range" };

function classifyS3TransportError(error: unknown): "not_found" | "invalid_range" | "other" {
  if (!error || typeof error !== "object") return "other";
  const metadata = Reflect.get(error, "$metadata");
  const status = metadata && typeof metadata === "object" ? Reflect.get(metadata, "httpStatusCode") : undefined;
  const code = Reflect.get(error, "Code") ?? Reflect.get(error, "code") ?? Reflect.get(error, "name");
  if (status === 404 || code === "NotFound" || code === "NoSuchKey") return "not_found";
  if (status === 416 || code === "InvalidRange") return "invalid_range";
  return "other";
}

function resolveS3Credentials(
  config: S3BlobStoreConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): S3BlobStoreCredentialsConfig | undefined {
  if (config.credentials) return config.credentials;
  if (!config.credentialsFromEnv) return undefined;
  const accessKeyId = env[config.credentialsFromEnv.accessKeyIdEnv]?.trim();
  const secretAccessKey = env[config.credentialsFromEnv.secretAccessKeyEnv]?.trim();
  if (!accessKeyId) {
    throw new TaskEventStoreError(
      "invalid_store",
      `S3 blobStore access key env var ${config.credentialsFromEnv.accessKeyIdEnv} is unset or empty`,
    );
  }
  if (!secretAccessKey) {
    throw new TaskEventStoreError(
      "invalid_store",
      `S3 blobStore secret key env var ${config.credentialsFromEnv.secretAccessKeyEnv} is unset or empty`,
    );
  }
  const sessionToken = config.credentialsFromEnv.sessionTokenEnv
    ? env[config.credentialsFromEnv.sessionTokenEnv]?.trim() || undefined
    : undefined;
  return { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) };
}

function parseContentRangeTotal(header: string | undefined): number | null {
  if (!header) return null;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/u.exec(header.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Standard S3-compatible ContentBlobStore built exclusively on `@aws-sdk/client-s3`.
 * Works with AWS S3, COS, OSS, R2, MinIO, Silo, and local S3 test servers without vendor SDKs.
 */
export class S3ContentBlobStore implements ContentBlobStore {
  readonly backend = "s3" as const;
  readonly #bucket: string;
  readonly #prefix: string;
  readonly #requestTimeoutMs: number;
  readonly #client: S3Client;

  constructor(config: S3BlobStoreConfig, env: Readonly<Record<string, string | undefined>> = process.env) {
    const validated = parseContentBlobStoreConfig(config);
    const credentials = resolveS3Credentials(validated, env);
    this.#bucket = validated.bucket;
    this.#prefix = normalizeS3Prefix(validated.prefix);
    this.#requestTimeoutMs = validated.requestTimeoutMs ?? storageReadPolicy.defaultValue.deadlines.query;
    this.#client = new S3Client({
      region: validated.region,
      ...(validated.endpoint === undefined ? {} : { endpoint: validated.endpoint }),
      forcePathStyle: validated.forcePathStyle ?? false,
      ...(credentials === undefined ? {} : { credentials }),
      // Keep wire protocol maximally compatible across S3-compatible gateways while still
      // explicitly sending ChecksumSHA256 on PutObjectCommand.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  keyFor(address: ContentBlobAddress): string {
    return formatS3ContentBlobKey(this.#prefix, address);
  }

  #requestSignal(callerSignal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.#requestTimeoutMs);
    return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  }

  async #sendGet(
    command: GetObjectCommand,
    callerSignal?: AbortSignal,
  ): Promise<S3CommandOutcome<GetObjectCommandOutput>> {
    try {
      const response = await this.#client.send(command, {
        abortSignal: this.#requestSignal(callerSignal),
      });
      return { outcome: "found", response };
    } catch (error) {
      const kind = classifyS3TransportError(error);
      if (kind === "not_found") return { outcome: "not_found" };
      if (kind === "invalid_range") return { outcome: "invalid_range" };
      throw error;
    }
  }

  async #sendHead(
    command: HeadObjectCommand,
    callerSignal?: AbortSignal,
  ): Promise<S3CommandOutcome<HeadObjectCommandOutput>> {
    try {
      const response = await this.#client.send(command, {
        abortSignal: this.#requestSignal(callerSignal),
      });
      return { outcome: "found", response };
    } catch (error) {
      const kind = classifyS3TransportError(error);
      if (kind === "not_found") return { outcome: "not_found" };
      if (kind === "invalid_range") return { outcome: "invalid_range" };
      throw error;
    }
  }

  async put(address: ContentBlobAddress, body: Uint8Array, options?: { readonly signal?: AbortSignal }): Promise<void> {
    normalizeContentBlobAddress(address);
    options?.signal?.throwIfAborted();
    const actualSha256 = sha256Bytes(body);
    if (actualSha256 !== address.sha256) {
      throw new TaskEventStoreError(
        "invalid_write_plan",
        `content blob ${address.sha256} failed SHA-256 verification before S3 upload`,
      );
    }
    // Idempotent content-addressed deduplication: avoid re-uploading immutable bytes already present.
    const existing = await this.stat(address, options);
    if (existing !== null) {
      if (existing.size !== body.byteLength) {
        throw new TaskEventStoreError(
          "invalid_store",
          `existing S3 content blob ${address.sha256} size ${existing.size} does not match expected ${body.byteLength}`,
        );
      }
      return;
    }
    const key = this.keyFor(address);
    const checksumSha256 = Buffer.from(address.sha256, "hex").toString("base64");
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: body,
        ContentLength: body.byteLength,
        ContentType: "application/octet-stream",
        ChecksumSHA256: checksumSha256,
        Metadata: { "ha-sha256": address.sha256 },
      }),
      { abortSignal: this.#requestSignal(options?.signal) },
    );
  }

  async get(
    address: ContentBlobAddress,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    normalizeContentBlobAddress(address);
    options?.signal?.throwIfAborted();
    const result = await this.#sendGet(
      new GetObjectCommand({ Bucket: this.#bucket, Key: this.keyFor(address) }),
      options?.signal,
    );
    if (result.outcome === "not_found") return null;
    if (result.outcome !== "found") {
      throw new TaskEventStoreError("invalid_store", `unexpected S3 GetObject outcome for ${address.sha256}`);
    }
    const response = result.response;
    if (!response.Body) {
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} returned an empty response body`,
      );
    }
    const bytes = await response.Body.transformToByteArray();
    if (options?.expectedSize !== undefined && bytes.byteLength !== options.expectedSize) {
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} size mismatch: expected ${options.expectedSize}, got ${bytes.byteLength}`,
      );
    }
    const actualSha256 = sha256Bytes(bytes);
    if (actualSha256 !== address.sha256) {
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} failed SHA-256 integrity verification (actual ${actualSha256})`,
      );
    }
    return bytes;
  }

  async getRange(
    address: ContentBlobAddress,
    offset: number,
    maxBytes: number,
    options?: { readonly expectedSize?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    normalizeContentBlobAddress(address);
    validateContentRange(offset, maxBytes);
    options?.signal?.throwIfAborted();
    if (options?.expectedSize !== undefined && offset >= options.expectedSize) {
      return new Uint8Array(0);
    }
    const end =
      options?.expectedSize !== undefined
        ? Math.min(options.expectedSize - 1, offset + maxBytes - 1)
        : offset + maxBytes - 1;
    const result = await this.#sendGet(
      new GetObjectCommand({
        Bucket: this.#bucket,
        Key: this.keyFor(address),
        Range: `bytes=${offset}-${end}`,
      }),
      options?.signal,
    );
    if (result.outcome === "not_found") return null;
    if (result.outcome === "invalid_range") {
      const meta = await this.stat(address, options);
      if (meta === null) return null;
      if (offset >= meta.size) return new Uint8Array(0);
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} rejected valid byte range ${offset}-${end}`,
      );
    }
    const response = result.response;
    if (!response.Body) {
      throw new TaskEventStoreError("invalid_store", `S3 content blob ${address.sha256} returned an empty range body`);
    }
    const bytes = await response.Body.transformToByteArray();
    const totalFromHeader = parseContentRangeTotal(response.ContentRange);
    if (options?.expectedSize !== undefined) {
      if (totalFromHeader !== null && totalFromHeader !== options.expectedSize) {
        throw new TaskEventStoreError(
          "invalid_store",
          `S3 content blob ${address.sha256} Content-Range total ${totalFromHeader} does not match expected ${options.expectedSize}`,
        );
      }
      const expectedLength = Math.min(maxBytes, options.expectedSize - offset);
      if (bytes.byteLength !== expectedLength) {
        throw new TaskEventStoreError(
          "invalid_store",
          `S3 content blob ${address.sha256} range length mismatch: expected ${expectedLength}, got ${bytes.byteLength}`,
        );
      }
      // When a range read covers the full object, verify full SHA-256 as well.
      if (offset === 0 && bytes.byteLength === options.expectedSize) {
        const actualSha256 = sha256Bytes(bytes);
        if (actualSha256 !== address.sha256) {
          throw new TaskEventStoreError(
            "invalid_store",
            `S3 content blob ${address.sha256} failed SHA-256 integrity verification (actual ${actualSha256})`,
          );
        }
      }
    } else if (bytes.byteLength > maxBytes) {
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} range response exceeded maxBytes (${bytes.byteLength} > ${maxBytes})`,
      );
    }
    return bytes;
  }

  async stat(
    address: ContentBlobAddress,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ContentBlobStat | null> {
    normalizeContentBlobAddress(address);
    options?.signal?.throwIfAborted();
    const result = await this.#sendHead(
      new HeadObjectCommand({ Bucket: this.#bucket, Key: this.keyFor(address) }),
      options?.signal,
    );
    if (result.outcome === "not_found") return null;
    if (result.outcome !== "found") {
      throw new TaskEventStoreError("invalid_store", `unexpected S3 HeadObject outcome for ${address.sha256}`);
    }
    const response = result.response;
    const size = response.ContentLength;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new TaskEventStoreError(
        "invalid_store",
        `S3 content blob ${address.sha256} returned invalid ContentLength`,
      );
    }
    return { size, sha256: address.sha256 };
  }

  async exists(address: ContentBlobAddress, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
    return (await this.stat(address, options)) !== null;
  }

  close(): void {
    this.#client.destroy();
  }
}

export function createContentBlobStore(
  config?: ContentBlobStoreConfig,
  env?: Readonly<Record<string, string | undefined>>,
): ContentBlobStore {
  if (!config) return POSTGRES_INLINE_BLOB_STORE;
  return new S3ContentBlobStore(config, env);
}
