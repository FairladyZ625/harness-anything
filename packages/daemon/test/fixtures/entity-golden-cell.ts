import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import type { CanonicalEventStore } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../../src/daemon-host/repo-cell-types.ts";
import type { VerticalDeclarationReader } from "../../src/daemon-host/vertical-declaration-action.ts";
import { withPolicyGroup } from "../keycloak-policy.fixtures.ts";
import { serveKeycloak } from "../keycloak.fixtures.ts";
import { waitForFixturePublication } from "../repo-settings.fixture.ts";
import { actor as surfaceActor } from "../task-surface.fixtures.ts";
import { openGoldenBootstrappedRepoCell } from "./task-golden-cell.ts";

export const ENTITY_RESEARCH_KIND = "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16";
export const ENTITY_ADR_KIND = "entity-kind/KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94";

export interface OwnedContent {
  readonly content: readonly { readonly sha256: string; readonly byteLength: number }[];
  readonly bindings: readonly { readonly path: string; readonly contentSha256: string }[];
  readonly directories: readonly { readonly path: string }[];
  readonly retirements: readonly { readonly path: string; readonly baseBlobSha256: string }[];
  readonly directoryRetirements: readonly { readonly path: string }[];
}

export function acceptedEntityManifest(repoId: string, rootDir: string, opId: string): OwnedContent {
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(opId);
  assert.ok(event?.schema === "entity-event/v1", JSON.stringify(event));
  const manifest = event.payload.ownedContent as OwnedContent | undefined;
  assert.ok(manifest, "entity event must carry its accepted ownedContent manifest");
  return manifest;
}

export const explainMethod = "repo.entity.actions.explain" as const;
export const explainRequestSchema = "entity-action-explain-request/v1" as const;
export const explainFixedNow = "2026-11-06T03:00:00.000Z";

export function explainPayload(refs: readonly string[]) {
  return { schema: explainRequestSchema, mode: "object" as const, entityKind: null, refs };
}

export function catalogPayload(entityKind: string) {
  return { schema: explainRequestSchema, mode: "catalog" as const, entityKind, refs: [] };
}

export async function openExplainFixture() {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-explain-contract-")),
    repoId = workspaceId("explain-contract"),
    realm = await serveKeycloak(),
    provider = new KeycloakPolicyAdapter(
      { url: realm.url, realm: "harness", resourceServerClientId: "harness-center" },
      // Resolve the fixture host port at request time so withFetch can inject failures.
      (input, init) => globalThis.fetch(input, init),
    ),
    personId = surfaceActor.principal.personId,
    binding: RepoCellBinding = {
      actor: surfaceActor,
      source: "local",
      identityAuthorization: {
        session: {
          provider,
          personId,
          accessToken: realm.keycloak.account(personId),
          url: realm.url,
          realm: "harness",
          clientId: "harness-center",
        },
      },
    };
  const cell = await openGoldenBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "explain-contract",
    now: () => explainFixedNow,
  });
  return { rootDir, repoId, realm, provider, binding, cell };
}

export async function createExplainTask(
  fixture: Awaited<ReturnType<typeof openExplainFixture>>,
  taskId: string,
  binding = fixture.binding,
) {
  const receipt = await fixture.cell.run({ kind: "task-create", taskId, title: `Explain ${taskId}` }, binding);
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  await waitForFixturePublication(fixture.cell, receipt.opId, binding);
  return receipt;
}

