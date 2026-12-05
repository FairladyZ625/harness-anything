#!/usr/bin/env node
/**
 * Deterministic, read-only fleet telemetry snapshot.
 *
 * The command probes existing read APIs only. Probe failures are data in the
 * snapshot, so an offline node never looks healthy by accident.
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const SNAPSHOT_SCHEMA = "fleet-efficiency-snapshot/v1";
export const HOLDS_SCHEMA = "fleet-efficiency-holds/v1";
export const MAX_OUTPUT_BYTES = 16 * 1024;
export const KNOWN_HOLDS_V1_SCHEMA = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: HOLDS_SCHEMA,
  type: "object",
  additionalProperties: false,
  required: ["schema", "holds"],
  properties: {
    schema: { const: HOLDS_SCHEMA },
    holds: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "reason", "owner", "expiresAt"],
        properties: {
          key: { type: "string", minLength: 1 },
          reason: { type: "string", minLength: 1 },
          owner: { type: "string", minLength: 1 },
          expiresAt: { type: "string", format: "date-time" },
        },
      },
    },
  },
});

export const DEFAULT_TIMEOUT_MS = 15_000;
export const PROBE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_WINDOW_HOURS = 24;
const THRESHOLDS = Object.freeze({
  taskStallHours: 8,
  reviewStallHours: 12,
  ciFlakeRatio: 0.2,
  ciFlakeMinimumRuns: 5,
  colabUtilizationMinimum: 0.25,
  colabSlotSaturation: 0.9,
  colabSlowSeconds: 120,
  fleetLagSeconds: 300,
});

function unavailable(reason) {
  return {
    status: "unavailable",
    reason: String(reason)
      .replace(/[^A-Za-z0-9_.:-]/gu, "_")
      .slice(0, 96),
  };
}

function available(value) {
  return { status: "ok", value };
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseIso(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : null;
}

function ageHours(value, nowMs) {
  const timestamp = parseIso(value);
  return timestamp === null ? null : Math.max(0, (nowMs - timestamp) / 3_600_000);
}

function unwrapHaJson(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (typeof value.evidence === "string") {
    try {
      return unwrapHaJson(JSON.parse(value.evidence));
    } catch {
      return value;
    }
  }
  return value;
}

function readJson(filePath) {
  if (!existsSync(filePath)) return { ok: false, reason: "file_missing" };
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

/**
 * On Windows, npm-installed CLIs (ha, gh, colab-pool) are .cmd shims that
 * spawnSync cannot start directly. Commands and args here are fixed internal
 * read-only probes, so routing through cmd.exe with an argument list is safe.
 */
export function probeInvocation(command, args, { platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") return { file: command, args };
  if (command === "gh") return { file: "gh.exe", args };
  return { file: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command, ...args] };
}

export function runJsonProbe(
  command,
  args,
  { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, platform = process.platform, spawn = spawnSync } = {},
) {
  try {
    const invocation = probeInvocation(command, args, { platform, env });
    const result = spawn(invocation.file, invocation.args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: PROBE_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    if (result.error) return unavailable(result.error.code ?? "probe_failed");
    if (result.status !== 0) return unavailable(`exit_${result.status}`);
    try {
      return available(unwrapHaJson(JSON.parse(result.stdout || "null")));
    } catch {
      return unavailable("invalid_json_output");
    }
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : "probe_failed");
  }
}

