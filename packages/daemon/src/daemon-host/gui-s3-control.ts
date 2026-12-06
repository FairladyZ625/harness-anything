import type * as ClientStatus from "@harness-anything/kernel/internal/domain/client-view-status.ts";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type { WriteReceiptOutcome } from "@harness-anything/kernel/internal/domain/write-receipt-status.ts";
import { isJsonObject, rejectSecretKeys, type JsonObject } from "./protocol/json-rpc-types.ts";
import { validateReceiptAcceptance } from "@harness-anything/kernel/internal/domain/receipt-acceptance.ts";
import { isContractVersion } from "@harness-anything/kernel/contract-version";

export interface DaemonControlReceipt extends JsonObject {
  readonly schema: "daemon-control-receipt/v1";
  readonly ok: boolean;
  readonly outcome: Extract<WriteReceiptOutcome, "pending" | "op_rejected" | "applied">;
  readonly kind: "refresh" | "restart";
  readonly operationId: string;
  readonly phase: OperationalStatus.DaemonControlPhase;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly before: JsonObject | null;
  readonly after: JsonObject | null;
  readonly error: JsonObject | null;
  readonly authorizationDecision: JsonObject | null;
}
export interface CatalogRereadReceipt extends JsonObject {
  readonly schema: "catalog-reread-receipt/v1";
  readonly ok: boolean;
  readonly outcome: Extract<WriteReceiptOutcome, "applied" | "op_rejected">;
  readonly operationId: string;
  readonly repoId: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly observedAt: string;
  readonly error: JsonObject | null;
}
export interface TerminalControlReceipt extends JsonObject {
  readonly schema: "terminal-control-receipt/v1";
  readonly ok: boolean;
  readonly outcome: Extract<WriteReceiptOutcome, "applied" | "op_rejected">;
  readonly operationId: string;
  readonly sessionId: string | null;
  readonly daemonGeneration: number;
  readonly state: string;
  readonly error: JsonObject | null;
}
export interface TerminalSessionRow extends JsonObject {
  readonly sessionId: string;
  readonly repoId: string;
  readonly name: string;
  readonly cwd: string;
  readonly shellProfile: string;
  readonly requestedBackend: "direct-pty" | "tmux";
  readonly backend: "direct-pty" | "tmux";
  readonly status: ClientStatus.TerminalTabState;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly exitCode: number | null;
  readonly outputSeq: number;
  readonly durability: "daemon-process" | "daemon-restart";
  readonly warning: "tmux-unavailable" | null;
  readonly attachable: boolean;
}
export interface TerminalAttachSubscription {
  readonly initial: JsonObject;
  readonly next: () => Promise<JsonObject | null>;
  readonly detach: () => void;
}

export class GuiS3ContractError extends Error {
  readonly code = "invalid_result";
  constructor(message: string) {
    super(message);
    this.name = "GuiS3ContractError";
  }
}

type Rule =
  | "string"
  | "optional-string"
  | "any-string"
  | "number"
  | "boolean"
  | "null-string"
  | "optional-null-string"
  | "null-number"
  | "array"
  | "optional-array"
  | "object"
  | "optional-object"
  | "nullable-object"
  | "optional-any"
  | "optional-boolean";
export const record = (value: unknown): value is JsonObject => isJsonObject(value);
export function closed(value: unknown, fields: Readonly<Record<string, Rule>>, label: string): string[] {
  if (!record(value)) return [`${label} must be an object`];
  const errors: string[] = [];
  if (rejectSecretKeys(value).length) errors.push(`${label} contains a forbidden secret-like key`);
  for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) errors.push(`${label}.${key} is not allowed`);
  for (const [key, rule] of Object.entries(fields)) {
    const item = value[key];
    if (
      (rule === "optional-string" && (item === undefined || typeof item === "string")) ||
      (rule === "optional-object" && (item === undefined || record(item))) ||
      (rule === "optional-array" && (item === undefined || Array.isArray(item))) ||
      (rule === "optional-boolean" && (item === undefined || typeof item === "boolean")) ||
      (rule === "optional-any" &&
        (item === undefined ||
          typeof item === "string" ||
          typeof item === "number" ||
          typeof item === "boolean" ||
          Array.isArray(item))) ||
      (rule === "null-string" && (item === null || typeof item === "string")) ||
      (rule === "optional-null-string" && (item === undefined || item === null || typeof item === "string")) ||
      (rule === "null-number" && (item === null || typeof item === "number")) ||
      (rule === "nullable-object" && (item === null || record(item)))
    )
      continue;
    const expected =
      rule === "array"
        ? Array.isArray(item)
        : rule === "object"
          ? record(item)
          : rule === "any-string"
            ? typeof item === "string"
            : typeof item === rule;
    if (!expected || (rule === "string" && item === "")) errors.push(`${label}.${key} must be ${rule}`);
  }
  return errors;
}
export const errorShape = (value: unknown, label: string): string[] =>
  value === null ? [] : closed(value, { code: "string", hint: "string" }, label);
