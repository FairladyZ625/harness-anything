import { cliOperationalPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { AGENDA_PIN_CRITERIA } from "@harness-anything/daemon/internal/protocol/daemon-protocol-vocabulary";

type GuidanceArgs = Readonly<Record<string, unknown>>;
type GuidanceTemplate = (args: GuidanceArgs) => string;

// 结论句先行的记录纪律(业主 2026-09-30):Agent 总把「At commit 3c6e7594…」这类取证
// 细节写进 fact 的第一句,工作页收束后每条只露第一句,取证细节应放 --source。
// 74 列(CJK 2 列、ASCII 1 列)是 canonical 台账 2659 条存量事实首句宽度的 p25——
// 最短的四分之一过关,其余连同 SHA/路径领起的一律被提醒,只提示不拒绝。
export const FACT_FIRST_SENTENCE_LIMIT = cliOperationalPolicy.defaultValue.guidance.factColumns;

/**
 * `ha fact record` receipts advise conclusion-first statements: the hint rides the receipt's
 * guidance array, so `--json` readers and the rendered receipt see one shape. It fires when the
 * first sentence spans more display columns than the guide, or opens with forensic detail
 * (a bare commit SHA, a path, or an "At commit/base/merged/HEAD" lead) — the statement itself is
 * never rejected.
 */
export function withFactStatementGuidance(
  receipt: Record<string, unknown>,
  action: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (String(action.kind) !== "fact-record") return receipt;
  const statement = action.statement;
  if (typeof statement !== "string" || statement.length === 0) return receipt;
  const firstSentence = factFirstSentence(statement);
  if (displayColumns(firstSentence) <= FACT_FIRST_SENTENCE_LIMIT && !opensWithForensicDetail(firstSentence))
    return receipt;
  const guidance = Array.isArray(receipt.guidance) ? receipt.guidance : [];
  return {
    ...receipt,
    guidance: [
      ...guidance,
      { kind: "fact-statement", args: { width: displayColumns(firstSentence), limit: FACT_FIRST_SENTENCE_LIMIT } },
    ],
  };
}

/** The conclusion sentence shown first: up to the first 。/；/;/./newline; empty falls back whole. */
export function factFirstSentence(statement: string): string {
  const cut = statement.split(/[。；;.\n]/u, 1)[0] ?? statement;
  const trimmed = cut.trim();
  return trimmed === "" ? statement.trim() : trimmed;
}

/** Display columns: East Asian wide/fullwidth glyphs count 2, everything else 1. */
export function displayColumns(text: string): number {
  let width = 0;
  for (const glyph of text)
    width +=
      /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(
        glyph,
      )
        ? 2
        : 1;
  return width;
}

// 标题只写一个重点(业主 2026-09-30):创建类回执对超宽标题追加一条提示,只提示不拒绝。
// 56 列(≈28 个 CJK 字符)恰为 canonical 台账 4075 条存量标题的 p25——最短的四分之一过关,
// 其余被提醒,与「Agent 总是把名字写得很长」的现状对齐。
export const TITLE_FOCUS_LIMIT = cliOperationalPolicy.defaultValue.guidance.titleColumns;

/**
 * Creation receipts advise on over-wide titles: the hint rides the same guidance array the daemon
 * declared entries use, so `--json` readers and the rendered receipt see one shape. The title comes
 * from the dispatched action (`--title` flag or `--json-input` packet); `--from-file` packets are
 * read by the daemon and stay unhinted. `ha work create` forwards as the task-create action kind.
 */
export function withTitleFocusGuidance(
  receipt: Record<string, unknown>,
  action: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const kind = String(action.kind);
  if (kind !== "task-create" && kind !== "decision-propose") return receipt;
  const title = titleOfAction(action);
  if (title === null) return receipt;
  const width = displayColumns(title);
  if (width <= TITLE_FOCUS_LIMIT) return receipt;
  const guidance = Array.isArray(receipt.guidance) ? receipt.guidance : [];
  return {
    ...receipt,
    guidance: [...guidance, { kind: "title-focus", args: { width, limit: TITLE_FOCUS_LIMIT } }],
  };
}

function titleOfAction(action: Readonly<Record<string, unknown>>): string | null {
  if (typeof action.title === "string" && action.title.length > 0) return action.title;
  // `@-` reads stdin, which is gone by now; inline JSON already passed the daemon, so it parses.
  if (typeof action.jsonInput !== "string" || !action.jsonInput.trimStart().startsWith("{")) return null;
  const parsed: unknown = JSON.parse(action.jsonInput);
  const title =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).title
      : undefined;
  return typeof title === "string" && title.length > 0 ? title : null;
}

