import { runtimeSelectionStrategies } from "./runtime-instance-scheduling.ts";
import type { CommandInterception } from "./command-interceptions.ts";
import type { EntityActionInputField } from "./entity-kind-registry.ts";
import type { GateWitnessMappingV1 } from "./completion-contract.ts";
import { closeoutProfiles } from "./settings-closeout.ts";
import {
  DEFAULT_TASK_ROOT_THRESHOLD,
  DEFAULT_TASK_WIP_LIMIT,
  nodeTaskMaterializationPolicies,
  nodeTaskMaterializationPolicy,
} from "./task-wip-policy.ts";
import { DEFAULT_TODO_SOFT_LIMIT } from "./todo-soft-limit.ts";
import type { OntologyPolicyDeclaration } from "./ontology-source.ts";
import type { RuntimeAgentBinding } from "./runtime-agent-bindings.ts";

export type SettingsFieldOwnership = "repository" | "local";
export type SettingsFieldValueKind =
  | "string"
  | "enum"
  | "integer"
  | "boolean"
  | "string-array"
  | "gate-mappings"
  | "command-interceptions"
  | "runtime-agent-bindings";

export interface SettingsFieldActionDeclaration {
  readonly field: string;
  readonly type: NonNullable<EntityActionInputField["type"]>;
  readonly key?: string;
  readonly internal?: boolean;
  readonly project?: "stored" | "effective-closeout-gate";
}

export interface SettingsFieldCliDeclaration {
  readonly name: string;
  readonly kind: "single" | "repeated" | "boolean";
  readonly regex?: string;
  readonly enum?: readonly string[];
  readonly format?: string;
  readonly projection?: "number" | "boolean" | "json-object" | "json-object-array";
}

/** Presentation group for a settings field, declared once here and derived by the GUI and CLI.
 * Group copy (label and the one-line description with product-term explanations) lives in the
 * GUI locale catalogs keyed by group id; the CLI help renders only the title. */
export interface SettingsFieldGroup {
  readonly id: string;
  /** English title; localized titles live in the GUI locale catalogs keyed by group id. */
  readonly title: string;
  /** Advanced groups render collapsed by default in the GUI (backup tunables). */
  readonly advanced?: boolean;
}

export const SETTINGS_FIELD_GROUPS = Object.freeze([
  {
    id: "new-task-defaults",
    title: "New task defaults",
  },
  {
    id: "dispatch-roles",
    title: "Dispatch roles",
  },
  {
    id: "agent-skills",
    title: "Agent skills",
  },
  {
    id: "worker-permissions",
    title: "Worker permissions",
  },
  {
    id: "review-closeout",
    title: "Review and closeout",
  },
  {
    id: "decisions",
    title: "Decision points",
  },
  {
    id: "delivery",
    title: "Code delivery",
  },
  {
    id: "hosting-gates",
    title: "Hosting details and local gates",
  },
  {
    id: "capacity-agenda",
    title: "Capacity and agenda",
  },
  {
    id: "worktree",
    title: "Task worktree setup",
  },
  {
    id: "schedules-nodes",
    title: "Schedules",
  },
  {
    id: "dispatch-storage",
    title: "Dispatch records",
    advanced: true,
  },
  {
    id: "storage-backup",
    title: "Backup",
    advanced: true,
  },
  {
    id: "presentation",
    title: "Presentation",
  },
] as const satisfies readonly SettingsFieldGroup[]);

export type SettingsFieldGroupId = (typeof SETTINGS_FIELD_GROUPS)[number]["id"];

export interface SettingsFieldDeclaration<Value = unknown> {
  readonly path: readonly [string, ...string[]];
  readonly ownership: SettingsFieldOwnership;
  readonly valueKind: SettingsFieldValueKind;
  readonly defaultValue: Value;
  readonly optional?: boolean;
  readonly snapshotRequired?: boolean;
  readonly description: string;
  /** What changing this field does, in one concrete sentence; the description says what it governs. */
  readonly effect: string;
  readonly group: SettingsFieldGroupId;
  readonly pattern?: string;
  readonly forbiddenPattern?: string;
  readonly allowedValues?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly uniqueItems?: boolean;
  readonly action?: SettingsFieldActionDeclaration;
  readonly cli?: SettingsFieldCliDeclaration;
  readonly legacyPath?: readonly [string, ...string[]];
  readonly noneMeansEmpty?: boolean;
  readonly yamlStyle?: "inline" | "block-list";
}

export interface SettingsCliInputField extends SettingsFieldCliDeclaration {
  readonly field: string;
  readonly description: string;
  readonly group: SettingsFieldGroupId;
  readonly effect: string;
}

/** Per-action-field presentation metadata the daemon GUI catalog projects to the settings page. */
export interface SettingsFieldPresentation {
  readonly field: string;
  readonly ownership: SettingsFieldOwnership;
  readonly group: SettingsFieldGroupId;
  readonly effect: string;
  /** Declared default; absent for optional fields whose default is "unset". */
  readonly defaultValue?: unknown;
}

export const settingValuePattern = "^[A-Za-z0-9][A-Za-z0-9/_.@-]*$";
/**
 * One review.pathReviewers entry: `<agent-id> <repository path>`. The path is repo-relative
 * (no leading separator, no traversal segments), and a trailing separator marks a directory
 * whose whole subtree matches; any other path matches that exact file.
 */
