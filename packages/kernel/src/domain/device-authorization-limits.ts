import { actionDeclarations } from "./action-declaration.ts";

/** Restrictions attached to a person-owned fleet node. Empty allowlists mean unrestricted. */
export interface DeviceAuthorizationLimits {
  readonly forbiddenActions: readonly string[];
  readonly allowedRepositories: readonly string[];
  readonly allowedWorkRefs: readonly string[];
}

const actionName = /^[a-z][a-z0-9-]*$/u;
const repositoryId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const workRef = /^work\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const declaredActions = new Set(actionDeclarations.map(({ kind }) => kind));

export function validateDeviceAuthorizationLimits(value: unknown): DeviceAuthorizationLimits {
  if (!isRecord(value)) throw new Error("Device limits must be an object.");
  if (Object.keys(value).some((key) => !["forbiddenActions", "allowedRepositories", "allowedWorkRefs"].includes(key)))
    throw new Error("Device limits contain an unsupported field.");
  const forbiddenActions = stringList(value.forbiddenActions, actionName, "forbiddenActions"),
    allowedRepositories = stringList(value.allowedRepositories, repositoryId, "allowedRepositories"),
    allowedWorkRefs = stringList(value.allowedWorkRefs, workRef, "allowedWorkRefs");
  return Object.freeze({
    forbiddenActions: Object.freeze(
      [...new Set(forbiddenActions)]
        .map((action) => {
          if (!declaredActions.has(action)) throw new Error(`Device action ${action} is not declared.`);
          return action;
        })
        .sort(),
    ),
    allowedRepositories: Object.freeze([...new Set(allowedRepositories)].sort()),
    allowedWorkRefs: Object.freeze([...new Set(allowedWorkRefs)].sort()),
  });
}

function stringList(value: unknown, pattern: RegExp, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !pattern.test(item)))
    throw new Error(`Device ${field} must contain valid string identifiers.`);
  return value as string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