const pointShape = (value: unknown, label: string): string[] =>
  value === null ? [] : closed(value, { daemonId: "string", pid: "number", startedAt: "string" }, label);
export const digest = (value: unknown): boolean => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
const integer = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;
export const stringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
export const profileRows = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      record(item) &&
      typeof item.id === "string" &&
      item.id.length > 0 &&
      typeof item.title === "string" &&
      Object.keys(item).every((key) => key === "id" || key === "title"),
  );

export function validateSystemStatus(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      observedAt: "string",
      daemon: "object",
      repos: "array",
      nodeAutoClaim: "optional-object",
    },
    "system status",
  );
  if (!record(value)) return errors;
  if (value.schema !== "gui-system-status/v1") errors.push("system status schema is invalid");
  if (record(value.daemon)) {
    errors.push(
      ...closed(
        value.daemon,
        {
          daemonId: "string",
          pid: "number",
          protocolVersion: "object",
          startedAt: "string",
          uptimeMs: "number",
          endpoint: "string",
          build: "object",
          activeControl: "nullable-object",
        },
        "system status.daemon",
      ),
    );
    if (!isContractVersion(value.daemon.protocolVersion))
      errors.push("system status.daemon.protocolVersion is invalid");
    if (record(value.daemon.build))
      errors.push(
        ...closed(value.daemon.build, { version: "string", commitSha: "null-string" }, "system status.daemon.build"),
      );
    if (record(value.daemon.activeControl)) {
      errors.push(
        ...closed(
          value.daemon.activeControl,
          { kind: "string", operationId: "string", phase: "string", requestedAt: "string", error: "nullable-object" },
          "system status.daemon.activeControl",
        ),
        ...errorShape(value.daemon.activeControl.error, "system status.daemon.activeControl.error"),
      );
      if (
        !["refresh", "restart"].includes(String(value.daemon.activeControl.kind)) ||
        !["queued", "draining", "starting", "settled", "failed"].includes(String(value.daemon.activeControl.phase))
      )
        errors.push("system status active control enum is invalid");
    }
  }
  for (const [index, repo] of (Array.isArray(value.repos) ? value.repos : []).entries()) {
    errors.push(
      ...closed(
        repo,
        {
          repoId: "string",
          displayName: "string",
          canonicalRoot: "null-string",
          authoredBranch: "null-string",
          connectionId: "string",
          mode: "string",
          registrationState: "string",
          cellState: "string",
          generation: "null-number",
          queueDepth: "null-number",
          lockState: "string",
          recoveryMs: "null-number",
          lastError: "null-string",
          unavailableReason: "null-string",
        },
        `system status.repos[${index}]`,
      ),
    );
    if (
      record(repo) &&
      (!["enabled", "disabled"].includes(String(repo.registrationState)) ||
        !["warming", "attached", "unavailable", "not_loaded"].includes(String(repo.cellState)) ||
        !["held", "not_applicable", "unknown"].includes(String(repo.lockState)))
    )
      errors.push("system status repo enum is invalid");
  }
  if (record(value.nodeAutoClaim)) {
    errors.push(
      ...closed(
        value.nodeAutoClaim,
        {
          enabled: "boolean",
          configuration: "string",
          maxConcurrent: "number",
          allowedAgentIds: "array",
          recent: "array",
        },
        "system status.nodeAutoClaim",
      ),
    );
    for (const [index, row] of (Array.isArray(value.nodeAutoClaim.recent)
      ? value.nodeAutoClaim.recent
      : []
    ).entries()) {
      errors.push(
        ...closed(
          row,
          {
            repoId: "string",
            taskId: "null-string",
            reason: "string",
            observedAt: "string",
            assignedByPersonId: "optional-string",
            agentId: "optional-string",
          },
          `system status.nodeAutoClaim.recent[${index}]`,
        ),
      );
    }
  }
  return errors;
}
export function validateDaemonControlReceipt(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      outcome: "string",
      kind: "string",
      operationId: "string",
      phase: "string",
      requestedAt: "string",
      completedAt: "null-string",
      before: "nullable-object",
      after: "nullable-object",
      error: "nullable-object",

      authorizationDecision: "nullable-object",
    },
    "daemon control receipt",
  );
  if (!record(value)) return errors;
  errors.push(
    ...pointShape(value.before, "receipt.before"),
    ...pointShape(value.after, "receipt.after"),
    ...errorShape(value.error, "receipt.error"),
  );
  if (
    value.schema !== "daemon-control-receipt/v1" ||
    !["pending", "op_rejected"].includes(String(value.outcome)) ||
    !["refresh", "restart"].includes(String(value.kind)) ||
    !["queued", "draining", "starting", "settled", "failed"].includes(String(value.phase))
  )
    errors.push("daemon control receipt enum is invalid");
  return errors;
}

