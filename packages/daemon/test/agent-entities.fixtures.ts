import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  activateEmptyCanonicalGeneration,
  createEntityStore,
  makeTaskEventStore,
  openEntityStore,
  openSqliteEventStore,
} from "@harness-anything/storage";
import {
  requireEntityStoreKindContract,
  sha256Text,
  type EntityUpsertEventV1,
  type EntityOwnedContentV1,
} from "@harness-anything/kernel";
import {
  prepareAgentEntityInstall,
  readAgentDeclaration,
  readSquadDeclaration,
  validateAgentEntityAction,
} from "../src/daemon-host/agent-entities.ts";

export const agent = {
    schema: "agent-declaration/v1",
    id: "terra",
    name: "Terra",
    instructions: "Review precisely.",
    runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
    skills: [{ id: "review", path: "skills/review" }],
    prompts: ["prompt://review"],
    preset: "standard-task",
  },
  squad = {
    schema: "squad-declaration/v1",
    id: "core-squad",
    name: "Core Squad",
    leader: "terra",
    workers: ["terra"],
    leaderTurnBudget: 8,
    roster: "# Core Squad\n\nTerra leads review.",
  };

export interface TestEntityAction {
  readonly rootDir: string;
  readonly kind: string;
  readonly packageSource?: string;
  readonly declaration?: Record<string, unknown>;
  readonly agentId?: string;
  readonly squadId?: string;
  readonly scope?: "local" | "shared";
  readonly runtimeInstances?: readonly {
    readonly kindId: string;
    readonly models: readonly string[];
    readonly enabled: boolean;
  }[];
  readonly fleetRuntimeInstances?: TestEntityAction["runtimeInstances"];
}

export function run(input: TestEntityAction): unknown {
  // Validate resolves declared skill paths against the same repo roots dispatch will, so every
  // kind needs the fixture repo (ledger plus the review skill directory) materialized.
  initRepo(input.rootDir);
  const action = entityAction(input);
  if (input.kind.endsWith("-validate"))
    return validateAgentEntityAction({
      rootDir: input.rootDir,
      runtimeInstances: input.runtimeInstances,
      fleetRuntimeInstances: input.fleetRuntimeInstances,
      action,
    });
  const entityStore = openEntityStore(input.rootDir);
  if (input.kind === "agent-list")
    return {
      schema: "agent-list/v1",
      agents: entityStore.list("agent").map(({ value }) => catalogRow(value, "instructions")),
    };
  if (input.kind === "squad-list")
    return {
      schema: "squad-list/v1",
      squads: entityStore.list("squad").map(({ value }) => catalogRow(value, "roster")),
    };
  if (input.kind === "agent-inspect")
    return {
      schema: "agent-inspection/v1",
      agent: readAgentDeclaration({ rootDir: input.rootDir, agentId: input.agentId! }),
    };
  return {
    schema: "squad-inspection/v1",
    squad: readSquadDeclaration({ rootDir: input.rootDir, squadId: input.squadId! }),
  };
}

function catalogRow(value: unknown, omitted: "instructions" | "roster"): object {
  const declaration = value as Record<string, unknown>,
    { [omitted]: _omitted, ...row } = declaration;
  return {
    ...row,
    layer: "user",
    source: omitted === "instructions" ? `agents/${String(row.id)}.json` : `squads/${String(row.id)}.json`,
  };
}

export async function install(input: TestEntityAction): Promise<unknown> {
  initRepo(input.rootDir);
  const action = entityAction(input),
    prepared = prepareAgentEntityInstall({
      rootDir: input.rootDir,
      runtimeInstances: input.runtimeInstances,
      fleetRuntimeInstances: input.fleetRuntimeInstances,
      action,
    }),
    store = makeTaskEventStore({ repoId: "agent-entities", rootDir: input.rootDir }),
    revision = store.readHead()?.revision ?? 0,
    bundle = createEntityStore(store).upsert({
      entityKind: prepared.kind,
      entity: prepared.declaration,
      eventId: `event-${prepared.kind}-${prepared.declaration.id}-${revision + 1}`,
      opId: `op-${prepared.kind}-${prepared.declaration.id}-${revision + 1}`,
      workspaceRevision: revision + 1,
      actor: { principal: { personId: "agent-entities-test" }, executor: null },
      source: "local",
      occurredAt: "2026-08-25T00:00:00.000Z",
    });
  store.append(bundle);
  await store.drain();
  return prepared.report;
}

