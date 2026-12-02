import { sha256Bytes } from "@harness-anything/kernel";
import { openReadOnlyFileHandle, sha256File } from "@harness-anything/storage";
import {
  FLEET_CHUNK_BYTES,
  FLEET_UPLOAD_MAX_BYTES,
  type FleetBlob,
  type FleetDescriptor,
  type FleetFrameV1,
} from "./command-protocol.ts";
import type { FleetEdgeChange } from "./peer.ts";

type FleetUploadSession = {
  readonly messageId: () => string;
  readonly request: (frame: FleetFrameV1) => Promise<FleetFrameV1>;
};

class FleetFileUploadLimitError extends Error {
  readonly code = "delivery_bundle_too_large";
  constructor(message: string) {
    super(message);
    this.name = "FleetFileUploadLimitError";
  }
}

async function uploadFleetChunks(
  session: FleetUploadSession,
  repoId: string,
  content: FleetBlob,
  requestId: string,
  readChunk: (offset: number, length: number) => Buffer,
): Promise<FleetDescriptor> {
  for (const finalPass of [false, false, true]) {
    const ready = await session.request({
      schema: "fleet.upload.begin/v1",
      messageId: session.messageId(),
      opId: requestId,
      repoId,
      content,
    });
    if (ready.schema !== "fleet.upload.ready/v1") throw new Error("upload ready expected");
    try {
      let offset = ready.resumeOffset;
      while (offset < content.size) {
        const chunk = readChunk(offset, Math.min(FLEET_CHUNK_BYTES, content.size - offset));
        const response = await session.request({
          schema: "fleet.upload.chunk/v1",
          messageId: session.messageId(),
          opId: requestId,
          uploadId: ready.uploadId,
          offset,
          dataBase64: chunk.toString("base64"),
        });
        if (response.schema !== "fleet.upload.ready/v1") throw new Error("chunk receipt expected");
        offset = response.resumeOffset;
      }
      const uploaded = await session.request({
        schema: "fleet.upload.finish/v1",
        messageId: session.messageId(),
        opId: requestId,
        uploadId: ready.uploadId,
      });
      if (uploaded.schema !== "fleet.upload.result/v1") throw new Error("upload result expected");
      return uploaded.descriptor;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
      if (!finalPass && code === "upload_unknown") continue;
      throw error;
    }
  }
  throw new Error("upload pass exhausted");
}

/**
 * Stage one change and return the claim descriptor the next frame references.
 *
 * The request id is part of the claim identity (`fleet.upload.begin/v1`). The default request id
 * is derived from the bytes, so an identical retry — including one from a process that restarted
 * after losing its reply — resumes the same claim and returns the same descriptor. That stability
 * is load-bearing for command uploads: the descriptor travels inside the command's declared
 * changes, and the center replays a command only when the whole intent, descriptor included,
 * identifies an event it has already stored.
 *
 * A caller whose bytes are attempt-scoped rather than command-scoped must pass its own request id.
 * Runtime result bodies are one such case: two dispatches can fail with the same message, and each
 * publish must own its claim.
 */
export async function uploadFleetChange(
  session: FleetUploadSession,
  repoId: string,
  input: FleetEdgeChange,
  opId?: string,
): Promise<FleetDescriptor> {
  const body = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body),
    content: FleetBlob = {
      sha256: sha256Bytes(body),
      size: body.byteLength,
      mediaType: input.mediaType ?? (input.path.endsWith(".md") ? "text/markdown" : "text/plain"),
    },
    requestId =
      opId ??
      sha256Bytes(
        Buffer.from(["fleet-upload", content.sha256, String(content.size), content.mediaType].join("\0")),
      ).slice(0, 32);
  return uploadFleetChunks(session, repoId, content, requestId, (offset, length) =>
    body.subarray(offset, offset + length),
  );
}

/** Stream one bounded file from disk without buffering its whole payload in memory. */
export async function uploadFleetFile(
  session: FleetUploadSession,
  repoId: string,
  input: {
    readonly filePath: string;
    readonly mediaType: string;
    readonly opId?: string;
    readonly maxBytes?: number;
  },
): Promise<FleetDescriptor> {
  const maxBytes = input.maxBytes ?? FLEET_UPLOAD_MAX_BYTES;
  const handle = openReadOnlyFileHandle(input.filePath);
  try {
    const size = handle.size();
    if (size <= 0) throw new Error("Fleet file upload cannot be empty.");
    if (size > maxBytes)
      throw new FleetFileUploadLimitError(`Fleet file upload size ${size} exceeds limit ${maxBytes}.`);
    const sha256 = sha256File(input.filePath).slice(7),
      content: FleetBlob = { sha256, size, mediaType: input.mediaType },
      requestId =
        input.opId ??
        sha256Bytes(
          Buffer.from(["fleet-upload", content.sha256, String(content.size), content.mediaType].join("\0")),
        ).slice(0, 32);
    return await uploadFleetChunks(session, repoId, content, requestId, (offset, length) =>
      handle.read(offset, length),
    );
  } finally {
    handle.close();
  }
}