/** Forensic detail leading the sentence: a bare SHA, a path token, or an "At commit …" lead. */
function opensWithForensicDetail(sentence: string): boolean {
  return (
    /^[0-9a-f]{7,40}(?![0-9a-f])/iu.test(sentence) ||
    /^at\s+(commit|base|merged|head|sha)\b/iu.test(sentence) ||
    /^[^\s]*\//u.test(sentence)
  );
}

const guidanceTemplates = new Map<string, GuidanceTemplate>([
  [
    "*:title-focus",
    (args) =>
      `title: keep one focus only — this title spans ${numberArg(args, "width")} columns (guide: within ` +
      `${numberArg(args, "limit")}); move the explanation after a colon, parenthetical supplements, and ` +
      "decision/PR numbers into the plan's Brief/Context (Decisions: the body)",
  ],
  [
    "task-create:repository-diff-contract",
    (args) => {
      const presets = Array.isArray(args.artifactPresets)
        ? args.artifactPresets.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        : [];
      return (
        "contract: repository-diff requires a committable public-repository diff and real CI. " +
        (presets.length === 1
          ? `For a task-package-only report or decision, use the task-package-artifact preset ${presets[0]}.`
          : presets.length > 1
            ? `For a task-package-only report or decision, use a task-package-artifact preset (${presets.join(", ")}).`
            : "For a task-package-only report or decision, use a task-package-artifact preset declared by this vertical.")
      );
    },
  ],
  ["task-create:task-create-publish", () => "next: remove --dry-run to publish this exact resolved scaffold"],
  [
    "task-create:task-create-start",
    (args) =>
      `next: run ha task start ${textArg(args, "taskId")} once the plan is canonical — a plan passed as ` +
      "--plan-file is already in this write; a hand-edited task_plan.md still needs ha doc sync --submit " +
      "--task <task-id> " +
      "from the task's executor or a human principal first",
  ],
  ["task-create:receipt-query", (args) => `next: ha receipt show ${textArg(args, "opId")}`],
  [
    "task-create:edit-plan",
    (args) =>
      `plan: ha task create --plan-file <markdown> lands the plan in the same create write; or hand-edit ` +
      `${textArg(args, "packagePath")}/task_plan.md; keep the preset's required section headings for ` +
      "task start, but reorder or add sections freely — only machine-managed frontmatter is frozen",
  ],
  [
    "task-create:task-artifacts",
    (args) =>
      "artifacts: persist supplementary context, research notes, design drafts, worker prompts, and review " +
      `evidence under ${textArg(args, "packagePath")}/artifacts/; consider landing any extra information or ` +
      "background materials here beyond task_plan.md",
  ],
  [
    "*:pin-agenda",
    (args) =>
      "entityId" in args
        ? `agenda: pin only if ${AGENDA_PIN_CRITERIA} — ha pin ${textArg(args, "entityKind")}/${textArg(args, "entityId")}.`
        : `agenda: pin only if ${AGENDA_PIN_CRITERIA}. Capacity is ${numberArg(args, "used")}/${numberArg(args, "limit")}; ` +
          "unpin stale attention first.",
  ],
  [
    "task-create:ledger-managed",
    (args) =>
      `ledger: ${stringListArg(args, "fields").join(" and ")} are coordinator-managed; update them through ha doc sync`,
  ],
  [
    "failure:validation",
    (args) =>
      `Validation failed for entity=${textArg(args, "entity")} field=${textArg(args, "field")}; ` +
      `actual=${textArg(args, "actual")}; ${textArg(args, "expectation")}.`,
  ],
  [
    "failure:workspace-boundary",
    (args) =>
      `${textArg(args, "field")} must name a readable UTF-8 file inside workspace root ` +
      `${textArg(args, "workspaceRoot")}; for example harness/tasks/<task-id>/artifacts/input.md.`,
  ],
  ["failure:missing-sections", renderMissingSections],
  [
    "failure:materialization-failed",
    (args) =>
      `SQLite-to-Git publication failed: reason=${textArg(args, "reason")} ` +
      `lastCheckpointRevision=${numberArg(args, "lastCheckpointRevision")} ` +
      `lastCheckpointAt=${nullableTextArg(args, "lastCheckpointAt")} ` +
      `pendingWalEvents=${numberArg(args, "pendingWalEvents")} lastError=${textArg(args, "lastError")}. ` +
      "Repair the cause, then query the accepted operation id and wait for git_verified.",
  ],
  [
    "failure:materialization-retrying",
    (args) =>
      `SQLite-to-Git publication is retrying: waited=${numberArg(args, "retryElapsedMs")}ms ` +
      `lastCheckpointRevision=${numberArg(args, "lastCheckpointRevision")} ` +
      `lastCheckpointAt=${nullableTextArg(args, "lastCheckpointAt")} ` +
      `pendingWalEvents=${numberArg(args, "pendingWalEvents")} lastError=${textArg(args, "lastError")}. ` +
      "Accepted commands remain durable in SQLite. Query the same operation id and wait for git_verified.",
  ],
  [
    "failure:invalid-enum",
    (args) =>
      `${textArg(args, "field")} must be one of ${stringListArg(args, "allowedValues").join(", ")}; ` +
      `received ${textArg(args, "actual")}.`,
  ],
  [
    "failure:failure",
    () =>
      "No remediation was recorded for this rejection; rerun the command with --json to read the full " +
      "receipt, then correct the command input and retry.",
  ],
  [
    "failure:unmet-criteria",
    (args) =>
      `Unmet criteria: ${(args.criteria as readonly { readonly ref: string; readonly explain: string }[])
        .map((entry) => `${entry.ref} — ${entry.explain}`)
        .join("; ")}`,
  ],
  ["*:retry-receipt", (args) => `next: ha receipt show ${textArg(args, "opId")}`],
  ["*:run-command", (args) => `next: ${textArg(args, "command")}`],
  ["*:remove-dry-run", (args) => `next: remove --dry-run and rerun ${textArg(args, "command")}`],
  ["*:no-action", () => "next: no action required"],
  [
    "*:fact-statement",
    (args) =>
      `fact: lead with one checkable conclusion — the first sentence spans ${numberArg(args, "width")} columns ` +
      `or opens with a commit SHA/path (guide: within ${numberArg(args, "limit")}); move commit SHAs, commands, ` +
      "and file paths into --source",
  ],
  [
    "failure:fact-type-unregistered",
    () =>
      "Fact domain types must be registered before use; run ha fact type register <type> --source <source>, " +
      "then retry this command.",
  ],
  [
    "failure:daemon-stopping",
    () =>
      "The daemon is draining its write queues before it exits and admits no new work; it releases its " +
      "endpoint, pid file and singleton lock together when the drain finishes. Run ha daemon status --diagnostics to see " +
      "what is still draining, then retry — the next command starts the replacement daemon.",
  ],
  [
    "failure:squad-leader",
    (args) => `Leader dispatch rejected: code=${textArg(args, "code")} hint=${textArg(args, "hint")}`,
  ],
  ["cli:flag-value", (args) => `${textArg(args, "name")} is a flag and takes no value.`],
  ["cli:duplicate-input", (args) => `${textArg(args, "name")} may appear once.`],
  ["cli:unknown-input", (args) => `Unknown option ${textArg(args, "name")}. Run ${textArg(args, "helpCommand")}.`],
  ["cli:missing-input", renderMissingInput],
  ["cli:invalid-input", renderInvalidInput],
  ["cli:run-help", (args) => `Run ${textArg(args, "helpCommand")}.`],
  ["cli:direct-daemon-failure", (args) => textArg(args, "message")],
  ["cli:daemon-connection-failure", (args) => `Local daemon request failed. Cause: ${textArg(args, "message")}`],
  ["cli:daemon-build-stale", () => "Restart the local daemon so its build matches this CLI, then retry the command."],
  [
    "cli:daemon-restarting",
    (args) =>
      `daemon is restarting (old build -> new build); waited ${numberArg(args, "waitedSeconds")}s but it is not ready`,
  ],
  [
    "cli:daemon-target-conflict",
    (args) =>
      `Daemon target conflict: injected target endpoint=${JSON.stringify(textArg(args, "endpoint"))} ` +
      `userRoot=${JSON.stringify(textArg(args, "userRoot"))} daemonId=${JSON.stringify(textArg(args, "daemonId"))} ` +
      `repoId=${JSON.stringify(args.repoId ?? null)} canonicalRoot=${JSON.stringify(args.canonicalRoot ?? null)}; ` +
      `resolved registry target endpoint=${JSON.stringify(textArg(args, "expected"))} ` +
      `userRoot=${JSON.stringify(textArg(args, "userRoot"))} daemonId=${JSON.stringify(textArg(args, "daemonId"))} ` +
      `repoId=${JSON.stringify(args.repoId ?? null)} canonicalRoot=${JSON.stringify(args.canonicalRoot ?? null)}. ` +
      "Unset HARNESS_DAEMON_ENDPOINT to use the resolved registry target, or restore the original " +
      "HARNESS_DAEMON_USER_ROOT and HARNESS_DAEMON_ID before retrying.",
  ],
  // A dispatched runtime has one route: the daemon that launched it bound the relay, repo and
  // canonical root together. Reading the host registry, deriving the implicit user socket, or
  // starting a daemon would each answer for a repo the dispatch never named.
  [
    "cli:daemon-registry-unreadable",
    (args) =>
      `The local daemon registry could not be read, so no workspace route was resolved: ` +
      `${textArg(args, "message")}. ` +
      "The daemon may be running: repair that file's permissions or contents under the daemon user " +
      "root, or point HARNESS_DAEMON_USER_ROOT at the user root that owns it, then retry.",
  ],
  [
    "cli:daemon-relay-route",
    (args) =>
      `Relay daemon route rejected: ${textArg(args, "reason")}. ` +
      `endpoint=${JSON.stringify(args.endpoint ?? null)} repoId=${JSON.stringify(args.repoId ?? null)} ` +
      `canonicalRoot=${JSON.stringify(args.canonicalRoot ?? null)}. ` +
      "The dispatching daemon injects HARNESS_DAEMON_ENDPOINT, HARNESS_DAEMON_REPO_ID and " +
      "HARNESS_CANONICAL_ROOT together; restore that injection instead of falling back to the host daemon socket.",
  ],
  [
    "cli:explain-usage",
    () =>
      "Use ha explain task|person|squad|<artifact-type@version> for a catalog, or ha explain <entity-ref>... " +
      "for objects.",
  ],
  ["cli:task-explain-overlay", () => "Use ha task --help --explain task/<task-id> with exactly one Task ref."],
  [
    "cli:explain-action-remedy",
    (args) => `Resolve the listed criteria or authorization decision, then retry ${textArg(args, "usage")}.`,
  ],
  [
    "cli:unsupported-command",
    (args) => {
      const domain = optionalTextArg(args, "domain"),
        verb = optionalTextArg(args, "verb"),
        domains = stringListArg(args, "domains");
      if (!domain) return `No command domain was named; use one of ${domains.join(", ")}.`;
      if (!domains.includes(domain)) return `${domain} is not a command domain; use one of ${domains.join(", ")}.`;
      return verb
        ? `${domain} has no ${verb} command; run ha ${domain} --help for the commands it does have.`
        : `ha ${domain} needs a command; run ha ${domain} --help for the commands it has.`;
    },
  ],
]);

