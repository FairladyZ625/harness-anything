#!/usr/bin/env node
/** Read-only PR delivery telemetry with fixture-first offline collection. */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const SCHEMA = "pr-pipeline-telemetry/v1";
export const STAGES = Object.freeze([
  "launchPrepMs",
  "workerLlmFirstPassMs",
  "workerLlmReworkMs",
  "verifyColabMs",
  "verifyOldDataCopyMs",
  "verifyLocalGatesMs",
  "submitToPushWaitMs",
  "ciPassMs",
  "ciFailMs",
  "reviewMs",
  "deadWaitMs",
]);
const LOCAL_FAILURE_JOBS = /quick[- ]?gates|format|pr[- ]body|dependency[- ]policy|lint/i;
const STREAM_SCHEMA = "runtime-dispatch-stream/v1";
const LIFECYCLE_KINDS = new Set([
  "dispatch",
  "attempt_outcome",
  "terminal_outcome",
  "dispatch_stalled",
  "process_exit",
  "process_started",
  "fallback_state",
  "steer_requested",
  "steer_resumed",
]);
const COMMAND_HINT = /colab|dispatch-isolated-test|old-data-copy|quick-gates|quick gates|preflight-ci/iu;
const COLAB_COMMAND = /(?:--target(?:=|\s+)colab|\bcolab\b|dispatch-isolated-test)/iu;
const ODC_COMMAND = /old-data-copy/iu;
const GATES_COMMAND = /quick[- ]?gates|preflight-ci|harness:check-/iu;
const FAILED_CHECK = new Set(["success", "skipped", "cancelled", "neutral"]);
const TASK_TOKEN = /task_[A-Za-z0-9]+/u;
const DISPATCH_END_KINDS = new Set(["terminal_outcome", "process_exit", "attempt_outcome", "dispatch_stalled"]);

function timestamp(value) {
  const result = Date.parse(value ?? "");
  return Number.isFinite(result) ? result : null;
}

function percentile(values, q) {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function minutes(ms) {
  return `${(Number(ms) / 60_000).toFixed(1)} min`;
}

function identityTokens(...values) {
  const keys = new Set();
  for (const value of values) {
    if (typeof value !== "string" || !value) continue;
    keys.add(value);
    const token = value.match(TASK_TOKEN)?.[0];
    if (token) keys.add(token);
  }
  return keys;
}

function lineKind(line) {
  const match = /"kind"\s*:\s*"([^"]+)"/u.exec(line);
  return match?.[1] ?? null;
}

function forEachTextLine(file, visit) {
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(256 * 1024);
  let carry = "";
  try {
    let reading = true;
    while (reading) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) {
        reading = false;
        continue;
      }
      carry += buffer.toString("utf8", 0, count);
      let splitAt = carry.indexOf("\n");
      while (splitAt >= 0) {
        const line = carry.slice(0, splitAt).replace(/\r$/u, "");
        carry = carry.slice(splitAt + 1);
        if (line) visit(line);
        splitAt = carry.indexOf("\n");
      }
    }
    const tail = carry.replace(/\r$/u, "");
    if (tail) visit(tail);
  } finally {
    closeSync(fd);
  }
}

function keepJsonLine(line) {
  if (!line.includes(STREAM_SCHEMA)) return line.length <= 4_000_000;
  const kind = lineKind(line);
  if (kind && LIFECYCLE_KINDS.has(kind)) return true;
  return COMMAND_HINT.test(line) && line.length <= 4_000_000;
}

function branchOf(header) {
  const scheduled = header.schedule?.worktree?.branch;
  if (typeof scheduled === "string" && scheduled) return scheduled;
  if (typeof header.cwd === "string" && header.cwd) {
    const token = header.cwd.replaceAll("\\", "/").match(TASK_TOKEN)?.[0];
    if (token) return token;
  }
  return typeof header.taskId === "string" ? header.taskId : null;
}

function commandBucket(command) {
  if (COLAB_COMMAND.test(command)) return "colabMs";
  if (ODC_COMMAND.test(command)) return "odcMs";
  if (GATES_COMMAND.test(command)) return "gatesMs";
  return null;
}