function entityAction(input: TestEntityAction): Readonly<Record<string, unknown>> & { readonly kind: string } {
  return {
    kind: input.kind,
    ...(input.packageSource ? { packageSource: input.packageSource } : {}),
    ...(input.declaration ? { declaration: input.declaration } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.squadId ? { squadId: input.squadId } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
  };
}

export function initRepo(rootDir: string): void {
  if (existsSync(path.join(rootDir, ".git"))) return;
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Agent Entities Test");
  git(rootDir, "config", "user.email", "agent-entities@example.invalid");
  git(rootDir, "config", "gc.auto", "0");
  git(rootDir, "commit", "--allow-empty", "-qm", "base");
  // Shared fixture declarations name these skills, so the fixture repo owns both directories.
  for (const skill of ["review", "gui"]) {
    mkdirSync(path.join(rootDir, "harness", "skills", skill), { recursive: true });
    writeFileSync(path.join(rootDir, "harness", "skills", skill, "SKILL.md"), `# ${skill}\n`);
  }
  // Production reads run against an initialized accepting ledger, even when it is empty.
  activateEmptyCanonicalGeneration({ repoId: "agent-entities", rootInput: rootDir });
}

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

export function writeEntity(
  source: string,
  id: string,
  kind: "agent" | "squad",
  declaration: Record<string, unknown>,
): void {
  const target = path.join(source, id);
  mkdirSync(target, { recursive: true });
  writeFileSync(
    path.join(target, kind === "agent" ? "agent.json" : "squad.json"),
    `${JSON.stringify(declaration, null, 2)}\n`,
  );
}

/** The migration-window fixture: one installed Agent declaration in the pre-runtimes shape
 * (`runtime_type` string plus top-level `model`), appended as a raw entity_upserted command under
 * the "direct-store" fence holder the fixtures' task event store also uses — the exact way the
 * old daemon wrote it, bypassing the bundle validation that now refuses that shape. */
export function appendLegacyAgentDeclaration(
  rootDir: string,
  value = {
    schema: "agent-declaration/v1",
    id: "legacy-worker",
    name: "Legacy Worker",
    instructions: "Legacy fixture agent.",
    runtime_type: "zcode",
    model: "GLM-5.3",
  } as Readonly<Record<string, unknown>> & { readonly id: string },
): void {
  initRepo(rootDir);
  const contract = requireEntityStoreKindContract("agent"),
    body = `${JSON.stringify(value, null, 2)}\n`,
    claim = {
      path: `agents/${value.id}.json` as const,
      sha256: sha256Text(body),
      size: Buffer.byteLength(body),
      mediaType: contract.entityStore.document.mediaType,
      policyId: contract.entityStore.document.policyId,
    },
    seed: EntityUpsertEventV1 = {
      schema: "entity-event/v1",
      eventId: "event-legacy-worker",
      workspaceRevision: 1,
      opId: "op-legacy-worker",
      actor: { principal: { personId: "agent-entities-test" }, executor: null },
      source: "local",
      occurredAt: "2026-09-18T00:00:00.000Z",
      type: "entity_upserted",
      payload: { entityKind: "agent", entityId: value.id, declarationDocumentClaim: claim },
    },
    // This historical declaration owns exactly its declaration file. Keep the fixture manifest
    // explicit: the current declaration compiler correctly rejects the legacy runtime fields.
    ownedContent: EntityOwnedContentV1 = {
      schema: "entity-owned-content/v1",
      ownerRef: `agent/${value.id}`,
      schemaId: contract.schema.$id,
      schemaVersion: 1,
      content: [{ sha256: claim.sha256, byteLength: claim.size, mediaType: claim.mediaType }],
      bindings: [{ path: claim.path, contentSha256: claim.sha256, policyId: claim.policyId }],
      directories: [],
      retirements: [],
      directoryRetirements: [],
    },
    event = { ...seed, payload: { ...seed.payload, ownedContent } },
    fence = { repoId: "agent-entities", holder: "direct-store", epoch: 1 } as const,
    writer = openSqliteEventStore({ repoId: "agent-entities", rootInput: rootDir });
  try {
    writer.claimWriter(fence);
    writer.appendCommand({
      fence,
      intent: { opId: seed.opId, intentDigest: `sha256:${"a".repeat(64)}`, summary: seed.type },
      events: [event],
      blobs: [{ sha256: claim.sha256, size: claim.size, mediaType: claim.mediaType, body }],
    });
  } finally {
    writer.close();
  }
}
