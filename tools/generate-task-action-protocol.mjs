#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { normalizeProjectionLineEndings } from "./generate-daemon-status-vocabulary.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { format } from "prettier";
import prettierConfig from "../prettier.config.mjs";
import { getEntityKindContract } from "../packages/kernel/src/index.ts";
import { SETTINGS_DECLARATION_RUNTIME, SETTINGS_FIELD_GROUPS } from "../packages/kernel/src/domain/settings.ts";

const target = path.resolve(import.meta.dirname, "../packages/preset/src/task-action-projection.generated.ts"),
  createTarget = path.resolve(import.meta.dirname, "../packages/preset/src/task-create-projection.generated.ts"),
  settingsTarget = path.resolve(import.meta.dirname, "../packages/preset/src/settings-field-projection.generated.ts");

function projectField(field) {
  if (!field.type) throw new Error(`Task Action ${field.field} field type is missing.`);
  const jsonSchema = field.cli?.jsonSchema,
    jsonEnums =
      jsonSchema &&
      Object.fromEntries(
        jsonSchema.fields.flatMap((nested) =>
          nested.value?.kind === "string" && nested.value.enumRef ? [[nested.field, nested.value.enumRef]] : [],
        ),
      );
  return {
    field: field.field,
    type: field.type,
    required: field.required,
    ...(field.wire?.maxLength === undefined ? {} : { wire: { maxLength: field.wire.maxLength } }),
    ...(field.enum ? { enum: field.enum } : {}),
    ...(field.regex ? { regex: field.regex } : {}),
    ...(field.cli
      ? {
          cli: {
            ...Object.fromEntries(Object.entries(field.cli).filter(([key]) => key !== "jsonSchema" && key !== "error")),
            error: field.cli.error.code,
            ...(jsonSchema
              ? {
                  jsonFields: jsonSchema.fields.filter(({ required }) => required).map(({ field }) => field),
                  jsonAllowedFields: jsonSchema.fields.map(({ field }) => field),
                  ...(jsonEnums && Object.keys(jsonEnums).length ? { jsonEnums } : {}),
                }
              : {}),
          },
        }
      : {}),
  };
}

export function projectTaskActions() {
  const descriptors = (getEntityKindContract("task")?.actionCatalog?.actions ?? []).filter(
      ({ execution }) => execution?.lifecycle,
    ),
    actions = descriptors.map(({ id, input, explain, execution }) => ({
      id,
      input: {
        schema: "entity-action-input/v1",
        fields: input.fields.map(projectField),
        exactlyOneOf: input.exactlyOneOf,
      },
      explain,
      execution: {
        ingress: execution.ingress,
        topology: execution.topology,
        remoteEdgeAdmission: execution.remoteEdgeAdmission,
        lifecycle: {
          transitionId: execution.lifecycle.transitionId,
          commandType: execution.lifecycle.commandType,
          targetIdField: execution.lifecycle.targetIdField,
          coordination: execution.lifecycle.coordination,
        },
      },
    }));
  // Assignment is a generic Relation Action. The Task lifecycle projection therefore contains
  // create plus the nine remaining lifecycle transitions; task/assign and task/unassign are
  // projected by the shared entity Action catalog instead of this Task-only protocol.
  if (actions.length !== 10 || actions.some(({ execution }) => !execution.topology))
    throw new Error("Task Action protocol projection requires create and nine lifecycle descriptors.");
  const create = descriptors.find(({ id }) => id === "create"),
    start = descriptors.find(({ id }) => id === "start");
  if (!create || !start) throw new Error("Task create/start descriptors are missing.");
  return {
    writeReceiptFields: start.result.fields.map(({ field }) => field),
    taskCreateResultFields: create.result.fields.map(({ field }) => field),
    actions,
  };
}

export function projectSettingsFields() {
  const update = getEntityKindContract("settings")?.actionCatalog?.actions.find(({ id }) => id === "update");
  if (!update) throw new Error("Settings update descriptor is missing.");
  return {
    groups: SETTINGS_FIELD_GROUPS,
    actionInputs: update.input.fields.map(({ field, description, type, required, enum: values }) => ({
      field,
      ...(description ? { description } : {}),
      type,
      required,
      ...(values ? { enum: values } : {}),
    })),
    cliInputs: SETTINGS_DECLARATION_RUNTIME.cliInputFields,
  };
}

function inlineJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(inlineJson).join(", ")}]`;
  return `{ ${Object.entries(value)
    .map(([key, item]) => `${JSON.stringify(key)}: ${inlineJson(item)}`)
    .join(", ")} }`;
}

function readableJson(value, depth = 0) {
  const indentation = "  ".repeat(depth),
    inline = inlineJson(value);
  if (typeof value === "string" && indentation.length + inline.length > 120) {
    const chunks = [];
    let chunk = "";
    for (const character of value) {
      if (JSON.stringify(`${chunk}${character}`).length > 88 && chunk) {
        chunks.push(chunk);
        chunk = character;
      } else {
        chunk += character;
      }
    }
    if (chunk) chunks.push(chunk);
    const childIndentation = "  ".repeat(depth + 1);
    return `(${chunks.map((part) => `${childIndentation}${JSON.stringify(part)}`).join(" +\n")}\n${indentation})`;
  }
  if (value === null || typeof value !== "object" || indentation.length + inline.length <= 120) return inline;
  const childIndentation = "  ".repeat(depth + 1);
  if (Array.isArray(value))
    return `[\n${value
      .map((item) => `${childIndentation}${readableJson(item, depth + 1)}`)
      .join(",\n")}\n${indentation}]`;
  const entries = Object.entries(value).map(([key, item]) => {
      const prefix = `${JSON.stringify(key)}:`,
        rendered = readableJson(item, depth + 1),
        firstLine = `${childIndentation}${prefix} ${rendered.split("\n", 1)[0]}`;
      if (firstLine.length <= 120) return `${prefix} ${rendered}`;
      const nestedIndentation = "  ".repeat(depth + 2),
        nested = readableJson(item, depth + 2);
      return `${prefix}\n${nestedIndentation}${nested}`;
    }),
    groups = [];
  let current = "";
  for (const entry of entries) {
    const candidate = current ? `${current}, ${entry}` : `${childIndentation}${entry}`;
    if (!entry.includes("\n") && candidate.length <= 120) {
      current = candidate;
      continue;
    }
    if (current) groups.push(current);
    current = "";
    groups.push(`${childIndentation}${entry}`);
  }
  if (current) groups.push(current);
  return `{\n${groups.join(",\n")}\n${indentation}}`;
}

async function renderProjection(typeName, constName, value, extraDeclarations = [], extraTypeNames = []) {
  return format(
    [
      "// Generated by tools/generate-task-action-protocol.mjs. Do not edit.",
      `import type { ${[typeName, ...extraTypeNames].join(", ")} } from "./preset-command-contract-support.ts";`,
      `export const ${constName} = ${readableJson(value)} as const satisfies ${typeName};`,
      ...extraDeclarations,
    ].join("\n"),
    { ...prettierConfig, parser: "typescript" },
  );
}

/** Lifecycle Task Actions and the write receipt they share. */
export async function renderTaskActionProtocolProjection() {
  const { writeReceiptFields, actions } = projectTaskActions();
  return renderProjection(
    "GeneratedTaskActionProtocolProjection",
    "taskActionDescriptorProjection",
    {
      writeReceiptFields,
      actions: actions.filter(({ id }) => id !== "create"),
    },
    [],
  );
}

/** Repository Settings field protocol: the settings half of the Task Action transport projection. */
export async function renderSettingsFieldProtocolProjection() {
  return renderProjection(
    "GeneratedSettingsFieldProtocolProjection",
    "settingsFieldProtocolProjection",
    projectSettingsFields(),
  );
}

/** Task creation input and its result fields. */
export async function renderTaskCreateProjection() {
  const { taskCreateResultFields, actions } = projectTaskActions();
  return renderProjection("GeneratedTaskCreateProjection", "taskCreateDescriptorProjection", {
    taskCreateResultFields,
    action: actions.find(({ id }) => id === "create"),
  });
}

export async function generateTaskActionProtocolProjection(check = false) {
  for (const [file, expected] of [
    [target, await renderTaskActionProtocolProjection()],
    [createTarget, await renderTaskCreateProjection()],
    [settingsTarget, await renderSettingsFieldProtocolProjection()],
  ]) {
    if (!check) {
      writeFileSync(file, expected);
      continue;
    }
    // A Windows-style checkout rewrites the committed file to CRLF; freshness is about content.
    if (normalizeProjectionLineEndings(readFileSync(file, "utf8")) !== normalizeProjectionLineEndings(expected))
      throw new Error("Task Action protocol projection is stale; run its generator.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await generateTaskActionProtocolProjection(process.argv.includes("--check"));
