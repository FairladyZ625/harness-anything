#!/usr/bin/env node
/**
 * Pure offline, read-only audit of Agent instruction/standard/skill byte inventory
 * and transcript open/reference usage across local and archived worker logs.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;
const COMMAND_LINE_MAX_CHARS = 8192;

const READ_TOOL_NAMES = new Set([
  "read_file",
  "read",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "open_file",
  "file_read",
  "get_file",
]);

const SEARCH_TOOL_NAMES = new Set(["grep", "grep_search", "find_by_name", "glob", "list_dir", "ls", "search_files"]);

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "bash",
  "exec",
  "exec_command",
  "command_execution",
  "shell",
  "terminal",
]);

const FILE_READ_COMMAND_PATTERN =
  /\b(?:cat|head|tail|less|more|nl|sed|awk|bat|get-content|gc|type|readfilesync|ha\s+doc\s+show)\b/iu;

const PATH_LIKE_TOKEN_PATTERN =
  /(?:["'`]([^"'`\r\n]+)["'`]|((?:[A-Za-z]:)?[\\/._~-][^\s"'`|;&><()]+|(?:harness|skills|\.harness)[\\/][^\s"'`|;&><()]+|\bAGENTS\.md\b))/gu;

function normalizeSlashes(value) {
  return value.replaceAll("\\", "/");
}

function stripOuterQuotes(value) {
  let out = value.trim();
  while (
    out.length >= 2 &&
    ((out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'")) ||
      (out.startsWith("`") && out.endsWith("`")))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out.replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
}

function classifyKind(relPath) {
  if (/\.md$/iu.test(relPath)) return "markdown";
  if (/\.(?:mjs|cjs|js|ts|py|sh|ps1)$/iu.test(relPath)) return "script";
  if (/\.(?:json|ya?ml|toml|xml)$/iu.test(relPath)) return "config";
  return "other";
}

function walkFilesSorted(dir, accept = () => true, ignoreDirs = new Set()) {
  if (!existsSync(dir)) return [];
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!ignoreDirs.has(entry.name)) stack.push(fullPath);
      } else if (entry.isFile() && accept(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort((a, b) => a.localeCompare(b, "en"));
}

function countLines(buffer) {
  if (buffer.length === 0) return 0;
  const text = buffer.toString("utf8");
  if (text.length === 0) return 0;
  return text.split(/\r?\n/u).length;
}

function buildTargetEntry(rootDir, absPath, surface, skillId = null) {
  const relPath = normalizeSlashes(path.relative(rootDir, absPath));
  const buf = readFileSync(absPath);
  const kind = classifyKind(relPath);
  return {
    path: relPath,
    surface,
    skillId,
    kind,
    isMarkdown: kind === "markdown",
    bytes: buf.length,
    lines: countLines(buf),
  };
}

/**
 * Scan `AGENTS.md`, `harness/AGENTS.md`, `harness/governance/standards`,
 * `harness/standards`, `harness/skills`, and `skills` under `rootDir`.
 */
export function inventoryAgentTextTargets(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const entries = [];
  const missingTargets = [];

  for (const [rel, surface, required] of [
    ["AGENTS.md", "root-agents", true],
    ["harness/AGENTS.md", "ledger-agents", true],
  ]) {
    const abs = path.join(resolvedRoot, rel);
    if (existsSync(abs)) entries.push(buildTargetEntry(resolvedRoot, abs, surface));
    else if (required) missingTargets.push(rel);
  }

  for (const [relDir, surface, mdOnly, required] of [
    ["harness/governance/standards", "governance-standards", true, true],
    ["harness/standards", "ledger-standards", true, false],
    ["harness/skills", "ledger-skills", false, true],
    ["skills", "public-skills", false, false],
  ]) {
    const absDir = path.join(resolvedRoot, relDir);
    if (!existsSync(absDir)) {
      if (required) missingTargets.push(relDir);
      continue;
    }
    const accept = mdOnly ? (p) => /\.md$/iu.test(p) : () => true;
    for (const file of walkFilesSorted(absDir, accept)) {
      const skillId = mdOnly ? null : normalizeSlashes(path.relative(absDir, file)).split("/")[0] || null;
      entries.push(buildTargetEntry(resolvedRoot, file, surface, skillId));
    }
  }

  entries.sort((a, b) => a.path.localeCompare(b.path, "en"));
  return { rootDir: resolvedRoot, entries, missingTargets };
}

