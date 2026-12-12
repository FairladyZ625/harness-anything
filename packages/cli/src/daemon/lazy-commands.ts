import { cliFailure } from "../cli-meta.ts";
import type { ThinCommand } from "../cli/thin-command-types.ts";

export async function runProofCommand(argv: readonly string[]): Promise<number> {
  return (await import("../cli/proof-command.ts")).runProofCommand(argv);
}

export async function runDoctorCommand(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean) => void,
): Promise<number> {
  const { doctorInvocation, renderDoctorReport, runDoctor, runDoctorStorage } = await import(
    "../cli/thin-command-doctor.ts"
  );
  const { runDoctorHealth } = await import("../cli/thin-command-doctor-health.ts");
  const invocation = doctorInvocation(argv);
  if (!invocation.ok) {
    emit(cliFailure("doctor", "invalid_field", invocation.reason), argv.includes("--json"));
    return 2;
  }
  if (invocation.mode === "commands") return renderDoctorReport(runDoctor(invocation.rootDir), argv.includes("--json"));
  if (invocation.mode === "storage") return runDoctorStorage(invocation.rootDir, argv.includes("--json"));
  return runDoctorHealth(argv, emit);
}

export async function runBackupRetentionCommand(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean) => void,
): Promise<number> {
  const { parseBackupRetentionInvocation, runBackupRetention } = await import(
    "../cli/thin-command-backup-retention.ts"
  );
  const invocation = parseBackupRetentionInvocation(argv);
  if (typeof invocation === "string") {
    emit(cliFailure("backup retention", "invalid_field", invocation), argv.includes("--json"));
    return 2;
  }
  return runBackupRetention(invocation);
}

export async function runLedgerAuditVerifyCommand(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean) => void,
): Promise<number> {
  return (await import("../cli-audit-commands.ts")).runLedgerAuditVerify(argv, emit);
}

export async function runArtifactCommand(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean, refs?: readonly string[]) => void,
  receiptExitCode: (receipt: Record<string, unknown>) => number,
): Promise<number | undefined> {
  const { parseTaskArtifactRunInvocation, runTaskArtifactCommand } = await import("../cli-task-artifact-run.ts");
  const invocation = parseTaskArtifactRunInvocation(argv);
  if (!invocation) return undefined;
  const receipt = await runTaskArtifactCommand(invocation);
  emit(receipt, invocation.json);
  return receiptExitCode(receipt);
}

export async function runWorkWatchCommand(command: ThinCommand): Promise<number> {
  return (await import("../cli-work-watch.ts")).runWorkWatch(command);
}

export async function dispatchRareCommand(
  command: ThinCommand,
  runDaemon: (requested: ThinCommand) => Promise<Record<string, unknown>>,
  base: Pick<ThinCommand, "rootDir" | "repoId">,
): Promise<Record<string, unknown> | undefined> {
  const requestJson = async (requested: ThinCommand) =>
    (await runDaemon(requested)) as import("@harness-anything/daemon/internal/protocol/json-rpc-types").JsonObject;
  if (command.action.kind === "agent-rollback") {
    const { parseAgentRollbackCommand, runAgentRollback } = await import("../cli-agent-rollback.ts");
    return runAgentRollback(parseAgentRollbackCommand(command), requestJson, base);
  }
  if (command.action.kind === "kb-import") {
    const { parseKbImportCommand, runKbImport } = await import("../cli-kb-import.ts");
    return runKbImport(parseKbImportCommand(command), requestJson, base);
  }
  if (command.action.kind === "ledger-audit-export")
    return (await import("../cli-audit-commands.ts")).runLedgerAuditExport(command, runDaemon);
  if (command.action.kind === "task-delivery-certificate")
    return (await import("../cli-audit-commands.ts")).runTaskDeliveryCertificate(command, runDaemon);
  return undefined;
}