export const reviewPathReviewerEntryPattern = "^[a-z0-9][a-z0-9-]{0,62} [A-Za-z0-9.][A-Za-z0-9._/-]*$";
export const reviewRoutingNodeIdPattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
export const settingsLocales = ["en-US", "zh-CN"] as const;
export type SettingsLocale = (typeof settingsLocales)[number];
export const reviewIndependenceLevels = ["execution", "principal"] as const;
export type ReviewIndependence = (typeof reviewIndependenceLevels)[number];
export const decisionReviewRequirementLevels = ["off", "high", "medium_and_high", "all"] as const;
export type DecisionReviewRequirement = (typeof decisionReviewRequirementLevels)[number];
export const rolePreferenceFields = ["defaultWorker", "defaultCommander", "defaultReviewer"] as const;
export const DEFAULT_RESTORE_DRILL_RETENTION = 3;
const DEFAULT_FLEET_BACKUP_RETENTION = 3;
/** Archived dispatch streams are kept this many days by default; 0 disables age-based pruning. */
const DEFAULT_DISPATCH_ARCHIVE_RETENTION_DAYS = 60;
/** One worktree setup step may run this long before it fails and refuses the start (20 minutes). */
export const DEFAULT_WORKTREE_SETUP_STEP_TIMEOUT_MS = 20 * 60 * 1000;
/** A scheduled ledger backup run is stopped after this whole-run budget (30 minutes; successful runs took ~8.5). */
export const DEFAULT_BACKUP_EXECUTION_LIMIT_MS = 30 * 60_000;
/** An ACP provider must answer one handshake request within this; slower hosts raise it (30 seconds). */
export const DEFAULT_PROVIDER_HANDSHAKE_TIMEOUT_MS = 30_000;
/** Maximum dispatch idle time without provider or workspace progress before the owner stops it (5 minutes). */
export const DEFAULT_RUNTIME_STALL_TIMEOUT_MS = 5 * 60_000;
/** The GUI connect deadline: raised from the CLI's 75ms once (泽宇 2026-09-01/02, 75ms→2s). */
export const DEFAULT_GUI_CONNECT_TIMEOUT_MS = 2_000;
/** The GUI default answer deadline: 200ms, 2s and 10s all failed live before 30s held (泽宇 2026-09-01/02). */
export const DEFAULT_GUI_REQUEST_TIMEOUT_MS = 30_000;
// dec_7E44897ECDCAEF2B92EC66A260/CH1: settings defaults are declared beside the constants their fields use.
export const settingsDefaultsPolicy = {
  id: "settings-defaults",
  ownerRef: "settings",
  unit: "drills / backups / days / milliseconds",
  bounds:
    "restoreDrillRetention and fleetBackup.retentionCount default to 3 (minimum 1 each); dispatchArchive.retentionDays to 60 (0 disables age deletion); runtime.providerHandshakeTimeoutMs to 30000 (minimum 1000); gui.connectTimeoutMs to 2000 (minimum 100); gui.requestTimeoutMs to 30000 (minimum 1000). Repository or machine settings override each default.",
  defaultValue: {
    restoreDrills: DEFAULT_RESTORE_DRILL_RETENTION,
    fleetBackups: DEFAULT_FLEET_BACKUP_RETENTION,
    dispatchArchiveDays: DEFAULT_DISPATCH_ARCHIVE_RETENTION_DAYS,
    providerHandshakeMs: DEFAULT_PROVIDER_HANDSHAKE_TIMEOUT_MS,
    guiConnectMs: DEFAULT_GUI_CONNECT_TIMEOUT_MS,
    guiRequestMs: DEFAULT_GUI_REQUEST_TIMEOUT_MS,
  },
  version: 1,
  scope: "Settings field declarations",
  reason:
    "The settings fields already read these constants; the declaration names the same values without a second default.",
  fixtures: [
    "packages/kernel/test/contracts/settings-action.test.ts",
    "packages/kernel/test/layout/harness-settings.test.ts",
  ],
  sources: [
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_RESTORE_DRILL_RETENTION:f65d4c03fdb23816ffc6f1153afe26bb",
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_FLEET_BACKUP_RETENTION:8bb86bb78c7570a529df80eee34edf7e",
    "policy:packages/daemon:packages/daemon/src/daemon-host/fleet/disaster-backup-store.ts#pullDisasterBackup:7c11c5327959e3da0a4d879999b8148f",
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_DISPATCH_ARCHIVE_RETENTION_DAYS:99044643ea5103c4d70c595b2ab8312e",
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_PROVIDER_HANDSHAKE_TIMEOUT_MS:40d13c1ad89cc55da9a028bd8b3cb724",
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_GUI_CONNECT_TIMEOUT_MS:f10559f5268a3f8d142490901ca1b9d1",
    "policy:packages/kernel:packages/kernel/src/domain/settings-field-declarations.ts#DEFAULT_GUI_REQUEST_TIMEOUT_MS:d1c750bf67a976cd4dfa6b23d0d3931b",
  ].map((candidateId) => ({ candidateId, route: "settingsFieldDeclarations" })),
} as const satisfies OntologyPolicyDeclaration;
export const worktreeSetupAdapters = ["node-modules"] as const;
export const worktreeSetupStepPattern = `^(?:${worktreeSetupAdapters.join("|")}|run: \\S.*)$`;

export function defineSettingsField<const Declaration extends SettingsFieldDeclaration>(
  declaration: Declaration,
): Declaration {
  return Object.freeze({
    ...declaration,
    path: Object.freeze([...declaration.path]),
    ...(declaration.allowedValues ? { allowedValues: Object.freeze([...declaration.allowedValues]) } : {}),
    ...(declaration.action ? { action: Object.freeze({ ...declaration.action }) } : {}),
    ...(declaration.cli ? { cli: Object.freeze({ ...declaration.cli }) } : {}),
  }) as Declaration;
}

const settingId = {
    valueKind: "string" as const,
    pattern: settingValuePattern,
  },
  repository = "repository" as const,
  local = "local" as const,
  singleSettingCli = (name: string): SettingsFieldCliDeclaration => ({ name, kind: "single" });

// What each closeout check requires, and what switching it off gives up. The switch itself works
// the same for all four (on, off, or unset to follow the closeout profile).
const CLOSEOUT_GATE_COPY = {
  review: {
    description: "Whether a task needs a passing independent review before it can complete.",
    effect: "On: a task cannot complete without one. Off: it can complete unreviewed. Unset follows the profile.",
  },
  consent: {
    description: "Whether a task needs its owner's explicit consent before it can complete.",
    effect: "On: a task waits for the owner's sign-off. Off: it completes without it. Unset follows the profile.",
  },
  factDisposition: {
    description: "Whether every fact (a recorded observation) a task left open must be handled before it completes.",
    effect: "On: open facts block completion. Off: they are left as they are. Unset follows the profile.",
  },
} as const;