function noteCommand(commands, spans, record) {
  const event = record.event;
  const item = event && typeof event === "object" ? event.item : null;
  if (!item || item.type !== "command_execution" || typeof item.id !== "string") return;
  const at = timestamp(record.occurredAt);
  if (event.type === "item.completed") {
    const slot = commands.get(item.id);
    commands.set(item.id, null);
    if (!slot || at === null || at < slot.start) return;
    spans.push({ bucket: slot.bucket, start: slot.start, end: at });
    return;
  }
  if (event.type !== "item.started" || at === null) return;
  const bucket = commandBucket(String(item.command ?? ""));
  commands.set(item.id, bucket ? { bucket, start: at } : null);
}

function foldCommands(spans, windowStart, windowEnd) {
  const totals = { colabMs: 0, odcMs: 0, gatesMs: 0 };
  if (windowStart === null || windowEnd === null) return totals;
  for (const span of spans) {
    const start = Math.max(span.start, windowStart);
    const end = Math.min(span.end, windowEnd);
    if (end <= start) continue;
    totals[span.bucket] += end - start;
  }
  let room = Math.max(0, windowEnd - windowStart);
  for (const bucket of ["colabMs", "odcMs", "gatesMs"]) {
    totals[bucket] = Math.min(totals[bucket], room);
    room -= totals[bucket];
  }
  return totals;
}

function summarizeDispatch(header, records) {
  if (!header || header.schema !== STREAM_SCHEMA || header.kind !== "dispatch") return null;
  const startedAt = timestamp(header.startedAt);
  let endedAt = startedAt;
  let classification = null;
  let pauseAt = null;
  let stallIdleMs = 0;
  let reconnects = 0;
  const commands = new Map();
  const spans = [];
  for (const record of records) {
    const at = timestamp(record.occurredAt ?? record.startedAt);
    if (at !== null && DISPATCH_END_KINDS.has(record.kind) && (endedAt === null || at > endedAt)) endedAt = at;
    if (record.kind === "attempt_outcome") {
      classification = record.classification ?? classification;
      if (record.classification === "awaiting_ruling" && at !== null) pauseAt = at;
    }
    if (record.kind === "terminal_outcome" && record.classification === "awaiting_ruling" && at !== null) pauseAt = at;
    if (record.kind === "dispatch_stalled") stallIdleMs += Math.max(0, Number(record.idleMs) || 0);
    if (record.kind === "fallback_state") reconnects += 1;
    if (record.kind === "provider_event") noteCommand(commands, spans, record);
  }
  const commandMs = foldCommands(spans, startedAt, endedAt);
  const grossMs = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : 0;
  const verificationMs = commandMs.colabMs + commandMs.odcMs + commandMs.gatesMs;
  const activeMs = Math.max(0, grossMs - verificationMs);
  const idleInsideMs = Math.min(stallIdleMs, activeMs);
  const role = header.role === "reviewer" || header.reviewTarget ? "reviewer" : "worker";
  return {
    schema: STREAM_SCHEMA,
    dispatchId: header.dispatchId ?? null,
    taskId: header.taskId ?? header.reviewTarget?.taskId ?? null,
    branch: branchOf(header),
    model: header.model ?? header.fallbackAttempt?.candidates?.[0]?.model ?? null,
    effort: header.reasoningEffort ?? null,
    kindId: header.kindId ?? null,
    role,
    startedAt,
    endedAt,
    codingMs: Math.max(0, activeMs - idleInsideMs),
    colabMs: commandMs.colabMs,
    odcMs: commandMs.odcMs,
    gatesMs: commandMs.gatesMs,
    stallIdleMs: idleInsideMs,
    pauseAt,
    classification,
    reconnects,
    round: Number(header.fallbackAttempt?.attemptIndex ?? 0) || 0,
  };
}

function consumeJsonl(file, entries, dispatches) {
  const records = [];
  let header = null;
  forEachTextLine(file, (line) => {
    if (!line.startsWith("{") || !keepJsonLine(line)) return;
    const parsed = JSON.parse(line);
    if (parsed && parsed.schema === STREAM_SCHEMA && parsed.kind === "dispatch") header = parsed;
    else if (parsed && parsed.schema === STREAM_SCHEMA) records.push(parsed);
    else entries.push(parsed);
  });
  const dispatch = summarizeDispatch(header, records);
  if (dispatch) dispatches.push(dispatch);
}

function runtimeScanRoot(directory) {
  const nested = path.join(directory, "dispatches");
  if (!existsSync(nested)) return directory;
  return statSync(nested).isDirectory() ? nested : directory;
}