export function validateRuntimeSpawnReceipt(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      command: "string",
      outcome: "string",
      opId: "string",
      runtimeSessionId: "null-string",
      dispatchId: "null-string",
      revision: "number",
      evidence: "string",
      visibility: "string",
      proof: "object",
      cut: "object",
      commitSha: "null-string",
      status: "string",
      acceptance: "nullable-object",
      projection: "object",
      git: "optional-object",
      worktree: "object",
      replica: "object",
      ledgerAccess: "optional-string",
      reportDelivery: "optional-string",
      // Which instance was chosen and which selection rule decided it; the CLI renders the
      // reason so a same-kind sibling skip is explainable from the receipt alone.
      runtimeSelection: "optional-object",
      steerSupported: "optional-boolean",
      // Effective Codex native-search tier; a receipt-level fact, never account configuration.
      webSearch: "optional-string",
      // Effective host MCP inheritance policy resolved across dispatch > agent > instance.
      mcpPolicy: "optional-string",
      // Operator notices appended by the host layer (e.g. the missing hosting-credential
      // warning); the CLI renders them through its generic warnings channel.
      warnings: "optional-array",
      // A fenced recovery names the stopped dispatch it replaced and the caller key it answers.
      recovery: "optional-object",
      authorizationDecision: "nullable-object",
    },
    "runtime spawn receipt",
  );
  if (!record(value)) return errors;
  errors.push(...validateReceiptAcceptance(value));
  if (value.schema !== "command-receipt/v2") errors.push("runtime spawn receipt schema is invalid");
  if (value.ledgerAccess !== undefined && value.ledgerAccess !== "unavailable")
    errors.push("runtime spawn receipt ledgerAccess is invalid");
  if (value.reportDelivery !== undefined && value.reportDelivery !== "stdout")
    errors.push("runtime spawn receipt reportDelivery is invalid");
  return errors;
}

export function validateAgentDispatchPreview(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      command: "string",
      dispatchId: "string",
      runtimeSessionId: "string",
      effort: "null-string",
      agentDeclarationDigest: "optional-null-string",
      skillSnapshotDigest: "optional-null-string",
      prompt: "string",
      mission: "string",
    },
    "agent dispatch preview",
  );
  if (!record(value)) return errors;
  if (value.schema !== "agent-dispatch-preview/v1" || value.ok !== true)
    errors.push("agent dispatch preview schema is invalid");
  if (
    (value.agentDeclarationDigest !== undefined &&
      value.agentDeclarationDigest !== null &&
      !digest(value.agentDeclarationDigest)) ||
    (value.skillSnapshotDigest !== undefined &&
      value.skillSnapshotDigest !== null &&
      !digest(value.skillSnapshotDigest))
  )
    errors.push("agent dispatch preview digest is invalid");
  return errors;
}

