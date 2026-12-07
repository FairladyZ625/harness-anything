import type {
  AgendaAnsweredRow,
  AgendaAwaitsRow,
  AgendaDecisionRow,
  AgendaExecutionRow,
  AgendaRestartRow,
  AgendaRulingRow,
  AgendaTaskRow,
  DaemonAgendaResult,
} from "./task-query-types.ts";

export type AgendaCursorKey = "active" | "blocked" | "planned" | "submitted" | "inReview";
export type AgendaCursor = Readonly<
  Record<AgendaCursorKey | "decisions" | "awaitingYou" | "answeredForYou", string | null>
>;

export function decodeAgendaCursor(value: string): AgendaCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("agenda cursor is invalid");
  }
  const keys = [
    "active",
    "blocked",
    "planned",
    "submitted",
    "inReview",
    "decisions",
    "awaitingYou",
    "answeredForYou",
  ] as const;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== keys.length ||
    keys.some(
      (key) =>
        !Object.hasOwn(parsed, key) ||
        ((parsed as Record<string, unknown>)[key] !== null &&
          (typeof (parsed as Record<string, unknown>)[key] !== "string" || !(parsed as Record<string, string>)[key])),
    )
  )
    throw new Error("agenda cursor is invalid");
  return parsed as AgendaCursor;
}

