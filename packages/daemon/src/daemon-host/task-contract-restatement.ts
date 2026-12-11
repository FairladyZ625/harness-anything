import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import {
  readSettingsFacet,
  resolveHarnessLayout,
  retiredTaskClassRestatements,
  taskClasses,
  type TaskClass,
} from "@harness-anything/kernel";
import { compileRepoTaskPackage } from "@harness-anything/preset";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";

export interface RestatedTaskContract {
  readonly body: string;
  readonly presetSnapshotDigest: `sha256:${string}`;
  readonly source: "contract" | "compiled";
  readonly repair?: {
    readonly disposition: OperationalStatus.TaskRestatementDisposition;
    readonly presetId: string;
    readonly taskClass: TaskClass;
  };
}

export interface TaskContractCompileFallback {
  readonly title?: unknown;
  readonly taskClass?: unknown;
  readonly verticalId?: unknown;
  readonly presetId?: unknown;
  readonly profileId?: unknown;
  readonly riskTier?: unknown;
  readonly riskTierFlowVersion?: unknown;
  readonly locale?: unknown;
  readonly slug?: unknown;
}

const retiredTaskPresetIds = new Set([
  "doc-canon-sync",
  "gate-architecture-retrospective",
  "idea-to-ship",
  "long-running-task",
  "milestone-dossier",
  "module",
  "progress-site",
  "usage-acceptance",
]);

// dec_5F7E74F1: works replaced milestones, so a legacy task born from a renamed preset compiles its successor.
const renamedTaskPresets: Readonly<Record<string, { readonly presetId: string; readonly taskClass: TaskClass }>> = {
  "create-milestone": { presetId: "create-work", taskClass: "work" },
  "milestone-closeout": { presetId: "work-closeout", taskClass: "standard" },
};

export function compileRestatedTaskContract(input: {
  readonly sourceRoot: string;
  readonly sourcePath: string;
  readonly targetTaskId: string;
  readonly targetPackagePath: string;
  readonly fallback: TaskContractCompileFallback;
}): RestatedTaskContract {
  const compiled = compileContractForRestatement(input.sourceRoot, input.targetTaskId, input.fallback),
    document = compiled.contract.documents.find(({ slot }) => slot === "task.contract");
  if (!document) throw new Error(`${input.sourcePath}: compiled task package has no task.contract document`);
  return {
    ...restateTaskContractBody({ ...input, body: document.body }),
    source: "compiled",
    ...(compiled.repair ? { repair: compiled.repair } : {}),
  };
}

/**
 * Appends the document descriptors a fresh compile of the task's own preset declares that this
 * contract predates. Slots like task.explainer are added by the package compiler,
 * not by the preset definition, so a contract frozen before such a slot existed still carries a
 * current preset snapshot digest; the backfill restates only the documents array and leaves every
 * descriptor the contract already declares byte-for-byte untouched.
 */
export function backfillRestatedContractDocuments(
  contractBody: string,
  compiledContractBody: string,
): { readonly body: string; readonly addedSlots: readonly string[] } | null {
  const contract = parsedContractRecord(contractBody, "task contract"),
    compiled = parsedContractRecord(compiledContractBody, "compiled task contract");
  if (!Array.isArray(contract.documents) || !Array.isArray(compiled.documents)) return null;
  const declared = new Set(
    contract.documents
      .filter(isContractRecord)
      .map(({ slot }) => slot)
      .filter((slot): slot is string => typeof slot === "string"),
  );
  const added = compiled.documents.filter(
    (document): document is Readonly<Record<string, unknown>> =>
      isContractRecord(document) && typeof document.slot === "string" && !declared.has(document.slot),
  );
  if (added.length === 0) return null;
  return {
    body: `${JSON.stringify({ ...contract, documents: [...contract.documents, ...added] }, null, 2)}\n`,
    addedSlots: added.map(({ slot }) => slot as string),
  };
}

function parsedContractRecord(body: string, label: string): Record<string, unknown> {
  try {
    const value = JSON.parse(body) as unknown;
    if (!isContractRecord(value)) throw new Error("root must be an object");
    return value;
  } catch (error) {
    throw new Error(`${label}: invalid task-contract.json`, { cause: error });
  }
}