export async function withFetch<T>(fetchPort: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchPort;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

export interface StoreScanCounts {
  read: number;
  readEvents: number;
  readBatch: number;
  foldedEvents: number;
  ledgerMetadata: number;
  contentBlob: number;
}

export function countingStore(inner: CanonicalEventStore): {
  readonly store: CanonicalEventStore;
  readonly counts: StoreScanCounts;
} {
  const counts: StoreScanCounts = {
    read: 0,
    readEvents: 0,
    readBatch: 0,
    foldedEvents: 0,
    ledgerMetadata: 0,
    contentBlob: 0,
  };
  return {
    counts,
    store: {
      ...inner,
      read: () => {
        const stream = inner.read();
        counts.read += 1;
        counts.readEvents += stream.events.length;
        return stream;
      },
      readBatch: (cursor, maxItems) => {
        const batch = inner.readBatch(cursor, maxItems);
        counts.readBatch += 1;
        counts.foldedEvents += batch.events.length;
        return batch;
      },
      ledgerMetadata: () => {
        counts.ledgerMetadata += 1;
        return inner.ledgerMetadata();
      },
      readContentBlob: (sha256) => {
        counts.contentBlob += 1;
        return inner.readContentBlob(sha256);
      },
    },
  };
}

export function verticalReader(store: CanonicalEventStore): VerticalDeclarationReader {
  const declared = [...store.read().events]
    .reverse()
    .find(({ schema }) => schema === "vertical-declaration-event/v1") as
    | { readonly payload: { readonly declaration: unknown } }
    | undefined;
  if (!declared) throw new Error("fixture ledger has no accepted vertical declaration");
  const body = `${JSON.stringify(declared.payload.declaration, null, 2)}\n`;
  return { readDocument: () => ({ document: { body } }) } as unknown as VerticalDeclarationReader;
}

export function seedEntitySource(rootDir: string, relative: string, body: string): void {
  mkdirSync(path.join(rootDir, path.dirname(relative)), { recursive: true });
  writeFileSync(path.join(rootDir, relative), body);
}

export function entityIdOf(evidence: unknown): string {
  return (JSON.parse(String(evidence)) as { preview: { entityId: string } }).preview.entityId;
}

export type RematerializeReport = {
  readonly writeStatus: string;
  readonly targetCount: number;
  readonly changedCount: number;
  readonly targets: readonly { readonly conflictPaths: readonly string[] }[];
};

export async function proposeRematerializeDecision(
  cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>>,
  binding: RepoCellBinding,
  title: string,
) {
  const receipt = await cell.run(
    {
      kind: "decision-propose",
      body: `# ${title}\n\nCurrent decision prose remains authored.\n`,
      jsonInput: JSON.stringify({
        title,
        question: "Are current relations linked in the managed document?",
        riskTier: "medium",
        urgency: "low",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Link the neighborhood" }],
        rejected: [{ id: "RJ1", text: "Keep bare refs", whyNot: "The graph must self-link." }],
        claims: [{ id: "C1", text: "Links resolve to canonical paths.", loadBearing: true }],
        fulfillments: [],
      }),
    },
    binding,
  );
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  return {
    receipt,
    decisionId: (JSON.parse(String(receipt.evidence)) as { readonly decisionId: string }).decisionId,
  };
}

export const sigkillRecoveryFixture = String.raw`
import { createHash } from "node:crypto";
import { writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [arm, repoRoot, rootDir, repoName, kindRef, locator, marker, wantedOpId] = process.argv.slice(2);
const load = (relative) => import(pathToFileURL(path.join(repoRoot, relative)).href);
const emit = (record) => writeSync(1, JSON.stringify({ pid: process.pid, ...record }) + "\n");
const note = (why) => {
  try {
    writeFileSync(marker, why + "\n");
  } catch {
    /* the marker is evidence, never a dependency */
  }
};
for (const hook of ["exit", "beforeExit", "SIGTERM", "SIGINT", "SIGHUP"]) process.on(hook, () => note(hook));

const { makeTaskEventReader } = await load("packages/storage/src/index.ts");
const { canonicalRoot, workspaceId } = await load("packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts");
const { openGoldenBootstrappedRepoCell } = await load("packages/daemon/test/fixtures/task-golden-cell.ts");
const { withPolicyGroup } = await load("packages/daemon/test/keycloak-policy.fixtures.ts");

const repoId = workspaceId(repoName);
const binding = withPolicyGroup(
  {
    actor: {
      principal: { personId: "person-entity-durability" },
      executor: { kind: "agent", id: "entity-durability-edge" },
    },
    source: "local",
  },
  "contributor",
);
const reader = () => makeTaskEventReader({ repoId, rootDir });
const acceptedEntityEvents = () => reader().read().events.filter((event) => event.schema === "entity-event/v1");

if (arm === "accept-and-hang") {
  let signalled = false;
  const cell = await openGoldenBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "entity-sigkill-doomed",
    now: () => "2026-09-09T20:00:00.000Z",
    killpoint: (point) => {
      if (point !== "after_store_commit" || signalled) return;
      signalled = true;
      let named = { opId: null, entityId: null, revision: null, readerError: null };
      try {
        const accepted = acceptedEntityEvents();
        named = {
          opId: accepted.length === 1 ? accepted[0].opId : null,
          entityId: accepted.length === 1 ? accepted[0].payload.entityId : null,
          revision: reader().read().revision,
          readerError: null,
        };
      } catch (error) {
        named = { ...named, readerError: String(error) };
      }
      emit({ signal: "after_store_commit", ...named });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  });
  try {
    const receipt = await cell.run(
      { kind: "entity-import", entityKind: kindRef, locator, mode: "snapshot", expectedVersion: 0 },
      binding,
    );
    emit({ signal: "survived-its-killpoint", outcome: receipt.outcome, opId: receipt.opId });
  } finally {
    await cell.close();
    note("closed");
  }
} else if (arm === "recover") {
  const cell = await openGoldenBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "entity-sigkill-successor",
    now: () => "2026-09-09T20:30:00.000Z",
  });
  try {
    const settled = await cell.run(
      { kind: "receipt-show", opId: wantedOpId, waitFor: ["git_verified", "worktree_visible"], timeoutMs: 30000 },
      binding,
    );
    const accepted = acceptedEntityEvents();
    const owned = accepted.length === 1 ? accepted[0].payload.ownedContent : { bindings: [], directories: [] };
    const objects = {};
    for (const bound of owned.bindings) {
      const bytes = reader().readContentBlob(bound.contentSha256);
      objects[bound.path] =
        bytes == null
          ? null
          : {
              byteLength: Buffer.from(bytes).byteLength,
              sha256: createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
            };
    }
    emit({
      signal: "recovered",
      opId: settled.opId,
      outcome: settled.outcome,
      status: settled.status ?? null,
      code: settled.code ?? null,
      wait: settled.wait?.state ?? null,
      unsatisfied: settled.wait?.unsatisfied ?? null,
      acceptanceCut: settled.acceptance?.cut?.revision ?? null,
      gitState: settled.git?.state ?? null,
      gitCut: settled.git?.cut?.revision ?? null,
      worktreeState: settled.worktree?.state ?? null,
      entityEvents: accepted.length,
      entityId: accepted.length === 1 ? accepted[0].payload.entityId : null,
      directories: owned.directories.map((held) => held.path),
      objects,
    });
  } finally {
    await cell.close();
    note("closed");
  }
} else throw new Error("unknown arm " + arm);
`;

export function childRecords(child: ChildProcess): {
  readonly stderr: () => string;
  readonly record: (want: string) => Promise<Record<string, unknown>>;
} {
  let errors = "",
    buffered = "";
  const seen: Record<string, unknown>[] = [],
    waiting = new Map<string, (row: Record<string, unknown>) => void>();
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    errors += chunk;
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trimStart().startsWith("{")) continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      seen.push(row);
      waiting.get(String(row.signal))?.(row);
    }
  });
  return {
    stderr: () => errors,
    record: (want) =>
      new Promise((resolve, reject) => {
        const found = seen.find((row) => row.signal === want);
        if (found) {
          resolve(found);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`no ${want} record within 90s: ${errors}`)), 90_000);
        waiting.set(want, (row) => {
          clearTimeout(timer);
          resolve(row);
        });
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`child exited (code ${code}, signal ${signal}) before ${want}: ${errors}`));
        });
      }),
  };
}

