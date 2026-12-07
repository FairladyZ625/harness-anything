import { consumeKnownError } from "../daemon/client.ts";
import {
  renderLedgerAuditExportReceipt,
  renderLedgerAuditVerifyReceipt,
  renderTaskDeliveryCertificateReceipt,
} from "./receipt-render-audit.ts";
import {
  renderPresetAuditReceipt,
  renderPresetListReceipt,
  renderScaffoldReceipt,
  renderVerticalSimulateReceipt,
} from "./receipt-render-preset.ts";
import { renderTaskShow } from "./receipt-render-task-show.ts";
import { renderHumanAttentionReceipt } from "./receipt-render-human-attention.ts";
import { isRecord, nonEmptyText } from "./receipt-render-values.ts";
import { contractMigrationDryRunSummary, renderDispatchRow, renderRuntimeBatchRow } from "../cli-render.ts";
import {
  renderEntityActionExplanation,
  type EntityActionExplanationRenderInput,
} from "./entity-action-explain-render.ts";
import { renderCausalGraph } from "./graph-render.ts";
import { renderTraceReceipt } from "./thin-command-trace.ts";
import { humanError, renderReceiptGuidance } from "./guidance-plane.ts";
import {
  renderScheduleList,
  renderScheduleReckon,
  renderScheduleRuns,
  renderScheduleShow,
} from "./thin-command-schedule.ts";
import { renderTodoList } from "./thin-command-todo.ts";
import { kbCommandRenderers } from "./thin-command-kb.ts";
import { renderSubmissionArtifacts } from "./submission-artifact-export.ts";

