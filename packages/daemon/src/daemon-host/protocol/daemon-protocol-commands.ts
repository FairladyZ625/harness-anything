import {
  cliInput,
  defineCliCommand,
  defineCenterForwardWriteCommand,
  defineHostAdminCommand,
  defineRepoReadCommand,
  defineEdgeReplicaQueryOnlyReadCommand,
  generatedSettingsFieldProtocolProjection,
  presetCommands,
  presetMethods,
  type CliInputGroup,
} from "@harness-anything/preset/internal/preset-command-contract";
import type { EntityActionContract, EntityActionInputField } from "@harness-anything/kernel";
import { dossierContentMaxBytes } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { todoProtocolCommands } from "./daemon-protocol-commands-todo.ts";
import { agentProtocolCommands } from "./daemon-protocol-commands-agent.ts";
import { assignmentProtocolCommands } from "./daemon-protocol-commands-assignment.ts";
import { decisionLifecycleProtocolCommands } from "./daemon-protocol-commands-decision-lifecycle.ts";
import { decisionRelationProtocolCommands } from "./daemon-protocol-commands-decision-relations.ts";
import { docFactProtocolCommands } from "./daemon-protocol-commands-doc-fact.ts";
import { eventProtocolCommands } from "./daemon-protocol-commands-event.ts";
import { runtimeConfigProtocolCommands } from "./daemon-protocol-commands-runtime-config.ts";
import { providerProtocolCommands } from "./daemon-protocol-commands-provider.ts";
import { runtimeFleetProtocolCommands, scheduleProtocolCommands } from "./daemon-protocol-commands-runtime-fleet.ts";
import { taskSurfaceProtocolCommands } from "./daemon-protocol-commands-task-surface.ts";
import {
  taskCommandsWithoutDocumentChanges,
  taskCompleteCarriesDocumentChanges,
  taskExecutionProtocolCommands,
} from "./daemon-protocol-commands-task.ts";
export { taskCommandsWithoutDocumentChanges, taskCompleteCarriesDocumentChanges };
import { peopleProtocolCommands } from "./daemon-protocol-commands-people.ts";
import { relationProtocolCommands } from "./daemon-protocol-commands-relation.ts";
import {
  daemonActionRoutes,
  residentCeoDelegationMethods,
  interactiveRpcMethods,
  daemonStreamFacets,
  providerMethods,
  runtimeInstanceAuthMethods,
  runtimeInstanceMethods,
} from "./daemon-protocol-action-routes.ts";
import { daemonReadRoutes } from "./daemon-protocol-read-routes.ts";
import { DaemonProtocolContractError, type JsonObject } from "./json-rpc-types.ts";
import { declaredActionClass, optionalEnum, shape } from "./daemon-protocol-results.ts";
import {
  AGENDA_PIN_CRITERIA,
  daemonRepoModeWords,
  residentCeoApprovalGateModeWords,
  residentCeoCallerKindWords,
  residentCeoDelegationStatusWords,
  residentCeoExecutionPolicyWords,
  residentCeoHistoryCauseFilterWords,
  residentCeoModeWords,
  residentCeoProposalStatusWords,
} from "./daemon-protocol-vocabulary.ts";

const slotInput = cliInput(
  "--slot",
  "single",
  true,
  { code: "missing_field" },
  {
    field: "slotId",
    pathKind: "non-path",
    description: "Declared dossier slot id.",
  },
);
const watermarkInput = (name: string, required: boolean, description: string) =>
  cliInput(
    name,
    "single",
    required,
    { code: "invalid_field" },
    {
      pathKind: "non-path",
      regex: "^(?:0|[1-9][0-9]*)$",
      projection: "number",
      description,
    },
  );

const dossierProtocolCommands = Object.freeze([
  defineRepoReadCommand({
    id: "dossier-status",
    phase: "LivingDossier",
    path: ["dossier", "status"],
    summary: "List dossier slots, accepted watermarks and due triggers.",
    method: "repo.task.read",
    inputs: [],
  }),
  defineRepoReadCommand({
    id: "dossier-context",
    phase: "LivingDossier",
    path: ["dossier", "context"],
    summary: "Read the next bounded page of source changes for a dossier slot.",
    method: "repo.task.read",
    inputs: [
      slotInput,
      watermarkInput("--after-watermark", false, "Resume in-memory paging after this scanned watermark."),
      watermarkInput("--max-watermark", false, "Keep an earlier source cut fixed across pages."),
      cliInput(
        "--bootstrap",
        "boolean",
        false,
        { code: "invalid_field" },
        {
          description: "Seed catch-up context from bounded current projections plus the tail event window.",
        },
      ),
    ],
  }),
  defineCenterForwardWriteCommand({
    id: "dossier-synthesize",
    phase: "LivingDossier",
    path: ["dossier", "synthesize"],
    summary: "Accept a validated Markdown or HTML update through the canonical writer.",
    method: "repo.dossier.synthesize",
    payloadFields: [
      { field: "slotId", type: "string", required: true },
      { field: "expectedWatermark", type: "number", required: true },
      { field: "watermark", type: "number", required: true },
      { field: "body", type: "string", required: true },
      { field: "scheduleId", type: "string", required: false },
      { field: "claimFence", type: "string", required: false },
      { field: "idempotencyKey", type: "string", required: false },
    ],
    inputs: [
      slotInput,
      watermarkInput("--expected-watermark", true, "Slot watermark returned by dossier context."),
      watermarkInput("--watermark", true, "Next watermark returned by dossier context."),
      cliInput(
        "--body-file",
        "single",
        true,
        { code: "missing_field" },
        {
          codec: { kind: "text-file", target: "body", maxBytes: dossierContentMaxBytes },
          wire: { omit: true },
          pathKind: "workspace-file",
          zeroHit: "not-a-selection",
          description: "Read synthesized Markdown or HTML from a local file.",
        },
      ),
      cliInput(
        "--schedule-id",
        "single",
        false,
        { code: "invalid_field" },
        {
          pathKind: "non-path",
          requires: ["--claim-fence"],
          description: "Schedule owning this synthesis.",
        },
      ),
      cliInput(
        "--claim-fence",
        "single",
        false,
        { code: "invalid_field" },
        {
          pathKind: "non-path",
          requires: ["--schedule-id"],
          description: "Active occurrence claim fence.",
        },
      ),
      cliInput("--idempotency-key", "single", false, { code: "invalid_field" }, { pathKind: "non-path" }),
    ],
  }),
]);