export const entityTestBindings = {
  consumer: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-entity-consumer" },
        executor: { kind: "agent" as const, id: "entity-consumer-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  content: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-entity-content" },
        executor: { kind: "agent" as const, id: "entity-content-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  contentUnauthorized: {
    actor: {
      principal: { personId: "person-entity-content-reader" },
      executor: { kind: "agent" as const, id: "entity-content-reader-edge" },
    },
    source: "remote_direct" as const,
    identityAuthorization: undefined,
  },
  contentSecondary: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-entity-content-secondary" },
        executor: { kind: "agent" as const, id: "entity-content-edge-secondary" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  durability: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-entity-durability" },
        executor: { kind: "agent" as const, id: "entity-durability-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  declaredKind: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-declared-kind-content" },
        executor: { kind: "agent" as const, id: "declared-kind-content-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  declaredKindUnauthorized: {
    actor: {
      principal: { personId: "person-declared-kind-content-reader" },
      executor: { kind: "agent" as const, id: "declared-kind-content-reader-edge" },
    },
    source: "remote_direct" as const,
    identityAuthorization: undefined,
  },
  kindLifecycle: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-kind-lifecycle" },
        executor: { kind: "agent" as const, id: "kind-lifecycle-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  kindWriteResolution: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-kind-write-resolution" },
        executor: { kind: "agent" as const, id: "kind-write-resolution-edge" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  foldScan: withPolicyGroup(
    {
      actor: { principal: { personId: "person-fold-scan" }, executor: { kind: "agent" as const, id: "fold-edge" } },
      source: "local" as const,
    },
    "contributor",
  ),
  rematerialize: withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-rematerialize" },
        executor: { kind: "agent" as const, id: "agent-rematerialize" },
      },
      source: "local" as const,
    },
    "contributor",
  ),
  rematerializeSecond: withPolicyGroup(
    withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-rematerialize-edge-two" },
          executor: { kind: "agent" as const, id: "agent-rematerialize-edge-two" },
        },
        source: "local" as const,
        authorizationBindingMode: "declared" as const,
      },
      "contributor",
    ),
    "maintainer",
  ),
  writeConflicts: withPolicyGroup(
    {
      actor: { principal: { personId: "writer" }, executor: null },
      source: "local" as const,
    },
    "contributor",
  ),
};

