// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { INITIAL_SETTINGS_V1, sha256Text, transitionDocumentContract } from "@harness-anything/kernel";
import { makeTaskEventStore } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  acceptBuiltinVerticalScriptPlan,
  compileTaskBootstrap,
  installPresetPackage,
  prepareBuiltinVerticalScriptExecution,
  readBundledAgentDeclaration,
  runPresetAction as runProjectedPresetAction,
} from "../src/index.ts";
import { loadCanonicalAssets } from "../src/preset-assets.ts";
import { effectiveCatalog } from "../src/preset-catalog.ts";
import { defaultAssets, defaultBundled, key } from "../src/preset-resolver-common.ts";
import { createRuntime, presetDocumentBody } from "../src/preset-resolver.ts";
import { createPresetProcessService, waitFor, write } from "./preset-process-service.fixtures.ts";
import { git, write as writeResolverFixture, writePackage } from "./preset-resolver.fixtures.ts";

test("start durably returns admitted before spawn and status exposes every daemon-owned phase", async () => {
  const fixture = scriptedPackage(`console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [] }));`),
    service = createPresetProcessService({
      rootDir: fixture.rootDir,
      userRoot: fixture.userRoot,
      timeoutMs: 1_000,
      publish: async () => {
        throw new Error("unexpected produce");
      },
    });
  try {
    const started = await service.start({
      presetId: "user-canary",
      entrypoint: "check",
      inputs: { title: "Canary" },
      idempotencyKey: "once",
    });
    assert.equal(started.outcome, "started");
    assert.equal(started.phase, "admitted");
    assert.deepEqual(service.status(started.runId).phases, ["admitted"]);
    const terminal = await waitFor(
      "preset run to reach applied",
      () => service.status(started.runId),
      ({ outcome }) => outcome === "applied",
    );
    assert.equal(terminal.outcome, "applied");
    assert.deepEqual(terminal.phases, ["admitted", "spawned", "running", "publishing", "applied"]);
    assert.match(terminal.resultDigest ?? "", /^sha256:[0-9a-f]{64}$/u);
  } finally {
    await service.close();
    fixture.cleanup();
  }
});

test("admission rejects missing entrypoint, bad input, missing capability, and invalid user shadow before spawning", async () => {
  const valid = scriptedPackage(`console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [] }));`),
    missing = scriptedPackage("", {
      requires: [{ id: "cap:missing/v1", kind: "command", version: "1" }],
    });
  const service = createPresetProcessService({
      rootDir: valid.rootDir,
      userRoot: valid.userRoot,
      publish: async () => {
        throw new Error("not spawned");
      },
    }),
    missingService = createPresetProcessService({
      rootDir: missing.rootDir,
      userRoot: missing.userRoot,
      publish: async () => {
        throw new Error("not spawned");
      },
    });
  try {
    const entrypoint = await service.start({
        presetId: "user-canary",
        entrypoint: "absent",
        inputs: { title: "Canary" },
        idempotencyKey: "missing-entry",
      }),
      badInput = await service.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: {},
        idempotencyKey: "bad-input",
      }),
      capability = await missingService.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "missing-capability",
      });
    write(
      path.join(valid.userRoot, "active/user-canary.json"),
      JSON.stringify({
        schema: "preset-active-pointer/v1",
        presetId: "user-canary",
        verticalId: "software/coding",
        digest: "f".repeat(64),
      }),
    );
    const shadow = await service.start({
      presetId: "user-canary",
      entrypoint: "check",
      inputs: { title: "Canary" },
      idempotencyKey: "invalid-shadow",
    });
    assert.deepEqual(
      [entrypoint.code, badInput.code, capability.code, shadow.code],
      ["entrypoint_not_found", "invalid_input", "missing_provider", "shadow_invalid"],
    );
    assert.equal(
      [entrypoint, badInput, capability, shadow].every(
        ({ outcome, phases }) => outcome === "op_rejected" && phases.join() === "op_rejected",
      ),
      true,
    );
  } finally {
    await service.close();
    await missingService.close();
    valid.cleanup();
    missing.cleanup();
  }
});

test("bounded child protocol classifies every failure without a silent phase", async () => {
  // Node/libuv implements Windows SIGTERM with TerminateProcess(handle, 1), so a
  // self-termination has no JS signal handler and arrives as exit code 1/null signal.
  // Windows named pipes also lack POSIX SHUT_WR half-close, so `process.stdout.end()`
  // while the child stays alive does not deliver EOF before exit and is bounded by timeout.
  const cases = [
    ["never-output", "setInterval(() => {}, 1_000);", "timeout"],
    ["nonzero", "process.exit(7);", "child_exit"],
    ["signal", 'process.kill(process.pid, "SIGTERM");', process.platform === "win32" ? "child_exit" : "child_signal"],
    ["missing", "process.exit(0);", "missing_result"],
    ["malformed", 'console.log("{");', "malformed_result"],
    ["oversize", 'process.stdout.write("x".repeat(200));', "result_oversize"],
    [
      "disconnect",
      "process.stdout.end(); setInterval(() => {}, 1_000);",
      process.platform === "win32" ? "timeout" : "child_disconnect",
    ],
  ] as const;
  for (const [name, script, code] of cases) {
    const fixture = scriptedPackage(script),
      service = createPresetProcessService({
        rootDir: fixture.rootDir,
        userRoot: fixture.userRoot,
        // Only the timeout case races the clock on purpose. Every other case must be classified
        // by what the child does, so a slow child start cannot turn it into a timeout.
        timeoutMs: code === "timeout" ? 300 : 30_000,
        maxResultBytes: 128,
        publish: async () => {
          throw new Error("not reached");
        },
      });
    try {
      const started = await service.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: name,
      });
      assert.equal(started.phase, "admitted");
      const result = await waitFor(
        `${name} child protocol failure`,
        () => service.status(started.runId),
        ({ outcome }) => outcome === "failed",
      );
      assert.equal(result.code, code, JSON.stringify(result));
      assert.equal(result.phases[0], "admitted");
      assert.equal(result.phases.at(-1), "failed");
    } finally {
      await service.close();
      fixture.cleanup();
    }
  }
});