const settingsWriteTopology = {
    commandClass: "repo-write" as const,
    admission: {
      local: "direct" as const,
      "remote-proxy": "rejected" as const,
      "remote-center": "direct" as const,
      "remote-edge": "via-center-forward" as const,
    },
  },
  declaredSettingsInputs = generatedSettingsFieldProtocolProjection.cliInputs.map((input) =>
    cliInput(
      input.name,
      input.kind,
      false,
      { code: "invalid_field" },
      {
        pathKind: "non-path",
        field: input.field,
        description: input.description,
        effect: input.effect,
        group: input.group,
        ...(input.regex ? { regex: input.regex } : {}),
        ...(input.enum ? { enum: input.enum } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.projection ? { projection: input.projection } : {}),
      },
    ),
  ),
  // Annotated locally so the emitted command type references the named import instead of the
  // generator's literal tuple (which declaration emit cannot name portably).
  settingsInputGroups = generatedSettingsFieldProtocolProjection.groups as readonly CliInputGroup[],
  settingsProtocolCommands = Object.freeze([
    defineEdgeReplicaQueryOnlyReadCommand({
      id: "settings-read",
      actionKind: "settings-read",
      phase: "Settings-Kind",
      path: ["settings", "read"],
      summary: "Read the repository Settings entity from the canonical projection.",
      method: "repo.task.read",
      inputs: [],
    }),
    defineEdgeReplicaQueryOnlyReadCommand({
      id: "settings-show",
      actionKind: "settings-read",
      hiddenSince: "2026-11-05",
      phase: "Settings-Kind",
      path: ["settings", "show"],
      summary: "Alias of settings read: show the repository Settings entity from the canonical projection.",
      method: "repo.task.read",
      inputs: [],
    }),
    defineCliCommand({
      id: "settings-update",
      actionKind: "settings-update",
      phase: "Settings-Kind",
      path: ["settings", "update"],
      summary: "Update the Settings-owned harness.yaml facet through the canonical writer.",
      method: "repo.task.run",
      inputs: [
        ...declaredSettingsInputs,
        cliInput(
          "--gates-from-document",
          "boolean",
          false,
          { code: "invalid_field" },
          {
            format: "import the settings.gates block declared in harness.yaml",
            // One-shot gates import: it shares the gates presentation group rather than trailing
            // with the mechanical --expected-version/--idempotency-key inputs.
            group: "hosting-gates",
          },
        ),
        cliInput(
          "--expected-version",
          "single",
          false,
          {
            code: "invalid_field",
          },
          { pathKind: "non-path", regex: "^(?:0|[1-9][0-9]*)$", projection: "number" as const },
        ),
        cliInput(
          "--idempotency-key",
          "single",
          false,
          {
            code: "invalid_field",
          },
          { pathKind: "non-path" },
        ),
      ],
      inputGroups: settingsInputGroups,
      ...settingsWriteTopology,
    }),
  ]);

const doctorProtocolCommands = Object.freeze([
  defineRepoReadCommand({
    id: "doctor-health",
    actionKind: "doctor-health",
    phase: "W3",
    path: ["doctor", "health"],
    summary:
      "Run the read-only repository health checks behind ha doctor: delivered cuts, executor " +
      "attribution, orphan leases, WIP pressure, caller-visible doc debt, and build drift.",
    method: "repo.task.read",
    inputs: [],
  }),
]);
const entityPinProtocolCommands = Object.freeze([
  defineCliCommand({
    id: "entity-pin",
    phase: "Entity-Pin",
    path: ["pin", "<entity-ref>"],
    summary: `Pin an existing entity only when it is ${AGENDA_PIN_CRITERIA}.`,
    method: "repo.task.run",
    inputs: [],
    ...settingsWriteTopology,
  }),
  defineCliCommand({
    id: "entity-unpin",
    phase: "Entity-Pin",
    path: ["unpin", "<entity-ref>"],
    summary: "Remove an entity from the repository agenda pins.",
    method: "repo.task.run",
    inputs: [],
    ...settingsWriteTopology,
  }),
]);

export const PEER_BODY_MAX_LENGTH = 32 * 1024;
const peerBodyWire: EntityActionInputField["wire"] = { maxLength: PEER_BODY_MAX_LENGTH };

const peerCliText = (
  field: string,
  required: boolean,
  flag?: string,
  wire?: EntityActionInputField["wire"],
): EntityActionInputField => ({
  field,
  type: "string",
  required,
  ...(flag ? { cli: { name: flag, kind: "single", error: { code: "invalid_field" } } } : {}),
  ...(wire ? { wire } : {}),
});
const peerCliBool = (field: string, flag: string): EntityActionInputField => ({
  field,
  type: "boolean",
  required: false,
  cli: { name: flag, kind: "boolean", error: { code: "invalid_field" } },
});
const peerCliNum = (field: string, flag: string): EntityActionInputField => ({
  field,
  type: "number",
  required: false,
  cli: { name: flag, kind: "single", error: { code: "invalid_field" }, projection: "number" },
});
const peerCliIdempotency = peerCliText("idempotencyKey", false, "--idempotency-key");
const peerCliRequestId = peerCliText("requestId", true);

const peerProtocolCommands = (
  [
    {
      id: "ask",
      read: false,
      summary: "Send a structured PeerRequest to another principal with atomic Inbox wakeup.",
      fields: [
        peerCliText("toPersonId", true, "--to"),
        peerCliText("summary", true, "--summary", peerBodyWire),
        peerCliText("claim", true, "--claim", peerBodyWire),
        peerCliText("requestedAction", true, "--action", peerBodyWire),
        peerCliText("requestKind", false, "--kind"),
        peerCliText("workId", false, "--work"),
        peerCliText("lane", false, "--lane"),
        peerCliText("anchorRef", false, "--anchor-ref"),
        peerCliText("rootCause", false, "--root-cause", peerBodyWire),
        peerCliText("verification", false, "--verification", peerBodyWire),
        peerCliText("fromPersonId", false, "--from-person-id"),
        peerCliText("nodeId", false, "--node-id"),
        peerCliText("sessionHint", false, "--session-hint"),
        peerCliIdempotency,
      ],
    },
    {
      id: "delegate",
      read: false,
      summary:
        "Delegate work to another principal as a PeerRequest (intent=delegate) with atomic Inbox wakeup; Phase 1 resident CEO replies with read-only assessment and proposed next action.",
      fields: [
        peerCliText("toPersonId", true, "--to"),
        peerCliText("summary", true, "--title", peerBodyWire),
        peerCliText("claim", false, "--claim", peerBodyWire),
        peerCliText("requestedAction", false, "--action", peerBodyWire),
        peerCliText("workId", false, "--work"),
        peerCliText("lane", false, "--lane"),
        peerCliIdempotency,
      ],
      actionKind: "peer-ask",
      actionDefaults: { requestKind: "delegate" },
    },
    {
      id: "reply",
      read: false,
      summary: "Reply to, complete, or reject a PeerRequest under Tier-A authorization ceilings.",
      fields: [
        peerCliRequestId,
        peerCliText("claim", false, "--claim", peerBodyWire),
        peerCliText("requestedAction", false, "--action", peerBodyWire),
        peerCliText("outcome", false, "--outcome"),
        peerCliText("reason", false, "--reason", peerBodyWire),
        peerCliText("operation", false, "--operation"),
        peerCliBool("preflightPassed", "--preflight-passed"),
        peerCliBool("humanConfirmed", "--human-confirmed"),
        peerCliBool("draftOnly", "--draft-only"),
        peerCliText("rootCause", false, "--root-cause", peerBodyWire),
        peerCliText("verification", false, "--verification", peerBodyWire),
        peerCliIdempotency,
      ],
    },
    {
      id: "watch",
      read: true,
      summary: "Wait for causally ready interactive_watch PeerRequest or reply frames for this principal.",
      fields: [
        peerCliBool("once", "--once"),
        peerCliText("workId", false, "--work"),
        peerCliText("replyTo", false, "--reply-to"),
        peerCliText("lane", false, "--lane"),
        peerCliNum("timeoutMs", "--timeout-ms"),
      ],
    },
    {
      id: "inbox",
      read: true,
      summary: "List interactive_watch peer Inbox items and PeerRequest snapshots for this principal.",
      fields: [
        peerCliText("state", false, "--state"),
        peerCliText("requestKind", false, "--kind"),
        peerCliText("workId", false, "--work"),
        peerCliText("lane", false, "--lane"),
        peerCliBool("sent", "--sent"),
        peerCliNum("limit", "--limit"),
      ],
    },
    {
      id: "promote",
      read: false,
      summary: "Promote a PeerRequest into a formal HA task under an existing work atomically.",
      fields: [
        peerCliRequestId,
        peerCliText("work", true, "--work"),
        peerCliText("title", false, "--title"),
        peerCliIdempotency,
      ],
    },
    {
      id: "handoff",
      read: false,
      summary: "Bundle local WIP state and receipts into a ContinuationPacket and hand off to a peer CEO.",
      fields: [
        peerCliText("targetId", true),
        peerCliText("toPersonId", true, "--to"),
        peerCliText("summary", false, "--summary", peerBodyWire),
        peerCliText("nextAction", false, "--next-action", peerBodyWire),
        peerCliText("blockingGate", false, "--blocking-gate", peerBodyWire),
        peerCliNum("prNumber", "--pr-number"),
        peerCliText("workId", false, "--work"),
        peerCliText("lane", false, "--lane"),
        peerCliText("wipCommitSha", false, "--wip-commit-sha"),
        peerCliText("bundlePath", false, "--bundle-path"),
        peerCliText("fromPersonId", false, "--from-person-id"),
        peerCliText("nodeId", false, "--node-id"),
        peerCliIdempotency,
      ],
    },
    {
      id: "accept-handoff",
      read: false,
      summary: "Atomically transfer an active Execution lease and stewardshipEpoch from a peer handoff request.",
      fields: [
        peerCliRequestId,
        peerCliText("nodeId", false, "--node-id"),
        peerCliBool("materializeWorktree", "--materialize-worktree"),
        peerCliNum("ttlMs", "--ttl-ms"),
        peerCliIdempotency,
      ],
    },
    {
      id: "takeover",
      read: false,
      summary:
        "Force-takeover an active Execution from a disconnected node with stewardshipEpoch fencing and L1 confirmation.",
      fields: [
        peerCliText("targetId", true),
        peerCliText("reason", true, "--reason", peerBodyWire),
        peerCliBool("humanConfirmed", "--human-confirmed"),
        peerCliText("nodeId", false, "--node-id"),
        peerCliNum("thresholdMs", "--threshold-ms"),
        peerCliNum("ttlMs", "--ttl-ms"),
        peerCliIdempotency,
      ],
    },
    {
      id: "checkpoint",
      read: false,
      summary:
        "Record a lightweight milestone WIP commit/bundle checkpoint on an active Execution under stewardshipEpoch fencing.",
      fields: [
        peerCliText("targetId", true),
        peerCliText("wipCommitSha", false, "--wip-commit-sha"),
        peerCliText("bundlePath", false, "--bundle-path"),
        peerCliText("receiptRef", false, "--receipt-ref"),
        peerCliNum("stewardshipEpoch", "--stewardship-epoch"),
        peerCliText("nodeId", false, "--node-id"),
        peerCliIdempotency,
      ],
    },
  ] as const
).map(({ id, read, summary, fields, ...routeOptions }) => {
  const hasPositional =
      id === "reply" ||
      id === "promote" ||
      id === "handoff" ||
      id === "accept-handoff" ||
      id === "takeover" ||
      id === "checkpoint",
    isTargetPositional = id === "handoff" || id === "takeover" || id === "checkpoint",
    positionalName = isTargetPositional ? "<target-id>" : "<request-id>",
    positionalField = isTargetPositional ? "targetId" : "requestId";
  const command = {
    id: `peer-${id}`,
    phase: "W3",
    path: hasPositional ? ["peer", id, positionalName] : ["peer", id],
    summary,
    method: read ? "repo.task.read" : "repo.task.run",
    repositoryRead: read,
    ...routeOptions,
    positional: hasPositional ? positionalField : undefined,
    positionalInputs: hasPositional ? [{ name: positionalName, pathKind: "non-path", pathReader: "none" }] : [],
    inputs: (fields as readonly EntityActionInputField[]).flatMap((field) =>
      field.cli
        ? [
            cliInput(field.cli.name, field.cli.kind, field.required, field.cli.error, {
              pathKind: "non-path",
              field: field.field,
              ...(field.cli.projection ? { projection: field.cli.projection } : {}),
              ...(field.wire ? { wire: field.wire } : {}),
            }),
          ]
        : [],
    ),
    payloadFields: (fields as readonly EntityActionInputField[]).filter((field) => !field.cli),
  };
  return read ? defineEdgeReplicaQueryOnlyReadCommand(command) : defineCenterForwardWriteCommand(command);
});

