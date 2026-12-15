// harness-test-tier: integration
// The edge does not re-judge a persisted document from its bytes. Before the artifacts subtree judged
// bytes, the write boundary classified by path, so a `.txt`/`.md` artifact could be persisted under
// `opaque-textual-whole-file/v1` with a NUL byte in it. Today's byte judgment calls that non-textual;
// an edge that asked only the byte classifier would block the row (mirror) or re-submit it as raw
// (center: `semantic_policy_changed`). The persisted policy travels with the replica row and decides.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { renderCliReceipt } from "@harness-anything/cli/internal/cli/receipt-render-registry";
import { makeTaskEventReader } from "@harness-anything/storage";
import { OPAQUE_TEXTUAL_POLICY_ID, RAW_ARTIFACT_POLICY_ID, sha256Bytes, sha256Text } from "@harness-anything/kernel";
import { readEdgeDocWorkspace } from "../src/daemon-host/fleet-edge-doc-read.ts";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import {
  applyFleetMirrorCut,
  locateFleetMirrorView,
  scanFleetMirrorWorktree,
  type FleetMirrorView,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { repositoryReadData } from "../src/daemon-host/protocol/repository-read-frame.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { dualSyncFixture } from "./fleet-dual-sync.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForState } from "./fleet-replication.fixture.ts";
import { fleetFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// Real shape of the row: valid UTF-8 (a NUL byte decodes) written under the opaque textual policy.
const persistedBody = Buffer.concat([Buffer.from("report line one\n"), Buffer.from([0x00]), Buffer.from("tail\n")]),
  editedBody = persistedBody,
  // The reviewer's real row, plain-text edited: the same persisted document on the other side of the
  // byte rule. Its status must not depend on which side the edit lands.
  decodableEdit = Buffer.from("report line one\ntail\ntrailing note\n");

function scanFixture(
  policyId: string | null,
  logical: string,
  bytes: Buffer,
): {
  readonly policyIds: readonly string[];
  readonly blocked: readonly string[];
  readonly blockedRoutes: readonly (string | undefined)[];
  readonly blockedCodes: readonly (string | undefined)[];
} {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-doc-policy-"));
  try {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: policy\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const target = path.join(root, "harness", ...logical.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    const view: FleetMirrorView = {
      repoId: "policy-repo",
      viewId: "policy-node",
      viewDir: path.join(root, "view"),
      revision: 1,
      schemaGeneration: 1,
      headDigest: `sha256:${"0".repeat(64)}`,
      manifestDigest: `sha256:${"1".repeat(64)}:0`,
      ledgerGeneration: 1,
      readerProfile: null,
      authorizationShapeDigest: "",
      entries:
        policyId === null
          ? new Map()
          : new Map([
              [
                logical,
                {
                  sha256: sha256Bytes(Buffer.from("base bytes\n")),
                  size: Buffer.byteLength("base bytes\n"),
                  mediaType: "text/x-harness-opaque",
                  policyId,
                },
              ],
            ]),
    };
    const scan = scanFleetMirrorWorktree(view, root, [logical]);
    return {
      policyIds: scan.changes.map((change) => change.policyId),
      blocked: scan.blocked.map((row) => row.reason),
      blockedRoutes: scan.blocked.map((row) => row.requiredRoute),
      blockedCodes: scan.blocked.map((row) => row.code),
      inapplicable: scan.inapplicablePaths,
    };
  } finally {
    removeTempRepository(root);
  }
}

test("an edge scan keeps a persisted textual row's policy instead of re-judging its bytes", () => {
  const textNamed = "tasks/task_policy/artifacts/notes/report.txt",
    binaryNamed = "tasks/task_policy/artifacts/notes/preview.pdf",
    rawNamed = "tasks/task_policy/artifacts/logs/run.log";
  // A persisted row is a member on its own terms, whatever its name and whatever its bytes read as
  // today. The reviewer's real row is exactly this shape — a `.log` the center wrote under the opaque
  // policy, edited to bytes that decode as plain text. Deciding membership by bytes silently dropped
  // it (the command then reported `no_changes` + ok) while the same row with one NUL byte submitted,
  // so the status of one persisted document flipped with the bytes of the edit. Both byte outcomes
  // now reach the same exit the local scanner reaches.
  for (const logical of [
    textNamed,
    binaryNamed,
    rawNamed,
    "tasks/task_44d5009838e66ef1dcb7c6c3b3-migration-entity-backfill/artifacts/production-dryrun-resolved-20260901.log",
    "tasks/task_policy/artifacts/data/rows.json",
  ])
    for (const bytes of [decodableEdit, persistedBody])
      assert.deepEqual(scanFixture(OPAQUE_TEXTUAL_POLICY_ID, logical, bytes), {
        policyIds: [OPAQUE_TEXTUAL_POLICY_ID],
        blocked: [],
        blockedRoutes: [],
        blockedCodes: [],
        inapplicable: [],
      });
  // A persisted row whose path shape names no document (`application/json` outside the artifacts
  // subtree) cannot be submitted by either channel; the edge reports it for the operator, exactly as
  // the local scanner does, instead of the byte-decided silent skip. Byte-decided, this case was a
  // change under the decodable edit and an invisible non-event under the NUL edit.
  assert.deepEqual(scanFixture(OPAQUE_TEXTUAL_POLICY_ID, "context/architecture/notes.json", decodableEdit), {
    policyIds: [OPAQUE_TEXTUAL_POLICY_ID],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  assert.deepEqual(scanFixture(OPAQUE_TEXTUAL_POLICY_ID, "context/architecture/notes.json", persistedBody), {
    policyIds: [],
    blocked: ["path is not an allowed canonical document"],
    blockedRoutes: [undefined],
    blockedCodes: [undefined],
    inapplicable: [],
  });
  // A persisted raw row is not rescued by the path judgment: its bytes still decide.
  assert.deepEqual(scanFixture(RAW_ARTIFACT_POLICY_ID, binaryNamed, editedBody), {
    policyIds: [RAW_ARTIFACT_POLICY_ID],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  // A name that claims a text format but holds undecodable bytes with no persisted row is a broken
  // document, not a new artifact — and, exactly like every other path the shared classifier does not
  // recognize while no route owns it, the center answers `inapplicable` and proceeds. The edge used
  // to refuse it, which turned one stray `.txt` into `preview_blocked` for the whole package.
  assert.deepEqual(scanFixture(null, textNamed, editedBody), {
    policyIds: [],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [textNamed],
  });
  // A brand-new binary artifact at a raw name is still accepted, byte-decided.
  assert.deepEqual(scanFixture(null, "tasks/task_policy/artifacts/screenshots/shot.png", editedBody), {
    policyIds: [RAW_ARTIFACT_POLICY_ID],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  // A path with no persisted row is a member exactly when the shared candidate classifier recognizes
  // it, so the edge answers what the center's scanner already answers for the same path and bytes.
  // `context/architecture/notes.json` and `artifacts/data/rows.json` are both `eligible` +
  // `doc-submit: applied` at the center; blocking them here made every task command fail until the
  // center created the row first — the extra round-trip this task exists to remove.
  assert.deepEqual(scanFixture(null, "context/architecture/notes.json", decodableEdit), {
    policyIds: [OPAQUE_TEXTUAL_POLICY_ID],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  assert.deepEqual(scanFixture(null, "tasks/task_policy/artifacts/data/rows.json", decodableEdit), {
    policyIds: [OPAQUE_TEXTUAL_POLICY_ID],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  // The evidence files a task package gains while the work is running are first publications too:
  // `.log`, `.json` and `.csv` under `artifacts/` are candidates on both sides.
  for (const evidence of [
    "tasks/task_policy/artifacts/evidence/probe-run.log",
    "tasks/task_policy/artifacts/reports/dispatch_probe.json",
    "tasks/task_policy/artifacts/evidence/rows.csv",
  ])
    assert.deepEqual(scanFixture(null, evidence, decodableEdit), {
      policyIds: [OPAQUE_TEXTUAL_POLICY_ID],
      blocked: [],
      blockedRoutes: [],
      blockedCodes: [],
      inapplicable: [],
    });
  // The class F7 is about, and the reason it is a regression rather than a preference: a file inside
  // a task package but *outside* `artifacts/` whose bytes the shared classifier does not recognize,
  // with no persisted row. The center answers `inapplicable` and proceeds (`doc-sync-candidate-scanner`:
  // "not doc-sync business at all"); the edge used to answer `blocked`, and both edge task-command
  // gates refuse on any non-route-owned block, so one stray screenshot refused `task-start`,
  // `task-progress-append`, `doc-submit` and `task-submit` for the whole package. Live tree evidence:
  // `tasks/task_cbf1e9c598ec9d571e63c8db6c-packaged-desktop-startup/evidence/shell-graph.png`.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0xab)]),
    dsStore = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31, 0x00, 0x00, 0x10, 0x00]);
  for (const stray of [
    "tasks/task_policy/evidence/shot.png",
    "tasks/task_policy/evidence/shell-graph.png",
    "tasks/task_policy/.DS_Store",
    "tasks/task_policy/notes/raw.bin",
  ])
    assert.deepEqual(
      scanFixture(null, stray, stray.endsWith(".DS_Store") ? dsStore : stray.endsWith(".bin") ? dsStore : png),
      { policyIds: [], blocked: [], blockedRoutes: [], blockedCodes: [], inapplicable: [stray] },
      stray,
    );
  // A NUL-bearing `.txt` with no persisted row inside `artifacts/` is the same class: the name claims
  // text, the bytes are undecodable, the classifier answers null, and the center says `inapplicable`.
  // (`textNamed` above is that case; its review probe was `artifacts/evidence/run.txt`.)
  assert.deepEqual(scanFixture(null, "tasks/task_policy/artifacts/evidence/run.txt", persistedBody), {
    policyIds: [],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: ["tasks/task_policy/artifacts/evidence/run.txt"],
  });
  // Route ownership remains attributed: `objects/` belongs to the content-blob route, so this channel
  // is not the one to answer for it. The edge preserves the center's route owner rather than losing
  // it in the non-member exit.
  assert.deepEqual(scanFixture(null, "objects/payload.png", png), {
    policyIds: [],
    blocked: ["path is owned by content-blob"],
    blockedRoutes: ["content-blob"],
    blockedCodes: ["doc_route_owned"],
    inapplicable: [],
  });
  // `.md`/`.txt` rows stay in channel everywhere, so a persisted opaque `.md` still submits. Its
  // policy is the path judgment's answer (canonical prose), exactly as the local scanner answers; the
  // center decides whether that is an admissible upgrade of the persisted row.
  assert.deepEqual(scanFixture(OPAQUE_TEXTUAL_POLICY_ID, "context/nul-notes.md", editedBody), {
    policyIds: ["markdown-body-replaceable/v1"],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [],
  });
  // A path another route owns is reported with that route, not as a doc-channel refusal. The task
  // lifecycle writes `INDEX.md` and `executions/*.md` itself; when they drift locally the scan must
  // name `task-lifecycle` so callers can exclude them instead of failing every `task-start` and
  // `task-submit` with `preview_blocked` (the shard-3 `fleet-review-rework` failure).
  for (const [owned, requiredRoute] of [
    ["tasks/task_policy/INDEX.md", "task-lifecycle"],
    ["tasks/task_policy/executions/exe-1.md", "task-lifecycle"],
    ["tasks/task_policy/progress.md", "task-progress-append"],
  ] as const)
    assert.deepEqual(scanFixture(null, owned, Buffer.from("edited locally\n")), {
      policyIds: [],
      blocked: [`path is owned by ${requiredRoute}`],
      blockedRoutes: [requiredRoute],
      blockedCodes: ["doc_route_owned"],
      inapplicable: [],
    });
  // A route-owned path the doc channel does not recognize is still attributed to its owner; losing
  // that identity turns the package-wide task gate into a false refusal.
  assert.deepEqual(scanFixture(null, "tasks/task_policy/reviews/.DS_Store", dsStore), {
    policyIds: [],
    blocked: ["path is owned by task-review-execution"],
    blockedRoutes: ["task-review-execution"],
    blockedCodes: ["doc_route_owned"],
    inapplicable: [],
  });
  // `doc_route_owned` is not a blanket exemption from the block gate: a document this channel does
  // own but cannot carry inline still reports `doc_candidate_too_large` and no route ownership, so
  // callers keep refusing it.
  assert.deepEqual(scanFixture(null, "context/huge.md", Buffer.alloc(256 * 1024 + 1, 0x61)), {
    policyIds: [],
    blocked: ["document exceeds inline limit"],
    blockedRoutes: ["blob-content"],
    blockedCodes: ["doc_candidate_too_large"],
    inapplicable: [],
  });
  const oversizeEvidence = "tasks/task_policy/evidence/dump.json";
  assert.deepEqual(scanFixture(null, oversizeEvidence, Buffer.alloc(256 * 1024 + 1, 0x61)), {
    policyIds: [],
    blocked: [],
    blockedRoutes: [],
    blockedCodes: [],
    inapplicable: [oversizeEvidence],
  });
});

test("an edge doc-status reports a stray non-member as inapplicable, like the center, instead of hiding it", () => {
  // The scan now separates `inapplicable` from `blocked`; the edge's read surface must carry that
  // distinction too, or a file that no longer wedges commands would silently disappear from
  // `doc-status`. The center lists it as `inapplicable` with that reason, so the edge does the same.
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-doc-status-"));
  try {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: policy\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const logical = "tasks/task_policy/evidence/shot.png",
      target = path.join(root, "harness", ...logical.split("/")),
      png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0xab)]);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, png);
    const view: FleetMirrorView = {
      repoId: "policy-repo",
      viewId: "policy-node",
      viewDir: path.join(root, "view"),
      revision: 1,
      schemaGeneration: 1,
      headDigest: `sha256:${"0".repeat(64)}`,
      manifestDigest: `sha256:${"1".repeat(64)}:0`,
      ledgerGeneration: 1,
      readerProfile: null,
      authorizationShapeDigest: "",
      entries: new Map(),
    };
    const receipt = readEdgeDocWorkspace(
      root,
      view,
      {
        taskIdForDocumentPath: (candidate: string) => {
          assert.equal(candidate, logical);
          return null;
        },
      } as never,
      { kind: "doc-status", paths: [logical] } as never,
    );
    assert.deepEqual(
      receipt.rows.map(({ path: rowPath, state, reason }) => [rowPath, state, reason]),
      [[logical, "inapplicable", "path is not a supported textual document"]],
      JSON.stringify(receipt.summary),
    );
    assert.match(receipt.summary, /inapplicable/u);
  } finally {
    removeTempRepository(root);
  }
});

test("edge doc policy and carry rules share one dual-sync cluster", { timeout: 180_000 }, async (suite) => {
  const fixture = await dualSyncFixture();
  suite.after(() => fixture.close());

  await suite.test(
    "an edge submit of a persisted NUL-bearing .txt keeps its opaque policy through the center",
    { timeout: 90_000 },
    async () => {
      const created = await fixture.createTask("node-one", "task-edge-policy", "Edge persisted policy"),
        logical = `${created.packagePath}/artifacts/notes/report.txt`,
        source = path.join(fixture.repo, "edge-policy-source.txt");
      // The persisted row is real: the center accepted this path under the opaque textual policy while
      // it still held decodable text. The edge now edits it to bytes that carry a NUL, which today's
      // byte judgment calls non-textual.
      writeFileSync(source, "report line one\ntail\n");
      const seeded = await fixture.centerRun({
        kind: "task-artifact-add",
        taskId: created.taskId,
        source: "edge-policy-source.txt",
        destination: "notes/report.txt",
      });
      assert.equal(seeded.outcome, "applied", JSON.stringify(seeded).slice(0, 600));
      await fixture.waitPublished(String(seeded.opId));
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
      const target = fixture.worktree("node-one", logical);
      assert.deepEqual(readFileSync(target), Buffer.from("report line one\ntail\n"));
      writeFileSync(target, persistedBody);
      assert.equal(sha256Bytes(readFileSync(target)), sha256Bytes(persistedBody), "local edit is the NUL-bearing row");

      // A non-plan task-package document cannot ride the bare edge `doc-submit` channel
      // (`task_docs_require_task_command`); it rides the canonical task command's carried docChanges,
      // which is the edge path that recomputed the policy from bytes before this fix.
      const carried = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-edge-policy",
      });
      assert.equal(carried.ok, true, JSON.stringify(carried).slice(0, 800));
      assert.equal(
        sha256Bytes(readFileSync(target)),
        sha256Bytes(persistedBody),
        "the carried edit is still the NUL-bearing row after the task command",
      );
      await fixture.waitPublished(String(carried.opId));
      // The carried edit lands in the task event's carriedDocumentClaims, not a separate doc event:
      // one serial command, lifecycle and documents in the same canonical commit.
      const submittedEvent = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
          .read()
          .events.filter((event) => JSON.stringify(event.payload).includes(`"path":"${logical}"`))
          .at(-1),
        payload = submittedEvent?.payload as
          | { readonly carriedDocumentClaims?: readonly Record<string, unknown>[] }
          | undefined,
        submittedChange = payload?.carriedDocumentClaims?.find((claim) => claim.path === logical) as
          | {
              readonly policyId?: string;
              readonly candidate?: { readonly sha256?: string; readonly mediaType?: string };
            }
          | undefined;
      assert.deepEqual(
        [submittedChange?.policyId, submittedChange?.candidate?.mediaType, submittedChange?.candidate?.sha256],
        [OPAQUE_TEXTUAL_POLICY_ID, "text/plain", sha256Bytes(persistedBody)],
        JSON.stringify(carried).slice(0, 800),
      );
      assert.equal(
        (submittedEvent?.payload as { readonly carriedDocumentClaims?: unknown }).carriedDocumentClaims !== undefined,
        true,
      );
    },
  );

  await suite.test(
    "an edge task command carries a persisted opaque .log row edited to decodable text",
    { timeout: 90_000 },
    async () => {
      // The reviewer's real row: `.../artifacts/production-dryrun-resolved-20260901.log`, persisted under
      // `opaque-textual-whole-file/v1` with `text/x-harness-opaque`. Its name is neither `.md`/`.txt` nor
      // a binary-table name, so a byte-decided membership test reads the plain-text edit as opaque-textual
      // and drops it: the command then reports `no_changes` + ok while the local edit never lands. The
      // same document carrying a NUL byte submits, so the row's status would flip on the edit's bytes.
      const created = await fixture.createTask("node-one", "task-edge-log-policy", "Edge opaque log policy"),
        logical = `${created.packagePath}/artifacts/production-dryrun-resolved.log`,
        source = path.join(fixture.repo, "edge-policy-log-source.log"),
        decodableEdit = "report line one\ntail\ntrailing note\n";
      writeFileSync(source, "report line one\ntail\n");
      const seeded = await fixture.centerRun({
        kind: "task-artifact-add",
        taskId: created.taskId,
        source: "edge-policy-log-source.log",
        destination: "production-dryrun-resolved.log",
      });
      assert.equal(seeded.outcome, "applied", JSON.stringify(seeded).slice(0, 600));
      await fixture.waitPublished(String(seeded.opId));
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
      const target = fixture.worktree("node-one", logical);
      // The center wrote the row under the opaque policy although its bytes decode as text.
      assert.equal(readFileSync(target, "utf8"), "report line one\ntail\n");
      writeFileSync(target, decodableEdit);

      const carried = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-edge-log-policy",
      });
      assert.equal(carried.ok, true, JSON.stringify(carried).slice(0, 800));
      await fixture.waitPublished(String(carried.opId));
      const submittedEvent = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
          .read()
          .events.filter((event) => JSON.stringify(event.payload).includes(`"path":"${logical}"`))
          .at(-1),
        payload = submittedEvent?.payload as
          | { readonly carriedDocumentClaims?: readonly Record<string, unknown>[] }
          | undefined,
        submittedChange = payload?.carriedDocumentClaims?.find((claim) => claim.path === logical) as
          | {
              readonly policyId?: string;
              readonly candidate?: { readonly sha256?: string; readonly mediaType?: string };
            }
          | undefined;
      // The decodable edit is carried under the policy the center wrote the row with, not dropped and not
      // reclassified as a raw artifact.
      assert.deepEqual(
        [submittedChange?.policyId, submittedChange?.candidate?.mediaType, submittedChange?.candidate?.sha256],
        [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", sha256Bytes(Buffer.from(decodableEdit))],
        JSON.stringify(carried).slice(0, 800),
      );
    },
  );

  await suite.test(
    "an edge task-start carries a persisted raw .log row edited to decodable text",
    { timeout: 90_000 },
    async () => {
      const created = await fixture.createTask("node-one", "task-edge-raw-policy", "Edge raw policy"),
        logical = `${created.packagePath}/artifacts/production-dryrun-resolved.log`,
        source = path.join(fixture.repo, "edge-raw-policy-source.log"),
        rawBytes = Buffer.from([0x80]),
        decodableEdit = Buffer.from("report line one\ntail\ntrailing note\n");
      writeFileSync(source, rawBytes);
      const seeded = await fixture.centerRun({
        kind: "task-artifact-add",
        taskId: created.taskId,
        source: "edge-raw-policy-source.log",
        destination: "production-dryrun-resolved.log",
      });
      assert.equal(seeded.outcome, "applied", JSON.stringify(seeded).slice(0, 600));
      await fixture.waitPublished(String(seeded.opId));
      const seededEvent = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo }).readEvent(
          String(seeded.opId),
        ),
        seededPayload = seededEvent?.payload as { readonly changes?: readonly Record<string, unknown>[] } | undefined;
      assert.equal(seededPayload?.changes?.[0]?.policyId, RAW_ARTIFACT_POLICY_ID);
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
      const target = fixture.worktree("node-one", logical);
      assert.equal(
        locateFleetMirrorView(path.join(fixture.root, "node-one-edge"), "dual-repo", "node-one")?.entries.get(logical)
          ?.policyId,
        RAW_ARTIFACT_POLICY_ID,
        "the replica row retains the raw policy used for membership",
      );
      assert.deepEqual(readFileSync(target), rawBytes);
      writeFileSync(target, decodableEdit);

      const started = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-edge-raw-policy",
      });
      assert.equal(started.ok, true, JSON.stringify(started).slice(0, 800));
      await fixture.waitPublished(String(started.opId));
      const submittedEvent = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
          .read()
          .events.filter((event) => JSON.stringify(event.payload).includes(`"path":"${logical}"`))
          .at(-1),
        payload = submittedEvent?.payload as
          | { readonly carriedDocumentClaims?: readonly Record<string, unknown>[] }
          | undefined,
        submittedChange = payload?.carriedDocumentClaims?.find((claim) => claim.path === logical) as
          | {
              readonly policyId?: string;
              readonly candidate?: { readonly sha256?: string; readonly mediaType?: string };
            }
          | undefined;
      assert.deepEqual(
        [submittedChange?.policyId, submittedChange?.candidate?.mediaType, submittedChange?.candidate?.sha256],
        [OPAQUE_TEXTUAL_POLICY_ID, "text/x-harness-opaque", sha256Bytes(decodableEdit)],
        JSON.stringify(started).slice(0, 800),
      );
      // The reviewer's probe, as a regression: a task package gains new evidence during the work —
      // `.log`, `.json`, `.csv` under `artifacts/`, none with a persisted row yet. The center classifies
      // all three as candidates; before the shared membership rule the edge blocked them and every task
      // command failed until the center had created a row first, which is the extra round-trip this task
      // deletes. The same command must now carry them and their bytes must land.
      const fresh = [
        `${created.packagePath}/artifacts/evidence/probe-run.log`,
        `${created.packagePath}/artifacts/reports/dispatch_probe.json`,
        `${created.packagePath}/artifacts/evidence/rows.csv`,
      ];
      for (const logical of fresh) fixture.writeWorktree("node-one", logical, '{"probe":true}\n');
      const carriedFresh = await fixture.edgeTask("node-one", {
        kind: "task-progress-append",
        taskId: created.taskId,
        text: "fresh evidence",
      });
      assert.equal(carriedFresh.ok, true, JSON.stringify(carriedFresh).slice(0, 800));
      await fixture.waitPublished(String(carriedFresh.opId));
      const progressEvent = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo }).readEvent(
          String(carriedFresh.opId),
        ),
        carriedChanges = (
          progressEvent?.payload as { readonly carriedDocumentClaims?: readonly Record<string, unknown>[] } | undefined
        )?.carriedDocumentClaims;
      for (const logical of fresh) {
        const change = carriedChanges?.find((claim) => claim.path === logical) as
          | { readonly policyId?: string; readonly candidate?: { readonly sha256?: string } }
          | undefined;
        assert.deepEqual(
          [change?.policyId, change?.candidate?.sha256],
          [OPAQUE_TEXTUAL_POLICY_ID, sha256Bytes(Buffer.from('{"probe":true}\n'))],
          `${logical}: ${JSON.stringify(carriedFresh).slice(0, 800)}`,
        );
      }
    },
  );

  await suite.test(
    "an edge task-start carries text while leaving raw image bytes outside lifecycle claims",
    { timeout: 90_000 },
    async () => {
      const created = await fixture.createTask("node-one", "task-edge-image-policy", "Edge image policy"),
        imagePath = `${created.packagePath}/artifacts/screenshots/shot.png`,
        webpPath = `${created.packagePath}/artifacts/screenshots/shot.webp`,
        logPath = `${created.packagePath}/artifacts/evidence/startup.log`,
        imageBytes = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.alloc(32, 0xab),
        ]),
        webpBytes = Buffer.from("RIFF0000WEBPVP8 "),
        logBytes = Buffer.from("startup completed\n");
      for (const [logical, bytes] of [
        [imagePath, imageBytes],
        [webpPath, webpBytes],
        [logPath, logBytes],
      ] as const) {
        const target = fixture.worktree("node-one", logical);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      }

      const started = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-edge-image-policy",
      });
      assert.equal(started.ok, true, JSON.stringify(started).slice(0, 800));
      await fixture.waitPublished(String(started.opId));

      const event = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo }).readEvent(String(started.opId)),
        carried = (
          event?.payload as { readonly carriedDocumentClaims?: readonly { readonly path: string }[] } | undefined
        )?.carriedDocumentClaims;
      assert.ok(
        carried?.some((claim) => claim.path === logPath),
        "text candidates remain atomic with task-start",
      );
      assert.equal(carried?.some((claim) => claim.path === imagePath) ?? false, false);
      assert.equal(carried?.some((claim) => claim.path === webpPath) ?? false, false);
      assert.deepEqual(readFileSync(fixture.worktree("node-one", imagePath)), imageBytes);
      assert.deepEqual(readFileSync(fixture.worktree("node-one", webpPath)), webpBytes);
      assert.equal(fixture.view("node-one")?.entries.has(imagePath) ?? true, false);
    },
  );

  await suite.test(
    "a stray binary outside artifacts/ does not refuse the package's task commands",
    { timeout: 90_000 },
    async () => {
      // F7 review finding, end to end on the real dual-node fixture. A file inside the task package but
      // outside `artifacts/` — the shape of a screenshot saved next to the plan, a `.DS_Store`, a
      // NUL-bearing note — has no persisted row and bytes the shared classifier does not recognize. The
      // center answers `inapplicable` and proceeds; the edge used to answer `blocked`, and both task
      // command gates refuse on any non-route-owned block, so one such file wedged `task-start`,
      // `task-progress-append` and `doc-submit` for the whole package. This test proves the two nodes
      // now agree by running the commands with the stray file present and comparing the center's answer
      // for the same path.
      const created = await fixture.createTask("node-one", "task-edge-stray", "Edge stray binary"),
        stray = `${created.packagePath}/evidence/shot.png`,
        strayBytes = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.alloc(32, 0xab),
        ]),
        dsStore = `${created.packagePath}/.DS_Store`,
        routeOwnedStray = `${created.packagePath}/reviews/.DS_Store`,
        oversizeEvidence = `${created.packagePath}/evidence/dump.json`,
        oversizeBytes = Buffer.alloc(256 * 1024 + 1, 0x61);
      // Write the bytes, not a string: the point is undecodable content at a name the classifier does
      // not resolve inside the package's non-artifacts subtree.
      for (const [logical, bytes] of [
        [stray, strayBytes],
        [dsStore, Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31, 0x00, 0x00, 0x10, 0x00])],
        [routeOwnedStray, Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42, 0x75, 0x64, 0x31, 0x00, 0x00, 0x10, 0x00])],
        [oversizeEvidence, oversizeBytes],
      ] as const) {
        const target = fixture.worktree("node-one", logical),
          parent = path.dirname(target);
        mkdirSync(parent, { recursive: true });
        writeFileSync(target, bytes);
      }
      // The center's own answer for the same path and bytes: `inapplicable`, not blocked. This is the
      // comparison that makes the edge's old `blocked` a divergence rather than a preference.
      const centerStatus = await fixture.centerRun({ kind: "doc-status", paths: [stray] }),
        centerRows = JSON.parse(String(centerStatus.evidence).slice("doc-scan:".length)) as {
          readonly rows: readonly { readonly path: string; readonly state: string }[];
        },
        centerRow = centerRows.rows.find((row) => row.path === stray);
      assert.deepEqual(
        [centerRow?.state, centerRow?.reason ?? null],
        ["inapplicable", "path is not a supported textual document"],
        JSON.stringify(centerStatus).slice(0, 800),
      );
      const oversizeStatus = await fixture.centerRun({ kind: "doc-status", paths: [oversizeEvidence] }),
        oversizeRows = JSON.parse(String(oversizeStatus.evidence).slice("doc-scan:".length)) as {
          readonly rows: readonly { readonly path: string; readonly state: string; readonly reason: string | null }[];
        },
        oversizeRow = oversizeRows.rows.find((row) => row.path === oversizeEvidence);
      assert.deepEqual(
        [oversizeRow?.state, oversizeRow?.reason ?? null],
        ["inapplicable", "path is not a supported textual document"],
        JSON.stringify(oversizeStatus).slice(0, 800),
      );
      const routeOwnedStatus = await fixture.centerRun({ kind: "doc-status", paths: [routeOwnedStray] }),
        routeOwnedRows = JSON.parse(String(routeOwnedStatus.evidence).slice("doc-scan:".length)) as {
          readonly rows: readonly { readonly path: string; readonly state: string; readonly reason: string | null }[];
        },
        routeOwnedRow = routeOwnedRows.rows.find((row) => row.path === routeOwnedStray);
      assert.deepEqual(
        [routeOwnedRow?.state, routeOwnedRow?.reason ?? null],
        ["blocked", "path is owned by task-review-execution"],
        JSON.stringify(routeOwnedStatus).slice(0, 800),
      );

      // With the stray files present, the package's commands must still work. `task-start` carries the
      // ordinary document set; before the fix it threw `preview_blocked` naming the stray png.
      const started = await fixture.edgeTask("node-one", {
        kind: "task-start",
        taskId: created.taskId,
        executionId: "exe-edge-stray",
      });
      assert.equal(started.ok, true, JSON.stringify(started).slice(0, 800));
      await fixture.waitPublished(String(started.opId));
      const progressed = await fixture.edgeTask("node-one", {
        kind: "task-progress-append",
        taskId: created.taskId,
        text: "stray binary present",
      });
      assert.equal(progressed.ok, true, JSON.stringify(progressed).slice(0, 800));
      await fixture.waitPublished(String(progressed.opId));
      // The stray bytes were never published: they are not this channel's business, which is exactly the
      // center's `inapplicable` answer. The worktree keeps the local file untouched.
      assert.deepEqual(readFileSync(fixture.worktree("node-one", stray)), strayBytes);
      const view = fixture.view("node-one");
      assert.equal(view?.entries.has(stray) ?? true, false, "an inapplicable path is never carried to the center");
      assert.equal(view?.entries.has(dsStore) ?? true, false, "an inapplicable .DS_Store is never carried");
      assert.equal(view?.entries.has(routeOwnedStray) ?? true, false, "a route-owned path stays outside this channel");
      assert.equal(
        view?.entries.has(oversizeEvidence) ?? true,
        false,
        "an oversize path is not read into this channel",
      );
    },
  );

  await suite.test(
    "edge lifecycle commands leave unsupported, oversized, and deleted docs to the center's existing paths",
    { timeout: 180_000 },
    async () => {
      const cases = [
        {
          name: "NUL-bearing .log",
          relativePath: "evidence/binary.log",
          initial: Buffer.from("seed log\n"),
          changed: Buffer.from([0x80, 0x00]),
        },
        {
          name: "300 KiB .log",
          relativePath: "evidence/large.log",
          initial: Buffer.from("seed log\n"),
          changed: Buffer.alloc(300 * 1024, 0x61),
        },
        {
          name: ">256 KiB design.md",
          relativePath: "notes/design.md",
          initial: Buffer.from("# Design\n"),
          changed: Buffer.alloc(256 * 1024 + 1, 0x61),
        },
        {
          name: "deleted design.md",
          relativePath: "notes/deleted-design.md",
          initial: Buffer.from("# Design\n"),
          changed: null,
        },
      ] as const;

      const outcomes: { readonly name: string; readonly center: string; readonly edge: string }[] = [];
      for (const [index, row] of cases.entries()) {
        const edgeTask = await fixture.createTask(
            "node-one",
            `task-edge-prescan-${index}`,
            `Edge pre-scan case ${index}`,
          ),
          centerTask = await fixture.createTask(
            "node-two",
            `task-center-prescan-${index}`,
            `Center pre-scan case ${index}`,
          ),
          edgePath = `${edgeTask.packagePath}/${row.relativePath}`,
          centerPath = `${centerTask.packagePath}/${row.relativePath}`;
        for (const logical of [edgePath, centerPath]) {
          const canonical = path.join(fixture.repo, "harness", ...logical.split("/"));
          mkdirSync(path.dirname(canonical), { recursive: true });
          writeFileSync(canonical, row.initial);
        }
        const seeded = await fixture.centerRun({ kind: "doc-submit", paths: [edgePath, centerPath] });
        assert.equal(seeded.outcome, "applied", `${row.name}: seed ${JSON.stringify(seeded).slice(0, 800)}`);
        await fixture.waitPublished(String(seeded.opId));
        assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
        for (const logical of [edgePath, centerPath]) {
          const canonical = path.join(fixture.repo, "harness", ...logical.split("/")),
            edge = fixture.worktree("node-one", logical);
          if (row.changed === null) rmSync(canonical);
          else writeFileSync(canonical, row.changed);
          if (logical === edgePath) {
            if (row.changed === null) rmSync(edge);
            else writeFileSync(edge, row.changed);
          }
        }

        const edgeReceipt = await fixture
            .edgeTask("node-one", {
              kind: "task-start",
              taskId: edgeTask.taskId,
              executionId: `exe-edge-prescan-${index}`,
            })
            .then((receipt) => ({
              outcome: String(receipt.outcome ?? (receipt.ok ? "applied" : "rejected")),
              opId: typeof receipt.opId === "string" ? receipt.opId : null,
              detail: String(receipt.code ?? receipt.rejectionExplanation ?? ""),
            }))
            .catch((error: unknown) => ({
              outcome: `threw:${typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error)}`,
              opId: null,
              detail: error instanceof Error ? error.message : String(error),
            })),
          centerResult = await fixture.centerRun({
            kind: "task-start",
            taskId: centerTask.taskId,
            executionId: `exe-center-prescan-${index}`,
          });
        assert.equal(
          centerResult.outcome,
          "applied",
          `${row.name}: center ${JSON.stringify(centerResult).slice(0, 800)}`,
        );
        outcomes.push({
          name: row.name,
          center: String(centerResult.outcome),
          edge: `${edgeReceipt.outcome}${edgeReceipt.detail ? `:${edgeReceipt.detail}` : ""}`,
        });
        if (edgeReceipt.outcome === "applied" && edgeReceipt.opId !== null)
          await fixture.waitPublished(edgeReceipt.opId);
        await fixture.edgeDocSync("node-one");
      }
      assert.deepEqual(
        outcomes,
        cases.map((row) => ({ name: row.name, center: "applied", edge: "applied" })),
      );
    },
  );

  // Run before the stopResidentSync("node-two") test below so both nodes remain synced during task creation.
  await suite.test(
    "edge doc sync gives the artifact add command for a new file in a slugged task package",
    { timeout: 90_000 },
    async () => {
      const { taskId, packagePath } = await fixture.createTask("node-one", "task-rework", "CEO notes"),
        other = await fixture.createTask("node-one", "task-other", "Other package"),
        otherExisting = `${other.packagePath}/artifacts/notes/already-added.md`,
        otherExistingSource = path.join(fixture.repo, "already-added.md");
      writeFileSync(otherExistingSource, "# Existing attachment\n");
      const existingAdded = await fixture.centerRun({
        kind: "task-artifact-add",
        taskId: other.taskId,
        source: "already-added.md",
        destination: "notes/already-added.md",
      });
      assert.equal(existingAdded.outcome, "applied", JSON.stringify(existingAdded));
      await fixture.waitPublished(String(existingAdded.opId));
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);

      const started = await fixture.edgeTask("node-one", { kind: "task-start", taskId, executionId: "exec-rework" });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await fixture.waitPublished(String(started.opId));

      const destination = "artifacts/notes/rework request.md",
        logical = `${packagePath}/${destination}`,
        source = `harness/${logical}`;
      fixture.writeWorktree("node-one", logical, "# Rework\n");
      const otherPath = `${other.packagePath}/artifacts/other.md`;
      fixture.writeWorktree("node-one", otherPath, "# Other\n");
      const command = `ha task artifact add ${taskId} --source '${source}' --destination '${destination}'`;
      const refused = await fixture.edgeTask("node-one", {
        kind: "doc-submit",
        paths: [source, `harness/${otherPath}`, `harness/${otherExisting}`],
        pathCoordinate: "workspace",
      });
      assert.equal(refused.code, "task_docs_require_task_command", JSON.stringify(refused));
      const rendered = renderCliReceipt(refused).text;
      assert.ok(rendered.includes(command), `${JSON.stringify(refused)}\n${rendered}`);
      assert.ok(
        rendered.includes(
          `ha task artifact add ${other.taskId} --source harness/${otherPath} --destination artifacts/other.md`,
        ),
        rendered,
      );
      assert.equal(
        rendered.includes(
          `ha task artifact add ${other.taskId} --source harness/${otherExisting} --destination artifacts/notes/already-added.md`,
        ),
        false,
        rendered,
      );
      assert.match(rendered, /write lease/u);

      const parsed = parseThinCommand(
        ["task", "artifact", "add", taskId, "--source", source, "--destination", destination],
        fixture.channel("node-one").workspaceRoot,
      );
      assert.ok(parsed.ok);
      const added = await fixture.edgeTask("node-one", {
        ...parsed.command.action,
        pathCoordinate: parsed.command.pathCoordinate,
      });
      assert.equal(added.outcome, "applied", JSON.stringify(added));
      await fixture.waitPublished(String(added.opId));
      const shown = await fixture.centerRun({ kind: "doc-show", path: logical });
      assert.equal(shown.evidence, "# Rework\n");
    },
  );

  await suite.test(
    "remote-edge doc-submit succeeds for first-time and unmaterialized-baseline docs while preserving base_blob_changed conflicts",
    { timeout: 90_000 },
    async () => {
      await fixture.edgeDocSync("node-one");
      await fixture.edgeDocSync("node-two");

      // 1. Genuine first-time center write (`base === undefined` -> `baseBlobSha256: null`).
      const firstBody = "# Brand-new edge skill\n\nAuthored on remote-edge before existing on center.\n";
      fixture.writeWorktree("node-one", "skills/first-time/SKILL.md", firstBody);
      const firstSubmit = await fixture.edgeTask("node-one", {
        kind: "doc-submit",
        paths: ["harness/skills/first-time/SKILL.md"],
        pathCoordinate: "workspace",
      });
      assert.equal(firstSubmit.outcome, "applied", JSON.stringify(firstSubmit));
      await fixture.waitPublished(String(firstSubmit.opId));
      const shownFirst = await fixture.centerRun({ kind: "doc-show", path: "skills/first-time/SKILL.md" });
      assert.equal(shownFirst.outcome, "applied", JSON.stringify(shownFirst));
      assert.equal(shownFirst.evidence, firstBody);

      // 2. Unmaterialized baseline (`skills/gui-acceptance/SKILL.md` shape): center holds v1,
      // while node-one had pre-existing local edits so applyCanonicalTree omitted the path from
      // `.harness/fleet-materialized.json` `entries`.
      const centerGuiV1 = "# GUI acceptance v1 on center\n";
      const localGuiEdited = "# GUI acceptance edited locally before edge materialization\n";
      fixture.writeWorktree("node-one", "skills/gui-acceptance/SKILL.md", localGuiEdited);
      const centerGuiPath = path.join(fixture.repo, "harness/skills/gui-acceptance/SKILL.md");
      mkdirSync(path.dirname(centerGuiPath), { recursive: true });
      writeFileSync(centerGuiPath, centerGuiV1);
      const seededCenterGui = await fixture.centerRun({
        kind: "doc-submit",
        paths: ["skills/gui-acceptance/SKILL.md"],
      });
      assert.equal(seededCenterGui.outcome, "applied", JSON.stringify(seededCenterGui));
      await fixture.waitPublished(String(seededCenterGui.opId));

      await fixture.edgeDocSync("node-one");
      const nodeOneChannel = fixture.channel("node-one");
      const marker = JSON.parse(
        readFileSync(path.join(nodeOneChannel.workspaceRoot, ".harness/fleet-materialized.json"), "utf8"),
      ) as { readonly entries?: Record<string, string> };
      assert.equal(
        Object.hasOwn(marker.entries ?? {}, "skills/gui-acceptance/SKILL.md"),
        false,
        "dirty pre-existing file must be omitted from fleet-materialized.json entries",
      );

      // Agent-attributed remote-edge reads (`action.executor` present without execution credential)
      // must bind & strip `executor` and report center's sha256 as baseBlobSha256.
      const readRuntime = makeRepoReadRuntime({
        repoId: "dual-repo",
        rootDir: nodeOneChannel.workspaceRoot,
        mode: "remote-edge",
        edgeConfig: () => ({
          schema: "fleet-edge-config/v1",
          repoId: "dual-repo",
          host: nodeOneChannel.host,
          port: nodeOneChannel.port,
          caPath: nodeOneChannel.caPath,
          servername: nodeOneChannel.servername,
          nodeId: "node-one",
          credential: nodeOneChannel.credential,
          viewRoot: nodeOneChannel.viewRoot,
          quotaBytes: nodeOneChannel.quotaBytes,
        }),
      });
      try {
        const edgeBinding = {
          actor: { principal: { personId: nodeOneChannel.principalId }, executor: null },
          source: "local" as const,
          sessionEnvironment: { HARNESS_ACTOR: "agent:carbon-high" },
        };
        const edgeShow = (await readRuntime.run(
          {
            kind: "doc-show",
            path: "skills/gui-acceptance/SKILL.md",
            executor: { kind: "agent", id: "runtime-session:runtime_probe" },
          } as never,
          edgeBinding,
        )) as Record<string, unknown>;
        assert.equal(edgeShow.outcome, "applied", JSON.stringify(edgeShow));
        assert.equal(edgeShow.evidence, centerGuiV1);

        const edgeStatus = (await readRuntime.run(
          {
            kind: "doc-status",
            paths: ["skills/gui-acceptance/SKILL.md"],
            executor: { kind: "agent", id: "carbon-high" },
          } as never,
          edgeBinding,
        )) as { readonly outcome?: string; readonly rows?: readonly Record<string, unknown>[] };
        assert.equal(edgeStatus.outcome, "applied", JSON.stringify(edgeStatus));
        assert.equal(edgeStatus.rows?.[0]?.baseBlobSha256, sha256Text(centerGuiV1));
      } finally {
        await readRuntime.close();
      }

      const unmaterializedSubmit = await fixture.edgeTask("node-one", {
        kind: "doc-submit",
        paths: ["harness/skills/gui-acceptance/SKILL.md"],
        pathCoordinate: "workspace",
      });
      assert.equal(unmaterializedSubmit.outcome, "applied", JSON.stringify(unmaterializedSubmit));
      await fixture.waitPublished(String(unmaterializedSubmit.opId));
      const shownAfterEdgeSubmit = await fixture.centerRun({
        kind: "doc-show",
        path: "skills/gui-acceptance/SKILL.md",
      });
      assert.equal(shownAfterEdgeSubmit.evidence, localGuiEdited);

      // 3. Negative control: when `.harness/fleet-materialized.json` records a prior base sha
      // while center advances concurrently, `marker.entries[logical]` wins over `view.entries`
      // and center rejects with `base_blob_changed`.
      await fixture.edgeDocSync("node-two");
      const centerGuiV3 = "# GUI acceptance v3 written concurrently on center\n";
      writeFileSync(centerGuiPath, centerGuiV3);
      const centerAdvance = await fixture.centerRun({
        kind: "doc-submit",
        paths: ["skills/gui-acceptance/SKILL.md"],
      });
      assert.equal(centerAdvance.outcome, "applied", JSON.stringify(centerAdvance));
      await fixture.waitPublished(String(centerAdvance.opId));

      await fixture.stopResidentSync("node-two");
      const nodeTwoChannel = fixture.channel("node-two");
      await catchUpReplica({
        hostname: nodeTwoChannel.host,
        port: nodeTwoChannel.port,
        ca: readFileSync(nodeTwoChannel.caPath),
        servername: nodeTwoChannel.servername,
        nodeId: "node-two",
        credential: nodeTwoChannel.credential,
        readAccessToken: nodeTwoChannel.readAccessToken,
        repoId: "dual-repo",
        viewRoot: nodeTwoChannel.viewRoot,
        diskQuotaBytes: nodeTwoChannel.quotaBytes,
      });
      fixture.writeWorktree("node-two", "skills/gui-acceptance/SKILL.md", "# Stale concurrent edit from node-two\n");
      const staleSubmit = await fixture.edgeTask("node-two", {
        kind: "doc-submit",
        paths: ["harness/skills/gui-acceptance/SKILL.md"],
        pathCoordinate: "workspace",
      });
      assert.equal(staleSubmit.outcome, "op_rejected", JSON.stringify(staleSubmit));
      assert.equal(staleSubmit.code, "base_blob_changed", JSON.stringify(staleSubmit));
    },
  );
});

