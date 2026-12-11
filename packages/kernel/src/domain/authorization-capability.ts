import type { ActorIdentity } from "./actor-identity.ts";
import { parseEntityRef } from "./entity-ref.ts";

/**
 * Compile-time brand. The issuing boundary tracks runtime proof by object identity.
 * ESLint allows `as AuthorizedCapability` only in this module.
 */
declare const authorizedCapabilityTypeBrand: unique symbol;

const scopeMismatchCode = "authorization_scope_mismatch";
const repositorySettingsTarget = "settings/repository";
const targetKinds = ["task", "decision", "fact", "todo", "execution", "schedule", "agent", "squad"] as const;

export interface AuthorizedResourceScope {
  readonly action: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly targetEntityRef: string;
  readonly actor: ActorIdentity;
  readonly actorRef: string;
  readonly claimFence: string;
  readonly writerEpoch: number;
}

export type AuthorizedCapability<
  ActionKind extends string = string,
  Scope extends AuthorizedResourceScope = AuthorizedResourceScope,
> = Scope & {
  readonly action: ActionKind;
  readonly [authorizedCapabilityTypeBrand]: { readonly action: ActionKind; readonly scope: Scope };
};

/** Fields compared before a protected write. Actor identity is compared through `actorRef`. */
export interface AuthorizedTargetCheck {
  readonly action: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly targetEntityRef: string;
  readonly actorRef: string;
  readonly claimFence: string;
  readonly writerEpoch: number;
}

export interface AuthorizedWriteScopeInput<ActionKind extends string = string> {
  readonly action: ActionKind;
  readonly repoId: string;
  readonly actor: ActorIdentity;
  readonly targetEntityRef: string;
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly claimFence?: string | null;
  readonly writerEpoch?: number | null;
}

export class AuthorizationScopeMismatchError extends Error {
  readonly code: string;
  readonly field: string;

  constructor(field: string) {
    super(`Authorized capability does not match the write target (${field}).`);
    this.name = "AuthorizationScopeMismatchError";
    this.code = scopeMismatchCode;
    this.field = field;
  }
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = error.code;
  return typeof code === "string" ? code : "";
}

export function isAuthorizationScopeMismatch(error: unknown): error is AuthorizationScopeMismatchError {
  return error instanceof AuthorizationScopeMismatchError || errorCode(error) === scopeMismatchCode;
}

export function actorAuthorizationRef(actor: ActorIdentity): string {
  return JSON.stringify([actor.principal.personId, actor.executor?.kind ?? null, actor.executor?.id ?? null]);
}

function copyActor(actor: ActorIdentity): ActorIdentity {
  const personId = actor?.principal?.personId;
  if (typeof personId !== "string" || personId.length === 0) throw new AuthorizationScopeMismatchError("actor");
  const executor = actor.executor;
  const principal = Object.freeze({ personId });
  if (executor === null) return Object.freeze({ principal, executor });
  if (
    typeof executor !== "object" ||
    executor.kind !== "agent" ||
    typeof executor.id !== "string" ||
    executor.id.length === 0
  )
    throw new AuthorizationScopeMismatchError("actor");
  return Object.freeze({
    principal,
    executor: Object.freeze({ kind: executor.kind, id: executor.id }),
  });
}

function requiredText(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  throw new AuthorizationScopeMismatchError(field);
}

function scopeText(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  return fallback;
}

function textOrBlank(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function epochOrZero(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new AuthorizationScopeMismatchError("writerEpoch");
}

function repoFallback(repoId: string): string {
  return `repo:${repoId}`;
}

export function resourceScopeForAuthorizedWrite<const ActionKind extends string>(
  input: AuthorizedWriteScopeInput<ActionKind>,
): AuthorizedResourceScope & { readonly action: ActionKind } {
  const action = requiredText(input.action, "action") as ActionKind;
  const repoId = requiredText(input.repoId, "repoId");
  const targetEntityRef = requiredText(input.targetEntityRef, "targetEntityRef");
  const fallback = repoFallback(repoId);
  const tenantId = scopeText(input.tenantId, fallback);
  const projectId = scopeText(input.projectId, fallback);
  const fence = textOrBlank(input.claimFence);
  const epoch = epochOrZero(input.writerEpoch);
  const actor = copyActor(input.actor);
  return Object.freeze({
    action,
    tenantId,
    projectId,
    repoId,
    targetEntityRef,
    actor,
    actorRef: actorAuthorizationRef(actor),
    claimFence: fence,
    writerEpoch: epoch,
  });
}

export function actionAuthorizationTarget(action: Readonly<Record<string, unknown>>): string {
  if (typeof action.entityRef === "string" && parseEntityRef(action.entityRef) !== null) return action.entityRef;
  for (const kind of targetKinds) {
    const id = action[`${kind}Id`];
    if (typeof id !== "string") continue;
    const ref = `${kind}/${id}`;
    if (parseEntityRef(ref) !== null) return ref;
  }
  return repositorySettingsTarget;
}

function mismatchedField(capability: AuthorizedTargetCheck, actual: AuthorizedTargetCheck): string | null {
  if (!Object.is(capability.action, actual.action)) return "action";
  if (!Object.is(capability.tenantId, actual.tenantId)) return "tenantId";
  if (!Object.is(capability.projectId, actual.projectId)) return "projectId";
  if (!Object.is(capability.repoId, actual.repoId)) return "repoId";
  if (!Object.is(capability.targetEntityRef, actual.targetEntityRef)) return "targetEntityRef";
  if (!Object.is(capability.actorRef, actual.actorRef)) return "actorRef";
  if (!Object.is(capability.claimFence, actual.claimFence)) return "claimFence";
  if (!Object.is(capability.writerEpoch, actual.writerEpoch)) return "writerEpoch";
  return null;
}

/**
 * Bind a trusted verdict evaluator to its persistence check. Each boundary recognizes only
 * the capabilities it issued, including when another boundary evaluates the same scope.
 */
export function createWriteAuthorizationBoundary<
  Context,
  Decision extends { readonly outcome: string },
  const Action extends string,
>(
  evaluate: (context: Context) => Decision | Promise<Decision>,
  scopeForVerdict: (decision: Decision, context: Context) => AuthorizedWriteScopeInput<Action>,
) {
  const issued = new WeakSet<AuthorizedCapability>();
  return Object.freeze({
    async authorize(context: Context) {
      const decision = await evaluate(context);
      if (decision.outcome !== "allowed") return { decision, capability: null };
      const scope = resourceScopeForAuthorizedWrite(scopeForVerdict(decision, context));
      const capability = scope as AuthorizedCapability<Action>;
      issued.add(capability);
      return { decision, capability };
    },
    commit<const WriteAction extends Action, Result>(
      capability: AuthorizedCapability<WriteAction>,
      actual: AuthorizedTargetCheck & { readonly action: NoInfer<WriteAction> },
      persist: () => Result,
    ): Result {
      if (!issued.has(capability)) throw new AuthorizationScopeMismatchError("capability");
      const mismatch = mismatchedField(capability, actual);
      if (mismatch !== null) throw new AuthorizationScopeMismatchError(mismatch);
      return persist();
    },
  });
}
