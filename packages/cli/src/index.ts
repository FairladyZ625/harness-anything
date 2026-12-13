#!/usr/bin/env node
import { cliErrorMessage } from "./cli-error.ts";
import { cliFailure, emitMeta, taskCreateHelpCatalog, taskCreateHelpWorks } from "./cli-meta.ts";
import { cliDispatchError } from "./cli-render.ts";
import { translateReceiptPathCoordinates } from "./cli-receipt-path-coordinates.ts";
import {
  declaredCommandDomains,
  firstCliCommand,
  firstCliCommandIndex,
  helpCommandPrefix,
  helpDomain,
  parseThinCommand,
  renderThinHelp,
  type ThinCommand,
  unsupportedCommandHint,
} from "./cli/thin-command.ts";
import { beginCliTiming, cliPhaseEnd, cliPhaseStart, daemonRequestTimer, finishCliTiming } from "./cli/timing.ts";
import { isRetiredEntityExplain, taskExplainHelpOverlay } from "./cli/thin-command-explain.ts";
import {
  cliDispatchFailureCode,
  daemonResponseTimeoutCode,
  consumeKnownError,
  runCommandThroughDaemon,
} from "./daemon/client.ts";
import { createReadStream, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
export { resolveCliVersion } from "./cli-meta.ts";

const loadControl = () => import("./daemon/control.ts");
let cachedRenderCliReceipt:
  | ((
      receipt: Record<string, unknown>,
      explainRefs?: readonly string[],
    ) => { stream: "stdout" | "stderr"; text: string })
  | undefined;

function getRenderCliReceipt() {
  if (!cachedRenderCliReceipt) {
    const req = createRequire(import.meta.url);
    const mod = req(
      import.meta.url.endsWith(".ts") ? "./cli/receipt-render-registry.ts" : "./cli/receipt-render-registry.js",
    ) as {
      renderCliReceipt: NonNullable<typeof cachedRenderCliReceipt>;
    };
    cachedRenderCliReceipt = mod.renderCliReceipt;
  }
  return cachedRenderCliReceipt;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  beginCliTiming();
  try {
    const exitCode = await runThinCli(argv);
    finishTimingWithoutChangingOutcome(argv, exitCode);
    return exitCode;
  } catch (error) {
    finishTimingWithoutChangingOutcome(argv, 1);
    throw error;
  }
}

async function runThinCli(argv: readonly string[]): Promise<number> {
  const command = firstCliCommand(argv),
    explainHelpOverlay = taskExplainHelpOverlay(argv);
  const feishuControl = command === "channel" && argv[firstCliCommandIndex(argv) + 1] === "feishu";
  if (argv.includes("--version") || argv.includes("-v") || command === "version")
    return await emitMeta("version", argv.includes("--json"));
  if (command === "capabilities") return await emitMeta("capabilities", argv.includes("--json"));
  if (
    (command === "restore" && !argv.includes("--drill") && !argv.includes("--help")) ||
    command === "events" ||
    (command === "migrate" &&
      ["ledger", "completion", "agent-declaration", "settings", "writer-epoch", "pg"].includes(
        argv[firstCliCommandIndex(argv) + 1] ?? "",
      ))
  ) {
    return (await loadControl()).runOfflineCommandLazy(argv, emit);
  }
  if (isRetiredEntityExplain(argv)) {
    emit(
      cliFailure(
        "entity explain",
        "unsupported_command",
        "Use ha explain task|person|squad for a catalog, or ha explain " +
          "task/<task-id>|person/<person-id>|squad/<squad-id> for an object evaluation.",
      ),
      argv.includes("--json"),
    );
    return 2;
  }
  if (explainHelpOverlay && !explainHelpOverlay.ok) {
    emit(
      cliFailure("entity-action-explain", explainHelpOverlay.code, explainHelpOverlay.nextAction),
      explainHelpOverlay.json,
    );
    return 2;
  }
  if (!feishuControl && explainHelpOverlay === undefined && (argv.length === 0 || argv.includes("--help"))) {
    const domain = helpDomain(argv);
    if (domain !== undefined && !declaredCommandDomains.includes(domain)) {
      emit(cliFailure("help", "unsupported_command", unsupportedCommandHint([domain])), argv.includes("--json"));
      return 2;
    }
    const rows = await taskCreateHelpCatalog(argv),
      // `ha task create --help` is where a create is decided; it names the open works the same
      // daemon route `ha work list` serves, so --work is chosen from facts before the write.
      works = await taskCreateHelpWorks(argv),
      helpRenderStartedAt = cliPhaseStart();
    const helpText =
      rows.length === 0 && works.length === 0 && domain === undefined
        ? renderThinHelp()
        : renderThinHelp(rows, domain, helpCommandPrefix(argv), works, argv.includes("--all"));
    console.log(
      domain === "channel"
        ? `${helpText}\n\n  ha channel feishu --help  Configure and manage the Feishu bridge lifecycle.`
        : helpText,
    );
    cliPhaseEnd("render", helpRenderStartedAt);
    return 0;
  }
  if (command === "proof") {
    try {
      return await (await loadControl()).runProofCommand(argv);
    } catch (error) {
      emit(cliFailure("proof", "invalid_field", cliErrorMessage(error)), argv.includes("--json"));
      return 1;
    }
  }
  if (argv.includes("--")) {
    const artifactExitCode = await (await loadControl()).runArtifactCommand(argv, emit, receiptExitCode);
    if (artifactExitCode !== undefined) return artifactExitCode;
  }
  if (
    command === "doctor" ||
    (command === "backup" && argv[firstCliCommandIndex(argv) + 1] === "retention") ||
    (command === "ledger" && argv[firstCliCommandIndex(argv) + 1] === "audit-verify") ||
    feishuControl ||
    command === "daemon" ||
    command === "gui" ||
    command === "fde" ||
    (command === "edge" &&
      (argv[firstCliCommandIndex(argv) + 1] === "upgrade" ||
        argv[firstCliCommandIndex(argv) + 1] === "auto-upgrade")) ||
    (command === "fleet" && argv[firstCliCommandIndex(argv) + 1] === "center")
  ) {
    const control = await loadControl();
    const resolved = await control.resolveCittyControlDomain(command);
    if (resolved === "doctor") return control.runDoctorCommand(argv, emit);
    if (resolved === "backup") return control.runBackupRetentionCommand(argv, emit);
    if (resolved === "ledger") return control.runLedgerAuditVerifyCommand(argv, emit);
    if (resolved === "channel") return control.runFeishuBridgeControl(argv, emit);
    if (resolved !== undefined) return control.runDaemonControl(argv, emit);
  }
  const parseStartedAt = cliPhaseStart(),
    parsed = parseThinCommand(explainHelpOverlay?.argv ?? argv);
  cliPhaseEnd("parse", parseStartedAt);
  if (!parsed.ok) {
    emit(cliFailure("parse", parsed.code, parsed.nextAction), parsed.json);
    return 2;
  }
  let typedCommand: ThinCommand;
  try {
    typedCommand = materializePacketStdin(parsed.command);
  } catch (error) {
    emit(
      cliFailure(
        parsed.command.action.kind,
        "invalid_field",
        `--json-input @- could not read stdin: ${cliErrorMessage(error)}`,
      ),
      parsed.command.json,
    );
    return 2;
  }
  // emit is inside the dispatch try by design, so a render throw still lands on the classified
  // failure path. The flag keeps that shape while stopping the catch from adding the dispatch
  // window a second time when the throw came from the renderer rather than the dispatcher.
  if (typedCommand.workWatch) return runWorkWatchCommand(typedCommand);
  const dispatchStartedAt = cliPhaseStart();
  let dispatchMeasured = false;
  let returnedReceipt: Record<string, unknown> | undefined;
  try {
    let receipt = await dispatchThinCommand(typedCommand);
    const kind = String(typedCommand.action.kind);
    if (kind === "fact-record" || kind === "task-create" || kind === "decision-propose") {
      receipt = await (await loadControl()).applyReceiptGuidanceLazy(receipt, typedCommand.action);
    }
    returnedReceipt = receipt;
    if (typedCommand.action.kind === "task-list")
      receipt = await (await loadControl()).presentTaskListLazy(receipt, typedCommand);
    dispatchMeasured = true;
    cliPhaseEnd("dispatch", dispatchStartedAt);
    if (typedCommand.id === "task-artifact-read" && typedCommand.artifactExportDir && receipt.ok === true) {
      await (await loadControl()).exportSubmissionArtifactsLazy(typedCommand.artifactExportDir, receipt.artifacts);
      if (!typedCommand.json) receipt = { ...receipt, exportedTo: typedCommand.artifactExportDir };
    }
    const renderStartedAt = cliPhaseStart();
    if (typedCommand.action.kind === "doc-show" && receipt.ok === true && typeof receipt.evidenceFile === "string") {
      await renderDocumentDescriptor(receipt, typedCommand);
    } else if (
      typedCommand.action.kind === "template-render" &&
      typedCommand.action.raw === true &&
      receipt.ok === true
    )
      process.stdout.write(rawTemplateBody(receipt));
    else if (typedCommand.action.kind === "doc-show" && typedCommand.action.raw === true && receipt.ok === true)
      process.stdout.write(rawDocumentBody(receipt));
    else emit(translateReceiptPathCoordinates(receipt), typedCommand.json, explainRequestRefs(typedCommand));
    cliPhaseEnd("render", renderStartedAt);
    return receiptExitCode(receipt);
  } catch (error) {
    if (!dispatchMeasured) cliPhaseEnd("dispatch", dispatchStartedAt);
    const timeoutCode = daemonResponseTimeoutCode(error),
      direct = cliDispatchFailureCode(error);
    const failure = cliDispatchError({ error, directCode: direct, timeoutCode, returnedReceipt });
    emit(cliFailure(parsed.command.action.kind, failure.code, failure.hint), parsed.command.json);
    return 1;
  }
}

async function runWorkWatchCommand(typedCommand: ThinCommand): Promise<number> {
  try {
    return await (await loadControl()).runWorkWatchCommand(typedCommand);
  } catch (error) {
    emit(cliFailure("work-watch", cliDispatchFailureCode(error) ?? "work_watch_failed", cliErrorMessage(error)), false);
    return 1;
  }
}

async function dispatchThinCommand(typedCommand: ThinCommand): Promise<Record<string, unknown>> {
  const runDaemon = (requested: ThinCommand) =>
    runCommandThroughDaemon(requested, (phase) => emit(phase, typedCommand.json), undefined, daemonRequestTimer);
  const kind = String(typedCommand.action.kind);
  if (
    kind === "agent-rollback" ||
    kind === "kb-import" ||
    kind === "ledger-audit-export" ||
    kind === "task-delivery-certificate"
  ) {
    const base = { rootDir: typedCommand.rootDir, ...(typedCommand.repoId ? { repoId: typedCommand.repoId } : {}) };
    const rare = await (await loadControl()).dispatchRareCommand(typedCommand, runDaemon, base);
    if (rare !== undefined) return rare;
  }
  if (
    kind === "task-submit" ||
    typedCommand.method.startsWith("repo.agentRuntime.") ||
    typedCommand.method.startsWith("repo.runtimeInstance.auth.")
  ) {
    const runtimeFacade = await (await loadControl()).dispatchRuntimeFacadeLazy(typedCommand);
    if (runtimeFacade !== undefined) return runtimeFacade;
  }
  return runDaemon(typedCommand);
}

function finishTimingWithoutChangingOutcome(argv: readonly string[], exitCode: number): void {
  try {
    finishCliTiming(argv, exitCode);
  } catch (error) {
    // Instrumentation must never replace the command's receipt or exit outcome: a failed stderr
    // write is an observability failure, not a command failure.
    consumeKnownError(error);
  }
}

export function materializePacketStdin(
  command: ThinCommand,
  readStdin: () => string = () => readFileSync(0, "utf8"),
): ThinCommand {
  if (command.action.jsonInput !== "@-") return command;
  return {
    ...command,
    action: { ...command.action, jsonInput: readStdin() },
  };
}

export function emit(receipt: Record<string, unknown>, json: boolean, explainRefs?: readonly string[]): void {
  if (json) console.log(JSON.stringify(receipt));
  else {
    const rendered = getRenderCliReceipt()(receipt, explainRefs);
    const versionUpgrade =
      receipt.code === "edge_upgrade_required" || receipt.code === "protocol_version_unsupported"
        ? "\nUpgrade the edge node with ha edge upgrade before retrying."
        : "";
    console[rendered.stream === "stderr" ? "error" : "log"](`${rendered.text}${versionUpgrade}`);
  }
}

async function renderDocumentDescriptor(receipt: Record<string, unknown>, command: ThinCommand): Promise<void> {
  if (command.json) {
    emit(receipt, true, explainRequestRefs(command));
    return;
  }
  const raw = command.action.raw === true;
  await streamDocumentFile(receipt, raw);
}

// Failure subjects for invalid refs carry ref: null by contract, so the renderer needs the refs the
// user actually typed, positionally aligned with the subjects the daemon returned.
function explainRequestRefs(command: ThinCommand): readonly string[] | undefined {
  if (command.action.kind !== "entity-action-explain") return undefined;
  const refs: unknown = command.action.refs;
  return Array.isArray(refs) && refs.every((ref) => typeof ref === "string") ? refs : undefined;
}

export function receiptExitCode(receipt: Record<string, unknown>): number {
  if (receipt.command === "edge-join" && receipt.state !== "synced") return 1;
  if (Number.isInteger(receipt.exitCode)) return Number(receipt.exitCode);
  if (receipt.ok === true) return 0;
  // Explanation sets are read receipts without an ok flag; their schema-validated mode "failure"
  // means at least one subject failed, which the JSON door must report through the exit code too.
  if (receipt.schema === "entity-action-explanation/v1") return receipt.mode === "failure" ? 1 : 0;
  return receipt.code === "missing_field" ? 2 : 1;
}

export function rawTemplateBody(receipt: Record<string, unknown>): string {
  if (receipt.ok !== true || typeof receipt.evidence !== "string")
    throw new TypeError("Raw template rendering requires a successful template receipt.");
  const rendered: unknown = JSON.parse(receipt.evidence);
  if (typeof rendered !== "object" || rendered === null || !("body" in rendered) || typeof rendered.body !== "string")
    throw new TypeError("Template receipt is missing its rendered body.");
  return rendered.body;
}

// doc-show --raw: evidence is the projected document body itself; it is written
// verbatim (no receipt decoration) so its sha256 matches the file on disk.
export function rawDocumentBody(receipt: Record<string, unknown>): string | Uint8Array {
  if (receipt.ok !== true || typeof receipt.evidence !== "string")
    throw new TypeError("Raw document output requires a successful doc-show receipt.");
  return receipt.evidenceEncoding === "base64" ? Buffer.from(receipt.evidence, "base64") : receipt.evidence;
}

/** Stream an edge-owned sealed document without materializing the full receipt in the CLI. */
async function streamDocumentFile(receipt: Record<string, unknown>, raw: boolean): Promise<void> {
  const file = String(receipt.evidenceFile),
    encoding = receipt.evidenceContentEncoding;
  if (encoding !== "utf8" && encoding !== "base64")
    throw new TypeError("Fleet document descriptor has an invalid content encoding.");
  let carry = Buffer.alloc(0);
  let completed = false;
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 64 * 1024 })) {
      const bytes = Buffer.concat([carry, Buffer.from(chunk)]);
      if (encoding === "utf8") {
        if (!process.stdout.write(bytes)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
        continue;
      }
      const complete = bytes.byteLength - (bytes.byteLength % 3);
      carry = bytes.subarray(complete);
      if (complete > 0) {
        const encoded = bytes.subarray(0, complete).toString("base64");
        if (!process.stdout.write(encoded)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
      }
    }
    if (encoding === "base64" && carry.byteLength > 0) process.stdout.write(carry.toString("base64"));
    if (!raw) process.stdout.write("\n");
    completed = true;
  } finally {
    if (completed) cleanupConsumedDocumentDescriptor(file);
  }
}

function cleanupConsumedDocumentDescriptor(file: string): void {
  const metadata = file.endsWith(".sealed") ? `${file.slice(0, -".sealed".length)}.json` : `${file}.json`;
  for (const candidate of [file, metadata]) {
    try {
      /* @gate-identity state-store/document.fleet-read */ unlinkSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

function isCliEntrypoint(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return invoked.endsWith("packages/cli/src/index.ts");
  }
}
if (isCliEntrypoint()) process.exitCode = await main();
