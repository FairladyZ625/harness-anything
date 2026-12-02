export interface KbPublishDiffLine {
  readonly op: "context" | "add" | "remove";
  readonly text: string;
}

export interface KbPublishDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly KbPublishDiffLine[];
}

export interface KbPublishDiffSummary {
  readonly hasPrevious: boolean;
  readonly unchanged: boolean;
  readonly previousSha256: string | null;
  readonly nextSha256: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly hunks: readonly KbPublishDiffHunk[];
  readonly unified: string;
}

function splitLinesForDiff(text: string): readonly string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const MAX_EXACT_LCS_LINES = 1200;

function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): readonly KbPublishDiffLine[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return newLines.map((text) => ({ op: "add", text }));
  if (m === 0) return oldLines.map((text) => ({ op: "remove", text }));

  // Trim common prefix and suffix first to shrink the DP matrix.
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) {
    suffix += 1;
  }

  const midOld = oldLines.slice(prefix, n - suffix);
  const midNew = newLines.slice(prefix, m - suffix);

  const ops: KbPublishDiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ op: "context", text: oldLines[i]! });

  if (midOld.length === 0) {
    for (const line of midNew) ops.push({ op: "add", text: line });
  } else if (midNew.length === 0) {
    for (const line of midOld) ops.push({ op: "remove", text: line });
  } else if (midOld.length <= MAX_EXACT_LCS_LINES && midNew.length <= MAX_EXACT_LCS_LINES) {
    const rows = midOld.length + 1;
    const cols = midNew.length + 1;
    const dp = new Int32Array(rows * cols);
    for (let i = midOld.length - 1; i >= 0; i -= 1) {
      for (let j = midNew.length - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * cols + j]!;
          const right = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < midOld.length && j < midNew.length) {
      if (midOld[i] === midNew[j]) {
        ops.push({ op: "context", text: midOld[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        ops.push({ op: "remove", text: midOld[i]! });
        i += 1;
      } else {
        ops.push({ op: "add", text: midNew[j]! });
        j += 1;
      }
    }
    while (i < midOld.length) {
      ops.push({ op: "remove", text: midOld[i]! });
      i += 1;
    }
    while (j < midNew.length) {
      ops.push({ op: "add", text: midNew[j]! });
      j += 1;
    }
  } else {
    for (const line of midOld) ops.push({ op: "remove", text: line });
    for (const line of midNew) ops.push({ op: "add", text: line });
  }

  for (let i = n - suffix; i < n; i += 1) ops.push({ op: "context", text: oldLines[i]! });
  return ops;
}

/**
 * Deterministic structured unified diff between a previously published Center Markdown view (if any)
 * and the next sanitized Markdown draft.
 */
export function computeKbPublishDiff(input: {
  readonly previousMarkdown: string | null;
  readonly nextMarkdown: string;
  readonly previousSha256: string | null;
  readonly nextSha256: string;
  readonly contextLines?: number;
}): KbPublishDiffSummary {
  const hasPrevious = input.previousMarkdown !== null || input.previousSha256 !== null;
  const unchanged = input.previousSha256 !== null && input.previousSha256 === input.nextSha256;
  const contextLines = Math.max(0, Math.min(10, Math.floor(input.contextLines ?? 3)));

  if (unchanged) {
    return {
      hasPrevious,
      unchanged: true,
      previousSha256: input.previousSha256,
      nextSha256: input.nextSha256,
      addedLines: 0,
      removedLines: 0,
      hunks: [],
      unified: "",
    };
  }

  const oldLines = splitLinesForDiff(input.previousMarkdown ?? "");
  const newLines = splitLinesForDiff(input.nextMarkdown);
  const ops = computeLineOps(oldLines, newLines);

  let addedLines = 0;
  let removedLines = 0;
  const indexed = ops.map((item, idx) => {
    if (item.op === "add") addedLines += 1;
    else if (item.op === "remove") removedLines += 1;
    return { ...item, idx };
  });

  const changeIndices = indexed.filter((item) => item.op !== "context").map((item) => item.idx);
  if (changeIndices.length === 0) {
    return {
      hasPrevious,
      unchanged: true,
      previousSha256: input.previousSha256,
      nextSha256: input.nextSha256,
      addedLines: 0,
      removedLines: 0,
      hunks: [],
      unified: "",
    };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: KbPublishDiffHunk[] = [];
  const unifiedLines: string[] = [hasPrevious ? "--- published/previous.md" : "--- /dev/null", "+++ sanitized/next.md"];

  for (const range of ranges) {
    let oldPos = 1;
    let newPos = 1;
    for (let i = 0; i < range.start; i += 1) {
      const op = ops[i]!.op;
      if (op !== "add") oldPos += 1;
      if (op !== "remove") newPos += 1;
    }
    const slice = ops.slice(range.start, range.end + 1);
    const oldCount = slice.filter((entry) => entry.op !== "add").length;
    const newCount = slice.filter((entry) => entry.op !== "remove").length;
    const oldStart = oldCount === 0 ? 0 : oldPos;
    const newStart = newCount === 0 ? 0 : newPos;
    hunks.push({
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      lines: slice,
    });
    unifiedLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const line of slice) {
      const prefix = line.op === "add" ? "+" : line.op === "remove" ? "-" : " ";
      unifiedLines.push(`${prefix}${line.text}`);
    }
  }

  return {
    hasPrevious,
    unchanged: false,
    previousSha256: input.previousSha256,
    nextSha256: input.nextSha256,
    addedLines,
    removedLines,
    hunks,
    unified: unifiedLines.join("\n"),
  };
}