const residentCeoSubmissionInputs = [
  cliInput("--message", "single", true, { code: "invalid_field" }, { field: "message", pathKind: "non-path" }),
  cliInput(
    "--idempotency-key",
    "single",
    false,
    { code: "invalid_field" },
    { field: "idempotencyKey", pathKind: "non-path" },
  ),
  cliInput("--caller-id", "single", false, { code: "invalid_field" }, { field: "callerId", pathKind: "non-path" }),
  cliInput(
    "--caller-kind",
    "single",
    false,
    { code: "invalid_field" },
    { field: "callerKind", pathKind: "non-path", enum: residentCeoCallerKindWords },
  ),
] as const;
const residentCeoChatInputs = [
  ...residentCeoSubmissionInputs,
  cliInput("--detach", "boolean", false, { code: "invalid_field" }, { field: "detach" }),
] as const;

const residentCeoProtocolCommands = Object.freeze([
  defineHostAdminCommand({
    id: "ceo-config",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "config"],
    summary:
      "Configure the signed-in person's resident CEO provider instance, model, heartbeat interval, and trust mode (--mode advisory|supervised|autonomous; default: advisory).",
    method: "repo.residentCeo.config",
    payloadFields: [],
    inputs: [
      cliInput(
        "--instance",
        "single",
        true,
        { code: "invalid_field" },
        {
          field: "runtimeInstanceId",
          pathKind: "non-path",
        },
      ),
      cliInput("--model", "single", true, { code: "invalid_field" }, { field: "model", pathKind: "non-path" }),
      cliInput(
        "--fallback-instance",
        "repeated",
        false,
        { code: "invalid_field" },
        {
          field: "fallbackRuntimeInstances",
          pathKind: "non-path",
          regex: "^[^:,\\s]+(?::[^,\\s]+)?$",
          conflictsWith: ["--clear-fallback-instances"],
          description: "Try <instance>[:<model>] after provider failure. Repeat in priority order, up to eight.",
        },
      ),
      cliInput(
        "--clear-fallback-instances",
        "boolean",
        false,
        { code: "invalid_field" },
        {
          field: "fallbackRuntimeInstances",
          description: "Clear all fallback runtime instances.",
        },
      ),
      cliInput(
        "--heartbeat-interval-sec",
        "single",
        true,
        { code: "invalid_field" },
        {
          field: "heartbeatIntervalSec",
          pathKind: "non-path",
          projection: "number",
          regex: "^(?:0|[1-9][0-9]*)$",
        },
      ),
      cliInput(
        "--session-idle-rotate-sec",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "sessionIdleRotateSec",
          pathKind: "non-path",
          projection: "number",
          regex: "^(?:0|[1-9][0-9]*)$",
        },
      ),
      cliInput(
        "--session-max-input-tokens",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "sessionMaxInputTokens",
          pathKind: "non-path",
          projection: "number",
          regex: "^[1-9][0-9]*$",
        },
      ),
      cliInput(
        "--session-max-turns",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "sessionMaxTurns",
          pathKind: "non-path",
          projection: "number",
          regex: "^[1-9][0-9]*$",
        },
      ),
      cliInput(
        "--mode",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "mode",
          pathKind: "non-path",
          enum: residentCeoModeWords,
          description:
            "Trust preset: advisory (read-only replies), supervised (owner executes directly, external peers require approval), autonomous (requires --trust-sender <id>=ha-operational|ha-full-trusted or --gate-mode auto-promote).",
        },
      ),
      cliInput(
        "--policy",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "executionPolicy",
          pathKind: "non-path",
          enum: residentCeoExecutionPolicyWords,
          description:
            "Legacy execution policy override (prefer --mode): advisory-only blocks all actions, approval-gated enables owner execution and peer proposals/trust.",
        },
      ),
      cliInput(
        "--default-work",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "defaultWorkId",
          pathKind: "non-path",
          description: "Default parent work id used when promoting delegation proposals that omit workId.",
        },
      ),
      cliInput(
        "--default-agent",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "defaultAgentId",
          pathKind: "non-path",
          description: "Default worker agent id dispatched for promoted delegation proposals.",
        },
      ),
      cliInput(
        "--auto-approve-sender",
        "repeated",
        false,
        { code: "invalid_field" },
        {
          field: "autoApproveSenders",
          pathKind: "non-path",
          description:
            "Legacy delegation-only allowlist (Tier 0/1 and read-only HA commands only; operational HA commands require --trust-sender <id>=ha-operational).",
        },
      ),
      cliInput(
        "--trust-sender",
        "repeated",
        false,
        { code: "invalid_field" },
        {
          field: "trustedSenders",
          pathKind: "non-path",
          regex: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}=(?:delegation-only|ha-operational|ha-full-trusted)$",
          description:
            "Per-sender HA command trust as <person-id>=<delegation-only|ha-operational|ha-full-trusted>; includes delegation auto-approval, implies approval-gated when --mode/--policy are omitted, and naming yourself overrides your human-chat trust (default ha-operational).",
        },
      ),
      cliInput(
        "--clear-senders",
        "boolean",
        false,
        { code: "invalid_field" },
        {
          field: "clearSenders",
          description: "Clear configured autoApproveSenders and non-principal trustedSenders entries.",
        },
      ),
      cliInput(
        "--gate-mode",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "gateMode",
          pathKind: "non-path",
          enum: residentCeoApprovalGateModeWords,
          description:
            "Optional AI Decision Model gate (off, secondary-guard on allowlisted senders, or auto-promote for untrusted peers).",
        },
      ),
      cliInput(
        "--gate-provider",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "gateProviderId",
          pathKind: "non-path",
          description: "Decision provider id used when --gate-mode is secondary-guard or auto-promote.",
        },
      ),
      cliInput(
        "--gate-min-confidence",
        "single",
        false,
        { code: "invalid_field" },
        {
          field: "gateMinConfidence",
          pathKind: "non-path",
          projection: "number",
          regex: "^(?:0\\.(?:0*[1-9][0-9]*)|1(?:\\.0+)?)$",
          description: "Minimum decision confidence in (0, 1] required for gate auto-approval (default 0.85).",
        },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "ceo-reset-session",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "reset-session"],
    summary: "Clear the resident CEO provider session so the next wake starts with a deterministic state digest.",
    method: "repo.residentCeo.reset-session",
    payloadFields: [],
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "ceo-start",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "start"],
    summary:
      "Start the signed-in person's resident CEO (advisory-only by default; supports approval-gated delegation when explicitly configured).",
    method: "repo.residentCeo.start",
    payloadFields: [],
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "ceo-stop",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "stop"],
    summary: "Stop the resident CEO or cancel only the specified delegation.",
    method: "repo.residentCeo.stop",
    payloadFields: [],
    inputs: [
      cliInput(
        "--delegation-id",
        "single",
        false,
        { code: "invalid_field" },
        { field: "delegationId", pathKind: "non-path" },
      ),
      cliInput("--reason", "single", false, { code: "invalid_field" }, { field: "reason", pathKind: "non-path" }),
    ],
  }),
  defineHostAdminCommand({
    id: "ceo-cancel",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "cancel"],
    summary: "Cancel one delegation and report remaining active sessions.",
    method: "repo.residentCeo.delegation.cancel",
    payloadFields: [],
    inputs: [
      cliInput(
        "--delegation-id",
        "single",
        true,
        { code: "invalid_field" },
        { field: "delegationId", pathKind: "non-path" },
      ),
      cliInput("--reason", "single", false, { code: "invalid_field" }, { field: "reason", pathKind: "non-path" }),
    ],
  }),
  defineRepoReadCommand({
    id: "ceo-status",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "status"],
    summary:
      "Read the signed-in person's resident CEO status, effective trust mode and per-sender permissions, pending proposal blockers, and most recent wake receipt.",
    method: "repo.residentCeo.status",
    payloadFields: [],
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "ceo-chat",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "chat"],
    summary: "Send a message to the signed-in person's resident CEO and continue its persistent provider session.",
    method: "repo.residentCeo.chat",
    payloadFields: [],
    inputs: residentCeoChatInputs,
  }),
  defineHostAdminCommand({
    id: "ceo-delegate",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "delegate"],
    summary: "Submit an external delegation and return its durable ID.",
    method: "repo.residentCeo.delegate",
    payloadFields: [],
    inputs: residentCeoSubmissionInputs,
  }),
  defineRepoReadCommand({
    id: "ceo-delegation-show",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "delegation", "show", "<delegation-id>"],
    summary: "Read a delegation with its bound proposals and delivery receipt.",
    method: "repo.residentCeo.delegation.read",
    positional: "delegationId",
    positionalInputs: [{ name: "<delegation-id>", pathKind: "non-path", pathReader: "none" }],
    payloadFields: [],
    inputs: [],
  }),
  defineRepoReadCommand({
    id: "ceo-delegations",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "delegations"],
    summary: "List recent delegations, newest first.",
    method: "repo.residentCeo.delegations.list",
    payloadFields: [],
    inputs: [
      cliInput(
        "--status",
        "single",
        false,
        { code: "invalid_field" },
        { field: "status", pathKind: "non-path", enum: residentCeoDelegationStatusWords },
      ),
      cliInput(
        "--limit",
        "single",
        false,
        { code: "invalid_field" },
        { field: "limit", pathKind: "non-path", projection: "number", regex: "^[1-9][0-9]*$" },
      ),
    ],
  }),
  defineRepoReadCommand({
    id: "ceo-history",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "history"],
    summary: "Read paginated resident CEO conversation, peer-request, and heartbeat history.",
    method: "repo.residentCeo.history",
    payloadFields: [],
    inputs: [
      cliInput(
        "--limit",
        "single",
        false,
        { code: "invalid_field" },
        { field: "limit", pathKind: "non-path", projection: "number", regex: "^[1-9][0-9]*$" },
      ),
      cliInput(
        "--cause",
        "single",
        false,
        { code: "invalid_field" },
        { field: "cause", pathKind: "non-path", enum: residentCeoHistoryCauseFilterWords },
      ),
      cliInput("--cursor", "single", false, { code: "invalid_field" }, { field: "cursor", pathKind: "non-path" }),
    ],
  }),
  defineRepoReadCommand({
    id: "ceo-proposals",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "proposals"],
    summary:
      "List resident CEO delegation and HA command proposals with effective blocking reasons for pending approvals.",
    method: "repo.residentCeo.proposals",
    payloadFields: [],
    inputs: [
      cliInput(
        "--status",
        "single",
        false,
        { code: "invalid_field" },
        { field: "status", pathKind: "non-path", enum: residentCeoProposalStatusWords },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "ceo-approve",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "approve", "<proposal-id>"],
    summary:
      "Approve a pending resident CEO delegation proposal, atomically promoting its PeerRequest to a managed HA task and optionally dispatching an agent.",
    method: "repo.residentCeo.approve",
    positional: "proposalId",
    positionalInputs: [{ name: "<proposal-id>", pathKind: "non-path", pathReader: "none" }],
    payloadFields: [],
    inputs: [
      cliInput("--work", "single", false, { code: "invalid_field" }, { field: "workId", pathKind: "non-path" }),
      cliInput("--title", "single", false, { code: "invalid_field" }, { field: "title", pathKind: "non-path" }),
      cliInput("--agent", "single", false, { code: "invalid_field" }, { field: "agentId", pathKind: "non-path" }),
      cliInput(
        "--target-node",
        "single",
        false,
        { code: "invalid_field" },
        { field: "targetNodeId", pathKind: "non-path" },
      ),
      cliInput(
        "--supersedes",
        "single",
        false,
        { code: "invalid_field" },
        { field: "supersedesTaskId", pathKind: "non-path" },
      ),
      cliInput(
        "--instance",
        "single",
        false,
        { code: "invalid_field" },
        { field: "runtimeInstanceId", pathKind: "non-path" },
      ),
      cliInput("--model", "single", false, { code: "invalid_field" }, { field: "model", pathKind: "non-path" }),
      cliInput("--prompt", "single", false, { code: "invalid_field" }, { field: "prompt", pathKind: "non-path" }),
    ],
  }),
  defineHostAdminCommand({
    id: "ceo-reject",
    hostAuthority: "own-session",
    phase: "ResidentCeo",
    path: ["ceo", "reject", "<proposal-id>"],
    summary: "Reject a pending resident CEO delegation proposal and notify the requesting peer.",
    method: "repo.residentCeo.reject",
    positional: "proposalId",
    positionalInputs: [{ name: "<proposal-id>", pathKind: "non-path", pathReader: "none" }],
    payloadFields: [],
    inputs: [
      cliInput("--reason", "single", true, { code: "invalid_field" }, { field: "reason", pathKind: "non-path" }),
    ],
  }),
]);