function readRuntimeFile(file, name, entries, dispatches) {
  try {
    if (name.endsWith(".jsonl")) consumeJsonl(file, entries, dispatches);
    else {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      entries.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    }
    return true;
  } catch (error) {
    return error.code ?? "invalid_runtime_data";
  }
}

function collectRuntime(directory) {
  const entries = [];
  const dispatches = [];
  if (!directory) return { entries, dispatches, status: "unavailable" };
  try {
    const pending = [runtimeScanRoot(directory)];
    let reason = null;
    while (pending.length) {
      const current = pending.pop();
      for (const name of readdirSync(current)) {
        const file = path.join(current, name);
        if (statSync(file).isDirectory()) {
          pending.push(file);
          continue;
        }
        if (!/\.(json|jsonl)$/iu.test(name)) continue;
        const read = readRuntimeFile(file, name, entries, dispatches);
        if (read !== true) reason = read;
      }
    }
    return { entries, dispatches, status: reason ? "partial" : "available", ...(reason ? { reason } : {}) };
  } catch (error) {
    return {
      entries,
      dispatches,
      status: entries.length || dispatches.length ? "partial" : "unavailable",
      reason: error.code ?? "invalid_runtime_data",
    };
  }
}

function parseGhJson(stdout) {
  try {
    return { value: JSON.parse(String(stdout ?? "").replace(/\u001b\[[0-9;]*m/gu, "")) };
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

function plainGh(args, maxBuffer) {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer,
    windowsHide: true,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CLICOLOR: "0",
      CLICOLOR_FORCE: "0",
      GH_FORCE_TTY: "0",
    },
  });
  if (result.status !== 0 || result.error) return { reason: result.error?.code ?? `gh_exit_${result.status}` };
  return parseGhJson(result.stdout);
}

function collectGh(windowDays, now) {
  const parsedList = plainGh(
    [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "500",
      "--json",
      "number,title,url,createdAt,mergedAt,updatedAt,headRefName",
    ],
    4 * 1024 * 1024,
  );
  if (!Array.isArray(parsedList.value))
    return { prs: [], status: "unavailable", reason: parsedList.reason ?? "invalid_gh_json" };
  const since = now - windowDays * 86_400_000;
  const prs = parsedList.value.filter((pr) => timestamp(pr.createdAt) >= since);
  for (const pr of prs) {
    const view = plainGh(["pr", "view", String(pr.number), "--json", "headRefName,reviews"], 1024 * 1024).value;
    if (!view || typeof view !== "object") continue;
    pr.reviews = Array.isArray(view.reviews) ? view.reviews : [];
    pr.headRefName = view.headRefName ?? pr.headRefName ?? null;
    if (!pr.headRefName) continue;
    const listed = plainGh(
      ["run", "list", "--branch", pr.headRefName, "--limit", "100", "--json", "name,conclusion,startedAt,updatedAt"],
      2 * 1024 * 1024,
    ).value;
    if (!Array.isArray(listed)) continue;
    pr.checks = listed.map((run) => ({
      name: run.name,
      conclusion: run.conclusion,
      durationMs: Math.max(0, (timestamp(run.updatedAt) ?? 0) - (timestamp(run.startedAt) ?? 0)),
    }));
  }
  return { prs, status: "available" };
}

function numberedPullRequest(entry) {
  if (!entry || typeof entry !== "object") return false;
  const number = Number(entry.number ?? entry.prNumber ?? entry.pullRequestNumber);
  return Number.isFinite(number) && number > 0;
}

function attachRuntime(prs, dispatches) {
  const buckets = new Map();
  dispatches.forEach((dispatch, index) => {
    for (const key of identityTokens(dispatch.taskId, dispatch.branch)) {
      const list = buckets.get(key) ?? [];
      list.push(index);
      buckets.set(key, list);
    }
  });
  const used = new Set();
  let joinedPullRequests = 0;
  const next = prs.map((pr) => {
    const indexes = [];
    for (const key of identityTokens(pr.taskId, pr.headRefName, pr.branch, pr.headRef)) {
      for (const index of buckets.get(key) ?? []) {
        if (!used.has(index) && !indexes.includes(index)) indexes.push(index);
      }
    }
    if (!indexes.length) return pr;
    for (const index of indexes) used.add(index);
    joinedPullRequests += 1;
    indexes.sort((left, right) => (dispatches[left].startedAt ?? 0) - (dispatches[right].startedAt ?? 0));
    return { ...pr, runtimeJoined: true, runtimeDispatches: indexes.map((index) => dispatches[index]) };
  });
  return { prs: next, joinedPullRequests, dispatches: dispatches.length };
}

