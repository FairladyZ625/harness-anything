// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { deriveUseCaseProjectionInputs, type UseCaseProjectionName } from "@harness-anything/kernel";
import {
  admitUseCaseProjectionSelector,
  useCaseProjectionFacets,
} from "../src/daemon-host/protocol/daemon-protocol-results.ts";
import {
  rowDeliveredUseCaseProjections,
  useCaseProjectionFacetWords,
  useCaseProjectionNameWords,
} from "../src/daemon-host/protocol/daemon-protocol-vocabulary.ts";
import { daemonUseCaseProjectionPayloadShape } from "../src/daemon-host/protocol/daemon-protocol-schema-ids.ts";
import { daemonReadRoutes } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { validateDaemonUseCaseProjection } from "../src/daemon-host/protocol/daemon-protocol-use-case-projection.ts";

test("the transport name mirror equals the kernel catalog", () => {
  // The daemon transport path may not import the kernel barrel at runtime (check-cli-structure),
  // so the wire enum is a mirror. `useCaseProjectionNameWordsAreServed` and
  // `useCaseProjectionDeliveryIsTotal` pin it at compile time: a selector name the catalog does not
  // carry, or a catalog name with no delivery channel at all, fails to compile. What those cannot
  // see is whether each mirrored name resolves to a real catalog entry, so every name is resolved
  // through the kernel derivation here, and the row-delivered names are checked the same way.
  for (const name of useCaseProjectionNameWords) assert.ok(deriveUseCaseProjectionInputs(name).entityKinds.length > 0);
  for (const name of Object.keys(rowDeliveredUseCaseProjections) as UseCaseProjectionName[])
    assert.ok(deriveUseCaseProjectionInputs(name).entityKinds.length > 0);
  // A row-delivered projection is deliberately not selectable on repo.projection.read: its fields
  // ride on the read named here, and offering a second way to ask for them is CH2's second table.
  assert.deepEqual(rowDeliveredUseCaseProjections, {
    "task-board-rows": "repo.tasks.list",
    "decision-pool-rows": "repo.decisions.list:full",
    "agent-identity-rows": "repo.agent.entities.list",
    "squad-identity-rows": "repo.squad.entities.list",
  });
  for (const name of Object.keys(rowDeliveredUseCaseProjections))
    assert.equal((useCaseProjectionNameWords as readonly string[]).includes(name), false);
  assert.deepEqual(Object.keys(useCaseProjectionFacets), [...useCaseProjectionNameWords]);
  for (const facets of Object.values(useCaseProjectionFacets))
    for (const facet of facets)
      assert.equal(
        (useCaseProjectionFacetWords as readonly string[]).includes(facet),
        true,
        `${facet} must be declared in the transport facet vocabulary`,
      );
});

test("the unified read declares exactly the catalog names in its param shape", () => {
  const nameRule = daemonUseCaseProjectionPayloadShape.fields.name as { readonly values: readonly string[] };
  assert.deepEqual([...nameRule.values], [...useCaseProjectionNameWords]);
  const read = daemonReadRoutes.find(({ method }) => method === "repo.projection.read");
  assert.ok(read, "repo.projection.read must be registered");
  assert.equal(read.outputSchemaId, "daemon.use-case-projection/v1");
  // Every catalog entry must be reachable through this one transport row — no second read may
  // carry a projection, which is what keeps CH2's "one combination table" condition true.
  assert.equal(
    daemonReadRoutes.filter(({ outputSchemaId }) => outputSchemaId === "daemon.use-case-projection/v1").length,
    1,
  );
});

test("the folded per-store reads are gone and the net read count fell", () => {
  const folded = ["repo.schedules.list", "repo.schedules.runs", "repo.agentRuntime.sessionGroups"];
  for (const method of folded)
    assert.equal(
      daemonReadRoutes.some((read) => read.method === method),
      false,
      `${method} must be replaced by a use-case projection`,
    );
  // Baseline at 4221c3148 was 30 named reads plus observeTail; three folded, one unified endpoint.
  // task_0df76ed3fb then added the three entity reads (kinds / rows / locator): the GUI's entity
  // surface derives from declarations, and those declarations had no read of their own.
  // task_fe66965a89 then added repo.vertical.declaration.read: the repository-scoped vertical
  // declaration is the writable source behind those kinds and needs its own read. The artifact
  // timeline later added repo.artifacts.list as a separate payload-closed read.
  // task_dbbc1760bb then added repo.tasks.wip: the WIP gate's own count, limit and roots, so the
  // GUI renders the gate's numbers instead of re-deriving a different count from the task list.
  // P1.3 (task_53c8d0c8) then added repo.agentRuntime.tokenUsage: today's per-agent/per-squad
  // dispatch consumption aggregate, one daemon-side read instead of renderer-side fan-out. The
  // token page redesign then added its member-scoped companion repo.agentRuntime.tokenUsageDetail
  // (trend + per-dispatch rows for one agent or squad).
  // The unified work experience (task_e3f53eb9, dec_E98F9EE0DE2743E7ED9D2774D2) then added
  // repo.workspace.scope.read: one work's subtree with its own counts, resolved daemon-side so
  // the workspace page does not rebuild scope membership from the whole task list.
  // task_7897f56a then added repo.works.index: every work with its member tasks at one cut, so the GUI
  // groups graph territory, board lanes and work lists by the daemon's work rule (dec_5F7E74F1).
  // task_8ce646d94 then added repo.fleet.overview.read: the Collaboration page's fleet topology in
  // one host-owned aggregate (nodes, replica channels, per-node leases/dispatches, event window).
  // task_9569401085 (dec_C612E69B7C7E3480A5F9D2CAD3) then added daemon.gui.home.read: the redesign
  // Home's cross-repository overview in one daemon-side aggregate, so the GUI never fans out one
  // read per repository.
  // task_a3ffd5ceb (dec_C612E69B7C7E3480A5F9D2CAD3 redesign zone) then added repo.works.briefs.read:
  // per-work-root status bucket and progress sentence derived daemon-side for the「你交代的事」page.
  // dec_4C06F7F902E91C4210020A9E75/CH2 then removed the CI observation read.
  // task_26aae3adfea4acfc71a9763dad adds the task delivery diff read used by closeout review.
  // task_2b66dad4 adds the bounded per-work topology read used by the work graph.
  // task_5a539f6a90516ad68f0a19966b adds the two Agent declaration version reads (history and a
  // single retained body); both answer off the existing ledger, so they add facets but no storage.
  // task_27aa6f3f6c228a7f2f2055ff8c (dec_4276A0CEACD4D402F122295925/CH1 W3) promotes the three V2
  // living dossier reads (status, read, context.read) into daemonReadRoutes for the Living Dossier GUI tab.
  // task_c5938d66941e48971d1d112178 adds repo.tasks.submissionArtifacts.read so CLI and GUI share one
  // ledger-blob read for frozen submission artifacts after archive.
  assert.equal(
    daemonReadRoutes.length,
    52,
    "31 array entries minus 3 folded plus 1 unified plus 3 entity reads plus 1 vertical " +
      "declaration read plus 1 artifact read plus 1 task WIP read plus 1 single-task completion read " +
      "plus 1 token usage aggregate read plus 1 token usage member detail read plus 1 workspace scope read " +
      "plus 1 work index read plus 1 claimable read plus 1 assignment directory read plus 1 fleet overview read " +
      "plus 1 cross-repository home overview read (S8 CH4) " +
      "plus 1 work briefs read (redesign zone) plus 1 bounded work topology read " +
      "plus 2 Agent declaration version reads (history, single version) " +
      "plus 3 living dossier reads (status, read, context.read) minus the retired CI observation read " +
      "plus 1 archived submission artifact read",
  );
});

