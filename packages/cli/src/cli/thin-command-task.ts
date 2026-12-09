import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, nonEmpty, readFlags, rejected } from "./thin-command-flags.ts";
import { parseProjected } from "./thin-command-projection.ts";
import { parseContractMigrate, parseTaskArchive, parseTaskDelete } from "./thin-command-task-admin.ts";
import { parseProgress, parseTaskAttest } from "./thin-command-task-evidence.ts";
import { parseAmend, parseSupersede, parseTaskRelocation } from "./thin-command-task-relations.ts";
import { parseRematerialize } from "./thin-command-rematerialize.ts";
import { renderCliGuidance } from "./guidance-plane.ts";
import type { ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";
import { parseTaskList } from "./task-list-presentation.ts";

export function parseTask(
  id: string,
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const verb = args[1],
    delegated: Partial<Record<string, () => ThinParseResult>> = {
      "task-list": () => parseTaskList(args.slice(2), rootDir, repoId, json, inputs),
      "task-contract-migrate": () => parseContractMigrate(args, rootDir, repoId, json, inputs),
      "task-delete": () => parseTaskDelete(args, rootDir, repoId, json, inputs),
      "task-archive": () => parseTaskArchive(args, rootDir, repoId, json, inputs),
      "task-dispatch-review": () => parseTaskDispatchReview(args, rootDir, repoId, json, inputs),
      "task-attest": () => parseTaskAttest(args, rootDir, repoId, json, inputs),
      "task-rematerialize": () => parseRematerialize(id, "taskId", args, rootDir, repoId, json, inputs),
      "task-rename": () => parseTaskRelocation("task-rename", args, rootDir, repoId, json, inputs),
      "task-move": () => parseTaskRelocation("task-move", args, rootDir, repoId, json, inputs),
      "task-show": () => parseTaskShow(args, rootDir, repoId, json, inputs),
    },
    delegatedParse = delegated[id]?.();
  if (delegatedParse !== undefined) return delegatedParse;
  if (id === "task-progress-append") return parseProgress(rootDir, repoId, json, args, inputs);
  if (id === "task-artifact-add") return parseTaskArtifactAdd(args, rootDir, repoId, json, inputs);
  if (id === "task-artifact-read") return parseTaskArtifactRead(args, rootDir, repoId, json, inputs);
  if (id === "task-escalate") return parseTaskEscalate(args, rootDir, repoId, json, inputs, false);
  if (id === "task-escalation-resolve") return parseTaskEscalate(args, rootDir, repoId, json, inputs, true);
  if (id === "task-pr-status" || id === "task-pr-rerun-failed" || id === "task-pr-update-branch") {
    const subVerb = args[2];
    const targetTaskId = args[3];
    if (!nonEmpty(targetTaskId))
      return rejected("missing_field", `Run ha task pr ${subVerb ?? "<action>"} <task-id>.`, json);
    return parseProjected(
      id,
      args.slice(4),
      rootDir,
      repoId,
      json,
      inputs,
      { taskId: targetTaskId },
      {},
      id === "task-pr-status" ? "repo.task.read" : "repo.task.run",
    );
  }
  const taskId = args[2];
  if (!nonEmpty(taskId)) return rejected("missing_field", `Run ha task ${verb ?? "<verb>"} <task-id>.`, json);
  if (id === "task-witness-run") {
    const flags = readFlags(id, args.slice(3), inputs);
    return flags.ok
      ? accepted(
          rootDir,
          repoId,
          json,
          {
            kind: id,
            taskId,
            executionId: flags.one.get("--execution-id"),
            gateId: flags.one.get("--gate"),
          },
          "repo.task.witness.run",
        )
      : rejected(flags.code, flags.nextAction, json);
  }
  if (id === "task-push") return parseTaskPush(args, rootDir, repoId, json, inputs);
  if (
    id === "task-assign" ||
    id === "task-unassign" ||
    id === "task-witness-claim" ||
    id === "task-witness-settle" ||
    id === "task-witness-revoke" ||
    id === "task-witness-rerun" ||
    id === "task-start" ||
    id === "task-submit" ||
    id === "task-review-execution" ||
    id === "task-respond-review" ||
    id === "task-rework" ||
    id === "task-transfer-owner" ||
    id === "task-complete" ||
    id === "task-release" ||
    id === "task-reopen" ||
    id === "task-read-set" ||
    id === "task-delivery-certificate" ||
    id === "task-review" ||
    id === "task-land"
  ) {
    return parseProjected(id, args.slice(3), rootDir, repoId, json, inputs, {
      taskId,
    });
  }
  if (id === "task-transition") {
    const status = args[3];
    return nonEmpty(status)
      ? parseProjected(id, args.slice(4), rootDir, repoId, json, inputs, { taskId, status })
      : rejected("missing_field", `Run ha task transition ${taskId} <status>.`, json);
  }
  if (id === "task-amend") return parseAmend(args, taskId, rootDir, repoId, json, inputs);
  if (id === "task-pin" || id === "task-unpin")
    return accepted(rootDir, repoId, json, {
      kind: id === "task-pin" ? "entity-pin" : "entity-unpin",
      entityRef: `task/${taskId}`,
    });
  if (id === "task-supersede") return parseSupersede(args, taskId, rootDir, repoId, json, inputs);
  if (id === "task-annotate") {
    const f = readFlags(id, args.slice(3), inputs);
    return f.ok
      ? accepted(rootDir, repoId, json, {
          kind: id,
          taskId,
          executionId: f.one.get("--execution-id"),
          note: f.one.get("--note"),
          ...(f.one.get("--kind") ? { annotationKind: f.one.get("--kind") } : {}),
        })
      : rejected(f.code, f.nextAction, json);
  }
  if (id === "task-declare-executor") {
    const f = readFlags(id, args.slice(3), inputs),
      executionId = f.ok ? f.one.get("--execution-id") : undefined;
    return f.ok
      ? accepted(rootDir, repoId, json, {
          kind: id,
          taskId,
          ...(executionId ? { executionId } : {}),
          ...(f.one.get("--agent") ? { agent: f.one.get("--agent") } : {}),
          reason: f.one.get("--reason"),
        })
      : rejected(f.code, f.nextAction, json);
  }
  return rejected(
    "unsupported_command",
    renderCliGuidance("run-help", { helpCommand: inputs.get(id)!.helpCommand }),
    json,
  );
}

function parseTaskEscalate(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
  resolve: boolean,
): ThinParseResult {
  const taskId = resolve && args[2] === "resolve" ? args[3] : args[2],
    flagStart = resolve && args[2] === "resolve" ? 4 : 3;
  if (!nonEmpty(taskId))
    return rejected("missing_field", `Run ha task ${resolve ? "escalation resolve" : "escalate"} <task-id>.`, json);
  const flags = readFlags(resolve ? "task-escalation-resolve" : "task-escalate", args.slice(flagStart), inputs);
  if (!flags.ok) return rejected(flags.code, flags.nextAction, json);
  if (resolve) {
    const dispatchId = flags.one.get("--dispatch-id"),
      answer = flags.one.get("--answer");
    return accepted(rootDir, repoId, json, {
      kind: "task-escalation-resolve",
      taskId,
      dispatchId,
      answer,
    });
  }
  const question = flags.one.get("--question");
  return accepted(rootDir, repoId, json, {
    kind: "task-escalate",
    taskId,
    question,
    ...(flags.many.get("--option")?.length ? { options: flags.many.get("--option") } : {}),
    ...(flags.one.get("--recommend") ? { recommendation: flags.one.get("--recommend") } : {}),
    ...(flags.one.get("--reason") ? { reason: flags.one.get("--reason") } : {}),
  });
}

function parseTaskPush(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const taskId = args[2];
  if (!nonEmpty(taskId)) return rejected("missing_field", "Run ha task push <task-id>.", json);
  const flags = readFlags("task-push", args.slice(3), inputs);
  if (!flags.ok) return rejected(flags.code, flags.nextAction, json);
  const bodyFile = flags.one.get("--body-file");
  return accepted(rootDir, repoId, json, {
    kind: "task-push",
    taskId,
    ...(bodyFile === undefined ? {} : { bodyFile }),
  });
}

function parseTaskShow(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const positional = args[2]?.startsWith("--") ? undefined : args[2],
    f = readFlags("task-show", args.slice(positional ? 3 : 2), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const flagged = f.one.get("--id");
  if (positional && flagged)
    return rejected("duplicate_field", "Use either ha task show <task-id> or --id <task-id>, not both.", json);
  return nonEmpty(positional ?? flagged)
    ? accepted(rootDir, repoId, json, {
        kind: "task-show",
        verb: args[1],
        taskId: positional ?? flagged,
      })
    : rejected("missing_field", "Run ha task show <task-id>.", json);
}

function parseTaskArtifactRead(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const taskId = args[3];
  if (!nonEmpty(taskId)) return rejected("missing_field", "Run ha task artifact read <task-id>.", json);
  const parsed = parseProjected("task-artifact-read", args.slice(4), rootDir, repoId, json, inputs, { taskId });
  if (!parsed.ok) return parsed;
  const { out: exportDir, ...action } = parsed.command.action;
  return {
    ...parsed,
    command: {
      ...parsed.command,
      action,
      ...(typeof exportDir === "string" && exportDir.length > 0 ? { artifactExportDir: exportDir } : {}),
    },
  };
}

function parseTaskArtifactAdd(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const taskId = args[3],
    parsed = nonEmpty(taskId)
      ? parseProjected("task-artifact-add", args.slice(4), rootDir, repoId, json, inputs, { taskId })
      : rejected("missing_field", "Run ha task artifact add <task-id>.", json);
  if (!parsed.ok) return parsed;
  if (parsed.command.action.run === true)
    return rejected("missing_field", "--run requires -- <command> [args...]. See ha task artifact add --help.", json);
  if (parsed.command.action.destination === undefined)
    return rejected("missing_field", "--destination is required with --source. See ha task artifact add --help.", json);
  // Artifact receipts name ledger documents, but the command is still a caller-facing CLI route.
  // Keep the coordinate marker on the CLI transport envelope; the closed Task Action carries only
  // its declared fields and can therefore pass repo.task.run validation unchanged.
  return {
    ...parsed,
    command: { ...parsed.command, pathCoordinate: "task-artifact" },
  };
}

function parseTaskDispatchReview(
  args: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
): ThinParseResult {
  const positional = args[2]?.startsWith("--") ? undefined : args[2],
    f = readFlags("task-dispatch-review", args.slice(positional ? 3 : 2), inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const taskIds = [...(nonEmpty(positional) ? [positional] : []), ...(f.many.get("--task") ?? [])];
  if (taskIds.length === 0)
    return rejected("missing_field", "Run ha task dispatch-review <task-id> or --task <task-id>.", json);
  return accepted(rootDir, repoId, json, {
    kind: "task-dispatch-review",
    taskIds,
    ...(f.one.get("--agent") ? { agentId: f.one.get("--agent") } : {}),
    ...(f.one.get("--to") ? { targetNodeId: f.one.get("--to") } : {}),
    ...(f.one.get("--execution-id") ? { executionId: f.one.get("--execution-id") } : {}),
    ...(f.one.get("--instance") ? { runtimeInstanceId: f.one.get("--instance") } : {}),
    ...(f.one.get("--model") ? { model: f.one.get("--model") } : {}),
    ...(f.one.get("--effort") ? { effort: f.one.get("--effort") } : {}),
    ...(f.booleans.has("--fast") ? { fast: true } : {}),
  });
}
