import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { EntityActionInputField } from "@harness-anything/kernel";
export type { EntityActionInputField } from "@harness-anything/kernel";

/** The maximum number of rows in a Fleet action array on both edge and center. */
export const FLEET_ACTION_PAGE_ROWS = daemonProtocolFleetPolicy.defaultValue.protocol.fleetActionPageRows;

/** Preserve the caller's path coordinate across the edge/center transport boundary. */
export const FLEET_PATH_COORDINATE_FIELD: EntityActionInputField = {
  field: "pathCoordinate",
  type: "string",
  required: false,
  wire: { enum: ["workspace", "task-artifact"] },
};

const MAX_DECLARED_CODEC_WIRE_LENGTH = 16 * 1024 * 1024;
const flagFieldName = (name: string) =>
  name.slice(2).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());

export type FleetDeclaredCliCodec =
  | "json"
  | {
      readonly kind: "json-object" | "text-file" | "markdown-file" | "line-list-file";
      readonly source?: "file" | "value";
      readonly target?: string;
      readonly maxBytes: number;
    };

export interface FleetDeclaredCliInput {
  readonly name: string;
  readonly kind: "single" | "repeated" | "boolean";
  readonly required: boolean;
  readonly field?: string;
  readonly enum?: readonly string[];
  readonly regex?: string;
  readonly maxLength?: number;
  readonly wire?: EntityActionInputField["wire"];
  readonly projection?: string;
  readonly codec?: FleetDeclaredCliCodec;
  readonly jsonFields?: readonly string[];
  readonly jsonAllowedFields?: readonly string[];
  readonly jsonEnums?: Readonly<Record<string, readonly string[]>>;
}

export interface FleetCommandFieldSource {
  readonly id: string;
  readonly path: readonly string[];
  readonly syntaxPath?: readonly string[];
  readonly positional?: string;
  readonly positionalFields?: readonly string[];
  readonly inputs?: readonly FleetDeclaredCliInput[];
  readonly payloadFields?: readonly EntityActionInputField[];
  readonly actionDefaults?: Readonly<Record<string, unknown>>;
}

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const patternCache = new Map<string, RegExp>();

function boundedCodecMaxLength(codec: unknown): number | undefined {
  if (typeof codec !== "object" || codec === null || !("maxBytes" in codec)) return undefined;
  const maxBytes = (codec as { readonly maxBytes?: unknown }).maxBytes;
  return typeof maxBytes === "number" &&
    Number.isSafeInteger(maxBytes) &&
    maxBytes > 0 &&
    maxBytes <= MAX_DECLARED_CODEC_WIRE_LENGTH
    ? maxBytes
    : undefined;
}

function mergeWire(
  prior: EntityActionInputField["wire"],
  next: EntityActionInputField["wire"],
): EntityActionInputField["wire"] {
  if (!prior && !next) return undefined;
  const maxLength =
    prior?.maxLength !== undefined && next?.maxLength !== undefined
      ? Math.max(prior.maxLength, next.maxLength)
      : (next?.maxLength ?? prior?.maxLength);
  return {
    ...prior,
    ...next,
    ...(maxLength === undefined ? {} : { maxLength }),
  };
}

/**
 * Derive the closed Fleet action field contract once from the command declaration and optional
 * entity Action input schema so edge serialization and center frame admission accept identical
 * field shapes and wire lengths (`dec_DD232DD28712672DE20E7D19DE/CH3`).
 */
