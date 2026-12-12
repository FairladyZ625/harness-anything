import { hash, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkServerIdentity, connect as tlsConnect, type DetailedPeerCertificate, type TLSSocket } from "node:tls";
import { consumeKnownError } from "@harness-anything/kernel";
import {
  evaluateEdgeAutoRepointTarget,
  normalizeSpkiSha256,
} from "@harness-anything/kernel/internal/domain/center-switchover.ts";
import { openSqliteEventStore, type CenterMovedDetails } from "@harness-anything/storage";
import { readReplicaGeneration, replicaObjectRoots } from "../fleet-sync/fleet/replica-generation.ts";
import { recordReplicaHealth, replicaFailure } from "../fleet-sync/fleet/replica-health.ts";
import {
  FleetEdgeConfigError,
  fleetEdgeConfigDir,
  readFleetEdgeConfig,
  readFleetEdgePendingRepoint,
  removeFleetEdgePinnedCaCert,
  writeFleetEdgePinnedCaCert,
  type FleetEdgeCenterCandidate,
  type FleetEdgeConfig,
} from "./client/fleet-edge-config.ts";
import {
  repointFleetEdgeMirrorFenced,
  type FleetEdgeRepointStreamHooks,
  type FleetEdgeSyncConfigFence,
} from "./fleet-center-admission.ts";
import { FLEET_SESSION_CAPABILITY } from "./fleet/command-protocol.ts";
import { FleetRemoteError, readFleetRepositoryMetadataClient } from "./fleet/peer.ts";
import { failFleetReplicaSync, handoffFleetReplicaSync } from "./fleet/replica-sync.ts";
import { requestFleetReplicaToken } from "./fleet/replica-token.ts";
import type { DaemonLifecycleRecorder } from "./lifecycle-log.ts";
import { tlsPeerIdentityOptions } from "./tls-ca-certificate.ts";

