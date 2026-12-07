// Marks a registered repository on an edge node as a remote-edge mirror and names the fleet
// channel its write commands must take. Connection and machine credentials live outside the
// business repository under `<userRoot>/fleet/edge/<repoId>/fleet-edge.json` (`0o600`,
// `fleet-edge-config/v2`); the non-secret replica view locator `(repoId, nodeId, viewRoot)` lives
// separately at `<userRoot>/fleet/replica-views/<repoId>.json` (`0o644`,
// `fleet-edge-replica-view/v1`) so read-only replica evidence and doctor checks never read the
// machine credential. A successful `ha daemon fleet edge sync` writes both; the resident replica
// stream composes them.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { readDaemonRegistry } from "@harness-anything/kernel";
import {
  mergeFleetEdgeTrustAnchors,
  normalizeFleetEdgeTrustAnchors,
  normalizeSpkiSha256,
  type FleetEdgeTrustAnchors,
} from "@harness-anything/kernel/internal/domain/center-switchover.ts";
// The durable-write helper is imported from its module, not the storage barrel: this file is
// loaded by the thin CLI on every task read/write command, and the barrel pulls the whole
// storage graph (pglite, pg, projections) into that process for one synchronous write.
import { removeFileDurably, writeFileDurably } from "../../../../storage/src/durable-file.ts";
export { mergeFleetEdgeTrustAnchors, type FleetEdgeTrustAnchors };
export type FleetEdgeCenterCandidate = {
  readonly nodeId?: string;
  readonly externalUrl: string;
  readonly spkiSha256: string;
  readonly servername?: string;
  readonly loginUrl?: string;
  readonly loginRealm?: string;
  readonly loginCertificate?: string;
  readonly loginServername?: string;
  readonly updatedAt?: string;
};
export interface FleetEdgeConfig {
  readonly repoId: string;
  readonly host: string;
  readonly port: number;
  readonly caPath: string;
  readonly servername?: string;
  readonly spkiSha256?: string;
  readonly spkiPinOnly?: true;
  readonly trustAnchors?: FleetEdgeTrustAnchors;
  readonly knownCenters?: readonly FleetEdgeCenterCandidate[];
  readonly loginUrl?: string;
  readonly loginRealm?: string;
  readonly loginServername?: string;
  readonly loginBrowserUrl?: string;
  readonly loginCertificate?: string;
  readonly nodeId: string;
  readonly credential: string;
  readonly writerEpoch?: number;
  readonly resumeOnly?: true;
  readonly viewRoot: string;
  readonly quotaBytes: number;
  readonly waitTimeoutMs?: number;
  readonly maxAgeMs?: number;
  readonly maxLagRevisions?: number;
  readonly deliveryBundle?: boolean;
}
export interface FleetEdgeReplicaView {
  readonly repoId: string;
  readonly nodeId: string;
  readonly viewRoot: string;
}
export class FleetEdgeConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FleetEdgeConfigError";
    this.code = code;
  }
}
const SAFE_REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export function fleetEdgeConfigDir(userRoot: string, repoId: string): string {
  if (!SAFE_REPO_ID.test(repoId))
    throw new FleetEdgeConfigError("fleet_edge_config_invalid", `Invalid fleet edge repository id: ${repoId}.`);
  return path.join(path.resolve(userRoot), "fleet", "edge", repoId);
}
export function fleetEdgeConfigPath(userRoot: string, repoId: string): string {
  return path.join(fleetEdgeConfigDir(userRoot, repoId), "fleet-edge.json");
}
export function fleetEdgeReplicaViewPath(userRoot: string, repoId: string): string {
  if (!SAFE_REPO_ID.test(repoId))
    throw new FleetEdgeConfigError("fleet_edge_config_invalid", `Invalid fleet edge repository id: ${repoId}.`);
  return path.join(path.resolve(userRoot), "fleet", "replica-views", `${repoId}.json`);
}
export function fleetEdgeCaPath(userRoot: string, repoId: string): string {
  return path.join(fleetEdgeConfigDir(userRoot, repoId), "fleet-center-ca.pem");
}
export interface FleetEdgePendingRepoint {
  readonly repoId: string;
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
  readonly spkiSha256: string;
  readonly previousWriterEpoch: number;
  readonly targetWriterEpoch: number;
  readonly ledgerGeneration: number;
}
export function fleetEdgePendingRepointPath(userRoot: string, repoId: string): string {
  return path.join(fleetEdgeConfigDir(userRoot, repoId), "repoint-pending.json");
}
export interface FleetEdgeWorkspaceResidue {
  readonly code: "fleet_edge_config_workspace_residue";
  readonly message: string;
}

