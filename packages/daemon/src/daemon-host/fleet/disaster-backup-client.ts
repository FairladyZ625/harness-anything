import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { FleetBackupObject } from "@harness-anything/kernel/internal/domain/fleet-backup-cut.ts";
import { fleetEdgeConfigDir, FleetEdgeConfigError, readFleetEdgeConfig } from "../client/fleet-edge-config.ts";
import { readLocalState } from "../repo-cell-settings-state.ts";
import { FLEET_DISASTER_BACKUP_WINDOW_BYTES } from "./command-protocol.ts";
import { fleetBackupKey } from "./disaster-backup-crypto.ts";
import { pullDisasterBackup, stageDisasterBackupRestore } from "./disaster-backup-store.ts";
import { openPeer, type FleetPeer } from "./peer.ts";

export type EdgeDisasterBackupRequest = {
  readonly repoId: string;
  readonly workspaceRoot: string;
} & (
  | { readonly operation: "pull" }
  | { readonly operation: "restore"; readonly isolationRoot: string; readonly manifestSha256?: string }
);
const decompress = promisify(gunzip);

function backupSource(session: FleetPeer, repoId: string) {
  let manifestSha256: string | undefined;
  return {
    latest: async () => {
      const messageId = session.messageId(),
        reply = await session.request({ schema: "fleet.disaster-backup.latest/v1", messageId, repoId });
      if (
        reply.schema !== "fleet.disaster-backup.latest.result/v1" ||
        reply.repoId !== repoId ||
        reply.inReplyTo !== messageId
      )
        throw new Error("Fleet disaster backup manifest response does not match the request.");
      manifestSha256 = reply.manifest.sha256;
      return reply.manifest;
    },
    async *read(object: FleetBackupObject): AsyncGenerator<Uint8Array> {
      if (manifestSha256 === undefined) throw new Error("A completed Fleet backup must be selected before reading.");
      let offset = 0;
      while (offset < object.size) {
        const messageId = session.messageId(),
          reply = await session.request({
            schema: "fleet.disaster-backup.read/v1",
            messageId,
            repoId,
            manifestSha256,
            sha256: object.sha256,
            offset,
          }),
          expectedLength = Math.min(FLEET_DISASTER_BACKUP_WINDOW_BYTES, object.size - offset);
        if (
          reply.schema !== "fleet.disaster-backup.read.result/v1" ||
          reply.repoId !== repoId ||
          reply.inReplyTo !== messageId ||
          reply.sha256 !== object.sha256 ||
          reply.offset !== offset ||
          reply.size !== object.size
        )
          throw new Error("Fleet disaster backup range disagrees with the requested object.");
        const encoded = Buffer.from(reply.dataBase64, "base64"),
          data = reply.encoding === "gzip" ? await decompress(encoded, { maxOutputLength: expectedLength }) : encoded;
        if (data.length !== expectedLength) throw new Error("Fleet disaster backup range has an invalid length.");
        offset += data.length;
        yield data;
      }
    },
  };
}

export async function runEdgeDisasterBackup(input: {
  readonly userRoot: string;
  readonly request: EdgeDisasterBackupRequest;
  readonly signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { userRoot, request, signal } = input,
    edge = readFleetEdgeConfig(userRoot, request.repoId);
  if (edge?.repoId !== request.repoId)
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      "Fleet disaster backup requires a matching edge registration.",
    );
  const settings = readLocalState(request.workspaceRoot).value.fleetBackup;
  if (request.operation === "pull" && !settings.enabled)
    throw new FleetEdgeConfigError(
      "fleet_backup_disabled",
      "Enable Fleet backups in this node's local Settings first.",
    );
  const key = fleetBackupKey(settings.encryptionKeyEnv ? process.env[settings.encryptionKeyEnv] : undefined),
    store = { userRoot, repoId: edge.repoId, nodeId: edge.nodeId, key, signal },
    command = request.operation === "pull" ? "daemon-fleet-edge-backup-pull" : "daemon-fleet-edge-backup-restore";
  try {
    if (request.operation === "restore") {
      const result = await stageDisasterBackupRestore({ ...store, ...request });
      return Object.assign({ schema: "command-receipt/v2", ok: true, command, outcome: "applied" }, result);
    }
    const peer = await openPeer({
      hostname: edge.host,
      port: edge.port,
      ca: await readFile(path.resolve(fleetEdgeConfigDir(userRoot, edge.repoId), edge.caPath)),
      servername: edge.servername,
      spkiSha256: edge.spkiSha256,
      spkiPinOnly: edge.spkiPinOnly,
      nodeId: edge.nodeId,
      credential: edge.credential,
      signal,
    });
    try {
      const result = await pullDisasterBackup({
        ...store,
        retentionCount: settings.retentionCount,
        source: backupSource(peer, edge.repoId),
      });
      return Object.assign({ schema: "command-receipt/v2", ok: true, command, outcome: "applied" }, result);
    } finally {
      peer.close();
    }
  } finally {
    key.fill(0);
  }
}
