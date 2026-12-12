// harness-test-tier: fast
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { agendaQueryKeys } from "../src/renderer/agenda-data.ts";
import { runtimeQueryKeys } from "../src/renderer/agent-runtime-client.ts";
import { eventsQueryKeys } from "../src/renderer/overview-data.ts";
import {
  invalidateLedgerDependents,
  invalidateLedgerDependentsForCutChange,
  invalidationTopicsForEventType,
  taskQueryKeys,
} from "../src/renderer/task-data.ts";
import { workspaceSummaryQueryKeys } from "../src/renderer/workspace-summary-data.ts";

function mountQuery(client: QueryClient, queryKey: readonly unknown[], onFetch: () => void): () => void {
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      onFetch();
      return { ok: true };
    },
    staleTime: 60_000,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  return unsubscribe;
}

describe("fine-grained topic-based ledger invalidation", () => {
  it("invalidates only runtime queries when topic is runtime", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const counts = {
      runtimeSessions: 0,
      runtimeDispatches: 0,
      tasksWip: 0,
      triadic: 0,
      artifacts: 0,
      todos: 0,
      dossier: 0,
      agenda: 0,
      workspace: 0,
    };
    const unsubs = [
      mountQuery(client, runtimeQueryKeys.sessionAll("repo-a"), () => {
        counts.runtimeSessions += 1;
      }),
      mountQuery(client, runtimeQueryKeys.dispatchesAll("repo-a"), () => {
        counts.runtimeDispatches += 1;
      }),
      mountQuery(client, taskQueryKeys.wip("repo-a"), () => {
        counts.tasksWip += 1;
      }),
      mountQuery(client, ["triadic", "repo-a"], () => {
        counts.triadic += 1;
      }),
      mountQuery(client, ["artifacts", "repo-a"], () => {
        counts.artifacts += 1;
      }),
      mountQuery(client, ["todos", "repo-a"], () => {
        counts.todos += 1;
      }),
      mountQuery(client, ["dossier", "repo-a"], () => {
        counts.dossier += 1;
      }),
      mountQuery(client, agendaQueryKeys.read("repo-a"), () => {
        counts.agenda += 1;
      }),
      mountQuery(client, workspaceSummaryQueryKeys.read("repo-a"), () => {
        counts.workspace += 1;
      }),
    ];
    try {
      await client.refetchQueries();
      const baseline = { ...counts };

      await invalidateLedgerDependents(client, "repo-a", { topics: ["runtime"] });

      expect(counts.runtimeSessions).toBe(baseline.runtimeSessions + 1);
      expect(counts.runtimeDispatches).toBe(baseline.runtimeDispatches + 1);
      expect(counts.tasksWip).toBe(baseline.tasksWip);
      expect(counts.triadic).toBe(baseline.triadic);
      expect(counts.artifacts).toBe(baseline.artifacts);
      expect(counts.todos).toBe(baseline.todos);
      expect(counts.dossier).toBe(baseline.dossier);
      expect(counts.agenda).toBe(baseline.agenda);
      expect(counts.workspace).toBe(baseline.workspace);
    } finally {
      for (const unsub of unsubs) unsub();
      client.clear();
    }
  });

  it("scopes task invalidation to the target taskId without refetching unrelated tasks or families", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const counts = { task1Doc: 0, task2Doc: 0, wip: 0, artifacts: 0, runtime: 0 };
    const unsubs = [
      mountQuery(client, taskQueryKeys.document("repo-a", "task-1", "task_plan.md"), () => {
        counts.task1Doc += 1;
      }),
      mountQuery(client, taskQueryKeys.document("repo-a", "task-2", "task_plan.md"), () => {
        counts.task2Doc += 1;
      }),
      mountQuery(client, taskQueryKeys.wip("repo-a"), () => {
        counts.wip += 1;
      }),
      mountQuery(client, ["artifacts", "repo-a"], () => {
        counts.artifacts += 1;
      }),
      mountQuery(client, runtimeQueryKeys.sessionAll("repo-a"), () => {
        counts.runtime += 1;
      }),
    ];
    try {
      await client.refetchQueries();
      const baseline = { ...counts };

      await invalidateLedgerDependents(client, "repo-a", { topics: ["tasks"], taskId: "task-1" });

      expect(counts.task1Doc).toBe(baseline.task1Doc + 1);
      expect(counts.wip).toBe(baseline.wip + 1);
      expect(counts.task2Doc).toBe(baseline.task2Doc);
      expect(counts.artifacts).toBe(baseline.artifacts);
      expect(counts.runtime).toBe(baseline.runtime);
    } finally {
      for (const unsub of unsubs) unsub();
      client.clear();
    }
  });

  it("falls back to broad invalidation on full_resync or unknown topic", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const counts = { wip: 0, runtime: 0, artifacts: 0, events: 0 };
    const unsubs = [
      mountQuery(client, taskQueryKeys.wip("repo-a"), () => {
        counts.wip += 1;
      }),
      mountQuery(client, runtimeQueryKeys.sessionAll("repo-a"), () => {
        counts.runtime += 1;
      }),
      mountQuery(client, ["artifacts", "repo-a"], () => {
        counts.artifacts += 1;
      }),
      mountQuery(client, eventsQueryKeys.recent("repo-a"), () => {
        counts.events += 1;
      }),
    ];
    try {
      await client.refetchQueries();
      const baseline = { ...counts };

      await invalidateLedgerDependents(client, "repo-a", { topics: ["unknown_topic"] });

      expect(counts.wip).toBe(baseline.wip + 1);
      expect(counts.runtime).toBe(baseline.runtime + 1);
      expect(counts.artifacts).toBe(baseline.artifacts + 1);
      expect(counts.events).toBe(baseline.events + 1);

      const afterUnknown = { ...counts };
      await invalidateLedgerDependents(client, "repo-a", { topics: ["runtime"], fullResync: true });

      expect(counts.wip).toBe(afterUnknown.wip + 1);
      expect(counts.runtime).toBe(afterUnknown.runtime + 1);
      expect(counts.artifacts).toBe(afterUnknown.artifacts + 1);
      expect(counts.events).toBe(afterUnknown.events + 1);
    } finally {
      for (const unsub of unsubs) unsub();
      client.clear();
    }
  });

  it("maps canonical event types to fine-grained topics with full_resync fallback", () => {
    expect(invalidationTopicsForEventType("task_updated")).toEqual(["tasks", "agenda", "workspace"]);
    expect(invalidationTopicsForEventType("runtime_session_started")).toEqual(["runtime", "events"]);
    expect(invalidationTopicsForEventType("artifact_registered")).toEqual(["artifacts"]);
    expect(invalidationTopicsForEventType("decision_adopted")).toEqual(["triadic"]);
    expect(invalidationTopicsForEventType("mystery_event")).toEqual(["full_resync"]);
  });

  it("routes normal cut advances through invalidationTopicsForEventType and falls back to fullResync on recovery/unknown", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const counts = { runtimeSessions: 0, artifacts: 0, tasksWip: 0, triadic: 0, events: 0 };
    const unsubs = [
      mountQuery(client, runtimeQueryKeys.sessionAll("repo-a"), () => {
        counts.runtimeSessions += 1;
      }),
      mountQuery(client, ["artifacts", "repo-a"], () => {
        counts.artifacts += 1;
      }),
      mountQuery(client, taskQueryKeys.wip("repo-a"), () => {
        counts.tasksWip += 1;
      }),
      mountQuery(client, ["triadic", "repo-a"], () => {
        counts.triadic += 1;
      }),
      mountQuery(client, eventsQueryKeys.recent("repo-a"), () => {
        counts.events += 1;
      }),
    ];
    try {
      await client.refetchQueries();
      const base1 = { ...counts };

      // 1) Normal forward cut advance with a runtime event -> only runtime & events invalidate
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 10, sourceRevision: 10 },
        { watermark: 11, sourceRevision: 11 },
        async () => ["runtime_session_started"],
      );
      expect(counts.runtimeSessions).toBe(base1.runtimeSessions + 1);
      expect(counts.events).toBe(base1.events + 1);
      expect(counts.artifacts).toBe(base1.artifacts);
      expect(counts.tasksWip).toBe(base1.tasksWip);
      expect(counts.triadic).toBe(base1.triadic);

      // 2) Normal forward cut advance with an artifact event -> only artifacts invalidate
      const base2 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 11, sourceRevision: 11 },
        { watermark: 12, sourceRevision: 12 },
        async () => ["artifact_registered"],
      );
      expect(counts.artifacts).toBe(base2.artifacts + 1);
      expect(counts.runtimeSessions).toBe(base2.runtimeSessions);
      expect(counts.tasksWip).toBe(base2.tasksWip);
      expect(counts.triadic).toBe(base2.triadic);

      // 3) Rollback / unknown event / unavailable event feed -> broad fullResync fallback
      const base3 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 12, sourceRevision: 12 },
        { watermark: 12, sourceRevision: 12 },
        async () => ["artifact_registered"],
      );
      expect(counts.runtimeSessions).toBe(base3.runtimeSessions + 1);
      expect(counts.artifacts).toBe(base3.artifacts + 1);
      expect(counts.tasksWip).toBe(base3.tasksWip + 1);
      expect(counts.triadic).toBe(base3.triadic + 1);
      expect(counts.events).toBe(base3.events + 1);
    } finally {
      for (const unsub of unsubs) unsub();
      client.clear();
    }
  });
});