export function defaultProbes({
  cwd = process.cwd(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
  env = process.env,
  spawn = spawnSync,
} = {}) {
  const taskList = (status) =>
    runJsonProbe("ha", ["task", "list", "--status", status, "--limit", "500", "--json"], {
      cwd,
      timeoutMs,
      platform,
      env,
      spawn,
    });
  const pullRequests = () => {
    const fields = "number,title,state,createdAt,mergedAt,updatedAt,reviews,statusCheckRollup";
    const open = runJsonProbe("gh", ["pr", "list", "--state", "open", "--limit", "25", "--json", fields], {
      cwd,
      timeoutMs,
      platform,
      env,
      spawn,
    });
    const closed = runJsonProbe("gh", ["pr", "list", "--state", "closed", "--limit", "25", "--json", fields], {
      cwd,
      timeoutMs,
      platform,
      env,
      spawn,
    });
    if (open.status === "unavailable") return open;
    if (closed.status === "unavailable") return closed;
    if (!Array.isArray(open.value) || !Array.isArray(closed.value)) return unavailable("invalid_pr_list_output");
    return available([...open.value, ...closed.value]);
  };
  return {
    fleet: () => runJsonProbe("ha", ["daemon", "fleet", "status", "--json"], { cwd, timeoutMs }),
    tasks: () => {
      const active = taskList("active");
      const review = taskList("in_review");
      if (active.status === "unavailable" && review.status === "unavailable") return active;
      const activeRows = active.status === "ok" ? (Array.isArray(active.value?.rows) ? active.value.rows : []) : [];
      const reviewRows =
        review.status === "ok"
          ? (Array.isArray(review.value?.rows) ? review.value.rows : []).map((task) => ({
              ...task,
              currentNode: "review",
            }))
          : [];
      return available([...activeRows, ...reviewRows]);
    },
    prs: pullRequests,
    colab: () => runJsonProbe("colab-pool", ["status", "--json"], { cwd, timeoutMs }),
  };
}

function normalizeProbe(probe) {
  try {
    const value = typeof probe === "function" ? probe() : probe;
    if (value?.status === "unavailable") return unavailable(value.reason);
    if (value?.status === "ok") return value;
    return available(value);
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : "probe_failed");
  }
}

function loadHolds(holds) {
  if (holds === undefined) return [];
  if (Array.isArray(holds)) return holds;
  if (holds && holds.schema === HOLDS_SCHEMA && Array.isArray(holds.holds)) return holds.holds;
  return [];
}

function evaluateHolds(holds, nowMs) {
  const active = new Map();
  const expiredHolds = [];
  const invalidHolds = [];
  const registryUnavailable = holds?.status === "unavailable";
  if (
    holds !== undefined &&
    !registryUnavailable &&
    !Array.isArray(holds) &&
    (!holds || holds.schema !== HOLDS_SCHEMA || !Array.isArray(holds.holds))
  )
    invalidHolds.push({ key: null });
  for (const hold of loadHolds(holds)) {
    if (
      !hold ||
      typeof hold.key !== "string" ||
      hold.key.length === 0 ||
      typeof hold.reason !== "string" ||
      hold.reason.length === 0 ||
      typeof hold.owner !== "string" ||
      hold.owner.length === 0 ||
      typeof hold.expiresAt !== "string" ||
      parseIso(hold.expiresAt) === null
    ) {
      invalidHolds.push({ key: typeof hold?.key === "string" ? hold.key.slice(0, 96) : null });
      continue;
    }
    const expiry = parseIso(hold.expiresAt);
    if (expiry === null || expiry <= nowMs) {
      expiredHolds.push({
        key: hold.key.slice(0, 96),
        expiresAt: hold.expiresAt.slice(0, 40),
        reason: hold.reason.slice(0, 180),
      });
    } else {
      active.set(hold.key, {
        key: hold.key.slice(0, 96),
        reason: hold.reason.slice(0, 180),
        owner: hold.owner.slice(0, 80),
        expiresAt: hold.expiresAt.slice(0, 40),
      });
    }
  }
  return { active, expiredHolds, invalidHolds, registryUnavailable };
}

// Work umbrella tasks are long-lived by design; they are not stalls.
function isWorkingTask(task) {
  return task?.taskClass !== "work";
}

function taskSignals(tasks, nowMs) {
  const rows = Array.isArray(tasks) ? tasks : Array.isArray(tasks?.rows) ? tasks.rows : [];
  return rows.filter(isWorkingTask).flatMap((task) => {
    const age = ageHours(task.updatedAt ?? task.createdAt, nowMs);
    if (age === null || age < THRESHOLDS.taskStallHours) return [];
    const key = task.reviewPending || task.currentNode === "review" ? "review-stall" : "task-stall";
    const threshold = key === "review-stall" ? THRESHOLDS.reviewStallHours : THRESHOLDS.taskStallHours;
    if (age < threshold) return [];
    return [
      {
        key: `${key}:${task.taskId ?? "unknown"}`,
        kind: key,
        id: task.taskId ?? null,
        ageHours: Number(age.toFixed(2)),
        thresholdHours: threshold,
      },
    ];
  });
}

