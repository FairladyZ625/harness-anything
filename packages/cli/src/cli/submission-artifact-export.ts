import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

export interface ExportableSubmissionArtifact {
  readonly path: string;
  readonly encoding: string;
  readonly body: string;
}

/** Copy frozen submission bytes into a directory the operator named. The bytes are the read receipt, not a second store. */
export async function exportSubmissionArtifacts(outDir: string, artifacts: unknown): Promise<readonly string[]> {
  if (!Array.isArray(artifacts)) throw new Error("submission artifact receipt has no artifacts array");
  const root = path.resolve(outDir);
  await /* @gate-identity non-state/environment-io.a1c5938d66941e48 */ mkdir(root, { recursive: true });
  const written: string[] = [];
  for (const artifact of artifacts) {
    if (!isExportable(artifact)) throw new Error("submission artifact receipt has an unreadable artifact");
    const relative = artifact.path.replaceAll("\\", "/");
    const segments = relative.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".."))
      throw new Error(`unsafe artifact path: ${artifact.path}`);
    const destination = path.resolve(root, ...segments);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (destination !== root && !destination.startsWith(prefix))
      throw new Error(`unsafe artifact path: ${artifact.path}`);
    await /* @gate-identity non-state/environment-io.b1c5938d66941e48 */ mkdir(path.dirname(destination), {
      recursive: true,
    });
    const bytes =
      artifact.encoding === "base64" ? Buffer.from(artifact.body, "base64") : Buffer.from(artifact.body, "utf8");
    await writeOperatorCopy(destination, bytes);
    written.push(destination);
  }
  return written;
}

export function renderSubmissionArtifacts(receipt: Record<string, unknown>): string {
  const artifacts = Array.isArray(receipt.artifacts) ? receipt.artifacts : [];
  const lines = [
    `task ${String(receipt.taskId)}  ${String(receipt.packageDisposition)}  execution ${String(receipt.executionId)}`,
    ...artifacts.flatMap((artifact) => {
      if (!isExportable(artifact) || !("blobSha256" in artifact) || !("size" in artifact)) return [];
      const head = `${artifact.path}  sha256 ${String(artifact.blobSha256)}  ${String(artifact.size)} bytes`;
      return artifact.encoding === "utf8" ? [head, artifact.body] : [head, `(${artifact.encoding})`];
    }),
  ];
  if (typeof receipt.exportedTo === "string") lines.push(`exported to ${receipt.exportedTo}`);
  return lines.join("\n");
}

export function writeOperatorCopy(destination: string, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = /* @gate-identity non-state/environment-io.c1c5938d66941e48 */ createWriteStream(destination);
    stream.once("error", reject);
    stream.end(bytes, () => resolve());
  });
}

function isExportable(value: unknown): value is ExportableSubmissionArtifact {
  return (
    value !== null &&
    typeof value === "object" &&
    "path" in value &&
    typeof value.path === "string" &&
    "encoding" in value &&
    typeof value.encoding === "string" &&
    "body" in value &&
    typeof value.body === "string"
  );
}
