import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import { decodeFleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";
import { mid } from "./center-transport.ts";
import { FleetFault, type SessionWindow } from "./center-types.ts";
import { FLEET_DISASTER_BACKUP_WINDOW_BYTES, type FleetFrameV1 } from "./command-protocol.ts";

type BackupRequest = Extract<
  FleetFrameV1,
  { schema: "fleet.disaster-backup.latest/v1" | "fleet.disaster-backup.read/v1" }
>;
const compress = promisify(gzip);

/** Read from the operator's immutable publication directory after device admission. */
export async function readCenterDisasterBackup(input: {
  readonly stateRoot: string;
  readonly nodeId: string;
  readonly nodeOwner: (nodeId: string) => string | null | Promise<string | null>;
  readonly frame: BackupRequest;
  readonly window: SessionWindow;
  readonly signal: AbortSignal;
}): Promise<FleetFrameV1> {
  const { frame, signal } = input,
    repoKey = nonCryptoHex(frame.repoId, 64),
    root = path.join(input.stateRoot, "disaster-backups", repoKey);
  let grants: unknown;
  try {
    grants = JSON.parse(await readFile(path.join(root, "nodes.json"), { encoding: "utf8", signal }));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    throw new FleetFault("authorization_denied", "This Fleet device is not approved to read disaster backups.");
  }
  if (!Array.isArray(grants) || !grants.includes(input.nodeId))
    throw new FleetFault("authorization_denied", "This Fleet device is not approved to read disaster backups.");
  const reply = { messageId: mid(frame.messageId, "backup"), inReplyTo: frame.messageId, repoId: frame.repoId };
  try {
    if (frame.schema === "fleet.disaster-backup.latest/v1") {
      if (!(await input.nodeOwner(input.nodeId)))
        throw new FleetFault("authorization_denied", "This Fleet device is no longer active.");
      const bytes = await readFile(path.join(root, "latest.json"), { encoding: "utf8", signal });
      const manifest = decodeFleetBackupObject(JSON.parse(bytes));
      input.window.disasterBackupCut = { repoId: frame.repoId, sha256: manifest.sha256 };
      return {
        schema: "fleet.disaster-backup.latest.result/v1",
        ...reply,
        manifest,
      };
    }
    const selected = input.window.disasterBackupCut;
    if (selected?.repoId !== frame.repoId || selected.sha256 !== frame.manifestSha256)
      throw new FleetFault("authorization_denied", "Select the completed backup on this Fleet session first.");
    signal.throwIfAborted();
    const cut = path.join(root, "cuts", frame.manifestSha256),
      target =
        frame.manifestSha256 === frame.sha256
          ? path.join(cut, "manifest.json")
          : path.join(cut, "objects", frame.sha256.slice(0, 2), frame.sha256.slice(2)),
      entry = await stat(target);
    if (!entry.isFile() || !Number.isSafeInteger(entry.size) || frame.offset > entry.size)
      throw new FleetFault("invalid_field", "Fleet disaster backup object range is invalid.");
    const length = Math.min(FLEET_DISASTER_BACKUP_WINDOW_BYTES, entry.size - frame.offset),
      bytes =
        length === 0
          ? Buffer.alloc(0)
          : await buffer(createReadStream(target, { start: frame.offset, end: frame.offset + length - 1, signal }));
    if (bytes.length !== length)
      throw new FleetFault("backup_unavailable", "Fleet disaster backup object changed.", true);
    const compressed = await compress(bytes),
      useCompressed = compressed.length < bytes.length;
    return {
      schema: "fleet.disaster-backup.read.result/v1",
      ...reply,
      sha256: frame.sha256,
      offset: frame.offset,
      size: entry.size,
      encoding: useCompressed ? "gzip" : "identity",
      dataBase64: (useCompressed ? compressed : bytes).toString("base64"),
    };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new FleetFault("backup_unavailable", "The requested completed Fleet disaster backup is unavailable.", true);
    throw error;
  }
}
