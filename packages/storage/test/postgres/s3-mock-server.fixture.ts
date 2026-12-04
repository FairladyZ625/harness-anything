import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { S3BlobStoreConfig } from "../../src/postgres/content-blob-store.ts";

export interface RecordedS3Request {
  readonly method: string;
  readonly bucket: string;
  readonly key: string;
  readonly range: string | undefined;
  readonly checksumSha256: string | undefined;
  readonly sequence: number;
}

export interface LocalS3Fixture {
  readonly endpoint: string;
  readonly bucket: string;
  readonly requests: readonly RecordedS3Request[];
  readonly objects: ReadonlyMap<string, Buffer>;
  readonly clearRequests: () => void;
  readonly tamperObject: (key: string, body: Uint8Array) => void;
  readonly deleteObject: (key: string) => boolean;
  readonly config: (overrides?: Partial<S3BlobStoreConfig>) => S3BlobStoreConfig;
  readonly close: () => Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function parseBucketAndKey(urlPath: string): { readonly bucket: string; readonly key: string } | null {
  const pathname = new URL(urlPath, "http://127.0.0.1").pathname;
  const trimmed = pathname.replace(/^\/+/u, "");
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const bucket = decodeURIComponent(trimmed.slice(0, slash));
  const key = trimmed
    .slice(slash + 1)
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
  return { bucket, key };
}

function xmlError(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
}

/**
 * Lightweight local path-style S3-compatible HTTP server for deterministic contract & integration tests.
 * Validates standard S3 PUT/GET/HEAD/Range/ChecksumSHA256 semantics with zero external network dependencies.
 */
export async function startLocalS3Fixture(options: { readonly bucket?: string } = {}): Promise<LocalS3Fixture> {
  const defaultBucket = options.bucket ?? "harness-blobs-test";
  const objects = new Map<string, Buffer>();
  const requests: RecordedS3Request[] = [];
  let sequence = 0;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsed = parseBucketAndKey(req.url ?? "/");
    if (!parsed) {
      res.writeHead(400, { "content-type": "application/xml" });
      res.end(xmlError("InvalidURI", "Path-style bucket/key required"));
      return;
    }
    const { bucket, key } = parsed;
    const method = (req.method ?? "GET").toUpperCase();
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const checksumHeader =
      typeof req.headers["x-amz-checksum-sha256"] === "string" ? req.headers["x-amz-checksum-sha256"] : undefined;
    requests.push({
      method,
      bucket,
      key,
      range: rangeHeader,
      checksumSha256: checksumHeader,
      sequence: ++sequence,
    });

    const storageKey = `${bucket}/${key}`;
    if (method === "PUT") {
      const body = await readBody(req);
      if (checksumHeader !== undefined) {
        const computed = createHash("sha256").update(body).digest("base64");
        if (computed !== checksumHeader) {
          res.writeHead(400, { "content-type": "application/xml" });
          res.end(xmlError("BadDigest", "The ChecksumSHA256 you specified did not match what we received."));
          return;
        }
      }
      const etag = `"${createHash("md5").update(body).digest("hex")}"`;
      objects.set(storageKey, body);
      res.writeHead(200, {
        etag,
        ...(checksumHeader ? { "x-amz-checksum-sha256": checksumHeader } : {}),
      });
      res.end();
      return;
    }

    const stored = objects.get(storageKey);
    if (method === "HEAD") {
      if (stored === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-length": String(stored.byteLength),
        "content-type": "application/octet-stream",
        etag: `"${createHash("md5").update(stored).digest("hex")}"`,
      });
      res.end();
      return;
    }

    if (method === "GET") {
      if (stored === undefined) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end(xmlError("NoSuchKey", "The specified key does not exist."));
        return;
      }
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/u.exec(rangeHeader.trim());
        if (!match) {
          res.writeHead(416, { "content-type": "application/xml" });
          res.end(xmlError("InvalidRange", "The requested range is not valid."));
          return;
        }
        const start = Number(match[1]);
        const requestedEnd = match[2] === "" ? stored.byteLength - 1 : Number(match[2]);
        if (stored.byteLength === 0 || start >= stored.byteLength || requestedEnd < start) {
          res.writeHead(416, {
            "content-type": "application/xml",
            "content-range": `bytes */${stored.byteLength}`,
          });
          res.end(xmlError("InvalidRange", "The requested range is not satisfiable."));
          return;
        }
        const end = Math.min(requestedEnd, stored.byteLength - 1);
        const slice = stored.subarray(start, end + 1);
        res.writeHead(206, {
          "content-length": String(slice.byteLength),
          "content-type": "application/octet-stream",
          "content-range": `bytes ${start}-${end}/${stored.byteLength}`,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "content-length": String(stored.byteLength),
        "content-type": "application/octet-stream",
        etag: `"${createHash("md5").update(stored).digest("hex")}"`,
      });
      res.end(stored);
      return;
    }

    if (method === "DELETE") {
      objects.delete(storageKey);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${address.port}`;

  return {
    endpoint,
    bucket: defaultBucket,
    requests,
    objects,
    clearRequests: () => {
      requests.length = 0;
    },
    tamperObject: (key, body) => {
      objects.set(`${defaultBucket}/${key}`, Buffer.from(body));
    },
    deleteObject: (key) => objects.delete(`${defaultBucket}/${key}`),
    config: (overrides = {}) => ({
      backend: "s3",
      bucket: defaultBucket,
      region: "us-east-1",
      endpoint,
      prefix: "ha-blobs",
      forcePathStyle: true,
      credentials: {
        accessKeyId: "test-access-key",
        secretAccessKey: "test-secret-key",
      },
      ...overrides,
    }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}