export function fleetEdgeWorkspaceResidue(
  userRoot: string,
  repoId: string,
  rootDir: string,
): FleetEdgeWorkspaceResidue | null {
  const destination = fleetEdgeConfigPath(userRoot, repoId);
  if (existsSync(destination) || existsSync(fleetEdgeReplicaViewPath(userRoot, repoId))) return null;
  const source = path.join(rootDir, "fleet-edge.json");
  if (lstatSync(source, { throwIfNoEntry: false }) === undefined) return null;
  const sourceCa = path.join(rootDir, "fleet-center-ca.pem"),
    destinationCa = fleetEdgeCaPath(userRoot, repoId);
  return {
    code: "fleet_edge_config_workspace_residue",
    message: `Move ${JSON.stringify(source)} to ${JSON.stringify(destination)}. If present, move ${JSON.stringify(sourceCa)} to ${JSON.stringify(destinationCa)} and set caPath in the moved config to that absolute CA path. Then rerun ha daemon fleet edge sync.`,
  };
}

function locateFleetEdgeConfig(userRoot: string, repoId: string, rootDir?: string): string | null {
  const destination = fleetEdgeConfigPath(userRoot, repoId);
  if (existsSync(destination)) return destination;
  if (rootDir === undefined) return null;
  const residue = fleetEdgeWorkspaceResidue(userRoot, repoId, rootDir);
  if (residue !== null) throw new FleetEdgeConfigError(residue.code, residue.message);
  return null;
}