test("the selector boundary admits and rejects identically for every projection", () => {
  assert.deepEqual(admitUseCaseProjectionSelector({ name: "schedule-plane" }), {
    name: "schedule-plane",
    facet: "plane",
  });
  assert.deepEqual(admitUseCaseProjectionSelector({ name: "schedule-run-history", scheduleId: "s1", limit: 10 }), {
    name: "schedule-run-history",
    facet: "runs",
  });
  assert.deepEqual(admitUseCaseProjectionSelector({ name: "runtime-session-groups", groupBy: "squad" }), {
    name: "runtime-session-groups",
    facet: "groups",
  });
  assert.deepEqual(
    admitUseCaseProjectionSelector({
      name: "runtime-session-groups",
      facet: "members",
      groupKey: "unattributed:no-task",
      groupBy: "task",
    }),
    {
      name: "runtime-session-groups",
      facet: "members",
    },
  );
  assert.match(
    admitUseCaseProjectionSelector({ name: "runtime-session-groups", facet: "members", sessionIds: ["s1"] }) as string,
    /does not accept sessionIds/u,
  );
  assert.match(admitUseCaseProjectionSelector({ name: "repo.schedules.list" }) as string, /name is unknown/u);
  assert.match(admitUseCaseProjectionSelector({ name: "schedule-plane", facet: "runs" }) as string, /has no facet/u);
  // A selector that belongs to another projection is refused rather than quietly dropped.
  assert.match(
    admitUseCaseProjectionSelector({ name: "schedule-plane", scheduleId: "s1" }) as string,
    /does not accept scheduleId/u,
  );
  assert.match(
    admitUseCaseProjectionSelector({ name: "runtime-session-groups", scheduleId: "s1" }) as string,
    /does not accept scheduleId/u,
  );
});

test("the envelope is rejected at the envelope, before the inner projection is even looked at", () => {
  // The positive case (a real `readSchedulesGui` result inside a valid envelope) is asserted in
  // schedules-gui.contract.test.ts, which owns the fixture context. What matters here is that each
  // envelope rule short-circuits on its own, so a bad envelope never reaches an inner validator.
  const envelope = {
    schema: "daemon.use-case-projection/v1" as const,
    ok: true as const,
    name: "schedule-plane" as const,
    facet: "plane" as const,
    version: 1,
    inputs: deriveUseCaseProjectionInputs("schedule-plane"),
    projection: neverReached(),
  };
  const only = (value: unknown) => {
    const errors = validateDaemonUseCaseProjection(value);
    assert.equal(errors.length, 1, JSON.stringify(errors));
    return errors[0]!;
  };
  assert.match(only({ ...envelope, schema: "daemon.schedules-list/v1" }), /schema/u);
  assert.match(only({ ...envelope, ok: false }), /ok/u);
  assert.match(only({ ...envelope, name: "repo.schedules.list" }), /name/u);
  assert.match(only({ ...envelope, facet: "groups" }), /facet/u);
  assert.match(only({ ...envelope, version: 0 }), /version/u);
  assert.match(only({ ...envelope, extra: true }), /unexpected fields/u);
  // The load-bearing one: inputs are derived from the kind registry, so an envelope that restates
  // them by hand — even plausibly — is refused rather than believed.
  assert.match(only({ ...envelope, inputs: { entityKinds: ["task"], relationTypes: [] } }), /inputs.entityKinds/u);
  assert.match(
    only({ ...envelope, inputs: { entityKinds: ["schedule"], relationTypes: ["executes"] } }),
    /inputs.relationTypes/u,
  );
});

/** No envelope assertion above is allowed to reach the inner validator; this proves it if one does. */
function neverReached(): never {
  return { thisShapeIsNotAValidSchedulePlane: true } as never;
}