export function renderCliGuidance(kind: string, args: GuidanceArgs): string {
  return renderTemplate("cli", kind, args);
}

export function renderReceiptGuidance(receipt: Record<string, unknown>): readonly string[] {
  if (!Array.isArray(receipt.guidance)) return [];
  const commandOrSchema = typeof receipt.command === "string" ? receipt.command : String(receipt.schema ?? "receipt");
  return receipt.guidance.flatMap((value) => {
    if (!record(value) || typeof value.kind !== "string" || !record(value.args) || !matchesWhen(receipt, value.when))
      return [];
    return [renderTemplate(commandOrSchema, value.kind, value.args)];
  });
}

export function humanError(receipt: Record<string, unknown>): { readonly code: string; readonly hint: string } {
  const outer = record(receipt.error) ? receipt.error : {},
    code = typeof outer.code === "string" ? outer.code : typeof receipt.code === "string" ? receipt.code : "unknown",
    leader = record(receipt.leader) ? humanError(receipt.leader) : null;
  if (code === "squad_leader_failed" && leader && leader.code !== "unknown")
    return { code, hint: renderTemplate("failure", "squad-leader", leader) };
  if (code === "write_rejected" && typeof receipt.rejectionExplanation === "string")
    return {
      code,
      hint:
        `${receipt.rejectionExplanation} ` +
        `Inner receipt: ${typeof receipt.summary === "string" ? receipt.summary : "summary unavailable"}`,
    };
  if (code === "daemon_stopping") return { code, hint: renderTemplate("failure", "daemon-stopping", {}) };
  if (code === "fact_type_unregistered")
    return {
      code,
      hint:
        typeof receipt.rejectionExplanation === "string"
          ? `${receipt.rejectionExplanation} ` +
            `Run ha fact type register <type> --source <source>, then retry this command.`
          : renderTemplate("failure", "fact-type-unregistered", {}),
    };
  if (code === "task_docs_require_task_command") return fleetTaskDocsGuidance(receipt, code);
  if (code === "preview_blocked" || code === "unresolved_touch") {
    const detail = record(receipt.detail) && receipt.detail.kind === "doc_sync" ? receipt.detail : null,
      touches = detail && Array.isArray(detail.unresolvedTouches) ? detail.unresolvedTouches.filter(record) : [];
    if (touches.length > 0) {
      const paths = touches.map((touch) => `${String(touch.path)}: ${String(touch.reason)}`).join("; "),
        hasCanonicalLfFailure = touches.some((touch) => touch.reason === "claim is not canonical LF text");
      return {
        code,
        hint:
          `${code}: ${paths}. ` +
          (hasCanonicalLfFailure
            ? "next: convert the file to canonical LF line endings, then rerun ha doc sync."
            : "next: follow the required route for the listed path, then rerun ha doc sync."),
      };
    }
  }
  const rawDiagnostic = record(receipt.diagnostic) ? receipt.diagnostic : null,
    // A bare {kind:"failure"} diagnostic is the code-only placeholder `rejected()` always attaches;
    // it renders to the same generic sentence as the final fallback, so treat it as no diagnostic
    // and let a specific rejectionExplanation or unmet-criteria detail take priority instead.
    diagnostic = rawDiagnostic && rawDiagnostic.kind !== "failure" ? rawDiagnostic : null,
    diagnosticHint = diagnostic ? renderDiagnostic(diagnostic) : null,
    explanationHint = typeof receipt.rejectionExplanation === "string" ? receipt.rejectionExplanation : null,
    declaredGuidance = renderReceiptGuidance(receipt),
    // Receipts without the daemon's structured vocabulary (daemon control failures, offline storage
    // failures) declare their only actionable detail as a top-level or error-object hint string; a
    // receipt-authored nextAction is the same single-source remediation and rides the same slot.
    // Structured diagnostics keep priority over both.
    receiptHint =
      typeof receipt.hint === "string" && receipt.hint.length > 0
        ? receipt.hint
        : typeof outer.hint === "string" && outer.hint.length > 0
          ? outer.hint
          : typeof receipt.nextAction === "string" && receipt.nextAction.length > 0
            ? receipt.nextAction
            : null,
    baseHint =
      diagnosticHint ??
      explanationHint ??
      (declaredGuidance.length > 0 ? declaredGuidance.join(" ") : null) ??
      receiptHint ??
      renderTemplate("failure", "failure", {}),
    criteria =
      diagnosticHint || explanationHint
        ? []
        : Array.isArray(receipt.unmetCriteria)
          ? receipt.unmetCriteria.flatMap((entry) =>
              record(entry) && typeof entry.ref === "string" && typeof entry.explain === "string"
                ? [{ ref: entry.ref, explain: entry.explain }]
                : [],
            )
          : [],
    hint =
      criteria.length === 0 ? baseHint : `${baseHint} ${renderTemplate("failure", "unmet-criteria", { criteria })}`;
  return { code, hint };
}

