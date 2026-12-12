import { scrubSecretText } from "./secret-scrub.ts";

export interface ExtractedProviderCommand {
  readonly invocationKey: string | null;
  readonly command: string;
  readonly completed: boolean;
}

export interface RecentCommandSummary {
  readonly command: string;
  readonly repeatCount: number;
  readonly lastObservedAt: string;
}

const POLLING_COMMAND_PATTERN =
  /^(?:(?:get-childitem|gci|dir|ls|find|findstr|where|test-path|stat|pwd|git\s+status|git\s+diff|tasklist|ps|ps\s+aux)\b|(?:cat|type)\s+[^|>]*\.(?:log|json|txt)\b)/iu;

export interface ProviderProgressObservation {
  readonly substantive: boolean;
  readonly commands: readonly ExtractedProviderCommand[];
}

const MAX_RECENT_COMMANDS = 3;
const MAX_COMMAND_WINDOW = 64;
const MAX_TRACKED_KEYS = 512;
const MAX_COMMAND_LENGTH = 240;

const COMMAND_TOOL_NAME = /^(?:bash|sh|zsh|shell|terminal|powershell|run_command|execute_command|execute|command)$/iu;
const WRITE_TOOL_NAME =
  /^(?:write|edit|multiedit|notebookedit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/iu;
const HEARTBEAT_EVENT_TYPES = new Set(["ping", "pong", "heartbeat", "keepalive", "status"]);
const CODEX_WRITE_OR_WORK_ITEMS = new Set([
  "file_change",
  "mcp_tool_call",
  "web_search",
  "collab_tool_call",
  "plan",
  "todo",
  "todo_list",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeCommandText(command: string): string {
  return command.trim().replace(/\s+/gu, " ");
}

function formatCommandForDisplay(command: string): string {
  const scrubbed = scrubSecretText(normalizeCommandText(command));
  return scrubbed.length > MAX_COMMAND_LENGTH ? `${scrubbed.slice(0, MAX_COMMAND_LENGTH - 3)}...` : scrubbed;
}

function agyToolCommandText(update: Record<string, unknown>): string | null {
  const info = isRecord(update.tool_info) ? update.tool_info : null,
    params = info && isRecord(info.parameters) ? info.parameters : null;
  const parts = [params?.CommandLine, params?.command, params?.cmd, info?.command].filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(" ") : null;
}

function commandFromInput(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  return nonEmptyString(input.command) ?? nonEmptyString(input.CommandLine) ?? nonEmptyString(input.cmd);
}

function addBoundedKey(set: Set<string>, key: string): void {
  if (set.size >= MAX_TRACKED_KEYS) set.clear();
  set.add(key);
}

function toolSignature(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  try {
    return `${name}:${JSON.stringify(input)}`;
  } catch {
    return name;
  }
}

interface ParsedSemanticSignals {
  readonly commands: readonly ExtractedProviderCommand[];
  readonly hasWrite: boolean;
  readonly nonCommandToolSignatures: readonly {
    readonly invocationKey: string | null;
    readonly signature: string;
    readonly completed: boolean;
  }[];
  readonly wholeMessages: readonly string[];
  readonly hasDeltaText: boolean;
  readonly isTurnStart: boolean;
  readonly isTurnSuccessEnd: boolean;
  readonly isFailureOrReconnect: boolean;
  readonly isNonProgressMeta: boolean;
}

function inspectProviderEvent(kindId: string | undefined, value: unknown): ParsedSemanticSignals {
  const empty: ParsedSemanticSignals = {
    commands: [],
    hasWrite: false,
    nonCommandToolSignatures: [],
    wholeMessages: [],
    hasDeltaText: false,
    isTurnStart: false,
    isTurnSuccessEnd: false,
    isFailureOrReconnect: false,
    isNonProgressMeta: false,
  };
  if (!isRecord(value)) return { ...empty, isNonProgressMeta: true };
  const type = typeof value.type === "string" ? value.type : typeof value.event === "string" ? value.event : "";
  if (!type || HEARTBEAT_EVENT_TYPES.has(type.toLowerCase())) {
    return { ...empty, isNonProgressMeta: true };
  }

  // Codex dialect (and fallback when kindId is omitted in generic tests)
  if (
    kindId === "codex" ||
    (!kindId && (type.startsWith("thread.") || type.startsWith("turn.") || type.startsWith("item.")))
  ) {
    if (type === "error" || type === "turn.failed") return { ...empty, isFailureOrReconnect: true };
    if (type === "thread.started") return { ...empty, isNonProgressMeta: true };
    if (type === "turn.started") return { ...empty, isTurnStart: true };
    if (type === "turn.completed") return { ...empty, isTurnSuccessEnd: true };
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = isRecord(value.item) ? value.item : null;
      if (!item) return { ...empty, isNonProgressMeta: true };
      const itemType = String(item.type ?? ""),
        completed = type === "item.completed",
        invocationKey = nonEmptyString(item.id) ? `codex:${item.id}` : null;
      if (itemType === "error") return { ...empty, isFailureOrReconnect: true };
      if (itemType === "command_execution") {
        const command = nonEmptyString(item.command);
        return {
          ...empty,
          commands: command ? [{ invocationKey, command, completed }] : [],
          nonCommandToolSignatures: command ? [] : [{ invocationKey, signature: "codex:command_execution", completed }],
        };
      }
      if (itemType === "file_change") return { ...empty, hasWrite: true };
      if (CODEX_WRITE_OR_WORK_ITEMS.has(itemType)) {
        return {
          ...empty,
          nonCommandToolSignatures: [{ invocationKey, signature: toolSignature(`codex:${itemType}`, item), completed }],
        };
      }
      if (itemType === "agent_message" || itemType === "reasoning") {
        const text = nonEmptyString(item.text);
        return text ? { ...empty, wholeMessages: [text.trim()] } : { ...empty, isNonProgressMeta: true };
      }
      return { ...empty, isNonProgressMeta: true };
    }
  }

  // Claude dialect
  if (
    kindId === "claude" ||
    (!kindId && (type === "assistant" || type === "user" || type === "system" || type === "result"))
  ) {
    if (type === "system" || type === "stream_event") return { ...empty, isNonProgressMeta: true };
    if (type === "result") {
      const failed =
        value.is_error !== false ||
        value.subtype !== "success" ||
        (Array.isArray(value.permission_denials) && value.permission_denials.length > 0);
      return failed ? { ...empty, isFailureOrReconnect: true } : { ...empty, isTurnSuccessEnd: true };
    }
    if (type === "assistant") {
      const message = isRecord(value.message) ? value.message : null,
        content = message && Array.isArray(message.content) ? message.content.filter(isRecord) : [];
      if (content.length === 0) return { ...empty, isNonProgressMeta: true };
      const commands: ExtractedProviderCommand[] = [],
        nonCommandToolSignatures: {
          invocationKey: string | null;
          signature: string;
          completed: boolean;
        }[] = [],
        wholeMessages: string[] = [];
      let hasWrite = false;
      for (const item of content) {
        const itemType = String(item.type ?? "");
        if (itemType === "tool_use" || itemType === "server_tool_use") {
          const name = nonEmptyString(item.name) ?? "tool",
            input = isRecord(item.input) ? item.input : null,
            invocationKey = nonEmptyString(item.id) ? `claude:${item.id}` : null,
            cmd = commandFromInput(input);
          if (COMMAND_TOOL_NAME.test(name) || cmd !== null) {
            commands.push({ invocationKey, command: cmd ?? name, completed: false });
          } else if (WRITE_TOOL_NAME.test(name)) {
            hasWrite = true;
          } else {
            nonCommandToolSignatures.push({
              invocationKey,
              signature: toolSignature(`claude:${name}`, input),
              completed: false,
            });
          }
        } else if (itemType === "text" && nonEmptyString(item.text)) {
          wholeMessages.push(String(item.text).trim());
        } else if (itemType === "thinking" && nonEmptyString(item.thinking)) {
          wholeMessages.push(String(item.thinking).trim());
        }
      }
      return {
        ...empty,
        commands,
        hasWrite,
        nonCommandToolSignatures,
        wholeMessages,
        isNonProgressMeta:
          !hasWrite && commands.length === 0 && nonCommandToolSignatures.length === 0 && wholeMessages.length === 0,
      };
    }
    if (type === "user") {
      const message = isRecord(value.message) ? value.message : null,
        content = message && Array.isArray(message.content) ? message.content.filter(isRecord) : [],
        toolResult = isRecord(value.tool_use_result) ? value.tool_use_result : null;
      if (toolResult && ["create", "update"].includes(String(toolResult.type))) return { ...empty, hasWrite: true };
      const toolUseId = content.map((item) => nonEmptyString(item.tool_use_id)).find((id) => id !== null) ?? null;
      if (toolUseId) {
        return {
          ...empty,
          nonCommandToolSignatures: [
            { invocationKey: `claude:${toolUseId}`, signature: `claude:tool_result:${toolUseId}`, completed: true },
          ],
        };
      }
      return { ...empty, isNonProgressMeta: true };
    }
  }

  if (kindId === "pi") {
    if (type === "message_update") {
      const event = isRecord(value.assistantMessageEvent) ? value.assistantMessageEvent : null,
        content = nonEmptyString(event?.delta) ?? nonEmptyString(event?.content);
      return content ? { ...empty, wholeMessages: [content] } : { ...empty, isNonProgressMeta: true };
    }
    if (type === "tool_execution_start") {
      const name = nonEmptyString(value.toolName) ?? "tool",
        input = isRecord(value.args) ? value.args : null,
        command = commandFromInput(input),
        invocationKey = nonEmptyString(value.toolCallId) ? `pi:${value.toolCallId}` : null;
      return COMMAND_TOOL_NAME.test(name) || command !== null
        ? { ...empty, commands: [{ invocationKey, command: command ?? name, completed: false }] }
        : WRITE_TOOL_NAME.test(name)
          ? { ...empty, hasWrite: true }
          : {
              ...empty,
              nonCommandToolSignatures: [
                { invocationKey, signature: toolSignature(`pi:${name}`, input), completed: false },
              ],
            };
    }
    if (type === "tool_execution_end") {
      const invocationKey = nonEmptyString(value.toolCallId) ? `pi:${value.toolCallId}` : null;
      return {
        ...empty,
        commands: COMMAND_TOOL_NAME.test(String(value.toolName ?? ""))
          ? [{ invocationKey, command: String(value.toolName), completed: true }]
          : [],
        nonCommandToolSignatures: COMMAND_TOOL_NAME.test(String(value.toolName ?? ""))
          ? []
          : [{ invocationKey, signature: `pi:${String(value.toolName ?? "tool")}`, completed: true }],
      };
    }
    return { ...empty, isNonProgressMeta: true };
  }

  // AGY dialect
  if (kindId === "agy" || (!kindId && typeof value.event === "string")) {
    if (value.event === "init") return { ...empty, isNonProgressMeta: true };
    if (value.event === "result") {
      const result = isRecord(value.result) ? value.result : null;
      return result?.status === "SUCCESS" && result?.finished_reason !== "print_timeout"
        ? { ...empty, isTurnSuccessEnd: true }
        : { ...empty, isFailureOrReconnect: true };
    }
    if (value.event === "step_update") {
      const update = isRecord(value.step_update) ? value.step_update : null;
      if (!update) return { ...empty, isNonProgressMeta: true };
      if (update.step_type === "user_input") return { ...empty, isNonProgressMeta: true };
      if (update.step_type === "tool") {
        const toolName = nonEmptyString(update.tool_name) ?? "tool",
          invocationKey = Number.isInteger(update.step_index)
            ? `agy:${String(update.conversation_id ?? "")}:${String(update.step_index)}`
            : null,
          completed = update.state === "DONE" || update.state === "ERROR",
          cmd = agyToolCommandText(update);
        if (COMMAND_TOOL_NAME.test(toolName) || cmd !== null) {
          return {
            ...empty,
            commands: [{ invocationKey, command: cmd ?? toolName, completed }],
          };
        }
        if (WRITE_TOOL_NAME.test(toolName)) return { ...empty, hasWrite: true };
        return {
          ...empty,
          nonCommandToolSignatures: [
            { invocationKey, signature: toolSignature(`agy:${toolName}`, update.tool_info), completed },
          ],
        };
      }
      if (nonEmptyString(update.text_delta)) return { ...empty, hasDeltaText: true };
      return { ...empty, isNonProgressMeta: true };
    }
  }

  // ZCode dialect
  if (kindId === "zcode" || (!kindId && type === "model.streaming")) {
    if (type === "turn.failed") return { ...empty, isFailureOrReconnect: true };
    if (type === "turn.started") return { ...empty, isTurnStart: true };
    if (type === "result") return { ...empty, isTurnSuccessEnd: true };
    if (type === "model.streaming") {
      const payload = isRecord(value.payload) ? value.payload : null;
      if (!payload) return { ...empty, isNonProgressMeta: true };
      if (payload.kind === "text_delta" || payload.kind === "reasoning_delta") {
        return nonEmptyString(payload.delta) ? { ...empty, hasDeltaText: true } : { ...empty, isNonProgressMeta: true };
      }
      if (payload.kind === "tool_call") {
        const toolName = nonEmptyString(payload.toolName) ?? "tool",
          input = isRecord(payload.input) ? payload.input : null,
          invocationKey = nonEmptyString(payload.toolCallId) ? `zcode:${payload.toolCallId}` : null,
          cmd = commandFromInput(input);
        if (COMMAND_TOOL_NAME.test(toolName) || cmd !== null) {
          return { ...empty, commands: [{ invocationKey, command: cmd ?? toolName, completed: false }] };
        }
        if (WRITE_TOOL_NAME.test(toolName)) return { ...empty, hasWrite: true };
        return {
          ...empty,
          nonCommandToolSignatures: [
            { invocationKey, signature: toolSignature(`zcode:${toolName}`, input), completed: false },
          ],
        };
      }
      return { ...empty, isNonProgressMeta: true };
    }
  }

  // ACP dialect (codex-acp, gemini, agy-acp, opencode, cursor, devin, deepseek-harness)
  if (type.startsWith("acp.")) {
    if (type === "acp.session") return { ...empty, isNonProgressMeta: true };
    if (type === "acp.error") return { ...empty, isFailureOrReconnect: true };
    if (type === "acp.result") {
      const stopReason = String(value.stopReason ?? "end_turn");
      return stopReason === "end_turn"
        ? { ...empty, isTurnSuccessEnd: true }
        : { ...empty, isFailureOrReconnect: true };
    }
    if (type === "acp.update") {
      const update = isRecord(value.update) ? value.update : null;
      if (!update) return { ...empty, isNonProgressMeta: true };
      const kind = String(update.sessionUpdate ?? "");
      if (kind === "usage_update") return { ...empty, isNonProgressMeta: true };
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const content = isRecord(update.content) ? update.content : null;
        return nonEmptyString(content?.text) ? { ...empty, hasDeltaText: true } : { ...empty, isNonProgressMeta: true };
      }
      if (kind === "tool_call") {
        const invocationKey = nonEmptyString(update.toolCallId) ? `acp:${update.toolCallId}` : null,
          rawInput = isRecord(update.rawInput) ? update.rawInput : null,
          cmd = commandFromInput(rawInput) ?? (update.kind === "execute" ? nonEmptyString(update.title) : null);
        if (["edit", "delete", "move"].includes(String(update.kind ?? ""))) return { ...empty, hasWrite: true };
        if (cmd !== null) return { ...empty, commands: [{ invocationKey, command: cmd, completed: false }] };
        return {
          ...empty,
          nonCommandToolSignatures: [
            {
              invocationKey,
              signature: toolSignature(`acp:${String(update.kind ?? update.title ?? "tool")}`, rawInput),
              completed: false,
            },
          ],
        };
      }
      if (kind === "tool_call_update") {
        const status = String(update.status ?? ""),
          invocationKey = nonEmptyString(update.toolCallId) ? `acp:${update.toolCallId}` : null;
        if (status === "completed" && invocationKey !== null) {
          return {
            ...empty,
            nonCommandToolSignatures: [{ invocationKey, signature: `acp:completed:${invocationKey}`, completed: true }],
          };
        }
        return { ...empty, isNonProgressMeta: true };
      }
      if (kind === "plan") {
        return Array.isArray(update.entries) && update.entries.length > 0
          ? { ...empty, wholeMessages: [JSON.stringify(update.entries)] }
          : { ...empty, isNonProgressMeta: true };
      }
      return { ...empty, isNonProgressMeta: true };
    }
  }

  return { ...empty, isNonProgressMeta: true };
}

/** Tracks substantive provider/workspace progress and deduplicates recent commands across a stream. */
export function createDispatchProgressTracker(kindId?: string) {
  let lastCommand: string | null = null,
    lastToolSignature: string | null = null,
    lastMessageText: string | null = null,
    seenTurnStart = false,
    hasTurnWork = false;
  const activeKeys = new Set<string>(),
    completedKeys = new Set<string>(),
    duplicateKeys = new Set<string>(),
    recordedCommandKeys = new Set<string>(),
    recentInvocationOrder: { readonly command: string; readonly occurredAt: string }[] = [];

  const noteWorkspaceActivity = (): void => {
    lastCommand = null;
    lastToolSignature = null;
    lastMessageText = null;
    hasTurnWork = true;
  };

  const recordCommandInvocation = (cmd: ExtractedProviderCommand, occurredAt: string): void => {
    const formatted = formatCommandForDisplay(cmd.command);
    if (cmd.invocationKey !== null) {
      if (recordedCommandKeys.has(cmd.invocationKey)) {
        // Update timestamp of the already-counted invocation when it finishes.
        for (let index = recentInvocationOrder.length - 1; index >= 0; index -= 1) {
          if (recentInvocationOrder[index]!.command === formatted) {
            recentInvocationOrder[index] = { command: formatted, occurredAt };
            break;
          }
        }
        return;
      }
      addBoundedKey(recordedCommandKeys, cmd.invocationKey);
    }
    recentInvocationOrder.push({ command: formatted, occurredAt });
    if (recentInvocationOrder.length > MAX_COMMAND_WINDOW) {
      recentInvocationOrder.splice(0, recentInvocationOrder.length - MAX_COMMAND_WINDOW);
    }
  };

  const observeProviderEvent = (
    event: unknown,
    occurredAt = "",
    isReconnect = false,
    isFault = false,
  ): ProviderProgressObservation => {
    if (isReconnect || isFault) return { substantive: false, commands: [] };
    const signals = inspectProviderEvent(kindId, event);
    if (signals.isFailureOrReconnect || signals.isNonProgressMeta) {
      return { substantive: false, commands: signals.commands };
    }
    for (const cmd of signals.commands) recordCommandInvocation(cmd, occurredAt);

    let substantive = false;

    if (signals.hasWrite) {
      noteWorkspaceActivity();
      substantive = true;
    }

    for (const cmd of signals.commands) {
      if (cmd.invocationKey !== null && duplicateKeys.has(cmd.invocationKey)) continue;
      if (cmd.invocationKey !== null && activeKeys.has(cmd.invocationKey) && !completedKeys.has(cmd.invocationKey)) {
        if (cmd.completed) addBoundedKey(completedKeys, cmd.invocationKey);
        hasTurnWork = true;
        substantive = true;
        continue;
      }
      const normalized = normalizeCommandText(cmd.command);
      if (POLLING_COMMAND_PATTERN.test(normalized) && (suspectedPollingLoop() || normalized === lastCommand)) {
        if (cmd.invocationKey !== null) addBoundedKey(duplicateKeys, cmd.invocationKey);
        continue;
      }
      if (lastCommand !== null && normalized === lastCommand) {
        if (cmd.invocationKey !== null) addBoundedKey(duplicateKeys, cmd.invocationKey);
        continue;
      }
      lastCommand = normalized;
      lastMessageText = null;
      if (cmd.invocationKey !== null && !cmd.completed) addBoundedKey(activeKeys, cmd.invocationKey);
      hasTurnWork = true;
      substantive = true;
    }

    for (const tool of signals.nonCommandToolSignatures) {
      if (tool.invocationKey !== null && duplicateKeys.has(tool.invocationKey)) continue;
      if (tool.invocationKey !== null && activeKeys.has(tool.invocationKey) && !completedKeys.has(tool.invocationKey)) {
        if (tool.completed) addBoundedKey(completedKeys, tool.invocationKey);
        hasTurnWork = true;
        substantive = true;
        continue;
      }
      if (tool.completed && tool.invocationKey !== null) {
        // Standalone end without a tracked start (e.g. tool_result or tool_call_update): not progress if prior tool was duplicate.
        continue;
      }
      if (lastToolSignature !== null && tool.signature === lastToolSignature) {
        if (tool.invocationKey !== null) addBoundedKey(duplicateKeys, tool.invocationKey);
        continue;
      }
      lastToolSignature = tool.signature;
      lastMessageText = null;
      if (tool.invocationKey !== null) addBoundedKey(activeKeys, tool.invocationKey);
      hasTurnWork = true;
      substantive = true;
    }

    if (signals.hasDeltaText) {
      hasTurnWork = true;
      substantive = true;
    }

    for (const text of signals.wholeMessages) {
      if (text !== lastMessageText) {
        lastMessageText = text;
        hasTurnWork = true;
        substantive = true;
      }
    }

    if (signals.isTurnStart && (!seenTurnStart || hasTurnWork)) {
      seenTurnStart = true;
      hasTurnWork = false;
      substantive = true;
    }

    if (signals.isTurnSuccessEnd && (hasTurnWork || !seenTurnStart)) {
      hasTurnWork = false;
      substantive = true;
    }

    return { substantive, commands: signals.commands };
  };

  const recentCommands = (): readonly RecentCommandSummary[] => {
    const grouped = new Map<string, { command: string; repeatCount: number; lastObservedAt: string; order: number }>();
    for (let index = 0; index < recentInvocationOrder.length; index += 1) {
      const entry = recentInvocationOrder[index]!,
        key = normalizeCommandText(entry.command),
        existing = grouped.get(key);
      if (existing) {
        existing.repeatCount += 1;
        existing.lastObservedAt = entry.occurredAt || existing.lastObservedAt;
        existing.order = index;
      } else {
        grouped.set(key, { command: entry.command, repeatCount: 1, lastObservedAt: entry.occurredAt, order: index });
      }
    }
    return [...grouped.values()]
      .sort((left, right) => right.order - left.order)
      .slice(0, MAX_RECENT_COMMANDS)
      .map(({ command, repeatCount, lastObservedAt }) => ({ command, repeatCount, lastObservedAt }));
  };

  const suspectedPollingLoop = (): boolean => {
    const recent = recentInvocationOrder.slice(-6);
    if (recent.length < 2) return false;
    const normalized = recent.map((entry) => normalizeCommandText(entry.command));
    const last = normalized.at(-1);
    if (last === undefined || !POLLING_COMMAND_PATTERN.test(last)) return false;
    return normalized.some((command, index) => command === last && normalized.indexOf(command) !== index);
  };

  return {
    noteWorkspaceActivity,
    observeProviderEvent,
    recentCommands,
    suspectedPollingLoop,
  };
}

const activeProgressTrackers = new WeakMap<object, ReturnType<typeof createDispatchProgressTracker>>();

/** Shared per-runtime progress tracker used by both stream ingestion and workspace monitoring. */
export function progressTrackerFor(
  active: object & { readonly kindId?: string },
): ReturnType<typeof createDispatchProgressTracker> {
  let tracker = activeProgressTrackers.get(active);
  if (!tracker) {
    tracker = createDispatchProgressTracker(active.kindId);
    activeProgressTrackers.set(active, tracker);
  }
  return tracker;
}