function buildTargetMatcher(entries, rootDir) {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const ledgerSkillRelPaths = new Map();
  const publicSkillRelPaths = new Map();
  const normRoot = normalizeSlashes(rootDir).replace(/\/+$/u, "");
  const rootPrefix = `${normRoot}/`;

  for (const entry of entries) {
    if (entry.surface === "ledger-skills") {
      ledgerSkillRelPaths.set(entry.path.slice("harness/skills/".length), entry);
    } else if (entry.surface === "public-skills") {
      publicSkillRelPaths.set(entry.path.slice("skills/".length), entry);
    }
  }

  return function matchTargetPath(rawCandidate) {
    if (typeof rawCandidate !== "string" || rawCandidate.trim().length === 0) return null;
    let cleaned = normalizeSlashes(stripOuterQuotes(rawCandidate)).replace(/#.*$/u, "");
    if (cleaned.length === 0 || cleaned.length > 1024) return null;

    if (cleaned.startsWith(rootPrefix)) {
      cleaned = cleaned.slice(rootPrefix.length);
    } else if (cleaned.startsWith("./")) {
      cleaned = cleaned.slice(2);
    }

    if (byPath.has(cleaned)) {
      return { entry: byPath.get(cleaned), alias: "direct-path" };
    }

    const sealedMatch = /(?:^|\/)\.harness\/runtime\/sealed-skills\/[^/]+\/(.+)$/u.exec(cleaned);
    if (sealedMatch) {
      const rel = sealedMatch[1];
      if (ledgerSkillRelPaths.has(rel)) return { entry: ledgerSkillRelPaths.get(rel), alias: "sealed-skills" };
      if (publicSkillRelPaths.has(rel)) return { entry: publicSkillRelPaths.get(rel), alias: "sealed-skills" };
    }

    const ledgerFilesMatch = /(?:^|\/)(?:\.harness\/)?(?:harness-)?ledger-files\/(.+)$/u.exec(cleaned);
    if (ledgerFilesMatch) {
      const rel = `harness/${ledgerFilesMatch[1]}`;
      if (byPath.has(rel)) return { entry: byPath.get(rel), alias: "ledger-files" };
    }

    const harnessSubMatch =
      /(?:^|\/)(harness\/(?:AGENTS\.md|governance\/standards\/.+|standards\/.+|skills\/.+))$/u.exec(cleaned);
    if (harnessSubMatch && byPath.has(harnessSubMatch[1])) {
      return { entry: byPath.get(harnessSubMatch[1]), alias: "suffix-path" };
    }

    const publicSkillSubMatch = /(?:^|\/)(skills\/.+)$/u.exec(cleaned);
    if (publicSkillSubMatch && byPath.has(publicSkillSubMatch[1])) {
      return { entry: byPath.get(publicSkillSubMatch[1]), alias: "suffix-path" };
    }

    const runtimeSkillMatch = /(?:^|\/)(?:\.gemini|\.claude|\.codex)(?:\/config)?\/skills\/(.+)$/u.exec(cleaned);
    if (runtimeSkillMatch) {
      const rel = runtimeSkillMatch[1];
      if (publicSkillRelPaths.has(rel)) return { entry: publicSkillRelPaths.get(rel), alias: "runtime-skill-link" };
      if (ledgerSkillRelPaths.has(rel)) return { entry: ledgerSkillRelPaths.get(rel), alias: "runtime-skill-link" };
    }

    if (
      (cleaned === "AGENTS.md" ||
        /(?:^|\/)\.worktrees\/(?:\.review\/[^/]+\/[^/]+|[^/]+)\/AGENTS\.md$/u.test(cleaned)) &&
      byPath.has("AGENTS.md")
    ) {
      return { entry: byPath.get("AGENTS.md"), alias: "root-agents-suffix" };
    }

    return null;
  };
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractPathsFromCommand(commandText) {
  if (typeof commandText !== "string" || commandText.length === 0) return [];
  const truncated = commandText.slice(0, COMMAND_LINE_MAX_CHARS);
  const candidates = [];
  for (const match of truncated.matchAll(PATH_LIKE_TOKEN_PATTERN)) {
    const token = match[1] ?? match[2] ?? "";
    if (!token) continue;
    for (const part of token.split(/[\s,;]+/u)) {
      if (
        part.includes("/") ||
        part.includes("\\") ||
        part === "AGENTS.md" ||
        part.endsWith(".md") ||
        part.endsWith(".mjs")
      ) {
        candidates.push(part);
      }
    }
  }
  return candidates;
}

function collectParamPaths(params) {
  if (!params || typeof params !== "object") return [];
  const keys = ["Path", "path", "file_path", "target_file", "TargetFile", "file", "AbsolutePath", "SearchPath"];
  const paths = [];
  for (const key of keys) {
    if (typeof params[key] === "string") paths.push(params[key]);
  }
  return paths;
}

function collectCommandText(params) {
  if (!params || typeof params !== "object") return null;
  for (const key of ["CommandLine", "command", "cmd", "script"]) {
    if (typeof params[key] === "string" && params[key].trim().length > 0) return params[key];
  }
  return null;
}

function parseCodexCustomExecCommand(rawInput) {
  if (typeof rawInput !== "string" || rawInput.length === 0) return [];
  const results = [];
  const cmdMatches = rawInput.matchAll(/cmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gu);
  for (const m of cmdMatches) {
    results.push(stripOuterQuotes(m[1]));
  }
  if (results.length === 0) results.push(rawInput);
  return results;
}

function parseJsonObjectSafe(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function classifyToolAction(toolName, params, rawCommand) {
  const normalizedName = String(toolName ?? "")
    .trim()
    .toLowerCase();
  if (READ_TOOL_NAMES.has(normalizedName)) {
    return { mode: "open", paths: collectParamPaths(params) };
  }
  if (SEARCH_TOOL_NAMES.has(normalizedName)) {
    return { mode: "reference", paths: collectParamPaths(params) };
  }
  if (SHELL_TOOL_NAMES.has(normalizedName) || rawCommand) {
    const cmd = rawCommand ?? collectCommandText(params) ?? "";
    const paths = extractPathsFromCommand(cmd);
    const mode = FILE_READ_COMMAND_PATTERN.test(cmd) ? "open" : "reference";
    return { mode, paths };
  }
  return { mode: "reference", paths: collectParamPaths(params) };
}

function extractAllTargetMentionsInText(text, matchTargetPath) {
  if (typeof text !== "string" || text.length === 0) return [];
  const matches = [];
  const pattern =
    /(?:(?:[A-Za-z]:[\\/][^\s"'`<>()[\]]+)|(?:\.?\.?[\\/])?(?:harness|skills|\.harness)[\\/][^\s"'`<>()[\],;]+|\bAGENTS\.md\b)/gu;
  for (const m of text.matchAll(pattern)) {
    const hit = matchTargetPath(m[0]);
    if (hit) matches.push(hit);
  }
  return matches;
}

function forEachFileLine(filePath, onLine) {
  const chunkSize = 256 * 1024;
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(chunkSize);
    let carry = Buffer.alloc(0);
    while (true) {
      const bytesRead = readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      const slice = buf.subarray(0, bytesRead);
      const combined = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;
      let start = 0;
      while (true) {
        const nl = combined.indexOf(10, start);
        if (nl < 0) break;
        const end = nl > start && combined[nl - 1] === 13 ? nl - 1 : nl;
        onLine(combined.subarray(start, end).toString("utf8"));
        start = nl + 1;
      }
      carry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      const text = carry.toString("utf8").replace(/\r$/u, "");
      if (text.length > 0) onLine(text);
    }
  } finally {
    closeSync(fd);
  }
}

function isSkippableStreamingNoise(trimmed) {
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  if (
    trimmed.includes('"AGENTS.md"') ||
    trimmed.includes("standards") ||
    trimmed.includes("skills") ||
    trimmed.includes("transcriptCompactionVersion")
  ) {
    return false;
  }
  if (
    trimmed.includes('"reasoning_delta"') ||
    trimmed.includes('"text_delta"') ||
    trimmed.includes('"agent_thought_chunk"') ||
    trimmed.includes('"type":"GENERIC"') ||
    trimmed.includes('"type":"progress"')
  ) {
    return !trimmed.includes('"tool');
  }
  if (trimmed.includes('"tool_result"') && !trimmed.includes('"tool_use"')) {
    return true;
  }
  if (trimmed.includes('"kind":"provider_event"') && trimmed.includes('"type":"system"')) {
    return !trimmed.includes('"tool');
  }
  return false;
}

function parseSingleTranscriptFile(filePath, matchTargetPath) {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return { ok: false, reason: "unreadable" };

  let sourceKind = "unknown";
  let sessionId = null;
  let dispatchId = null;
  let runtimeInstanceId = null;
  let minTimestampMs = null;
  let maxTimestampMs = null;
  let malformedLines = 0;
  let compacted = false;
  let truncatedEvidence = false;
  let recognizedRecords = 0;

  const seenToolCallIds = new Set();
  const events = [];

  const noteTimestamp = (rawTs) => {
    const ms = parseTimestampMs(rawTs);
    if (ms === null) return null;
    if (minTimestampMs === null || ms < minTimestampMs) minTimestampMs = ms;
    if (maxTimestampMs === null || ms > maxTimestampMs) maxTimestampMs = ms;
    return ms;
  };

  const recordToolAction = (callKey, toolName, params, rawCommand, timestampMs) => {
    if (callKey) {
      if (seenToolCallIds.has(callKey)) return;
      seenToolCallIds.add(callKey);
    }
    const { mode, paths } = classifyToolAction(toolName, params, rawCommand);
    if (paths.length === 0) return;
    const timestampIso = timestampMs === null ? null : new Date(timestampMs).toISOString();
    for (const candidate of paths) {
      const hit = matchTargetPath(candidate);
      if (!hit) continue;
      events.push({ mode, path: hit.entry.path, alias: hit.alias, timestamp: timestampIso });
    }
  };

  const recordTextReferences = (text, timestampMs) => {
    if (
      typeof text !== "string" ||
      (!text.includes("harness") && !text.includes("skills") && !text.includes("AGENTS.md"))
    ) {
      return;
    }
    const timestampIso = timestampMs === null ? null : new Date(timestampMs).toISOString();
    for (const hit of extractAllTargetMentionsInText(text, matchTargetPath)) {
      events.push({ mode: "reference", path: hit.entry.path, alias: hit.alias, timestamp: timestampIso });
    }
  };

  const recordAssistantBlocks = (contentBlocks, timestampMs) => {
    if (!Array.isArray(contentBlocks)) return;
    for (const block of contentBlocks) {
      if (block?.type === "tool_use") {
        recordToolAction(block.id ? `claude:${block.id}` : null, block.name, block.input, null, timestampMs);
      } else if (block?.type === "text" && typeof block.text === "string") {
        recordTextReferences(block.text, timestampMs);
      }
    }
  };

  try {
    forEachFileLine(filePath, (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (recognizedRecords > 0 && isSkippableStreamingNoise(trimmed)) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        malformedLines += 1;
        return;
      }
      if (!obj || typeof obj !== "object") return;

      if (obj.schema === "runtime-dispatch-stream/v1" || obj.kind === "dispatch" || obj.kind === "provider_event") {
        recognizedRecords += 1;
        sourceKind = "dispatch-stream";
        if (typeof obj.transcriptCompactionVersion === "number") compacted = true;
        if (obj.schema === "runtime-dispatch-evidence-truncated/v1") truncatedEvidence = true;
        const tsMs = noteTimestamp(obj.occurredAt ?? obj.startedAt);

        if (obj.kind === "dispatch") {
          if (typeof obj.dispatchId === "string") dispatchId = obj.dispatchId;
          if (typeof obj.instanceId === "string") runtimeInstanceId = obj.instanceId;
          else if (typeof obj.runtimeInstanceId === "string") runtimeInstanceId = obj.runtimeInstanceId;
        } else if (obj.kind === "provider_binding" && typeof obj.providerSessionId === "string") {
          sessionId = obj.providerSessionId;
        } else if (obj.kind === "provider_event" && obj.event && typeof obj.event === "object") {
          const ev = obj.event;
          if (ev.event === "init" && typeof ev.conversation_id === "string") {
            sessionId ||= ev.conversation_id;
          } else if (ev.event === "step_update" && ev.step_update?.step_type === "tool") {
            const su = ev.step_update;
            const callKey = su.step_index !== undefined ? `agy:${su.step_index}` : null;
            recordToolAction(callKey, su.tool_name, su.tool_info?.parameters, null, tsMs);
          } else if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item) {
            const item = ev.item;
            const callKey = item.id ? `codex-item:${item.id}` : null;
            if (item.type === "command_execution") {
              recordToolAction(callKey, "command_execution", null, item.command, tsMs);
            } else if (item.type === "agent_message" && typeof item.text === "string") {
              recordTextReferences(item.text, tsMs);
            } else if (item.name || item.path || item.file_path) {
              recordToolAction(callKey, item.name ?? item.type, item, null, tsMs);
            }
          } else if (ev.type === "assistant") {
            recordAssistantBlocks(ev.message?.content, tsMs);
          } else if (ev.type === "acp.update" && ev.update) {
            const upd = ev.update;
            if (upd.sessionUpdate === "tool_call" || upd.sessionUpdate === "tool_call_update") {
              const title = typeof upd.title === "string" ? upd.title : "";
              const rawCmd = title.startsWith("Read `") ? `cat ${title.slice(5)}` : null;
              recordToolAction(upd.toolCallId ? `acp:${upd.toolCallId}` : null, title, upd.rawInput, rawCmd, tsMs);
            } else if (upd.sessionUpdate === "agent_message_chunk" && typeof upd.content?.text === "string") {
              recordTextReferences(upd.content.text, tsMs);
            }
          }
        }
        return;
      }

      if (obj.type === "PLANNER_RESPONSE" || obj.type === "USER_INPUT" || obj.type === "GENERIC") {
        recognizedRecords += 1;
        if (sourceKind === "unknown") sourceKind = "agy-brain";
        const tsMs = noteTimestamp(obj.created_at);
        if (obj.type === "PLANNER_RESPONSE") {
          if (Array.isArray(obj.tool_calls)) {
            obj.tool_calls.forEach((tc, idx) => {
              const callKey = `agy-brain:${obj.step_index ?? "x"}:${idx}`;
              recordToolAction(callKey, tc.name, tc.args, null, tsMs);
            });
          }
          if (typeof obj.content === "string") recordTextReferences(obj.content, tsMs);
        }
        return;
      }

      if (
        (obj.type === "assistant" ||
          obj.type === "user" ||
          obj.type === "queue-operation" ||
          obj.type === "atis-latch") &&
        (obj.sessionId || obj.message)
      ) {
        recognizedRecords += 1;
        if (sourceKind === "unknown") sourceKind = "claude-session";
        if (typeof obj.sessionId === "string") sessionId ||= obj.sessionId;
        const tsMs = noteTimestamp(obj.timestamp);
        if (obj.type === "assistant") recordAssistantBlocks(obj.message?.content, tsMs);
        return;
      }

      if (obj.type === "session_meta" || obj.type === "response_item" || obj.type === "event_msg") {
        recognizedRecords += 1;
        if (sourceKind === "unknown") sourceKind = "codex-rollout";
        const tsMs = noteTimestamp(obj.timestamp ?? obj.payload?.timestamp);
        if (obj.type === "session_meta" && typeof obj.payload?.id === "string") {
          sessionId ||= obj.payload.id;
        } else if (obj.type === "response_item" && obj.payload) {
          const p = obj.payload;
          if (p.type === "function_call") {
            const argsObj = parseJsonObjectSafe(p.arguments);
            recordToolAction(p.call_id ? `codex-fn:${p.call_id}` : null, p.name, argsObj, null, tsMs);
          } else if (p.type === "custom_tool_call") {
            const cmds = parseCodexCustomExecCommand(p.input);
            for (const cmd of cmds) {
              recordToolAction(p.call_id ? `codex-custom:${p.call_id}` : null, p.name, null, cmd, tsMs);
            }
          } else if (p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
            for (const part of p.content) {
              if (typeof part?.text === "string") recordTextReferences(part.text, tsMs);
            }
          }
        }
        return;
      }

      if (Array.isArray(obj.tool_calls) || typeof obj.tool_name === "string") {
        recognizedRecords += 1;
        if (sourceKind === "unknown") sourceKind = "generic";
        const tsMs = noteTimestamp(obj.timestamp ?? obj.created_at ?? obj.occurredAt);
        if (typeof obj.sessionId === "string") sessionId ||= obj.sessionId;
        if (Array.isArray(obj.tool_calls)) {
          obj.tool_calls.forEach((tc, idx) => {
            recordToolAction(
              tc.id ? `generic:${tc.id}` : `generic:${idx}`,
              tc.name,
              tc.args ?? tc.input ?? tc.parameters,
              null,
              tsMs,
            );
          });
        } else {
          recordToolAction(null, obj.tool_name, obj.parameters ?? obj.args ?? obj.input, null, tsMs);
        }
      }
    });
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  let timestampSource = "record";
  let sessionTimestampMs = maxTimestampMs ?? minTimestampMs;
  if (sessionTimestampMs === null) {
    sessionTimestampMs = stat.mtimeMs;
    timestampSource = "mtime";
  }

  const agyBrainMatch = /brain[/\\]([0-9a-f-]{36})[/\\]/iu.exec(filePath);
  if (!sessionId && agyBrainMatch) sessionId = agyBrainMatch[1];

  const sessionKey = sessionId
    ? `session:${sessionId}`
    : dispatchId
      ? `dispatch:${dispatchId}`
      : `file:${normalizeSlashes(filePath)}`;

  return {
    ok: true,
    filePath: normalizeSlashes(filePath),
    sourceKind,
    sessionKey,
    sessionId,
    dispatchId,
    runtimeInstanceId,
    recognizedRecords,
    malformedLines,
    compacted,
    truncatedEvidence,
    sessionTimestampMs,
    timestampSource,
    events,
  };
}

function summarizeBySurface(items) {
  const map = new Map();
  for (const item of items) {
    let bucket = map.get(item.surface);
    if (!bucket) {
      bucket = {
        surface: item.surface,
        fileCount: 0,
        markdownFileCount: 0,
        totalBytes: 0,
        markdownBytes: 0,
        zeroOpenCount: 0,
        zeroOpenMarkdownCount: 0,
        totalOpens: 0,
        totalReferences: 0,
      };
      map.set(item.surface, bucket);
    }
    bucket.fileCount += 1;
    bucket.totalBytes += item.bytes;
    bucket.totalOpens += item.openCount;
    bucket.totalReferences += item.referenceCount;
    if (item.openCount === 0) bucket.zeroOpenCount += 1;
    if (item.isMarkdown) {
      bucket.markdownFileCount += 1;
      bucket.markdownBytes += item.bytes;
      if (item.openCount === 0) bucket.zeroOpenMarkdownCount += 1;
    }
  }
  return [...map.values()].sort((a, b) => a.surface.localeCompare(b.surface, "en"));
}

/**
 * Audit agent-facing markdown/skill/standard files against local/archived worker transcripts.
 */
export function auditAgentTextUsage(options = {}) {
  const nowIso = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid --now timestamp: ${options.now}`);

  const days = options.days ?? DEFAULT_DAYS;
  if (!Number.isFinite(days) || days <= 0) throw new Error(`Invalid --days value: ${options.days}`);
  const windowStartMs = nowMs - days * DAY_MS;

  const inventory = inventoryAgentTextTargets(options.rootDir ?? process.cwd());
  const matchTargetPath = buildTargetMatcher(inventory.entries, inventory.rootDir);

  const rawTranscriptDirs =
    options.transcriptDirs && options.transcriptDirs.length > 0
      ? options.transcriptDirs
      : existsSync(path.join(inventory.rootDir, ".harness", "runtime", "dispatches"))
        ? [path.join(inventory.rootDir, ".harness", "runtime", "dispatches")]
        : [];

  const transcriptDirsScanned = [];
  const seenFiles = new Set();
  const discoveredFiles = [];

  for (const dir of rawTranscriptDirs) {
    const resolvedDir = path.resolve(dir);
    const exists = existsSync(resolvedDir);
    let countInDir = 0;
    if (exists) {
      for (const file of walkFilesSorted(
        resolvedDir,
        (_p, name) => name.endsWith(".jsonl") && name !== "transcript_full.jsonl",
        new Set(["chunks", "node_modules", ".git"]),
      )) {
        const norm = normalizeSlashes(file);
        if (seenFiles.has(norm)) continue;
        seenFiles.add(norm);
        discoveredFiles.push(file);
        countInDir += 1;
      }
    }
    transcriptDirsScanned.push({ dir: normalizeSlashes(resolvedDir), exists, jsonlFilesFound: countInDir });
  }

  let filesUnreadable = 0;
  let filesOutsideWindow = 0;
  let filesUnrecognizedFormat = 0;
  let malformedLines = 0;
  let compactedStreams = 0;
  let truncatedEvidenceStreams = 0;
  const parsedInWindow = [];

  for (const file of discoveredFiles) {
    const parsed = parseSingleTranscriptFile(file, matchTargetPath);
    if (!parsed.ok) {
      filesUnreadable += 1;
      continue;
    }
    malformedLines += parsed.malformedLines;
    if (parsed.recognizedRecords === 0) {
      filesUnrecognizedFormat += 1;
      continue;
    }
    if (parsed.sessionTimestampMs < windowStartMs || parsed.sessionTimestampMs > nowMs + DAY_MS) {
      filesOutsideWindow += 1;
      continue;
    }
    if (parsed.compacted) compactedStreams += 1;
    if (parsed.truncatedEvidence) truncatedEvidenceStreams += 1;
    parsedInWindow.push(parsed);
  }

  const bySourceKind = {};
  const byRuntimeInstance = {};
  const sessionEventBuckets = new Map();

  for (const parsed of parsedInWindow) {
    bySourceKind[parsed.sourceKind] = (bySourceKind[parsed.sourceKind] ?? 0) + 1;
    const inst = parsed.runtimeInstanceId ?? parsed.sourceKind;
    byRuntimeInstance[inst] = (byRuntimeInstance[inst] ?? 0) + 1;

    let bucket = sessionEventBuckets.get(parsed.sessionKey);
    if (!bucket) {
      bucket = { events: new Map() };
      sessionEventBuckets.set(parsed.sessionKey, bucket);
    }
    // Deduplicate identical (mode, path, timestamp) when the same session appears in both dispatch stream and native log.
    for (const ev of parsed.events) {
      const eventKey = `${ev.mode}|${ev.path}|${ev.timestamp ?? ""}`;
      if (!bucket.events.has(eventKey)) {
        bucket.events.set(eventKey, ev);
      }
    }
  }

  const usageByPath = new Map(
    inventory.entries.map((entry) => [
      entry.path,
      {
        ...entry,
        openCount: 0,
        openSessionKeys: new Set(),
        lastOpenedAt: null,
        referenceCount: 0,
        referenceSessionKeys: new Set(),
        lastReferencedAt: null,
        aliases: new Set(),
      },
    ]),
  );

  for (const [sessionKey, bucket] of sessionEventBuckets.entries()) {
    for (const ev of bucket.events.values()) {
      const target = usageByPath.get(ev.path);
      if (!target) continue;
      target.aliases.add(ev.alias);
      if (ev.mode === "open") {
        target.openCount += 1;
        target.openSessionKeys.add(sessionKey);
        if (ev.timestamp && (!target.lastOpenedAt || ev.timestamp > target.lastOpenedAt)) {
          target.lastOpenedAt = ev.timestamp;
        }
      } else {
        target.referenceCount += 1;
        target.referenceSessionKeys.add(sessionKey);
        if (ev.timestamp && (!target.lastReferencedAt || ev.timestamp > target.lastReferencedAt)) {
          target.lastReferencedAt = ev.timestamp;
        }
      }
    }
  }

  const items = [...usageByPath.values()]
    .map((item) => ({
      path: item.path,
      surface: item.surface,
      skillId: item.skillId,
      kind: item.kind,
      isMarkdown: item.isMarkdown,
      bytes: item.bytes,
      lines: item.lines,
      openCount: item.openCount,
      openSessionCount: item.openSessionKeys.size,
      lastOpenedAt: item.lastOpenedAt,
      referenceCount: item.referenceCount,
      referenceSessionCount: item.referenceSessionKeys.size,
      lastReferencedAt: item.lastReferencedAt,
      matchedViaAliases: [...item.aliases].sort(),
    }))
    .sort((a, b) => a.path.localeCompare(b.path, "en"));

  const surfaceSummary = summarizeBySurface(items);
  const zeroOpenFiles = items.filter((item) => item.openCount === 0).map((item) => item.path);
  const zeroOpenMarkdownFiles = items
    .filter((item) => item.isMarkdown && item.openCount === 0)
    .map((item) => item.path);
  const markdownItems = items.filter((item) => item.isMarkdown);

  const limitations = [
    "Audit reflects only locally accessible transcript directories passed via --transcript-dir (or default .harness/runtime/dispatches); sessions executed exclusively on remote edges or center nodes are not included unless mirrored locally.",
    "Sealed skills injected into prompt text without an explicit file-read tool call are not counted as opens; only tool-call file reads and read-oriented shell commands count toward openCount.",
    "Shell command path extraction is heuristic against common file-read commands (cat/head/tail/Get-Content/ha doc show/readFileSync) and may miss dynamic or obfuscated script invocations.",
  ];
  if (inventory.missingTargets.includes("AGENTS.md")) {
    limitations.push(
      "Root AGENTS.md is absent at --root on this checkout (local-only center file); root AGENTS.md bytes cannot be measured from this node alone.",
    );
  }

  return {
    schema: "agent-text-usage-audit/v1",
    generatedAt: nowIso,
    rootDir: normalizeSlashes(inventory.rootDir),
    window: {
      days,
      startAt: new Date(windowStartMs).toISOString(),
      endAt: nowIso,
    },
    inventorySummary: {
      totalFiles: items.length,
      markdownFiles: markdownItems.length,
      totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
      markdownBytes: markdownItems.reduce((sum, item) => sum + item.bytes, 0),
      zeroOpenCount: zeroOpenFiles.length,
      zeroOpenMarkdownCount: zeroOpenMarkdownFiles.length,
      missingTargets: inventory.missingTargets,
      bySurface: surfaceSummary,
    },
    transcriptSummary: {
      transcriptDirsScanned,
      filesDiscovered: discoveredFiles.length,
      filesUnreadable,
      filesUnrecognizedFormat,
      filesOutsideWindow,
      rawInWindowFiles: parsedInWindow.length,
      deduplicatedSessions: sessionEventBuckets.size,
      malformedLines,
      compactedStreams,
      truncatedEvidenceStreams,
      bySourceKind,
      byRuntimeInstance,
    },
    limitations,
    zeroOpenFiles,
    zeroOpenMarkdownFiles,
    items,
  };
}

export function formatAuditMarkdown(report) {
  const lines = [
    "# Agent Text Inventory & Transcript Usage Audit",
    "",
    `- Generated at: \`${report.generatedAt}\``,
    `- Root: \`${report.rootDir}\``,
    `- Window: last \`${report.window.days}\` days (\`${report.window.startAt}\` .. \`${report.window.endAt}\`)`,
    `- Scanned inventory: **${report.inventorySummary.totalFiles}** files (**${report.inventorySummary.totalBytes}** bytes); Markdown: **${report.inventorySummary.markdownFiles}** files (**${report.inventorySummary.markdownBytes}** bytes)`,
    `- Transcript denominator: **${report.transcriptSummary.deduplicatedSessions}** deduplicated sessions from **${report.transcriptSummary.rawInWindowFiles}** in-window files (discovered: ${report.transcriptSummary.filesDiscovered}, outside window: ${report.transcriptSummary.filesOutsideWindow}, unrecognized: ${report.transcriptSummary.filesUnrecognizedFormat}, unreadable: ${report.transcriptSummary.filesUnreadable})`,
    `- Zero-open files: **${report.inventorySummary.zeroOpenCount}/${report.inventorySummary.totalFiles}** (Markdown: **${report.inventorySummary.zeroOpenMarkdownCount}/${report.inventorySummary.markdownFiles}**)`,
    "",
    "## Surface Summary",
    "",
    "| Surface | Files | Markdown Files | Total Bytes | Markdown Bytes | Zero-Open MD | Total Opens | Total Refs |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const row of report.inventorySummary.bySurface) {
    lines.push(
      `| ${row.surface} | ${row.fileCount} | ${row.markdownFileCount} | ${row.totalBytes} | ${row.markdownBytes} | ${row.zeroOpenMarkdownCount} | ${row.totalOpens} | ${row.totalReferences} |`,
    );
  }

  lines.push(
    "",
    "## Markdown Files Usage (Sorted by Opens Descending, Bytes Descending)",
    "",
    "| Path | Surface | Bytes | Opens | Open Sessions | Refs | Last Opened |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  );

  const mdSorted = report.items
    .filter((item) => item.isMarkdown)
    .sort((a, b) => b.openCount - a.openCount || b.bytes - a.bytes || a.path.localeCompare(b.path, "en"));
  for (const item of mdSorted) {
    lines.push(
      `| \`${item.path}\` | ${item.surface} | ${item.bytes} | ${item.openCount} | ${item.openSessionCount} | ${item.referenceCount} | ${item.lastOpenedAt ?? "-"} |`,
    );
  }

  if (report.inventorySummary.missingTargets.length > 0) {
    lines.push("", "## Missing Targets at Root", "");
    for (const target of report.inventorySummary.missingTargets) {
      lines.push(`- \`${target}\``);
    }
  }

  lines.push("", "## Limitations & Denominator Notes", "");
  for (const note of report.limitations) {
    lines.push(`- ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeUtf8Output(targetPath, content) {
  const resolved = path.resolve(targetPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf8");
}

function usageText() {
  return [
    "Usage: node tools/audit-agent-text-usage.mjs [options]",
    "",
    "Options:",
    "  --root <dir>             Repository/ledger root to inventory (default: cwd)",
    "  --transcript-dir <dir>   Transcript directory to scan (repeatable)",
    "  --days <n>               Lookback window in days (default: 30)",
    "  --now <iso>              Reference ISO timestamp for window end",
    "  --json                   Emit machine-readable JSON to stdout",
    "  --out <file>             Write JSON report to file",
    "  --markdown <file>        Write Markdown report to file",
    "  -h, --help               Show this help",
  ].join("\n");
}

export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout }) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string" },
      "transcript-dir": { type: "string", multiple: true },
      days: { type: "string" },
      now: { type: "string" },
      json: { type: "boolean", default: false },
      out: { type: "string" },
      markdown: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    io.stdout.write(`${usageText()}\n`);
    return 0;
  }

  const days = values.days !== undefined ? Number(values.days) : DEFAULT_DAYS;
  const report = auditAgentTextUsage({
    rootDir: values.root ?? process.cwd(),
    transcriptDirs: values["transcript-dir"] ?? [],
    days,
    now: values.now,
  });

  if (values.out) writeUtf8Output(values.out, `${JSON.stringify(report, null, 2)}\n`);
  const markdown = formatAuditMarkdown(report);
  if (values.markdown) writeUtf8Output(values.markdown, markdown);

  if (values.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(markdown);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