function pauseMs(dispatches, windowEnd) {
  const starts = dispatches
    .map((dispatch) => dispatch.startedAt)
    .filter((value) => value !== null)
    .sort((left, right) => left - right);
  const marks = dispatches
    .map((dispatch) => dispatch.pauseAt)
    .filter((value) => value !== null)
    .sort((left, right) => left - right);
  let total = 0;
  let cursor = null;
  for (const mark of marks) {
    if (cursor !== null && mark < cursor) continue;
    const next = starts.find((start) => start > mark);
    const end = next ?? windowEnd;
    if (end === null || end <= mark) continue;
    total += end - mark;
    cursor = end;
  }
  return total;
}

function runtimeSummary(dispatches, prStart, windowEnd) {
  if (!Array.isArray(dispatches) || !dispatches.length) return null;
  const workers = dispatches
    .filter((dispatch) => dispatch.role !== "reviewer")
    .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
  const reviewers = dispatches.filter((dispatch) => dispatch.role === "reviewer");
  let firstPassMs = 0;
  let reworkMs = 0;
  for (const [index, dispatch] of workers.entries()) {
    if (index === 0 && dispatch.round <= 0) firstPassMs += dispatch.codingMs;
    else reworkMs += dispatch.codingMs;
  }
  const workerModel = workers.find((dispatch) => dispatch.model)?.model ?? null;
  let reviewMs = 0;
  let heterogeneousReviewMs = 0;
  for (const dispatch of reviewers) {
    reviewMs += dispatch.codingMs;
    if (!workerModel || !dispatch.model || dispatch.model !== workerModel) heterogeneousReviewMs += dispatch.codingMs;
  }
  const sum = (list, field) => list.reduce((total, dispatch) => total + dispatch[field], 0);
  const ranked = [...dispatches].sort((left, right) => right.codingMs + right.colabMs - (left.codingMs + left.colabMs));
  const primary = ranked.find((dispatch) => dispatch.role === "worker") ?? ranked[0] ?? null;
  const earliest = dispatches.reduce((min, dispatch) => {
    if (dispatch.startedAt === null) return min;
    return min === null ? dispatch.startedAt : Math.min(min, dispatch.startedAt);
  }, null);
  let prePrCodingMs = 0;
  let prePrTestMs = 0;
  for (const dispatch of dispatches) {
    if (prStart === null || dispatch.endedAt === null || dispatch.endedAt > prStart) continue;
    if (dispatch.role === "worker") prePrCodingMs += dispatch.codingMs;
    prePrTestMs += dispatch.colabMs + dispatch.odcMs + dispatch.gatesMs;
  }
  return {
    firstPassMs,
    reworkMs,
    colabMs: sum(dispatches, "colabMs"),
    odcMs: sum(dispatches, "odcMs"),
    gatesMs: sum(dispatches, "gatesMs"),
    reviewMs,
    heterogeneousReviewMs,
    humanPauseMs: pauseMs(dispatches, windowEnd),
    reconnects: sum(dispatches, "reconnects"),
    earliest,
    model: primary?.model ?? null,
    effort: primary?.effort ?? null,
    prePrMs: earliest !== null && prStart !== null ? Math.max(0, prStart - earliest) : 0,
    prePrCodingMs,
    prePrTestMs,
  };
}

function parseEvents(pr) {
  const events = Array.isArray(pr.events) ? pr.events : [];
  const at = (type) =>
    events
      .filter((event) => event.type === type)
      .map((event) => timestamp(event.at))
      .filter(Number.isFinite)
      .sort((left, right) => left - right);
  return { events, at };
}