export const SETTINGS_FIELD_DECLARATIONS = Object.freeze([
  defineSettingsField({
    path: ["defaultVertical"],
    ownership: repository,
    ...settingId,
    defaultValue: "software/coding",
    snapshotRequired: true,
    description: "Vertical new tasks start in. A vertical is a field of work, such as software coding.",
    effect: "New tasks are offered this vertical's presets and templates.",
    group: "new-task-defaults",
    action: { field: "defaultVertical", type: "string" },
    cli: singleSettingCli("--default-vertical"),
  }),
  defineSettingsField({
    path: ["defaultPreset"],
    ownership: repository,
    ...settingId,
    defaultValue: "standard-task",
    snapshotRequired: true,
    description: "Preset new tasks use unless another is chosen. A preset is a template for one kind of task.",
    effect: "New tasks get this preset's plan template and the checks it requires before completion.",
    group: "new-task-defaults",
    action: { field: "defaultPreset", type: "string" },
    cli: singleSettingCli("--default-preset"),
  }),
  defineSettingsField({
    path: ["defaultProfile"],
    ownership: repository,
    ...settingId,
    defaultValue: "baseline",
    snapshotRequired: true,
    description: "Profile new tasks use within the default preset. A profile is a lighter or stricter variant.",
    effect: "New tasks created from the default preset use this profile's templates and checks.",
    group: "new-task-defaults",
    action: { field: "defaultProfile", type: "string" },
    cli: singleSettingCli("--default-profile"),
  }),
  ...rolePreferenceFields.map((role, index) =>
    defineSettingsField({
      path: ["roles", role],
      ownership: repository,
      ...settingId,
      defaultValue: undefined,
      optional: true,
      description: "Which agents are preferred as worker, commander and reviewer when work is handed out.",
      effect: "Work is handed to these agents first; a role left unset uses the built-in agent for that role.",
      group: "dispatch-roles",
      action: { field: "roles", type: "json-object", key: role },
      ...(index === 0 ? { cli: { name: "--roles", kind: "single" as const, projection: "json-object" as const } } : {}),
      ...(role === "defaultReviewer" ? { legacyPath: ["defaultReviewer"] as const } : {}),
    }),
  ),
  defineSettingsField({
    path: ["workerPermissions", "mode"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: "full",
    allowedValues: ["full", "restricted"],
    description: "Whether workers inherit the operator's hosting and Git credentials.",
    effect: "Full inherits the operator's credentials; restricted removes Git credentials from the worker environment.",
    group: "worker-permissions",
    action: { field: "workerPermissionsMode", type: "string" },
    cli: { name: "--worker-permissions-mode", kind: "single", enum: ["full", "restricted"] },
  }),
  defineSettingsField({
    path: ["reviewIndependence"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: "execution",
    allowedValues: reviewIndependenceLevels,
    description: "How separate a reviewer must be from whoever did the work.",
    effect: "execution: another session may review, even the same person's. principal: only another person's agents.",
    group: "review-closeout",
    action: { field: "reviewIndependence", type: "string" },
    cli: { name: "--review-independence", kind: "single", enum: reviewIndependenceLevels },
  }),
  defineSettingsField({
    path: ["reviewRouting", "allowedReviewerNodes"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: Object.freeze([] as readonly string[]),
    pattern: reviewRoutingNodeIdPattern,
    uniqueItems: true,
    description: "Fleet nodes allowed to receive automatic task reviews.",
    effect: "A non-empty list routes submitted task reviews only to listed eligible nodes, queueing while offline.",
    group: "review-closeout",
    action: { field: "reviewRoutingAllowedReviewerNodes", type: "string-array" },
    cli: { name: "--allowed-reviewer-node", kind: "repeated", regex: reviewRoutingNodeIdPattern },
    yamlStyle: "block-list",
  }),
  defineSettingsField({
    path: ["reviewRouting", "defaultAgent"],
    ownership: repository,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: settingValuePattern,
    description: "Reviewer agent to prefer when dispatching to an allowed fleet node.",
    effect: "The selected agent is used for automatic reviews routed by the fleet allowlist.",
    group: "review-closeout",
    action: { field: "reviewRoutingDefaultAgent", type: "string" },
    cli: { name: "--review-routing-agent", kind: "single", regex: settingValuePattern },
  }),
  defineSettingsField({
    path: ["reviewRouting", "defaultInstance"],
    ownership: repository,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: settingValuePattern,
    description: "Runtime instance to prefer for automatic reviews routed by the fleet allowlist.",
    effect: "The target node must report this instance enabled before a review is dispatched.",
    group: "review-closeout",
    action: { field: "reviewRoutingDefaultInstance", type: "string" },
    cli: { name: "--review-routing-instance", kind: "single", regex: settingValuePattern },
  }),
  defineSettingsField({
    path: ["decisionReviewRequirement"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: "off",
    allowedValues: decisionReviewRequirementLevels,
    description: "Which decisions, by risk level, need an approved review before they can be accepted.",
    effect: "A decision at a selected risk level cannot be accepted until it has an approved, up-to-date review.",
    group: "review-closeout",
    action: { field: "decisionReviewRequirement", type: "string" },
    cli: { name: "--decision-review-requirement", kind: "single", enum: decisionReviewRequirementLevels },
  }),
  defineSettingsField({
    path: ["review", "pathReviewers"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: Object.freeze([] as readonly string[]),
    pattern: reviewPathReviewerEntryPattern,
    forbiddenPattern: "\\.\\.|\\./|//",
    uniqueItems: true,
    description: "Reviewers dispatched beside the cut review when its file manifest touches a configured path.",
    effect: "`<agent> <path>` per entry; trailing / covers a directory, otherwise one file. No entry means no lane.",
    group: "review-closeout",
    action: { field: "reviewPathReviewers", type: "string-array" },
    cli: {
      name: "--path-reviewer",
      kind: "repeated",
      regex: `^(?:none|${reviewPathReviewerEntryPattern.slice(1, -1)})$`,
      format: "<agent-id> <repository path; a trailing / covers the directory>, or none to clear",
    },
    noneMeansEmpty: true,
    yamlStyle: "block-list",
  }),
  defineSettingsField({
    path: ["reviewReturnBudget"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 2,
    minimum: 1,
    description: "How many times review may send a task back for rework.",
    effect: "A task sent back more times than this goes to a person instead of another review round.",
    group: "review-closeout",
    action: { field: "reviewReturnBudget", type: "number" },
    cli: { name: "--review-return-budget", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["review", "circuitBreakerMaxReturns"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description:
      "Maximum changes_requested returns allowed within the circuit-breaker window before suspending automatic review dispatch; 0 disables the window cap.",
    effect:
      "When reached, automatic reviewer dispatch stops and the task awaits owner adjudication to protect review bandwidth.",
    group: "review-closeout",
    action: { field: "reviewCircuitBreakerMaxReturns", type: "number" },
    cli: { name: "--review-circuit-breaker-max-returns", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["review", "circuitBreakerWindowMinutes"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 60,
    minimum: 1,
    description: "Sliding window length in minutes for review.circuitBreakerMaxReturns.",
    effect:
      "Counts changes_requested reviews inside this trailing window when evaluating the submission circuit breaker.",
    group: "review-closeout",
    action: { field: "reviewCircuitBreakerWindowMinutes", type: "number" },
    cli: { name: "--review-circuit-breaker-window-minutes", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["decisions", "provider"],
    ownership: local,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: settingValuePattern,
    description: "Decisions provider used by enabled advisory decision points.",
    effect: "Named provider receives decision-point inputs; unset uses the first enabled provider on this node.",
    group: "decisions",
    action: { field: "decisionsProvider", type: "string" },
    cli: { name: "--decisions-provider", kind: "single" },
  }),
  defineSettingsField({
    path: ["decisions", "enabledPoints"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: undefined,
    optional: true,
    pattern: "^[A-Za-z0-9][A-Za-z0-9/_.-]*@[0-9a-f]{12}$",
    uniqueItems: true,
    description: "Advisory decision points enabled with their accepted binding digest prefix.",
    effect: "Only points whose declaration digest still matches this binding are evaluated after settlement.",
    group: "decisions",
    action: { field: "decisionsEnabledPoints", type: "string-array" },
    cli: {
      name: "--decisions-enabled-point",
      kind: "repeated",
      regex: "^[A-Za-z0-9][A-Za-z0-9/_.-]*@[0-9a-f]{12}$",
      format: "point id plus binding digest prefix",
    },
    yamlStyle: "inline",
  }),
  defineSettingsField({
    path: ["nodeTaskMaterializationPolicy"],
    ownership: local,
    valueKind: "enum",
    defaultValue: nodeTaskMaterializationPolicy.defaultValue,
    allowedValues: nodeTaskMaterializationPolicies,
    description: "Task documents materialized on this node.",
    effect: "Reconcile this node's managed documents immediately without changing other nodes.",
    group: "worktree",
    action: { field: "taskMaterializationPolicy", type: "string" },
    cli: { name: "--task-materialization-policy", kind: "single", enum: nodeTaskMaterializationPolicies },
  }),
  defineSettingsField({
    path: ["locale"],
    ownership: local,
    valueKind: "enum",
    defaultValue: "en-US",
    snapshotRequired: true,
    allowedValues: settingsLocales,
    description: "Language of the interface on this machine.",
    effect: "The GUI and CLI use this language on this machine only; collaborators are unaffected.",
    group: "presentation",
    action: { field: "locale", type: "string" },
    cli: { name: "--locale", kind: "single", enum: settingsLocales },
  }),
  defineSettingsField({
    path: ["gui", "connectTimeoutMs"],
    ownership: local,
    valueKind: "integer",
    defaultValue: DEFAULT_GUI_CONNECT_TIMEOUT_MS,
    minimum: 100,
    description: "How long the GUI waits to connect its local daemon before calling it unreachable, in milliseconds.",
    effect: "Raise it if the GUI reports the daemon unreachable on a busy machine; applies on this machine only.",
    group: "presentation",
    action: { field: "guiConnectTimeoutMs", type: "number" },
    cli: { name: "--gui-connect-timeout-ms", kind: "single", regex: "^[1-9][0-9]{2,}$" },
  }),
  defineSettingsField({
    path: ["gui", "requestTimeoutMs"],
    ownership: local,
    valueKind: "integer",
    defaultValue: DEFAULT_GUI_REQUEST_TIMEOUT_MS,
    minimum: 1_000,
    description: "How long the GUI waits for a daemon answer before the request fails, in milliseconds.",
    effect: "Raise it when sustained ledger writes turn ordinary reads into GUI errors; this machine only.",
    group: "presentation",
    action: { field: "guiRequestTimeoutMs", type: "number" },
    cli: { name: "--gui-request-timeout-ms", kind: "single", regex: "^[1-9][0-9]{3,}$" },
  }),
  defineSettingsField({
    path: ["gui", "terminalBrowser"],
    ownership: local,
    valueKind: "enum",
    defaultValue: "embedded",
    allowedValues: ["embedded", "system"],
    description: "Browser used to open terminal HTTP(S) links on this machine.",
    effect: "Terminal links open in the selected browser immediately on this machine only.",
    group: "presentation",
    action: { field: "guiTerminalBrowser", type: "string" },
    cli: { name: "--terminal-browser", kind: "single", enum: ["embedded", "system"] },
  }),
  defineSettingsField({
    path: ["overview", "watchedActivityDays"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 3,
    minimum: 1,
    description: "How many days back the overview's watched-works activity window reaches.",
    effect:
      "The overview keeps pinned works first, then works active in this window; older ones stay on the works page.",
    group: "presentation",
    action: { field: "overviewWatchedActivityDays", type: "number" },
    cli: { name: "--overview-watched-activity-days", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["scaffolds", "task"],
    ownership: repository,
    ...settingId,
    defaultValue: "governance/task-scaffold.json",
    snapshotRequired: true,
    description: "Repository file that adds to or replaces the preset's documents in every new task package.",
    effect: "New task packages are generated with this file's additions and replacements.",
    group: "new-task-defaults",
    action: { field: "taskScaffold", type: "string" },
    cli: singleSettingCli("--task-scaffold"),
  }),
  defineSettingsField({
    path: ["scaffolds", "repository"],
    ownership: repository,
    ...settingId,
    defaultValue: "governance/repository-scaffold.json",
    snapshotRequired: true,
    description: "Repository file that adds to or replaces the shared documents generated for the repository.",
    effect: "Repository documents are generated with this file's additions and replacements.",
    group: "new-task-defaults",
    action: { field: "repositoryScaffold", type: "string" },
    cli: singleSettingCli("--repository-scaffold"),
  }),
  defineSettingsField({
    path: ["delivery", "requireMerged"],
    ownership: repository,
    valueKind: "boolean",
    defaultValue: true,
    description: "Whether code task completion requires delivery to be merged into the target branch.",
    effect: "Code submissions stay incomplete until their recorded merge commit is on the configured target branch.",
    group: "delivery",
    action: { field: "deliveryRequireMerged", type: "boolean" },
    cli: { name: "--delivery-require-merged", kind: "single", enum: ["true", "false"] },
  }),
  defineSettingsField({
    path: ["delivery", "targetBranch"],
    ownership: repository,
    valueKind: "string",
    defaultValue: "main",
    pattern: "^(?!.*(?:\\.\\.|//|\\.$|/$))[A-Za-z0-9][A-Za-z0-9._/-]*$",
    description: "Target branch code tasks must reach before completion.",
    effect: "The merge annotation is accepted only when its commit is an ancestor of this branch.",
    group: "delivery",
    action: { field: "deliveryTargetBranch", type: "string" },
    cli: {
      name: "--delivery-target-branch",
      kind: "single",
      regex: "^(?!.*(?:\\.\\.|//|\\.$|/$))[A-Za-z0-9][A-Za-z0-9._/-]*$",
    },
  }),
  defineSettingsField({
    path: ["delivery", "targetRef"],
    ownership: repository,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: "^refs/(heads|remotes)/[A-Za-z0-9][A-Za-z0-9._/-]*$",
    description: "Optional complete Git ref used to verify delivery instead of the default origin target branch.",
    effect: "When set, the merge annotation is accepted only when its commit is an ancestor of this ref.",
    group: "delivery",
    action: { field: "deliveryTargetRef", type: "string" },
    cli: {
      name: "--delivery-target-ref",
      kind: "single",
      regex: "^refs/(heads|remotes)/[A-Za-z0-9][A-Za-z0-9._/-]*$",
    },
  }),
  defineSettingsField({
    path: ["hosting", "provider"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: undefined,
    optional: true,
    allowedValues: ["github", "gitlab"],
    description:
      "Hosting provider for repositories whose remote host does not identify GitHub or GitLab automatically.",
    effect: "Selects the provider adapter used for task delivery operations.",
    group: "hosting-gates",
    action: { field: "hostingProvider", type: "string" },
  }),
  defineSettingsField({
    path: ["hosting", "host"],
    ownership: repository,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: "^[a-zA-Z0-9.-]+(?::[0-9]+)?$",
    description: "Host name for the GitHub or GitLab instance used by this repository.",
    effect: "Combines with hosting.provider to identify self-hosted GitLab instances.",
    group: "hosting-gates",
    action: { field: "hostingHost", type: "string" },
  }),
  defineSettingsField({
    path: ["gates"],
    ownership: repository,
    valueKind: "gate-mappings",
    defaultValue: Object.freeze([] as readonly GateWitnessMappingV1[]),
    description: "Local command or manual mappings for generic completion gates.",
    effect: "Each generic completion gate uses its declared local witness; none disables that gate.",
    group: "hosting-gates",
    action: { field: "gates", type: "json-object-array", internal: true },
  }),
  defineSettingsField({
    path: ["closeout", "profile"],
    ownership: repository,
    valueKind: "enum",
    optional: true,
    defaultValue: undefined,
    allowedValues: closeoutProfiles,
    description: "How strict closeout is. Closeout is the final set of checks before a task is marked complete.",
    effect:
      "Unset follows the frozen domain defaults; standard turns the four checks off and strict turns all four on.",
    group: "review-closeout",
    action: { field: "closeoutProfile", type: "string" },
    cli: { name: "--closeout-profile", kind: "single", enum: closeoutProfiles },
  }),
  ...(["review", "consent", "factDisposition"] as const).map((gate) => {
    const suffix = `${gate[0]!.toUpperCase()}${gate.slice(1)}`;
    return defineSettingsField({
      path: ["closeout", "overrides", gate],
      ownership: repository,
      valueKind: "boolean",
      defaultValue: undefined,
      optional: true,
      ...CLOSEOUT_GATE_COPY[gate],
      group: "review-closeout",
      action: {
        field: `closeout${suffix}`,
        type: "boolean",
        project: "effective-closeout-gate",
      },
      cli: {
        name: `--closeout-${gate.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
        kind: "single",
        enum: ["true", "false"],
      },
    });
  }),
  defineSettingsField({
    path: ["agenda", "pinLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 30,
    minimum: 1,
    description: "Most items (tasks, decisions and the like) that can be pinned to the agenda at once.",
    effect: "Once this many are pinned, pinning another is refused until one is unpinned.",
    group: "capacity-agenda",
    action: { field: "agendaPinLimit", type: "number" },
    cli: { name: "--agenda-pin-limit", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["tasks", "wipLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_TASK_WIP_LIMIT,
    minimum: 1,
    description: "Most tasks that can be in progress at once.",
    effect: "Once this many are in progress, starting another is refused until one completes or is cancelled.",
    group: "capacity-agenda",
    action: { field: "wipLimit", type: "number" },
    cli: { name: "--wip-limit", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["tasks", "rootThreshold"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_TASK_ROOT_THRESHOLD,
    minimum: 1,
    description: "Direct subtask count at which a task counts as a work root: a container for its subtasks.",
    effect: "A task with this many direct subtasks and no work of its own stops counting toward the in-progress limit.",
    group: "capacity-agenda",
    action: { field: "rootThreshold", type: "number" },
    cli: { name: "--root-threshold", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["todos", "softLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_TODO_SOFT_LIMIT,
    minimum: 0,
    description:
      "Unfinished todos at which adding one more is worth a reminder to clean up (0 turns the reminder off).",
    effect:
      "Adding past this many still writes; the receipt gives the count and cleanup route. Writing is never blocked.",
    group: "capacity-agenda",
    action: { field: "todoSoftLimit", type: "number" },
    cli: { name: "--todo-soft-limit", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["worktree", "setup"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: Object.freeze([] as readonly string[]),
    pattern: worktreeSetupStepPattern,
    uniqueItems: true,
    description: "Steps run in order in each new task worktree before work starts, such as installing dependencies.",
    effect: "New worktrees run the new steps; a failing step stops the task from starting and is named with its log.",
    group: "worktree",
    action: { field: "worktreeSetup", type: "string-array" },
    cli: {
      name: "--worktree-setup",
      kind: "repeated",
      regex: `^(?:none|${worktreeSetupStepPattern.slice(1, -1)})$`,
      format: `built-in adapter (${worktreeSetupAdapters.join(", ")}), run: <command>, or none to clear`,
    },
    noneMeansEmpty: true,
    yamlStyle: "block-list",
  }),
  defineSettingsField({
    path: ["worktree", "setupStepTimeoutMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_WORKTREE_SETUP_STEP_TIMEOUT_MS,
    minimum: 1_000,
    description: "How long one worktree setup step may run before it fails, in milliseconds.",
    effect:
      "A step still running after this fails like any other: the start is refused and the step named with its log.",
    group: "worktree",
    action: { field: "worktreeSetupStepTimeoutMs", type: "number" },
    cli: { name: "--worktree-setup-step-timeout-ms", kind: "single", regex: "^[1-9][0-9]{3,}$" },
  }),
  defineSettingsField({
    path: ["tasks", "assignmentTtlMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 86_400_000,
    minimum: 1,
    description: "Default task assignment duration in milliseconds.",
    effect: "Applies to new assignments only; existing expiry and execution leases stay unchanged.",
    group: "new-task-defaults",
    action: { field: "taskAssignmentTtlMs", type: "number" },
    cli: { name: "--task-assignment-ttl-ms", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["fleet", "claim", "scope"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: "node",
    allowedValues: ["node", "reserved", "startable"],
    description: "Which eligible tasks nodes may claim automatically.",
    effect: "Node selects named nodes; reserved includes people and teams; startable also includes unassigned tasks.",
    group: "schedules-nodes",
    action: { field: "fleetClaimScope", type: "string" },
    cli: { name: "--fleet-claim-scope", kind: "single", enum: ["node", "reserved", "startable"] },
  }),
  defineSettingsField({
    path: ["runtime", "selectionStrategy"],
    ownership: repository,
    valueKind: "enum",
    defaultValue: "sticky",
    allowedValues: runtimeSelectionStrategies,
    description: "Same-tier runtime instance scheduling strategy; Agent declarations may override it.",
    effect: "Sticky reuses the first idle instance; lru balances active load then least-recent dispatch.",
    group: "schedules-nodes",
    action: { field: "runtimeSelectionStrategy", type: "string" },
    cli: { name: "--runtime-selection-strategy", kind: "single", enum: runtimeSelectionStrategies },
  }),
  defineSettingsField({
    path: ["runtime", "allowedInstances"],
    ownership: local,
    valueKind: "string-array",
    defaultValue: undefined,
    optional: true,
    pattern: settingValuePattern,
    uniqueItems: true,
    description: "Runtime instance ids this repository may use from the machine-level instance catalog.",
    effect: "Only enabled instances in this list can receive dispatches; an explicit empty list blocks all instances.",
    group: "schedules-nodes",
    action: { field: "runtimeAllowedInstances", type: "string-array" },
    cli: {
      name: "--runtime-allowed-instance",
      kind: "repeated",
      regex: settingValuePattern,
      format: "runtime instance ids, or none to block all machine instances",
    },
    noneMeansEmpty: true,
    yamlStyle: "block-list",
  }),
  defineSettingsField({
    path: ["runtime", "allowedKinds"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: undefined,
    optional: true,
    pattern: settingValuePattern,
    uniqueItems: true,
    description: "Runtime kinds available to this repository across nodes.",
    effect: "An explicit list restricts dispatch to those runtime kinds.",
    group: "schedules-nodes",
  }),
  defineSettingsField({
    path: ["runtime", "allowedModels"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: undefined,
    optional: true,
    uniqueItems: true,
    description: "Runtime models available to this repository across nodes.",
    effect: "An explicit list restricts dispatch to those runtime models.",
    group: "schedules-nodes",
  }),
  defineSettingsField({
    path: ["runtimeAgentBindings"],
    ownership: local,
    valueKind: "runtime-agent-bindings",
    defaultValue: undefined,
    optional: true,
    description: "Instance pins and ordered preferences for individual Agents on this node.",
    effect: "A binding changes the instance selection for that Agent in this repository.",
    group: "schedules-nodes",
  }),
  defineSettingsField({
    path: ["runtime", "commandInterceptions"],
    ownership: repository,
    valueKind: "command-interceptions",
    action: { field: "runtimeCommandInterceptions", type: "json-object-array" },
    cli: { name: "--runtime-command-interceptions", kind: "single", projection: "json-object-array" },
    defaultValue: Object.freeze([] as readonly CommandInterception[]),
    description: "Named shell deny patterns or reviewed exact commands, optionally scoped to an Agent id.",
    effect:
      "Deny patterns use native hooks; reviewed commands need Claude workspace-write and keep sandbox and HA checks.",
    group: "worker-permissions",
  }),
  defineSettingsField({
    path: ["runtime", "agentSkills"],
    ownership: repository,
    valueKind: "string-array",
    defaultValue: Object.freeze([] as readonly string[]),
    pattern: settingValuePattern,
    uniqueItems: true,
    description: "Skill directories this repository adds to every Agent dispatch it serves.",
    effect:
      "Repository skills mount beside the Agent's own; a declared id wins; a missing directory still fails dispatch.",
    group: "agent-skills",
    action: { field: "runtimeAgentSkills", type: "string-array" },
    cli: {
      name: "--runtime-agent-skill",
      kind: "repeated",
      regex: settingValuePattern,
      format: "skill directories containing SKILL.md, relative to the repository",
    },
    noneMeansEmpty: true,
    yamlStyle: "block-list",
  }),
  defineSettingsField({
    path: ["runtime", "dispatchUsageLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description: "Maximum total tokens (input plus output) one dispatch may consume; 0 disables the limit.",
    effect:
      "The owning node stops the provider and settles the dispatch as failed once consumption exceeds this limit.",
    group: "schedules-nodes",
    action: { field: "runtimeDispatchUsageLimit", type: "number" },
    cli: { name: "--runtime-dispatch-usage-limit", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "executionUsageLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description: "Maximum total tokens across implementation dispatches in one Execution; 0 disables the limit.",
    effect: "Refuses recovery and provider fallback at this cumulative limit; reviewer dispatches do not count.",
    group: "schedules-nodes",
    action: { field: "runtimeExecutionUsageLimit", type: "number" },
    cli: { name: "--runtime-execution-usage-limit", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "deviceUsageLimit"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description:
      "Maximum cumulative total tokens one edge device may consume in this repository; 0 disables the limit.",
    effect:
      "Once reached, the center refuses subsequent model dispatches and automatic task claims from that device while reporting any single-run overage.",
    group: "schedules-nodes",
    action: { field: "runtimeDeviceUsageLimit", type: "number" },
    cli: { name: "--runtime-device-usage-limit", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "deviceSpendLimitCents"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description:
      "Maximum cumulative model spend in US cents one edge device may consume in this repository; 0 disables the limit.",
    effect:
      "Once reached, the center refuses subsequent model dispatches and automatic task claims from that device while reporting any single-run overage.",
    group: "schedules-nodes",
    action: { field: "runtimeDeviceSpendLimitCents", type: "number" },
    cli: { name: "--runtime-device-spend-limit-cents", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerMaxRetries"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 3,
    minimum: 0,
    description: "Maximum additional provider retry rounds for one dispatch attempt group.",
    effect: "After all eligible instances are unavailable, retry the same attempt group at most this many rounds.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderMaxRetries", type: "number" },
    cli: { name: "--runtime-provider-max-retries", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerRoundBackoffBaseSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 5,
    minimum: 0,
    description: "Initial delay between provider retry rounds, in seconds.",
    effect: "The delay doubles between rounds until the configured round backoff ceiling.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderRoundBackoffBaseSeconds", type: "number" },
    cli: { name: "--runtime-provider-round-backoff-base-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerRoundBackoffMaxSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 60,
    minimum: 0,
    description: "Maximum delay between provider retry rounds, in seconds.",
    effect: "Caps the exponential delay before another provider retry round.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderRoundBackoffMaxSeconds", type: "number" },
    cli: { name: "--runtime-provider-round-backoff-max-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerCooldownBaseSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 30,
    minimum: 0,
    description: "Initial local cooldown after a provider failure without a reset time, in seconds.",
    effect: "A failed instance is skipped until this cooldown expires, with later failures increasing it.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderCooldownBaseSeconds", type: "number" },
    cli: { name: "--runtime-provider-cooldown-base-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerCooldownMaxSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 300,
    minimum: 0,
    description: "Maximum local cooldown after a provider failure without a reset time, in seconds.",
    effect: "Caps exponential local cooldown while preserving provider supplied reset times.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderCooldownMaxSeconds", type: "number" },
    cli: { name: "--runtime-provider-cooldown-max-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerFreezeAfter"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 5,
    minimum: 1,
    description: "Consecutive provider failures before a node freezes an instance.",
    effect: "Only provider failures count toward the threshold; candidate skips and task failures do not.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderFreezeAfter", type: "number" },
    cli: { name: "--runtime-provider-freeze-after", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerFreezeDurationSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 1800,
    minimum: 0,
    description: "Automatic recovery duration for a temporarily frozen provider, in seconds.",
    effect: "A temporarily frozen instance becomes eligible again after this duration.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderFreezeDurationSeconds", type: "number" },
    cli: { name: "--runtime-provider-freeze-duration-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerMaxWaitSeconds"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 300,
    minimum: 0,
    description: "Maximum cumulative provider-unavailable wait for one dispatch, in seconds.",
    effect: "The attempt group stops waiting when this budget or the task deadline is reached.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderMaxWaitSeconds", type: "number" },
    cli: { name: "--runtime-provider-max-wait-seconds", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["runtime", "providerHandshakeTimeoutMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_PROVIDER_HANDSHAKE_TIMEOUT_MS,
    minimum: 1_000,
    description: "How long an ACP provider may take to answer one handshake request, in milliseconds.",
    effect:
      "Slow container or model hosts that exceed this fail the dispatch at startup; raise it instead of retrying.",
    group: "schedules-nodes",
    action: { field: "runtimeProviderHandshakeTimeoutMs", type: "number" },
    cli: { name: "--runtime-provider-handshake-timeout-ms", kind: "single", regex: "^[1-9][0-9]{3,}$" },
  }),
  defineSettingsField({
    path: ["runtime", "stallTimeoutMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_RUNTIME_STALL_TIMEOUT_MS,
    minimum: 10_000,
    description: "Maximum time a dispatch may go without provider or workspace progress, in milliseconds.",
    effect: "Without an in-flight tool call or live child, silence settles as dispatch_stalled; no provider fallback.",
    group: "schedules-nodes",
    action: { field: "runtimeStallTimeoutMs", type: "number" },
    cli: { name: "--runtime-stall-timeout-ms", kind: "single", regex: "^[1-9][0-9]{4,}$" },
  }),
  defineSettingsField({
    path: ["schedule", "admissionWindowMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 60_000,
    minimum: 1_000,
    description: "How late a scheduled run may still start when nothing was awake at its due time, in milliseconds.",
    effect:
      "Raise it and a run just missed during sleep or a restart still starts on wake; later ones count as missed.",
    group: "schedules-nodes",
    action: { field: "scheduleAdmissionWindowMs", type: "number" },
    cli: { name: "--schedule-admission-window-ms", kind: "single", regex: "^[1-9][0-9]{3,}$" },
  }),
  defineSettingsField({
    path: ["storage", "backupExecutionLimitMs"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_BACKUP_EXECUTION_LIMIT_MS,
    minimum: 60_000,
    description: "How long one scheduled backup run may take end to end, in milliseconds.",
    effect: "A backup still running past this limit is stopped and settles failed; raise it for large ledgers.",
    group: "storage-backup",
    action: { field: "storageBackupExecutionLimitMs", type: "number" },
    cli: { name: "--storage-backup-execution-limit-ms", kind: "single", regex: "^[1-9][0-9]{4,}$" },
  }),
  defineSettingsField({
    path: ["fleetBackup", "enabled"],
    ownership: local,
    valueKind: "boolean",
    defaultValue: false,
    description: "Whether this node is configured for the Fleet backup role.",
    effect: "Records the role on this node and repository only.",
    group: "storage-backup",
    action: { field: "fleetBackupEnabled", type: "boolean" },
    cli: { name: "--fleet-backup-enabled", kind: "single", enum: ["true", "false"] },
  }),
  defineSettingsField({
    path: ["fleetBackup", "retentionCount"],
    ownership: local,
    valueKind: "integer",
    defaultValue: DEFAULT_FLEET_BACKUP_RETENTION,
    minimum: 1,
    description: "Number of complete Fleet backup cuts to retain on this node.",
    effect: "Stores this node's desired retention count.",
    group: "storage-backup",
    action: { field: "fleetBackupRetentionCount", type: "number" },
    cli: { name: "--fleet-backup-retention-count", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["fleetBackup", "encryptionKeyEnv"],
    ownership: local,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
    description: "Name of the environment variable for this node's Fleet backup key.",
    effect: "Stores the variable name on this node.",
    group: "storage-backup",
    action: { field: "fleetBackupEncryptionKeyEnv", type: "string" },
    cli: { name: "--fleet-backup-encryption-key-env", kind: "single" },
  }),
  defineSettingsField({
    path: ["restoreDrillRetention"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_RESTORE_DRILL_RETENTION,
    minimum: 1,
    description: "How many successful restore drills are kept. A drill restores a backup to prove it works.",
    effect: "Only this many of the latest successful drills are kept; older ones are deleted.",
    group: "storage-backup",
    action: { field: "restoreDrillRetention", type: "number" },
    cli: { name: "--restore-drill-retention", kind: "single", regex: "^[1-9][0-9]*$" },
  }),
  defineSettingsField({
    path: ["dispatchArchive", "retentionDays"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: DEFAULT_DISPATCH_ARCHIVE_RETENTION_DAYS,
    minimum: 0,
    description: "How many days a finished dispatch's archived record is kept before the daemon deletes it.",
    effect: "Older archived records are deleted when the repository opens on the daemon; 0 disables age deletion.",
    group: "dispatch-storage",
    action: { field: "dispatchArchiveRetentionDays", type: "number" },
    cli: { name: "--dispatch-archive-retention-days", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["dispatchArchive", "retentionBytes"],
    ownership: repository,
    valueKind: "integer",
    defaultValue: 0,
    minimum: 0,
    description: "Total bytes the archived dispatch records may occupy before the oldest are deleted.",
    effect: "Once the archive grows past this, the oldest archived records are deleted; 0 sets no size limit.",
    group: "dispatch-storage",
    action: { field: "dispatchArchiveRetentionBytes", type: "number" },
    cli: { name: "--dispatch-archive-retention-bytes", kind: "single", regex: "^[0-9]+$" },
  }),
  defineSettingsField({
    path: ["residentCeoProfilesJson"],
    ownership: local,
    valueKind: "string",
    defaultValue: undefined,
    optional: true,
    description:
      "Daemon-managed Phase 1 Resident CEO profile state (serialized via RepoWriter with per-principal CAS; replaceable via ResidentCeoProfileStore in Phase 2).",
    effect:
      "Retains principal-scoped profiles in this repository's local settings without replicating to shared history.",
    group: "schedules-nodes",
    action: { field: "residentCeoProfilesJson", type: "string", internal: true },
  }),
] as const);

type DeclaredValue<Declaration extends SettingsFieldDeclaration> = Declaration["valueKind"] extends "enum"
  ? Declaration extends { readonly allowedValues: readonly (infer Value extends string)[] }
    ? Value
    : string
  : Declaration["valueKind"] extends "integer"
    ? number
    : Declaration["valueKind"] extends "boolean"
      ? boolean
      : Declaration["valueKind"] extends "string-array"
        ? readonly string[]
        : Declaration["valueKind"] extends "gate-mappings"
          ? readonly GateWitnessMappingV1[]
          : Declaration["valueKind"] extends "command-interceptions"
            ? readonly CommandInterception[]
            : Declaration["valueKind"] extends "runtime-agent-bindings"
              ? readonly RuntimeAgentBinding[]
              : string;

type DeclaredPath<Path extends readonly string[], Value, Optional extends boolean> = Path extends readonly [
  infer Head extends string,
  ...infer Tail extends string[],
]
  ? Tail extends []
    ? Optional extends true
      ? { readonly [Key in Head]?: Value }
      : { readonly [Key in Head]: Value }
    : Optional extends true
      ? { readonly [Key in Head]?: DeclaredPath<Tail, Value, true> }
      : { readonly [Key in Head]: DeclaredPath<Tail, Value, false> }
  : unknown;

type DeclaredField<
  Declaration,
  Ownership extends SettingsFieldOwnership,
> = Declaration extends SettingsFieldDeclaration & {
  readonly ownership: Ownership;
  readonly path: infer Path extends readonly string[];
}
  ? DeclaredPath<Path, DeclaredValue<Declaration>, Declaration extends { readonly optional: true } ? true : false>
  : never;

type UnionToIntersection<Union> = (Union extends unknown ? (value: Union) => void : never) extends (
  value: infer Intersection,
) => void
  ? Intersection
  : never;

export type DeclaredSettingsFields<Ownership extends SettingsFieldOwnership> = UnionToIntersection<
  DeclaredField<(typeof SETTINGS_FIELD_DECLARATIONS)[number], Ownership>
>;

export function settingsFieldLabel(actionField: string): string {
  const declarations: readonly SettingsFieldDeclaration[] = SETTINGS_FIELD_DECLARATIONS;
  const declaration = declarations.find(
    (candidate) => (candidate as SettingsFieldDeclaration).action?.field === actionField,
  );
  if (!declaration) throw new Error(`Unknown Settings action field ${actionField}.`);
  return `settings.${declaration.path.join(".")}`;
}

export const AGENDA_PIN_LIMIT_SETTING = settingsFieldLabel("agendaPinLimit");

export function settingsActionInputFieldsFromDeclarations(
  declarations: readonly SettingsFieldDeclaration[],
): readonly EntityActionInputField[] {
  const fields = new Map<string, EntityActionInputField>();
  for (const declaration of declarations) {
    const action = declaration.action;
    if (!action || action.internal || fields.has(action.field)) continue;
    fields.set(
      action.field,
      Object.freeze({
        field: action.field,
        description: declaration.description,
        type: action.type,
        required: false,
        ...(declaration.allowedValues ? { enum: Object.freeze([...declaration.allowedValues]) } : {}),
      }),
    );
  }
  return Object.freeze([...fields.values()]);
}

export function settingsCliInputFieldsFromDeclarations(
  declarations: readonly SettingsFieldDeclaration[],
): readonly SettingsCliInputField[] {
  const fields = new Map<string, SettingsCliInputField>();
  for (const declaration of declarations) {
    if (!declaration.action || !declaration.cli || fields.has(declaration.action.field)) continue;
    fields.set(
      declaration.action.field,
      Object.freeze({
        field: declaration.action.field,
        description: declaration.description,
        group: declaration.group,
        effect: declaration.effect,
        ...declaration.cli,
        ...(declaration.cli.regex === undefined &&
        declaration.cli.projection !== "json-object" &&
        declaration.valueKind === "string" &&
        declaration.pattern
          ? { regex: declaration.pattern }
          : {}),
        ...(declaration.cli.projection === undefined && declaration.valueKind === "integer"
          ? { projection: "number" as const }
          : {}),
        ...(declaration.cli.projection === undefined && declaration.valueKind === "boolean"
          ? { projection: "boolean" as const }
          : {}),
      }),
    );
  }
  return Object.freeze([...fields.values()]);
}

/** Group/effect/default per action field for the GUI settings page; one row per rendered field. */
export function settingsFieldPresentationFromDeclarations(
  declarations: readonly SettingsFieldDeclaration[],
): readonly SettingsFieldPresentation[] {
  const rows = new Map<string, SettingsFieldPresentation>();
  for (const declaration of declarations) {
    const action = declaration.action;
    if (!action || action.internal) continue;
    const existing = rows.get(action.field);
    if (existing && existing.group !== declaration.group)
      throw new Error(`Settings action field ${action.field} spans groups ${existing.group} and ${declaration.group}.`);
    if (existing) continue;
    rows.set(
      action.field,
      Object.freeze({
        field: action.field,
        ownership: declaration.ownership,
        group: declaration.group,
        effect: declaration.effect,
        ...(declaration.defaultValue !== undefined ? { defaultValue: declaration.defaultValue } : {}),
      }),
    );
  }
  return Object.freeze([...rows.values()]);
}

export const SETTINGS_FIELD_PRESENTATION: readonly SettingsFieldPresentation[] =
  settingsFieldPresentationFromDeclarations(SETTINGS_FIELD_DECLARATIONS);