const channelCliText = (field: string, flag: string, required: boolean) =>
  cliInput(flag, "single", required, { code: "invalid_field" }, { pathKind: "non-path", field });
const channelCliNumber = (field: string, flag: string) =>
  cliInput(flag, "single", false, { code: "invalid_field" }, { pathKind: "non-path", field, projection: "number" });
const channelProtocolCommands = [
  defineEdgeReplicaQueryOnlyReadCommand({
    id: "channel-list",
    phase: "W3",
    path: ["channel", "list"],
    summary: "List unified Inbox and Outbox channel records for the authenticated principal.",
    method: "repo.task.read",
    repositoryRead: true,
    inputs: [
      channelCliText("channelKind", "--channel", false),
      channelCliText("direction", "--direction", false),
      channelCliNumber("limit", "--limit"),
      channelCliText("cursor", "--cursor", false),
    ],
    payloadFields: [],
  }),
  defineCenterForwardWriteCommand({
    id: "channel-deliver",
    phase: "W3",
    path: ["channel", "deliver"],
    summary: "Deliver a standardized channel envelope through the authorized Inbox adapter.",
    method: "repo.task.run",
    inputs: [
      channelCliText("channelKind", "--channel", true),
      channelCliText("envelopeId", "--envelope-id", false),
      channelCliText("principalPersonId", "--principal", false),
      channelCliText("summary", "--summary", true),
      channelCliText("body", "--body", false),
      channelCliText("senderRef", "--sender", false),
      channelCliText("route", "--route", false),
      channelCliText("correlationId", "--correlation-id", false),
      channelCliText("workId", "--work", false),
      channelCliText("lane", "--lane", false),
      channelCliText("anchorRef", "--anchor-ref", false),
      channelCliText("toPersonId", "--to", false),
      channelCliText("claim", "--claim", false),
      channelCliText("requestedAction", "--action", false),
      channelCliText("requestKind", "--kind", false),
      channelCliText("idempotencyKey", "--idempotency-key", false),
    ],
    payloadFields: [],
  }),
  defineCenterForwardWriteCommand({
    id: "channel-send",
    phase: "W3",
    path: ["channel", "send"],
    summary: "Route an Outbox message through a registered channel adapter and record its receipt.",
    method: "repo.task.run",
    inputs: [
      channelCliText("channelKind", "--channel", true),
      channelCliText("messageId", "--message-id", false),
      channelCliText("recipientRef", "--to", true),
      channelCliText("summary", "--summary", true),
      channelCliText("body", "--body", false),
      channelCliText("route", "--route", false),
      channelCliText("correlationId", "--correlation-id", false),
      channelCliText("idempotencyKey", "--idempotency-key", false),
    ],
    payloadFields: [],
  }),
];

