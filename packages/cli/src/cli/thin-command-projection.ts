import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { accepted, readFlags, rejectInput, rejected } from "./thin-command-flags.ts";
import type { ThinCliInputDirectory, ThinParseResult } from "./thin-command-types.ts";

export const projectedAliases: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  "relation-list": { "--type": "relationType" },
  "task-review": { "--reviewer": "reviewerId" },
  "fact-show": { "--id": "factId" },
  "decision-accept": {
    "--rationale": "rationale",
    "--judgment-only": "judgmentOnlyRationale",
  },
  "decision-reject": { "--rationale": "reason" },
  "decision-defer": { "--rationale": "reason" },
  "distill-candidate": { "--task": "taskId", "--input": "inputPath", "--entity": "entityRef" },
  "distill-promote": {
    "--task": "taskId",
    "--candidate": "candidatePath",
    "--claim": "statement",
    "--id": "factId",
    "--memory-tag": "memoryTags",
    "--observed-at": "observedAt",
  },
  "decision-reckon": { "--task": "taskId" },
});

export function projectedField(commandId: string, name: string): string {
  return (
    projectedAliases[commandId]?.[name] ??
    name.slice(2).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase())
  );
}

export function projectFlags(
  commandId: string,
  flags: Extract<ReturnType<typeof readFlags>, { readonly ok: true }>,
  inputs?: ThinCliInputDirectory,
): Readonly<Record<string, unknown>> {
  const projected: Record<string, unknown> = {};
  for (const [name, value] of flags.one) {
    const input = inputs?.get(commandId)?.inputs.find((candidate) => candidate.name === name),
      field = input?.field ?? projectedField(commandId, name);
    projected[field] =
      input?.projection === "json-object" || input?.projection === "json-object-array"
        ? jsonContainerFlag(value, input.projection === "json-object-array")
        : input?.projection === "boolean"
          ? value === "true"
          : input?.projection === "number" || field === "limit" || field === "ttlMs"
            ? Number(value)
            : value;
  }
  for (const [name, values] of flags.many) {
    const input = inputs?.get(commandId)?.inputs.find((candidate) => candidate.name === name),
      field = input?.field ?? projectedField(commandId, name);
    if (field === "fallbackRuntimeInstances") {
      projected[field] = values.map((value) => {
        const separator = value.indexOf(":");
        return separator < 0
          ? { runtimeInstanceId: value }
          : { runtimeInstanceId: value.slice(0, separator), model: value.slice(separator + 1) };
      });
      continue;
    }
    projected[field] =
      input?.projection === "fact-hold-array"
        ? values.map((value) => {
            const separator = value.indexOf(":"),
              suppliedRef = value.slice(0, separator);
            return {
              factRef: suppliedRef.startsWith("fact/") ? suppliedRef : `fact/${suppliedRef}`,
              rationale: value.slice(separator + 1),
            };
          })
        : values;
  }
  for (const name of flags.booleans) {
    const input = inputs?.get(commandId)?.inputs.find((candidate) => candidate.name === name);
    projected[input?.field ?? projectedField(commandId, name)] = name === "--clear-fallback-instances" ? [] : true;
  }
  return projected;
}

/**
 * A declared object-valued flag. The CLI parses it here rather than forwarding the text, so a number stated in
 * the JSON stays a number all the way to the schema that judges it; a malformed value is left as the caller's
 * own string so the action input validator names the field it rejected instead of the CLI guessing at intent.
 */
export function jsonContainerFlag(value: string, array: boolean): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && Array.isArray(parsed) === array ? parsed : value;
  } catch {
    return value;
  }
}

export function parseProjected(
  commandId: string,
  tokens: readonly string[],
  rootDir: SafePath,
  repoId: string | undefined,
  json: boolean,
  inputs: ThinCliInputDirectory,
  base: Readonly<Record<string, unknown>> = {},
  defaults: Readonly<Record<string, unknown>> = {},
  method?: string,
): ThinParseResult {
  const f = readFlags(commandId, tokens, inputs);
  if (!f.ok) return rejected(f.code, f.nextAction, json);
  const declaration = inputs.get(commandId),
    action: Record<string, unknown> = {
      kind: commandId,
      ...(declaration?.actionDefaults ?? {}),
      ...defaults,
      ...base,
      ...projectFlags(commandId, f, inputs),
    },
    conditionalViolation = declaration?.inputs.find((input) => {
      const field = input.field ?? projectedField(commandId, input.name),
        present = action[field] !== undefined,
        matches = (condition: NonNullable<typeof input.requiredWhen>) =>
          condition.values.includes(String(action[condition.field]));
      return (
        (input.requiredWhen !== undefined && matches(input.requiredWhen) && !present) ||
        (input.allowedWhen !== undefined && present && !matches(input.allowedWhen))
      );
    }),
    invalidGroup = declaration?.actionConstraints?.find(
      (group) => group.filter((field) => action[field] !== undefined).length !== 1,
    );
  if (conditionalViolation) return rejectInput(inputs, commandId, conditionalViolation.name, json);
  if (invalidGroup) {
    // The constraint is on the whole group, so the remedy must name every flag in it, not just
    // the first declared one — "Use one non-empty value for --person" hides that --node/--team
    // are the alternatives.
    const flags = invalidGroup.map(
      (field) =>
        declaration?.inputs.find(
          (candidate) => (candidate.field ?? projectedField(commandId, candidate.name)) === field,
        )?.name ?? field,
    );
    return rejected(
      "invalid_field",
      `Use exactly one of ${flags.join(", ")}. Run ${declaration?.helpCommand ?? `ha ${commandId} --help`} for accepted inputs.`,
      json,
    );
  }
  return accepted(rootDir, repoId, json, action as { readonly kind: string }, method);
}