export interface RenderedCliReceipt {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

type ReceiptRenderer = (receipt: Record<string, unknown>, explainRequestRefs?: readonly string[]) => string;

const schemaRenderers = new Map<string, ReceiptRenderer>([
  ["task-submission-artifacts/v1", renderSubmissionArtifacts],
  [
    "entity-action-explanation/v1",
    (receipt, explainRequestRefs) =>
      renderEntityActionExplanation(receipt as unknown as EntityActionExplanationRenderInput, explainRequestRefs),
  ],
]);

const commandRenderers = new Map<string, ReceiptRenderer>([
  ["task-create", renderTaskCreate],
  ["task-review-execution", renderReviewRework],
  ["task-rework", renderReviewRework],
  ["task-dispatch-review", renderReviewDispatches],
  ["task-show", (receipt) => renderTaskShow(receipt, parseEvidence(receipt)) ?? renderSuccessfulReceipt(receipt)],
  ["decision-propose", renderDecisionPropose],
  ["preset-list", renderPresetListReceipt],
  [
    "preset-audit",
    (receipt) => renderPresetAuditReceipt(receipt, parseEvidence(receipt)) ?? renderSuccessfulReceipt(receipt),
  ],
  [
    "preset-init",
    (receipt) => renderScaffoldReceipt(receipt, parseEvidence(receipt)) ?? renderSuccessfulReceipt(receipt),
  ],
  ["vertical-list", renderVerticalListReceipt],
  [
    "vertical-init",
    (receipt) => renderScaffoldReceipt(receipt, parseEvidence(receipt)) ?? renderSuccessfulReceipt(receipt),
  ],
  [
    "vertical-simulate",
    (receipt) => renderVerticalSimulateReceipt(receipt, parseEvidence(receipt)) ?? renderSuccessfulReceipt(receipt),
  ],
  ["migrate-import", renderSuccessfulReceipt],
  ["task-contract-migrate", renderSuccessfulReceipt],
  ["dossier-status", (receipt) => String(receipt.evidence)],
  ["dossier-context", (receipt) => String(receipt.evidence)],
  ["dossier-synthesize", (receipt) => String(receipt.evidence)],
  ["doc-show", (receipt) => String(receipt.evidence)],
  ["init", renderInitReceipt],
  ["settings-read", renderSettingsRead],
  ["schedule-list", renderScheduleReceipt],
  ["schedule-reckon", renderScheduleReceipt],
  ["schedule-show", renderScheduleReceipt],
  ["schedule-runs", renderScheduleReceipt],
  ["todo-list", renderTodoList],
  ...kbCommandRenderers(parseEvidence),
  ["squad-list", renderSquadListReceipt],
  ["agent-list", renderAgentListReceipt],
  ["squad-status", renderSquadStatusReceipt],
  ["event-list", renderEventListReceipt],
  [
    "human-attention",
    (receipt) => renderHumanAttentionReceipt(receipt, parseEvidence(receipt), renderSuccessfulReceipt),
  ],
  ["agent-history", renderAgentHistoryReceipt],
  ["agent-diff", renderAgentDiffReceipt],
  ["agent-version-read", renderAgentVersionReceipt],
  ["vertical-kind-list", renderVerticalKindList],
  ["vertical-kind-show", renderVerticalKindShow],
  ["vertical-kind-upsert", renderVerticalKindMutation],
  ["vertical-kind-publish-schema", renderVerticalKindMutation],
  ["vertical-kind-retire", renderVerticalKindMutation],
  ["event-show", renderEventShowReceipt],
  ["ledger-audit-export", (r) => renderLedgerAuditExportReceipt(r, parseEvidence(r)) ?? renderSuccessfulReceipt(r)],
  ["ledger-audit-verify", renderLedgerAuditVerifyReceipt],
  [
    "task-delivery-certificate",
    (r) => renderTaskDeliveryCertificateReceipt(r, parseEvidence(r)) ?? renderSuccessfulReceipt(r),
  ],
  ["graph", (receipt) => renderCausalGraph(receipt) ?? renderSuccessfulReceipt(receipt)],
  ["trace", (receipt) => renderTraceReceipt(receipt) ?? renderSuccessfulReceipt(receipt)],
]);

const preOutcomeCommandRenderers = new Map<string, ReceiptRenderer>([["runtime-batch", renderRuntimeBatchReceipt]]);

export function renderCliReceipt(
  receipt: Record<string, unknown>,
  explainRequestRefs?: readonly string[],
): RenderedCliReceipt {
  const base = renderCliReceiptBase(receipt, explainRequestRefs),
    rendered =
      receipt.status === "accepted_durable"
        ? {
            ...base,
            text: [
              `${base.text}\n${[
                "acceptance: accepted_durable",
                ...(isRecord(receipt.git) ? [gitFacetText(receipt.git)] : []),
                `projection: ${isRecord(receipt.projection) ? String(receipt.projection.state) : "pending"}`,
                ...(isRecord(receipt.wait) ? [`wait: ${String(receipt.wait.state)}`] : []),
              ].join("; ")}`,
              ...renderReceiptNext(receipt.next),
            ].join("\n"),
          }
        : base.stream === "stderr"
          ? { ...base, text: [base.text, ...renderReceiptNext(receipt.next, base.text)].join("\n") }
          : receipt.status === "settled_no_write"
            ? { ...base, text: `${base.text}\nacceptance: settled_no_write` }
            : base,
    daemonBuild =
      receipt.daemonBuild !== null && typeof receipt.daemonBuild === "object" && !Array.isArray(receipt.daemonBuild)
        ? (receipt.daemonBuild as Record<string, unknown>)
        : null,
    warnings = [
      ...(daemonBuild?.code === "daemon_build_stale" && typeof daemonBuild.message === "string"
        ? [daemonBuild.message]
        : []),
      ...(Array.isArray(receipt.warnings)
        ? receipt.warnings.filter((entry): entry is string => nonEmptyText(entry) !== null)
        : []),
      // A dispatch receipt states which instance the selection rule chose and why; the reason is
      // the operator's only evidence that a same-kind sibling was skipped on purpose.
      ...(runtimeSelectionReason(receipt) === null ? [] : [runtimeSelectionReason(receipt)!]),
    ],
    searchLine = runtimeWebSearchLine(receipt),
    mcpLine = runtimeMcpPolicyLine(receipt),
    extras = [
      ...(typeof receipt.steerSupported === "boolean" ? [`steerSupported: ${String(receipt.steerSupported)}`] : []),
      ...(searchLine === null ? [] : [searchLine]),
      ...(mcpLine === null ? [] : [mcpLine]),
      ...warnings.map((warning) => `warning: ${warning}`),
    ];
  return extras.length ? { ...rendered, text: `${rendered.text}\n${extras.join("\n")}` } : rendered;
}

/** The effective native-search tier, in one line. Reads either a dispatch receipt (top-level)
 *  or an instance receipt (`instance.configuration`) and never prints account configuration. */
function runtimeWebSearchLine(receipt: Record<string, unknown>): string | null {
  const instance = isRecord(receipt.instance) ? receipt.instance : null,
    configuration = instance !== null && isRecord(instance.configuration) ? instance.configuration : null,
    value = receipt.webSearch ?? configuration?.webSearch;
  return typeof value === "string" && ["disabled", "cached", "live"].includes(value) ? `web search: ${value}` : null;
}

/** The effective host MCP inheritance policy, in one line. Reads either a dispatch receipt
 *  (top-level) or an instance receipt (`instance.mcpPolicy`). */
function runtimeMcpPolicyLine(receipt: Record<string, unknown>): string | null {
  const instance = isRecord(receipt.instance) ? receipt.instance : null,
    value = receipt.mcpPolicy ?? instance?.mcpPolicy;
  return typeof value === "string" && ["disabled", "inherit"].includes(value) ? `mcp policy: ${value}` : null;
}

/** The dispatch receipt's instance-choice sentence, when the action selected a runtime instance. */
function runtimeSelectionReason(receipt: Record<string, unknown>): string | null {
  const selection = receipt.runtimeSelection;
  if (!isRecord(selection) || typeof selection.reason !== "string" || selection.reason.length === 0) return null;
  const basis = typeof selection.basis === "string" ? ` (${selection.basis})` : "";
  return `runtime instance: ${String(selection.instanceId)}${basis} — ${selection.reason}`;
}

function renderCliReceiptBase(
  receipt: Record<string, unknown>,
  explainRequestRefs?: readonly string[],
): RenderedCliReceipt {
  if (receipt.schema === "audit-verify-receipt/v1")
    return { stream: receipt.ok === true ? "stdout" : "stderr", text: renderLedgerAuditVerifyReceipt(receipt) };
  const schemaRenderer = typeof receipt.schema === "string" ? schemaRenderers.get(receipt.schema) : undefined;
  if (schemaRenderer) return { stream: "stdout", text: schemaRenderer(receipt, explainRequestRefs) };
  if (receipt.schema === "work-settlement-receipt/v1" && isRecord(receipt.work) && Array.isArray(receipt.tasks)) {
    const work = receipt.work;
    return {
      stream: "stdout",
      text: [
        `work ${String(work.taskId)} [${String(work.status)}] ${String(work.title)}`,
        `tasks ${String(work.counts && isRecord(work.counts) ? work.counts.open : 0)} open · ${String(work.settled === true ? "settled" : "in progress")}`,
        ...receipt.tasks
          .filter(isRecord)
          .map((task) => `${String(task.taskId)} [${String(task.status)}] ${String(task.title)}`),
      ].join("\n"),
    };
  }
  if (receipt.command === "edge-join" && Array.isArray(receipt.repositories))
    return {
      stream: receipt.state === "synced" ? "stdout" : "stderr",
      text: renderEdgeJoinReceipt(
        receipt.state,
        receipt.repositories.filter(isRecord),
        isRecord(receipt.windowsDefenderPreflight) ? receipt.windowsDefenderPreflight : undefined,
      ),
    };
  const preOutcomeRenderer =
    typeof receipt.command === "string" ? preOutcomeCommandRenderers.get(receipt.command) : undefined;
  if (preOutcomeRenderer) return { stream: "stdout", text: preOutcomeRenderer(receipt) };
  if (receipt.ok !== true && !(receipt.command === "migrate-import" && typeof receipt.summary === "string")) {
    const error = humanError(receipt);
    return { stream: "stderr", text: `error code=${error.code} hint=${error.hint}` };
  }
  if (receipt.pending === true && typeof receipt.verificationUri === "string" && typeof receipt.userCode === "string")
    return {
      stream: "stdout",
      text: `Open ${String(receipt.managedVerificationUri ?? receipt.verificationUri)}\nEnter code: ${receipt.userCode}\nExpires: ${new Date(Number(receipt.expiresAt)).toISOString()}\nWaiting for browser approval…`,
    };
  if (typeof receipt.authenticated === "boolean")
    return {
      stream: "stdout",
      text: receipt.authenticated
        ? `Signed in as ${String(receipt.personId)}\n${sessionExpiryText(receipt.expiresAt)}`
        : "Signed out.",
    };
  const commandRenderer = typeof receipt.command === "string" ? commandRenderers.get(receipt.command) : undefined;
  if (commandRenderer) return { stream: "stdout", text: commandRenderer(receipt) };
  if (Array.isArray(receipt.dispatches)) return { stream: "stdout", text: renderDispatches(receipt.dispatches) };
  return { stream: "stdout", text: renderSuccessfulReceipt(receipt) };
}

function renderEdgeJoinReceipt(
  state: unknown,
  repositories: readonly Record<string, unknown>[],
  windowsDefenderPreflight?: Record<string, unknown>,
): string {
  const lines = [`edge-join: ${String(state)}`];
  const missingOrigins: string[] = [];
  for (const row of repositories) {
    const repoId = String(row.repoId),
      workspace = nonEmptyText(row.workspaceRoot);
    if (row.ok === true) {
      lines.push(`  ${repoId}: synced${workspace ? ` (${workspace})` : ""}`);
      continue;
    }
    const error = humanError(row);
    lines.push(`  ${repoId}: ${error.code}${workspace ? ` (${workspace})` : ""}`, `    ${error.hint}`);
    if (typeof row.centerOrigin === "string") lines.push(`    Center Git origin: ${row.centerOrigin}`);
    if (row.needsOrigin === true) missingOrigins.push(`--origin "${repoId}=<reachable-git-url>"`);
  }
  if (missingOrigins.length)
    lines.push(
      `Retry: ha edge join "<invite-link>" ${missingOrigins.join(" ")}`,
      "Use the original --root and --quota-bytes options if supplied.",
    );
  if (
    windowsDefenderPreflight &&
    windowsDefenderPreflight.skipped !== true &&
    windowsDefenderPreflight.status !== "covered" &&
    windowsDefenderPreflight.realTimeProtectionEnabled !== false &&
    typeof windowsDefenderPreflight.summary === "string"
  ) {
    lines.push(`  windows-defender: ${windowsDefenderPreflight.summary}`);
    if (typeof windowsDefenderPreflight.remediationCommand === "string")
      lines.push(`    Elevated PowerShell: ${windowsDefenderPreflight.remediationCommand}`);
  }
  return lines.join("\n");
}

function renderReviewRework(receipt: Record<string, unknown>): string {
  const steps = Array.isArray(receipt.steps) ? receipt.steps.filter(isRecord) : [],
    continuation = isRecord(receipt.continuation) ? receipt.continuation : null,
    // The rework worker dispatch the changes_requested verdict triggered rides the continuation.
    workerLine = continuation
      ? `worker: ${String(continuation.mode)}; ${String(continuation.outcome)}${typeof continuation.dispatchId === "string" ? `; dispatch: ${continuation.dispatchId}` : ""}`
      : null;
  return [
    renderSuccessfulReceipt(receipt),
    ...(workerLine === null ? [] : [workerLine]),
    ...steps
      .filter((step) => step.outcome === "failed" || step.outcome === "op_rejected")
      .map((step) => `worker dispatch failed: ${humanError(step).hint}`),
  ].join("\n");
}

function renderTaskCreate(receipt: Record<string, unknown>): string {
  if (
    typeof receipt.presetId !== "string" ||
    typeof receipt.profileId !== "string" ||
    typeof receipt.outputShape !== "string" ||
    !Array.isArray(receipt.completionGates)
  )
    return String(receipt.summary ?? "task-create: applied");
  const guidance = renderReceiptGuidance(receipt);
  if (guidance.length === 0) throw new TypeError("Task create receipt has no declared guidance.");
  return [
    String(receipt.summary),
    `preset: ${receipt.presetId}/${receipt.profileId}`,
    `outputShape: ${receipt.outputShape}`,
    `completionGates: ${JSON.stringify(receipt.completionGates)}`,
    ...guidance,
    ...renderReceiptNext(receipt.next),
  ].join("\n");
}

function renderSettingsRead(receipt: Record<string, unknown>): string {
  const settings = isRecord(receipt.settings) ? receipt.settings : null,
    nested =
      settings === null
        ? []
        : Object.entries(settings).flatMap(([key, value]) =>
            isRecord(value) ? nestedSettingsLines(value, [key]) : [],
          ),
    lastChanged = receipt.lastChanged;
  return [
    renderSuccessfulReceipt(receipt),
    ...nested,
    lastChanged === "initial"
      ? "lastChanged=initial"
      : isRecord(lastChanged)
        ? `lastChanged=${String(lastChanged.occurredAt)} by=${String(lastChanged.actor)} revision=${String(lastChanged.revision)}`
        : "lastChanged=unavailable",
  ].join("\n");
}

/** One `a.b.c: value` line per set nested settings field, in the settings object's key order.
 * Top-level scalars stay on the summary line and top-level structured arrays (the gate witness
 * mappings) are not leaf fields, so only nested objects expand. */
function nestedSettingsLines(node: Record<string, unknown>, prefix: readonly string[]): readonly string[] {
  return Object.entries(node).flatMap(([key, value]) => {
    const path = [...prefix, key];
    if (isRecord(value)) return nestedSettingsLines(value, path);
    return [`${path.join(".")}: ${nestedSettingsValueText(value)}`];
  });
}

function nestedSettingsValueText(value: unknown): string {
  return Array.isArray(value) ? (value.length ? value.map(String).join("; ") : "none") : String(value);
}

function renderDecisionPropose(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt),
    summary = renderSuccessfulReceipt(receipt);
  if (typeof payload?.decisionId !== "string") return summary;
  // Acceptance's evidence floor rejects a claim set with no claim-to-evidence edge, so the
  // proposal receipt names the edge command up front instead of letting accept fail later.
  return [
    summary,
    `next: ha explain decision/${payload.decisionId}`,
    `next: ha relation relate --source-ref decision/${payload.decisionId}/<claim-id> --target-ref fact/<fact-id> --type evidenced-by --rationale <why> --expected-version 0` +
      " (accept requires an evidenced claim, or --judgment-only)",
  ].join("\n");
}