export const daemonOwnedProtocolCommands = Object.freeze([
  ...entityPinProtocolCommands,
  ...taskSurfaceProtocolCommands,
  ...doctorProtocolCommands,
  ...todoProtocolCommands,
  ...peerProtocolCommands,
  ...residentCeoProtocolCommands,
  ...channelProtocolCommands,
  ...agentProtocolCommands,
  ...assignmentProtocolCommands,
  ...taskExecutionProtocolCommands,
  ...docFactProtocolCommands,
  ...decisionLifecycleProtocolCommands,
  ...decisionRelationProtocolCommands,
  ...relationProtocolCommands,
  ...runtimeConfigProtocolCommands,
  ...providerProtocolCommands,
  ...runtimeFleetProtocolCommands,
  ...scheduleProtocolCommands,
  ...dossierProtocolCommands,
  ...settingsProtocolCommands,
  ...eventProtocolCommands,
  ...peopleProtocolCommands,
]);

export const daemonProtocolCommands = Object.freeze([...daemonOwnedProtocolCommands, ...presetCommands]);

/**
 * A declaration opts out of the visible command directory and help by carrying `hiddenSince`, the
 * date its retirement observation window opened. The marker and the date are the same field on
 * purpose: presence is the flag, and the value is what the periodic sweep reads to age the window.
 * Hiding never touches the execution path — `resolveThinCliCommand` still matches the declaration.
 */
export function hiddenSince(command: object): string | null {
  if (!("hiddenSince" in command)) return null;
  const value = (command as { readonly hiddenSince?: unknown }).hiddenSince;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value))
    throw new TypeError("hiddenSince must be a YYYY-MM-DD date string");
  return value;
}

export const thinCliCommands = Object.freeze(
  daemonProtocolCommands.filter(
    (command) => !("internal" in command && command.internal) && hiddenSince(command) === null,
  ),
);

/** The hidden half of the same declaration list, so the retirement sweep can age each window. */
export const hiddenCliCommands = Object.freeze(
  daemonProtocolCommands.filter((command) => hiddenSince(command) !== null),
);

// Derived from the command registry, never a hand-copied list: a method owned by exactly one CLI
// command names that command for request attribution (repo.agenda.read → agenda). Methods shared
// by several commands stay method-keyed — only the caller's own declaration can disambiguate them.
const commandIdBySoleMethod = (() => {
  const owners = new Map<string, string[]>();
  for (const command of daemonProtocolCommands) {
    if ("internal" in command && command.internal) continue;
    if (!("method" in command) || !command.method) continue;
    owners.set(command.method, [...(owners.get(command.method) ?? []), command.id]);
  }
  return new Map(
    [...owners.entries()].flatMap(([method, ids]) => (ids.length === 1 ? [[method, ids[0]!] as const] : [])),
  );
})();

export function commandIdForDaemonMethod(method: string): string | null {
  return commandIdBySoleMethod.get(method) ?? null;
}

export function resolveThinCliCommand(args: readonly string[]): (typeof daemonProtocolCommands)[number] | undefined {
  const matches = daemonProtocolCommands.filter(
    (entry) => !("internal" in entry && entry.internal) && entry.path.every((token, index) => args[index] === token),
  );
  if (matches.length < 2) return matches[0];
  const target = args[matches[0]!.path.length] ?? "";
  return matches.find((entry) =>
    "positionalFields" in entry
      ? target.startsWith("preset:")
      : "positionalRegex" in entry
        ? new RegExp(entry.positionalRegex, "u").test(target)
        : true,
  );
}

// The Task Action explain catalog must quote the command the router actually
// accepts, so usage comes from the protocol declaration, never a second
// synthesis of the ingress name.
export function taskActionCommandUsage(action: EntityActionContract): string {
  const ingress = action.execution?.ingress;
  if (!ingress) throw new Error(`Task Action ${action.id} has no Task command ingress.`);
  const command = daemonProtocolCommands.find((entry) => entry.id === ingress);
  if (!command) throw new Error(`Task Action ${action.id} ingress ${ingress} has no protocol command.`);
  return command.usage;
}