export function validateTerminalSessionList(value: unknown): readonly string[] {
  const errors = closed(
    value,
    { schema: "string", ok: "boolean", repoId: "string", daemonGeneration: "number", sessions: "array" },
    "terminal session list",
  );
  if (!record(value)) return errors;
  if (value.schema !== "terminal-session-list/v1" || !integer(value.daemonGeneration))
    errors.push("terminal session list schema is invalid");
  for (const row of Array.isArray(value.sessions) ? value.sessions : []) {
    errors.push(
      ...closed(
        row,
        {
          sessionId: "string",
          repoId: "string",
          name: "string",
          cwd: "string",
          shellProfile: "string",
          requestedBackend: "string",
          backend: "string",
          status: "string",
          createdAt: "string",
          lastActivityAt: "string",
          exitCode: "null-number",
          outputSeq: "number",
          durability: "string",
          warning: "null-string",
          attachable: "boolean",
        },
        "terminal session",
      ),
    );
    const invalidState =
      record(row) &&
      (!["direct-pty", "tmux"].includes(String(row.requestedBackend)) ||
        !["direct-pty", "tmux"].includes(String(row.backend)) ||
        !["running", "exited", "unknown"].includes(String(row.status)) ||
        !["daemon-process", "daemon-restart"].includes(String(row.durability)) ||
        (row.warning !== null && row.warning !== "tmux-unavailable") ||
        !integer(row.outputSeq));
    if (invalidState) errors.push("terminal session state is invalid");
  }
  return errors;
}
export function validateTerminalControlReceipt(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      outcome: "string",
      operationId: "string",
      sessionId: "null-string",
      daemonGeneration: "number",
      state: "string",
      error: "nullable-object",
      authorizationDecision: "optional-object",
    },
    "terminal control receipt",
  );
  if (!record(value)) return errors;
  errors.push(...errorShape(value.error, "terminal control error"));
  if (
    value.schema !== "terminal-control-receipt/v1" ||
    !["applied", "op_rejected"].includes(String(value.outcome)) ||
    !integer(value.daemonGeneration)
  )
    errors.push("terminal control receipt schema is invalid");
  return errors;
}
export function validateTerminalInputAck(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      sessionId: "string",
      acceptedThrough: "number",
      authorizationDecision: "optional-object",
    },
    "terminal input ack",
  );
  if (record(value) && (value.schema !== "terminal-input-ack/v1" || !integer(value.acceptedThrough)))
    errors.push("terminal input ack schema is invalid");
  return errors;
}
export function validateTerminalDetachAck(value: unknown): readonly string[] {
  const errors = closed(
    value,
    { schema: "string", ok: "boolean", sessionId: "string", attachmentId: "string", state: "string" },
    "terminal detach ack",
  );
  if (record(value) && (value.schema !== "terminal-detach-ack/v1" || value.state !== "detached"))
    errors.push("terminal detach ack schema is invalid");
  return errors;
}
export function validateTerminalAttach(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      sessionId: "string",
      attachmentId: "string",
      daemonGeneration: "number",
      status: "string",
      replayFromSeq: "number",
      outputSeq: "number",
    },
    "terminal attach",
  );
  if (
    record(value) &&
    (value.schema !== "terminal-attach/v1" ||
      !["attached", "gap"].includes(String(value.status)) ||
      !integer(value.daemonGeneration) ||
      !integer(value.replayFromSeq) ||
      !integer(value.outputSeq))
  )
    errors.push("terminal attach schema is invalid");
  return errors;
}
export function validateTerminalAttachEvent(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      sessionId: "string",
      seq: "number",
      kind: "string",
      utf8: "any-string",
      droppedThrough: "null-number",
      occurredAt: "string",
    },
    "terminal attach event",
  );
  if (
    record(value) &&
    (value.schema !== "terminal-attach-event/v1" ||
      !["output", "gap", "exit"].includes(String(value.kind)) ||
      !integer(value.seq) ||
      (value.droppedThrough !== null && !integer(value.droppedThrough)))
  )
    errors.push("terminal attach event identity is invalid");
  return errors;
}
export function validateCatalogSnapshot(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      status: "string",
      repoId: "string",
      observedAt: "string",
      catalogDigest: "string",
      defaults: "object",
      presets: "array",
      verticals: "array",
      templates: "array",
      scaffolds: "object",
      bundledAgents: "array",
      settingsFields: "array",
      settingsGroups: "array",
      gateMappings: "object",
    },
    "catalog snapshot",
  );
  if (!record(value)) return errors;
  if (
    value.schema !== "gui-catalog-snapshot/v2" ||
    !["ready", "pending"].includes(String(value.status)) ||
    !digest(value.catalogDigest)
  )
    errors.push("catalog snapshot identity is invalid");
  for (const field of Array.isArray(value.settingsFields) ? value.settingsFields : []) {
    if (!record(field)) continue;
    errors.push(
      ...closed(
        field,
        {
          field: "string",
          description: "optional-string",
          type: "string",
          required: "boolean",
          enum: "optional-array",
          group: "optional-string",
          ownership: "optional-string",
          effect: "optional-string",
          defaultValue: "optional-any",
        },
        "catalog settings field",
      ),
    );
  }
  for (const group of Array.isArray(value.settingsGroups) ? value.settingsGroups : []) {
    if (!record(group)) continue;
    errors.push(...closed(group, { id: "string", advanced: "optional-boolean" }, "catalog settings group"));
  }
  if (record(value.defaults))
    errors.push(
      ...closed(
        value.defaults,
        { verticalId: "string", presetId: "string", profileId: "null-string", locale: "string" },
        "catalog defaults",
      ),
    );
  if (record(value.gateMappings)) {
    errors.push(
      ...closed(
        value.gateMappings,
        {
          adapters: "array",
          appliesTo: "array",
          adapterFields: "object",
          governanceFields: "array",
          governableAdapters: "array",
        },
        "catalog gate mappings",
      ),
    );
    const descriptor = value.gateMappings;
    if (
      !stringArray(descriptor.adapters) ||
      !stringArray(descriptor.appliesTo) ||
      !stringArray(descriptor.governanceFields) ||
      !stringArray(descriptor.governableAdapters)
    )
      errors.push("catalog gate mappings enum is invalid");
    if (record(descriptor.adapterFields)) {
      for (const key of Object.keys(descriptor.adapterFields))
        if (!stringArray(descriptor.adapterFields[key]))
          errors.push("catalog gate mappings adapter fields are invalid");
      if (!Array.isArray(descriptor.adapterFields.none) || descriptor.adapterFields.none.length > 0)
        errors.push("catalog gate mappings none adapter must declare no fields");
    }
  }
  for (const row of Array.isArray(value.presets) ? value.presets : []) {
    errors.push(
      ...closed(
        row,
        {
          id: "string",
          title: "string",
          description: "string",
          verticalId: "string",
          sourceKind: "string",
          validity: "string",
          version: "null-string",
          kind: "null-string",
          defaultProfile: "null-string",
          profiles: "array",
          entrypoints: "array",
          issues: "array",
          shadows: "nullable-object",
        },
        "catalog preset",
      ),
    );
    if (
      record(row) &&
      (!["bundled", "user", "user-shadow"].includes(String(row.sourceKind)) ||
        !["valid", "unavailable", "blocked"].includes(String(row.validity)) ||
        !stringArray(row.entrypoints))
    )
      errors.push("catalog preset enum is invalid");
    if (record(row) && !profileRows(row.profiles)) errors.push("catalog preset profiles are invalid");
    if (record(row) && record(row.shadows)) {
      errors.push(...closed(row.shadows, { layer: "string", title: "string" }, "catalog preset shadows"));
      if (row.shadows.layer !== "bundled") errors.push("catalog preset shadow layer is invalid");
    }
  }
  for (const row of Array.isArray(value.verticals) ? value.verticals : []) {
    errors.push(
      ...closed(
        row,
        {
          id: "string",
          title: "string",
          version: "string",
          source: "string",
          available: "boolean",
          valid: "boolean",
          issues: "array",
        },
        "catalog vertical",
      ),
    );
    if (record(row) && row.source !== "builtin") errors.push("catalog vertical source is invalid");
  }
  for (const row of Array.isArray(value.templates) ? value.templates : []) {
    errors.push(
      ...closed(
        row,
        { templateRef: "string", slot: "string", materializeAs: "string", locales: "array" },
        "catalog template",
      ),
    );
    if (record(row) && !stringArray(row.locales)) errors.push("catalog template locales are invalid");
  }
  if (record(value.scaffolds)) {
    errors.push(...closed(value.scaffolds, { task: "array", repository: "array" }, "catalog scaffolds"));
    if (!stringArray(value.scaffolds.task) || !stringArray(value.scaffolds.repository))
      errors.push("catalog scaffold paths are invalid");
  }
  if (!stringArray(value.bundledAgents)) errors.push("catalog bundled agent ids are invalid");
  return errors;
}
export function validateCatalogPreset(value: unknown): readonly string[] {
  const errors = closed(
    value,
    { schema: "string", ok: "boolean", repoId: "string", preset: "object", resolved: "object" },
    "catalog preset detail",
  );
  if (!record(value)) return errors;
  if (value.schema !== "gui-catalog-preset/v1") errors.push("catalog preset detail schema is invalid");
  if (record(value.preset))
    errors.push(
      ...closed(
        value.preset,
        {
          id: "string",
          verticalId: "string",
          version: "null-string",
          extends: "null-string",
          capabilityImports: "array",
        },
        "catalog preset manifest",
      ),
    );
  if (record(value.resolved)) {
    errors.push(
      ...closed(
        value.resolved,
        {
          profile: "object",
          templates: "array",
          documents: "array",
          entrypoints: "array",
          provenance: "object",
          digest: "string",
        },
        "catalog preset resolved",
      ),
    );
    // 包内文档正文(路线 A):逐行闭形状,body 是 GUI 详情页渲染的唯一正文来源。
    for (const row of Array.isArray(value.resolved.documents) ? value.resolved.documents : [])
      errors.push(
        ...closed(
          row,
          {
            slot: "string",
            path: "string",
            body: "string",
            mediaType: "string",
            owner: "string",
            templateRef: "string",
          },
          "catalog preset document",
        ),
      );
  }
  return errors;
}
export function validateCatalogRereadReceipt(value: unknown): readonly string[] {
  const errors = closed(
    value,
    {
      schema: "string",
      ok: "boolean",
      outcome: "string",
      operationId: "string",
      repoId: "string",
      beforeDigest: "string",
      afterDigest: "string",
      observedAt: "string",
      error: "nullable-object",
    },
    "catalog reread receipt",
  );
  if (!record(value)) return errors;
  errors.push(...errorShape(value.error, "catalog reread error"));
  if (
    value.schema !== "catalog-reread-receipt/v1" ||
    !["applied", "op_rejected"].includes(String(value.outcome)) ||
    !digest(value.beforeDigest) ||
    !digest(value.afterDigest)
  )
    errors.push("catalog reread receipt identity is invalid");
  return errors;
}
type ResultValidator = (value: unknown) => readonly string[];
function write<T>(value: T, validate: ResultValidator): T {
  const errors = validate(value);
  if (errors.length) throw new GuiS3ContractError(errors.join("; "));
  return value;
}
export const writeSystemStatus = <T>(value: T): T => write(value, validateSystemStatus),
  writeDaemonControlReceipt = <T>(value: T): T => write(value, validateDaemonControlReceipt),
  writeCatalogSnapshot = <T>(value: T): T => write(value, validateCatalogSnapshot),
  writeCatalogPreset = <T>(value: T): T => write(value, validateCatalogPreset);
export const writeCatalogRereadReceipt = <T>(value: T): T => write(value, validateCatalogRereadReceipt),
  writeTerminalSessionList = <T>(value: T): T => write(value, validateTerminalSessionList),
  writeTerminalControlReceipt = <T>(value: T): T => write(value, validateTerminalControlReceipt);
export const writeTerminalInputAck = <T>(value: T): T => write(value, validateTerminalInputAck),
  writeTerminalDetachAck = <T>(value: T): T => write(value, validateTerminalDetachAck),
  writeTerminalAttach = <T>(value: T): T => write(value, validateTerminalAttach),
  writeTerminalAttachEvent = <T>(value: T): T => write(value, validateTerminalAttachEvent);
