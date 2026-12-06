import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isNonEmptyString, isRecord } from "@harness-anything/kernel/internal/domain/contract-validation.ts";
import { normalizeRelativeDocumentPath } from "@harness-anything/kernel/internal/layout/portable-path.ts";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import type { PreparedSubmissionDelivery } from "./submission-delivery.ts";
import { runProcessExitAsync } from "./process-port.ts";

const manifestPath = "tools/task-submit-preflight.json";
const schema = "task-submit-preflight/v1";

type Watch = { readonly files: readonly string[]; readonly script: string };
type Hint = Watch & { readonly message: string };
type Manifest = { readonly format?: Watch; readonly hints: readonly Hint[] };

function watch(value: unknown): Watch | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.files) ||
    !value.files.length ||
    !value.files.every(isNonEmptyString) ||
    !isNonEmptyString(value.script)
  )
    return null;
  return { files: value.files, script: normalizeRelativeDocumentPath(value.script) };
}

async function readManifest(root: string): Promise<Manifest | { readonly kind: "absent" }> {
  let body: string;
  try {
    body = await readFile(path.join(root, manifestPath), "utf8");
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return { kind: "absent" };
    throw error;
  }
  const value: unknown = JSON.parse(body);
  if (!isRecord(value) || value.schema !== schema || (value.hints !== undefined && !Array.isArray(value.hints)))
    throw new Error(`Expected ${schema}.`);
  const format = value.format === undefined ? undefined : watch(value.format);
  if (format === null) throw new Error("format requires a repository-relative script and nonempty file globs.");
  const hints: Hint[] = [];
  for (const entry of value.hints ?? []) {
    const rule = watch(entry);
    if (!rule || !isRecord(entry) || !isNonEmptyString(entry.message))
      throw new Error("Each hint requires a repository-relative script, nonempty file globs and a message.");
    hints.push({ ...rule, message: entry.message });
  }
  return { ...(format ? { format } : {}), hints };
}

function matches(file: string, rule: Watch): boolean {
  return rule.files.some((pattern) => path.posix.matchesGlob(file, pattern));
}

export async function runSubmitPreflight(
  repositoryRoot: string,
  delivery: Pick<PreparedSubmissionDelivery, "facts" | "repositoryRoot">,
  cellCodedError: RepoCellApiContext["extracted"]["cellCodedError"],
): Promise<readonly string[]> {
  const { facts, repositoryRoot: deliveryRoot } = delivery;
  if (!facts?.commitSha) return [];
  const changed = facts.changedFiles ?? facts.deliverables;
  if (!changed.length) return [];

  let manifest: Awaited<ReturnType<typeof readManifest>>;
  try {
    manifest = await readManifest(repositoryRoot);
  } catch (error) {
    throw cellCodedError("invalid_submission", `Cannot use ${manifestPath}: ${String(error)}`);
  }
  if ("kind" in manifest) return [];
  const warnings = manifest.hints
    .filter((rule) => changed.some((file) => matches(file, rule)) && existsSync(path.join(repositoryRoot, rule.script)))
    .map((rule) => rule.message);
  const format = manifest.format;
  if (!format) return warnings;
  const files = facts.deliverables.filter((file) => matches(file, format));
  if (!files.length) return warnings;

  // Checker contract: exit 1 rejects the cut with its repair command; stderr on success
  // reports a skip or warning. Other exits report checker errors without a format verdict.
  const checker = path.join(repositoryRoot, format.script);
  if (!existsSync(checker)) return [...warnings, `Format preflight skipped: ${format.script} is unavailable.`];
  const deadline = AbortSignal.timeout(5_000);
  let result;
  try {
    result = await runProcessExitAsync(
      process.execPath,
      [checker, "--commit", facts.commitSha, "--files", ...files],
      deliveryRoot,
      undefined,
      undefined,
      deadline,
      { maxBuffer: 256 * 1024 },
    );
  } catch (error) {
    if (!deadline.aborted) throw error;
    return [...warnings, "Format preflight skipped: the checker exceeded the 5 second limit."];
  }
  const output = `${result.stdout}${result.stderr}`.trim();
  if (result.exitCode === 1) {
    throw cellCodedError("invalid_submission", `Changed files failed the submit format preflight. ${output}`);
  }
  if (result.exitCode !== 0)
    return [...warnings, `Format preflight skipped: ${format.script} exited ${String(result.exitCode)}. ${output}`];
  return result.stderr.trim() ? [...warnings, result.stderr.trim()] : warnings;
}