function fleetTaskDocsGuidance(
  receipt: Record<string, unknown>,
  code: string,
): { readonly code: string; readonly hint: string } {
  const detail = record(receipt.detail) ? receipt.detail : null,
    touches = detail && Array.isArray(detail.unresolvedTouches) ? detail.unresolvedTouches.filter(record) : [],
    touchText = touches.map((touch) => `${String(touch.path)}: ${String(touch.reason)}`).join("; "),
    explanation = typeof receipt.rejectionExplanation === "string" ? receipt.rejectionExplanation : null,
    taskId = typeof receipt.taskId === "string" ? receipt.taskId : null,
    next =
      Array.isArray(receipt.next) && receipt.next.length === touches.length && touches.length > 0
        ? null
        : taskId
          ? `next: run ha task start ${taskId} to reacquire an execution, then rerun ha doc sync --submit --task ${taskId}`
          : "next: reacquire the task execution with ha task start <task-id>, then rerun ha doc sync --submit --task <task-id>";
  return { code, hint: [explanation, touchText || null, next].filter(Boolean).join(" ") };
}

function renderDiagnostic(diagnostic: Record<string, unknown>): string | null {
  if (diagnostic.kind === "validation") {
    const hint = renderTemplate("failure", "validation", diagnostic);
    if (!Array.isArray(diagnostic.allowedTriples)) return hint;
    const rows = diagnostic.allowedTriples.map((row: { sourceKind: string; type: string; targetKind: string }) =>
      [row.sourceKind, row.type, row.targetKind].join("\t"),
    );
    return [hint, "source kind\ttype\ttarget kind", ...(rows.length ? rows : ["(none)"])].join("\n");
  }
  if (diagnostic.kind === "workspace-boundary") return renderTemplate("failure", "workspace-boundary", diagnostic);
  if (diagnostic.kind === "missing-sections") return renderTemplate("failure", "missing-sections", diagnostic);
  if (diagnostic.kind === "materialization-failed")
    return renderTemplate("failure", "materialization-failed", diagnostic);
  if (diagnostic.kind === "materialization-retrying")
    return renderTemplate("failure", "materialization-retrying", diagnostic);
  if (diagnostic.kind === "invalid-enum") return renderTemplate("failure", "invalid-enum", diagnostic);
  return null;
}

