import {
  declaredFleetActionFields,
  fleetActionPayloadIssue,
  type EntityActionInputField,
  type FleetCommandFieldSource,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-fleet-validation";
import {
  commandDescriptorForAction,
  hasCommandDescriptor,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-commands";
import {
  generatedTaskActionProtocolDeclarations,
  type CliInputFacet,
} from "@harness-anything/preset/internal/preset-command-contract";
import { readCliInputFile } from "../cli-input-codec.ts";
import { cliErrorMessage } from "../cli-error.ts";
import type { ThinCommand } from "../cli/thin-command.ts";

type Action = Record<string, unknown> & { readonly kind: string };
type Codec = NonNullable<CliInputFacet["codec"]>;

const fieldName = (name: string) => name.slice(2).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());

function descriptorKey(command: ThinCommand): string {
  return command.id && hasCommandDescriptor(command.id) ? command.id : command.action.kind;
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "invalid_field" });
}

function descriptorFor(command: ThinCommand) {
  try {
    return commandDescriptorForAction(descriptorKey(command));
  } catch (error) {
    throw Object.assign(new Error(`No command declaration exists for ${command.action.kind}.`), {
      code: "invalid_field",
      cause: error,
    });
  }
}

function parseJson(value: string, label: string, maxBytes: number): Record<string, unknown> {
  if (Buffer.byteLength(value, "utf8") > maxBytes) invalid(`${label} exceeds the declared ${maxBytes}-byte limit.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw Object.assign(new Error(`${label} could not be read as JSON on this edge: ${cliErrorMessage(error)}`), {
      code: "invalid_field",
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    invalid(`${label} must contain one JSON object.`);
  return parsed as Record<string, unknown>;
}

function inputsOf(descriptor: ReturnType<typeof descriptorFor>): readonly CliInputFacet[] {
  return ("inputs" in descriptor ? descriptor.inputs : []) as readonly CliInputFacet[];
}

type DeclaredInput = CliInputFacet & {
  readonly field?: string;
  readonly maxLength?: number;
  readonly wire?: EntityActionInputField["wire"];
  readonly projection?: "number" | "fact-hold-array" | "json-object" | "json-object-array";
};

function declaredField(input: DeclaredInput): string {
  return input.field ?? fieldName(input.name);
}

function adaptFieldToValue(field: EntityActionInputField, value: unknown): EntityActionInputField {
  if (!Array.isArray(value)) {
    return value !== null && typeof value === "object" && field.type === "string"
      ? { ...field, type: "json-object" }
      : field;
  }
  const item = value.find((candidate) => candidate !== undefined);
  if (field.type === "string" && (item === undefined || typeof item === "string"))
    return { ...field, type: "string-array" };
  if (
    (field.type === "string" || field.type === "string-array") &&
    item !== undefined &&
    item !== null &&
    typeof item === "object"
  )
    return { ...field, type: "json-object-array" };
  if (field.type === "json-object-array" && (item === undefined || typeof item === "string"))
    return { ...field, type: "string-array" };
  return field;
}

function validationFields(descriptor: ReturnType<typeof descriptorFor>): readonly EntityActionInputField[] {
  const taskAction = generatedTaskActionProtocolDeclarations.find(
    (candidate) => candidate.execution.ingress === descriptor.id,
  );
  return declaredFleetActionFields(descriptor as unknown as FleetCommandFieldSource, {
    ...(taskAction
      ? {
          entityFields: taskAction.input.fields.filter(
            (field) => !field.cli?.codec,
          ) as readonly EntityActionInputField[],
        }
      : {}),
  });
}

function presentValue(value: unknown, input?: DeclaredInput): boolean {
  if (value === undefined || value === null) return false;
  return input?.kind === "repeated" && Array.isArray(value) ? value.length > 0 : true;
}

function present(
  action: Action,
  field: string,
  input?: DeclaredInput,
  descriptor?: ReturnType<typeof descriptorFor>,
): boolean {
  if (Object.hasOwn(action, field) && presentValue(action[field], input)) return true;
  if (!descriptor || !("payloadFields" in descriptor)) return false;
  const payloadFields = descriptor.payloadFields as readonly EntityActionInputField[];
  const declared = payloadFields.find((candidate) => candidate.field === field);
  if (!declared?.wire?.omit) return false;
  for (const container of payloadFields) {
    if (container.type !== "json-object" || !container.fields?.some((child) => child.field === field)) continue;
    const nested = action[container.field];
    if (
      nested !== null &&
      typeof nested === "object" &&
      !Array.isArray(nested) &&
      Object.hasOwn(nested, field) &&
      presentValue((nested as Record<string, unknown>)[field], input)
    )
      return true;
  }
  return false;
}

function validateInputs(descriptor: ReturnType<typeof descriptorFor>, original: Action): void {
  const inputs = inputsOf(descriptor) as readonly DeclaredInput[],
    inputForName = (name: string) => inputs.find((candidate) => candidate.name === name),
    fieldForName = (name: string) => declaredField(inputForName(name) ?? ({ name } as DeclaredInput));
  for (const input of inputs) {
    const field = declaredField(input),
      isPresent = present(original, field, input, descriptor),
      requiredWhen = input.requiredWhen,
      conditionMatches = requiredWhen ? requiredWhen.values.includes(String(original[requiredWhen.field])) : false;
    if (input.required && !isPresent) invalid(`${input.name} is required`);
    if (requiredWhen && conditionMatches && !isPresent) invalid(`${input.name} is required`);
    if (input.allowedWhen && isPresent && !input.allowedWhen.values.includes(String(original[input.allowedWhen.field])))
      invalid(`${input.name} is not allowed for ${input.allowedWhen.field}`);
    if (!isPresent) continue;
    for (const conflict of input.conflictsWith ?? []) {
      const conflictField = fieldForName(conflict);
      if (conflictField !== field && present(original, conflictField, inputForName(conflict), descriptor))
        invalid(`${input.name} conflicts with ${conflict}`);
    }
    const hasInput = (name: string) => present(original, fieldForName(name), inputForName(name), descriptor);
    for (const required of input.requires ?? []) if (!hasInput(required)) invalid(`${input.name} requires ${required}`);
    if (
      input.requiresAny?.length &&
      input.requiresAny.every((required) => required.startsWith("--")) &&
      !input.requiresAny.some((required) => hasInput(required))
    )
      invalid(`${input.name} requires one of ${input.requiresAny.join(", ")}`);
  }
  const constraints = ("actionConstraints" in descriptor ? descriptor.actionConstraints : []) as
    | readonly (readonly string[])[]
    | undefined;
  for (const group of constraints ?? []) {
    const selected = group.filter((field) => present(original, field, inputForName(field), descriptor));
    if (selected.length !== 1) invalid(`exactly one of ${group.join(", ")} is required`);
  }
}

/** Decode every edge-local Fleet input from the command declaration before it crosses the wire. */
export function serializeFleetAction(command: ThinCommand): Action {
  const descriptor = descriptorFor(command);
  const original = command.action as Action;
  validateInputs(descriptor, original);
  const {
    executor: _executor,
    createMode: _createMode,
    verb: _verb,
    commandType: _commandType,
    ...wireAction
  } = original;
  const action: Action = Object.fromEntries(
    Object.entries(wireAction).filter(([, value]) => value !== undefined),
  ) as Action;
  for (const input of inputsOf(descriptor)) {
    const codec = (typeof input.codec === "object" ? input.codec : undefined) as Codec | undefined;
    if (!codec) continue;
    const sourceField = (input as CliInputFacet & { readonly field?: string }).field ?? fieldName(input.name);
    const source = action[sourceField];
    if (source === undefined) continue;
    // The declared file source is edge-local input and the action contract can mark it `omit` on the
    // wire (`planFile`). The codec target replaces it before the frame leaves this edge; leaving the
    // source name behind makes the center's closed schema reject the whole command.
    delete action[sourceField];
    if (codec.kind === "json-object") {
      const text = codec.source === "file" ? readCliInputFile(command.rootDir, String(source), input) : String(source);
      const packet = parseJson(text, input.name, codec.maxBytes);
      const allowed = input.jsonAllowedFields ?? input.jsonFields ?? [];
      const unsupported = Object.keys(packet).filter((field) => !allowed.includes(field));
      if (unsupported.length) invalid(`${input.name} cannot carry ${unsupported.join(", ")} over the fleet channel.`);
      for (const required of input.jsonFields ?? [])
        if (!Object.hasOwn(packet, required)) invalid(`${input.name} is missing required field ${required}.`);
      Object.assign(action, packet);
      continue;
    }
    const target = codec.target;
    const text = readCliInputFile(command.rootDir, String(source), input);
    action[target] =
      codec.kind === "line-list-file"
        ? text
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith("#"))
        : text;
  }
  const isCenterFleetAction =
    "admission" in descriptor &&
    descriptor.method === "repo.task.run" &&
    descriptor.admission["remote-edge"] === "via-center-forward" &&
    descriptor.path[0] !== "schedule";
  if (isCenterFleetAction) {
    const omitted =
      "payloadFields" in descriptor
        ? (
            descriptor.payloadFields as readonly {
              readonly field: string;
              readonly wire?: { readonly omit?: boolean };
            }[]
          )
            .filter((field) => field.wire?.omit)
            .map((field) => field.field)
        : [];
    const validationAction = omitted.length
      ? Object.fromEntries(Object.entries(action).filter(([field]) => !omitted.includes(field)))
      : action;
    const { kind: _kind, ...payload } = validationAction,
      fields = new Map(validationFields(descriptor, original).map((field) => [field.field, field] as const));
    for (const [field, value] of Object.entries(payload)) {
      const declared = fields.get(field);
      if (!declared) invalid(`action.${field} is not declared by its Fleet command`);
      fields.set(field, adaptFieldToValue(declared, value));
    }
    const issue = fleetActionPayloadIssue([...fields.values()], payload);
    if (issue) invalid(`${issue} does not match its Fleet declaration`);
  }
  return action;
}

/** Local execution uses the same declared file codecs as Fleet forwarding. JSON packets remain
 * on the daemon's command boundary; this materializes text targets without changing the action. */
export function materializeCommandFileInputs(command: ThinCommand): ThinCommand {
  if (!hasCommandDescriptor(descriptorKey(command))) return command;
  const action = { ...command.action };
  let planSource = command.planSource;
  for (const input of inputsOf(descriptorFor(command))) {
    const codec = typeof input.codec === "object" ? input.codec : undefined;
    if (!codec || codec.kind === "json-object") continue;
    const field = declaredField(input),
      source = action[field];
    if (source === undefined) continue;
    delete action[field];
    // The source path is a caller-facing diagnostic label, not an action field: the contract omits
    // `planFile` from the action, so it travels beside the action like `pathCoordinate` and the
    // daemon re-attaches it only to name the file in a plan_placeholder rejection.
    if (field === "planFile") planSource = String(source);
    const text = readCliInputFile(command.rootDir, String(source), input);
    action[codec.target] =
      codec.kind === "line-list-file"
        ? text
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith("#"))
        : text;
  }
  return { ...command, action, ...(planSource === undefined ? {} : { planSource }) };
}
