// Host-side adapter for `ha kb publish` (dec_D75C5F36D3E0C4D2346D4B3961 CH2/CH3):
// reads a local-private Markdown source on THIS host, runs deterministic sanitization & fail-closed
// residual leakage scanning, forwards ONLY the sanitized Document Bundle to `--to-repo` via
// `kb-put` (`scope: "shared"`), and atomically writes `published_to[]` back to the local source only.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  executeKbPublish,
  settleHostLocalReceipt,
  type KbPublishExistingSharedDocument,
  type KbPublishSourceDocument,
} from "@harness-anything/application/commands";
import {
  readDaemonRegistry,
  sha256Text,
  stableStringify,
  type AuthorizationDecision,
  type WriteReceipt,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import {
  KB_DOC_ID_PATTERN,
  type KbMountDeclarationV1,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import type { KbPublishTarget } from "@harness-anything/kernel/internal/domain/kb-sanitization.ts";
import { writeFileDurably } from "@harness-anything/storage";
import type { DaemonHost } from "./daemon-host-types.ts";
import { evaluateFleetAction } from "./host-action-authorization.ts";
import { createLocalKbStorePort, isPathInsideRoot, updateLocalKbBundleView } from "./local-kb-store.ts";
import type { RemoteProxyManager } from "./remote-proxy.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

const MARKDOWN_EXT_PATTERN = /\.(?:md|markdown)$/iu;

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((entry) => entry.trim());
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseJsonEvidence(receipt: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof receipt.evidence !== "string") return null;
  const parsed = JSON.parse(receipt.evidence) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

function resolveLocalKbPublishSource(input: {
  readonly userRoot: string | undefined;
  readonly repoId: string;
  readonly callerRootDir: string;
  readonly sourceRef: string;
  readonly executionRestricted: boolean;
  readonly now: string;
  readonly codedError: (code: string, message: string) => Error;
}): KbPublishSourceDocument {
  const localStore =
    typeof input.userRoot === "string" && input.userRoot.length > 0
      ? createLocalKbStorePort(input.userRoot, input.repoId)
      : undefined;

  if (localStore && KB_DOC_ID_PATTERN.test(input.sourceRef)) {
    const bundle = localStore.getBundle(input.sourceRef);
    if (bundle !== null) {
      const rawMarkdown = localStore.readView(bundle.docId);
      if (rawMarkdown === null) {
        throw input.codedError("invalid_store", `Local KB document ${bundle.docId} view is unavailable.`);
      }
      if (bundle.mountId && bundle.mountRelativePath) {
        const mount = localStore.listMounts().find((m) => m.mountId === bundle.mountId);
        const canWriteBack = mount?.mode === "readwrite" && typeof localStore.writeMountedMarkdown === "function";
        return {
          sourceKind: "mounted-file",
          rawMarkdown,
          localDocId: bundle.docId,
          fallbackTitle: bundle.manifest.title,
          fallbackDomain: bundle.manifest.domain,
          fallbackTags: bundle.manifest.tags,
          canWriteBack,
          writeBackPublishedTo: (nextMarkdown) => {
            if (!localStore.writeMountedMarkdown) {
              throw input.codedError("kb_mount_readonly", `Local KB mount "${bundle.mountId}" is readonly.`);
            }
            localStore.writeMountedMarkdown({
              mountId: bundle.mountId!,
              relativePath: bundle.mountRelativePath!,
              markdown: nextMarkdown,
            });
          },
        };
      }
      return {
        sourceKind: "local-bundle",
        rawMarkdown,
        localDocId: bundle.docId,
        fallbackTitle: bundle.manifest.title,
        fallbackDomain: bundle.manifest.domain,
        fallbackTags: bundle.manifest.tags,
        canWriteBack: true,
        writeBackPublishedTo: (nextMarkdown) => {
          updateLocalKbBundleView(input.userRoot!, input.repoId, {
            docId: bundle.docId,
            viewMarkdown: nextMarkdown,
            expectedVersion: bundle.revision,
            now: input.now,
          });
        },
      };
    }
  }

  const resolvedPath = path.isAbsolute(input.sourceRef)
    ? path.resolve(input.sourceRef)
    : path.resolve(input.callerRootDir, input.sourceRef);

  if (input.executionRestricted && !isPathInsideRoot(input.callerRootDir, resolvedPath)) {
    throw input.codedError(
      "execution_credential_rejected",
      "KB publish source files must stay inside the dispatched repository.",
    );
  }

  const lstat = lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (!lstat) {
    throw input.codedError("entity_not_found", `Local KB publish source "${input.sourceRef}" was not found.`);
  }
  if (lstat.isSymbolicLink()) {
    throw input.codedError("kb_path_escape", "Local KB publish source cannot be a symbolic link.");
  }
  if (!lstat.isFile()) {
    throw input.codedError("invalid_field", `Local KB publish source "${input.sourceRef}" is not a regular file.`);
  }
  if (!MARKDOWN_EXT_PATTERN.test(resolvedPath)) {
    throw input.codedError("invalid_field", "Local KB publish source must be a .md or .markdown file.");
  }

  const realFile = realpathSync.native(resolvedPath);
  if (input.executionRestricted && !isPathInsideRoot(input.callerRootDir, realFile)) {
    throw input.codedError(
      "execution_credential_rejected",
      "KB publish source files must stay inside the dispatched repository.",
    );
  }

  let readonlyMount: KbMountDeclarationV1 | undefined;
  for (const mount of localStore?.listMounts() ?? []) {
    if (mount.mode !== "readonly") continue;
    const mountStat = statSync(mount.rootPath, { throwIfNoEntry: false });
    if (!mountStat?.isDirectory()) continue;
    if (isPathInsideRoot(realpathSync.native(mount.rootPath), realFile)) {
      readonlyMount = mount;
      break;
    }
  }

  const rawMarkdown = readFileSync(realFile, "utf8");
  const fallbackTitle = path.basename(realFile).replace(MARKDOWN_EXT_PATTERN, "");

  return {
    sourceKind: "local-file",
    rawMarkdown,
    fallbackTitle,
    canWriteBack: readonlyMount === undefined,
    writeBackPublishedTo: (nextMarkdown) => {
      if (readonlyMount) {
        throw input.codedError("kb_mount_readonly", `Local KB mount "${readonlyMount.mountId}" is readonly.`);
      }
      writeFileDurably(realFile, nextMarkdown);
    },
  };
}

function deniedKbPublishReceipt(
  action: RepoTaskAction,
  opId: string,
  authorizationDecision: AuthorizationDecision,
): WriteReceiptDraft {
  return {
    outcome: "op_rejected",
    opId,
    code: "authorization_denied",
    effects: [],
    updatedProjection: null,
    authorizationDecision,
    rejectionExplanation:
      authorizationDecision.nextActions.join(" ") ||
      `Policy ${authorizationDecision.policyRef} denied ${action.kind}: ${authorizationDecision.reasonCodes.join(", ")}.`,
  };
}

export async function runHostKbPublishAction(input: {
  readonly userRoot: string | undefined;
  readonly repoId: string;
  readonly action: RepoTaskAction;
  readonly auth: DaemonAuthenticationContext;
  readonly binding: (rootDir: string) => Promise<RepoCellBinding>;
  readonly host: Pick<DaemonHost, "run">;
  readonly remoteProxy?: Pick<RemoteProxyManager, "route" | "request">;
  readonly now: () => string;
  readonly codedError: (code: string, message: string) => Error;
}): Promise<WriteReceiptDraft> {
  if (input.auth.nodePrincipal) {
    throw input.codedError(
      "local_transport_required",
      "kb publish reads host-local private sources and cannot be invoked remotely over fleet transport.",
    );
  }

  const sourceRef = optionalString(input.action.sourceRef);
  if (!sourceRef) {
    throw input.codedError("missing_field", "kb publish requires <local-path-or-doc-id>.");
  }
  const toRepo = optionalString(input.action.toRepo);
  if (!toRepo) {
    throw input.codedError("missing_field", "kb publish requires --to-repo <repo-id>.");
  }

  const registryEntry =
    typeof input.userRoot === "string" && input.userRoot.length > 0
      ? readDaemonRegistry({ userRoot: input.userRoot }).repos.find((entry) => entry.repoId === input.repoId)
      : undefined;
  const callerRootDir = registryEntry?.canonicalRoot ?? process.cwd();
  const now = input.now();
  const binding = await input.binding(callerRootDir);
  const authOpId = `op_${sha256Text(
    stableStringify({
      repoId: input.repoId,
      toRepo,
      kind: "kb-publish",
      sourceRef,
      principal: binding.actor.principal.personId,
      dryRun: input.action.dryRun === true,
    }),
  ).slice(0, 48)}`;
  const authorizationDecision = await evaluateFleetAction({
    kind: "kb-publish",
    repoId: toRepo,
    binding,
    actionId: authOpId,
    evaluatedAtCut: `kb-publish:${toRepo}`,
  });
  if (authorizationDecision.outcome !== "allowed") {
    return deniedKbPublishReceipt(input.action, authOpId, authorizationDecision);
  }

  const source = resolveLocalKbPublishSource({
    userRoot: input.userRoot,
    repoId: input.repoId,
    callerRootDir,
    sourceRef,
    executionRestricted: input.auth.executionCredential !== undefined,
    now,
    codedError: input.codedError,
  });

  // A remote-proxy target has no local cell, so host.run would reject it; forward the same
  // closed actions to the owning daemon over the proxy, which authenticates with its own connection.
  const runOnTarget = async (action: RepoTaskAction): Promise<Record<string, unknown>> => {
    if (input.remoteProxy?.route(toRepo)) {
      const method = action.kind === "kb-read" ? "repo.task.read" : "repo.task.run";
      return (await input.remoteProxy.request(toRepo, method, {
        repo: { repoId: toRepo },
        payload: { action: action as unknown as JsonObject },
      })) as Record<string, unknown>;
    }
    return (await input.host.run(toRepo, action, input.auth)) as unknown as Record<string, unknown>;
  };

  const center = {
    repoId: toRepo,
    readExisting: async (docId: string): Promise<KbPublishExistingSharedDocument | null> => {
      const receipt = await runOnTarget({
        kind: "kb-read",
        docId,
        scope: "shared",
        full: true,
      } as RepoTaskAction);
      if (receipt.outcome === "op_rejected" || receipt.ok === false) {
        if (receipt.code === "entity_not_found") return null;
        throw input.codedError(
          String(receipt.code ?? "kb_publish_failed"),
          String(receipt.nextAction ?? receipt.summary ?? `Failed to read existing KB document ${docId} on ${toRepo}.`),
        );
      }
      const evidence = parseJsonEvidence(receipt);
      if (!evidence || evidence.schema !== "kb-read/v1" || typeof evidence.content !== "string") {
        return null;
      }
      const revision = Number(evidence.revision ?? 0);
      const viewSha256 =
        typeof evidence.viewSha256 === "string" && evidence.viewSha256.length === 64
          ? evidence.viewSha256
          : sha256Text(evidence.content);
      return {
        revision: Number.isSafeInteger(revision) && revision > 0 ? revision : 1,
        viewSha256,
        viewMarkdown: evidence.content,
      };
    },
    writeSanitizedBundle: async (writeInput: {
      readonly docId: string;
      readonly manifest: {
        readonly title: string;
        readonly aliases: readonly string[];
        readonly summary: string;
        readonly domain: string;
        readonly tags: readonly string[];
        readonly status: string;
        readonly supersededBy?: string | null;
        readonly validFrom?: string | null;
        readonly validTo?: string | null;
        readonly relations: readonly { readonly type: string; readonly target: string; readonly label?: string }[];
      };
      readonly sanitizedMarkdown: string;
      readonly expectedVersion?: number;
      readonly idempotencyKey: string;
    }) => {
      // Bell-LaPadula invariant: ONLY sanitized public fields cross to center-shared.
      const receipt = await runOnTarget({
        kind: "kb-put",
        scope: "shared",
        docId: writeInput.docId,
        title: writeInput.manifest.title,
        domain: writeInput.manifest.domain,
        summary: writeInput.manifest.summary,
        aliases: [...writeInput.manifest.aliases],
        tags: [...writeInput.manifest.tags],
        status: writeInput.manifest.status,
        ...(writeInput.manifest.supersededBy === undefined ? {} : { supersededBy: writeInput.manifest.supersededBy }),
        ...(writeInput.manifest.validFrom === undefined ? {} : { validFrom: writeInput.manifest.validFrom }),
        ...(writeInput.manifest.validTo === undefined ? {} : { validTo: writeInput.manifest.validTo }),
        relations: [...writeInput.manifest.relations],
        content: writeInput.sanitizedMarkdown,
        ...(writeInput.expectedVersion === undefined ? {} : { expectedVersion: writeInput.expectedVersion }),
        idempotencyKey: writeInput.idempotencyKey,
      } as RepoTaskAction);
      if (receipt.outcome === "op_rejected" || receipt.ok === false) {
        throw input.codedError(
          String(receipt.code ?? "kb_publish_failed"),
          String(
            receipt.nextAction ??
              receipt.summary ??
              `Target Center repository ${toRepo} rejected sanitized KB publish.`,
          ),
        );
      }
      const evidence = parseJsonEvidence(receipt);
      const bundle =
        evidence && typeof evidence.bundle === "object" && evidence.bundle !== null
          ? (evidence.bundle as Record<string, unknown>)
          : null;
      const view =
        bundle && typeof bundle.view === "object" && bundle.view !== null
          ? (bundle.view as Record<string, unknown>)
          : null;
      return {
        docId: typeof bundle?.docId === "string" ? bundle.docId : writeInput.docId,
        revision: Number(bundle?.revision ?? 1),
        sha256: typeof view?.sha256 === "string" ? view.sha256 : sha256Text(writeInput.sanitizedMarkdown),
        workspaceRevision: Number(evidence?.workspaceRevision ?? receipt.revision ?? 0),
        idempotentReplay: evidence?.idempotentReplay === true,
      };
    },
  };

  const result = await executeKbPublish(
    {
      source,
      center,
      now,
      ...(optionalStringArray(input.action.extraPrivateMarkers)
        ? { extraPrivateMarkers: optionalStringArray(input.action.extraPrivateMarkers)! }
        : {}),
    },
    {
      targetRepoId: toRepo,
      ...(optionalString(input.action.publishAs)
        ? { publishAs: optionalString(input.action.publishAs) as KbPublishTarget }
        : {}),
      dryRun: input.action.dryRun === true,
      confirm: input.action.confirm === true,
      ...(optionalString(input.action.docId) ? { docIdOverride: optionalString(input.action.docId)! } : {}),
      ...(optionalString(input.action.title) ? { titleOverride: optionalString(input.action.title)! } : {}),
      ...(optionalString(input.action.domain) ? { domainOverride: optionalString(input.action.domain)! } : {}),
      ...(optionalStringArray(input.action.tags) ? { extraTags: optionalStringArray(input.action.tags)! } : {}),
      ...(optionalNumber(input.action.expectedVersion) === undefined
        ? {}
        : { expectedVersion: optionalNumber(input.action.expectedVersion)! }),
    },
  );

  let proposalReminder:
    | { readonly status: "triggered"; readonly requestId: string; readonly toPersonId: string }
    | { readonly status: "skipped"; readonly reason: "dry_run" | "unchanged" | "not_proposal" }
    | { readonly status: "failed"; readonly code: string; readonly reason: string; readonly toPersonId: string }
    | undefined;

  if (result.publishAs !== "proposal") {
    proposalReminder = { status: "skipped", reason: "not_proposal" };
  } else if (result.mode === "dry-run") {
    proposalReminder = { status: "skipped", reason: "dry_run" };
  } else if (result.changeKind === "unchanged") {
    proposalReminder = { status: "skipped", reason: "unchanged" };
  } else {
    const toPersonId = optionalString(input.action.toPersonId) ?? binding.actor.principal.personId;
    const idempotencyKey = `kb-proposal:${sha256Text(stableStringify({ toRepo, docId: result.docId, sha256: result.sha256, toPersonId }))}`;
    const summary = `KB proposal: ${result.manifest.title} (${result.docId})`;
    const claim = `Review sanitized KB proposal ${result.docId}, revision ${result.revision}, sha256 ${result.sha256}. ${result.manifest.summary}`;
    const requestedAction = `Review proposal in ${toRepo}: ${result.manifest.title}; domain ${result.manifest.domain}; tags ${result.manifest.tags.join(", ")}; revision ${result.revision}; sha256 ${result.sha256}.`;
    try {
      const receipt = await runOnTarget({
        kind: "peer-ask",
        toPersonId,
        requestKind: "ops-request",
        summary,
        claim,
        requestedAction,
        anchorRef: `kb/${result.docId}`,
        idempotencyKey,
      } as RepoTaskAction);
      if (receipt.outcome === "op_rejected" || receipt.ok === false) {
        proposalReminder = {
          status: "failed",
          code: String(receipt.code ?? "peer_ask_failed"),
          reason: String(receipt.nextAction ?? receipt.summary ?? "Target repository rejected the proposal reminder."),
          toPersonId,
        };
      } else {
        const evidence = parseJsonEvidence(receipt);
        const request = evidence && typeof evidence.request === "object" && evidence.request !== null
          ? (evidence.request as Record<string, unknown>)
          : null;
        proposalReminder = {
          status: "triggered",
          requestId: typeof request?.requestId === "string" ? request.requestId : `peer_${sha256Text(`${toRepo}:${binding.actor.principal.personId}:${idempotencyKey}`).slice(0, 24)}`,
          toPersonId,
        };
      }
    } catch (error) {
      proposalReminder = {
        status: "failed",
        code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "peer_ask_failed",
        reason: error instanceof Error ? error.message : String(error),
        toPersonId,
      };
    }
  }

  const opId = `op_${sha256Text(
    stableStringify({
      repoId: input.repoId,
      toRepo,
      kind: "kb-publish",
      docId: result.docId,
      sha256: result.sha256,
      mode: result.mode,
      revision: result.revision,
    }),
  ).slice(0, 48)}`;

  if (result.mode === "dry-run") {
    return settleHostLocalReceipt(input.action, {
      outcome: "applied",
      opId,
      revision: 0,
      authorizationDecision,
      evidence: JSON.stringify({ ...result, proposalReminder }),
      proof: {
        committedRevision: 0,
        appliedCut: 0,
        durable: true,
        canonicalVisible: false,
        worktreeVisible: null,
      },
    } as WriteReceipt);
  }

  if (result.changeKind === "unchanged") {
    return settleHostLocalReceipt(input.action, {
      outcome: "no_changes",
      opId,
      revision: result.revision,
      authorizationDecision,
      evidence: JSON.stringify({ ...result, proposalReminder }),
      proof: {
        committedRevision: 0,
        appliedCut: 0,
        durable: true,
        canonicalVisible: false,
        worktreeVisible: null,
      },
    } as WriteReceipt);
  }

  return {
    outcome: "applied",
    opId,
    revision: result.workspaceRevision,
    authorizationDecision,
    evidence: JSON.stringify({ ...result, proposalReminder }),
    proof: {
      committedRevision: result.workspaceRevision,
      appliedCut: result.workspaceRevision,
      durable: true,
      canonicalVisible: true,
      worktreeVisible: null,
    },
  };
}