test("timeout forcibly reaps a child that ignores SIGTERM before publishing terminal receipt", async () => {
  const fixture = scriptedPackage(
      'const fs = await import("node:fs"); process.on("SIGTERM", () => fs.writeFileSync("term.seen", "yes")); const fd = fs.openSync("child.pid", "w"); setTimeout(() => { fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); }, 50); setInterval(() => {}, 1_000);',
    ),
    service = createPresetProcessService({
      rootDir: fixture.rootDir,
      userRoot: fixture.userRoot,
      timeoutMs: 2_000,
      terminationGraceMs: 1_500,
      publish: async () => {
        throw new Error("not reached");
      },
    });
  let pid: number | undefined;
  try {
    const startedAt = performance.now(),
      started = await service.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "ignore-term-timeout",
      }),
      staging = path.join(fixture.rootDir, ".harness/preset-runs/staging", started.runId),
      pidPath = path.join(staging, "child.pid"),
      termPath = path.join(staging, "term.seen");
    pid = await waitFor(
      "child pid write for timeout fixture",
      () => readChildPid(pidPath),
      (value) => value !== undefined,
    );
    // On Windows kill(SIGTERM) terminates unconditionally, so the handler phase cannot be
    // witnessed; only the reaped end state is observable there. On POSIX the handler writes
    // term.seen and returns without exiting, so the child can only disappear through the
    // service's SIGKILL escalation. Poll the file with a bound: fs.watch delivery is best-effort,
    // and a dropped event used to leave this test waiting until the CI file watchdog killed it.
    if (process.platform !== "win32") {
      const termSeen = await waitFor(
        "SIGTERM handled by timeout fixture",
        () => readOptionalText(termPath),
        (value) => value === "yes",
        1_500,
      );
      assert.equal(termSeen, "yes");
    }
    const terminal = await waitFor(
      "timeout terminal receipt",
      () => service.status(started.runId),
      ({ outcome }) => outcome === "failed",
    );
    assert.equal(terminal.code, "timeout");
    // The deadline is a lower bound: a timer may fire late under load but never early.
    assert.equal(performance.now() - startedAt >= 2_000, true);
    assert.deepEqual(terminal.phases, ["admitted", "spawned", "running", "failed"]);
    await assertReaped(pid!);
  } finally {
    if (pid)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already reaped */
      }
    await service.close();
    fixture.cleanup();
  }
});

test("close forcibly reaps a child that ignores SIGTERM within a fixed bound", async () => {
  const fixture = scriptedPackage(
      'const fs = await import("node:fs"); process.on("SIGTERM", () => fs.writeFileSync("term.seen", "yes")); const fd = fs.openSync("child.pid", "w"); setTimeout(() => { fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); }, 50); setInterval(() => {}, 1_000);',
    ),
    service = createPresetProcessService({
      rootDir: fixture.rootDir,
      userRoot: fixture.userRoot,
      timeoutMs: 5_000,
      terminationGraceMs: 1_500,
      publish: async () => {
        throw new Error("not reached");
      },
    });
  let pid: number | undefined;
  try {
    const started = await service.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "ignore-term-close",
      }),
      staging = path.join(fixture.rootDir, ".harness/preset-runs/staging", started.runId),
      pidPath = path.join(staging, "child.pid"),
      termPath = path.join(staging, "term.seen");
    pid = await waitFor(
      "child pid write for close fixture",
      () => readChildPid(pidPath),
      (value) => value !== undefined,
    );
    const closing = service.close();
    // Windows terminates unconditionally once close() runs, so only the reaped end state is
    // observable in flight. On POSIX the handler writes term.seen and returns without exiting;
    // poll it with a bound instead of trusting an fs.watch event that may be dropped.
    if (process.platform !== "win32") {
      const termSeen = await waitFor(
        "SIGTERM handled by close fixture",
        () => readOptionalText(termPath),
        (value) => value === "yes",
        1_500,
      );
      assert.equal(termSeen, "yes");
    }
    await closing;
    assert.equal(service.status(started.runId).outcome, "outcome_unknown");
    await assertReaped(pid!);
  } finally {
    if (pid)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already reaped */
      }
    await service.close();
    fixture.cleanup();
  }
});

test("idempotency never respawns and restart recovery stays outcome_unknown without retry", async () => {
  const fixture = scriptedPackage("setInterval(() => {}, 1_000);"),
    first = createPresetProcessService({
      rootDir: fixture.rootDir,
      userRoot: fixture.userRoot,
      timeoutMs: 5_000,
      publish: async () => ({ outcome: "applied" }),
    });
  let recovered: ReturnType<typeof createPresetProcessService> | undefined;
  try {
    const started = await first.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "crash-once",
      }),
      duplicate = await first.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "crash-once",
      });
    assert.equal(duplicate.runId, started.runId);
    await waitFor(
      "first preset run to reach running",
      () => first.status(started.runId),
      ({ phase }) => phase === "running",
    );
    recovered = createPresetProcessService({
      rootDir: fixture.rootDir,
      userRoot: fixture.userRoot,
      timeoutMs: 50,
      publish: async () => {
        throw new Error("must not retry");
      },
    });
    const unknown = recovered.status(started.runId),
      replay = await recovered.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "crash-once",
      });
    assert.equal(unknown.outcome, "outcome_unknown");
    assert.equal(replay.outcome, "outcome_unknown");
    assert.equal(unknown.phases.filter((phase) => phase === "spawned").length, 1);
    assert.equal(unknown.phases.at(-1), "outcome_unknown");
  } finally {
    await recovered?.close();
    await first.close();
    fixture.cleanup();
  }
});

test("permission staging denies authored, Git, and raw paths while declared produces use only the admitted command", async () => {
  const writer = scriptedPackage(
    'const { target } = JSON.parse(process.env.HA_PRESET_INPUT); (await import("node:fs")).writeFileSync(target, "forbidden"); console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [] }));',
    { inputs: [{ name: "target", type: "string", required: true }] },
  );
  const targets = [
      path.join(writer.rootDir, "authored.txt"),
      path.join(writer.rootDir, ".git/config-owned"),
      path.join(tmpdir(), `ha-raw-${path.basename(writer.rootDir)}`),
    ],
    denied = createPresetProcessService({
      rootDir: writer.rootDir,
      userRoot: writer.userRoot,
      timeoutMs: 1_000,
      publish: async () => {
        throw new Error("not reached");
      },
    });
  try {
    for (const [index, target] of targets.entries()) {
      const started = await denied.start({
          presetId: "user-canary",
          entrypoint: "check",
          inputs: { target },
          idempotencyKey: `denied-${index}`,
        }),
        result = await waitFor(
          `permission denial for ${target}`,
          () => denied.status(started.runId),
          ({ outcome }) => outcome === "failed",
        );
      assert.equal(result.code, "child_exit");
      assert.equal(existsSync(target), false);
    }
  } finally {
    await denied.close();
    writer.cleanup();
  }

  const producer = scriptedPackage(
      'console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [{ capabilityId: "policy:task-create/v1", payload: { title: "Produced", taskId: "task-produced" } }] }));',
      {
        produces: [{ id: "policy:task-create/v1", kind: "command", version: "1" }],
      },
    ),
    published: Array<Record<string, unknown>> = [],
    service = createPresetProcessService({
      rootDir: producer.rootDir,
      userRoot: producer.userRoot,
      timeoutMs: 1_000,
      admitProduce: (kind) => kind === "task-create",
      publish: async (action) => {
        published.push(action);
        return { outcome: "applied" };
      },
    });
  try {
    const started = await service.start({
        presetId: "user-canary",
        entrypoint: "check",
        inputs: { title: "Canary" },
        idempotencyKey: "produce",
      }),
      result = await waitFor(
        "produced preset run to reach applied",
        () => service.status(started.runId),
        ({ outcome }) => outcome === "applied",
      );
    assert.equal(result.outcome, "applied");
    assert.deepEqual(published, [{ kind: "task-create", title: "Produced", taskId: "task-produced" }]);
  } finally {
    await service.close();
    producer.cleanup();
  }
});