export function commandDescriptorForAction(kind: string) {
  const descriptor = maybeCommandDescriptorForAction(kind);
  if (!descriptor)
    throw new DaemonProtocolContractError("unsupported_command", `No command descriptor exists for ${kind}.`);
  return descriptor;
}

export function hasCommandDescriptor(kind: string): boolean {
  return commandDescriptorByActionKind.has(kind) || presetMethodByActionKind.has(kind);
}

export function maybeCommandDescriptorForAction(kind: string) {
  return commandDescriptorByActionKind.get(kind) ?? presetMethodByActionKind.get(kind);
}

export function commandClassForAction(kind: string): "repo-read" | "repo-write" | "arbiter" | "admin" {
  const command = commandDescriptorByActionKind.get(kind),
    guiAction = namedActionDescriptorByKind.get(kind);
  return (
    declaredActionClass(kind) ??
    command?.commandClass ??
    guiAction?.commandClass ??
    daemonRepositoryReadMethods.find((entry) => entry.id === kind)?.commandClass ??
    commandDescriptorForAction(kind).commandClass
  );
}

export function repoCellExecutionForAction(kind: string): "query-only" | "writer" {
  const descriptor = commandDescriptorForAction(kind);
  return "repoCellExecution" in descriptor && descriptor.repoCellExecution === "query-only" ? "query-only" : "writer";
}

export function actionForDaemonMethod(method: string, payload: JsonObject): JsonObject & { readonly kind: string } {
  if (method === "repo.task.run" || method === "repo.task.read" || method === "repo.trace.read") {
    const action = payload.action as JsonObject & { readonly kind: string },
      descriptor = commandDescriptorByActionKind.get(action.kind);
    if (descriptor?.method !== method)
      throw new DaemonProtocolContractError(
        "unsupported_command",
        `${action.kind} requires its closed method descriptor.`,
      );
    return action;
  }
  const descriptor = actionDescriptorByMethod.get(method) ?? protocolCommandByMethod.get(method);
  if (!descriptor)
    throw new DaemonProtocolContractError("unsupported_command", `No action descriptor exists for ${method}.`);
  // A GUI action may pin the closed parts of its action the renderer cannot say
  // (repo.task.pin's pinned-only amend patch); the declared payload is spread last,
  // so the ingress stays the only writer of those fields. Protocol commands without an
  // actionKind resolve to their command id — the read-only allowlist names those ids.
  const command = presetCommandByMethod.get(method),
    defaults =
      "actionDefaults" in descriptor
        ? descriptor.actionDefaults
        : command && "actionDefaults" in command
          ? command.actionDefaults
          : {};
  return {
    ...defaults,
    kind: "actionKind" in descriptor ? (descriptor.actionKind ?? descriptor.id) : descriptor.id,
    ...payload,
  };
}

/** Socket reads share the host's repository-read admission without declaring GUI routes. */
export const daemonRepositoryReadMethods = Object.freeze([
  {
    id: "events.read",
    phase: "Ledger-Read",
    method: "repo.events.read",
    requiresRepo: true,
    repositoryRead: true,
    commandClass: "repo-read",
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ afterRevision: "number", limit: "number", waitMs: "number?", cursor: "json?" }),
    }),
  },
  {
    id: "tasks.runtimeContext.read",
    phase: "W3",
    method: "repo.tasks.runtimeContext.read",
    requiresRepo: true,
    repositoryRead: true,
    commandClass: "repo-read",
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ taskId: "string", excludeDispatchId: "string?" }),
    }),
  },
  {
    id: "reckoning.signals.read",
    phase: "W3",
    method: "repo.reckoning.signals.read",
    requiresRepo: true,
    repositoryRead: true,
    commandClass: "repo-read",
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ generatedAt: "string?", windowHours: "number?" }),
    }),
  },
  {
    id: "policy.metadata.read",
    phase: "W3",
    method: "repo.policy.metadata.read",
    requiresRepo: true,
    repositoryRead: true,
    commandClass: "repo-read",
    params: shape({ repo: shape({ repoId: "string" }) }),
  },
] as const);

const commandDescriptorByActionKind: ReadonlyMap<string, (typeof daemonProtocolCommands)[number]> = new Map(
    [...daemonProtocolCommands]
      .reverse()
      .map((entry) => ["actionKind" in entry ? (entry.actionKind ?? entry.id) : entry.id, entry]),
  ),
  // Methods with their own server branch (agenda, the runtime overview) never travel the
  // contracted command family, but the execution-scope precheck resolves every method through
  // actionForDaemonMethod; the protocol registry answers those before the precheck rejects them.
  protocolCommandByMethod: ReadonlyMap<string, (typeof daemonProtocolCommands)[number]> = new Map(
    daemonProtocolCommands.map((entry) => [entry.method, entry]),
  ),
  presetMethodByActionKind: ReadonlyMap<string, (typeof presetMethods)[number]> = new Map(
    presetMethods.map((entry) => [entry.actionKind, entry]),
  ),
  actionDescriptorByMethod: ReadonlyMap<
    string,
    (typeof presetMethods)[number] | (typeof daemonActionRoutes)[number] | (typeof daemonRepositoryReadMethods)[number]
  > = new Map(
    [...presetMethods, ...daemonActionRoutes, ...daemonRepositoryReadMethods].map((entry) => [entry.method, entry]),
  ),
  namedActionDescriptorByKind: ReadonlyMap<string, (typeof daemonActionRoutes)[number]> = new Map(
    daemonActionRoutes.map((entry) => [entry.actionKind, entry]),
  ),
  presetCommandByMethod: ReadonlyMap<string, (typeof presetCommands)[number]> = new Map(
    presetCommands.map((entry) => [entry.method, entry]),
  );

// Method-name sets consumed by the RPC validation entry; built once beside the descriptor maps.
export const daemonMethodNameSets: {
  readonly preset: ReadonlySet<string>;
  readonly guiRead: ReadonlySet<string>;
  readonly guiAction: ReadonlySet<string>;
  readonly stream: ReadonlySet<string>;
} = {
  preset: new Set(presetMethods.map((entry) => entry.method)),
  guiRead: new Set([...daemonReadRoutes, ...daemonRepositoryReadMethods].map((entry) => entry.method)),
  guiAction: new Set(daemonActionRoutes.map((entry) => entry.method)),
  stream: new Set(daemonStreamFacets.map((entry) => entry.method)),
};

export const accessAdminOperations = Object.freeze([
  "group-list",
  "group-create",
  "group-update",
  "group-delete",
  "grant",
  "revoke",
  "grant-list",
  "repository-members",
  "permission-request-create",
  "permission-request-list",
  "permission-request-decide",
  "permission-request-withdraw",
  "effective-permissions",
  "receipt-list",
  "team-list",
  "team-create",
  "team-update",
  "team-delete",
  "team-member-add",
  "team-member-remove",
  "node-list",
  "node-register",
  "node-unregister",
  "edge-join-create",
  "edge-join-status",
  "edge-join-list",
  "edge-join-revoke",
  "device-list",
  "device-rename",
  "device-pause",
  "device-resume",
  "device-remove",
  "device-limits-set",
  "device-logout-all",
  "receipt-reconcile",
  "session-lifetime",
  "session-lifetime-set",
  "credential-support",
  "access-password-change",
  "access-password-reset",
] as const);