function renderMissingSections(args: GuidanceArgs): string {
  const path = textArg(args, "documentPath"),
    rows = Array.isArray(args.missingSections)
      ? args.missingSections.flatMap((entry) =>
          record(entry) &&
          typeof entry.section === "string" &&
          (entry.reason === "empty" || entry.reason === "scaffold")
            ? [
                entry.reason === "empty"
                  ? `- ${entry.section}: empty`
                  : `- ${entry.section}: still contains scaffold text “${String(entry.retainedScaffold ?? "")}”`,
              ]
            : [],
        )
      : [],
    unexpected = Array.isArray(args.unexpectedSections)
      ? args.unexpectedSections.filter((section): section is string => typeof section === "string")
      : [],
    // A task plan is addressed by its task, not by a path: a fleet edge forwards `--task` through
    // the one task-document channel, while `--path` cannot name the task and is refused there.
    sync = "ha doc sync --submit --task <task-id>";
  if (rows.length === 0 && unexpected.length === 0 && args.diskDiffers !== true)
    return [
      "Required-section diagnostics:",
      "- no missing required sections were reported",
      `Edit ${path}, then run ${sync} and retry.`,
    ].join("\n");
  return [
    ...(rows.length ? ["Required-section diagnostics:", ...rows] : []),
    ...(unexpected.length ? ["Sections not in the template:", ...unexpected.map((section) => `- ${section}`)] : []),
    // diskDiffers means the readiness judgment read the center's accepted body, not the local file.
    args.diskDiffers === true
      ? `The canonical version from the center was judged; the on-disk ${path} differs and has not been ` +
        `submitted. ` +
        (rows.length ? "Complete those sections, then run " : "Run ") +
        `${sync}, then retry this command.`
      : `Edit ${path}, then run ${sync} and retry.`,
  ].join("\n");
}

