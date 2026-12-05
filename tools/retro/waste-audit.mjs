/** Offline, read-only analysis of task-package dispatch, review, report, and stream metadata. */
import { hash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { sanitizeText } from "./lib/sanitize.mjs";

const DAY_MS = 86_400_000;
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const THEMES = Object.freeze([
  ["permission", /permission|authorization|credential|权限|授权/iu],
  ["format", /format|markdown|heading|section|格式|标题|章节/iu],
  ["contract", /contract|schema|acceptance|requirement|契约|验收|要求/iu],
  ["repeated_exploration", /repeat(?:ed|ing)? (?:scan|search|read)|full[- ]repo|重复(?:扫描|搜索|探索|读取)|全仓/iu],
  ["test_retry", /flak(?:y|e)|retry|rerun|重跑|重试|偶发失败/iu],
]);

const finiteCount = (value) => Number.isSafeInteger(value) && value >= 0;
const stableRef = (value) => hash("sha256", String(value), "hex").slice(0, 12);
const FIRST_ATTEMPT_INDEX = 0;
const retryDispatch = ({ attemptIndex }) => Number.isSafeInteger(attemptIndex) && attemptIndex > FIRST_ATTEMPT_INDEX;

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listFiles(directory, accept) {
  if (!existsSync(directory)) return [];
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(fullPath, accept));
    else if (entry.isFile() && accept(entry.name)) found.push(fullPath);
  }
  return found;
}

function taskStatus(indexPath) {
  try {
    const text = readFileSync(indexPath, "utf8");
    const match = /^\s*status:\s*["']?([a-z_-]+)/imu.exec(text);
    return match?.[1]?.toLowerCase() ?? "unknown";
  } catch {
    return "unknown";
  }
}

function reviewThemes(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  return THEMES.filter(([, pattern]) => pattern.test(text)).map(([theme]) => theme);
}

function isChangesRequestedReview(filePath) {
  try {
    return /^- Verdict:\s*changes_requested\s*$/imu.test(readFileSync(filePath, "utf8"));
  } catch {
    return false;
  }
}

function metadataTime(filePath) {
  const document = readJson(filePath);
  const value = Date.parse(document?.generatedAt ?? document?.createdAt ?? document?.reviewedAt ?? "");
  return Number.isFinite(value) ? value : null;
}

function markdownReviewTime(filePath) {
  try {
    const text = readFileSync(filePath, "utf8");
    const match = /^- Reviewed at:\s*(\S+)/mu.exec(text);
    const value = Date.parse(match?.[1] ?? "");
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function dispatchTime(dispatch) {
  const value = Date.parse(dispatch.startedAt ?? dispatch.createdAt ?? "");
  return Number.isFinite(value) ? value : null;
}

function addTokenUsageFromStream(filePath, aggregate) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    aggregate.missingTelemetry += 1;
    return;
  }
  let found = false;
  for (const line of content.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      aggregate.truncatedStreams += 1;
      break;
    }
    if (event.kind !== "runtime_metrics") continue;
    const metrics = event.metrics && typeof event.metrics === "object" ? event.metrics : event;
    if (metrics.usageUnavailable === true || !finiteCount(metrics.totalTokens)) continue;
    aggregate.totalTokens += metrics.totalTokens;
    if (finiteCount(metrics.outputTokens)) aggregate.outputTokens += metrics.outputTokens;
    found = true;
  }
  if (!found) aggregate.missingTelemetry += 1;
}

function tokenUsageFromReports(reportFiles) {
  let totalTokens = 0;
  let attributedReports = 0;
  for (const filePath of reportFiles) {
    const report = readJson(filePath);
    const metrics = report?.metrics ?? report?.tokenUsage ?? report?.usage;
    const value = metrics?.totalTokens ?? metrics?.totalEstimatedTokens ?? metrics?.tokenUsage?.totalEstimatedTokens;
    if (!finiteCount(value)) continue;
    totalTokens += value;
    attributedReports += 1;
  }
  return { totalTokens, attributedReports };
}