function renderVerticalListReceipt(receipt: Record<string, unknown>): string {
  const rows = JSON.parse(String(receipt.evidence)) as Array<Record<string, unknown>>;
  if (rows.length === 0) return "No verticals available.";
  return rows
    .map((row) => {
      const id = String(row.id),
        title = String(row.title ?? id),
        layer = String(row.layer ?? "builtin"),
        badges = [
          layer,
          ...(row.default === true ? ["default"] : []),
          ...(row.shadows ? [`shadows ${String(row.shadows)}`] : []),
        ].join(", "),
        valid = row.valid === true ? "valid" : "invalid";
      return [
        `${id} — ${title} (${badges})`,
        `  valid: ${valid}`,
        `  source: ${String(row.source ?? "unavailable")}`,
        `  next: ha preset list --vertical ${id}`,
      ].join("\n");
    })
    .join("\n");
}

function renderRuntimeBatchReceipt(receipt: Record<string, unknown>): string {
  const dispatches = Array.isArray(receipt.dispatches) ? receipt.dispatches : [];
  return dispatches.length ? dispatches.map(renderRuntimeBatchRow).join("\n") : "No batch dispatches.";
}

/** Review-dispatch steps carry the reviewed task, the actual agent and runtime instance, and an outcome. */
function renderReviewDispatches(receipt: Record<string, unknown>): string {
  const steps = (Array.isArray(receipt.dispatches) ? receipt.dispatches : []) as readonly Record<string, unknown>[];
  return [
    String(receipt.summary),
    ...steps.map((step) =>
      [step.taskId, step.outcome, step.agentId, step.instanceId, step.dispatchId, step.runtimeSessionId, step.error]
        .filter((cell) => cell !== undefined)
        .map(String)
        .join("\t"),
    ),
  ].join("\n");
}