function splitPr(pr) {
  const { events, at } = parseEvents(pr);
  const prStart = timestamp(pr.startedAt ?? pr.createdAt);
  const prEnd = timestamp(pr.mergedAt ?? pr.completedAt ?? pr.updatedAt);
  const boundedEnd = prEnd ?? Date.now();
  const get = (types) => {
    for (const type of types) {
      const found = at(type);
      if (found.length) return found[0];
    }
    return null;
  };
  const firstStart = get(["first_dispatch", "dispatch_started", "started"]);
  const submit = get(["submitted"]),
    push = get(["pushed"]),
    reviewStart = get(["review_started"]),
    reviewEnd = get(["review_completed", "approved"]);
  const colabMs = events
    .filter((event) => event.kind === "colab-pool" || event.kind === "colab")
    .reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0);
  const odcEvents = events.filter((event) => event.kind === "old-data-copy-evidence" || event.kind === "odc");
  const gatesMs = events
    .filter((event) => event.kind === "quick-gates" || event.kind === "local-gate")
    .reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0);
  const ci = Array.isArray(pr.checks) ? pr.checks : [];
  const ciPassMs = ci
    .filter((check) => check.conclusion === "success")
    .reduce((sum, check) => sum + Number(check.durationMs ?? 0), 0);
  const ciFailMs = ci
    .filter((check) => check.conclusion && check.conclusion !== "success")
    .reduce((sum, check) => sum + Number(check.durationMs ?? 0), 0);
  const rework = events.filter((event) => event.type === "reworked");
  const reworkMs =
    rework.reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0) + Number(pr.workerLlmReworkMs ?? 0);
  const firstPassMs = Number(
    pr.workerLlmFirstPassMs ??
      events.filter((event) => event.pass === 1).reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0),
  );
  const subcommandMs = events
    .filter((event) => event.kind === "verification-subprocess")
    .reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0);
  const eventReviewMs =
    reviewStart !== null && reviewEnd !== null ? Math.max(0, reviewEnd - reviewStart) : Number(pr.reviewMs ?? 0);
  const submitToPushWaitMs =
    submit !== null && push !== null ? Math.max(0, push - submit) : Number(pr.submitToPushWaitMs ?? 0);
  const stages = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
  stages.launchPrepMs =
    prStart !== null && firstStart !== null ? Math.max(0, firstStart - prStart) : Number(pr.launchPrepMs ?? 0);
  stages.workerLlmFirstPassMs = Math.max(0, firstPassMs - subcommandMs);
  stages.workerLlmReworkMs = reworkMs;
  stages.verifyColabMs = colabMs;
  stages.verifyOldDataCopyMs =
    odcEvents.reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0) || Number(pr.verifyOldDataCopyMs ?? 0);
  stages.verifyLocalGatesMs = gatesMs;
  stages.submitToPushWaitMs = submitToPushWaitMs;
  stages.ciPassMs = ciPassMs;
  stages.ciFailMs = ciFailMs;
  stages.reviewMs = eventReviewMs;
  const summary = runtimeSummary(pr.runtimeDispatches, prStart, prEnd ?? boundedEnd);
  if (summary) {
    if (stages.workerLlmFirstPassMs === 0) stages.workerLlmFirstPassMs = summary.firstPassMs;
    if (stages.workerLlmReworkMs === 0) stages.workerLlmReworkMs = summary.reworkMs;
    if (stages.verifyColabMs === 0) stages.verifyColabMs = summary.colabMs;
    if (stages.verifyOldDataCopyMs === 0) stages.verifyOldDataCopyMs = summary.odcMs;
    if (stages.verifyLocalGatesMs === 0) stages.verifyLocalGatesMs = summary.gatesMs;
    if (stages.reviewMs === 0) stages.reviewMs = summary.reviewMs;
  }
  const windowStart =
    summary?.earliest != null && (prStart === null || summary.earliest < prStart) ? summary.earliest : prStart;
  const attributed = Object.values(stages).reduce((sum, value) => sum + value, 0);
  const total = windowStart !== null ? Math.max(0, boundedEnd - windowStart) : attributed;
  stages.deadWaitMs = Math.max(0, total - attributed);
  const humanPauseMs = Math.min(summary?.humanPauseMs ?? 0, stages.deadWaitMs);
  const heterogeneousReviewMs = summary && stages.reviewMs === summary.reviewMs ? summary.heterogeneousReviewMs : 0;
  const sumStages = Object.values(stages).reduce((sum, value) => sum + value, 0);
  return {
    number: pr.number ?? null,
    stages,
    totalMs: sumStages,
    events,
    checks: ci,
    odcCount: odcEvents.length,
    credentialRejectedCount: events.filter((event) => event.code === "execution_credential_rejected").length,
    reconnectCount: events.filter((event) => event.type === "reconnect").length + (summary?.reconnects ?? 0),
    partial: !pr.createdAt || !Array.isArray(pr.checks) || (events.length === 0 && !pr.runtimeJoined),
    runtimeJoined: Boolean(pr.runtimeJoined && summary),
    model: summary?.model ?? pr.model ?? null,
    effort: summary?.effort ?? pr.reasoningEffort ?? pr.effort ?? null,
    prePrMs: summary?.prePrMs ?? 0,
    prePrCodingMs: summary?.prePrCodingMs ?? 0,
    prePrTestMs: summary?.prePrTestMs ?? 0,
    deadWaitBreakdown: {
      codingReworkMs: stages.workerLlmFirstPassMs + stages.workerLlmReworkMs,
      colabMs: stages.verifyColabMs,
      heterogeneousReviewMs,
      humanPauseMs,
      idleMs: stages.deadWaitMs - humanPauseMs,
    },
  };
}

