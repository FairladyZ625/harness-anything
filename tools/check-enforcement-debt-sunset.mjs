#!/usr/bin/env node
// dec_C68A9B5C29E1A9A4A6190A7830/CH3: read derived task lifecycle status and title from the
// authoritative task projection so in_flight / none materialization never misreports dematerialized
// terminal tasks as missing.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readDaemonRegistry } from "@harness-anything/kernel/daemon-registry";
import { defaultLifecycleTaskProjectionPath, makeTaskProjectionReader } from "@harness-anything/storage/projection";

const argv = process.argv.slice(2);
const root = parseRoot(argv);
const now = parseNow(argv);
const explicitProjectionPath = parseProjection(argv);
const sunsetDays = 14;
const TASK_BATCH_LIMIT = 500;
const terminalTaskStatuses = new Set(["done", "cancelled"]);
const enforcementPattern = /\b(?:enforcement|gate|check|contract|boundary|sunset)\b|治理|门禁|契约|边界/u;

const decisionsRoot = path.join(root, "harness/decisions");

if (!existsSync(decisionsRoot)) {
  console.log("Enforcement debt sunset check skipped: private harness/decisions root is absent in this checkout.");
  process.exit(0);
}

const projectionTarget = resolveProjectionTarget(root, explicitProjectionPath);
const agedDecisionCandidates = [];
const referencedTaskIds = [];

for (const decision of readDecisions(decisionsRoot)) {
  if (decision.state !== "in_effect") continue;
  const decisionDate = decision.decidedAt ?? decision.proposedAt;
  if (!decisionDate) continue;
  const ageDays = Math.floor((now.getTime() - decisionDate.getTime()) / 86_400_000);
  if (ageDays <= sunsetDays) continue;

  const activeTaskRelations = [];
  for (const relation of decision.relations) {
    if (relation.type !== "derives" || relation.state !== "active" || !relation.target.startsWith("task/")) continue;
    const taskId = relation.target.slice("task/".length);
    referencedTaskIds.push(taskId);
    activeTaskRelations.push({ relation, taskId });
  }
  if (activeTaskRelations.length > 0) {
    agedDecisionCandidates.push({ decision, ageDays, activeTaskRelations });
  }
}

const tasks = readProjectedTasks(projectionTarget, referencedTaskIds);
const overdue = [];
let scannedRelations = 0;

for (const { decision, ageDays, activeTaskRelations } of agedDecisionCandidates) {
  for (const { relation, taskId } of activeTaskRelations) {
    scannedRelations += 1;
    const task = tasks.get(taskId);
    const enforcementText = `${task?.title ?? ""} ${relation.rationale ?? ""} ${decision.title}`;
    if (!enforcementPattern.test(enforcementText)) continue;
    const status = task?.status ?? "missing";
    if (terminalTaskStatuses.has(status)) continue;
    overdue.push({
      decisionId: decision.decisionId,
      taskId,
      status,
      ageDays,
      decisionPath: decision.path,
      taskPath: task?.path ?? null,
      title: task?.title ?? "(missing task in projection)",
    });
  }
}