function renderDispatches(dispatches: readonly unknown[]): string {
  return dispatches.length ? dispatches.map(renderDispatchRow).join("\n") : "No dispatches.";
}

function renderScheduleReceipt(receipt: Record<string, unknown>): string {
  return (
    renderScheduleList(receipt) ??
    renderScheduleReckon(receipt) ??
    renderScheduleShow(receipt) ??
    renderScheduleRuns(receipt) ??
    renderSuccessfulReceipt(receipt)
  );
}

function renderSquadListReceipt(receipt: Record<string, unknown>): string {
  const parsed = parseEvidence(receipt);
  if (!parsed || parsed.schema !== "squad-list/v1" || !Array.isArray(parsed.squads))
    return renderSuccessfulReceipt(receipt);
  return parsed.squads.length === 0 ? "No squads." : parsed.squads.map(squadListColumns).join("\n");
}

function renderAgentListReceipt(receipt: Record<string, unknown>): string {
  const parsed = parseEvidence(receipt);
  if (!parsed || parsed.schema !== "agent-list/v1" || !Array.isArray(parsed.agents))
    return renderSuccessfulReceipt(receipt);
  const rows = parsed.agents.map((value) => {
    if (!isRecord(value) || typeof value.id !== "string") throw new TypeError("Agent list row is invalid.");
    if (value.state === "invalid") return [value.id, "", "", "invalid"].join("\t");
    return [value.id, String(value.name ?? ""), String(value.scope ?? "shared"), String(value.role ?? "worker")].join(
      "\t",
    );
  });
  return ["ID\tNAME\tSCOPE\tROLE", ...(rows.length ? rows : ["No agents."])].join("\n");
}

