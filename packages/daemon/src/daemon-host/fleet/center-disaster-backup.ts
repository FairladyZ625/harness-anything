import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { decodeFleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";
import { mid } from "./center-transport.ts";
import { FleetFault, type SessionWindow } from "./center-types.ts";
import { FLEET_DISASTER_BACKUP_WINDOW_BYTES, type FleetFrameV1 } from "./command-protocol.ts";

type BackupRequest = Extract<
  FleetFrameV1,
  { schema: "fleet.disaster-backup.latest/v1" | "fleet.disaster-backup.read/v1" }
>;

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
    repoKey = createHash("sha256").update(frame.repoId).digest("hex"),
    root = path.join(input.stateRoot, "disaster-backups", repoKey);
  let grants: unknown;
  try {
    grants = JSON.parse(await readFile(path.join(root, "nodes.json"), { encoding: "utf8", signal }));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    grants = [];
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
      file = await open(target, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size) || frame.offset > stat.size)
        throw new FleetFault("invalid_field", "Fleet disaster backup object range is invalid.");
      const length = Math.min(FLEET_DISASTER_BACKUP_WINDOW_BYTES, stat.size - frame.offset),
        bytes = Buffer.alloc(length),
        { bytesRead } = await file.read(bytes, 0, length, frame.offset);
      if (bytesRead !== length)
        throw new FleetFault("backup_unavailable", "Fleet disaster backup object changed.", true);
      return {
        schema: "fleet.disaster-backup.read.result/v1",
        ...reply,
        sha256: frame.sha256,
        offset: frame.offset,
        size: stat.size,
        dataBase64: bytes.toString("base64"),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new FleetFault("backup_unavailable", "The requested completed Fleet disaster backup is unavailable.", true);
    throw error;
  }
}