function scriptedPackage(script: string, entrypoint: Record<string, unknown> = {}) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-process-")),
    userRoot = path.join(rootDir, ".harness/presets"),
    source = path.join(rootDir, "source/user-canary");
  write(
    path.join(source, "preset.json"),
    JSON.stringify({
      schema: "preset-manifest/v3",
      id: "user-canary",
      title: "User Canary",
      vertical: "software/coding",
      version: "3.0.0",
      kind: "process-action",
      outputShape: "repository-diff",
      kernelVersionRange: { min: "1.0.0" },
      capabilityImports: [],
      entrypoints: {
        check: {
          type: "script",
          intent: "Run canary",
          inputs: [{ name: "title", type: "string", required: true }],
          requires: [],
          produces: [],
          sideEffects: [],
          command: "scripts/check.mjs",
          ...entrypoint,
        },
      },
      profiles: [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [],
        },
      ],
      defaultProfile: "baseline",
    }),
  );
  write(
    path.join(source, "PRESET.md"),
    "---\nschema: preset-document/v1\ndescription: Canary\nwhenToUse: Verify process actions.\n---\n# Canary\n",
  );
  write(path.join(source, "scripts/check.mjs"), script);
  installPresetPackage({ source, userRoot });
  return {
    rootDir,
    userRoot,
    cleanup: () => removeTempRepository(rootDir),
  };
}
// child.pid is visible (open) before its content lands (write); a read racing the
// write parses "" as pid 0, and signaling pid 0 targets this test's own process
// group, so ESRCH never arrives. Require the child's own observable write instead.
function readChildPid(pidPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(pidPath, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}
function readOptionalText(targetPath: string): string | undefined {
  try {
    return readFileSync(targetPath, "utf8");
  } catch {
    return undefined;
  }
}
// close()/timeout resolve on a bounded best-effort kill, so the child can still be
// alive or an unreaped zombie at that moment; ESRCH only becomes observable once
// the parent's event loop reaps it. Wait for that event instead of assuming the
// service's grace window always outlasts it.
async function assertReaped(pid: number): Promise<void> {
  await waitFor(
    `child ${pid} to be reaped (kill(pid, 0) reports ESRCH)`,
    () => {
      try {
        process.kill(pid, 0);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
      return false;
    },
    Boolean,
  );
}

describe("preset-resolver-bundled-catalog", () => {
  test("every bundled catalog body exists and contains its required anchors", () => {
    const source = loadCanonicalAssets(defaultAssets).catalog;
    for (const document of source.catalog.documents)
      for (const locale of document.locales) {
        const body = readFileSync(path.join(source.root, locale.bodyPath), "utf8");
        for (const anchor of [...document.requiredAnchors, ...workKindAnchors(locale)])
          assert.equal(body.includes(anchor), true, `${document.id}:${locale.locale}:${anchor}`);
      }
  });

  test("every section a readiness contract would require is declared as a required anchor", () => {
    const catalogFiles = [
      path.join(defaultAssets, "template-catalog.json"),
      ...readdirSync(path.join(defaultAssets, "presets"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(defaultAssets, "presets", entry.name, "template-catalog.json")),
    ].filter((file) => existsSync(file));
    for (const catalogFile of catalogFiles) {
      const catalog = JSON.parse(readFileSync(catalogFile, "utf8")) as {
        readonly documents: readonly {
          readonly id: string;
          readonly requiredAnchors: readonly string[];
          readonly locales: readonly {
            readonly locale: string;
            readonly bodyPath: string;
            readonly requiredAnchorsByWorkKind?: Readonly<Record<string, readonly string[]>>;
          }[];
        }[];
      };
      for (const document of catalog.documents)
        for (const locale of document.locales) {
          const body = readFileSync(path.join(path.dirname(catalogFile), locale.bodyPath), "utf8"),
            declared = new Set([...document.requiredAnchors, ...workKindAnchors(locale)]);
          // The transition gate derives required sections from the scaffold body itself; the
          // catalog's declared anchors (baseline plus conditional) must cover exactly that set or
          // readers of the declaration will under-require what dispatch and completion will reject.
          for (const section of transitionDocumentContract(body).requiredSections)
            assert.equal(
              declared.has(`## ${section}`),
              true,
              `${document.id}:${locale.locale}:## ${section} missing from ${path.relative(defaultAssets, catalogFile)} anchors`,
            );
        }
    }
  });

  function workKindAnchors(locale: {
    readonly requiredAnchorsByWorkKind?: Readonly<Record<string, readonly string[]>>;
  }): readonly string[] {
    return Object.values(locale.requiredAnchorsByWorkKind ?? {}).flat();
  }

  test("bundled closeout reviewer is machine-independent and leaves instance model selection open", () => {
    const reviewer = readBundledAgentDeclaration("closeout-reviewer", "software/coding");
    assert.ok(reviewer);
    assert.deepEqual(reviewer.runtimes, []);
    assert.equal(reviewer.role, "reviewer");
    assert.equal(reviewer.instance, undefined);
    assert.doesNotMatch(reviewer.instructions, /artifact delivery does not require a Git commit or ancestry/u);
    assert.match(reviewer.instructions, /frozen productionDelta \(including its baseSha\)/u);
    assert.match(reviewer.instructions, /do not compare those machine-derived values against prose/u);
    assert.match(reviewer.instructions, /Legacy code submissions may predate these optional fields/u);
    assert.match(reviewer.instructions, /shared Kernel readSubmissionFacts result/u);
    assert.match(reviewer.instructions, /productionDelta as unavailable/u);
    assert.match(reviewer.instructions, /do not reject solely for absent frozen facts/u);
    assert.match(reviewer.instructions, /only the completion gates declared by the task/u);
    assert.doesNotMatch(reviewer.instructions, /(?:\/Users\/|harness\/tasks\/|\\Users\\)/u);
    // The shipped default reviewer is host-independent: it mounts no skill directory and names no
    // skill script, so a fresh repository can dispatch it without a host checkout's private tree.
    assert.deepEqual(reviewer.skills ?? [], []);
    assert.doesNotMatch(reviewer.instructions, /review-facts|self-iteration|skills\//u);
    assert.equal(readBundledAgentDeclaration("not-bundled", "software/coding"), null);
  });
  test("bundled candidates are decoded once per process while user packages stay live", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-preset-catalog-cache-")),
      userRoot = path.join(root, "user");
    try {
      const first = effectiveCatalog(defaultBundled, userRoot),
        second = effectiveCatalog(defaultBundled, path.resolve(userRoot));
      assert.equal(
        second.get(key("software/coding", "standard-task")),
        first.get(key("software/coding", "standard-task")),
      );
      mkdirSync(path.join(userRoot, "active"), { recursive: true });
      writeFileSync(path.join(userRoot, "active", "live-probe.json"), "{}");
      const probed = effectiveCatalog(defaultBundled, userRoot).get(key("*", "live-probe"));
      assert.ok(probed?.error);
      const body = presetDocumentBody({ userRoot, verticalId: "software/coding", presetId: "standard-task" });
      assert.equal(typeof body, "string");
      assert.ok(body.length > 0);
      assert.throws(
        () => presetDocumentBody({ userRoot, verticalId: "software/coding", presetId: "missing-preset" }),
        (error: unknown) => (error as { code?: string }).code === "preset_not_found",
      );
    } finally {
      removeTempRepository(root);
    }
  });
  test("all fourteen bundled packages resolve through one valid catalog", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-preset-builtins-"));
    try {
      const runtime = createRuntime({ userRoot: root }),
        resolver = runtime.resolver,
        common = {
          verticalId: "software/coding",
          profileId: "baseline",
          locale: "en-US",
          purpose: "task-create",
        } as const,
        listed = await resolver.list({ verticalId: "software/coding" });
      assert.deepEqual(
        listed.map(({ id, validity, errorCode }) => ({
          id,
          validity,
          errorCode,
        })),
        [
          {
            id: "architecture-rot-audit",
            validity: "valid",
            errorCode: undefined,
          },
          { id: "code-impact-analysis", validity: "valid", errorCode: undefined },
          { id: "create-work", validity: "valid", errorCode: undefined },
          { id: "decision-conformance", validity: "valid", errorCode: undefined },
          { id: "docs-task", validity: "valid", errorCode: undefined },
          { id: "github-issue-repair", validity: "valid", errorCode: undefined },
          { id: "gui-development", validity: "valid", errorCode: undefined },
          { id: "legacy-migration", validity: "valid", errorCode: undefined },
          {
            id: "lifecycle-blackbox-acceptance",
            validity: "valid",
            errorCode: undefined,
          },
          { id: "live-acceptance", validity: "valid", errorCode: undefined },
          { id: "standard-task", validity: "valid", errorCode: undefined },
          { id: "subtask-expansion", validity: "valid", errorCode: undefined },
          { id: "work-closeout", validity: "valid", errorCode: undefined },
          { id: "worker-dispatch", validity: "valid", errorCode: undefined },
        ],
      );
      const standard = await resolver.resolve({
          ...common,
          presetId: "standard-task",
        }),
        work = await resolver.resolve({
          ...common,
          presetId: "create-work",
        });
      assert.equal(standard.ok, true);
      assert.equal(work.ok, true);
      if (!standard.ok || !work.ok) return;
      assert.deepEqual(
        standard.snapshot.templates.map(({ slot, path: target, templateRef }) => ({
          slot,
          target,
          templateRef,
        })),
        [
          {
            slot: "task.plan",
            target: "task_plan.md",
            templateRef: "template://planning/task-plan@2",
          },
          {
            slot: "task.closeout",
            target: "closeout.md",
            templateRef: "template://planning/closeout@1",
          },
        ],
      );
      assert.deepEqual(
        work.snapshot.templates.map(({ slot, path: target, templateRef }) => ({
          slot,
          target,
          templateRef,
        })),
        [
          {
            slot: "task.plan",
            target: "task_plan.md",
            templateRef: "template://planning/work-task-plan@1",
          },
          {
            slot: "task.closeout",
            target: "closeout.md",
            templateRef: "template://planning/closeout@1",
          },
        ],
      );
      const retainedSections = [
          "Brief",
          "Goal",
          "Cheaper Alternatives",
          "Context",
          "Required Reading",
          "Execution Surface",
          "Constraints",
          "Deliverable Contract",
          "Evidence Protocol",
          "Verification",
        ],
        removedSections = ["Entry Conditions", "Dependencies", "Checkpoint", "Implementation Plan"];
      for (const locale of ["en-US", "zh-CN"] as const) {
        const resolved = runtime.resolveInternal({
            ...common,
            locale,
            presetId: "standard-task",
          }),
          template = resolved.snapshot.templates.find(({ slot }) => slot === "task.plan"),
          plan = resolved.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
        assert.equal(template?.templateRef, "template://planning/task-plan@2", `${locale}:default-version`);
        assert.deepEqual(
          template?.requiredAnchors,
          retainedSections.map((section) => `## ${section}`),
          `${locale}:required-anchors`,
        );
        assert.doesNotMatch(plan, /ha decision relate/u, `${locale}:retired-command`);
        assert.doesNotMatch(plan, /### (?:硬红线|Hard Prohibitions)/u, `${locale}:hard-line-standing-text`);
        assert.doesNotMatch(
          plan,
          /### (?:决策授权范围|Decision-Derived Authorization)/u,
          `${locale}:decision-authority-standing-text`,
        );
        for (const section of retainedSections) {
          assert.match(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:body`);
          assert.equal(template?.requiredAnchors.includes(`## ${section}`), true, `${locale}:${section}:contract`);
        }
        const gateHeading = locale === "zh-CN" ? "防再犯门" : "Recurrence Gate",
          declaredByWorkKind = resolved.documents.find(({ slot }) => slot === "task.plan")?.requiredAnchorsByWorkKind;
        assert.match(plan, new RegExp(`^## ${gateHeading}$`, "mu"), `${locale}:recurrence-gate-body`);
        assert.equal(
          template?.requiredAnchors.includes(`## ${gateHeading}`),
          false,
          `${locale}:recurrence-gate-is-not-a-baseline-requirement`,
        );
        assert.equal(
          declaredByWorkKind?.fix?.includes(`## ${gateHeading}`),
          true,
          `${locale}:recurrence-gate-is-declared-for-fix`,
        );
        for (const section of removedSections)
          assert.doesNotMatch(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:removed`);
        assert.match(
          plan,
          locale === "zh-CN" ? /前提被证伪就停/u : /Stop when a precondition is disproven/u,
          `${locale}:precondition-rule`,
        );
        assert.match(
          plan,
          locale === "zh-CN" ? /写入范围是边界，不是白名单/u : /boundary, not an allowlist/u,
          `${locale}:surface-rule`,
        );
      }
      for (const locale of ["en-US", "zh-CN"] as const) {
        const resolved = runtime.resolveInternal({
            ...common,
            locale,
            presetId: "create-work",
          }),
          template = resolved.snapshot.templates.find(({ slot }) => slot === "task.plan"),
          plan = resolved.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
        assert.equal(template?.templateRef, "template://planning/work-task-plan@1");
        assert.doesNotMatch(plan, /ha decision relate/u, `${locale}:work-retired-command`);
        for (const section of ["Mission", "Usage Questions", "Wave Decomposition", "Exit Criteria"])
          assert.match(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:work-body`);
      }
      for (const locale of ["en-US", "zh-CN"] as const) {
        const blackbox = runtime.resolveInternal({ ...common, locale, presetId: "lifecycle-blackbox-acceptance" }),
          plan = blackbox.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
        assert.match(plan, /ha task show/u);
        assert.doesNotMatch(plan, /Stop point.*node tools\/|停止点.*node tools\//u);
        assert.match(plan, /No source tests|不要求源码测试/u);
      }
      const matrix = [
        ["standard-task", "repository-diff", [], ["task.plan", "task.closeout"], ["verify-receipt"]],
        [
          "live-acceptance",
          "repository-diff",
          ["live-acceptance-proof"],
          ["task.plan", "task.closeout"],
          ["verify-live-proof"],
        ],
        ["docs-task", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
        [
          "lifecycle-blackbox-acceptance",
          "task-package-artifact",
          [],
          ["task.plan", "task.closeout", "task.lifecycle.blackbox.acceptance"],
          [],
        ],
        [
          "code-impact-analysis",
          "task-package-artifact",
          [],
          ["task.plan", "task.closeout", "task.code.impact.analysis"],
          [],
        ],
        ["worker-dispatch", "repository-diff", [], ["task.plan", "task.closeout", "task.worker.flow"], []],
        ["architecture-rot-audit", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
        ["github-issue-repair", "repository-diff", [], ["task.plan", "task.closeout"], []],
        ["legacy-migration", "repository-diff", [], ["task.plan", "task.closeout"], []],
        ["create-work", "repository-diff", [], ["task.plan", "task.closeout"], []],
        [
          "work-closeout",
          "repository-diff",
          ["work-closeout-receipt"],
          ["task.plan", "task.closeout"],
          ["verify-work-receipt"],
        ],
        [
          "decision-conformance",
          "repository-diff",
          ["decision-conformance"],
          ["task.plan", "task.closeout"],
          ["verify-decision-conformance"],
        ],
        ["subtask-expansion", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
      ] as const;
      for (const [presetId, outputShape, completionGateIds, slots, entrypoints] of matrix) {
        const result = await resolver.resolve({ ...common, presetId });
        assert.equal(result.ok, true, presetId);
        if (result.ok)
          assert.deepEqual(
            {
              outputShape: result.snapshot.profile.outputShape,
              completionGateIds: result.snapshot.profile.completionGateIds,
              slots: result.snapshot.templates.map(({ slot }) => slot),
              entrypoints: Object.keys(result.snapshot.entrypoints),
            },
            { outputShape, completionGateIds, slots, entrypoints },
          );
      }
      for (const locale of ["en-US", "zh-CN"] as const) {
        const workerDispatch = runtime.resolveInternal({ ...common, locale, presetId: "worker-dispatch" }),
          workerFlow = workerDispatch.documents.find(({ slot }) => slot === "task.worker.flow")?.body ?? "",
          template = workerDispatch.snapshot.templates.find(({ slot }) => slot === "task.worker.flow");
        assert.equal(template?.templateRef, "template://planning/worker-flow@2", `${locale}:worker-flow-version`);
        assert.match(workerFlow, /Worker Role.*single source|统一遵循.*Worker Role/u, `${locale}:delivery-source`);
        assert.doesNotMatch(
          workerFlow,
          /queued checks remain pending|keep waiting for a verdict|检查仍在等待时继续等|排队的检查/u,
          `${locale}:no-ci-wait-loop`,
        );
        assert.match(workerFlow, /ha task escalate <task-id>/u, `${locale}:worker-escalation-command`);
        assert.match(workerFlow, /Repeat `--option`|每个选项重复一次 `--option`/u, `${locale}:repeatable-options`);
      }
      for (const presetId of ["subtask-expansion"]) {
        const result = await resolver.resolve({ ...common, presetId });
        assert.equal(result.ok, true, presetId);
      }
      assert.equal(existsSync(new URL("../assets/software-coding/presets/reference-task/", import.meta.url)), false);
      assert.equal(existsSync(new URL("../assets/software-coding/presets/long-running-task/", import.meta.url)), false);
      const noEntrypoint = await resolver.resolve({
        presetId: "create-work",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "script-run",
        entrypoint: "run",
      });
      assert.equal(noEntrypoint.ok, false);
      if (!noEntrypoint.ok) assert.equal(noEntrypoint.error.code, "entrypoint_not_found");
      const auditEntrypoint = await resolver.resolve({
        presetId: "architecture-rot-audit",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "script-run",
        entrypoint: "run",
      });
      assert.equal(auditEntrypoint.ok, false);
      if (!auditEntrypoint.ok) assert.equal(auditEntrypoint.error.code, "entrypoint_not_found");
    } finally {
      removeTempRepository(root);
    }
  });

  for (const sample of [
    {
      presetId: "standard-task",
      gates: [],
      addedPath: null,
      taskClass: undefined,
    },
    { presetId: "docs-task", gates: [], addedPath: null },
    {
      presetId: "code-impact-analysis",
      gates: [],
      addedPath: "code-impact-analysis.md",
    },
    {
      presetId: "worker-dispatch",
      gates: [],
      addedPath: "worker-flow.md",
    },
    {
      presetId: "gui-development",
      gates: ["live-acceptance-proof"],
      addedPath: "worker-flow.md",
    },
    { presetId: "architecture-rot-audit", gates: [], addedPath: null },
    {
      presetId: "github-issue-repair",
      gates: [],
      addedPath: null,
    },
    {
      presetId: "create-work",
      gates: [],
      addedPath: null,
      taskClass: "work",
    },
    {
      presetId: "work-closeout",
      gates: ["work-closeout-receipt"],
      addedPath: null,
    },
    {
      presetId: "decision-conformance",
      gates: ["decision-conformance"],
      addedPath: null,
    },
    {
      presetId: "live-acceptance",
      gates: ["live-acceptance-proof"],
      addedPath: null,
    },
  ] as const)
    test(`${sample.presetId} dry-run claims equal initial materialization and canonical bytes survive local deletion`, async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), `ha-preset-${sample.presetId}-`)),
        userRoot = path.join(rootDir, ".harness/presets");
      try {
        git(rootDir, "init", "-q");
        git(rootDir, "config", "user.name", "Preset Test");
        git(rootDir, "config", "user.email", "preset@example.invalid");
        git(rootDir, "commit", "--allow-empty", "-qm", "base");
        const preview = compileTaskBootstrap({
          userRoot,
          verticalId: "software/coding",
          profileId: "baseline",
          locale: "en-US",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          occurredAt: "2026-08-14T00:00:00.000Z",
          taskId: `task-${sample.presetId}`,
          title: sample.presetId,
          presetId: sample.presetId,
          ...(sample.taskClass ? { taskClass: sample.taskClass } : {}),
          workspaceRevision: 1,
          eventId: `event-${sample.presetId}`,
          opId: `op-${sample.presetId}`,
        });
        const dryRunPaths = preview.documents.map(({ path: target }) => target),
          claimPaths = preview.event.payload.initialDocumentClaims.map(({ path: target }) => target);
        assert.deepEqual(claimPaths, dryRunPaths);
        assert.deepEqual(preview.snapshot.profile.completionGateIds, sample.gates);
        assert.equal(
          sample.addedPath === null
            ? preview.documents.length === (sample.taskClass === "work" ? 4 : 5)
            : preview.documents.some(({ relativePath }) => relativePath === sample.addedPath),
          true,
        );
        const store = makeTaskEventStore({
          repoId: `preset-${sample.presetId}`,
          rootDir,
        });
        store.append({
          event: preview.event,
          plan: preview.plan,
          blobs: preview.blobs,
        });
        await store.settlePendingMaterialization();
        for (const document of preview.documents)
          assert.equal(readFileSync(path.join(rootDir, "harness", document.path), "utf8"), document.body);
        removeTempRepository(path.join(rootDir, "harness", preview.packagePath));
        const accepted = store.read(),
          restored = store.materialize();
        assert.deepEqual(
          restored.settlements.map(({ path: settledPath, action }) => [settledPath, action]),
          dryRunPaths.map((settledPath) => [settledPath, "restore"]).sort(),
        );
        assert.deepEqual(store.read(), accepted);
        for (const document of preview.documents) {
          assert.equal(readFileSync(path.join(rootDir, "harness", document.path), "utf8"), document.body);
          assert.equal(Buffer.from(store.readContentBlob(sha256Text(document.body))!).toString("utf8"), document.body);
        }
      } finally {
        removeTempRepository(rootDir);
      }
    });
});

describe("preset-resolver-vertical-scripts", () => {
  const write = writeResolverFixture;
  const runPresetAction = (input: Parameters<typeof runProjectedPresetAction>[0]) =>
    runProjectedPresetAction({ ...input, settings: INITIAL_SETTINGS_V1 });
  test("generic list, inspect, check, install, and uninstall actions share the canonical inventory", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-actions-")),
      sourceRoot = path.join(rootDir, "source");
    try {
      const listed = (await runPresetAction({
        rootDir,
        action: { kind: "preset-list" },
      })) as Array<{
        id: string;
        title: string;
        description: string;
        verticalId: string;
        layer: string;
        source: string;
        validity: string;
        version?: string;
        kind?: string;
        defaultProfile?: string;
        profiles?: Array<{ id: string; title: string }>;
        entrypoints?: string[];
        issues: unknown[];
        issueCount?: number;
      }>;
      assert.equal(listed.length, 14);
      const standardRow = listed.find(({ id }) => id === "standard-task")!,
        // The golden row pins the display projection; profile entries come from
        // the same bundled manifest the catalog derives from, so a manifest
        // profile change tracks here instead of drifting behind a second
        // handwritten copy.
        standardManifest = JSON.parse(
          readFileSync(new URL("../assets/software-coding/presets/standard-task/preset.json", import.meta.url), "utf8"),
        ) as { profiles: Array<{ id: string; title: string }> };
      assert.deepEqual(
        { ...standardRow, source: path.basename(standardRow.source) },
        {
          id: "standard-task",
          title: "Standard Task",
          description: "Create the standard planning, facts, and closeout scaffold for general software work.",
          verticalId: "software/coding",
          layer: "bundled",
          source: "standard-task",
          validity: "valid",
          version: "3.0.0",
          kind: "template-content",
          defaultProfile: "baseline",
          profiles: standardManifest.profiles.map(({ id, title }) => ({
            id,
            title,
          })),
          outputShape: "repository-diff",
          completionGates: [],
          entrypoints: ["verify-receipt"],
          issues: [],
          issueCount: 0,
        },
      );
      const inspected = (await runPresetAction({
        rootDir,
        action: { kind: "preset-inspect", presetId: "standard-task" },
      })) as {
        manifest: { id: string };
        snapshot: { digest: string };
        entrypoints: string[];
      };
      assert.equal(inspected.manifest.id, "standard-task");
      assert.deepEqual(inspected.entrypoints, ["verify-receipt"]);
      assert.match(inspected.snapshot.digest, /^sha256:/u);
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: { kind: "preset-check", presetId: "standard-task" },
        }),
        { valid: true, digest: inspected.snapshot.digest },
      );
      const stale = `sha256:${"0".repeat(64)}`;
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: {
            kind: "preset-check",
            presetId: "standard-task",
            snapshotDigest: stale,
          },
        }),
        {
          valid: false,
          code: "snapshot_mismatch",
          actualDigest: stale,
          expectedDigest: inspected.snapshot.digest,
          nextAction: "Run ha preset upgrade <task-id>.",
        },
      );
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: {
            kind: "preset-check",
            presetId: "standard-task",
            snapshotDigest: inspected.snapshot.digest,
          },
        }),
        { valid: true, digest: inspected.snapshot.digest },
      );
      writePackage(sourceRoot, "user-task", { version: "3.4.0" });
      const installed = (await runPresetAction({
        rootDir,
        action: {
          kind: "preset-install",
          packageSource: path.join(sourceRoot, "user-task"),
        },
      })) as {
        presetId: string;
        mode: string;
        changed: boolean;
        issues: unknown[];
      };
      assert.deepEqual(
        {
          presetId: installed.presetId,
          mode: installed.mode,
          changed: installed.changed,
          issues: installed.issues,
        },
        { presetId: "user-task", mode: "apply", changed: true, issues: [] },
      );
      assert.equal(
        (
          (await runPresetAction({
            rootDir,
            action: { kind: "preset-inspect", presetId: "user-task" },
          })) as { snapshot: { identity: { layer: string } } }
        ).snapshot.identity.layer,
        "user",
      );
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: { kind: "preset-uninstall", presetId: "user-task" },
        }),
        { presetId: "user-task", mode: "apply", active: true, removed: true },
      );
      await assert.rejects(
        runPresetAction({
          rootDir,
          action: { kind: "preset-unknown", presetId: "standard-task" },
        }),
        (error: unknown) => (error as { code?: string }).code === "unsupported_command",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("vertical validation reports builtin success and missing custom sources", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-validate-"));
    try {
      const builtin = (await runPresetAction({
        rootDir,
        action: { kind: "vertical-validate", verticalSource: "software/coding" },
      })) as {
        schema: string;
        source: string;
        available: boolean;
        valid: boolean;
        vertical?: { id: string };
        issues: unknown[];
      };
      assert.deepEqual(builtin, {
        schema: "vertical-validate-report/v1",
        source: "builtin:software/coding",
        available: true,
        valid: true,
        vertical: {
          id: "software/coding",
          title: "Software Coding",
          version: "1.7.0",
          completion: JSON.parse(
            readFileSync(new URL("../assets/software-coding/vertical.json", import.meta.url), "utf8"),
          ).completion,
        },
        issues: [],
      });
      const custom = (await runPresetAction({
        rootDir,
        action: {
          kind: "vertical-validate",
          verticalSource: "./custom-vertical.json",
        },
      })) as {
        available: boolean;
        valid: boolean;
        issues: Array<{ code: string }>;
      };
      assert.equal(custom.available, false);
      assert.equal(custom.valid, false);
      assert.deepEqual(
        custom.issues.map(({ code }) => code),
        ["missing_vertical"],
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("software coding declaration closes lifecycle, repository, projection, and discovery assets", () => {
    const vertical = JSON.parse(
      readFileSync(new URL("../assets/software-coding/vertical.json", import.meta.url), "utf8"),
    ) as {
      entityFieldExtensions?: Array<{ field: string; values: string[] }>;
      entityKinds: Array<{
        id: string;
        packageKind?: string;
        schemaRef?: string;
      }>;
      contractEntityKinds: string[];
      packageScaffolds: Array<{ entityKind: string }>;
      repositoryScaffold: {
        entityRoots: Array<{ entityKind: string; path: string; create: string }>;
        dirs: Array<{ path: string; create: string }>;
        agentsEntry?: {
          baseRef: string;
          overlayRef: string;
          materializeAs: string;
        };
      };
      scripts: Array<{ id: string; command: string }>;
      projectionSchemas: Array<{ id: string; schemaRef: string }>;
    };
    assert.deepEqual(
      vertical.entityFieldExtensions?.map(({ field, values }) => ({
        field,
        values,
      })),
      [{ field: "taskClass", values: ["work"] }],
    );
    assert.deepEqual(vertical.entityKinds, [
      {
        id: "task",
        entityType: "lifecycle",
        packageKind: "task-package/v2",
        contractEntity: true,
      },
      {
        id: "decision",
        entityType: "lifecycle",
        packageKind: "decision-event/v1",
        contractEntity: true,
      },
      {
        id: "fact",
        entityType: "schema",
        schemaRef: "schema://fact-event",
        contractEntity: true,
      },
      {
        id: "architecture-decision-record",
        entityType: "artifact",
        kindId: "KND-1f5c0a7e9b3d4c6a8e2f0b1d3c5a7e94",
        schemaVersions: [{ version: 1, attributes: {} }],
        idPrefix: "ADR",
        display: {
          singular: "Architecture Decision Record",
          plural: "Architecture Decision Records",
        },
        descriptorSchemaRef: "schema://artifact-descriptor",
        store: {
          pathTemplate: "entities/architecture-decision-records/{id}.json",
        },
        locatorKinds: ["repository-path"],
        relations: [
          {
            type: "relates",
            sourceKind: "architecture-decision-record",
            targetKind: "decision",
            reads: "the architecture decision record relates to the target decision",
            strength: "weak",
            decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
            decisionContentPin: "sha256:f8ccb58e91a8da7c67fe57d1e02e78bdb1bf1972abc721d4a542d27f5919ffdb",
          },
        ],
      },
      {
        id: "external-issue",
        entityType: "artifact",
        kindId: "KND-2a6d1b8f0c4e5d7b9f3a1c2e4d6b8f05",
        schemaVersions: [{ version: 1, attributes: {} }],
        idPrefix: "ISSUE",
        display: { singular: "External Issue", plural: "External Issues" },
        descriptorSchemaRef: "schema://artifact-descriptor",
        store: { pathTemplate: "entities/external-issues/{id}.json" },
        locatorKinds: ["url", "external-key"],
        relations: [
          {
            type: "relates",
            sourceKind: "external-issue",
            targetKind: "task",
            reads: "the external issue relates to the target task for traceability",
            strength: "weak",
            decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
            decisionContentPin: "sha256:f8ccb58e91a8da7c67fe57d1e02e78bdb1bf1972abc721d4a542d27f5919ffdb",
          },
        ],
      },
      {
        id: "research",
        entityType: "artifact",
        kindId: "KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16",
        schemaVersions: [{ version: 1, attributes: {} }],
        idPrefix: "RES",
        display: { singular: "Research Package", plural: "Research Packages" },
        descriptorSchemaRef: "schema://artifact-descriptor",
        store: { pathTemplate: "entities/research/{id}.json" },
        locatorKinds: ["repository-path"],
        relations: [
          {
            type: "relates",
            sourceKind: "research",
            targetKind: "decision",
            reads: "the research package relates to the target decision",
            strength: "weak",
            decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
            decisionContentPin: "sha256:f8ccb58e91a8da7c67fe57d1e02e78bdb1bf1972abc721d4a542d27f5919ffdb",
          },
          {
            type: "relates",
            sourceKind: "research",
            targetKind: "task",
            reads: "the research package relates to the target task",
            strength: "weak",
            decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
            decisionContentPin: "sha256:f8ccb58e91a8da7c67fe57d1e02e78bdb1bf1972abc721d4a542d27f5919ffdb",
          },
        ],
      },
    ]);
    assert.deepEqual(vertical.contractEntityKinds, ["task", "decision", "fact"]);
    assert.deepEqual(
      vertical.packageScaffolds.map(({ entityKind }) => entityKind),
      ["task", "decision"],
    );
    assert.deepEqual(vertical.repositoryScaffold.entityRoots, [
      { entityKind: "task", path: "{{paths.tasksRoot}}", create: "init" },
      { entityKind: "decision", path: "{{paths.decisionsRoot}}", create: "lazy" },
    ]);
    assert.deepEqual(vertical.repositoryScaffold.dirs, [
      { path: "{{paths.standardsRoot}}", create: "init" },
      { path: "{{paths.contextRoot}}", create: "init" },
      { path: "{{paths.contextRoot}}/architecture", create: "init" },
      { path: "{{paths.sessionsRoot}}", create: "lazy" },
    ]);
    assert.deepEqual(vertical.repositoryScaffold.agentsEntry, {
      materializeAs: "{{paths.rootDir}}/AGENTS.md",
      localePolicy: { prefer: "project", fallback: "en-US" },
      baseRef: "template://repository/agent-base@1",
      overlayRef: "template://repository/agent-overlay@1",
      repoSpecificsAnchor: "## Repository Specifics",
    });
    assert.deepEqual(
      vertical.scripts.map(({ id }) => id),
      [
        "vertical:software-coding:architecture-init",
        "vertical:software-coding:architecture-snapshot",
        "vertical:software-coding:repository-audit",
        "vertical:software-coding:decision-conformance",
      ],
    );
    assert.ok(vertical.scripts.every(({ command }) => command.startsWith("scripts/") && command.endsWith(".mjs")));
    assert.deepEqual(vertical.projectionSchemas, [
      { id: "task-frontmatter", schemaRef: "schema://task-frontmatter" },
      { id: "decision-frontmatter", schemaRef: "schema://decision-frontmatter" },
      { id: "fact-event", schemaRef: "schema://fact-event" },
      { id: "artifact-descriptor", schemaRef: "schema://artifact-descriptor" },
    ]);
    const catalog = JSON.parse(
        readFileSync(new URL("../assets/software-coding/template-catalog.json", import.meta.url), "utf8"),
      ) as { documents: Array<{ id: string; materializeAs: string }> },
      ids = new Set(catalog.documents.map(({ id }) => id));
    for (const id of [
      "repository/agent-base",
      "repository/agent-overlay",
      "repository/architecture-manifest",
      "repository/architecture-likec4-config",
      "repository/architecture-likec4-model",
      "repository/architecture-likec4-specification",
      "repository/architecture-likec4-view-landscape",
      "repository/architecture-likec4-view-write-path",
      "repository/architecture-likec4-view-runtime",
    ])
      assert.equal(ids.has(id), true, id);
    assert.equal(
      catalog.documents.some(
        ({ materializeAs }) =>
          materializeAs.includes("{{paths.authoredRoot}}/standards") || materializeAs.startsWith("harness/standards"),
      ),
      false,
    );
  });

  test("builtin script preparation binds one declared command and rejects undeclared or out-of-scope plans", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-script-prepare-"));
    write(path.join(rootDir, "harness/harness.yaml"), "layout:\n  contextRoot: harness/context\n");
    try {
      const action = {
          schema: "vertical-script-action/v1",
          kind: "script-run",
          scriptId: "vertical:software-coding:architecture-init",
          taskId: null,
          inputs: {},
          dryRun: true,
        } as const,
        prepared = prepareBuiltinVerticalScriptExecution({
          verticalId: "software/coding",
          rootDir,
          action,
          commitSha: "a".repeat(40),
        });
      assert.equal(path.basename(prepared.command), "architecture-init.mjs");
      assert.equal(
        prepared.readRoots.some((root) => root.endsWith(path.join("packages", "preset", "assets", "software-coding"))),
        true,
      );
      assert.deepEqual(prepared.writePatterns, ["context/architecture/**"]);
      assert.deepEqual(prepared.producePatterns, ["context/architecture/**"]);
      const accepted = acceptBuiltinVerticalScriptPlan(
        prepared,
        JSON.stringify({
          schema: "vertical-script-plan/v1",
          scriptId: action.scriptId,
          ok: true,
          status: "planned",
          report: {},
          warnings: [],
          changes: [
            {
              path: "context/architecture/architecture-manifest.json",
              body: "{}\n",
              mediaType: "application/json",
              disposition: "create",
            },
          ],
        }),
      );
      assert.equal(accepted.changes.length, 1);
      assert.throws(
        () =>
          acceptBuiltinVerticalScriptPlan(
            prepared,
            JSON.stringify({
              ...accepted,
              changes: [{ ...accepted.changes[0], path: "tasks/escape.md" }],
            }),
          ),
        (error: unknown) => (error as { code?: string }).code === "script_scope_violation",
      );
      assert.throws(
        () =>
          prepareBuiltinVerticalScriptExecution({
            verticalId: "software/coding",
            rootDir,
            action: {
              ...action,
              scriptId: "vertical:software-coding:not-declared",
            },
            commitSha: "a".repeat(40),
          }),
        (error: unknown) => (error as { code?: string }).code === "script_not_found",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("all four declared builtin script assets emit accepted deterministic plans", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-script-assets-")),
      taskId = "task_01KZXSYDTJ3K1YE88294X33QNW",
      commitSha = "b".repeat(40);
    write(path.join(rootDir, "harness/harness.yaml"), "layout:\n  contextRoot: harness/context\n");
    write(
      path.join(rootDir, `harness/tasks/${taskId}/INDEX.md`),
      `---\nschema: task-package/v2\ntask_id: ${taskId}\n---\n# Script task\n`,
    );
    write(
      path.join(rootDir, "harness/decisions/decision-dec_SCRIPT/decision.md"),
      "---\ndecision_id: dec_SCRIPT\nstate: active\n---\n# Script execution decision\n",
    );
    try {
      const execute = (name: string, task: string | null = null, inputs: Record<string, string> = {}) => {
          const action = {
              schema: "vertical-script-action/v1",
              kind: "script-run",
              scriptId: `vertical:software-coding:${name}`,
              taskId: task,
              inputs,
              dryRun: true,
            } as const,
            prepared = prepareBuiltinVerticalScriptExecution({
              verticalId: "software/coding",
              rootDir,
              action,
              commitSha,
            }),
            frame = execFileSync(
              process.execPath,
              [
                "--permission",
                ...prepared.readRoots.map((root) => `--allow-fs-read=${root}/*`),
                prepared.command,
                prepared.contextArgument,
              ],
              { cwd: rootDir, encoding: "utf8" },
            );
          return acceptBuiltinVerticalScriptPlan(prepared, frame);
        },
        materialize = (plan: ReturnType<typeof execute>) => {
          for (const change of plan.changes) write(path.join(rootDir, "harness", change.path), change.body);
        };
      const init = execute("architecture-init");
      assert.equal(init.changes.length, 7);
      assert.equal(existsSync(path.join(rootDir, "harness/context/architecture/architecture-manifest.json")), false);
      materialize(init);
      const snapshot = execute("architecture-snapshot", taskId);
      assert.deepEqual(
        snapshot.changes.map(({ path: target }) => target),
        [`tasks/${taskId}/artifacts/architecture/code-facts.json`],
      );
      const audit = execute("repository-audit");
      assert.equal(audit.status, "conformant");
      assert.deepEqual(audit.changes, []);
      const conformance = execute("decision-conformance");
      assert.equal(conformance.status, "conformant");
      assert.deepEqual(conformance.changes, []);
      assert.equal(conformance.report.decisionCount, 1);
    } finally {
      removeTempRepository(rootDir);
    }
  });
});