export function restateTaskContractBody(input: {
  readonly sourceRoot: string;
  readonly sourcePath: string;
  readonly body: string;
  readonly targetTaskId: string;
  readonly targetPackagePath: string;
  readonly fallback?: TaskContractCompileFallback;
}): RestatedTaskContract {
  let contract = parsedContractRecord(input.body, input.sourcePath);
  const legacyPreset =
      contract.schema === "task-contract-snapshot/v1" && isContractRecord(contract.preset) ? contract.preset : null,
    usesLegacyPresetDigest = contract.presetSnapshotDigest === undefined && legacyPreset?.digest !== undefined,
    declaredDigest = usesLegacyPresetDigest ? legacyPreset?.digest : contract.presetSnapshotDigest;
  if (declaredDigest !== undefined && declaredDigest !== null && !presetDigest(declaredDigest))
    throw new Error(
      `${input.sourcePath}: ${usesLegacyPresetDigest ? "preset.digest" : "presetSnapshotDigest"} is not SHA-256`,
    );
  let metadata = contractCompileMetadata(contract, input.fallback);
  const settings = readSettingsFacet(
    new TextDecoder("utf-8", { fatal: true }).decode(
      readAuthoredDocumentBytes(resolveHarnessLayout(input.sourceRoot).authoredRoot, "harness.yaml"),
    ),
  );
  let digest = presetDigest(declaredDigest) ? declaredDigest : null,
    source: RestatedTaskContract["source"] = "contract",
    repair: RestatedTaskContract["repair"];
  if (digest === null) {
    try {
      const compiled = compileContractForRestatement(input.sourceRoot, input.targetTaskId, metadata);
      digest = compiled.contract.snapshot.digest;
      metadata = compiled.metadata;
      repair = compiled.repair;
      if (repair) contract = compiledContractDocument(compiled.contract, input.sourcePath);
      source = "compiled";
    } catch (error) {
      throw new Error(`${input.sourcePath}: cannot derive presetSnapshotDigest from task contract metadata`, {
        cause: error,
      });
    }
  }
  return {
    presetSnapshotDigest: digest,
    source,
    ...(repair ? { repair } : {}),
    body: `${JSON.stringify(
      {
        ...contract,
        schema: "task-contract/v1",
        contractVersion: 1,
        taskId: input.targetTaskId,
        packagePath: input.targetPackagePath,
        title: metadata.title,
        taskClass:
          typeof metadata.taskClass === "string" && Object.hasOwn(retiredTaskClassRestatements, metadata.taskClass)
            ? retiredTaskClassRestatements[metadata.taskClass]
            : (metadata.taskClass ?? "standard"),
        verticalId: metadata.verticalId ?? settings.defaultVertical,
        presetId: metadata.presetId ?? settings.defaultPreset,
        profileId: metadata.profileId ?? settings.defaultProfile,
        locale: metadata.locale ?? settings.locale,
        ...(Array.isArray(contract.documents) ? { documents: normalizeContractDocuments(contract.documents) } : {}),
        presetSnapshotDigest: digest,
      },
      null,
      2,
    )}\n`,
  };
}

function compileContractForRestatement(
  sourceRoot: string,
  taskId: string,
  metadata: TaskContractCompileFallback,
): {
  readonly contract: ReturnType<typeof compileContract>;
  readonly metadata: TaskContractCompileFallback;
  readonly repair?: RestatedTaskContract["repair"];
} {
  try {
    return { contract: compileContract(sourceRoot, taskId, metadata), metadata };
  } catch (error) {
    const code = codedError(error),
      presetId = optionalTrimmedText(metadata.presetId),
      renamed = presetId !== null && Object.hasOwn(renamedTaskPresets, presetId),
      successor = renamed
        ? renamedTaskPresets[presetId!]!
        : presetId !== null && retiredTaskPresetIds.has(presetId)
          ? { presetId: "standard-task", taskClass: "standard" as const }
          : null;
    if (code === "preset_not_found" && successor !== null) {
      const repaired = { ...metadata, ...successor };
      return {
        contract: compileContract(sourceRoot, taskId, repaired),
        metadata: repaired,
        repair: {
          disposition: renamed ? "renamed-preset" : "retired-preset-to-standard-task",
          ...successor,
        },
      };
    }
    if (code === "task_class_mismatch" || code === "task_class_required") {
      const matches = taskClasses.flatMap((taskClass) => {
        const candidate = { ...metadata, taskClass };
        try {
          return [{ contract: compileContract(sourceRoot, taskId, candidate), metadata: candidate }];
        } catch {
          return [];
        }
      });
      if (matches.length === 1 && presetId) {
        const match = matches[0]!;
        return {
          ...match,
          repair: {
            disposition: "preset-task-class-aligned",
            presetId,
            taskClass: match.metadata.taskClass as TaskClass,
          },
        };
      }
    }
    throw error;
  }
}