// The daemon method table is the single source for RPC validation and contract derivation.
// It lives below both modules so validation can read the table without importing the
// contract barrel that re-exports validation.
export const daemonProtocolMethods = Object.freeze([
  {
    id: "protocol.hello",
    phase: "W3",
    method: "protocol.hello",
    requiresRepo: false,
    params: shape({
      protocolVersion: shape({ major: "number", minor: "number" }),
      extensions: "array?",
      // Accepted only for the 1.0 compatibility window: the 2026-11-03 CLI sent it and no daemon
      // reads it. Remove by 2026-12-04, with the unary 1.0 compatibility window.
      buildCommit: "string-null?",
      sessionEnvironment: "json?",
      executionCredential: "string?",
      reportStaleBuild: "boolean?",
      // The CLI dedicates one connection per invocation; it names the command that connection
      // serves so the request logs can key traffic by CLI command instead of transport method.
      invokingCommand: "string?",
    }),
  },
  {
    id: "protocol.dispatchLifecycle.enable",
    phase: "W3",
    method: "protocol.dispatchLifecycle.enable",
    requiresRepo: false,
    params: shape({}),
  },
  {
    id: "daemon.status",
    phase: "W3",
    method: "daemon.status",
    requiresRepo: false,
    params: shape({}),
  },
  {
    id: "agentRuntime.quote",
    phase: "Runtime-B",
    method: "repo.agentRuntime.quote",
    requiresRepo: false,
    params: shape({
      model: "string",
      inputTokens: "number?",
      inputBytes: "number?",
      outputCapTokens: "number?",
      codeRun: "boolean?",
    }),
  },
  {
    id: "daemon.skillEval.version.register",
    phase: "W3",
    method: "daemon.skillEval.version.register",
    requiresRepo: false,
    params: shape({
      skillId: "string",
      version: "string",
      body: "string",
      name: "string?",
      usageMarker: "string?",
      requiredText: "array?",
    }),
  },
  {
    id: "daemon-node-auto-claim",
    phase: "Edge-Resident-H1",
    method: "daemon.nodeAutoClaim.configure",
    requiresRepo: false,
    params: shape({ policy: "json" }),
  },
  {
    id: "edge-auto-upgrade",
    phase: "Edge-Resident-H1",
    method: "daemon.edgeAutoUpgrade.configure",
    requiresRepo: false,
    params: shape({
      operation: { values: ["status", "enable", "disable", "unblock"] as const, optional: false },
      commit: "string?",
      stabilizeDelayMs: "number?",
    }),
  },
  {
    id: "daemon.skillEval.case.add",
    phase: "W3",
    method: "daemon.skillEval.case.add",
    requiresRepo: false,
    params: shape({
      skillId: "string",
      id: "string",
      input: "string",
      hidden: "boolean?",
      expect: "json?",
    }),
  },
  {
    id: "daemon.skillEval.cases.list",
    phase: "W3",
    method: "daemon.skillEval.cases.list",
    requiresRepo: false,
    params: shape({ skillId: "string" }),
  },
  {
    id: "daemon.skillEval.run",
    phase: "W3",
    method: "daemon.skillEval.run",
    requiresRepo: false,
    params: shape({ skillId: "string", version: "string", threshold: "number?" }),
  },
  {
    id: "daemon.stop",
    phase: "W3",
    method: "daemon.stop",
    requiresRepo: false,
    params: shape({ expectedRepoMode: "json?" }),
  },
  {
    id: "daemon.repo.bootstrap",
    phase: "W3",
    method: "daemon.repo.bootstrap",
    requiresRepo: false,
    params: shape({
      rootDir: "string",
      repoId: "string?",
      personId: "string?",
      displayName: "string?",
      name: "string?",
      vertical: "string?",
      preset: "string?",
      addNpmScripts: "boolean?",
      configureOnly: "boolean?",
    }),
  },
  {
    id: "daemon.rbac.manage",
    phase: "W3",
    method: "daemon.rbac.manage",
    requiresRepo: false,
    params: shape({
      operation: optionalEnum([
        "bootstrap",
        "health",
        "start",
        "stop",
        "backup",
        "restore",
        "relocation-export",
        "relocation-import",
        "upgrade",
        "login-begin",
        "login-complete",
        "login",
        "login-poll",
        "device-approval",
        "session",
        "logout",
        "bootstrap-status",
        "bootstrap-admin",
        "invite",
        ...accessAdminOperations,
        "listener",
        "listener-set",
        "edge-join",
        "edge-join-progress",
      ] as const),
      mode: optionalEnum(["managed", "external"] as const),
      repoId: "string?",
      rootDir: "string?",
      url: "string?",
      authority: "string?",
      loginUrl: "string?",
      loginRealm: "string?",
      loginClientId: "string?",
      secret: "string?",
      backupDir: "string?",
      redirectUri: "string?",
      code: "string?",
      state: "string?",
      username: "string?",
      email: "string?",
      displayName: "string?",
      password: "string?",
      personId: "string?",
      repoIds: "array?",
      groupIds: "array?",
      nodeLabel: "string?",
      operationId: "string?",
      confirm: "boolean?",
      force: "boolean?",
      groupId: "string?",
      teamId: "string?",
      teamName: "string?",
      scopes: "array?",
      composites: "array?",
      expectedVersion: "string?",
      resource: "string?",
      requestId: "string?",
      requestVersion: "number?",
      decision: optionalEnum(["approve", "reject"] as const),
      rationale: "string?",
      sessionLifetimeSeconds: "number?",
      listenAddress: "string?",
      hostname: "string?",
      port: "number?",
      certificateFile: "string?",
      certificateKeyFile: "string?",
      certificateMode: optionalEnum(["self-signed", "domain", "internal-ca"] as const),
      nodeId: "string?",
      systemName: "string?",
      platform: "string?",
      credentialFile: "string?",
      joinId: "string?",
      joinMode: optionalEnum(["invitation", "member-device"] as const),
      link: "string?",
      workspaceRoot: "string?",
      quotaBytes: "number?",
      originUrls: "string-record?",
      transport: optionalEnum(["direct", "ssh-reverse"] as const),
      sshTarget: "string?",
    }),
  },
  {
    id: "runtime-instance-hosting-credential-set",
    phase: "Runtime-Instances-S1",
    method: "daemon.runtimeInstance.hostingCredential.set",
    requiresRepo: false,
    params: shape({
      payload: shape({
        instanceId: "string",
        repoId: "string",
        provider: optionalEnum(["github", "gitlab"]),
        credentialRef: "string",
      }),
    }),
  },
  {
    id: "runtime-instance-hosting-credential-unset",
    phase: "Runtime-Instances-S1",
    method: "daemon.runtimeInstance.hostingCredential.unset",
    requiresRepo: false,
    params: shape({
      payload: shape({
        instanceId: "string",
        repoId: "string",
        provider: optionalEnum(["github", "gitlab"]),
      }),
    }),
  },
  {
    id: "daemon.repo.register",
    phase: "W3",
    method: "daemon.repo.register",
    requiresRepo: false,
    params: shape({
      rootDir: "string?",
      repoId: "string",
      displayName: "string?",
      mode: optionalEnum(daemonRepoModeWords),
      endpoint: "string?",
      connectionId: "string?",
    }),
  },
  {
    id: "daemon.repo.update",
    phase: "PLT-EdgeGUI-W2",
    method: "daemon.repo.update",
    requiresRepo: false,
    params: shape({
      repoId: "string",
      rootDir: "string?",
      displayName: "string?",
      mode: optionalEnum(daemonRepoModeWords),
      endpoint: "string?",
      connectionId: "string?",
      state: optionalEnum(["enabled", "disabled"] as const),
    }),
  },
  {
    id: "daemon.repo.backup",
    phase: "Repo-Lifecycle",
    method: "daemon.repo.backup",
    requiresRepo: false,
    params: shape({ rootDir: "string", backupDir: "string" }),
  },
  {
    id: "daemon.repo.restoreDrill",
    phase: "Repo-Lifecycle",
    method: "daemon.repo.restoreDrill",
    requiresRepo: false,
    params: shape({ rootDir: "string", backupDir: "string", shadowParent: "string?" }),
  },
  {
    id: "daemon.repo.unbind",
    phase: "W3",
    method: "daemon.repo.unbind",
    requiresRepo: false,
    params: shape({ repoId: "string" }),
  },
  {
    id: "daemon.repo.purge",
    phase: "Repo-Lifecycle",
    method: "daemon.repo.purge",
    requiresRepo: false,
    params: shape({
      repoId: "string",
      scope: { values: ["cache", "all"], optional: false },
      backup: "string?",
      confirm: "string?",
    }),
  },
  {
    id: "daemon.connection.register",
    phase: "PLT-EdgeGUI-W2",
    method: "daemon.connection.register",
    requiresRepo: false,
    params: shape({ connectionId: "string?", displayName: "string?", endpoint: "string" }),
  },
  {
    id: "daemon.connection.update",
    phase: "PLT-EdgeGUI-W2",
    method: "daemon.connection.update",
    requiresRepo: false,
    params: shape({
      connectionId: "string",
      displayName: "string?",
      endpoint: "string?",
      state: optionalEnum(["enabled", "disabled"] as const),
    }),
  },
  {
    id: "daemon.connection.unregister",
    phase: "PLT-EdgeGUI-W2",
    method: "daemon.connection.unregister",
    requiresRepo: false,
    params: shape({ connectionId: "string" }),
  },
  {
    id: "daemon.connection.probe",
    phase: "PLT-EdgeGUI-W2",
    method: "daemon.connection.probe",
    requiresRepo: false,
    params: shape({ endpoint: "string" }),
  },
  {
    id: "repo.task.run",
    phase: "W3",
    method: "repo.task.run",
    requiresRepo: true,
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({
        action: shape({ kind: "string" }, true),
        pathCoordinate: optionalEnum(["workspace", "task-artifact"] as const),
      }),
    }),
  },
  {
    id: "repo.task.witness.run",
    phase: "W3",
    method: "repo.task.witness.run",
    requiresRepo: true,
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ taskId: "string", executionId: "string", gateId: "string" }),
    }),
  },
  {
    id: "repo.task.read",
    phase: "W3",
    method: "repo.task.read",
    requiresRepo: true,
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ action: shape({ kind: "string" }, true) }),
    }),
  },
  {
    id: "repo.trace.read",
    phase: "W3",
    method: "repo.trace.read",
    requiresRepo: true,
    params: shape({
      repo: shape({ repoId: "string" }),
      payload: shape({ action: shape({ kind: "string" }, true) }),
    }),
  },
] as const);