export function encodeAgendaCursor(value: AgendaCursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function renderAgendaSummary(
  groups: Pick<
    DaemonAgendaResult,
    | "pinnedEntities"
    | "pinnedEntityOverflow"
    | "awaitingYou"
    | "answeredForYou"
    | "attentionItems"
    | "inFlight"
    | "surfaceOverlaps"
    | "surfaceOverlapsTruncated"
    | "awaitingRestart"
    | "awaitingRework"
    | "awaitingAdjudication"
    | "underReview"
    | "decisionReviewInProgress"
    | "awaitingDecisionReview"
    | "awaitingDecision"
    | "awaitingRuling"
    | "waitingOnOthers"
    | "dispatchable"
    | "todos"
  > & {
    readonly unanchoredWorks?: readonly { readonly taskId: string; readonly title: string }[];
    readonly undispatchedReviews?: readonly { readonly taskId: string; readonly title: string }[];
    readonly shapeSignals?: readonly { readonly taskId: string; readonly title: string; readonly next: string }[];
    readonly submittedCloseouts?: ReadonlyMap<string, string>;
  },
): string {
  const workLabel = (row: AgendaTaskRow | AgendaExecutionRow) => (row.work ? ` [工作 ${row.work.title}]` : ""),
    attentionLine = (row: DaemonAgendaResult["attentionItems"][number], index: number) =>
      `${index + 1}. [${row.attention.score}] ${row.title} — ${row.attention.reasons.map(({ label, contribution }) => `${label} +${contribution}`).join("；")}`,
    blockerText = (blocker: AgendaTaskRow["blockingAssessment"]["blockers"][number]) =>
      blocker.kind === "awaits"
        ? `等 ${blocker.personId} ${blocker.askKind}: ${blocker.question}`
        : blocker.targetTaskId,
    taskLine = (row: AgendaTaskRow) =>
      `- ${row.pinned ? "📌 " : ""}${row.taskId} ${row.title}${workLabel(row)}${row.blockingAssessment.blockers.length ? `（阻塞: ${row.blockingAssessment.blockers.map(blockerText).join(", ")}）` : ""}` +
      (row.workspace?.kind === "worktree" ? `（worktree: ${row.workspace.path} ${row.workspace.state}）` : ""),
    restartLine = (row: AgendaRestartRow) => `${taskLine(row)}\n  下一步: ${row.next}`,
    awaitsLine = (row: AgendaAwaitsRow) =>
      `- [${row.askKind}] ${row.sourceRef} ${row.title} [${row.status}] — ${row.question}\n` +
      `  答复: ha relation unrelate ${row.relationId} --reason "<答复>" --expected-version ${row.relationRevision}` +
      `（或在 GUI 总览「等你答复」就地答复）`,
    answeredLine = (row: AgendaAnsweredRow) => {
      const [kind, id] = row.sourceRef.split("/");
      return (
        `- [${row.askKind}] ${row.sourceRef} ${row.title} [${row.status}] — 问: ${row.question}\n` +
        `  答（${row.answeredBy} @ ${row.answeredAt}）: ${row.answer}\n` +
        `  下一步: ha ${kind} show ${id}，据答复在源上继续（进度、状态或裁决）；源上一有写入即出列\n` +
        `  再次提问: ha relation relate --source-ref ${row.sourceRef} --target-ref person/${row.personId} ` +
        `--type awaits --rationale "<kind>: <新问题>" --expected-version <这条边的 revision：ha relation list 行里 id 后那一列>`
      );
    },
    executionLine = (row: AgendaExecutionRow) =>
      `- ${row.pinned ? "📌 " : ""}execution ${row.executionId} / ${row.taskId} ${row.title}${workLabel(row)}` +
      (groups.submittedCloseouts?.has(row.executionId) ? `\n  ${groups.submittedCloseouts.get(row.executionId)!}` : ""),
    decisionLine = (row: AgendaDecisionRow) => `- decision ${row.decisionId} ${row.title}`,
    rulingLine = (row: AgendaRulingRow) =>
      // 守卫升级不是提问:没有可答复的选项,处理命令已由 daemon 写进 reason。
      row.attention === "guard"
        ? `- dispatch ${row.dispatchId} / ${row.taskId} ${row.title} — 需要处理: ${row.question}`
        : `- dispatch ${row.dispatchId} / ${row.taskId} ${row.title} — ${row.question}` +
          (row.options.length
            ? `\n  选项: ${row.options.map((option, index) => `${String(index + 1)}. ${option}`).join("；")}`
            : "") +
          (row.rulingPath
            ? `\n  下一步: ha task escalation resolve ${row.taskId} --dispatch-id ${row.dispatchId} --answer "<答复>"`
            : `\n  下一步: ha agent run <agent-id> --resume-dispatch ${row.dispatchId} --prompt "<答复>"` +
              `；或关闭: ha runtime incident-dismiss ${row.dispatchId} --reason "<理由>"`),
    section = (title: string, filter: string, rows: readonly string[], total = rows.length) =>
      `${title} (${total}) — ${filter}\n${rows.length ? rows.join("\n") : "- 无"}`;
  return [
    section(
      "评审派发待 CEO 处理",
      "已提交的当前 cut 没有有效评审或在飞 reviewer；worker 无权重派",
      (groups.undispatchedReviews ?? []).map((row) => `- ${row.taskId} ${row.title}`),
    ),
    section(
      "形状信号",
      "同一任务出现第二次 escalation：先回答今天还会不会做、最简替代、沉没成本，结论 continue/narrow/stop 落一条 --source review:premise 的 Fact",
      (groups.shapeSignals ?? []).map((row) => `- ${row.taskId} ${row.title}\n  前提复核: ${row.next}`),
    ),
    section(
      "注意力顺序（前 7 条）",
      "daemon 中心打分；CLI 与 GUI 使用同一顺序",
      groups.attentionItems.slice(0, 7).map(attentionLine),
      groups.attentionItems.length,
    ),
    section(
      "📌 重点关注",
      "仓库级 Entity Pin（服从 --limit）",
      [
        ...groups.pinnedEntities.map(
          (row) => `- 📌 [${row.kind[0]?.toUpperCase()}${row.kind.slice(1)}] ${row.ref} ${row.title} [${row.status}]`,
        ),
        ...(groups.pinnedEntityOverflow ? [`- …另有 ${groups.pinnedEntityOverflow} 项已折叠`] : []),
      ],
      groups.pinnedEntities.length + groups.pinnedEntityOverflow,
    ),
    section(
      "等你处理",
      "指向你的 active awaits 边（question/acceptance/consent/reopen）；答复即 retire 该边，答复内容写进 --reason；答复后提问方可对同一对端点再次 relate 重新发起",
      groups.awaitingYou.map(awaitsLine),
    ),
    section(
      "已答复，待你跟进",
      "你名下（task 创建者 / decision 提案者）已被答复退役的 awaits 边；答复后源实体一有写入即出列",
      groups.answeredForYou.map(answeredLine),
    ),
    section(
      "Decision 评审中",
      "当前 reviewContentDigest 已有在飞 reviewer；只需等，或按 dispatch 回执查看 runtime",
      groups.decisionReviewInProgress.map(decisionLine),
    ),
    section(
      "待评审 Decision",
      "当前策略要求独立评审；下一步 ha decision dispatch-review <id>",
      groups.awaitingDecisionReview.map(decisionLine),
    ),
    section(
      "待裁 Decision",
      "当前切面可裁决（有效批准或策略免审）；提案人仍需独立判断，下一步 ha decision accept|reject|defer",
      groups.awaitingDecision.map(decisionLine),
    ),
    section(
      "无 decision 来源的 work",
      "存量 work 提醒：如目标来自方向性裁决，请用 ha relation relate 补 implements 关联；不阻断 work 状态",
      (groups.unanchoredWorks ?? []).map(({ taskId, title }) => `- ${taskId} ${title}`),
    ),
    section(
      "待你处理",
      "无人值守派工的提问需要裁决；守卫升级不是提问，按 reason 里的 Next 命令重派或换身份",
      (groups.awaitingRuling ?? []).map(rulingLine),
    ),
    ...((groups.surfaceOverlaps?.length ?? 0) > 0
      ? [
          section(
            "在制写面重叠",
            "active 任务的 task_plan 写面相交；路径与置信度来自有界只读摘要",
            groups.surfaceOverlaps!.map(
              (row) =>
                `- ${row.taskId} ${row.title} ↔ ${row.targetTaskId} ${row.targetTitle}（${row.confidence}: ${row.paths.join(", ")}）`,
            ),
          ),
        ]
      : []),
    ...(groups.surfaceOverlapsTruncated ? ["在制写面重叠已截断：仅显示有界候选与结果。"] : []),
    section(
      "在飞线",
      "status=active 且（有 lease，或 active execution 上仍有存活 dispatch/runtime）；只需等",
      groups.inFlight.map(taskLine),
    ),
    section(
      "待你重启",
      "status=active 且有 active execution、无 lease、无存活 dispatch/runtime；下一步取 ha task show 的同一 completion next",
      groups.awaitingRestart.map(restartLine),
    ),
    section(
      "等我修",
      "status=active 且最新 execution=changes_requested 且无 lease、无 active execution；下一步 ha task start <taskId> 重开执行",
      groups.awaitingRework.map(taskLine),
    ),
    section(
      "待派审",
      "status=submitted 且有待收口 submitted execution（待合入 PR / 待补门禁证明 / 历史切面）；按行上下一步完成或返工",
      groups.awaitingAdjudication.map(executionLine),
    ),
    section(
      "评审中",
      "status=in_review 且有未被 approved 覆盖的 submitted execution；评审报告就绪后 ha task complete <id> --consent，评审未出只需等待",
      groups.underReview.map(executionLine),
    ),
    section(
      "球在别人手里",
      "status=blocked 或 blocking 非 clear（含 active awaits）；只需等",
      groups.waitingOnOthers.map(taskLine),
    ),
    section("可派队列", "status=planned 且 blocking=clear；下一步 ha runtime run", groups.dispatchable.map(taskLine)),
    section(
      "仓库待办",
      "未完成且未归档；不参与注意力打分",
      groups.todos.map((todo) => `- [ ] ${todo.ref} ${todo.text}`),
    ),
  ].join("\n\n");
}