function pullPrRows(prs) {
  if (Array.isArray(prs)) return prs;
  if (Array.isArray(prs?.items)) return prs.items;
  if (Array.isArray(prs?.pullRequests)) return prs.pullRequests;
  return [];
}

function pullCiChecks(pr) {
  const checks = pr?.statusCheckRollup;
  if (!Array.isArray(checks)) return [];
  return checks.flatMap((check) => {
    const conclusion = String(check?.conclusion ?? check?.status ?? "").toLowerCase();
    return conclusion ? [{ name: String(check?.name ?? check?.context ?? "unknown"), conclusion }] : [];
  });
}

function prSignals(prs, nowMs) {
  const rows = pullPrRows(prs);
  const merged = rows.filter((pr) => pr.mergedAt);
  const leadTimes = merged
    .map((pr) => {
      const start = parseIso(pr.createdAt);
      const end = parseIso(pr.mergedAt);
      return start !== null && end !== null ? (end - start) / 3_600_000 : null;
    })
    .filter((value) => value !== null);
  const checks = rows.flatMap(pullCiChecks);
  const failures = checks.filter((check) =>
    ["failure", "failed", "cancelled", "timed_out"].includes(check.conclusion),
  ).length;
  const groups = new Map();
  for (const check of checks) {
    const group = groups.get(check.name) ?? { success: 0, failure: 0 };
    if (["success", "neutral", "skipped"].includes(check.conclusion)) group.success += 1;
    if (["failure", "failed", "cancelled", "timed_out"].includes(check.conclusion)) group.failure += 1;
    groups.set(check.name, group);
  }
  const flakyGroups = [...groups.values()].filter((group) => group.success > 0 && group.failure > 0);
  const ciRate = checks.length > 0 ? failures / checks.length : null;
  const staleReviews = rows.filter((pr) => {
    const age = ageHours(pr.updatedAt ?? pr.createdAt, nowMs);
    return pr.state === "OPEN" && age !== null && age >= THRESHOLDS.reviewStallHours;
  }).length;
  return {
    windowHours: DEFAULT_WINDOW_HOURS,
    opened: rows.filter((pr) => pr.createdAt && ageHours(pr.createdAt, nowMs) <= DEFAULT_WINDOW_HOURS).length,
    merged: merged.filter((pr) => ageHours(pr.mergedAt, nowMs) <= DEFAULT_WINDOW_HOURS).length,
    averageLeadTimeHours:
      leadTimes.length > 0
        ? Number((leadTimes.reduce((sum, value) => sum + value, 0) / leadTimes.length).toFixed(2))
        : null,
    ciChecks: checks.length,
    ciFailures: failures,
    ciFlakeRate: ciRate === null ? null : Number(ciRate.toFixed(3)),
    flakyCheckGroups: flakyGroups.length,
    staleReviews,
  };
}

function colabSignals(colab, nowMs) {
  if (!colab || typeof colab !== "object") return {};
  const activeSlots = finiteNumber(colab.activeSlots);
  const maxSlots = finiteNumber(colab.maxSlots);
  const availableCpu = finiteNumber(colab.availableCpu);
  const totalCpu = finiteNumber(colab.totalPoolCpus);
  const utilization = totalCpu && availableCpu !== null ? Math.max(0, 1 - availableCpu / totalCpu) : null;
  const nodes = Array.isArray(colab.nodes) ? colab.nodes : [];
  const bootstrapTimes = nodes.map((node) => finiteNumber(node.bootstrap_seconds)).filter((value) => value !== null);
  const keepaliveAges = nodes
    .map((node) => {
      const timestamp = finiteNumber(node.last_keepalive_at);
      return timestamp === null ? null : Math.max(0, nowMs / 1000 - timestamp);
    })
    .filter((value) => value !== null);
  return {
    available: true,
    activeNodes: finiteNumber(colab.activeNodes),
    totalPoolCpus: totalCpu,
    availableCpu,
    activeSlots,
    maxSlots,
    slotUtilization: activeSlots !== null && maxSlots > 0 ? Number((activeSlots / maxSlots).toFixed(3)) : null,
    cpuUtilization: utilization === null ? null : Number(utilization.toFixed(3)),
    totalPaidBalanceCu: finiteNumber(colab.totalPaidBalanceCu),
    estimatedPoolBurnHourly: finiteNumber(colab.estimatedPoolBurnHourly),
    bootstrapSeconds:
      finiteNumber(colab.bootstrapSeconds) ??
      (bootstrapTimes.length > 0
        ? Number((bootstrapTimes.reduce((sum, value) => sum + value, 0) / bootstrapTimes.length).toFixed(2))
        : null),
    nodeHealth: nodes.slice(0, 20).map((node) => ({
      id: String(node.node_id ?? "unknown"),
      status: String(node.status ?? "unknown"),
      tier: String(node.tier ?? "unknown"),
    })),
    maxNodeKeepaliveAgeSeconds: keepaliveAges.length > 0 ? Number(Math.max(...keepaliveAges).toFixed(1)) : null,
  };
}