function classifyWasteTheme(theme, count) {
  if (count < 2) return null;
  if (["permission", "format", "contract"].includes(theme)) return "static-gate";
  if (theme === "repeated_exploration") return "template-or-skill";
  return "inspection-threshold";
}

function buildProposals(themeCounts, idleStats) {
  const proposals = [];
  for (const [theme, count] of Object.entries(themeCounts).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const target = classifyWasteTheme(theme, count);
    if (!target) continue;
    proposals.push({
      target,
      theme,
      occurrences: count,
      rationale:
        target === "static-gate"
          ? "Repeated deterministic review findings can be rejected before review."
          : target === "template-or-skill"
            ? "Repeated exploration patterns need a reusable search boundary or checklist."
            : "Repeated failed dispatches warrant a bounded retry and escalation threshold review.",
    });
  }
  if (idleStats.failedDispatches >= 2) {
    proposals.push({
      target: "inspection-threshold",
      theme: "failed_dispatch_without_delivery",
      occurrences: idleStats.failedDispatches,
      rationale: "Repeated failed dispatches without a successful outcome warrant an inspection threshold.",
    });
  }
  return proposals;
}

/** Build deterministic waste metrics from task-package directories. */
export function auditTaskWaste(tasksRoot, options = {}) {
  const root = path.resolve(tasksRoot);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Tasks directory not found: ${root}`);
  const now = options.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid audit timestamp: ${options.now}`);
  const days = options.days ?? 7;
  if (!Number.isSafeInteger(days) || days <= 0) throw new Error("days must be a positive integer");
  const cutoff = now.getTime() - days * DAY_MS;
  const dispatchesByTask = new Map();
  const reviewCounts = new Map();
  const reworkReviewsByTask = new Map();
  const taskPackages = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  let scannedDispatches = 0;
  let malformedDispatches = 0;
  let totalDispatchMs = 0;
  let failedDispatches = 0;
  let missingTelemetry = 0;
  let truncatedStreams = 0;
  let dispatchTokens = 0;
  let reportTokenTotal = 0;
  let reportsWithTokens = 0;

  for (const entry of taskPackages) {
    const taskDir = path.join(root, entry.name);
    const taskKey = entry.name.split("-")[0];
    const dispatchFiles = [
      ...listFiles(path.join(taskDir, "dispatches"), (name) => name.endsWith(".json")),
      ...listFiles(path.join(taskDir, "artifacts", "dispatches"), (name) => name.endsWith(".json")),
    ];
    const reportFiles = [
      ...listFiles(path.join(taskDir, "reports"), (name) => name.endsWith(".json")),
      ...listFiles(path.join(taskDir, "artifacts", "reports"), (name) => name.endsWith(".json")),
    ];
    const reviews = listFiles(path.join(taskDir, "reviews"), (name) => name.endsWith(".md"));
    for (const reviewPath of reviews) {
      const reviewedAt = markdownReviewTime(reviewPath);
      if (reviewedAt === null || reviewedAt < cutoff || reviewedAt > now.getTime()) continue;
      if (!isChangesRequestedReview(reviewPath)) continue;
      for (const theme of reviewThemes(reviewPath)) reviewCounts.set(theme, (reviewCounts.get(theme) ?? 0) + 1);
      reworkReviewsByTask.set(taskKey, (reworkReviewsByTask.get(taskKey) ?? 0) + 1);
    }
    const recentReportFiles = reportFiles.filter((filePath) => {
      const generatedAt = metadataTime(filePath);
      return generatedAt !== null && generatedAt >= cutoff && generatedAt <= now.getTime();
    });
    const reportTokens = tokenUsageFromReports(recentReportFiles);
    reportTokenTotal += reportTokens.totalTokens;
    reportsWithTokens += reportTokens.attributedReports;

    for (const dispatchPath of dispatchFiles) {
      const dispatch = readJson(dispatchPath);
      if (!dispatch || typeof dispatch !== "object") {
        malformedDispatches += 1;
        continue;
      }
      const started = dispatchTime(dispatch);
      if (started === null || started < cutoff || started > now.getTime()) continue;
      scannedDispatches += 1;
      const group = dispatchesByTask.get(taskKey) ?? {
        dispatches: [],
        totalDurationMs: 0,
        reworkDurationMs: 0,
        totalTokens: 0,
        outputTokens: 0,
        reworkTokens: 0,
        reworkTokenMissing: false,
        failed: 0,
      };
      const ended = Date.parse(dispatch.endedAt ?? "");
      if (Number.isFinite(ended) && ended >= started) {
        const duration = ended - started;
        group.totalDurationMs += duration;
        totalDispatchMs += duration;
        if (retryDispatch(dispatch)) group.reworkDurationMs += duration;
      }
      const successful = dispatch.outcome === "succeeded" && dispatch.exitCode === 0;
      if (!successful) {
        group.failed += 1;
        failedDispatches += 1;
      }
      const streamPath = path.join(path.dirname(dispatchPath), path.basename(dispatchPath, ".json"), "stream.jsonl");
      let dispatchTokenCount = 0;
      let dispatchOutputTokens = 0;
      let dispatchHasTokenUsage = false;
      if (existsSync(streamPath)) {
        const aggregate = { totalTokens: 0, outputTokens: 0, missingTelemetry: 0, truncatedStreams: 0 };
        addTokenUsageFromStream(streamPath, aggregate);
        dispatchTokenCount = aggregate.totalTokens;
        dispatchOutputTokens = aggregate.outputTokens;
        dispatchHasTokenUsage = aggregate.missingTelemetry === 0 && aggregate.totalTokens > 0;
        dispatchTokens += dispatchTokenCount;
        missingTelemetry += aggregate.missingTelemetry;
        truncatedStreams += aggregate.truncatedStreams;
      } else {
        missingTelemetry += 1;
      }
      group.totalTokens += dispatchTokenCount;
      group.outputTokens += dispatchOutputTokens;
      if (retryDispatch(dispatch)) {
        group.reworkTokens += dispatchTokenCount;
        if (!dispatchHasTokenUsage) group.reworkTokenMissing = true;
      }
      group.dispatches.push(dispatch);
      dispatchesByTask.set(taskKey, group);
    }
  }

  const taskWaste = [...dispatchesByTask.entries()]
    .map(([taskKey, group]) => {
      const retryDispatches = group.dispatches.filter(retryDispatch).length;
      const reviewRejections = reworkReviewsByTask.get(taskKey) ?? 0;
      const reworkRounds = Math.max(retryDispatches, reviewRejections);
      const localDuration = group.totalDurationMs;
      return {
        taskRef: stableRef(taskKey),
        dispatchCount: group.dispatches.length,
        reworkRounds,
        reviewRejections,
        retryDispatches,
        totalDurationMs: localDuration,
        reworkDurationShare:
          localDuration > 0 && (reworkRounds === 0 || group.reworkDurationMs > 0)
            ? Number((group.reworkDurationMs / localDuration).toFixed(4))
            : null,
        totalTokens: group.totalTokens,
        outputTokens: group.outputTokens,
        tokenOutputRatio: group.totalTokens > 0 ? Number((group.outputTokens / group.totalTokens).toFixed(4)) : null,
        reworkTokens: group.reworkTokens,
        reworkTokenShare:
          group.totalTokens > 0 && !group.reworkTokenMissing
            ? Number((group.reworkTokens / group.totalTokens).toFixed(4))
            : null,
        failedDispatches: group.failed,
        tokenStatus:
          group.totalTokens === 0 ? "missing_telemetry" : group.reworkTokenMissing ? "partial" : "attributed",
      };
    })
    .sort(
      (a, b) =>
        b.reworkDurationShare - a.reworkDurationShare ||
        b.reworkRounds - a.reworkRounds ||
        b.totalDurationMs - a.totalDurationMs ||
        a.taskRef.localeCompare(b.taskRef, "en"),
    );

  const themeCounts = Object.fromEntries([...reviewCounts.entries()].sort(([a], [b]) => a.localeCompare(b, "en")));
  const zombieTasks = [];
  let mergedNotClosedCount = null;
  for (const entry of taskPackages) {
    const status = taskStatus(path.join(root, entry.name, "INDEX.md"));
    if (["active", "in_progress", "running"].includes(status)) {
      const taskKey = entry.name.split("-")[0];
      const group = dispatchesByTask.get(taskKey);
      if (group?.failed >= 2) zombieTasks.push(stableRef(taskKey));
    }
  }
  const proposals = buildProposals(themeCounts, { failedDispatches });
  const totalAttributedTokens = dispatchTokens > 0 ? dispatchTokens : reportTokenTotal;
  const dispatchOutputTokens = taskWaste.reduce((sum, item) => sum + item.outputTokens, 0);
  const missingTokenSources = missingTelemetry;
  const report = {
    schema: "retro-waste-audit/v1",
    version: 1,
    generatedAt: now.toISOString(),
    windowDays: days,
    source: {
      taskPackageCount: taskPackages.length,
      scannedDispatches,
      malformedDispatches,
      reportsWithTokenUsage: reportsWithTokens,
    },
    rework: {
      taskCount: taskWaste.length,
      reworkedTaskCount: taskWaste.filter((item) => item.reworkRounds > 0).length,
      totalReworkRounds: taskWaste.reduce((sum, item) => sum + item.reworkRounds, 0),
      totalDispatchDurationMs: totalDispatchMs,
      topTasks: taskWaste.slice(0, options.topN ?? 10),
    },
    tokenWaste: {
      totalAttributedTokens,
      attributableDispatchTokens: dispatchTokens,
      attributableReportTokens: dispatchTokens > 0 ? 0 : reportTokenTotal,
      outputTokens: dispatchOutputTokens,
      outputTokenRatio: dispatchTokens > 0 ? Number((dispatchOutputTokens / dispatchTokens).toFixed(4)) : null,
      telemetryCoverage: totalAttributedTokens > 0 ? "partial" : "missing_telemetry",
      missingTelemetrySources: missingTokenSources,
    },
    repeatedReviewThemes: Object.entries(themeCounts)
      .map(([theme, count]) => ({ theme, count }))
      .sort((a, b) => b.count - a.count || a.theme.localeCompare(b.theme, "en")),
    highCostLowOutput: taskWaste
      .filter((item) => item.tokenOutputRatio !== null)
      .sort(
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          a.tokenOutputRatio - b.tokenOutputRatio ||
          a.taskRef.localeCompare(b.taskRef, "en"),
      )
      .slice(0, options.topN ?? 10)
      .map(({ taskRef, totalTokens, outputTokens, tokenOutputRatio }) => ({
        taskRef,
        totalTokens,
        outputTokens,
        tokenOutputRatio,
      })),
    idle: {
      failedDispatches,
      zombieTaskRefs: zombieTasks.sort(),
      mergedNotClosedCount,
      mergedStatusTelemetry: "unavailable",
    },
    proposals,
    limitations: { streamTruncatedCount: truncatedStreams },
  };
  return report;
}

