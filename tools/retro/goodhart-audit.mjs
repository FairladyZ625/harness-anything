/** Offline, read-only audit of gate pressure and short-term module rework. */
import { spawnSync } from "node:child_process";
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
const EXCEPTION_PATTERN = /allow(?:list|ed)?|waiver|exception|exempt|bypass|skip(?:ped)?|threshold|budget/iu;
const ASSERTION_PATTERN = /\b(?:assert(?:\.|\s*\()|expect\s*\(|to(?:Equal|Be|Throw|Match|Have|Contain)\s*\()/u;
const SKIP_PATTERN = /\b(?:test|it|describe)\s*\.\s*skip\s*\(|\bskip\s*:\s*true\b|\btest\s*\.\s*todo\s*\(/iu;
const REVERT_SUBJECT = /^Revert\s+["']/iu;
const FILE_PATH_PATTERN = /(?:^|\s)((?:packages|tools|scripts|docs|\.github)\/[\w./-]+)(?::\d+)?/gu;

function runGit(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.error?.message || "unknown error").trim()}`);
  }
  return result.stdout;
}

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name, "en"))
    .flatMap((entry) => {
      const target = path.join(directory, entry.name);
      return entry.isDirectory() ? listFiles(target) : entry.isFile() ? [target] : [];
    });
}

function moduleFor(filePath) {
  const parts = filePath.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.length > 1 ? parts.slice(0, 2).join("/") : filePath;
}

function publicSubject(subject) {
  return sanitizeText(subject);
}

function isGatePolicyFile(filePath) {
  return (
    /^tools\/gate-allowlists\//u.test(filePath) ||
    (/^tools\/gates\//u.test(filePath) &&
      !/\/test\//u.test(filePath) &&
      EXCEPTION_PATTERN.test(path.posix.basename(filePath)))
  );
}

function changedLinesByFile(patch) {
  const changes = new Map();
  let currentFile = null;
  for (const line of patch.split(/\r?\n/u)) {
    const fileMatch = /^\+\+\+ b\/(.+)$/u.exec(line);
    if (fileMatch) {
      currentFile = fileMatch[1];
      changes.set(currentFile, { added: [], removed: [] });
    } else if (currentFile && line.startsWith("+") && !line.startsWith("+++ ")) {
      changes.get(currentFile).added.push(line.slice(1));
    } else if (currentFile && line.startsWith("-") && !line.startsWith("--- ")) {
      changes.get(currentFile).removed.push(line.slice(1));
    }
  }
  return changes;
}

function commitRecords(root, cutoff, now) {
  const format = "%x1e%H%x1f%aI%x1f%s";
  const log = runGit(root, [
    "log",
    `--since=${new Date(cutoff).toISOString()}`,
    `--until=${new Date(now).toISOString()}`,
    "--format=" + format,
    "--name-only",
  ]);
  return log
    .split("\x1e")
    .filter(Boolean)
    .map((chunk) => {
      const [header, ...fileLines] = chunk.replace(/^\r?\n/u, "").split(/\r?\n/u);
      const [sha, committedAt, subject] = header.split("\x1f");
      return {
        sha,
        committedAt,
        subject,
        files: fileLines.filter(Boolean).sort((left, right) => left.localeCompare(right, "en")),
      };
    });
}

function inspectGitHistory(root, cutoff, now) {
  const commits = commitRecords(root, cutoff, now);
  const goodhart = { gateConfigFileChanges: 0, addedExceptions: 0, addedSkips: 0, removedAssertions: 0, events: [] };
  const modules = new Map();
  const revertFiles = new Map();

  for (const commit of commits) {
    const files = commit.files;
    const relevantFiles = files.filter(
      (file) =>
        /^tools\/(?:gates|gate-allowlists)\//u.test(file) ||
        /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(file),
    );
    const patch = relevantFiles.length
      ? runGit(root, [
          "show",
          "--format=",
          "--no-ext-diff",
          "--unified=0",
          commit.sha,
          "--",
          "tools/gates",
          "tools/gate-allowlists",
          ":(glob)**/*.test.*",
          ":(glob)**/*.spec.*",
        ])
      : "";
    const changesByFile = changedLinesByFile(patch);
    const moduleSet = new Set(files.map(moduleFor));
    const gateFiles = files.filter((file) => /^tools\/(?:gates|gate-allowlists)\//u.test(file));
    const policyFiles = gateFiles.filter(isGatePolicyFile);
    const testFiles = files.filter((file) =>
      /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(file),
    );
    const policyChanges = policyFiles.length;
    const addedExceptions = policyFiles.reduce(
      (count, file) => count + (changesByFile.get(file)?.added.length ?? 0),
      0,
    );
    const addedSkips = testFiles.reduce(
      (count, file) => count + (changesByFile.get(file)?.added.filter((line) => SKIP_PATTERN.test(line)).length ?? 0),
      0,
    );
    const removedAssertions = testFiles.reduce(
      (count, file) =>
        count + (changesByFile.get(file)?.removed.filter((line) => ASSERTION_PATTERN.test(line)).length ?? 0),
      0,
    );
    goodhart.gateConfigFileChanges += policyChanges;
    goodhart.addedExceptions += addedExceptions;
    goodhart.addedSkips += addedSkips;
    goodhart.removedAssertions += removedAssertions;
    if (policyChanges || addedExceptions || addedSkips || removedAssertions) {
      goodhart.events.push({
        commit: commit.sha.slice(0, 12),
        date: commit.committedAt,
        subject: publicSubject(commit.subject),
        gatePolicyFiles: policyFiles,
        testFiles,
        addedExceptions,
        addedSkips,
        removedAssertions,
      });
    }

    for (const module of moduleSet) {
      const summary = modules.get(module) ?? {
        module,
        commits: 0,
        revertCommits: 0,
        rejectedReviews: 0,
        taskReworkRounds: 0,
        evidence: [],
      };
      summary.commits += 1;
      if (REVERT_SUBJECT.test(commit.subject)) {
        summary.revertCommits += 1;
        summary.evidence.push({
          kind: "git-revert",
          commit: commit.sha.slice(0, 12),
          subject: publicSubject(commit.subject),
        });
      }
      modules.set(module, summary);
    }
    if (REVERT_SUBJECT.test(commit.subject)) {
      for (const file of files) revertFiles.set(file, (revertFiles.get(file) ?? 0) + 1);
    }
  }
  return { commits, goodhart, modules, revertFiles };
}

function ledgerRework(tasksRoot, cutoff, now) {
  const modules = new Map();
  let rejectedReviews = 0;
  let reworkRounds = 0;
  for (const file of listFiles(tasksRoot)) {
    if (!/(?:\/reviews\/|\/executions\/).*\.md$/iu.test(file.replaceAll("\\", "/"))) continue;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const dateMatch = /^- (?:Reviewed at|Created at|Updated at):\s*(\S+)/imu.exec(text);
    const timestamp = Date.parse(dateMatch?.[1] ?? "");
    if (!Number.isFinite(timestamp) || timestamp < cutoff || timestamp > now) continue;
    const rejected = /(?:Verdict|State):\s*changes_requested/iu.test(text);
    if (!rejected) continue;
    rejectedReviews += 1;
    reworkRounds += 1;
    const paths = [...text.matchAll(FILE_PATH_PATTERN)].map((match) => match[1]);
    const modulesForReview = new Set(paths.map(moduleFor));
    for (const module of modulesForReview) {
      const summary = modules.get(module) ?? {
        module,
        commits: 0,
        revertCommits: 0,
        rejectedReviews: 0,
        taskReworkRounds: 0,
        evidence: [],
      };
      summary.rejectedReviews += 1;
      summary.taskReworkRounds += 1;
      summary.evidence.push({ kind: "changes-requested", reviewedAt: new Date(timestamp).toISOString() });
      modules.set(module, summary);
    }
  }
  return { modules, rejectedReviews, reworkRounds };
}

/** Build stable Goodhart and module-oscillation signals from Git and review artifacts. */
export function auditGoodhart(repositoryRoot = REPOSITORY_ROOT, options = {}) {
  const root = path.resolve(repositoryRoot);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Repository directory not found: ${root}`);
  const now = options.now ? new Date(options.now) : new Date();
  const days = options.days ?? 30;
  const topN = options.topN ?? 10;
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid audit timestamp: ${options.now}`);
  if (!Number.isSafeInteger(days) || days <= 0) throw new Error("days must be a positive integer");
  if (!Number.isSafeInteger(topN) || topN <= 0) throw new Error("top-n must be a positive integer");
  const cutoff = now.getTime() - days * DAY_MS;
  const git = inspectGitHistory(root, cutoff, now.getTime());
  const ledger = ledgerRework(
    path.resolve(options.tasksRoot ?? path.join(root, "harness", "tasks")),
    cutoff,
    now.getTime(),
  );
  for (const [module, source] of ledger.modules) {
    const target = git.modules.get(module) ?? {
      module,
      commits: 0,
      revertCommits: 0,
      rejectedReviews: 0,
      taskReworkRounds: 0,
      evidence: [],
    };
    target.rejectedReviews += source.rejectedReviews;
    target.taskReworkRounds += source.taskReworkRounds;
    target.evidence.push(...source.evidence);
    git.modules.set(module, target);
  }
  const hotModules = [...git.modules.values()]
    .filter((item) => item.revertCommits > 0 || item.rejectedReviews > 0)
    .map((item) => ({
      ...item,
      evidence: item.evidence.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), "en")),
    }))
    .sort(
      (a, b) =>
        b.revertCommits + b.rejectedReviews - (a.revertCommits + a.rejectedReviews) ||
        a.module.localeCompare(b.module, "en"),
    )
    .slice(0, topN);
  const weakenedTests = git.goodhart.addedSkips + git.goodhart.removedAssertions;
  const rankedEvents = [...git.goodhart.events].sort(
    (a, b) =>
      b.addedExceptions +
        b.addedSkips +
        b.removedAssertions -
        (a.addedExceptions + a.addedSkips + a.removedAssertions) ||
      a.date.localeCompare(b.date) ||
      a.commit.localeCompare(b.commit, "en"),
  );
  const report = {
    schema: "retro-goodhart-audit/v1",
    version: 1,
    generatedAt: now.toISOString(),
    windowDays: days,
    source: {
      scannedCommits: git.commits.length,
      rejectedReviews: ledger.rejectedReviews,
      taskReworkRounds: ledger.reworkRounds,
    },
    goodhart: {
      gateConfigFileChanges: git.goodhart.gateConfigFileChanges,
      addedExceptions: git.goodhart.addedExceptions,
      addedSkips: git.goodhart.addedSkips,
      removedAssertions: git.goodhart.removedAssertions,
      signalEventCount: git.goodhart.events.length,
      status: git.goodhart.gateConfigFileChanges > 0 || weakenedTests > 0 ? "signal" : "clear",
      events: rankedEvents.slice(0, topN),
    },
    moduleOscillation: { hotModules, revertFileCount: git.revertFiles.size },
    limitations: [
      "Git diff heuristics identify textual exemption and assertion changes and may need review.",
      "Ledger reviews without explicit timestamps or file paths cannot be attributed to a module.",
    ],
  };
  return report;
}

export function formatGoodhartAuditMarkdown(report) {
  const lines = [
    "# Goodhart and Module Rework Audit",
    "",
    `Window: ${report.windowDays} days from ${report.generatedAt}`,
    `Commits: ${report.source.scannedCommits} · rejected reviews: ${report.source.rejectedReviews} · task rework rounds: ${report.source.taskReworkRounds}`,
    "",
    "## Gate weakening signals",
    "",
    `Status: ${report.goodhart.status} · policy file changes: ${report.goodhart.gateConfigFileChanges} · added exception lines: ${report.goodhart.addedExceptions} · added skips: ${report.goodhart.addedSkips} · removed assertions: ${report.goodhart.removedAssertions}`,
    "",
    `Matching commits: ${report.goodhart.signalEventCount} · displaying top ${report.goodhart.events.length}`,
    ...(report.goodhart.events.length
      ? report.goodhart.events.map(
          (event) =>
            `- ${event.date.slice(0, 10)} ${event.commit} ${event.subject}: +${event.addedExceptions} policy lines, +${event.addedSkips} skips, -${event.removedAssertions} assertions`,
        )
      : ["- No matching gate weakening changes in this window"]),
    "",
    "## Module rework hotspots",
    "",
    ...(report.moduleOscillation.hotModules.length
      ? report.moduleOscillation.hotModules.map(
          (item) => `- ${item.module}: ${item.revertCommits} reverts, ${item.rejectedReviews} rejected reviews`,
        )
      : ["- No attributed revert or rejected-review hotspots"]),
    "",
    "## Limitations",
    "",
    ...report.limitations.map((item) => `- ${item}`),
    "",
  ];
  return lines.join("\n");
}

function pathInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function resolvedOutputPath(target) {
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry) return realpathSync(target);
  const parent = path.dirname(target);
  return parent === target ? realpathSync(target) : path.join(resolvedOutputPath(parent), path.basename(target));
}

function reportDestination(outputPath, repositoryRoot, tasksRoot) {
  const target = path.resolve(outputPath);
  const resolved = resolvedOutputPath(target);
  for (const [root, label] of [
    [tasksRoot, "--tasks-root"],
    [repositoryRoot, "the repository"],
  ]) {
    if (pathInside(path.resolve(root), target) || pathInside(resolvedOutputPath(path.resolve(root)), resolved)) {
      throw new Error(`Report output must be outside ${label}`);
    }
  }
  const existing = statSync(resolved, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1))
    throw new Error("Report output must be a regular file with a single hard link");
  return resolved;
}

export function runGoodhartAuditCli(argv = [], io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  let values;
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "repo-root": { type: "string" },
        "tasks-root": { type: "string" },
        days: { type: "string", default: "30" },
        now: { type: "string" },
        "top-n": { type: "string", default: "10" },
        out: { type: "string" },
        markdown: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (error) {
    stderr(error.message);
    return 2;
  }
  if (values.help) {
    stdout(
      "Usage: node tools/retro/cli.mjs goodhart [--repo-root <path>] [--tasks-root <path>] [--days 30] [--out <json>] [--markdown <md>]",
    );
    return 0;
  }
  try {
    const root = path.resolve(values["repo-root"] ?? REPOSITORY_ROOT);
    const tasksRoot = path.resolve(values["tasks-root"] ?? path.join(root, "harness", "tasks"));
    const jsonTarget = values.out ? reportDestination(values.out, root, tasksRoot) : null;
    const markdownTarget = values.markdown ? reportDestination(values.markdown, root, tasksRoot) : null;
    const report = auditGoodhart(root, {
      days: Number(values.days),
      topN: Number(values["top-n"]),
      now: values.now,
      tasksRoot,
    });
    if (jsonTarget) {
      mkdirSync(path.dirname(jsonTarget), { recursive: true });
      writeFileSync(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    if (markdownTarget) {
      mkdirSync(path.dirname(markdownTarget), { recursive: true });
      writeFileSync(markdownTarget, `${formatGoodhartAuditMarkdown(report)}\n`, "utf8");
    }
    stdout(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
