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
import { triadicQueryKeys } from "../src/renderer/triadic-data.ts";
import { workspaceScopeQueryKeys } from "../src/renderer/workspace-scope-data.ts";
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
    expect(invalidationTopicsForEventType("task_updated")).toEqual(["tasks", "agenda", "workspace", "events"]);
    expect(invalidationTopicsForEventType("runtime_session_started")).toEqual(["runtime", "events"]);
    expect(invalidationTopicsForEventType("artifact_registered")).toEqual(["artifacts"]);
    expect(invalidationTopicsForEventType("decision_adopted")).toEqual(["triadic", "workspace"]);
    expect(invalidationTopicsForEventType("mystery_event")).toEqual(["full_resync"]);
  });

  it("routes normal cut advances through invalidationTopicsForEventType and falls back to fullResync on recovery/unknown", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const counts = {
      runtimeSessions: 0,
      artifacts: 0,
      tasksWip: 0,
      agenda: 0,
      workspaceSummary: 0,
      workspaceScope: 0,
      triadic: 0,
      decisionSummary: 0,
      decisions: 0,
      events: 0,
    };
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
      mountQuery(client, agendaQueryKeys.read("repo-a"), () => {
        counts.agenda += 1;
      }),
      mountQuery(client, workspaceSummaryQueryKeys.read("repo-a"), () => {
        counts.workspaceSummary += 1;
      }),
      mountQuery(client, workspaceScopeQueryKeys.read("repo-a", "work-1"), () => {
        counts.workspaceScope += 1;
      }),
      mountQuery(client, ["triadic", "repo-a"], () => {
        counts.triadic += 1;
      }),
      mountQuery(client, triadicQueryKeys.decisionSummary("repo-a"), () => {
        counts.decisionSummary += 1;
      }),
      mountQuery(client, triadicQueryKeys.decisions("repo-a"), () => {
        counts.decisions += 1;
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
      expect(counts.agenda).toBe(base1.agenda);
      expect(counts.workspaceSummary).toBe(base1.workspaceSummary);
      expect(counts.workspaceScope).toBe(base1.workspaceScope);
      expect(counts.triadic).toBe(base1.triadic);
      expect(counts.decisionSummary).toBe(base1.decisionSummary);
      expect(counts.decisions).toBe(base1.decisions);

      // 2) Normal forward cut advance with a task event -> invalidates tasks, agenda, workspace, events
      const base2 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 11, sourceRevision: 11 },
        { watermark: 12, sourceRevision: 12 },
        async () => ["task_completed"],
      );
      expect(counts.tasksWip).toBe(base2.tasksWip + 1);
      expect(counts.agenda).toBe(base2.agenda + 1);
      expect(counts.workspaceSummary).toBe(base2.workspaceSummary + 1);
      expect(counts.workspaceScope).toBe(base2.workspaceScope + 1);
      expect(counts.events).toBe(base2.events + 1);
      expect(counts.runtimeSessions).toBe(base2.runtimeSessions);
      expect(counts.artifacts).toBe(base2.artifacts);
      expect(counts.triadic).toBe(base2.triadic);
      expect(counts.decisionSummary).toBe(base2.decisionSummary);
      expect(counts.decisions).toBe(base2.decisions);

      // 3) Normal forward cut advance with a decision event -> invalidates triadic, workspace
      const base3 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 12, sourceRevision: 12 },
        { watermark: 13, sourceRevision: 13 },
        async () => ["decision_proposed"],
      );
      expect(counts.triadic).toBe(base3.triadic + 1);
      expect(counts.decisionSummary).toBe(base3.decisionSummary + 1);
      expect(counts.decisions).toBe(base3.decisions + 1);
      expect(counts.workspaceSummary).toBe(base3.workspaceSummary + 1);
      expect(counts.workspaceScope).toBe(base3.workspaceScope + 1);
      expect(counts.events).toBe(base3.events);
      expect(counts.tasksWip).toBe(base3.tasksWip);
      expect(counts.agenda).toBe(base3.agenda);
      expect(counts.runtimeSessions).toBe(base3.runtimeSessions);
      expect(counts.artifacts).toBe(base3.artifacts);

      // 4) Normal forward cut advance with an artifact event -> only artifacts invalidate
      const base4 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 13, sourceRevision: 13 },
        { watermark: 14, sourceRevision: 14 },
        async () => ["artifact_registered"],
      );
      expect(counts.artifacts).toBe(base4.artifacts + 1);
      expect(counts.runtimeSessions).toBe(base4.runtimeSessions);
      expect(counts.tasksWip).toBe(base4.tasksWip);
      expect(counts.agenda).toBe(base4.agenda);
      expect(counts.workspaceSummary).toBe(base4.workspaceSummary);
      expect(counts.workspaceScope).toBe(base4.workspaceScope);
      expect(counts.triadic).toBe(base4.triadic);
      expect(counts.decisionSummary).toBe(base4.decisionSummary);
      expect(counts.decisions).toBe(base4.decisions);
      expect(counts.events).toBe(base4.events);

      // 5) Rollback / unknown event / unavailable event feed -> broad fullResync fallback
      const base5 = { ...counts };
      await invalidateLedgerDependentsForCutChange(
        client,
        "repo-a",
        { watermark: 14, sourceRevision: 14 },
        { watermark: 14, sourceRevision: 14 },
        async () => ["artifact_registered"],
      );
      expect(counts.runtimeSessions).toBe(base5.runtimeSessions + 1);
      expect(counts.artifacts).toBe(base5.artifacts + 1);
      expect(counts.tasksWip).toBe(base5.tasksWip + 1);
      expect(counts.agenda).toBe(base5.agenda + 1);
      expect(counts.workspaceSummary).toBe(base5.workspaceSummary + 1);
      expect(counts.workspaceScope).toBe(base5.workspaceScope + 1);
      expect(counts.triadic).toBe(base5.triadic + 1);
      expect(counts.decisionSummary).toBe(base5.decisionSummary + 1);
      expect(counts.decisions).toBe(base5.decisions + 1);
      expect(counts.events).toBe(base5.events + 1);
    } finally {
      for (const unsub of unsubs) unsub();
      client.clear();
    }
  });

  it("invalidates real consumer query keys for single task_* and decision_* cut advances", async () => {
    const cases = [
      {
        eventType: "task_updated",
        expectedInvalidated: [
          "tasksWip",
          "tasksBriefs",
          "tasksWorks",
          "agenda",
          "workspaceSummary",
          "workspaceScope",
          "overviewRecentEvents",
        ] as const,
      },
      {
        eventType: "decision_adopted",
        expectedInvalidated: [
          "triadicDecisionSummary",
          "triadicDecisions",
          "workspaceSummary",
          "workspaceScope",
        ] as const,
      },
    ];

    for (const testCase of cases) {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const counts = {
        tasksWip: 0,
        tasksBriefs: 0,
        tasksWorks: 0,
        agenda: 0,
        workspaceSummary: 0,
        workspaceScope: 0,
        overviewRecentEvents: 0,
        triadicDecisionSummary: 0,
        triadicDecisions: 0,
        runtimeSessions: 0,
        artifacts: 0,
      };
      const unsubs = [
        mountQuery(client, taskQueryKeys.wip("repo-a"), () => {
          counts.tasksWip += 1;
        }),
        mountQuery(client, taskQueryKeys.briefs("repo-a"), () => {
          counts.tasksBriefs += 1;
        }),
        mountQuery(client, taskQueryKeys.works("repo-a"), () => {
          counts.tasksWorks += 1;
        }),
        mountQuery(client, agendaQueryKeys.read("repo-a"), () => {
          counts.agenda += 1;
        }),
        mountQuery(client, workspaceSummaryQueryKeys.read("repo-a"), () => {
          counts.workspaceSummary += 1;
        }),
        mountQuery(client, workspaceScopeQueryKeys.read("repo-a", "work-1"), () => {
          counts.workspaceScope += 1;
        }),
        mountQuery(client, eventsQueryKeys.recent("repo-a"), () => {
          counts.overviewRecentEvents += 1;
        }),
        mountQuery(client, triadicQueryKeys.decisionSummary("repo-a"), () => {
          counts.triadicDecisionSummary += 1;
        }),
        mountQuery(client, triadicQueryKeys.decisions("repo-a"), () => {
          counts.triadicDecisions += 1;
        }),
        mountQuery(client, runtimeQueryKeys.sessionAll("repo-a"), () => {
          counts.runtimeSessions += 1;
        }),
        mountQuery(client, ["artifacts", "repo-a"], () => {
          counts.artifacts += 1;
        }),
      ];
      try {
        await client.refetchQueries();
        const baseline = { ...counts };

        await invalidateLedgerDependentsForCutChange(
          client,
          "repo-a",
          { watermark: 20, sourceRevision: 20 },
          { watermark: 21, sourceRevision: 21 },
          async () => [testCase.eventType],
        );

        const expectedSet = new Set<string>(testCase.expectedInvalidated);
        for (const [key, value] of Object.entries(counts)) {
          expect(value, `${testCase.eventType} -> ${key}`).toBe(
            baseline[key as keyof typeof baseline] + (expectedSet.has(key) ? 1 : 0),
          );
        }
      } finally {
        for (const unsub of unsubs) unsub();
        client.clear();
      }
    }
  });
});