export function formatWasteAuditMarkdown(report) {
  const lines = [
    "# Offline Waste Audit",
    "",
    `Window: ${report.windowDays} days from ${report.generatedAt}`,
    `Task packages: ${report.source.taskPackageCount} · dispatches: ${report.source.scannedDispatches} · malformed: ${report.source.malformedDispatches}`,
    "",
    "## Rework",
    "",
    `Tasks: ${report.rework.taskCount} · reworked: ${report.rework.reworkedTaskCount} · rounds: ${report.rework.totalReworkRounds} · measured dispatch duration: ${report.rework.totalDispatchDurationMs} ms`,
    "",
    "| Task ref | Dispatches | Rounds | Rework duration share | Rework token share | Duration ms | Tokens |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.rework.topTasks.map(
      (item) =>
        `| ${item.taskRef} | ${item.dispatchCount} | ${item.reworkRounds} | ${item.reworkDurationShare ?? "unknown"} | ${item.reworkTokenShare ?? "missing_telemetry"} | ${item.totalDurationMs} | ${item.totalTokens} |`,
    ),
    "",
    "## Token attribution",
    "",
    `Attributed: ${report.tokenWaste.totalAttributedTokens} · dispatch: ${report.tokenWaste.attributableDispatchTokens} · reports: ${report.tokenWaste.attributableReportTokens} · coverage: ${report.tokenWaste.telemetryCoverage} · missing sources: ${report.tokenWaste.missingTelemetrySources}`,
    `Output tokens: ${report.tokenWaste.outputTokens} · output/total ratio: ${report.tokenWaste.outputTokenRatio ?? "missing_telemetry"}`,
    "",
    "## High-cost, low-output tasks",
    "",
    ...(report.highCostLowOutput.length
      ? report.highCostLowOutput.map(
          (item) =>
            `- ${item.taskRef}: ${item.totalTokens} total, ${item.outputTokens} output, ratio ${item.tokenOutputRatio}`,
        )
      : ["- Missing token telemetry in the selected window"]),
    "",
    "## Repeated review themes",
    "",
    ...(report.repeatedReviewThemes.length
      ? report.repeatedReviewThemes.map((item) => `- ${item.theme}: ${item.count}`)
      : ["- No classified review themes"]),
    "",
    "## Idle work",
    "",
    `Failed dispatches: ${report.idle.failedDispatches} · zombie candidates: ${report.idle.zombieTaskRefs.length} · merged but open: ${report.idle.mergedNotClosedCount}`,
    "",
    "## Rule distillation proposals",
    "",
    ...(report.proposals.length
      ? report.proposals.map((item) => `- ${item.target}: ${item.theme} (${item.occurrences}) — ${item.rationale}`)
      : ["- No proposal met the deterministic frequency threshold"]),
    "",
    `Telemetry note: ${report.limitations.streamTruncatedCount} truncated stream(s). Rework duration share requires recorded attempt timing.`,
    "",
  ];
  return sanitizeText(lines.join("\n"));
}

function pathInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function resolvedOutputPath(target) {
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry) return realpathSync(target);
  const parent = path.dirname(target);
  if (parent === target) return realpathSync(target);
  return path.join(resolvedOutputPath(parent), path.basename(target));
}

function reportDestination(outputPath, tasksRoot) {
  const target = path.resolve(outputPath);
  const resolvedTarget = resolvedOutputPath(target);
  const boundaries = [
    [path.resolve(tasksRoot), "--tasks-root"],
    [REPOSITORY_ROOT, "the repository"],
  ];
  for (const [root, label] of boundaries) {
    if (pathInside(root, target) || pathInside(resolvedOutputPath(root), resolvedTarget)) {
      throw new Error(`Report output must be outside ${label}`);
    }
  }
  const existing = statSync(resolvedTarget, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error("Report output must be a regular file with a single hard link");
  }
  return resolvedTarget;
}

export function runWasteAuditCli(argv = [], io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "tasks-root": { type: "string" },
        days: { type: "string", default: "7" },
        now: { type: "string" },
        "top-n": { type: "string", default: "10" },
        out: { type: "string" },
        markdown: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    stderr(error.message);
    return 2;
  }
  const { values } = parsed;
  if (values.help) {
    stdout("Usage: node tools/retro/cli.mjs waste [--tasks-root <path>] [--days 7] [--out <json>] [--markdown <md>]");
    return 0;
  }
  try {
    const days = Number(values.days);
    const topN = Number(values["top-n"]);
    if (!Number.isSafeInteger(days) || days <= 0 || !Number.isSafeInteger(topN) || topN <= 0)
      throw new Error("--days and --top-n must be positive integers");
    const tasksRoot = values["tasks-root"] ?? path.resolve("harness", "tasks");
    const jsonTarget = values.out ? reportDestination(values.out, tasksRoot) : null;
    const markdownTarget = values.markdown ? reportDestination(values.markdown, tasksRoot) : null;
    const report = auditTaskWaste(tasksRoot, { days, topN, now: values.now });
    if (jsonTarget) {
      mkdirSync(path.dirname(jsonTarget), { recursive: true });
      writeFileSync(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    const markdown = formatWasteAuditMarkdown(report);
    if (markdownTarget) {
      mkdirSync(path.dirname(markdownTarget), { recursive: true });
      writeFileSync(markdownTarget, `${markdown}\n`, "utf8");
    }
    stdout(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