export const entityKindDeclarations = {
  consumerSurvey: {
    id: "consumer-survey",
    entityType: "artifact",
    idPrefix: "CSV",
    display: { singular: "Consumer Survey", plural: "Consumer Surveys" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/consumer-surveys/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { region: { type: "string", required: true } },
  },
  consumerDossier: {
    id: "consumer-dossier",
    entityType: "artifact",
    idPrefix: "CDS",
    display: { singular: "Consumer Dossier", plural: "Consumer Dossiers" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/consumer-dossiers/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: {},
  },
  fieldSurvey: {
    id: "field-survey",
    entityType: "artifact",
    idPrefix: "SRV",
    display: { singular: "Field Survey", plural: "Field Surveys" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/field-surveys/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { region: { type: "string", required: true } },
  },
  grantLedger: {
    id: "grant-ledger",
    entityType: "artifact",
    idPrefix: "GRL",
    display: { singular: "Grant Ledger", plural: "Grant Ledgers" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/grant-ledgers/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { fiscalYear: { type: "integer", required: true } },
  },
  fieldNote: {
    id: "field-note",
    entityType: "artifact",
    idPrefix: "FN",
    display: { singular: "Field Note", plural: "Field Notes" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/field-notes/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { summary: { type: "string", required: true } },
  },
  releaseRunbook: {
    id: "release-runbook",
    entityType: "artifact",
    idPrefix: "RLB",
    display: { singular: "Release Runbook", plural: "Release Runbooks" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/release-runbooks/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { summary: { type: "string", required: true } },
  },
  conflictNote: {
    id: "conflict-note",
    entityType: "artifact",
    idPrefix: "CFN",
    display: { singular: "Conflict Note", plural: "Conflict Notes" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "entities/conflict-notes/{id}.json" },
    locatorKinds: ["repository-path"],
    attributes: { region: { type: "string" }, checked: { type: "boolean" } },
  },
};

export async function openGoldenEntityCell(
  t: TestContext,
  options: {
    readonly prefix: string;
    readonly name: string;
    readonly ownerId?: string;
    readonly now?: () => string;
    readonly setup?: (rootDir: string) => void;
  },
) {
  const rootDir = mkdtempSync(path.join(tmpdir(), options.prefix));
  const repoId = workspaceId(options.name);
  if (options.setup) {
    options.setup(rootDir);
  }
  const cell = await openGoldenBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: options.ownerId ?? `${options.name}-center`,
    ...(options.now ? { now: options.now } : {}),
  });
  t.after(async () => {
    await cell.close();
    removeTempRepository(rootDir);
  });
  return { rootDir, repoId, cell };
}