const READY_ONLINE_TEXT = new Set(["running", "connected", "online"]);

function fleetSignals(fleet) {
  if (!fleet || typeof fleet !== "object") return {};
  const nodes = Array.isArray(fleet.nodes) ? fleet.nodes : [];
  const lagging = nodes.filter((node) => {
    if (finiteNumber(node.lagSeconds) !== null && node.lagSeconds >= THRESHOLDS.fleetLagSeconds) return true;
    const replica = node.replica;
    if (!replica || typeof replica !== "object") return false;
    const lagMs = finiteNumber(replica.lagMs);
    return replica.connected === false || (lagMs !== null && lagMs >= THRESHOLDS.fleetLagSeconds * 1000);
  }).length;
  return {
    available: true,
    nodes: nodes.length,
    ready: nodes.filter((node) => node.status === "ready" || READY_ONLINE_TEXT.has(node.online?.text)).length,
    lagging,
  };
}

function evaluateBreaches({ fleet, tasks, prs, colab, nowMs }) {
  const breaches = [...taskSignals(tasks, nowMs)];
  const pr = prSignals(prs, nowMs);
  if (
    pr.ciChecks >= THRESHOLDS.ciFlakeMinimumRuns &&
    pr.flakyCheckGroups > 0 &&
    pr.ciFlakeRate >= THRESHOLDS.ciFlakeRatio
  )
    breaches.push({
      key: "ci-flake-hotspot",
      kind: "ci-flake-hotspot",
      rate: pr.ciFlakeRate,
      checks: pr.ciChecks,
      groups: pr.flakyCheckGroups,
    });
  const colabData = colabSignals(colab, nowMs);
  if (colabData.cpuUtilization !== null && colabData.cpuUtilization < THRESHOLDS.colabUtilizationMinimum)
    breaches.push({ key: "colab-under-utilized", kind: "colab-under-utilized", utilization: colabData.cpuUtilization });
  if (colabData.slotUtilization !== null && colabData.slotUtilization >= THRESHOLDS.colabSlotSaturation)
    breaches.push({
      key: "colab-slot-saturation",
      kind: "colab-slot-saturation",
      utilization: colabData.slotUtilization,
    });
  if (colabData.bootstrapSeconds >= THRESHOLDS.colabSlowSeconds)
    breaches.push({ key: "colab-slow", kind: "colab-slow", seconds: colabData.bootstrapSeconds });
  const fleetData = fleetSignals(fleet);
  if (fleetData.lagging > 0) breaches.push({ key: "fleet-node-lag", kind: "fleet-node-lag", count: fleetData.lagging });
  else if (
    colabData.maxNodeKeepaliveAgeSeconds !== null &&
    colabData.maxNodeKeepaliveAgeSeconds >= THRESHOLDS.fleetLagSeconds
  )
    breaches.push({
      key: "fleet-node-lag",
      kind: "fleet-node-lag",
      count: 1,
      maxLagSeconds: colabData.maxNodeKeepaliveAgeSeconds,
    });
  return { breaches, pr, colabData, fleetData };
}