test(
  "GUI documents, binary bytes and workspace events read the same replica cut offline",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = f.owners.keycloak.fetch;
    t.after(() => {
      globalThis.fetch = originalFetch;
    });
    assert.equal(
      (await f.command("center-node", { kind: "task-create", taskId: "gui-content", title: "GUI content" })).outcome,
      "applied",
    );
    assert.equal((await f.command("center-node", { kind: "task-start", taskId: "gui-content" })).outcome, "applied");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
    writeFileSync(path.join(f.repo, "diagram.png"), bytes);
    const added = await f.host.run(
      "lease-repo",
      { kind: "task-artifact-add", taskId: "gui-content", source: "diagram.png", destination: "diagram.png" },
      localAuthFixture(),
    );
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    assert.equal(
      (await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuthFixture())).outcome,
      "applied",
    );
    const source = path.join(f.repo, "research", "edge-content");
    mkdirSync(path.join(source, "reserved"), { recursive: true });
    writeFileSync(path.join(source, "README.md"), "# Owned replica bytes\n");
    execFileSync("git", ["-C", f.repo, "add", "research/edge-content"]);
    execFileSync("git", ["-C", f.repo, "commit", "-qm", "add entity source"]);
    const entityKind = "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16";
    const imported = await f.host.run(
      "lease-repo",
      { mode: "snapshot", kind: "entity-import", entityKind, locator: "research/edge-content", expectedVersion: 0 },
      localAuthFixture(),
    );
    assert.equal(imported.outcome, "applied", JSON.stringify(imported));
    const entityId = JSON.parse(String(imported.evidence)).preview.entityId as string;
    removeTempRepository(source);
    const expectedContent = await f.host.read(
      "lease-repo",
      "repo.entity.content.read",
      { entityKind, entityId },
      localAuthFixture(),
    );
    assert.equal(expectedContent.outcome, "directory");
    assert.ok(expectedContent.entries.some((entry) => entry.path === "reserved" && entry.directory));
    const e = await fleetEdgeHostFixture(t, f, {
      oidcPorts: { fetch: (input, init) => globalThis.fetch(input, init) },
    });
    await catchUpReplica({ ...f.peer("node-one"), viewRoot: e.viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    const scope = await f.host.read(
      "lease-repo",
      "repo.workspace.scope.read",
      { rootTaskId: "gui-content" },
      localAuthFixture(),
    );
    const events = await f.host.read(
      "lease-repo",
      "observe.tail",
      { kind: "events", direction: "history" },
      localAuthFixture(),
    );
    const documents = await f.host.read(
      "lease-repo",
      "repo.tasks.documents.list",
      { taskId: "gui-content" },
      localAuthFixture(),
    );
    const plan = await f.host.read(
      "lease-repo",
      "repo.tasks.document.read",
      { taskId: "gui-content", path: "task_plan.md" },
      localAuthFixture(),
    );
    const healthy = (await e.host.run(
      "lease-repo",
      { kind: "doctor-health" },
      localAuthFixture(),
    )) as unknown as Record<string, unknown>;
    assert.equal(healthy.failureCode, null, JSON.stringify(healthy));
    assert.equal(healthy.lag, 0);
    assert.deepEqual(healthy.currentCut, healthy.centerCut);
    assert.equal(typeof healthy.authorizationShapeDigest, "string");
    assert.equal(typeof healthy.schemaGeneration, "number");
    await f.center.close();
    let id = 10;
    const read = async (method: string, payload: Record<string, unknown>) => {
      const response = await e.rpc.handle({
        jsonrpc: "2.0",
        id: id++,
        method,
        params: { repo: { repoId: "lease-repo" }, payload },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      assert.notEqual((response.result as { ok?: boolean }).ok, false, JSON.stringify(response));
      assert.ok((response.result as { cut?: unknown }).cut, `${method} lacks replica cut`);
      return repositoryReadData(response.result) as Record<string, unknown>;
    };
    for (const kind of ["event-show"]) {
      const raw = await e.command({ kind, opId: "absent" });
      assert.equal(raw.code, "replica_unavailable", JSON.stringify(raw));
    }
    const receiptUnavailable = await e.host.run(
      "lease-repo",
      { kind: "receipt-show", opId: "absent" },
      localAuthFixture(),
    );
    assert.equal(receiptUnavailable.code, "replica_unavailable", JSON.stringify(receiptUnavailable));
    const eventPage = await e.command({ kind: "event-list", limit: 2 });
    assert.equal(eventPage.ok, true, JSON.stringify(eventPage));
    const eventData = JSON.parse(String(eventPage.evidence));
    assert.equal(eventData.rows.length, 2);
    assert.equal(eventData.hasMore, true);
    const reviewed = await e.command({ kind: "task-review", taskId: "gui-content" });
    assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
    const planPath = plan.repositoryPath.replace(/^harness\//, "");
    const shown = await e.command({ kind: "doc-show", path: planPath });
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.equal(shown.evidence, plan.body, JSON.stringify(shown));
    const firstRange = await e.command({ kind: "doc-show", path: planPath, offset: 0, length: 8 });
    assert.equal(firstRange.ok, true, JSON.stringify(firstRange));
    assert.deepEqual(Buffer.from(String(firstRange.evidence), "base64"), Buffer.from(plan.body).subarray(0, 8));
    const pin = { contentSha256: firstRange.evidenceBlobSha256, contentRevision: firstRange.evidenceWorkspaceRevision };
    const secondRange = await e.command({ kind: "doc-show", path: planPath, offset: 8, length: 8, ...pin });
    assert.equal(secondRange.ok, true, JSON.stringify(secondRange));
    assert.deepEqual(Buffer.from(String(secondRange.evidence), "base64"), Buffer.from(plan.body).subarray(8, 16));
    const staleRange = await e.command({
      kind: "doc-show",
      path: planPath,
      offset: 8,
      length: 8,
      ...pin,
      contentSha256: "0".repeat(64),
    });
    assert.equal(staleRange.ok, false);
    assert.equal(staleRange.code, "content_changed");
    const missing = await e.command({
      kind: "doc-show",
      path: planPath.replace("task_plan.md", "artifacts/missing.md"),
    });
    assert.equal(missing.code, "document_not_found", JSON.stringify(missing));
    const listed = await read("repo.tasks.documents.list", { taskId: "gui-content" });
    assert.deepEqual(listed.documents, documents.documents);
    const binary = await read("repo.tasks.document.read", { taskId: "gui-content", path: "artifacts/diagram.png" });
    assert.equal(binary.contentKind, "binary");
    assert.deepEqual(Buffer.from(String(binary.bytes), "base64"), bytes);
    assert.equal(binary.uncommitted, false);
    assert.deepEqual(await read("repo.workspace.scope.read", { rootTaskId: "gui-content" }), scope);
    const observed = await read("observe.tail", { kind: "events", direction: "history" });
    assert.deepEqual(observed.items, events.items);
    assert.ok((observed.items as unknown[]).length > 0);
    const explanation = await read("repo.entity.actions.explain", {
      schema: "entity-action-explain-request/v1",
      mode: "object",
      entityKind: null,
      refs: ["task/gui-content"],
    });
    assert.equal(explanation.mode, "object", JSON.stringify(explanation));
    assert.equal((explanation.subjects as unknown[]).length, 1);
    const decisions = await read("repo.decisions.list", { projection: "full" });
    assert.deepEqual(decisions.decisions, []);
    await assert.rejects(
      catchUpReplica({ ...f.peer("node-one"), viewRoot: e.viewRoot, diskQuotaBytes: 64 * 1024 * 1024 }),
    );
    const doctor = async () =>
      (await e.host.run("lease-repo", { kind: "doctor-health" }, localAuthFixture())) as unknown as Record<
        string,
        unknown
      >;
    await waitForState(
      async () => (await doctor()).failureCode === "ECONNREFUSED",
      "the doctor to see the stream down",
    );
    const failed = await doctor();
    assert.deepEqual(failed.currentCut, healthy.currentCut);
    globalThis.fetch = async () => {
      throw new Error("Keycloak fixture offline");
    };
    const denied = await e.rpc.handle({
      jsonrpc: "2.0",
      id: id++,
      method: "repo.entity.actions.explain",
      params: {
        repo: { repoId: "lease-repo" },
        payload: {
          schema: "entity-action-explain-request/v1",
          mode: "object",
          entityKind: null,
          refs: ["task/gui-content"],
        },
      },
    });
    assert.match(JSON.stringify(denied), /keycloak_unavailable/);
    t.diagnostic(
      `offline GUI cut=${String(listed.watermark)}, documents=${documents.documents.length}, events=${(observed.items as unknown[]).length}, binaryBytes=${bytes.byteLength}`,
    );
  },
);

test(
  "settings provenance answers through the edge host after the center disconnects",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const viewRoot = path.join(f.root, "edge-view");
    await catchUpReplica({ ...f.peer("node-one"), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    const truth = await f.host.run("lease-repo", { kind: "settings-read" }, localAuthFixture());
    assert.equal(truth.outcome, "applied", JSON.stringify(truth));
    const updated = await f.host.run(
      "lease-repo",
      {
        kind: "settings-update",
        defaultProfile: "lightweight",
        expectedVersion: Number(truth.revision),
        idempotencyKey: "edge-settings-update",
      },
      localAuthFixture(),
    );
    assert.equal(updated.outcome, "applied", JSON.stringify(updated));
    const schedule = await f.host.run(
      "lease-repo",
      {
        kind: "schedule-create",
        scheduleId: "edge-schedule",
        name: "Edge schedule",
        mode: "detect",
        everyMs: 300_000,
        agentId: "test-agent",
        mission: "Inspect the repository",
        disabled: true,
        idempotencyKey: "edge-schedule-create",
      },
      localAuthFixture(),
    );
    assert.equal(schedule.outcome, "applied", JSON.stringify(schedule));
    const viewDir = path.join(viewRoot, "repos", "lease-repo", "views", "node-one"),
      generationBefore = readReplicaGeneration(viewDir)!.id;
    await catchUpReplica({ ...f.peer("node-one"), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    assert.equal(readReplicaGeneration(viewDir)!.id, generationBefore, "settings update must arrive incrementally");
    const e = await fleetEdgeHostFixture(t, f, { viewRoot });
    const updatedTruth = await f.host.run("lease-repo", { kind: "settings-read" }, localAuthFixture());
    const listTruth = await f.host.run("lease-repo", { kind: "schedule-list" }, localAuthFixture());
    const showTruth = await f.host.run(
      "lease-repo",
      { kind: "schedule-show", scheduleId: "edge-schedule" },
      localAuthFixture(),
    );
    assert.equal(showTruth.outcome, "applied", JSON.stringify(showTruth));
    const runsTruth = await f.host.run(
      "lease-repo",
      { kind: "schedule-runs", scheduleId: "edge-schedule" },
      localAuthFixture(),
    );
    const reckonTruth = await f.host.run("lease-repo", { kind: "schedule-reckon" }, localAuthFixture());
    await f.center.close();
    const reckon = await e.command({ kind: "schedule-reckon" });
    assert.equal(reckon.outcome, "applied", JSON.stringify(reckon));
    assert.deepEqual(JSON.parse(String(reckon.evidence)).signals, JSON.parse(String(reckonTruth.evidence)).signals);
    assert.ok(reckon.cut, "reckoning must use the replica query with the center disconnected");
    const local = await e.command({ kind: "settings-read" });
    assert.equal(local.outcome, "applied", JSON.stringify(local));
    const edgeSettings = JSON.parse(String(local.evidence)),
      centerSettings = JSON.parse(String(updatedTruth.evidence));
    assert.equal(centerSettings.settings.nodeTaskMaterializationPolicy, "include_done");
    assert.deepEqual(edgeSettings, {
      ...centerSettings,
      settings: { ...centerSettings.settings, nodeTaskMaterializationPolicy: "in_flight" },
    });
    assert.deepEqual(local.lastChanged, updatedTruth.lastChanged);
    assert.ok(local.lastChanged, "settings attribution is present");
    assert.ok(local.cut, "settings must use the replica cut");
    const list = await e.command({ kind: "schedule-list" });
    assert.equal(list.outcome, "applied", JSON.stringify(list));
    assert.deepEqual(list.schedules, listTruth.schedules);
    assert.equal((list.schedules as unknown[]).length, 1);
    const show = await e.command({ kind: "schedule-show", scheduleId: "edge-schedule" });
    assert.equal(show.outcome, "applied", JSON.stringify(show));
    assert.deepEqual(show.schedule, showTruth.schedule);
    assert.ok(show.cut);
    const runs = await e.command({ kind: "schedule-runs", scheduleId: "edge-schedule" });
    assert.equal(runs.outcome, "applied", JSON.stringify(runs));
    assert.deepEqual(JSON.parse(String(runs.evidence)), JSON.parse(String(runsTruth.evidence)));
    assert.ok(runs.cut, "schedule history must use the replica cut with the center disconnected");
    assert.equal((await e.command({ kind: "schedule-show", scheduleId: "missing" })).code, "entity_not_found");
  },
);

test("failed-spawn lease fencing shares one fleet center", { timeout: 90_000 }, async (suite) => {
  const fixture = await fleetNodeClaimFixture(suite);

  await suite.test("failed-spawn release is fenced against a replacement lease on either node", async () => {
    const taskId = "task-release-fence";
    assert.equal(
      (await fixture.command("node-one", { kind: "task-create", taskId, title: "Lease fence" })).outcome,
      "applied",
    );
    const started = await fixture.command("node-one", { kind: "task-start", taskId });
    assert.equal(started.outcome, "applied");
    const context = () =>
      fixture.host.read("lease-repo", "repo.tasks.runtimeContext.read", { taskId }, localAuthFixture());
    assert.equal((await context()).snapshot.lease?.phase, "held");
    const release = { kind: "task-release", taskId, claimOpId: started.receipt?.opId };
    assert.equal((await fixture.command("node-one", release)).outcome, "applied");
    for (const nodeId of ["node-one", "node-two"]) {
      assert.equal((await fixture.command(nodeId, { kind: "task-start", taskId })).outcome, "applied");
      const current = (await context()).snapshot.lease!;
      assert.equal((await fixture.command("node-one", release)).code, "runtime_terminal_superseded");
      assert.deepEqual((await context()).snapshot.lease, current, "late cleanup must leave the successor lease held");
      assert.equal((await fixture.command(nodeId, { kind: "task-release", taskId })).outcome, "applied");
    }
  });

  await suite.test(
    "a production edge releases its failed spawn claim and preserves a caller's existing lease",
    async (t) => {
      const taskId = "task-spawn-failure";
      assert.equal(
        (
          await fixture.command("node-one", {
            kind: "task-create",
            taskId,
            title: "Failed spawn",
            surfaces: ["artifacts"],
            planAppendix:
              "The test deliberately selects an installation that does not exist, verifies the center releases only the attempted claim, then keeps a later caller's lease unchanged.",
          })
        ).outcome,
        "applied",
      );
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const remote = path.join(fixture.root, "origin.git");
      git(fixture.root, "clone", "--bare", "-q", fixture.repo, remote);
      git(fixture.repo, "remote", "add", "origin", remote);
      git(fixture.repo, "fetch", "-q", "origin");
      const branch = git(fixture.repo, "branch", "--show-current");
      const edge = await fleetEdgeHostFixture(t, fixture, {
        beforeOpen: (root) => {
          git(root, "remote", "add", "origin", remote);
          git(root, "fetch", "-q", "origin");
          git(root, "branch", "--set-upstream-to", `origin/${branch}`);
          git(root, "reset", "--hard", `origin/${branch}`);
        },
      });
      const sync = () =>
        catchUpReplica({
          ...fixture.peer("node-one"),
          ca: readFileSync(path.join(fixture.root, "tls.crt")),
          viewRoot: edge.viewRoot,
          diskQuotaBytes: 64 * 1024 * 1024,
        });
      await sync();
      const context = () =>
        fixture.host.read("lease-repo", "repo.tasks.runtimeContext.read", { taskId }, localAuthFixture());
      const spawn = (dispatchKey: string) =>
        edge.host.spawnRuntime(
          "lease-repo",
          { taskId, runtimeInstanceId: "missing-instance", dispatchKey },
          localAuthFixture(),
        );
      await assert.rejects(spawn("failed-new-claim"), { code: "runtime_instance_not_found" });
      assert.equal((await context()).snapshot.lease, null);
      assert.equal((await fixture.command("node-one", { kind: "task-start", taskId })).outcome, "applied");
      await sync();
      const held = (await context()).snapshot.lease;
      await assert.rejects(spawn("failed-existing-claim"), { code: "runtime_instance_not_found" });
      assert.deepEqual((await context()).snapshot.lease, held);
    },
  );
});

test(
  "edge slot release follows replicated runtime outcome, including terminal replay",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t, [], [], "local", undefined, undefined, false);
    const center = await fixture.center(),
      workspaceRoot = path.join(fixture.root, "edge"),
      viewRoot = path.join(fixture.root, "view");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const remote = path.join(fixture.root, "origin.git");
    git(fixture.root, "clone", "--bare", "-q", fixture.repo, remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "fetch", "-q", "origin");
    git(fixture.root, "clone", "-q", remote, workspaceRoot);
    const replica = {
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
    };
    await catchUpReplica(replica);
    applyFleetMirrorCut(viewRoot, fixture.subject.repoId, workspaceRoot, "pull");
    const sync = startResidentReplicaSync(replica);
    fixture.track(() => sync.close());
    let emit: ((text: string) => void) | undefined, exit: ((code: number | null) => void) | undefined;
    const notified: string[] = [];
    const runtime = openFleetEdgeRuntime({
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: 64 * 1024 * 1024,
        workspaceRoot,
        method: "repo.agentRuntime.spawn",
        action: {},
      }),
      readBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => fixture.owners.binding(fixture.subject.nodeId),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "edge-user"),
        daemonId: "edge-outcome",
        endpoint: path.join(fixture.root, "edge.sock"),
      },
      ports: scheduleRuntimePorts(),
      onTaskSettled: (taskId) => notified.push(taskId),
      launch: (_prepared, persistence) => ({
        ...fixtureRuntimeProcess(t, persistence),
        onOutput: (listener) => {
          emit = listener;
        },
        onErrorOutput: () => undefined,
        onExit: (listener) => {
          exit = listener;
        },
      }),
    });
    fixture.track(() => runtime.close());
    const started = await runtime.run("repo.agentRuntime.spawn", {
      taskId: fixture.subject.taskId,
      runtimeInstanceId: definition.instanceId,
      dispatchKey: "terminal-outcome-order",
    });
    const reported = Promise.withResolvers<void>(),
      originalError = console.error;
    t.mock.method(console, "error", (...args: unknown[]) => {
      originalError(...args);
      if (args[0] === "[fleet-edge-runtime] Pending runtime work failed:") reported.resolve();
    });
    const failed = fixture.failNextRuntimeOutcome();
    emit?.(
      `${JSON.stringify({ type: "thread.started", thread_id: "terminal-provider" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
    );
    exit?.(0);
    await failed;
    await reported.promise;
    const context = await fixture.host.read(
      fixture.subject.repoId,
      "repo.tasks.runtimeContext.read",
      { taskId: fixture.subject.taskId },
      fixture.auth,
    );
    assert.equal(context.snapshot.lease?.phase, "held", "a rejected outcome must retain the lease atomically");
    assert.deepEqual(notified, [], "an unaccepted outcome cannot free the edge slot");
    await runtime.reconcile();
    assert.deepEqual(notified, [fixture.subject.taskId]);
    assert.equal(
      (
        await fixture.host.read(
          fixture.subject.repoId,
          "repo.tasks.runtimeContext.read",
          { taskId: fixture.subject.taskId },
          fixture.auth,
        )
      ).snapshot.lease,
      null,
      "terminal replay releases the lease with the accepted outcome",
    );
    const terminal = await runtime.run("repo.agentRuntime.sessions.read", {
      runtimeSessionId: started.runtimeSessionId,
    });
    assert.notEqual((terminal.session as { activity: { outcome: unknown } }).activity.outcome, null);
  },
);