export function readFleetEdgeReplicaView(
  userRoot: string,
  repoId: string,
  remoteEdgeRoot?: string,
): FleetEdgeReplicaView | null {
  const file = fleetEdgeReplicaViewPath(userRoot, repoId);
  if (!existsSync(file)) {
    if (remoteEdgeRoot === undefined) return null;
    const residue = fleetEdgeWorkspaceResidue(userRoot, repoId, remoteEdgeRoot);
    if (residue !== null) throw new FleetEdgeConfigError(residue.code, residue.message);
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_unreadable",
      `Fleet edge replica view at ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  const fail = (detail: string): never => {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      `Fleet edge replica view at ${file} is invalid: ${detail}`,
    );
  };
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("the replica view must be a JSON object");
  const row = value as Record<string, unknown>;
  if (row.schema !== "fleet-edge-replica-view/v1") fail("the top-level schema must be fleet-edge-replica-view/v1");
  if (Object.hasOwn(row, "credential")) fail("machine credentials must not be stored in the replica view");
  const text = (field: string): string | undefined =>
    typeof row[field] === "string" && (row[field] as string).length > 0 ? (row[field] as string) : undefined;
  for (const field of ["repoId", "nodeId", "viewRoot"]) if (!text(field)) fail(`${field} must be a non-empty string`);
  if (text("repoId") !== repoId) fail(`repoId (${text("repoId")}) does not match requested repository (${repoId})`);
  return {
    repoId: text("repoId")!,
    nodeId: text("nodeId")!,
    viewRoot: text("viewRoot")!,
  };
}

export function readFleetEdgeConfig(userRoot: string, repoId: string, remoteEdgeRoot?: string): FleetEdgeConfig | null {
  const file = locateFleetEdgeConfig(userRoot, repoId, remoteEdgeRoot);
  if (!file) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_unreadable",
      `Fleet edge config at ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  const fail = (detail: string): never => {
    throw new FleetEdgeConfigError("fleet_edge_config_invalid", `Fleet edge config at ${file} is invalid: ${detail}`);
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("the config must be a JSON object");
  const row = value as Record<string, unknown>,
    legacySchema = row.schema === "fleet-edge-config/v1";
  if (!legacySchema && row.schema !== "fleet-edge-config/v2") fail("the top-level schema must be fleet-edge-config/v2");
  if (!legacySchema && Object.hasOwn(row, "viewRoot")) fail("viewRoot moved to fleet-edge-replica-view/v1");
  const text = (field: string): string | undefined =>
    typeof row[field] === "string" && (row[field] as string).length > 0 ? (row[field] as string) : undefined;
  for (const field of ["repoId", "host", "caPath", "nodeId", "credential"])
    if (!text(field)) fail(`${field} must be a non-empty string`);
  if (text("repoId") !== repoId) fail(`repoId (${text("repoId")}) does not match requested repository (${repoId})`);
  if (legacySchema && !text("viewRoot")) fail("viewRoot must be a non-empty string");
  if (Object.hasOwn(row, "assignmentId") || Object.hasOwn(row, "rosterPath"))
    fail("Static fleet assignments are retired.");
  if (row.spkiSha256 !== undefined && (typeof row.spkiSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(row.spkiSha256)))
    fail("spkiSha256 must be a lowercase SHA-256 digest when present");
  if (row.spkiPinOnly !== undefined && row.spkiPinOnly !== true) fail("spkiPinOnly must be true when present");
  if (row.spkiPinOnly === true && !text("spkiSha256")) fail("spkiPinOnly requires spkiSha256");
  const port = Number(row.port),
    quotaBytes = Number(row.quotaBytes);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) fail("port must be an integer from 0 to 65535");
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes <= 0) fail("quotaBytes must be a positive integer");
  const waitTimeoutMs = row.waitTimeoutMs === undefined ? undefined : Number(row.waitTimeoutMs);
  const writerEpoch = row.writerEpoch === undefined ? undefined : Number(row.writerEpoch);
  if (writerEpoch !== undefined && (!Number.isSafeInteger(writerEpoch) || writerEpoch < 0))
    fail("writerEpoch must be a non-negative integer when present");
  if (row.resumeOnly !== undefined && row.resumeOnly !== true) fail("resumeOnly must be true when present");
  if (waitTimeoutMs !== undefined && (!Number.isSafeInteger(waitTimeoutMs) || waitTimeoutMs <= 0))
    fail("waitTimeoutMs must be a positive integer when present");
  const maxAgeMs = row.maxAgeMs === undefined ? undefined : Number(row.maxAgeMs),
    maxLagRevisions = row.maxLagRevisions === undefined ? undefined : Number(row.maxLagRevisions);
  if (maxAgeMs !== undefined && (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0))
    fail("maxAgeMs must be a non-negative integer when present");
  if (maxLagRevisions !== undefined && (!Number.isSafeInteger(maxLagRevisions) || maxLagRevisions < 0))
    fail("maxLagRevisions must be a non-negative integer when present");
  if (row.deliveryBundle !== undefined && typeof row.deliveryBundle !== "boolean")
    fail("deliveryBundle must be a boolean when present");
  let trustAnchors: FleetEdgeTrustAnchors | undefined;
  if (row.trustAnchors !== undefined) {
    if (row.trustAnchors === null || typeof row.trustAnchors !== "object" || Array.isArray(row.trustAnchors))
      fail("trustAnchors must be a JSON object when present");
    const rawAnchors = row.trustAnchors as Record<string, unknown>;
    if (Object.keys(rawAnchors).some((key) => key !== "caPaths" && key !== "spkiSha256"))
      fail("trustAnchors may only contain caPaths and spkiSha256");
    const parsedAnchors = normalizeFleetEdgeTrustAnchors(rawAnchors as FleetEdgeTrustAnchors);
    if (!parsedAnchors.ok) return fail(parsedAnchors.detail);
    trustAnchors = parsedAnchors.value;
  }
  const knownCenters = row.knownCenters === undefined ? undefined : parseKnownCentersOrFail(row.knownCenters, fail);
  let viewRoot: string;
  if (legacySchema) {
    viewRoot = text("viewRoot")!;
    const existingView = readFleetEdgeReplicaView(userRoot, repoId, remoteEdgeRoot);
    if (
      existingView &&
      (existingView.repoId !== repoId || existingView.nodeId !== text("nodeId") || existingView.viewRoot !== viewRoot)
    )
      fail("replica view repoId/nodeId/viewRoot does not match fleet-edge.json");
  } else {
    const replicaView = readFleetEdgeReplicaView(userRoot, repoId, remoteEdgeRoot);
    if (!replicaView) return fail(`missing replica view at ${fleetEdgeReplicaViewPath(userRoot, repoId)}`);
    if (replicaView.repoId !== repoId || replicaView.nodeId !== text("nodeId"))
      fail("replica view repoId/nodeId does not match fleet-edge.json");
    viewRoot = replicaView.viewRoot;
  }
  const config: FleetEdgeConfig = {
    repoId: text("repoId")!,
    host: text("host")!,
    port,
    caPath: text("caPath")!,
    ...(text("servername") ? { servername: text("servername") } : {}),
    ...(text("spkiSha256") ? { spkiSha256: text("spkiSha256") } : {}),
    ...(row.spkiPinOnly === true ? { spkiPinOnly: true } : {}),
    ...(trustAnchors ? { trustAnchors } : {}),
    ...(knownCenters && knownCenters.length > 0 ? { knownCenters } : {}),
    ...(text("loginUrl") ? { loginUrl: text("loginUrl") } : {}),
    ...(text("loginRealm") ? { loginRealm: text("loginRealm") } : {}),
    ...(text("loginServername") ? { loginServername: text("loginServername") } : {}),
    ...(text("loginCertificate") ? { loginCertificate: text("loginCertificate") } : {}),
    ...(text("loginBrowserUrl") ? { loginBrowserUrl: text("loginBrowserUrl") } : {}),
    nodeId: text("nodeId")!,
    credential: text("credential")!,
    ...(writerEpoch === undefined ? {} : { writerEpoch }),
    ...(row.resumeOnly === true ? { resumeOnly: true } : {}),
    viewRoot,
    quotaBytes,
    ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(maxLagRevisions !== undefined ? { maxLagRevisions } : {}),
    ...(typeof row.deliveryBundle === "boolean" ? { deliveryBundle: row.deliveryBundle } : {}),
  };
  if (legacySchema) writeFleetEdgeConfig(userRoot, repoId, config);
  return config;
}
/** Writes the non-secret replica view locator (`0o644`) and machine credential config (`0o600`). */
export function writeFleetEdgeConfig(userRoot: string, repoId: string, config: FleetEdgeConfig): void {
  const {
    viewRoot,
    schema: _schema,
    knownCenters: rawKnownCenters,
    ...baseConnectionConfig
  } = config as FleetEdgeConfig & { readonly schema?: unknown };
  const normalizedCenters =
    rawKnownCenters !== undefined ? normalizeFleetEdgeCenterCandidates(rawKnownCenters) : undefined;
  const connectionConfig = {
    ...baseConnectionConfig,
    ...(normalizedCenters && normalizedCenters.length > 0 ? { knownCenters: normalizedCenters } : {}),
  };
  writeFileDurably(
    fleetEdgeReplicaViewPath(userRoot, repoId),
    `${JSON.stringify(
      {
        schema: "fleet-edge-replica-view/v1",
        repoId: config.repoId,
        nodeId: config.nodeId,
        viewRoot,
      },
      null,
      2,
    )}\n`,
    0o644,
  );
  writeFileDurably(
    fleetEdgeConfigPath(userRoot, repoId),
    `${JSON.stringify({ schema: "fleet-edge-config/v2", ...connectionConfig }, null, 2)}\n`,
    0o600,
  );
}
export function normalizeFleetEdgeCenterCandidates(raw: unknown): readonly FleetEdgeCenterCandidate[] | null {
  if (!Array.isArray(raw)) return null;
  const byKey = new Map<string, FleetEdgeCenterCandidate>();
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.externalUrl !== "string" || !URL.canParse(entry.externalUrl)) return null;
    const parsedExternal = new URL(entry.externalUrl);
    if (
      parsedExternal.protocol !== "https:" ||
      parsedExternal.username !== "" ||
      parsedExternal.password !== "" ||
      parsedExternal.pathname !== "/"
    )
      return null;
    const spkiSha256 = typeof entry.spkiSha256 === "string" ? normalizeSpkiSha256(entry.spkiSha256) : null;
    if (!spkiSha256) return null;
    const optText = (field: string): string | undefined | null => {
      const value = entry[field];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || value.trim().length === 0) return null;
      return value.trim();
    };
    const nodeId = optText("nodeId"),
      servername = optText("servername"),
      loginUrl = optText("loginUrl"),
      loginRealm = optText("loginRealm"),
      loginCertificate = optText("loginCertificate"),
      loginServername = optText("loginServername"),
      updatedAt = optText("updatedAt");
    if (
      nodeId === null ||
      servername === null ||
      loginUrl === null ||
      loginRealm === null ||
      loginCertificate === null ||
      loginServername === null ||
      updatedAt === null
    )
      return null;
    if (loginUrl !== undefined) {
      if (!URL.canParse(loginUrl)) return null;
      const parsedLogin = new URL(loginUrl);
      if (
        (parsedLogin.protocol !== "https:" && parsedLogin.protocol !== "http:") ||
        parsedLogin.username !== "" ||
        parsedLogin.password !== ""
      )
        return null;
    }
    const candidate: FleetEdgeCenterCandidate = {
      ...(nodeId ? { nodeId } : {}),
      externalUrl: parsedExternal.origin,
      spkiSha256,
      ...(servername ? { servername } : {}),
      ...(loginUrl ? { loginUrl } : {}),
      ...(loginRealm ? { loginRealm } : {}),
      ...(loginCertificate ? { loginCertificate } : {}),
      ...(loginServername ? { loginServername } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
    const key = `${candidate.externalUrl}\u0000${candidate.spkiSha256}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
    } else {
      byKey.set(key, {
        ...((candidate.nodeId ?? existing.nodeId) ? { nodeId: candidate.nodeId ?? existing.nodeId } : {}),
        externalUrl: candidate.externalUrl,
        spkiSha256: candidate.spkiSha256,
        ...((candidate.servername ?? existing.servername)
          ? { servername: candidate.servername ?? existing.servername }
          : {}),
        ...((candidate.loginUrl ?? existing.loginUrl) ? { loginUrl: candidate.loginUrl ?? existing.loginUrl } : {}),
        ...((candidate.loginRealm ?? existing.loginRealm)
          ? { loginRealm: candidate.loginRealm ?? existing.loginRealm }
          : {}),
        ...((candidate.loginCertificate ?? existing.loginCertificate)
          ? { loginCertificate: candidate.loginCertificate ?? existing.loginCertificate }
          : {}),
        ...((candidate.loginServername ?? existing.loginServername)
          ? { loginServername: candidate.loginServername ?? existing.loginServername }
          : {}),
        ...((candidate.updatedAt ?? existing.updatedAt)
          ? { updatedAt: candidate.updatedAt ?? existing.updatedAt }
          : {}),
      });
    }
  }
  return [...byKey.values()];
}

function parseKnownCentersOrFail(raw: unknown, fail: (detail: string) => never): readonly FleetEdgeCenterCandidate[] {
  const normalized = normalizeFleetEdgeCenterCandidates(raw);
  if (normalized === null) fail("knownCenters must be an array of valid candidate center records");
  return normalized;
}

export function mergeFleetEdgeKnownCenters(
  existing: readonly FleetEdgeCenterCandidate[] | undefined,
  incoming: readonly FleetEdgeCenterCandidate[] | undefined,
): readonly FleetEdgeCenterCandidate[] | undefined {
  const normalizedIncoming = incoming ? normalizeFleetEdgeCenterCandidates(incoming) : [];
  const merged = normalizeFleetEdgeCenterCandidates([...(existing ?? []), ...(normalizedIncoming ?? [])]);
  return merged && merged.length > 0 ? merged : undefined;
}

export function buildCandidateTrustAnchors(
  existing: FleetEdgeTrustAnchors | undefined,
  candidates: readonly FleetEdgeCenterCandidate[] | undefined,
): FleetEdgeTrustAnchors | undefined {
  if (!candidates || candidates.length === 0) return existing;
  return mergeFleetEdgeTrustAnchors(existing, {
    spkiSha256: candidates.map((candidate) => candidate.spkiSha256),
  });
}

export function knownCentersEqual(
  left: readonly FleetEdgeCenterCandidate[] | undefined,
  right: readonly FleetEdgeCenterCandidate[] | undefined,
): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

export function removeFleetEdgeConfig(userRoot: string, repoId: string): void {
  for (const file of [
    fleetEdgeReplicaViewPath(userRoot, repoId),
    fleetEdgeConfigPath(userRoot, repoId),
    fleetEdgeCaPath(userRoot, repoId),
    fleetEdgePendingRepointPath(userRoot, repoId),
  ])
    if (existsSync(file)) removeFileDurably(file);
}
export function readFleetEdgePendingRepoint(userRoot: string, repoId: string): FleetEdgePendingRepoint | null {
  const file = fleetEdgePendingRepointPath(userRoot, repoId);
  if (!existsSync(file)) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_unreadable",
      `Pending repoint journal at ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  const fail = (detail: string): never => {
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      `Pending repoint journal at ${file} is invalid: ${detail}`,
    );
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("must be a JSON object");
  const row = value as Record<string, unknown>,
    text = (field: string): string | undefined =>
      typeof row[field] === "string" && (row[field] as string).length > 0 ? (row[field] as string) : undefined;
  if (row.schema !== "fleet-edge-repoint-pending/v1") fail("schema must be fleet-edge-repoint-pending/v1");
  for (const field of ["repoId", "nodeId", "host"]) if (!text(field)) fail(`${field} must be a non-empty string`);
  const port = Number(row.port),
    previousWriterEpoch = Number(row.previousWriterEpoch),
    targetWriterEpoch = Number(row.targetWriterEpoch),
    ledgerGeneration = Number(row.ledgerGeneration);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) fail("port must be an integer from 0 to 65535");
  if (typeof row.spkiSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(row.spkiSha256))
    fail("spkiSha256 must be a lowercase SHA-256 digest");
  if (!Number.isSafeInteger(previousWriterEpoch) || previousWriterEpoch < 1)
    fail("previousWriterEpoch must be a positive integer");
  if (!Number.isSafeInteger(targetWriterEpoch) || targetWriterEpoch <= previousWriterEpoch)
    fail("targetWriterEpoch must be greater than previousWriterEpoch");
  if (!Number.isSafeInteger(ledgerGeneration) || ledgerGeneration < 0)
    fail("ledgerGeneration must be a non-negative integer");
  return {
    repoId: text("repoId")!,
    nodeId: text("nodeId")!,
    host: text("host")!,
    port,
    spkiSha256: row.spkiSha256 as string,
    previousWriterEpoch,
    targetWriterEpoch,
    ledgerGeneration,
  };
}
export function writeFleetEdgePendingRepoint(userRoot: string, repoId: string, pending: FleetEdgePendingRepoint): void {
  writeFileDurably(
    fleetEdgePendingRepointPath(userRoot, repoId),
    `${JSON.stringify({ schema: "fleet-edge-repoint-pending/v1", ...pending }, null, 2)}\n`,
    0o600,
  );
}
export function removeFleetEdgePendingRepoint(userRoot: string, repoId: string): void {
  const file = fleetEdgePendingRepointPath(userRoot, repoId);
  if (existsSync(file)) removeFileDurably(file);
}
export function writeFleetEdgePinnedCaCert(
  userRoot: string,
  repoId: string,
  spkiSha256: string,
  chainPem: string,
): string {
  const filePath = path.join(fleetEdgeConfigDir(userRoot, repoId), `pinned-center-${spkiSha256.slice(0, 16)}.pem`);
  writeFileDurably(filePath, chainPem, 0o600);
  return filePath;
}
export function removeFleetEdgePinnedCaCert(filePath: string): void {
  if (existsSync(filePath)) removeFileDurably(filePath);
}
function canonicalComparePath(target: string): string {
  const resolved = path.resolve(target),
    canonical = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}
export function resolveFleetEdgeRepoIdForRoot(userRoot: string, rootDir: string): string | null {
  const target = canonicalComparePath(rootDir),
    matches = readDaemonRegistry({ userRoot }).repos.filter(
      (repo) =>
        repo.mode === "remote-edge" &&
        repo.canonicalRoot !== null &&
        canonicalComparePath(repo.canonicalRoot) === target,
    ),
    preferred = matches.find((repo) => repo.state === "enabled") ?? matches[0];
  return preferred?.repoId ?? null;
}
export function readFleetEdgeConfigForRoot(userRoot: string, rootDir: string): FleetEdgeConfig | null {
  const repoId = resolveFleetEdgeRepoIdForRoot(userRoot, rootDir);
  return repoId === null ? null : readFleetEdgeConfig(userRoot, repoId, rootDir);
}
export function hasAnyFleetEdgeConfig(userRoot: string): boolean {
  const edgeRoot = path.join(path.resolve(userRoot), "fleet", "edge");
  return (
    existsSync(edgeRoot) &&
    readdirSync(edgeRoot, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        existsSync(path.join(edgeRoot, entry.name, "fleet-edge.json")),
    )
  );
}