export function declaredFleetActionFields(
  command: FleetCommandFieldSource,
  options: {
    readonly entityFields?: readonly EntityActionInputField[];
    readonly targetKind?: string;
  } = {},
): readonly EntityActionInputField[] {
  const fields = new Map<string, EntityActionInputField>();
  const add = (field: EntityActionInputField): void => {
    if (field.wire?.omit) {
      fields.set(field.field, field);
      return;
    }
    if (field.cli?.jsonSchema) {
      fields.set(field.field, { ...field, wire: { omit: true } });
      for (const nested of field.cli.jsonSchema.fields) {
        const prior = fields.get(nested.field),
          wire = mergeWire(prior?.wire, nested.wire);
        fields.set(nested.field, { ...prior, ...nested, ...(wire ? { wire } : {}) });
      }
      return;
    }
    const prior = fields.get(field.field),
      wire = mergeWire(prior?.wire, field.wire);
    fields.set(field.field, { ...prior, ...field, ...(wire ? { wire } : {}) });
  };

  for (const input of command.inputs ?? []) {
    const codec = typeof input.codec === "object" ? input.codec : undefined,
      sourceField = input.field ?? flagFieldName(input.name),
      jsonPacketCodec = codec?.kind === "json-object",
      packetFields = input.jsonAllowedFields ?? (jsonPacketCodec ? (input.jsonFields ?? []) : undefined);
    if (packetFields !== undefined) {
      add({
        field: sourceField,
        type: "string",
        required: false,
        wire: { omit: true },
      });
      for (const nestedName of packetFields) {
        const prior = fields.get(nestedName);
        add({
          field: nestedName,
          type: prior?.type ?? "string",
          required: prior?.required ?? false,
          ...(input.jsonEnums?.[nestedName] ? { enum: input.jsonEnums[nestedName] } : {}),
        });
      }
      continue;
    }
    const type: EntityActionInputField["type"] =
      input.kind === "boolean" || input.projection === "boolean"
        ? "boolean"
        : input.projection === "number"
          ? "number"
          : input.projection === "fact-hold-array"
            ? "fact-hold-array"
            : input.projection === "json-object-array"
              ? "json-object-array"
              : input.kind === "repeated" || codec?.kind === "line-list-file"
                ? "string-array"
                : input.projection === "json-object" || input.codec === "json"
                  ? "json-object"
                  : "string";
    const inputWire = mergeWire(input.maxLength === undefined ? undefined : { maxLength: input.maxLength }, input.wire);
    add({
      field: sourceField,
      type,
      required: codec && "target" in codec && codec.target !== sourceField ? false : input.required,
      ...(input.enum ? { enum: input.enum } : {}),
      ...(input.regex && type !== "number" ? { regex: input.regex } : {}),
      ...(inputWire ? { wire: inputWire } : {}),
    });
    if (codec && "target" in codec && typeof codec.target === "string") {
      const targetMaxLength =
        codec.kind === "text-file" || codec.kind === "markdown-file" ? boundedCodecMaxLength(codec) : undefined;
      add({
        field: codec.target,
        type: codec.kind === "line-list-file" ? "string-array" : "string",
        required: false,
        ...(targetMaxLength === undefined ? {} : { wire: { maxLength: targetMaxLength } }),
      });
    }
  }

  for (const field of options.entityFields ?? []) add(field);
  for (const field of command.payloadFields ?? []) add(field);

  const positional = typeof command.positional === "string" ? command.positional : null;
  if (Array.isArray(command.positionalFields))
    for (const field of command.positionalFields) add({ field, type: "string", required: true });
  else if (positional) add({ field: positional, type: "string", required: true });

  const idKindPrefix = options.targetKind ?? command.path[0];
  for (const token of command.syntaxPath ?? command.path) {
    const match = token.match(/^(\[)?<([a-z][a-z0-9-]*)>(\])?$/u);
    if (!match) continue;
    const name =
      positional ?? (match[2] === "id" && idKindPrefix ? `${idKindPrefix}Id` : flagFieldName(`--${match[2]}`));
    if (!fields.has(name)) add({ field: name, type: "string", required: !match[1] });
  }

  if (command.actionDefaults) {
    for (const [field, value] of Object.entries(command.actionDefaults)) {
      if (typeof value === "string") add({ field, type: "string", required: false, enum: [value] });
      else if (value === null) add({ field, type: "string", required: false, wire: { nullable: true } });
      else if (record(value)) add({ field, type: "json-object", required: false });
      else if (typeof value === "boolean") add({ field, type: "boolean", required: false });
    }
  }

  fields.set(FLEET_PATH_COORDINATE_FIELD.field, FLEET_PATH_COORDINATE_FIELD);
  return [...fields.values()].filter((field) => !field.wire?.omit);
}

function patternMatches(pattern: string, value: string): boolean {
  let compiled = patternCache.get(pattern);
  if (compiled === undefined) {
    compiled = new RegExp(pattern, "u");
    patternCache.set(pattern, compiled);
  }
  return compiled.test(value);
}

function fieldIssue(field: EntityActionInputField, value: unknown, path: string, maximum: number): string | null {
  if (field.wire?.nullable && value === null) return null;
  const type = field.type;
  if (type === "boolean") return typeof value === "boolean" ? null : path;
  if (type === "number")
    return Number.isSafeInteger(value) && Number(value) >= (field.wire?.minimum ?? 0) ? null : path;
  if (type === "json-object") {
    if (!record(value)) return path;
    return field.fields ? payloadIssue(field.fields, value, maximum, path) : null;
  }
  if (type === "string-array" || type === "fact-hold-array" || type === "json-object-array") {
    if (!Array.isArray(value) || value.length > maximum) return path;
    const itemField =
      field.items ??
      ({
        field: field.field,
        type: type === "string-array" ? "string" : "json-object",
        required: true,
        regex: field.regex,
        enum: field.enum,
        wire: field.wire,
        ...(field.fields ? { fields: field.fields } : {}),
      } satisfies EntityActionInputField);
    for (const [index, item] of value.entries()) {
      const issue = fieldIssue(itemField, item, `${path}[${index}]`, maximum);
      if (issue) return issue;
    }
    return null;
  }
  if (typeof value !== "string") return path;
  if (field.wire?.normalization && value !== value.normalize(field.wire.normalization)) return path;
  if (value.length === 0 || value.length > (field.wire?.maxLength ?? 512)) return path;
  const values = field.wire?.enum ?? field.enum;
  if (values && !values.includes(value)) return path;
  const pattern = field.wire?.pattern ?? field.regex;
  if (pattern && !patternMatches(pattern, value)) return path;
  return null;
}

function payloadIssue(
  fields: readonly EntityActionInputField[],
  payload: Readonly<Record<string, unknown>>,
  maximum: number,
  prefix = "action",
): string | null {
  const missing = fields.find(
    (field) => (field.wire?.required ?? field.required) && !Object.hasOwn(payload, field.field),
  );
  if (missing) return `${prefix}.${missing.field}`;
  for (const [name, value] of Object.entries(payload)) {
    const field = fields.find((candidate) => candidate.field === name);
    if (!field) return `${prefix}.${name}`;
    const issue = fieldIssue(field, value, `${prefix}.${name}`, maximum);
    if (issue) return issue;
  }
  return null;
}

/** Validate a complete Fleet action payload using the command declaration supplied by the caller. */
export function fleetActionPayloadIssue(
  fields: readonly EntityActionInputField[],
  payload: Readonly<Record<string, unknown>>,
  maximum: number = FLEET_ACTION_PAGE_ROWS,
): string | null {
  return payloadIssue(fields, payload, maximum);
}