function compiledContractDocument(
  compiled: ReturnType<typeof compileContract>,
  sourcePath: string,
): Record<string, unknown> {
  const document = compiled.documents.find(({ slot }) => slot === "task.contract");
  if (!document) throw new Error(`${sourcePath}: compiled task package has no task.contract document`);
  const value = JSON.parse(document.body) as unknown;
  if (!isContractRecord(value)) throw new Error(`${sourcePath}: compiled task.contract document is invalid`);
  return value;
}

function codedError(error: unknown): string | null {
  return error !== null && typeof error === "object" && typeof (error as { readonly code?: unknown }).code === "string"
    ? String((error as { readonly code: string }).code)
    : null;
}

function optionalTrimmedText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function compileContract(sourceRoot: string, taskId: string, metadata: TaskContractCompileFallback) {
  const authoredRoot = resolveHarnessLayout(sourceRoot).authoredRoot,
    settings = readSettingsFacet(
      new TextDecoder("utf-8", { fatal: true }).decode(readAuthoredDocumentBytes(authoredRoot, "harness.yaml")),
    );
  return compileRepoTaskPackage({
    rootDir: sourceRoot,
    settings,
    taskId,
    action: {
      kind: "task-create",
      title: metadata.title,
      taskClass: metadata.taskClass,
      verticalId: metadata.verticalId,
      presetId: metadata.presetId,
      profileId: metadata.profileId,
      riskTier: metadata.riskTier,
      locale: metadata.locale,
      slug: metadata.slug,
    },
    riskTierFlowVersion: metadata.riskTierFlowVersion === 1 ? 1 : undefined,
  });
}

function contractCompileMetadata(
  contract: Readonly<Record<string, unknown>>,
  fallback: TaskContractCompileFallback | undefined,
): TaskContractCompileFallback {
  const preset = isContractRecord(contract.preset) ? contract.preset : {},
    taskMetadata = isContractRecord(contract.metadata) ? contract.metadata : {},
    profile = isContractRecord(contract.profile) ? contract.profile : {},
    documentLocale = Array.isArray(contract.documents)
      ? contract.documents
          .filter(isContractRecord)
          .map(({ locale }) => locale)
          .find((locale) => typeof locale === "string")
      : undefined;
  return {
    title: contract.title ?? fallback?.title,
    taskClass: contract.taskClass ?? fallback?.taskClass,
    verticalId: contract.verticalId ?? contract.vertical ?? fallback?.verticalId,
    presetId: contract.presetId ?? preset.id ?? fallback?.presetId,
    profileId: contract.profileId ?? profile.id ?? fallback?.profileId,
    riskTier: taskMetadata.riskTier ?? fallback?.riskTier,
    riskTierFlowVersion: taskMetadata.riskTierFlowVersion ?? fallback?.riskTierFlowVersion,
    locale: contract.locale ?? documentLocale ?? fallback?.locale,
    slug: contract.slug ?? fallback?.slug,
  };
}

function normalizeContractDocuments(documents: readonly unknown[]): readonly unknown[] {
  return documents.map((document) => {
    if (!isContractRecord(document) || typeof document.path === "string") return document;
    return typeof document.materializeAs === "string" ? { ...document, path: document.materializeAs } : document;
  });
}

function presetDigest(value: unknown): value is `sha256:${string}` {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function isContractRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
