#!/usr/bin/env node
/** Read-only PR delivery telemetry with fixture-first offline collection. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

function collectRuntime(directory) {
  const entries = [];
  if (!directory) return { entries, status: "unavailable" };
  try {
    const pending = [directory];
    while (pending.length) {
      const current = pending.pop();
      for (const name of readdirSync(current)) {
        const file = path.join(current, name);
        if (statSync(file).isDirectory()) {
          pending.push(file);
          continue;
        }
        if (!/\.(json|jsonl)$/iu.test(name)) continue;
        const content = readFileSync(file, "utf8");
        if (name.endsWith(".jsonl")) {
          for (const line of content.split(/\r?\n/u).filter(Boolean)) entries.push(JSON.parse(line));
        } else {
          const parsed = JSON.parse(content);
          entries.push(...(Array.isArray(parsed) ? parsed : [parsed]));
        }
      }
    }
    return { entries, status: "available" };
  } catch (error) {
    return {
      entries,
      status: entries.length ? "partial" : "unavailable",
      reason: error.code ?? "invalid_runtime_data",
    };
  }
}

function collectGh(windowDays, now) {
  const result = spawnSync(
    "gh",
    ["pr", "list", "--state", "all", "--limit", "500", "--json", "number,title,url,createdAt,mergedAt,updatedAt"],
    {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (result.status !== 0 || result.error)
    return { prs: [], status: "unavailable", reason: result.error?.code ?? `gh_exit_${result.status}` };
  try {
    const since = now - windowDays * 86_400_000;
    const prs = JSON.parse(result.stdout).filter((pr) => timestamp(pr.createdAt) >= since);
    for (const pr of prs) {
      const detail = spawnSync("gh", ["pr", "view", String(pr.number), "--json", "headRefName,reviews"], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      if (detail.status !== 0 || detail.error) continue;
      try {
        const view = JSON.parse(detail.stdout);
        pr.reviews = Array.isArray(view.reviews) ? view.reviews : [];
        const runs = spawnSync(
          "gh",
          [
            "run",
            "list",
            "--branch",
            view.headRefName,
            "--limit",
            "100",
            "--json",
            "name,conclusion,startedAt,updatedAt",
          ],
          {
            encoding: "utf8",
            timeout: 15_000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          },
        );
        if (runs.status === 0 && !runs.error) {
          pr.checks = JSON.parse(runs.stdout).map((run) => ({
            name: run.name,
            conclusion: run.conclusion,
            durationMs: Math.max(0, (timestamp(run.updatedAt) ?? 0) - (timestamp(run.startedAt) ?? 0)),
          }));
        }
      } catch {
        // Keep the PR row and mark unavailable details through missing telemetry fields.
      }
    }
    return { prs, status: "available" };
  } catch {
    return { prs: [], status: "unavailable", reason: "invalid_gh_json" };
  }
}

function parseEvents(pr) {
  const events = Array.isArray(pr.events) ? pr.events : [];
  const at = (type) =>
    events
      .filter((event) => event.type === type)
      .map((event) => timestamp(event.at))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
  return { events, at };
}

function splitPr(pr) {
  const { events, at } = parseEvents(pr);
  const totalStart = timestamp(pr.startedAt ?? pr.createdAt);
  const totalEnd = timestamp(pr.mergedAt ?? pr.completedAt ?? pr.updatedAt);
  const boundedEnd = totalEnd ?? Date.now();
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
  const reviewMs =
    reviewStart !== null && reviewEnd !== null ? Math.max(0, reviewEnd - reviewStart) : Number(pr.reviewMs ?? 0);
  const submitToPushWaitMs =
    submit !== null && push !== null ? Math.max(0, push - submit) : Number(pr.submitToPushWaitMs ?? 0);
  const stages = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
  stages.launchPrepMs =
    totalStart !== null && firstStart !== null ? Math.max(0, firstStart - totalStart) : Number(pr.launchPrepMs ?? 0);
  stages.workerLlmFirstPassMs = Math.max(0, firstPassMs - subcommandMs);
  stages.workerLlmReworkMs = reworkMs;
  stages.verifyColabMs = colabMs;
  stages.verifyOldDataCopyMs =
    odcEvents.reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0) || Number(pr.verifyOldDataCopyMs ?? 0);
  stages.verifyLocalGatesMs = gatesMs;
  stages.submitToPushWaitMs = submitToPushWaitMs;
  stages.ciPassMs = ciPassMs;
  stages.ciFailMs = ciFailMs;
  stages.reviewMs = reviewMs;
  const attributed = Object.values(stages).reduce((sum, value) => sum + value, 0);
  const total = totalStart !== null ? Math.max(0, boundedEnd - totalStart) : attributed;
  stages.deadWaitMs = Math.max(0, total - attributed);
  const sumStages = Object.values(stages).reduce((sum, value) => sum + value, 0);
  return {
    number: pr.number ?? null,
    stages,
    totalMs: sumStages,
    events,
    checks: ci,
    odcCount: odcEvents.length,
    credentialRejectedCount: events.filter((event) => event.code === "execution_credential_rejected").length,
    reconnectCount: events.filter((event) => event.type === "reconnect").length,
    partial: !pr.createdAt || events.length === 0 || !Array.isArray(pr.checks),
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

export function analyze(
  input,
  { windowDays = 30, prNumber = null, now = Date.now(), runtimeStatus = "available", ghStatus = "available" } = {},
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
    stageNames: STAGES,
    baselines,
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
  let prs = [],
    ghStatus = "unavailable";
  if (options.fixture) {
    const fixture = readJson(options.fixture);
    prs = Array.isArray(fixture) ? fixture : (fixture.pullRequests ?? fixture.prs ?? []);
    ghStatus = "available";
  } else if (!options.noGh) {
    const github = collectGh(options.windowDays, Date.now());
    prs = github.prs;
    ghStatus = github.status;
  }
  if (!prs.length && runtime.entries.length)
    prs = runtime.entries.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        Number.isFinite(Number(entry.number ?? entry.prNumber ?? entry.pullRequestNumber)) &&
        Number(entry.number ?? entry.prNumber ?? entry.pullRequestNumber) > 0,
    );
  return analyze({ prs }, { ...options, runtimeStatus: runtime.status, ghStatus });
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
    const [slowest, ms] = Object.entries(pr.stages).sort((a, b) => b[1] - a[1])[0] ?? ["—", 0];
    lines.push(
      `| ${pr.number ?? "—"} | ${(pr.totalMs / 60_000).toFixed(1)} min | ${slowest} (${(ms / 60_000).toFixed(1)} min) | ${pr.anomalies.length} |`,
    );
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