function renderSquadStatusReceipt(receipt: Record<string, unknown>): string {
  const leaders = Array.isArray(receipt.leaders) ? receipt.leaders : [],
    workers = Array.isArray(receipt.workers) ? receipt.workers : [];
  return [
    String(receipt.summary ?? "squad-status"),
    ...leaders.map((turn, index) => squadAttemptLine("leader", index + 1, turn)),
    ...workers.map((attempt, index) => squadAttemptLine("worker", index + 1, attempt)),
  ].join("\n");
}

function squadAttemptLine(kind: string, index: number, value: unknown): string {
  if (!isRecord(value)) throw new TypeError(`Squad ${kind} metrics are invalid.`);
  // The daemon receipt derives every attempt status from one source (squadAttemptStatus);
  // a missing status here is a broken contract, not a display fallback.
  if (typeof value.status !== "string") throw new TypeError(`Squad ${kind} status is missing.`);
  const usage = isRecord(value.tokenUsage) ? value.tokenUsage : {},
    rejection = typeof value.rejection === "string" && value.rejection !== "" ? ` rejection=${value.rejection}` : "";
  return (
    `${kind} ${String(value.turnId ?? value.attemptId ?? index)}: status=${value.status}` +
    ` tokens=${String(usage.input ?? 0)}in/${String(usage.output ?? 0)}out` +
    ` tools=${String(value.toolCallCount ?? 0)} compacted=${String(value.compacted ?? false)}` +
    rejection
  );
}