function renderMissingInput(args: GuidanceArgs): string {
  return `${textArg(args, "name")} is required. Run ${textArg(args, "helpCommand")} for accepted inputs.`;
}

function renderInvalidInput(args: GuidanceArgs): string {
  const name = textArg(args, "name"),
    values = Array.isArray(args.values) ? stringListArg(args, "values") : [],
    format = optionalTextArg(args, "format"),
    pattern = optionalTextArg(args, "pattern"),
    helpCommand = textArg(args, "helpCommand");
  if (args.code === "invalid_runtime_effort")
    return "Use minimal, low, medium, high, xhigh, or max with Claude or Codex; agy supports low, medium, high, xhigh, or max.";
  if (values.length > 0) return `Use ${name} with one of ${values.join(", ")}.`;
  if (format) return `Use ${name} with format ${format}.`;
  if (pattern) return `Use ${name} with a value matching /${pattern}/u.`;
  return `Use one non-empty value for ${name}. Run ${helpCommand} for accepted inputs.`;
}

function renderTemplate(commandOrSchema: string, kind: string, args: GuidanceArgs): string {
  const template = guidanceTemplates.get(`${commandOrSchema}:${kind}`) ?? guidanceTemplates.get(`*:${kind}`);
  if (!template) throw new TypeError(`No CLI guidance template is registered for ${commandOrSchema}:${kind}.`);
  return template(args);
}

function matchesWhen(receipt: Record<string, unknown>, value: unknown): boolean {
  return !record(value) || Object.entries(value).every(([field, expected]) => valueAtPath(receipt, field) === expected);
}

function valueAtPath(value: Record<string, unknown>, field: string): unknown {
  return field
    .split(".")
    .reduce<unknown>((current, segment) => (record(current) ? current[segment] : undefined), value);
}

function textArg(args: GuidanceArgs, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`Guidance argument ${field} is missing.`);
  return value;
}

function optionalTextArg(args: GuidanceArgs, field: string): string | null {
  const value = args[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringListArg(args: GuidanceArgs, field: string): readonly string[] {
  const value = args[field];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0))
    throw new TypeError(`Guidance argument ${field} is missing.`);
  return value;
}

function numberArg(args: GuidanceArgs, field: string): number {
  const value = args[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`Guidance argument ${field} is missing.`);
  return value;
}

function nullableTextArg(args: GuidanceArgs, field: string): string {
  const value = args[field];
  if (value === null) return "none";
  return textArg(args, field);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