function detectAnomalies(pr, baselines) {
  const anomalies = [];
  const add = (code, severity, stage, actualMs, evidence, baseline = baselines[stage]) => {
    anomalies.push({
      code,
      severity,
      actualMs,
      baselineP50Ms: baseline?.p50Ms ?? null,
      baselineP90Ms: baseline?.p90Ms ?? null,
      ratioToP50: baseline?.p50Ms > 0 ? Number((actualMs / baseline.p50Ms).toFixed(2)) : null,
      evidence,
    });
  };
  const failedJobs = pr.checks
    .filter((check) => check.conclusion && check.conclusion !== "success" && LOCAL_FAILURE_JOBS.test(check.name))
    .map((check) => check.name);
  if (failedJobs.length)
    add(
      "PREVENTABLE_CI_REWORK",
      "high",
      "ciFailMs",
      pr.stages.ciFailMs,
      `本地可前移失败门禁: ${[...new Set(failedJobs)].join(", ")}`,
    );
  const colabBaseline = baselines.verifyColabMs;
  if (
    pr.stages.verifyColabMs > 0 &&
    ((colabBaseline?.p90Ms != null && pr.stages.verifyColabMs > colabBaseline.p90Ms) ||
      pr.stages.verifyColabMs / Math.max(1, pr.totalMs) > 0.25)
  )
    add(
      "COLAB_BOTTLENECK",
      "high",
      "verifyColabMs",
      pr.stages.verifyColabMs,
      `Colab 耗时占总时长 ${((100 * pr.stages.verifyColabMs) / Math.max(1, pr.totalMs)).toFixed(1)}%`,
    );
  if (
    pr.odcCount >= 2 ||
    (pr.stages.verifyOldDataCopyMs > 0 &&
      baselines.verifyOldDataCopyMs?.p90Ms != null &&
      pr.stages.verifyOldDataCopyMs > baselines.verifyOldDataCopyMs.p90Ms)
  )
    add(
      "ODC_REPEAT_TAX",
      "high",
      "verifyOldDataCopyMs",
      pr.stages.verifyOldDataCopyMs,
      `全量 ODC 触发 ${pr.odcCount} 次`,
    );
  const waitMs = pr.stages.deadWaitMs + pr.stages.submitToPushWaitMs;
  const waitSamples = pr.peers.map((peer) => peer.stages.deadWaitMs + peer.stages.submitToPushWaitMs);
  const waitBaseline = { p50Ms: percentile(waitSamples, 0.5), p90Ms: percentile(waitSamples, 0.9) };
  if ((waitBaseline.p90Ms != null && waitMs > waitBaseline.p90Ms) || pr.credentialRejectedCount > 0)
    add(
      "HANDOFF_DEAD_WAIT",
      "high",
      "deadWaitMs",
      waitMs,
      `死等与交接等待 ${waitMs}ms，credential rejected ${pr.credentialRejectedCount} 次`,
      waitBaseline,
    );
  const slowLlm = [pr.stages.workerLlmFirstPassMs, pr.stages.workerLlmReworkMs].some(
    (actual) => actual > 0 && actual > (baselines.workerLlmFirstPassMs?.p90Ms ?? Infinity),
  );
  if (slowLlm && pr.reconnectCount > 1)
    add(
      "MODEL_SPIN_OR_RECONNECT",
      "medium",
      "workerLlmFirstPassMs",
      Math.max(pr.stages.workerLlmFirstPassMs, pr.stages.workerLlmReworkMs),
      `慢编码轮次伴随 ${pr.reconnectCount} 次重连`,
    );
  if (
    pr.stages.reviewMs > 30 * 60_000 ||
    (baselines.reviewMs?.p90Ms != null && pr.stages.reviewMs > baselines.reviewMs.p90Ms)
  )
    add("REVIEWER_SLOW_OUTLIER", "medium", "reviewMs", pr.stages.reviewMs, `审阅耗时 ${pr.stages.reviewMs}ms`);
  return anomalies;
}