const DETERMINISTIC_AUTO_REPOINT_REFUSAL_CODES = new Set([
  "center_moved_repo_mismatch",
  "center_moved_invalid_target",
  "center_moved_epoch_not_advanced",
  "center_moved_no_trust_anchors",
  "center_moved_untrusted_target",
  "lineage_tip_mismatch",
  "lineage_generation_mismatch",
  "writer_epoch_not_advanced",
  "replication_sequence_behind",
  "replication_resume_unavailable",
  "authorization_denied",
  "authentication_failed",
  "pin_mismatch",
  "fleet_edge_config_invalid",
  "writer_epoch_unknown",
  "replica_unavailable",
  "invalid_field",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export function isDeterministicAutoRepointRefusal(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : null;
  return code !== null && DETERMINISTIC_AUTO_REPOINT_REFUSAL_CODES.has(code);
}

export interface AutoRepointOnCenterMovedInput {
  readonly userRoot: string;
  readonly workspaceRoot: string;
  readonly repoId: string;
  readonly centerMoved: CenterMovedDetails;
  readonly repointStream?: FleetEdgeRepointStreamHooks;
  readonly readAccessToken?: () => Promise<string | undefined>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AutoRepointOnCenterMovedResult {
  readonly matchedTrustAnchorKind: "ca_path" | "spki_pin";
  readonly receipt: Record<string, unknown>;
}

function findMatchingKnownCenter(
  knownCenters: readonly FleetEdgeCenterCandidate[] | undefined,
  targetUrl: string,
  normalizedSpkiSha256: string,
): FleetEdgeCenterCandidate | undefined {
  if (!knownCenters || knownCenters.length === 0) return undefined;
  const targetOrigin = URL.canParse(targetUrl) ? new URL(targetUrl).origin : targetUrl;
  return (
    knownCenters.find(
      (candidate) => candidate.externalUrl === targetOrigin && candidate.spkiSha256 === normalizedSpkiSha256,
    ) ?? knownCenters.find((candidate) => candidate.externalUrl === targetOrigin)
  );
}

/**
 * Controlled CENTER_MOVED auto-repoint inside an already-acquired `withReplicaSyncFence(repoId)`.
 * Enforces dec_AAEC26DBB6F23BDF80876ABB2C CH4/RJ3:
 * - Pre-provisioned local `trustAnchors` (`caPaths` / `spkiSha256`) are the sole trust root.
 * - `CENTER_MOVED.spkiSha256` is NEVER trusted on its own.
 * - Auto-repoint strictly forbids silent basebackup (`allowBasebackup: false`).
 * - Any refusal leaves `fleet-edge.json` byte-for-byte unchanged and cleans up staged files.
 */
export async function autoRepointFleetEdgeOnCenterMovedInsideFence(
  input: AutoRepointOnCenterMovedInput,
): Promise<AutoRepointOnCenterMovedResult> {
  const config = readFleetEdgeConfig(input.userRoot, input.repoId);
  if (!config || config.repoId !== input.repoId)
    throw new FleetEdgeConfigError(
      "fleet_edge_config_invalid",
      "A matching fleet-edge.json is required before auto-repoint.",
    );
  const viewRoot = path.isAbsolute(config.viewRoot)
      ? config.viewRoot
      : path.resolve(input.workspaceRoot, config.viewRoot),
    viewDir = path.join(viewRoot, "repos", input.repoId, "views", config.nodeId),
    generation = readReplicaGeneration(viewDir);
  if (!generation)
    throw new FleetEdgeConfigError(
      "replica_unavailable",
      "The edge has no durable replica cut for controlled auto-repoint.",
    );
  const ledger = openSqliteEventStore({
    databasePath: generation.ledgerPath,
    repoId: input.repoId,
    generation: generation.metadata.ledgerGeneration,
    readOnly: true,
    contentObjectRoot: replicaObjectRoots(generation)[0],
  });
  let ledgerEpoch: number;
  try {
    ledgerEpoch = ledger.writerFence()?.epoch ?? 0;
  } finally {
    ledger.close();
  }
  const configWriterEpoch = config.writerEpoch ?? 0,
    localWriterEpoch = Math.max(configWriterEpoch, ledgerEpoch);
  if (localWriterEpoch === 0)
    throw new FleetEdgeConfigError(
      "writer_epoch_unknown",
      "The edge has no recorded writer epoch. Sync or repoint manually.",
    );
  const persistedPending = readFleetEdgePendingRepoint(input.userRoot, input.repoId),
    pendingRepointTarget =
      persistedPending !== null &&
      persistedPending.repoId === config.repoId &&
      persistedPending.nodeId === config.nodeId &&
      persistedPending.ledgerGeneration === generation.metadata.ledgerGeneration &&
      configWriterEpoch < persistedPending.targetWriterEpoch &&
      ledgerEpoch === persistedPending.targetWriterEpoch
        ? {
            host: persistedPending.host,
            port: persistedPending.port,
            spkiSha256: persistedPending.spkiSha256,
            previousWriterEpoch: persistedPending.previousWriterEpoch,
            targetWriterEpoch: persistedPending.targetWriterEpoch,
          }
        : null;

  const routing = {
    repoId: input.repoId,
    newExternalUrl: input.centerMoved.newExternalUrl,
    newLoginUrl: input.centerMoved.newLoginUrl,
    newEpoch: input.centerMoved.newEpoch,
    spkiSha256: input.centerMoved.spkiSha256,
  };
  const precheck = evaluateEdgeAutoRepointTarget({
    expectedRepoId: input.repoId,
    localWriterEpoch,
    trustAnchors: config.trustAnchors,
    centerMoved: routing,
    pendingRepointTarget,
  });
  if (!precheck.ok) throw new FleetEdgeConfigError(precheck.code, precheck.detail);

  const edgeDir = fleetEdgeConfigDir(input.userRoot, input.repoId),
    timeoutMs = input.timeoutMs ?? 15_000,
    matchedCandidate = findMatchingKnownCenter(
      config.knownCenters,
      input.centerMoved.newExternalUrl,
      precheck.normalizedTargetSpkiSha256,
    ),
    targetServername = matchedCandidate?.servername,
    probe = await probeTargetAgainstLocalTrustAnchors({
      host: precheck.targetHost,
      port: precheck.targetPort,
      ...(targetServername ? { servername: targetServername } : {}),
      caPaths: config.trustAnchors?.caPaths ?? [],
      edgeDir,
      timeoutMs,
      signal: input.signal,
    });

  const verdict = evaluateEdgeAutoRepointTarget({
    expectedRepoId: input.repoId,
    localWriterEpoch,
    trustAnchors: config.trustAnchors,
    centerMoved: routing,
    pendingRepointTarget,
    tlsEvidence: {
      verifiedByCaPath: probe.verifiedByCaPath,
      observedPeerSpkiSha256: probe.observedPeerSpkiSha256,
    },
  });
  if (!verdict.ok) throw new FleetEdgeConfigError(verdict.code, verdict.detail);

  let stagedPinnedCaPath: string | null = null,
    effectiveCaPath: string,
    spkiPinOnly = false;
  if (verdict.matchedTrustAnchorKind === "ca_path" && probe.resolvedVerifiedCaPath !== null) {
    effectiveCaPath = probe.resolvedVerifiedCaPath;
  } else if (probe.resolvedVerifiedCaPath !== null) {
    effectiveCaPath = probe.resolvedVerifiedCaPath;
  } else {
    if (!probe.peerCertificateChainPem)
      throw new FleetEdgeConfigError(
        "center_moved_untrusted_target",
        "Auto-repoint refused: target presented no certificate material matching the pre-provisioned SPKI pin.",
      );
    const previousResolvedCaPath = path.isAbsolute(config.caPath)
      ? path.resolve(config.caPath)
      : path.resolve(edgeDir, config.caPath);
    const candidatePinnedPath = writeFleetEdgePinnedCaCert(
      input.userRoot,
      input.repoId,
      verdict.normalizedTargetSpkiSha256,
      probe.peerCertificateChainPem,
    );
    if (path.resolve(candidatePinnedPath) !== previousResolvedCaPath) stagedPinnedCaPath = candidatePinnedPath;
    effectiveCaPath = candidatePinnedPath;
    spkiPinOnly = true;
  }

  try {
    const receipt = await repointFleetEdgeMirrorFenced(
      {
        userRoot: input.userRoot,
        workspaceRoot: input.workspaceRoot,
        payload: {
          host: verdict.targetHost,
          port: verdict.targetPort,
          caPath: effectiveCaPath,
          servername: targetServername ?? verdict.targetHost,
          spkiSha256: verdict.normalizedTargetSpkiSha256,
          spkiPinOnly,
          nodeId: config.nodeId,
          credential: config.credential,
          repoId: input.repoId,
          timeoutMs: input.timeoutMs ?? 30_000,
          allowBasebackup: false,
        },
      },
      input.readAccessToken,
      input.repointStream,
      input.signal,
    );
    return {
      matchedTrustAnchorKind: verdict.matchedTrustAnchorKind,
      receipt,
    };
  } catch (error) {
    // Only remove a newly staged PEM that is NOT referenced by the intact previous fleet-edge.json.
    if (stagedPinnedCaPath !== null) removeFleetEdgePinnedCaCert(stagedPinnedCaPath);
    throw error;
  }
}

interface TlsTrustAnchorProbeResult {
  readonly verifiedByCaPath: string | null;
  readonly resolvedVerifiedCaPath: string | null;
  readonly observedPeerSpkiSha256: string | null;
  readonly peerCertificateChainPem: string | null;
}

async function probeTargetAgainstLocalTrustAnchors(input: {
  readonly host: string;
  readonly port: number;
  readonly servername?: string;
  readonly caPaths: readonly string[];
  readonly edgeDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<TlsTrustAnchorProbeResult> {
  for (const configuredCaPath of input.caPaths) {
    const resolvedCaPath = path.isAbsolute(configuredCaPath)
      ? configuredCaPath
      : path.resolve(input.edgeDir, configuredCaPath);
    if (!existsSync(resolvedCaPath)) continue;
    const verified = await connectTlsProbe({
      host: input.host,
      port: input.port,
      ...(input.servername ? { servername: input.servername } : {}),
      ca: readFileSync(resolvedCaPath),
      rejectUnauthorized: true,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    if (verified.ok) {
      return {
        verifiedByCaPath: configuredCaPath,
        resolvedVerifiedCaPath: resolvedCaPath,
        observedPeerSpkiSha256: verified.spkiSha256,
        peerCertificateChainPem: verified.chainPem,
      };
    }
    if (isTransientNetworkProbeError(verified.error)) throw verified.error;
  }
  const observed = await connectTlsProbe({
    host: input.host,
    port: input.port,
    ...(input.servername ? { servername: input.servername } : {}),
    rejectUnauthorized: false,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
  if (!observed.ok) throw observed.error;
  return {
    verifiedByCaPath: null,
    resolvedVerifiedCaPath: null,
    observedPeerSpkiSha256: observed.spkiSha256,
    peerCertificateChainPem: observed.chainPem,
  };
}

function isTransientNetworkProbeError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : null;
  return (
    code !== null &&
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ABORT_ERR"].includes(code)
  );
}

function extractPeerChainPem(peer: DetailedPeerCertificate): {
  readonly spkiSha256: string | null;
  readonly chainPem: string | null;
} {
  if (!peer.raw) return { spkiSha256: null, chainPem: null };
  const leaf = new X509Certificate(peer.raw),
    spkiSha256 = hash("sha256", leaf.publicKey.export({ type: "spki", format: "der" }), "hex"),
    pems: string[] = [leaf.toString()],
    seen = new Set<string>([peer.fingerprint256]);
  let current: DetailedPeerCertificate | undefined = peer.issuerCertificate;
  while (current && current.raw && !seen.has(current.fingerprint256)) {
    seen.add(current.fingerprint256);
    pems.push(new X509Certificate(current.raw).toString());
    current = current.issuerCertificate;
  }
  return { spkiSha256, chainPem: `${pems.join("\n")}\n` };
}

type TlsProbeOutcome =
  | { readonly ok: true; readonly spkiSha256: string | null; readonly chainPem: string | null }
  | { readonly ok: false; readonly error: Error };

function connectTlsProbe(input: {
  readonly host: string;
  readonly port: number;
  readonly servername?: string;
  readonly ca?: Buffer;
  readonly rejectUnauthorized: boolean;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<TlsProbeOutcome> {
  if (input.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      error: input.signal.reason instanceof Error ? input.signal.reason : new Error("Auto-repoint TLS probe aborted."),
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const effectiveIdentityHost = input.servername ?? input.host;
    const socket: TLSSocket = tlsConnect({
      host: input.host,
      port: input.port,
      ...(input.ca ? { ca: input.ca } : {}),
      ...tlsPeerIdentityOptions(effectiveIdentityHost),
      rejectUnauthorized: input.rejectUnauthorized,
    });
    const finish = (outcome: TlsProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("error", onError);
      socket.removeListener("secureConnect", onSecureConnect);
      input.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(outcome);
    };
    const onError = (error: Error) => finish({ ok: false, error });
    const onAbort = () =>
      finish({
        ok: false,
        error:
          input.signal?.reason instanceof Error ? input.signal.reason : new Error("Auto-repoint TLS probe aborted."),
      });
    const onSecureConnect = () => {
      const peer = socket.getPeerCertificate(true);
      if (!input.rejectUnauthorized && peer.raw) {
        const leaf = new X509Certificate(peer.raw),
          now = Date.now(),
          validFrom = Date.parse(leaf.validFrom),
          validTo = Date.parse(leaf.validTo);
        if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
          finish({
            ok: false,
            error: new FleetEdgeConfigError("CERT_HAS_EXPIRED", "Target center certificate is expired or not valid."),
          });
          return;
        }
        const identityError = checkServerIdentity(effectiveIdentityHost.replace(/^\[|\]$/gu, ""), peer);
        if (identityError) {
          finish({ ok: false, error: identityError });
          return;
        }
      }
      const extracted = extractPeerChainPem(peer);
      finish({ ok: true, spkiSha256: extracted.spkiSha256, chainPem: extracted.chainPem });
    };
    const timer = setTimeout(
      () => {
        finish({
          ok: false,
          error: new FleetEdgeConfigError(
            "ETIMEDOUT",
            `Auto-repoint TLS probe to ${input.host}:${String(input.port)} timed out.`,
          ),
        });
      },
      Math.max(1, input.timeoutMs),
    );
    timer.unref?.();
    socket.once("error", onError);
    socket.once("secureConnect", onSecureConnect);
    input.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Probes locally cached, trusted Center candidates when the currently configured Center is
 * unreachable (stopped, tunnel dropped, or replaced without a live `CENTER_MOVED` responder).
 * Security & lineage invariants match `autoRepointFleetEdgeOnCenterMovedInsideFence`:
 * - Only candidates trusted via pre-provisioned `trustAnchors` are probed.
 * - Requires `writerEpoch > localWriterEpoch` AND `lineage.resumeAvailable === true` (no silent basebackup).
 */
export async function discoverAndRepointFromKnownCentersInsideFence(input: {
  readonly userRoot: string;
  readonly workspaceRoot: string;
  readonly repoId: string;
  readonly repointStream?: FleetEdgeRepointStreamHooks;
  readonly readAccessToken?: () => Promise<string | undefined>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly repointed: true; readonly result: AutoRepointOnCenterMovedResult }
  | { readonly repointed: false; readonly reason: string }
> {
  const config = readFleetEdgeConfig(input.userRoot, input.repoId);
  if (!config || config.repoId !== input.repoId) {
    return { repointed: false, reason: "fleet_edge_config_invalid" };
  }
  const candidates = config.knownCenters ?? [];
  if (candidates.length === 0) {
    return { repointed: false, reason: "no_known_centers" };
  }
  const viewRoot = path.isAbsolute(config.viewRoot)
      ? config.viewRoot
      : path.resolve(input.workspaceRoot, config.viewRoot),
    viewDir = path.join(viewRoot, "repos", input.repoId, "views", config.nodeId),
    replicaGen = readReplicaGeneration(viewDir),
    resumePosition = replicaGen?.metadata.position,
    currentEpoch = config.writerEpoch ?? 0,
    edgeDir = fleetEdgeConfigDir(input.userRoot, input.repoId),
    probeTimeoutMs = input.timeoutMs ?? 5_000,
    currentHostNormalized = config.host.replace(/^\[|\]$/gu, "");
  let lastCandidateReason: string | null = null;

  for (const candidate of candidates) {
    if (input.signal?.aborted) break;
    if (!URL.canParse(candidate.externalUrl)) {
      lastCandidateReason = "candidate_invalid_url";
      continue;
    }
    const parsed = new URL(candidate.externalUrl),
      candidateHost = parsed.hostname.replace(/^\[|\]$/gu, ""),
      candidatePort = parsed.port ? Number(parsed.port) : 443;
    if (candidateHost === currentHostNormalized && candidatePort === config.port) continue;
    const normalizedCandidateSpki = normalizeSpkiSha256(candidate.spkiSha256);
    if (!normalizedCandidateSpki) {
      lastCandidateReason = "candidate_invalid_spki";
      continue;
    }

    const syntheticMoved = {
      repoId: input.repoId,
      newExternalUrl: candidate.externalUrl,
      newLoginUrl: candidate.loginUrl ?? config.loginUrl ?? candidate.externalUrl,
      newEpoch: Math.max(2, currentEpoch + 1),
      spkiSha256: normalizedCandidateSpki,
    };
    const precheck = evaluateEdgeAutoRepointTarget({
      expectedRepoId: input.repoId,
      localWriterEpoch: Math.max(1, currentEpoch),
      trustAnchors: config.trustAnchors,
      centerMoved: syntheticMoved,
    });
    if (!precheck.ok) {
      lastCandidateReason = `precheck:${precheck.code}`;
      continue;
    }

    let probe: TlsTrustAnchorProbeResult;
    try {
      probe = await probeTargetAgainstLocalTrustAnchors({
        host: candidateHost,
        port: candidatePort,
        ...(candidate.servername ? { servername: candidate.servername } : {}),
        caPaths: config.trustAnchors?.caPaths ?? [],
        edgeDir,
        timeoutMs: probeTimeoutMs,
        signal: input.signal,
      });
    } catch (error) {
      lastCandidateReason = `probe:${error instanceof Error ? error.message : String(error)}`;
      consumeKnownError(error);
      continue;
    }

    const verdict = evaluateEdgeAutoRepointTarget({
      expectedRepoId: input.repoId,
      localWriterEpoch: Math.max(1, currentEpoch),
      trustAnchors: config.trustAnchors,
      centerMoved: syntheticMoved,
      tlsEvidence: {
        verifiedByCaPath: probe.verifiedByCaPath,
        observedPeerSpkiSha256: probe.observedPeerSpkiSha256,
      },
    });
    if (!verdict.ok) {
      lastCandidateReason = `verdict:${verdict.code}`;
      continue;
    }

    let caMaterial: Buffer;
    let spkiPinOnly = false;
    if (verdict.matchedTrustAnchorKind === "ca_path" && probe.resolvedVerifiedCaPath !== null) {
      caMaterial = readFileSync(probe.resolvedVerifiedCaPath);
    } else if (probe.resolvedVerifiedCaPath !== null) {
      caMaterial = readFileSync(probe.resolvedVerifiedCaPath);
    } else if (probe.peerCertificateChainPem) {
      caMaterial = Buffer.from(probe.peerCertificateChainPem, "utf8");
      spkiPinOnly = true;
    } else {
      lastCandidateReason = "no_peer_cert_material";
      continue;
    }

    const metadataOptions = {
      hostname: candidateHost,
      port: candidatePort,
      ca: caMaterial,
      servername: candidate.servername ?? candidateHost,
      spkiSha256: verdict.normalizedTargetSpkiSha256,
      ...(spkiPinOnly ? { spkiPinOnly: true as const } : {}),
      nodeId: config.nodeId,
      credential: config.credential,
      repoId: input.repoId,
      sessionCapabilities: [FLEET_SESSION_CAPABILITY.extendedLoginAuthority],
      actionKind: "repository-read" as const,
      ...(resumePosition ? { resumePosition } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs: probeTimeoutMs,
    };

    let cachedAccessToken: string | undefined;
    if (input.readAccessToken) {
      try {
        cachedAccessToken = await input.readAccessToken();
      } catch (tokenError) {
        consumeKnownError(tokenError);
      }
    }
    let head: Awaited<ReturnType<typeof readFleetRepositoryMetadataClient>>;
    const readWithRepointToken = (fallbackError: unknown) =>
      readFleetRepositoryMetadataClient({
        ...metadataOptions,
        readRepointToken: async (authority) => {
          if (!authority) throw fallbackError;
          return requestFleetReplicaToken({
            ...authority,
            nodeId: config.nodeId,
            credential: config.credential,
            ca:
              authority.certificate ??
              candidate.loginCertificate ??
              config.loginCertificate ??
              caMaterial.toString("utf8"),
            ...(authority.servername
              ? { servername: authority.servername }
              : candidate.loginServername
                ? { servername: candidate.loginServername }
                : {}),
          });
        },
      });
    try {
      if (cachedAccessToken !== undefined) {
        head = await readFleetRepositoryMetadataClient({
          ...metadataOptions,
          readAccessToken: async (rejectedAccessToken?: string) =>
            rejectedAccessToken !== undefined ? undefined : cachedAccessToken,
        }).catch((error: unknown) => {
          if (
            !(error instanceof FleetRemoteError) ||
            (error.code !== "authentication_required" && error.code !== "human_confirmation_required")
          ) {
            throw error;
          }
          return readWithRepointToken(error);
        });
      } else {
        head = await readWithRepointToken(
          new FleetEdgeConfigError("authentication_required", "Authentication required."),
        );
      }
    } catch (error) {
      if (error instanceof FleetRemoteError && error.code === "CENTER_MOVED" && error.centerMoved) {
        const { readAccessToken: _droppedToken, ...repointInput } = input;
        const chained = await autoRepointFleetEdgeOnCenterMovedInsideFence({
          ...repointInput,
          centerMoved: error.centerMoved,
        });
        return { repointed: true, result: chained };
      }
      lastCandidateReason = `metadata:${error instanceof Error ? error.message : String(error)}`;
      consumeKnownError(error);
      continue;
    }

    if (head.writerEpoch <= currentEpoch) {
      lastCandidateReason = `epoch_not_advanced:${head.writerEpoch}<=${currentEpoch}`;
      continue;
    }
    if (resumePosition && head.lineage && !head.lineage.resumeAvailable) {
      throw new FleetEdgeConfigError(
        "replication_resume_unavailable",
        "The discovered center cannot resume this replica sequence without a basebackup; automatic repoint refused.",
      );
    }

    const { readAccessToken: _droppedToken, ...repointInput } = input;
    const result = await autoRepointFleetEdgeOnCenterMovedInsideFence({
      ...repointInput,
      centerMoved: {
        newExternalUrl: candidate.externalUrl,
        newLoginUrl: head.loginAuthority?.url ?? candidate.loginUrl ?? config.loginUrl ?? candidate.externalUrl,
        newEpoch: head.writerEpoch,
        spkiSha256: verdict.normalizedTargetSpkiSha256,
      },
    });
    return { repointed: true, result };
  }

  return { repointed: false, reason: lastCandidateReason ?? "no_reachable_promoted_candidate" };
}

export interface FleetCenterRecoveryHooks {
  readonly onCenterMoved: (repoId: string, centerMoved: CenterMovedDetails) => Promise<boolean>;
  readonly onCenterUnreachable: (repoId: string, error: unknown) => Promise<boolean>;
}

export type FleetCenterRecoveryRequest =
  | { readonly kind: "center-moved"; readonly repoId: string; readonly centerMoved: CenterMovedDetails }
  | { readonly kind: "unreachable"; readonly repoId: string; readonly error: unknown };

interface PendingFleetCenterRecovery {
  readonly request: FleetCenterRecoveryRequest;
  readonly resolve: (recovered: boolean) => void;
  readonly reject: (error: unknown) => void;
}

const recoveryChannelsByUserRoot = new Map<string, EventEmitter | undefined>();

/** Registers host-owned edge recovery listeners for forwarded requests over a decoupled event channel. */
export function registerFleetCenterRecoveryHooks(userRoot: string, hooks: FleetCenterRecoveryHooks): () => void {
  const key = path.resolve(userRoot),
    channel = new EventEmitter();
  channel.on("recover", (pending: PendingFleetCenterRecovery) => {
    const task =
      pending.request.kind === "center-moved"
        ? hooks.onCenterMoved(pending.request.repoId, pending.request.centerMoved)
        : hooks.onCenterUnreachable(pending.request.repoId, pending.request.error);
    void Promise.resolve(task).then(pending.resolve, pending.reject);
  });
  recoveryChannelsByUserRoot.set(key, channel);
  return () => {
    if (recoveryChannelsByUserRoot.get(key) === channel) recoveryChannelsByUserRoot.set(key, undefined);
  };
}

/** Returns whether an open daemon host is registered to recover center endpoints for a user root. */
export function hasFleetCenterRecoveryHooks(userRoot: string): boolean {
  return recoveryChannelsByUserRoot.get(path.resolve(userRoot)) !== undefined;
}

/** Dispatches a forwarded center-recovery request to the active daemon host channel for a user root. */
export function requestFleetCenterRecovery(
  userRoot: string | undefined,
  request: FleetCenterRecoveryRequest,
): Promise<boolean> {
  if (!userRoot) return Promise.resolve(false);
  const channel = recoveryChannelsByUserRoot.get(path.resolve(userRoot));
  if (!channel) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    channel.emit("recover", { request, resolve, reject } satisfies PendingFleetCenterRecovery);
  });
}

/**
 * Host-owned coordinator for resident edge `CENTER_MOVED` auto-repoint and candidate rediscovery.
 * Serializes every attempt through `withReplicaSyncFence(repoId)`, latches deterministic refusals
 * so the stream does not spin-reconnect against a retired center, and drains in-flight work on close.
 */
export function createFleetEdgeAutoRepointCoordinator(input: {
  readonly userRoot: string;
  readonly closeSignal: AbortSignal;
  readonly isClosing: () => boolean;
  readonly withReplicaSyncFence: <T>(
    repoId: string,
    operation: () => Promise<T>,
    options?: { readonly handoffReplicaSync?: () => void },
  ) => Promise<T>;
  readonly repointStreamHooks: (repoId: string) => FleetEdgeRepointStreamHooks;
  readonly startReplicaSyncs: (admittedRepoId?: string) => void;
  readonly refreshEdgeReplicaStatus: (repoId: string) => void;
  readonly onRepointCommitted?: (repoId: string) => void;
  readonly recordLifecycle?: DaemonLifecycleRecorder;
  readonly candidateDiscoveryCooldownMs?: number;
}) {
  const inFlight = new Set<Promise<unknown>>(),
    activeByRepo = new Map<string, Promise<boolean> | undefined>(),
    activeAbortsByRepo = new Map<string, Set<AbortController>>(),
    preemptDepthByRepo = new Map<string, number>(),
    latched = new Map<string, string>(),
    retryTimers = new Map<string, ReturnType<typeof setTimeout>>(),
    lastDiscoveryAttemptAt = new Map<string, number>(),
    discoveryCooldownMs = input.candidateDiscoveryCooldownMs ?? 2_000,
    handedOffTargets = new Map<
      string,
      { readonly viewRoot: string; readonly repoId: string; readonly nodeId: string }
    >();

  const clearRetryTimer = (repoId: string): void => {
    const timer = retryTimers.get(repoId);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(repoId);
    }
  };

  const isPreempted = (repoId: string): boolean => (preemptDepthByRepo.get(repoId) ?? 0) > 0;

  const trackAttemptAbort = (repoId: string, controller: AbortController): (() => void) => {
    let active = activeAbortsByRepo.get(repoId);
    if (!active) {
      active = new Set();
      activeAbortsByRepo.set(repoId, active);
    }
    active.add(controller);
    return () => {
      active.delete(controller);
      if (active.size === 0 && activeAbortsByRepo.get(repoId) === active) activeAbortsByRepo.delete(repoId);
    };
  };

  const clearHandedOff = (repoId: string): void => {
    handedOffTargets.delete(repoId);
  };

  const failHandedOff = (repoId: string, error: unknown): void => {
    const target = handedOffTargets.get(repoId);
    if (!target) return;
    handedOffTargets.delete(repoId);
    failFleetReplicaSync(target, error instanceof Error ? error : new Error(String(error)));
  };

  const triggerFromReplicaStream = (params: {
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
    readonly viewRoot: string;
    readonly connectionKey: string;
    readonly centerMoved: CenterMovedDetails;
    readonly readAccessToken?: () => Promise<string | undefined>;
  }): Promise<boolean> => {
    const viewDir = path.join(params.viewRoot, "repos", params.repoId, "views", params.nodeId),
      handoffTarget = {
        viewRoot: params.viewRoot,
        repoId: params.repoId,
        nodeId: params.nodeId,
      };
    handedOffTargets.set(params.repoId, handoffTarget);
    if (input.isClosing() || input.closeSignal.aborted) {
      failHandedOff(params.repoId, new Error("Daemon host is closing."));
      return Promise.resolve(false);
    }
    if (isPreempted(params.repoId)) {
      failHandedOff(params.repoId, new Error("Auto-repoint preempted by explicit transition."));
      return Promise.resolve(false);
    }
    if (latched.get(params.repoId) === params.connectionKey) {
      failHandedOff(params.repoId, new Error("Auto-repoint is latched for this connection."));
      return Promise.resolve(false);
    }
    const prior = activeByRepo.get(params.repoId);
    clearRetryTimer(params.repoId);
    const attemptAbort = new AbortController(),
      untrackAbort = trackAttemptAbort(params.repoId, attemptAbort),
      attemptSignal = AbortSignal.any([input.closeSignal, attemptAbort.signal]);
    const task = Promise.resolve()
      .then(async () => {
        if (prior && (await prior)) {
          handedOffTargets.delete(params.repoId);
          return true;
        }
        if (input.isClosing() || input.closeSignal.aborted) {
          failHandedOff(params.repoId, new Error("Daemon host is closing."));
          return false;
        }
        if (attemptAbort.signal.aborted || isPreempted(params.repoId)) {
          failHandedOff(
            params.repoId,
            attemptAbort.signal.reason ?? new Error("Auto-repoint preempted by explicit transition."),
          );
          return false;
        }
        if (latched.get(params.repoId) === params.connectionKey) {
          failHandedOff(params.repoId, new Error("Auto-repoint is latched for this connection."));
          return false;
        }
        const attempt = await input.withReplicaSyncFence<
          { readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly preempted: boolean }
        >(
          params.repoId,
          async () => {
            try {
              await autoRepointFleetEdgeOnCenterMovedInsideFence({
                userRoot: input.userRoot,
                workspaceRoot: params.workspaceRoot,
                repoId: params.repoId,
                centerMoved: params.centerMoved,
                repointStream: input.repointStreamHooks(params.repoId),
                ...(params.readAccessToken ? { readAccessToken: params.readAccessToken } : {}),
                signal: attemptSignal,
              });
              handedOffTargets.delete(params.repoId);
              latched.delete(params.repoId);
              input.refreshEdgeReplicaStatus(params.repoId);
              input.onRepointCommitted?.(params.repoId);
              return { ok: true };
            } catch (error) {
              if (attemptAbort.signal.aborted || isPreempted(params.repoId)) {
                return { ok: false, error, preempted: true };
              }
              // Latch before withReplicaSyncFence's finally calls startReplicaSyncs() so a refusal
              // does not immediately reopen a stream to the retired center and clobber replica-health.json.
              latched.set(params.repoId, params.connectionKey);
              return { ok: false, error, preempted: false };
            }
          },
          {
            handoffReplicaSync: () => {
              handedOffTargets.set(params.repoId, handoffTarget);
              handoffFleetReplicaSync(handoffTarget);
            },
          },
        );
        if (attempt.ok) return true;
        const { error } = attempt;
        if (input.isClosing() || input.closeSignal.aborted) {
          failHandedOff(params.repoId, error);
          return false;
        }
        if (attempt.preempted || attemptAbort.signal.aborted || isPreempted(params.repoId)) {
          failHandedOff(params.repoId, error);
          return false;
        }
        if (isDeterministicAutoRepointRefusal(error)) {
          const failure = replicaFailure(error, "center_moved_untrusted_target");
          recordReplicaHealth(viewDir, { syncFailure: failure, syncProgress: null });
          failHandedOff(params.repoId, error);
          input.refreshEdgeReplicaStatus(params.repoId);
          input.recordLifecycle?.({
            event: "replica_sync_failed",
            repoId: params.repoId,
            code: failure.code,
            error: failure.message,
          });
          return false;
        }
        const failure = replicaFailure(error, "replica_sync_failed");
        recordReplicaHealth(viewDir, { syncFailure: failure, syncProgress: null });
        input.refreshEdgeReplicaStatus(params.repoId);
        input.recordLifecycle?.({
          event: "replica_sync_failed",
          repoId: params.repoId,
          code: failure.code,
          error: failure.message,
        });
        if (!input.isClosing() && !input.closeSignal.aborted) {
          const timer = setTimeout(() => {
            retryTimers.delete(params.repoId);
            if (latched.get(params.repoId) === params.connectionKey) latched.delete(params.repoId);
            if (!input.isClosing() && !input.closeSignal.aborted) input.startReplicaSyncs();
          }, 250);
          timer.unref?.();
          retryTimers.set(params.repoId, timer);
        }
        return false;
      })
      .catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "repoint_in_progress") {
          clearHandedOff(params.repoId);
          return false;
        }
        failHandedOff(params.repoId, error);
        if (
          input.isClosing() ||
          input.closeSignal.aborted ||
          attemptAbort.signal.aborted ||
          isPreempted(params.repoId)
        ) {
          return false;
        }
        input.recordLifecycle?.({
          event: "replica_sync_failed",
          repoId: params.repoId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
    inFlight.add(task);
    activeByRepo.set(params.repoId, task);
    return task.finally(() => {
      untrackAbort();
      inFlight.delete(task);
      if (activeByRepo.get(params.repoId) === task) activeByRepo.set(params.repoId, undefined);
    });
  };

  const triggerCandidateDiscovery = async (params: {
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
    readonly viewRoot: string;
    readonly readAccessToken?: () => Promise<string | undefined>;
    readonly ignoreCooldown?: boolean;
  }): Promise<boolean> => {
    if (input.isClosing() || input.closeSignal.aborted || isPreempted(params.repoId)) return false;
    const existing = activeByRepo.get(params.repoId);
    if (existing) {
      const recovered = await existing;
      if (recovered || !params.ignoreCooldown || isPreempted(params.repoId)) return recovered;
    }
    const config = readFleetEdgeConfig(input.userRoot, params.repoId);
    if (!config || config.repoId !== params.repoId || !config.knownCenters?.length) return false;
    const nowMs = Date.now(),
      lastAt = lastDiscoveryAttemptAt.get(params.repoId) ?? 0;
    if (!params.ignoreCooldown && nowMs - lastAt < discoveryCooldownMs) return false;
    lastDiscoveryAttemptAt.set(params.repoId, nowMs);

    const viewDir = path.join(params.viewRoot, "repos", params.repoId, "views", params.nodeId),
      attemptAbort = new AbortController(),
      untrackAbort = trackAttemptAbort(params.repoId, attemptAbort),
      attemptSignal = AbortSignal.any([input.closeSignal, attemptAbort.signal]);
    const task = Promise.resolve()
      .then(async () => {
        if (
          input.isClosing() ||
          input.closeSignal.aborted ||
          attemptAbort.signal.aborted ||
          isPreempted(params.repoId)
        ) {
          return false;
        }
        const handoffTarget = { viewRoot: params.viewRoot, repoId: params.repoId, nodeId: params.nodeId };
        const result = await input.withReplicaSyncFence(
          params.repoId,
          async () => {
            try {
              const outcome = await discoverAndRepointFromKnownCentersInsideFence({
                userRoot: input.userRoot,
                workspaceRoot: params.workspaceRoot,
                repoId: params.repoId,
                repointStream: input.repointStreamHooks(params.repoId),
                ...(params.readAccessToken ? { readAccessToken: params.readAccessToken } : {}),
                signal: attemptSignal,
              });
              return {
                outcome,
                preempted: attemptAbort.signal.aborted || isPreempted(params.repoId),
                error: undefined as unknown,
              };
            } catch (error) {
              if (attemptAbort.signal.aborted || isPreempted(params.repoId)) {
                return {
                  outcome: { repointed: false, reason: "preempted" } as const,
                  preempted: true,
                  error,
                };
              }
              throw error;
            }
          },
          {
            handoffReplicaSync: () => {
              handedOffTargets.set(params.repoId, handoffTarget);
              handoffFleetReplicaSync(handoffTarget);
            },
          },
        );
        if (result.preempted || attemptAbort.signal.aborted || isPreempted(params.repoId)) {
          failHandedOff(
            params.repoId,
            result.error ?? attemptAbort.signal.reason ?? new Error("Auto-repoint preempted by explicit transition."),
          );
          return false;
        }
        handedOffTargets.delete(params.repoId);
        const { outcome } = result;
        if (outcome.repointed) {
          latched.delete(params.repoId);
          clearRetryTimer(params.repoId);
          input.refreshEdgeReplicaStatus(params.repoId);
          input.onRepointCommitted?.(params.repoId);
          return true;
        }
        if (params.ignoreCooldown) {
          input.recordLifecycle?.({
            event: "replica_sync_failed",
            repoId: params.repoId,
            code: "candidate_discovery_no_target",
            error: outcome.reason,
          });
        }
        return false;
      })
      .catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "repoint_in_progress") {
          clearHandedOff(params.repoId);
          return false;
        }
        if (
          input.isClosing() ||
          input.closeSignal.aborted ||
          attemptAbort.signal.aborted ||
          isPreempted(params.repoId)
        ) {
          failHandedOff(params.repoId, error);
          return false;
        }
        if (isDeterministicAutoRepointRefusal(error)) {
          const failure = replicaFailure(error, "center_moved_untrusted_target");
          recordReplicaHealth(viewDir, { syncFailure: failure, syncProgress: null });
          failHandedOff(params.repoId, error);
          input.refreshEdgeReplicaStatus(params.repoId);
          input.recordLifecycle?.({
            event: "replica_sync_failed",
            repoId: params.repoId,
            code: failure.code,
            error: failure.message,
          });
        } else {
          const failure = replicaFailure(error, "replica_sync_failed");
          input.recordLifecycle?.({
            event: "replica_sync_failed",
            repoId: params.repoId,
            code: failure.code,
            error: failure.message,
          });
        }
        return false;
      });
    inFlight.add(task);
    activeByRepo.set(params.repoId, task);
    return task.finally(() => {
      untrackAbort();
      inFlight.delete(task);
      if (activeByRepo.get(params.repoId) === task) activeByRepo.set(params.repoId, undefined);
    });
  };

  return {
    triggerFromReplicaStream,
    triggerCandidateDiscovery,
    beginPreemption: async (repoId: string): Promise<() => void> => {
      preemptDepthByRepo.set(repoId, (preemptDepthByRepo.get(repoId) ?? 0) + 1);
      clearRetryTimer(repoId);
      const preemptionError = new FleetEdgeConfigError(
        "auto_repoint_preempted",
        "Auto-repoint preempted by explicit transition.",
      );
      const active = activeAbortsByRepo.get(repoId);
      if (active) {
        for (const controller of [...active]) controller.abort(preemptionError);
      }
      let finalized = false;
      const release = (): void => {
        if (finalized) return;
        finalized = true;
        const remaining = (preemptDepthByRepo.get(repoId) ?? 1) - 1;
        if (remaining <= 0) preemptDepthByRepo.delete(repoId);
        else preemptDepthByRepo.set(repoId, remaining);
      };
      try {
        while (activeByRepo.get(repoId)) {
          await activeByRepo.get(repoId);
        }
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
    isPreempted,
    onCenterMovedFor:
      (
        repoId: string,
        nodeId: string,
        workspaceRoot: string,
        viewRoot: string,
        connectionKey: string,
        readAccessToken?: () => Promise<string | undefined>,
      ) =>
      (centerMoved: CenterMovedDetails) => {
        void triggerFromReplicaStream({
          repoId,
          nodeId,
          workspaceRoot,
          viewRoot,
          connectionKey,
          centerMoved,
          readAccessToken,
        }).catch((error: unknown) => console.error("[replica-repoint]", error));
      },
    onCenterUnreachableFor:
      (
        repoId: string,
        nodeId: string,
        workspaceRoot: string,
        viewRoot: string,
        readAccessToken?: () => Promise<string | undefined>,
      ) =>
      () =>
        triggerCandidateDiscovery({ repoId, nodeId, workspaceRoot, viewRoot, readAccessToken }),
    isLatched: (repoId: string, connectionKey: string) => latched.get(repoId) === connectionKey,
    clearLatch: (repoId: string) => {
      latched.delete(repoId);
      clearRetryTimer(repoId);
    },
    close: async () => {
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      await Promise.allSettled([...inFlight]);
      for (const repoId of [...handedOffTargets.keys()]) {
        failHandedOff(repoId, new Error("Daemon host closed."));
      }
    },
  };
}

/**
 * Shared repo-level transition controls bridging staged repoint stream validation and
 * concurrent manual sync preflight/commit fencing (F-26862501 / F-26862502).
 */
export function createFleetEdgeTransitionControls(input: {
  readonly replicaSyncFences: ReadonlySet<string>;
  readonly abortRunningReplicaSync: (repoId: string) => Promise<void>;
  readonly startReplicaSyncs: (admittedRepoId?: string) => void;
  readonly clearAutoRepointLatch: (repoId: string) => void;
}): {
  readonly stagedConfigFor: (repoId: string) => FleetEdgeConfig | undefined;
  readonly clearStagedConfig: (repoId: string) => void;
  readonly bumpTransitionSeq: (repoId: string) => void;
  readonly repointStreamHooks: (repoId: string) => FleetEdgeRepointStreamHooks;
  readonly edgeSyncConfigFence: FleetEdgeSyncConfigFence;
} {
  const stagedReplicaConfigs = new Map<string, FleetEdgeConfig | undefined>(),
    replicaTransitionSeq = new Map<string, number>();
  return {
    stagedConfigFor: (repoId) => stagedReplicaConfigs.get(repoId),
    clearStagedConfig: (repoId) => {
      stagedReplicaConfigs.set(repoId, undefined);
    },
    bumpTransitionSeq: (repoId) => {
      replicaTransitionSeq.set(repoId, (replicaTransitionSeq.get(repoId) ?? 0) + 1);
    },
    repointStreamHooks: (repoId) => ({
      startStagedStream: (config) => {
        stagedReplicaConfigs.set(repoId, config);
        input.startReplicaSyncs(repoId);
      },
      abortStagedStream: async () => {
        stagedReplicaConfigs.set(repoId, undefined);
        await input.abortRunningReplicaSync(repoId);
      },
      commitStagedStream: () => {
        stagedReplicaConfigs.set(repoId, undefined);
        input.startReplicaSyncs(repoId);
      },
    }),
    edgeSyncConfigFence: {
      begin: (repoId) => {
        if (input.replicaSyncFences.has(repoId))
          throw new FleetEdgeConfigError(
            "repoint_in_progress",
            `A replica stream transition for ${repoId} is already active.`,
          );
        return replicaTransitionSeq.get(repoId) ?? 0;
      },
      commit: (repoId, token, writeAndAdmit) => {
        if (input.replicaSyncFences.has(repoId))
          throw new FleetEdgeConfigError(
            "repoint_in_progress",
            `A replica stream transition for ${repoId} is already active.`,
          );
        if ((replicaTransitionSeq.get(repoId) ?? 0) !== token)
          throw new FleetEdgeConfigError(
            "replica_cut_changed",
            "The edge configuration changed during sync preflight. Retry sync against the active center.",
          );
        writeAndAdmit();
        input.clearAutoRepointLatch(repoId);
      },
    },
  };
}