export function buildSnapshot({ probes = {}, holds = [], now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const observedAt = new Date(nowMs).toISOString();
  const fleetProbe = normalizeProbe(probes.fleet);
  const taskProbe = normalizeProbe(probes.tasks);
  const prProbe = normalizeProbe(probes.prs);
  const colabProbe = normalizeProbe(probes.colab);
  const rawFleet = fleetProbe.status === "ok" ? fleetProbe.value : null;
  const rawTasks = taskProbe.status === "ok" ? taskProbe.value : null;
  const rawPrs = prProbe.status === "ok" ? prProbe.value : null;
  const rawColab = colabProbe.status === "ok" ? colabProbe.value : null;
  const evaluated = evaluateBreaches({ fleet: rawFleet, tasks: rawTasks, prs: rawPrs, colab: rawColab, nowMs });
  const { active, expiredHolds, invalidHolds, registryUnavailable } = evaluateHolds(holds, nowMs);
  const suppressedByHold = [];
  const breaches = evaluated.breaches.filter((breach) => {
    const hold = active.get(breach.key);
    if (!hold) return true;
    suppressedByHold.push({ key: breach.key, hold });
    return false;
  });
  if (invalidHolds.length > 0)
    breaches.push({ key: "known-holds-invalid", kind: "known-holds-invalid", count: invalidHolds.length });
  breaches.sort((left, right) => left.key.localeCompare(right.key, "en"));
  expiredHolds.sort((left, right) => left.key.localeCompare(right.key, "en"));
  const breachCount = breaches.length;
  const suppressedCount = suppressedByHold.length;
  const expiredHoldCount = expiredHolds.length;
  return {
    schema: SNAPSHOT_SCHEMA,
    observedAt,
    alertTriggered: breaches.length > 0,
    breaches: breaches.slice(0, 25),
    breachCount,
    suppressedByHold: suppressedByHold.slice(0, 20),
    suppressedCount,
    expiredHolds: expiredHolds.slice(0, 20),
    expiredHoldCount,
    knownHolds: {
      status: registryUnavailable ? "unavailable" : invalidHolds.length > 0 ? "invalid" : "ok",
      ...(registryUnavailable ? { reason: holds.reason } : {}),
      invalidCount: invalidHolds.length,
    },
    fleet: fleetProbe.status === "ok" ? evaluated.fleetData : fleetProbe,
    tasks:
      taskProbe.status === "ok"
        ? {
            active: Array.isArray(rawTasks)
              ? rawTasks.filter((task) => isWorkingTask(task) && task.currentNode !== "review").length
              : (rawTasks?.rows?.filter(isWorkingTask).length ?? 0),
            inReview: Array.isArray(rawTasks)
              ? rawTasks.filter((task) => isWorkingTask(task) && task.currentNode === "review").length
              : 0,
          }
        : taskProbe,
    pullRequests: prProbe.status === "ok" ? evaluated.pr : prProbe,
    ci:
      prProbe.status === "ok"
        ? { checks: evaluated.pr.ciChecks, failures: evaluated.pr.ciFailures, flakeRate: evaluated.pr.ciFlakeRate }
        : prProbe,
    colab: colabProbe.status === "ok" ? evaluated.colabData : colabProbe,
  };
}

function loadDefaultHolds(repoRoot) {
  const parsed = readJson(path.join(repoRoot, "harness", "governance", "fleet-efficiency-holds.json"));
  return parsed.ok ? parsed.value : { status: "unavailable", reason: parsed.reason };
}

export function collectSnapshot({ cwd = process.cwd(), now = new Date(), timeoutMs = DEFAULT_TIMEOUT_MS, holds } = {}) {
  const probes = defaultProbes({ cwd, timeoutMs });
  return buildSnapshot({ probes, holds: holds ?? loadDefaultHolds(cwd), now });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const json = process.argv.includes("--json");
  if (!json) {
    console.error("Usage: node tools/fleet-efficiency-snapshot.mjs --json");
    process.exitCode = 2;
  } else {
    const snapshot = collectSnapshot();
    const output = JSON.stringify(snapshot);
    if (Buffer.byteLength(output) <= MAX_OUTPUT_BYTES) {
      console.log(output);
    } else {
      const bounded = {
        schema: SNAPSHOT_SCHEMA,
        observedAt: snapshot.observedAt,
        alertTriggered: true,
        breaches: snapshot.breaches.slice(0, 20),
        breachCount: snapshot.breaches.length,
        suppressedByHold: snapshot.suppressedByHold.slice(0, 10),
        expiredHolds: snapshot.expiredHolds.slice(0, 10),
        outputTruncated: true,
      };
      console.log(JSON.stringify(bounded));
    }
  }
}