function aggregateReport(reports) {
  const groups = new Map();
  for (const pr of reports) {
    const model = pr.model ?? "unknown";
    const effort = pr.effort ?? "unknown";
    const key = `${model}\u0000${effort}`;
    const bucket = groups.get(key) ?? { model, effort, durations: [] };
    bucket.durations.push(pr.totalMs);
    groups.set(key, bucket);
  }
  const byModelEffort = [...groups.values()]
    .map((bucket) => ({
      model: bucket.model,
      effort: bucket.effort,
      sampleCount: bucket.durations.length,
      p50Ms: percentile(bucket.durations, 0.5),
      p90Ms: percentile(bucket.durations, 0.9),
    }))
    .sort(
      (left, right) => left.model.localeCompare(right.model) || String(left.effort).localeCompare(String(right.effort)),
    );
  const jobs = new Map();
  for (const pr of reports) {
    for (const check of pr.checks ?? []) {
      if (!check?.conclusion || FAILED_CHECK.has(check.conclusion)) continue;
      const name = String(check.name ?? "unknown");
      const slot = jobs.get(name) ?? { name, failures: 0, durationMs: 0 };
      slot.failures += 1;
      slot.durationMs += Math.max(0, Number(check.durationMs) || 0);
      jobs.set(name, slot);
    }
  }
  const failedJobs = [...jobs.values()]
    .sort((left, right) => right.durationMs - left.durationMs || left.name.localeCompare(right.name))
    .slice(0, 10);
  return { byModelEffort, failedJobs };
}

export function analyze(
  input,
  {
    windowDays = 30,
    prNumber = null,
    now = Date.now(),
    runtimeStatus = "available",
    ghStatus = "available",
    dispatchCount = 0,
    joinedPullRequests = 0,
  } = {},
) {
  const all = (Array.isArray(input.prs) ? input.prs : [])
    .filter((pr) => {
      const created = timestamp(pr.createdAt);
      return created === null || created >= now - windowDays * 86_400_000;
    })
    .map(splitPr);
  const reports = all.filter((pr) => prNumber === null || Number(pr.number) === prNumber);
  const baselines = Object.fromEntries(
    STAGES.map((stage) => {
      const sample = all.filter((pr) => !pr.partial && (prNumber === null || Number(pr.number) !== prNumber));
      const values = sample.map((pr) => pr.stages[stage]);
      return [stage, { sampleCount: values.length, p50Ms: percentile(values, 0.5), p90Ms: percentile(values, 0.9) }];
    }),
  );
  for (const pr of reports) {
    // All-PR reports use leave-one-out baselines so a slow PR cannot normalize itself.
    const peerBaselines = Object.fromEntries(
      STAGES.map((stage) => {
        const values = all
          .filter((candidate) => !candidate.partial && candidate.number !== pr.number)
          .map((candidate) => candidate.stages[stage]);
        return [stage, { sampleCount: values.length, p50Ms: percentile(values, 0.5), p90Ms: percentile(values, 0.9) }];
      }),
    );
    pr.peers = all.filter((candidate) => candidate.number !== pr.number && !candidate.partial);
    pr.anomalies = detectAnomalies(pr, peerBaselines);
    delete pr.peers;
  }
  const partial = runtimeStatus !== "available" || ghStatus !== "available" || reports.some((pr) => pr.partial);
  return {
    schema: SCHEMA,
    windowDays,
    generatedAt: new Date(now).toISOString(),
    status: partial ? "partial" : "complete",
    sources: { runtime: runtimeStatus, github: ghStatus },
    runtimeJoin: { dispatches: dispatchCount, joinedPullRequests },
    stageNames: STAGES,
    baselines,
    aggregations: aggregateReport(reports),
    pullRequests: reports,
  };
}