function renderEventListReceipt(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "event-list/v1" || !Array.isArray(payload.rows))
    return renderSuccessfulReceipt(receipt);
  const lines = payload.rows.map((row) => {
      if (!isRecord(row) || !isRecord(row.actor)) throw new TypeError("Event list row is invalid.");
      const actor = typeof row.actor.executorId === "string" ? row.actor.executorId : row.actor.personId;
      return [row.revision, row.occurredAt, row.type, row.opId, actor].map((value) => String(value ?? "")).join(" | ");
    }),
    nextCursor = isRecord(payload.page) && typeof payload.page.nextCursor === "string" ? payload.page.nextCursor : null;
  return [
    ...(lines.length ? lines : ["No events."]),
    ...(nextCursor === null ? [] : [`more: use --cursor ${nextCursor}`]),
  ].join("\n");
}

function renderAgentHistoryReceipt(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "agent-history/v1" || !Array.isArray(payload.versions))
    return renderSuccessfulReceipt(receipt);
  const lines = payload.versions.map((row) => {
    if (!isRecord(row) || !isRecord(row.actor)) throw new TypeError("Agent history row is invalid.");
    const actor = typeof row.actor.executorId === "string" ? row.actor.executorId : row.actor.personId;
    return [
      row.current === true ? "*" : " ",
      row.revision,
      row.occurredAt,
      row.opId,
      actor,
      typeof row.sha256 === "string" ? row.sha256.slice(0, 12) : "",
      row.summary ?? "",
    ]
      .map((value) => String(value ?? ""))
      .join(" | ");
  });
  return [
    ...(lines.length ? lines : ["No declaration versions."]),
    ...(payload.nextCursor === null || payload.nextCursor === undefined
      ? []
      : [`more: use --cursor ${String(payload.nextCursor)}`]),
    `expected-version=${String(payload.revision)}`,
  ].join("\n");
}

