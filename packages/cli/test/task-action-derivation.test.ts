// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { getEntityKindContract } from "@harness-anything/kernel";
import {
  derivedTaskActionProtocolCommands,
  generatedTaskActionProtocolDeclarations,
  reviewJsonFields,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-commands-task";
import { validateDaemonRpcCall } from "@harness-anything/daemon/internal/protocol/daemon-protocol-rpc-validation";
import { workspacePathFormat } from "@harness-anything/preset/internal/preset-command-contract";
import { parseThinCommand } from "../src/cli/thin-command.ts";

test("daemon lifecycle command inputs and thin CLI parameters are projections of Task Actions", () => {
  const actions = (getEntityKindContract("task")?.actionCatalog?.actions ?? []).filter(
    (action) => action.execution?.lifecycle !== undefined && action.id !== "create",
  );
  assert.deepEqual(
    generatedTaskActionProtocolDeclarations.map(({ id }) => id),
    actions.map(({ id }) => id),
    "daemon projection must cover every executable Kernel Task Action",
  );
  assert.deepEqual(
    derivedTaskActionProtocolCommands.map(({ id }) => id),
    actions.map(({ execution }) => execution?.ingress),
  );
  assert.equal(
    derivedTaskActionProtocolCommands.find(({ id }) => id === "task-review-consent")?.internal,
    true,
    "consent remains an internal lifecycle protocol action",
  );
  for (const action of actions) {
    if (action.execution?.ingress === "task-review-consent") continue;
    const command = derivedTaskActionProtocolCommands.find(({ id }) => id === action.execution?.ingress);
    assert.ok(command, action.id);
    assert.deepEqual(
      command.inputs,
      action.input.fields.flatMap((field) =>
        field.cli
          ? [
              {
                ...Object.fromEntries(Object.entries(field.cli).filter(([key]) => key !== "jsonSchema")),
                field: field.field,
                required: field.required,
                ...(field.enum ? { enum: field.enum } : {}),
                ...(field.regex ? { regex: field.regex } : {}),
                // The coordinate is CLI-boundary metadata: a file field carries its codec,
                // every other value field states that it is not a path, and booleans carry no value.
                ...(field.cli.kind === "boolean"
                  ? {}
                  : field.field === "fromFile"
                    ? { pathKind: "workspace-file", zeroHit: "not-a-selection" }
                    : { pathKind: "non-path" }),
                ...(field.field === "fromFile" ? { format: workspacePathFormat } : {}),
                ...(field.cli.jsonSchema
                  ? {
                      jsonFields: field.cli.jsonSchema.fields
                        .filter(({ required }) => required)
                        .map(({ field }) => field),
                      jsonAllowedFields: field.cli.jsonSchema.fields.map(({ field }) => field),
                      ...(field.cli.jsonSchema.fields.some(
                        (nested) => nested.value?.kind === "string" && nested.value.enumRef,
                      )
                        ? {
                            jsonEnums: Object.fromEntries(
                              field.cli.jsonSchema.fields.flatMap((nested) =>
                                nested.value?.kind === "string" && nested.value.enumRef
                                  ? [[nested.field, nested.value.enumRef]]
                                  : [],
                              ),
                            ),
                          }
                        : {}),
                    }
                  : {}),
              },
            ]
          : [],
      ),
      action.id,
    );
  }
  const packetFields = (id: "submit" | "review") =>
    generatedTaskActionProtocolDeclarations
      .find((action) => action.id === id)
      ?.input.fields.find((field) => field.field === "fromFile")?.cli?.jsonFields;
  assert.equal(packetFields("submit"), undefined);
  assert.deepEqual(reviewJsonFields, packetFields("review"));
  const complete = parseThinCommand([
    "task",
    "complete",
    "task_contract",
    "--fact-holds",
    "F-ABCDEFGH:Still holds",
    "--consent",
    "--reviewer",
    "closeout-reviewer",
  ]);
  assert.equal(complete.ok, true, JSON.stringify(complete));
  if (complete.ok) {
    assert.equal(complete.command.action.commandType, "CompleteTask");
    assert.equal(Object.hasOwn(complete.command.action, "paths"), false);
    assert.equal(complete.command.action.consent, true);
    assert.equal(complete.command.action.reviewer, "closeout-reviewer");
    assert.deepEqual(complete.command.action.factHolds, [{ factRef: "fact/F-ABCDEFGH", rationale: "Still holds" }]);
  }
  assert.equal(parseThinCommand(["task", "submit", "task_contract"]).ok, true);
  const amended = parseThinCommand(["task", "submit", "task_contract", "--execution-id", "execution-1", "--amend"]);
  assert.equal(amended.ok, true, JSON.stringify(amended));
  if (amended.ok) assert.equal(amended.command.action.amend, true);
});

test("repo.task.run validator consumes the same closed Task Action input", () => {
  const call = (action: Readonly<Record<string, unknown>>) =>
    validateDaemonRpcCall({
      method: "repo.task.run",
      params: { repo: { repoId: "canonical" }, payload: { action } },
    });
  assert.match(
    call({ kind: "task-submit", taskId: "task_contract", fromFile: "submission.json" }).join("\n"),
    /fromFile/u,
  );
  assert.deepEqual(
    call({
      kind: "task-submit",
      taskId: "task_contract",
      executionId: "execution-1",
      amend: true,
    }),
    [],
  );
  assert.deepEqual(call({ kind: "task-submit", taskId: "task_contract" }), []);
  assert.match(
    call({ kind: "task-start", taskId: "task_contract", expectedVersion: "4" }).join("\n"),
    /expectedVersion must be number/u,
  );
  assert.match(call({ kind: "task-complete", taskId: "task_contract", shadow: true }).join("\n"), /shadow/u);
});

test("artifact coordinate metadata is declared on the repo.task.run envelope, not the closed action", () => {
  const action = {
    kind: "task-artifact-add",
    taskId: "task_contract",
    source: "evidence.txt",
    destination: "evidence/result.txt",
  };
  assert.deepEqual(
    validateDaemonRpcCall({
      method: "repo.task.run",
      params: { repo: { repoId: "canonical" }, payload: { action, pathCoordinate: "workspace" } },
    }),
    [],
  );
  assert.match(
    validateDaemonRpcCall({
      method: "repo.task.run",
      params: {
        repo: { repoId: "canonical" },
        payload: { action: { ...action, pathCoordinate: "workspace" } },
      },
    }).join("\n"),
    /action\.pathCoordinate.*not declared/u,
  );
  assert.match(
    validateDaemonRpcCall({
      method: "repo.task.run",
      params: {
        repo: { repoId: "canonical" },
        payload: { action: { kind: "task-submit", taskId: "task_contract" }, pathCoordinate: "workspace" },
      },
    }).join("\n"),
    /pathCoordinate is only declared for task-artifact-add/u,
  );
});

test("removed submit JSON and complete evidence forms are rejected", () => {
  for (const [verb, flag] of [
    ["submit", "--from-file"],
    ["submit", "--json-input"],
    ["complete", "--ci"],
    ["complete", "--path"],
  ]) {
    const result = parseThinCommand(["task", verb!, "task_contract", flag!, "legacy-input"]);
    assert.equal(result.ok, false, `${verb} ${flag}`);
  }
});
