import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  sha256Text,
  type CanonicalWriteBundle,
  type MigrationImportEventV1,
} from "@harness-anything/kernel";
import { MIGRATION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/document-policy-ids.ts";

export const actor = {
  principal: { personId: "person-owner" },
  executor: { kind: "agent", id: "codex" },
} as const;
export const ownerBinding = withPolicyGroup(
  {
    actor,
    source: "local" as const,
  },
  "admin",
);
export const opaqueTextualMediaType = "application/json";

export function standardMigration(revision: number, target: string, body: string): CanonicalWriteBundle {
  const opId = `op-migration-${revision}`;
  const migration: MigrationImportEventV1 = {
    schema: "migration-import-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: revision,
    opId,
    type: "entity_migrated",
    actor,
    source: MIGRATION_IMPORT_SOURCE,
    occurredAt: "2026-08-11T00:00:00.000Z",
    payload: {
      migratedFrom: target,
      generation: "v0",
      entity: {
        kind: "repo-document",
        nodeKind: "file",
        documentClaim: {
          path: target,
          sha256: sha256Text(body),
          size: Buffer.byteLength(body),
          mediaType: "text/markdown",
          policyId: MIGRATION_DOCUMENT_POLICY_ID,
        },
        referencedContentClaims: [],
      },
    },
  };
  return {
    event: migration,
    plan: migrationImportWritePlan(migration),
    blobs: [
      {
        sha256: sha256Text(body),
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
        body,
      },
    ],
  };
}
export function rows(
  evidence: string | undefined,
): readonly { readonly path: string; readonly state: string; readonly mediaType: string | null }[] {
  assert.match(evidence ?? "", /^doc-scan:/u);
  return (
    JSON.parse((evidence ?? "").slice("doc-scan:".length)) as {
      rows: readonly { path: string; state: string; mediaType: string | null }[];
    }
  ).rows;
}
export function blockedReason(evidence: string | undefined): string {
  assert.match(evidence ?? "", /^doc-scan:/u);
  return (
    (
      JSON.parse((evidence ?? "").slice("doc-scan:".length)) as {
        rows: readonly { reason: string | null }[];
      }
    ).rows[0]?.reason ?? ""
  );
}
export function materializeReport(evidence: string | undefined): {
  readonly settlements: readonly { readonly path: string; readonly action: string; readonly copy: string | null }[];
  readonly conflicts: readonly string[];
} {
  assert.match(evidence ?? "", /^doc-materialize:/u);
  return JSON.parse((evidence ?? "").slice("doc-materialize:".length)) as {
    settlements: readonly { readonly path: string; readonly action: string; readonly copy: string | null }[];
    conflicts: readonly string[];
  };
}
export function write(rootDir: string, target: string, body: string): void {
  const file = path.join(rootDir, "harness", target);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}
export function initRepo(rootDir: string): void {
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Doc A Test");
  git(rootDir, "config", "user.email", "doc-a@example.invalid");
  git(rootDir, "config", "gc.auto", "0");
  git(rootDir, "config", "maintenance.auto", "false");
  write(
    rootDir,
    "harness.yaml",
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  write(
    rootDir,
    "people.yaml",
    `${JSON.stringify({
      schema: "harness-people/v1",
      people: [
        {
          personId: actor.principal.personId,
          displayName: "Doc A Owner",
          roles: ["owner"],
          credentials: [],
        },
      ],
      roles: [{ roleId: "owner", commandClasses: ["admin", "repo-write", "repo-read", "arbiter"] }],
    })}\n`,
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "-qm", "base");
}
// The dogfood layout: the product repository hosts harness/ as its own nested ledger Git
// repository, so the ledger authored prefix is empty and repo-relative selections keep the
// product-visible harness/ segment.
export function initNestedLedgerRepo(rootDir: string): void {
  const ledger = path.join(rootDir, "harness");
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Doc A Test");
  git(rootDir, "config", "user.email", "doc-a@example.invalid");
  git(rootDir, "config", "gc.auto", "0");
  git(rootDir, "config", "maintenance.auto", "false");
  mkdirSync(ledger, { recursive: true });
  git(ledger, "init", "-q");
  git(ledger, "config", "user.name", "Doc A Test");
  git(ledger, "config", "user.email", "doc-a@example.invalid");
  git(ledger, "config", "gc.auto", "0");
  git(ledger, "config", "maintenance.auto", "false");
  write(
    rootDir,
    "harness.yaml",
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  write(
    rootDir,
    "people.yaml",
    `${JSON.stringify({
      schema: "harness-people/v1",
      people: [
        {
          personId: actor.principal.personId,
          displayName: "Doc A Owner",
          roles: ["owner"],
          credentials: [],
        },
      ],
      roles: [{ roleId: "owner", commandClasses: ["admin", "repo-write", "repo-read", "arbiter"] }],
    })}\n`,
  );
  git(ledger, "add", ".");
  git(ledger, "commit", "-qm", "base");
}
export function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}