function renderAgentDiffReceipt(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "agent-diff/v1" || !Array.isArray(payload.fields))
    return renderSuccessfulReceipt(receipt);
  const from = isRecord(payload.from) ? payload.from : {},
    to = isRecord(payload.to) ? payload.to : {},
    lines = [`${String(from.revision)} -> ${String(to.revision)}`];
  for (const field of payload.fields) {
    if (!isRecord(field)) throw new TypeError("Agent diff field is invalid.");
    if (Array.isArray(field.lines)) {
      lines.push(`${String(field.field)}:`);
      for (const line of field.lines) {
        if (!isRecord(line)) continue;
        lines.push(`${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "} ${String(line.text ?? "")}`);
      }
      continue;
    }
    if (Array.isArray(field.added) || Array.isArray(field.removed)) {
      lines.push(
        `${String(field.field)}: +${JSON.stringify(field.added ?? [])} -${JSON.stringify(field.removed ?? [])}`,
      );
      continue;
    }
    lines.push(`${String(field.field)}: ${JSON.stringify(field.from ?? null)} -> ${JSON.stringify(field.to ?? null)}`);
  }
  if (payload.fields.length === 0) lines.push("no field differences");
  if (payload.truncated === true) lines.push("truncated: true");
  return lines.join("\n");
}

function renderAgentVersionReceipt(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "agent-version/v1" || !isRecord(payload.version))
    return renderSuccessfulReceipt(receipt);
  const version = payload.version,
    current = isRecord(payload.current) ? payload.current : {};
  return [
    `revision ${String(version.revision)}${version.current === true ? " (current)" : ""}`,
    `sha256 ${String(version.sha256)}`,
    `current ${String(current.revision)} / ${String(current.sha256)}`,
    JSON.stringify(payload.declaration ?? null, null, 2),
  ].join("\n");
}

function renderEventShowReceipt(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  return payload?.event !== undefined ? JSON.stringify(payload.event, null, 2) : renderSuccessfulReceipt(receipt);
}

function renderVerticalKindList(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "vertical-kind-list/v1" || !Array.isArray(payload.kinds))
    return renderSuccessfulReceipt(receipt);
  const lines = payload.kinds.filter(isRecord).map(verticalKindRowLine);
  return [
    ...(lines.length ? lines : ["No declared Artifact kinds."]),
    `declarationRevision=${String(payload.declarationRevision)}`,
  ].join("\n");
}

function renderVerticalKindShow(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt),
    kind = payload && payload.schema === "vertical-kind-show/v1" && isRecord(payload.kind) ? payload.kind : null;
  if (!payload || kind === null) return renderSuccessfulReceipt(receipt);
  const versions = Array.isArray(kind.schemaVersions) ? kind.schemaVersions.filter(isRecord) : [],
    latest = versions.at(-1),
    relations = Array.isArray(kind.relations) ? kind.relations : [];
  return [
    verticalKindRowLine(kind),
    `attributes=${JSON.stringify(latest?.attributes ?? {})}`,
    `relations=${JSON.stringify(relations)}`,
    `declarationRevision=${String(payload.declarationRevision)}`,
  ].join("\n");
}

function verticalKindRowLine(kind: Record<string, unknown>): string {
  const versions = Array.isArray(kind.schemaVersions) ? kind.schemaVersions.filter(isRecord) : [],
    newest = versions.at(-1);
  return [
    String(kind.kindId),
    String(kind.id),
    `revision=${String(kind.revision ?? "-")}`,
    `schemaVersion=${String(newest?.version ?? "-")}`,
    kind.retired === true ? "retired" : "active",
  ].join(" | ");
}

/** The receipt names the opaque identity and the new canonical revision, which the next fence uses. */
function renderVerticalKindMutation(receipt: Record<string, unknown>): string {
  const payload = parseEvidence(receipt);
  if (!payload || payload.schema !== "vertical-declaration-result/v1") return renderSuccessfulReceipt(receipt);
  return [
    `${String(receipt.command ?? "vertical-kind")}: ${String(receipt.outcome ?? "applied")}`,
    `kindId=${String(payload.kindId ?? "-")}`,
    `kindRef=${String(payload.kindRef ?? "-")}`,
    `kindVersion=${String(payload.kindVersion ?? "-")}`,
    `revision=${String(receipt.revision ?? payload.revision ?? "-")}`,
  ].join("\n");
}

function squadListColumns(value: unknown): string {
  if (!isRecord(value) || typeof value.id !== "string") throw new TypeError("Squad list row is invalid.");
  if (value.state === "invalid") {
    if (!isRecord(value.error) || typeof value.error.code !== "string" || typeof value.error.hint !== "string")
      throw new TypeError("Degraded Squad list row is missing its structured error.");
    return [value.id, value.state, `${value.error.code}: ${value.error.hint}`].join("\t");
  }
  return value.id;
}

