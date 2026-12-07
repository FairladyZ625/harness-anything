import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { collectGuidanceRegistryIssues } from "./check-failure-guidance.mjs";
import { writeCiGateResult } from "../ci-gate-result.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const registryPath = path.join(import.meta.dirname, "failure-guidance-registry.json");
const manifestPath = path.join(repoRoot, "tools/gate-manifest.json");
const MAX_SUMMARY_CHARS = 4096;

function readRegistry() {
  return JSON.parse(readFileSync(registryPath, "utf8"));
}

function readGateManifest() {
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function telemetryPath() {
  return process.env.HA_GATE_TELEMETRY_PATH
    ? path.resolve(process.env.HA_GATE_TELEMETRY_PATH)
    : path.join(repoRoot, ".harness", "gate-telemetry.json");
}

function recordTelemetry(event) {
  const previousPath = process.env.HARNESS_CI_GATE_RESULTS;
  process.env.HARNESS_CI_GATE_RESULTS = telemetryPath();
  try {
    // Reuse the repository's existing gate-result writer instead of introducing a second file writer.
    writeCiGateResult(`telemetry:${event.gateId}:${event.runId}`, event.outcome === "pass" ? "pass" : "fail", event);
  } finally {
    if (previousPath === undefined) delete process.env.HARNESS_CI_GATE_RESULTS;
    else process.env.HARNESS_CI_GATE_RESULTS = previousPath;
  }
}

function decisionReference(gate) {
  const reference = gate.authoritySource?.find((source) => /(?:^|\/)dec_[A-Za-z0-9]+(?:\/|$)/u.test(source));
  if (!reference) return "未登记";
  return reference.replace(/^decision\//u, "").replace(/\/(CH\d+)$/u, "/$1");
}

function firstLine(value) {
  const line = value.replace(/\u001b\[[0-9;]*m/gu, "").split(/\r?\n/u).find((part) => part.trim());
  return line ? line.trim().slice(0, 240) : "门禁检查返回非零退出码";
}

function failureSummary(stderr, stdout) {
  if (stderr.trim()) return firstLine(stderr);
  if (stdout.trim()) {
    try {
      const result = JSON.parse(stdout);
      const finding = result.findings?.[0];
      return finding?.reason ?? finding?.message ?? result.message ?? firstLine(stdout);
    } catch {
      return firstLine(stdout);
    }
  }
  return "门禁检查返回非零退出码";
}

export async function runGateWithGuidance(gateId, executeGate) {
  const guidance = readRegistry().gates.find((entry) => entry.id === gateId);
  const gate = readGateManifest().gates.find((entry) => entry.id === gateId);
  if (!guidance || !gate) throw new Error(`gate guidance is not registered: ${gateId}`);

  const runId = randomUUID();
  const originalWrite = process.stderr.write.bind(process.stderr);
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  let stderr = "";
  let stdout = "";
  let exitCode = 1;
  process.stderr.write = function captureGateStderr(chunk, ...args) {
    if (stderr.length < MAX_SUMMARY_CHARS) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      stderr += text.slice(0, MAX_SUMMARY_CHARS - stderr.length);
    }
    return originalWrite(chunk, ...args);
  };
  process.stdout.write = function captureGateStdout(chunk, ...args) {
    if (stdout.length < MAX_SUMMARY_CHARS) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      stdout += text.slice(0, MAX_SUMMARY_CHARS - stdout.length);
    }
    return originalStdoutWrite(chunk, ...args);
  };

  try {
    const metadataIssues = collectGuidanceRegistryIssues(readRegistry(), readGateManifest(), repoRoot);
    if (metadataIssues.length > 0) {
      for (const issue of metadataIssues) console.error(issue);
      exitCode = 1;
    } else {
      const result = await executeGate();
      exitCode = typeof result === "number" ? result : (process.exitCode ?? 0);
    }
  } catch (error) {
    stderr += error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    process.stderr.write = originalWrite;
    process.stdout.write = originalStdoutWrite;
    try {
      recordTelemetry({
        schema: "harness-anything/gate-telemetry-event/v1",
        runId,
        gateId,
        at: new Date().toISOString(),
        outcome: exitCode === 0 ? "pass" : "hit",
      });
    } catch (error) {
      originalWrite(`gate telemetry write failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    if (exitCode !== 0) {
      originalWrite(
        `[门禁 ${gateId}] 违反：${failureSummary(stderr, stdout)}\n` +
          `依据：${decisionReference(gate)}\n` +
          `规范：${guidance.spec}\n` +
          `修复：${gate.command}\n`,
      );
    }
  }
  return exitCode;
}

export function summarizeTelemetry(events, registry, now = Date.now(), days = 30) {
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const recent = events.filter((event) => Date.parse(event.at) >= cutoff);
  return registry.gates.map(({ id }) => {
    const gateEvents = recent.filter((event) => event.gateId === id);
    const hits = gateEvents.filter((event) => event.outcome === "hit");
    const falsePositives = new Set(
      recent
        .filter((event) => event.gateId === id && event.outcome === "false-positive")
        .map((event) => event.runId),
    );
    return {
      id,
      runs: gateEvents.filter((event) => event.outcome === "pass" || event.outcome === "hit").length,
      hits: hits.length,
      falsePositives: [...falsePositives].filter((runId) => hits.some((event) => event.runId === runId)).length,
      lastHitAt: hits.at(-1)?.at ?? null,
      lastHitRunId: hits.at(-1)?.runId ?? null,
    };
  });
}

export function readTelemetry(filePath = telemetryPath()) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")).map((record) => ({
      ...record.metrics,
      gateId: record.metrics?.gateId,
      outcome: record.metrics?.outcome ?? (record.result === "pass" ? "pass" : "hit"),
    }));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

export function guidanceFor(gateId) {
  const guidance = readRegistry().gates.find((entry) => entry.id === gateId);
  const gate = readGateManifest().gates.find((entry) => entry.id === gateId);
  return guidance && gate
    ? {
        id: guidance.id,
        command: gate.command,
        spec: guidance.spec,
        positive_control: gate.positiveControl?.evidence?.find((evidence) => /\.(?:test|spec)\.[cm]?[jt]s$/u.test(evidence)) ?? null,
        delete_when: guidance.delete_when,
      }
    : null;
}

export function annotateFalsePositive(filePath, runId, events) {
  const failedRun = events.find((event) => event.runId === runId && event.outcome === "hit");
  if (!failedRun) throw new Error(`failed gate run was not found: ${runId}`);
  const file = filePath ?? telemetryPath();
  const previousPath = process.env.HARNESS_CI_GATE_RESULTS;
  process.env.HARNESS_CI_GATE_RESULTS = file;
  try {
    writeCiGateResult(`false-positive:${runId}`, "advisory", {
      schema: "harness-anything/gate-telemetry-event/v1",
      runId,
      gateId: failedRun.gateId,
      at: new Date().toISOString(),
      outcome: "false-positive",
    });
  } finally {
    if (previousPath === undefined) delete process.env.HARNESS_CI_GATE_RESULTS;
    else process.env.HARNESS_CI_GATE_RESULTS = previousPath;
  }
}