/* Runtime instance method descriptors live in the browser-safe protocol graph. */
export { interactiveRpcMethods, providerMethods, runtimeInstanceAuthMethods, runtimeInstanceMethods };

export const fleetProtocolMethods = Object.freeze([
  {
    id: "daemon.fleet.edge.backup.pull",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.edge.backup.pull",
    requiresRepo: false,
    params: shape({ payload: shape({ repoId: "string", workspaceRoot: "string" }) }),
  },
  {
    id: "daemon.fleet.edge.backup.restore",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.edge.backup.restore",
    requiresRepo: false,
    params: shape({
      payload: shape({ repoId: "string", workspaceRoot: "string", isolationRoot: "string", manifestSha256: "string?" }),
    }),
  },
  {
    id: "daemon.fleet.center.start",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.center.start",
    requiresRepo: false,
    params: shape({
      payload: shape({
        port: "number",
        // Omitted pair: the daemon resolves the login service listener certificate.
        keyPath: "string?",
        certPath: "string?",
        repoId: "string",
        quotaBytes: "number",
        bind: "string?",
        externalUrl: "string?",
        stateRoot: "string?",
      }),
    }),
  },
  {
    id: "daemon.fleet.center.read",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.center.read",
    requiresRepo: false,
    params: shape({ payload: shape({}) }),
  },
  {
    id: "daemon.fleet.center.external-address.read",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.center.external-address.read",
    requiresRepo: false,
    params: shape({ payload: shape({}) }),
  },
  {
    id: "daemon.fleet.center.external-address.set",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.center.external-address.set",
    requiresRepo: false,
    params: shape({ payload: shape({ externalUrl: "string" }) }),
  },
  {
    id: "daemon.fleet.edge.sync",
    phase: "Fleet-Wiring",
    method: "daemon.fleet.edge.sync",
    requiresRepo: false,
    params: shape({
      payload: shape({
        host: "string",
        port: "number",
        caPath: "string",
        nodeId: "string",
        credential: "string",
        repoId: "string",
        viewRoot: "string",
        quotaBytes: "number",
        workspaceRoot: "string",
        servername: "string?",
        spkiSha256: "string?",
        timeoutMs: "number",
        repoint: "boolean?",
        allowBasebackup: "boolean?",
        trustAnchors: "json?",
      }),
    }),
  },
] as const);

export const daemonOwnedRpcMethods = Object.freeze([
  ...daemonProtocolMethods,
  ...residentCeoDelegationMethods,
  ...runtimeInstanceMethods,
  ...providerMethods,
  ...runtimeInstanceAuthMethods,
  ...fleetProtocolMethods,
  ...daemonReadRoutes,
  ...daemonRepositoryReadMethods,
  ...daemonActionRoutes.filter(({ method }) => method !== "repo.task.create"),
  ...daemonStreamFacets,
]);
export const allDaemonProtocolMethods = Object.freeze([...daemonOwnedRpcMethods, ...presetMethods]);
export const daemonRpcByMethod = indexRpcDescriptors(allDaemonProtocolMethods);

/** dec_89D06D7360CBEC09795F7B12EC/CH3: a second route may never replace a registered codec. */
export function indexRpcDescriptors<Descriptor extends { readonly method: string }>(
  descriptors: readonly Descriptor[],
): ReadonlyMap<string, Descriptor> {
  const indexed = new Map<string, Descriptor>();
  for (const descriptor of descriptors) {
    if (indexed.has(descriptor.method))
      throw new DaemonProtocolContractError("duplicate_rpc_method", `Duplicate RPC method: ${descriptor.method}.`);
    indexed.set(descriptor.method, descriptor);
  }
  return indexed;
}

export type DaemonRpcDescriptor = (typeof allDaemonProtocolMethods)[number];
export type DaemonRpcMethod = DaemonRpcDescriptor["method"];

export { builtInRuntimeProviderInputDeclaration } from "./daemon-protocol-commands-runtime-config.ts";

// The executor declaration surface, derived from the same shapes validateDaemonRpcCall enforces — never
// a hand-copied method list. The task action methods accept the executor inside their open action envelope; every
// other method accepts payload.executor exactly when its payload shape declares the field (the preset
// methods and repo.agentRuntime.spawn do). The CLI injects on this predicate, so a newly contracted
// command that does not declare executor is simply never injected into.
export function daemonMethodAcceptsPayloadExecutor(method: string): boolean {
  const fields = allDaemonProtocolMethods.find((entry) => entry.method === method)?.params.fields,
    payload = fields && "payload" in fields ? fields.payload : undefined;
  return (
    typeof payload === "object" && payload !== null && "fields" in payload && Object.hasOwn(payload.fields, "executor")
  );
}

export function daemonMethodAcceptsPayload(method: string): boolean {
  return Object.hasOwn(
    allDaemonProtocolMethods.find((entry) => entry.method === method)?.params.fields ?? {},
    "payload",
  );
}

/** Authoritative payload field names for a contracted daemon RPC method, derived from the same shapes validateDaemonRpcCall enforces. */
export function daemonMethodPayloadFields(method: string): readonly string[] {
  const fields = allDaemonProtocolMethods.find((entry) => entry.method === method)?.params.fields,
    payload = fields && "payload" in fields ? fields.payload : undefined;
  return typeof payload === "object" && payload !== null && "fields" in payload
    ? Object.freeze(Object.keys(payload.fields))
    : Object.freeze([]);
}