// An offline session has no locally inferred deadline (the daemon reports expiresAt null); the
// provider decides at renewal, so null renders as an honest line, not Number(null)'s 1970 epoch.
function sessionExpiryText(expiresAt: unknown): string {
  return expiresAt === null
    ? "Session expires: no locally known deadline (offline session; renewed by the identity provider)"
    : `Session expires: ${new Date(Number(expiresAt)).toISOString()}`;
}

// The git facet is the daemon's ledger-to-git publication channel (the harness outbox commits),
// not the caller's own working tree; it lags the durable SQLite acceptance, so "pending" here
// names only that publication queue.
function gitFacetText(git: Record<string, unknown>): string {
  const commitSha = typeof git.commitSha === "string" && /^[0-9a-f]{40}$/u.test(git.commitSha) ? git.commitSha : null;
  return commitSha === null
    ? `git(harness-outbox): ${String(git.state ?? "pending")}`
    : `git(harness-outbox): committed ${commitSha.slice(0, 7)}`;
}

// Lifecycle receipts carry { command, reason }; completion guidance (submit rejections, completion
// blockers) carries the kernel's CompletionNext { action, reason, ... }.
function renderReceiptNext(next: unknown, renderedText = ""): readonly string[] {
  if (!Array.isArray(next)) return [];
  return next.flatMap((entry) => {
    const command = isRecord(entry) ? (nonEmptyText(entry.command) ?? nonEmptyText(entry.action)) : null;
    if (command === null) throw new TypeError("Receipt next entries must carry a command or action.");
    if (renderedText.includes(command)) return [];
    const reason = isRecord(entry) ? nonEmptyText(entry.reason) : null;
    return [reason === null || renderedText.includes(reason) ? `next: ${command}` : `next: ${command} (${reason})`];
  });
}

function renderInitReceipt(receipt: Record<string, unknown>): string {
  return [
    String(receipt.summary),
    `outcome: ${receipt.outcome ?? "applied"}`,
    ...["created", "updated", "preserved", "drifted"].map((key) => `${key}: ${JSON.stringify(receipt[key] ?? [])}`),
    `commit: ${String(receipt.commit ?? "none")}`,
    `next: ${String(receipt.next ?? "")}`,
  ].join("\n");
}

function renderSuccessfulReceipt(receipt: Record<string, unknown>): string {
  const text = String(
    contractMigrationDryRunSummary(receipt) ??
      receipt.summary ??
      `${receipt.command ?? "command"}: ${receipt.outcome ?? "applied"}`,
  );
  // Settlement-none publications (task-push) never reach the accepted_durable branch
  // that renders `next` after the acceptance line, so they get the lane here instead.
  const advice = isRecord(receipt.riskTierAdvice)
    ? [
        `risk tier suggestion: ${String(receipt.riskTierAdvice.suggestedTier)} ` +
          `(profile: ${String(receipt.riskTierAdvice.profileId)})`,
        ...((Array.isArray(receipt.riskTierAdvice.reasons) ? receipt.riskTierAdvice.reasons : []) as string[]).map(
          (reason) => `  reason: ${reason}`,
        ),
      ]
    : [];
  const assessment = isRecord(receipt.riskTierAssessment)
    ? [
        receipt.riskTierAssessment.declaredTier === receipt.riskTierAssessment.effectiveTier
          ? `risk tier assessed: ${String(receipt.riskTierAssessment.effectiveTier)} (declared)`
          : `risk tier raised: ${String(receipt.riskTierAssessment.declaredTier)} -> ${String(receipt.riskTierAssessment.effectiveTier)}`,
        ...(
          (Array.isArray(receipt.riskTierAssessment.reasons) ? receipt.riskTierAssessment.reasons : []) as string[]
        ).map((reason) => `  reason: ${reason}`),
      ]
    : [];
  if (receipt.status === "accepted_durable") return [text, ...advice, ...assessment].join("\n");
  return [text, ...advice, ...assessment, ...renderReceiptNext(receipt.next, text)].join("\n");
}

function parseEvidence(receipt: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof receipt.evidence !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(receipt.evidence);
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}