function parseArgs(args) {
  const result = {
    windowDays: 30,
    prNumber: null,
    json: false,
    noGh: false,
    fixture: null,
    runtimeDir: process.env.HA_RUNTIME_DIR ?? (existsSync(".harness/runtime") ? ".harness/runtime" : null),
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") result.json = true;
    else if (arg === "--no-gh") result.noGh = true;
    else if (["--window", "--pr", "--fixture", "--runtime-dir"].includes(arg)) {
      const value = args[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      if (arg === "--window") {
        const match = /^(\d+)d$/u.exec(value);
        if (!match || Number(match[1]) < 1) throw new Error("--window expects positive Nd");
        result.windowDays = Number(match[1]);
      }
      if (arg === "--pr") {
        if (!/^\d+$/u.test(value)) throw new Error("--pr expects a number");
        result.prNumber = Number(value);
      }
      if (arg === "--fixture") result.fixture = value;
      if (arg === "--runtime-dir") result.runtimeDir = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return result;
}

export function collect(options) {
  const runtime = collectRuntime(options.runtimeDir);
  let prs = [];
  let ghStatus = "unavailable";
  if (options.fixture) {
    const fixture = readJson(options.fixture);
    prs = Array.isArray(fixture) ? fixture : (fixture.pullRequests ?? fixture.prs ?? []);
    ghStatus = "available";
  } else if (!options.noGh) {
    const github = collectGh(options.windowDays, options.now ?? Date.now());
    prs = github.prs;
    ghStatus = github.status;
  }
  if (!prs.length) prs = runtime.entries.filter((entry) => numberedPullRequest(entry));
  const joined = attachRuntime(prs, runtime.dispatches);
  return analyze(
    { prs: joined.prs },
    {
      ...options,
      runtimeStatus: runtime.status,
      ghStatus,
      dispatchCount: joined.dispatches,
      joinedPullRequests: joined.joinedPullRequests,
    },
  );
}

export function renderMarkdown(report) {
  const lines = [
    "# PR pipeline telemetry",
    "",
    `Status: ${report.status}`,
    "",
    "| PR | Total | Slowest stage | Anomalies |",
    "| ---: | ---: | --- | ---: |",
  ];
  for (const pr of report.pullRequests) {
    const [slowest, ms] = Object.entries(pr.stages).sort((left, right) => right[1] - left[1])[0] ?? ["—", 0];
    lines.push(
      `| ${pr.number ?? "—"} | ${minutes(pr.totalMs)} | ${slowest} (${minutes(ms)}) | ${pr.anomalies.length} |`,
    );
  }
  lines.push(
    "",
    "## Phase breakdown",
    "",
    "| PR | Pre-PR | Coding/rework | Colab | Heterogeneous review | Human pause | Idle |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const pr of report.pullRequests) {
    const breakdown = pr.deadWaitBreakdown ?? {
      codingReworkMs: 0,
      colabMs: 0,
      heterogeneousReviewMs: 0,
      humanPauseMs: 0,
      idleMs: 0,
    };
    lines.push(
      `| ${pr.number ?? "—"} | ${minutes(pr.prePrMs ?? 0)} | ${minutes(breakdown.codingReworkMs)} | ${minutes(breakdown.colabMs)} | ${minutes(breakdown.heterogeneousReviewMs)} | ${minutes(breakdown.humanPauseMs)} | ${minutes(breakdown.idleMs)} |`,
    );
  }
  const aggregations = report.aggregations ?? { byModelEffort: [], failedJobs: [] };
  lines.push(
    "",
    "## Model + effort",
    "",
    "| Model | Effort | Samples | P50 | P90 |",
    "| --- | --- | ---: | ---: | ---: |",
  );
  for (const row of aggregations.byModelEffort) {
    lines.push(
      `| ${row.model} | ${row.effort} | ${row.sampleCount} | ${minutes(row.p50Ms ?? 0)} | ${minutes(row.p90Ms ?? 0)} |`,
    );
  }
  lines.push("", "## Top failed CI jobs", "", "| Job | Failures | Duration |", "| --- | ---: | ---: |");
  for (const row of aggregations.failedJobs) {
    lines.push(`| ${row.name} | ${row.failures} | ${minutes(row.durationMs)} |`);
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = collect(options);
    console.log(options.json ? JSON.stringify(report) : renderMarkdown(report));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