if (overdue.length > 0) {
  console.error(`Enforcement debt sunset check failed with ${overdue.length} overdue enforcement task(s):`);
  for (const item of overdue) {
    console.error(`- ${item.decisionId} derives ${item.taskId} (${item.status}, ${item.ageDays}d): ${item.title}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `Enforcement debt sunset check passed (${scannedRelations} aged active derives relation(s) scanned, 0 overdue enforcement task(s)).`,
  );
}

function normalizeExistingPath(targetPath) {
  return existsSync(targetPath) ? realpathSync(targetPath) : path.resolve(targetPath);
}

function resolveProjectionTarget(targetRoot, explicitPath) {
  if (explicitPath !== null) {
    const resolved = path.resolve(explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`Task projection not found: ${resolved}`);
    }
    return { rootDir: targetRoot, projectionPath: resolved };
  }
  const userRoot = process.env.HARNESS_DAEMON_USER_ROOT || path.join(homedir(), ".harness");
  const normalizedTarget = normalizeExistingPath(targetRoot);
  const edgeRepo = readDaemonRegistry({ userRoot }).repos.find(
    (entry) =>
      entry.mode === "remote-edge" &&
      entry.canonicalRoot !== null &&
      normalizeExistingPath(entry.canonicalRoot) === normalizedTarget,
  );
  if (edgeRepo) {
    return resolveRemoteEdgeProjectionTarget(targetRoot, userRoot, edgeRepo.repoId);
  }
  const localProjectionPath = defaultLifecycleTaskProjectionPath(targetRoot);
  if (!existsSync(localProjectionPath)) {
    throw new Error(
      `Task projection not found at ${localProjectionPath}; initialize or rebuild the task projection first.`,
    );
  }
  return { rootDir: targetRoot, projectionPath: localProjectionPath };
}

function resolveRemoteEdgeProjectionTarget(targetRoot, userRoot, expectedRepoId) {
  const edgeConfigPath = path.join(userRoot, "fleet", "edge", expectedRepoId, "fleet-edge.json");
  if (!existsSync(edgeConfigPath)) {
    throw new Error(`remote-edge workspace ${targetRoot} is missing ${edgeConfigPath}`);
  }
  const parsed = JSON.parse(readFileSync(edgeConfigPath, "utf8"));
  const repoId = typeof parsed?.repoId === "string" && parsed.repoId.length > 0 ? parsed.repoId : null;
  const nodeId = typeof parsed?.nodeId === "string" && parsed.nodeId.length > 0 ? parsed.nodeId : null;
  const viewRootRel = typeof parsed?.viewRoot === "string" && parsed.viewRoot.length > 0 ? parsed.viewRoot : null;
  if (parsed?.schema !== "fleet-edge-config/v1" || repoId !== expectedRepoId || !nodeId || !viewRootRel) {
    throw new Error(`fleet-edge.json at ${edgeConfigPath} is not a valid fleet-edge-config/v1 for ${expectedRepoId}`);
  }
  const viewDir = path.join(path.resolve(targetRoot, viewRootRel), "repos", repoId, "views", nodeId);
  const pointerPath = path.join(viewDir, "current.json");
  if (!existsSync(pointerPath)) {
    throw new Error(
      `remote-edge workspace ${targetRoot} has no published replica generation at ${pointerPath}; run ha daemon fleet edge sync first`,
    );
  }
  const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  const generationId = typeof pointer?.id === "string" && /^[A-Za-z0-9-]+$/u.test(pointer.id) ? pointer.id : null;
  if (!generationId) {
    throw new Error(`replica pointer at ${pointerPath} does not name a valid generation id`);
  }
  const generationRoot = path.join(viewDir, "generations", generationId);
  const candidate = path.join(generationRoot, ".harness", "cache", "task.sqlite");
  if (!existsSync(candidate)) {
    throw new Error(`remote-edge replica projection not found at ${candidate}`);
  }
  return { rootDir: generationRoot, projectionPath: candidate };
}

function readProjectedTasks(target, taskIds) {
  const uniqueTaskIds = [...new Set(taskIds)];
  const projected = new Map();
  const reader = makeTaskProjectionReader({ rootDir: target.rootDir, projectionPath: target.projectionPath });
  try {
    reader.withSession((queries) => {
      if (uniqueTaskIds.length === 0) {
        queries.readCut();
        return;
      }
      for (let offset = 0; offset < uniqueTaskIds.length; offset += TASK_BATCH_LIMIT) {
        const batch = uniqueTaskIds.slice(offset, offset + TASK_BATCH_LIMIT);
        const page = queries.readTaskIndex({ taskIds: batch, limit: TASK_BATCH_LIMIT });
        for (const row of page.rows) {
          projected.set(row.taskId, {
            taskId: row.taskId,
            path: row.packagePath,
            title: row.title,
            status: row.status,
          });
        }
      }
    });
  } finally {
    reader.close();
  }
  return projected;
}

function readDecisions(dir) {
  return listFiles(dir, "decision.md").flatMap((file) => {
    const body = readFileSync(file, "utf8");
    const frontmatter = readFrontmatter(body);
    if (!frontmatter || readScalar(frontmatter, "schema") !== "decision-package/v1") return [];
    return [
      {
        path: relative(file),
        decisionId: readScalar(frontmatter, "decision_id") ?? path.basename(path.dirname(file)),
        title: readScalar(frontmatter, "title") ?? "",
        state: readScalar(frontmatter, "state") ?? "",
        proposedAt: parseDate(readScalar(frontmatter, "proposedAt")),
        decidedAt: parseDate(readScalar(frontmatter, "decidedAt")),
        relations: parseRelations(frontmatter),
      },
    ];
  });
}

function listFiles(dir, basename) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, basename));
    else if (entry.name === basename) files.push(full);
  }
  return files;
}

function readFrontmatter(body) {
  const match = /^---\n([\s\S]*?)\n---/u.exec(body);
  return match?.[1] ?? "";
}

function readScalar(frontmatter, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}:\\s*(.*?)\\s*$`, "mu").exec(frontmatter);
  if (!match) return null;
  return unquote(match[1] ?? "");
}

function parseRelations(frontmatter) {
  const value = readScalar(frontmatter, "relations");
  if (!value) return [];
  const relations = JSON.parse(value);
  if (!Array.isArray(relations)) throw new Error("decision relations must be a JSON array");
  return relations;
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"');
  }
  return trimmed;
}

function parseDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseRoot(args) {
  const index = args.indexOf("--root");
  return index === -1 ? process.cwd() : path.resolve(args[index + 1] ?? process.cwd());
}

function parseProjection(args) {
  const index = args.indexOf("--projection");
  if (index === -1) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error("--projection requires a path");
  return value;
}

function parseNow(args) {
  const index = args.indexOf("--now");
  const parsed = index === -1 ? new Date() : new Date(args[index + 1]);
  if (Number.isNaN(parsed.getTime())) throw new Error("--now must be an ISO date");
  return parsed;
}

function relative(file) {
  return path.relative(root, file).split(path.sep).join("/");
}
