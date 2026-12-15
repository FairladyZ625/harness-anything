// harness-test-tier: integration
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { INITIAL_SETTINGS_V1, type TaskEventV1 } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventStore,
  makeTaskProjection,
  openSqliteEventStore,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { migrateEventsToSqlite } from "../../storage/test/store/canonical-generation.fixtures.ts";
import {
  compilePresetSnapshotUpgrade,
  compileTaskBootstrap,
  createCanonicalPresetResolver,
  installPresetPackage,
  runPresetAction as runProjectedPresetAction,
} from "../src/index.ts";
import { createRuntime, decodePresetPackageV3, presetDocumentBody } from "../src/preset-resolver.ts";
import { createPresetProcessService, waitFor, write } from "./preset-process-service.fixtures.ts";
import {
  git,
  makeFixture,
  templateCatalog,
  write as writeResolverFixture,
  writePackage,
} from "./preset-resolver.fixtures.ts";

for (const scenario of [
  "applied",
  "child-exit",
  "timeout",
  "close",
  "replay",
  "admission-rejected",
  "package-changed",
]) {
  test(`preset releases admission resources once for ${scenario}`, async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-settlement-")),
      userRoot = path.join(rootDir, ".harness/presets"),
      source = path.join(rootDir, "source"),
      script = ["timeout", "close"].includes(scenario)
        ? "setInterval(() => {}, 100);"
        : scenario === "child-exit"
          ? "process.exit(1);"
          : 'console.log(JSON.stringify({schema:"preset-script-result/v1",produces:[]}));';
    write(
      path.join(source, "PRESET.md"),
      "---\nschema: preset-document/v1\ndescription: Settlement\nwhenToUse: Test settlement\n---\n# Settlement\n",
    );
    write(path.join(source, "scripts/check.mjs"), script);
    write(
      path.join(source, "preset.json"),
      JSON.stringify({
        schema: "preset-manifest/v3",
        id: "user-settlement",
        title: "Settlement",
        vertical: "software/coding",
        version: "3.0.0",
        kind: "process-action",
        outputShape: "repository-diff",
        kernelVersionRange: { min: "1.0.0" },
        capabilityImports: [],
        entrypoints: {
          check: {
            type: "script",
            intent: "Settlement",
            inputs: [],
            requires: [],
            produces: [],
            sideEffects: [],
            command: "scripts/check.mjs",
          },
        },
        profiles: [{ id: "baseline", title: "Baseline", completionGates: [], templateSelections: [] }],
        defaultProfile: "baseline",
      }),
    );
    const installed = installPresetPackage({ source, userRoot }),
      service = createPresetProcessService({ rootDir, userRoot, timeoutMs: scenario === "timeout" ? 100 : 5_000 });
    let released = 0,
      replayReleased = 0;
    try {
      const input = {
          presetId: "user-settlement",
          entrypoint: scenario === "admission-rejected" ? "absent" : "check",
          idempotencyKey: "once",
        },
        started = await service.start(input, {
          onSettled: () => {
            released += 1;
          },
          publish: async () => {
            throw new Error("unexpected produce");
          },
        });
      if (scenario === "admission-rejected") {
        assert.equal(started.outcome, "op_rejected");
      } else {
        assert.equal(started.phase, "admitted");
        assert.equal(released, 0, "start receipt does not release execution resources");
        if (scenario === "package-changed")
          write(path.join(userRoot, "preset-objects", installed.digest, "scripts/check.mjs"), "process.exit(0);");
        if (scenario === "replay") {
          const replay = await service.start(input, {
            onSettled: () => {
              replayReleased += 1;
            },
            publish: async () => {
              throw new Error("replay cannot publish");
            },
          });
          assert.equal(replay.runId, started.runId);
          assert.equal(replayReleased, 1, "replayed admission owns no execution");
          assert.equal(released, 0, "original execution remains live");
        }
        if (scenario === "close") {
          await waitFor(
            "child running",
            () => service.status(started.runId),
            ({ phase }) => phase === "running",
          );
          await service.close();
        }
        const final = await waitFor(
          "terminal witness",
          () => service.status(started.runId),
          ({ outcome }) => ["applied", "failed", "outcome_unknown"].includes(outcome),
        );
        assert.equal(
          final.outcome,
          ["applied", "replay"].includes(scenario) ? "applied" : scenario === "close" ? "outcome_unknown" : "failed",
        );
      }
      assert.equal(released, 1);
      await service.close();
      assert.equal(released, 1, "closing after settlement does not release twice");
    } finally {
      await service.close();
      removeTempRepository(rootDir);
    }
  });
}

describe("preset-resolver", () => {
  const write = writeResolverFixture;
  test("canonical resolver decodes one complete bundled package into a content-addressed snapshot", async () => {
    const fixture = makeFixture();
    try {
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });
      const result = await resolver.resolve({
        presetId: "standard-task",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.snapshot.schema, "preset-snapshot/v1");
      assert.equal(result.snapshot.identity.layer, "bundled");
      assert.deepEqual(result.snapshot.profile.completionGateIds, []);
      assert.deepEqual(
        result.snapshot.templates.map((entry) => entry.path),
        ["task_plan.md", "closeout.md"],
      );
      assert.match(result.snapshot.digest, /^sha256:[0-9a-f]{64}$/u);
      assert.equal(result.package, null);
    } finally {
      fixture.cleanup();
    }
  });

  test("new standard coding tasks do not inherit a hosted CI completion gate", async () => {
    const fixture = makeFixture();
    try {
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });
      const result = await resolver.resolve({
        presetId: "standard-task",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      });
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.snapshot.profile.completionGateIds.includes("ci"), false);
    } finally {
      fixture.cleanup();
    }
  });

  test("a preset installed before the retirement still resolves by dropping the retired code/doc gate", async () => {
    // The gate no longer has a declaration, so a manifest that still names it must resolve to a
    // snapshot without it instead of failing `missing_gate` at task creation.
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source");
    try {
      writePackage(sourceRoot, "legacy-task", {
        profiles: [
          { id: "baseline", title: "Baseline", completionGates: ["code-doc-reconciliation"], templateSelections: [] },
        ],
      });
      installPresetPackage({ source: path.join(sourceRoot, "legacy-task"), userRoot: fixture.userRoot });
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "legacy-task",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      });
      assert.equal(result.ok, true, result.ok ? "" : JSON.stringify(result.error));
      if (result.ok) assert.deepEqual(result.snapshot.profile.completionGateIds, []);
    } finally {
      fixture.cleanup();
    }
  });

  test("resolver distinguishes unavailable verticals from unavailable presets", async () => {
    const fixture = makeFixture();
    try {
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });
      const missingVertical = await resolver.resolve({
        presetId: "standard-task",
        verticalId: "software-coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingVertical.ok, false);
      if (!missingVertical.ok) {
        assert.equal(missingVertical.error.code, "missing_vertical");
        assert.match(missingVertical.error.hint, /Available vertical ids: software\/coding\./u);
      }

      const missingPreset = await resolver.resolve({
        presetId: "not-installed",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingPreset.ok, false);
      if (!missingPreset.ok) {
        assert.equal(missingPreset.error.code, "preset_not_found");
        const listed = (await resolver.list({ verticalId: "software/coding" })).map(({ id }) => id).sort();
        assert.deepEqual(listed, ["standard-task"]);
        assert.match(
          missingPreset.error.hint,
          /Preset not-installed is unavailable in software\/coding\. Available presets: standard-task\./u,
        );
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("missing preset hints exclude presets whose required provider is unavailable", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source");
    try {
      writePackage(sourceRoot, "needs-provider", {
        capabilityImports: [{ id: "provider:absent/v1", kind: "checker", version: "1", required: true }],
      });
      installPresetPackage({ source: path.join(sourceRoot, "needs-provider"), userRoot: fixture.userRoot });
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });
      // The projected list downgrades the package; the hint must use that same projection.
      const listed = await resolver.list({ verticalId: "software/coding" });
      assert.deepEqual(
        listed.map(({ id, validity }) => ({ id, validity })),
        [
          { id: "needs-provider", validity: "unavailable" },
          { id: "standard-task", validity: "valid" },
        ],
      );

      const missingPreset = await resolver.resolve({
        presetId: "not-installed",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingPreset.ok, false);
      if (!missingPreset.ok) {
        assert.equal(missingPreset.error.code, "preset_not_found");
        assert.match(missingPreset.error.hint, /Available presets: standard-task\./u);
        assert.doesNotMatch(missingPreset.error.hint, /needs-provider/u);
      }

      assert.throws(
        () =>
          presetDocumentBody({
            userRoot: fixture.userRoot,
            verticalId: "software/coding",
            presetId: "not-installed",
          }),
        (error: unknown) => {
          const failure = error as { readonly code?: string; readonly message?: string };
          assert.equal(failure.code, "preset_not_found");
          assert.match(failure.message ?? "", /Available presets: .*standard-task/u);
          assert.doesNotMatch(failure.message ?? "", /needs-provider/u);
          return true;
        },
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("missing preset hints exclude presets rejected by the complete resolver", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source");
    try {
      writePackage(sourceRoot, "future-kernel", { kernelVersionRange: { min: "99.0.0" } });
      installPresetPackage({ source: path.join(sourceRoot, "future-kernel"), userRoot: fixture.userRoot });
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });

      const listed = await resolver.list({ verticalId: "software/coding" });
      const futureKernel = listed.find(({ id }) => id === "future-kernel");
      assert.equal(futureKernel?.validity, "blocked");
      assert.equal(futureKernel?.errorCode, "incompatible_kernel");
      assert.deepEqual(futureKernel?.issues, [
        { code: "incompatible_kernel", message: "Preset future-kernel is incompatible with kernel 1.0.0." },
      ]);

      const missingPreset = await resolver.resolve({
        presetId: "not-installed",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingPreset.ok, false);
      if (!missingPreset.ok) {
        assert.equal(missingPreset.error.code, "preset_not_found");
        assert.match(missingPreset.error.hint, /Available presets: standard-task\./u);
        assert.doesNotMatch(missingPreset.error.hint, /future-kernel/u);
      }

      const rejected = await resolver.resolve({
        presetId: "future-kernel",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) assert.equal(rejected.error.code, "incompatible_kernel");
    } finally {
      fixture.cleanup();
    }
  });

  test("availability follows inherited and profile-scoped required providers", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source"),
      assetsRoot = path.join(path.dirname(fixture.bundledRoot), "user-assets");
    try {
      // A parent whose required provider is absent, a child that inherits it, and a preset whose
      // *default profile* imports an absent provider: all three decode fine and none can resolve.
      writePackage(sourceRoot, "absent-parent", {
        capabilityImports: [{ id: "provider:parent-absent/v1", kind: "checker", version: "1", required: true }],
      });
      writePackage(sourceRoot, "inherits-absent", { extends: "absent-parent" });
      writePackage(sourceRoot, "absent-profile", {
        profiles: [
          {
            id: "baseline",
            title: "Baseline",
            completionGates: [],
            templateSelections: [],
            capabilityImports: [{ id: "provider:profile-absent/v1", kind: "checker", version: "1" }],
          },
        ],
      });
      for (const id of ["absent-parent", "inherits-absent", "absent-profile"])
        installPresetPackage({ source: path.join(sourceRoot, id), userRoot: fixture.userRoot });

      const resolver = createCanonicalPresetResolver({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }),
        listed = await resolver.list({ verticalId: "software/coding" }),
        validity = Object.fromEntries(listed.map(({ id, validity: value }) => [id, value]));
      assert.deepEqual(validity, {
        "absent-parent": "unavailable",
        "absent-profile": "unavailable",
        "inherits-absent": "unavailable",
        "standard-task": "valid",
      });
      assert.deepEqual(listed.find(({ id }) => id === "inherits-absent")?.missingProviderIds, [
        "provider:parent-absent/v1",
      ]);
      assert.deepEqual(listed.find(({ id }) => id === "absent-profile")?.missingProviderIds, [
        "provider:profile-absent/v1",
      ]);

      // Control: the projection downgraded them for the reason the resolver rejects them.
      for (const presetId of ["absent-parent", "inherits-absent", "absent-profile"]) {
        const rejected = await resolver.resolve({
          presetId,
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        });
        assert.equal(rejected.ok, false, presetId);
        if (!rejected.ok) assert.equal(rejected.error.code, "missing_provider", presetId);
      }

      const missingPreset = await resolver.resolve({
        presetId: "not-installed",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingPreset.ok, false);
      if (missingPreset.ok) return;
      assert.equal(missingPreset.error.code, "preset_not_found");
      assert.match(missingPreset.error.hint, /Available presets: standard-task\./u);

      // The invariant behind the hint: every id it offers resolves without a provider rejection.
      const advertised = [...missingPreset.error.hint.match(/Available presets: (.*)\./u)!][1]!.split(", ");
      assert.deepEqual(
        advertised,
        listed.filter(({ validity: value }) => value === "valid").map(({ id }) => id),
      );
      for (const presetId of advertised) {
        const result = await resolver.resolve({
          presetId,
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        });
        assert.equal(result.ok || result.error.code !== "missing_provider", true, presetId);
      }

      assert.throws(
        () =>
          presetDocumentBody({
            userRoot: fixture.userRoot,
            verticalId: "software/coding",
            presetId: "not-installed",
          }),
        (error: unknown) => {
          const message = (error as { readonly message?: string }).message ?? "";
          // presetDocumentBody reads the real vertical assets, so it lists those bundled presets too;
          // what matters is that none of the three unrunnable user packages is offered.
          assert.match(message, /Available presets: .*standard-task/u);
          for (const unavailable of ["absent-parent", "inherits-absent", "absent-profile"])
            assert.doesNotMatch(message, new RegExp(unavailable, "u"));
          return true;
        },
      );

      // The same tree with the parent's provider available: the child is selectable again, and both
      // are advertised. Nothing is cached from the failing projection.
      cpSync(fixture.assetsRoot, assetsRoot, { recursive: true });
      write(
        path.join(assetsRoot, "capabilities.json"),
        JSON.stringify({
          schema: "preset-capabilities/v1",
          providers: [{ id: "provider:parent-absent/v1", kind: "checker", version: "1" }],
        }),
      );
      const provided = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot,
      });
      assert.equal(
        (await provided.list({ verticalId: "software/coding" })).find(({ id }) => id === "inherits-absent")?.validity,
        "valid",
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("a broken extends chain blocks the entry instead of failing the whole catalog", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source");
    try {
      writePackage(sourceRoot, "cycle-a", { extends: "cycle-b" });
      writePackage(sourceRoot, "cycle-b", { extends: "cycle-a" });
      writePackage(sourceRoot, "orphan", { extends: "never-installed" });
      for (const id of ["cycle-a", "cycle-b", "orphan"])
        installPresetPackage({ source: path.join(sourceRoot, id), userRoot: fixture.userRoot });
      const resolver = createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      });
      // Listing every preset must not throw because one chain is broken; the broken entries carry
      // the same code the resolver reports, and the healthy preset is still selectable.
      const listed = await resolver.list({ verticalId: "software/coding" });
      assert.deepEqual(
        listed.map(({ id, validity, errorCode }) => ({ id, validity, errorCode })),
        [
          { id: "cycle-a", validity: "blocked", errorCode: "extends_cycle" },
          { id: "cycle-b", validity: "blocked", errorCode: "extends_cycle" },
          { id: "orphan", validity: "blocked", errorCode: "missing_parent" },
          { id: "standard-task", validity: "valid", errorCode: undefined },
        ],
      );
      for (const [presetId, code] of [
        ["cycle-a", "extends_cycle"],
        ["orphan", "missing_parent"],
      ] as const) {
        const rejected = await resolver.resolve({
          presetId,
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        });
        assert.equal(rejected.ok, false, presetId);
        if (!rejected.ok) assert.equal(rejected.error.code, code, presetId);
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("missing preset hint says no presets are installed for an empty catalog", async () => {
    const fixture = makeFixture(),
      emptyBundled = path.join(path.dirname(fixture.bundledRoot), "empty-bundled");
    try {
      mkdirSync(emptyBundled);
      const missingPreset = await createCanonicalPresetResolver({
        bundledRoot: emptyBundled,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "not-installed",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(missingPreset.ok, false);
      if (!missingPreset.ok)
        assert.equal(
          missingPreset.error.hint,
          "Preset not-installed is unavailable in software/coding. No presets are installed for software/coding.",
        );
    } finally {
      fixture.cleanup();
    }
  });

  test("resolver rejects a production-installed preset outside the canonical vertical", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source");
    try {
      writePackage(sourceRoot, "ops-other", { vertical: "ops/other" });
      installPresetPackage({
        source: path.join(sourceRoot, "ops-other"),
        userRoot: fixture.userRoot,
      });
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "ops-other",
        verticalId: "ops/other",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.error.code, "missing_vertical");
        assert.match(result.error.hint, /Available vertical ids: software\/coding\./u);
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("an invalid user package shadows the bundled package without fallback", async () => {
    const fixture = makeFixture();
    try {
      const digest = "d".repeat(64),
        objectRoot = path.join(fixture.userRoot, "preset-objects", digest);
      write(path.join(objectRoot, "preset.json"), JSON.stringify({ schema: "preset-manifest/v3" }));
      write(
        path.join(fixture.userRoot, "active/standard-task.json"),
        JSON.stringify({
          schema: "preset-active-pointer/v1",
          presetId: "standard-task",
          verticalId: "software/coding",
          digest,
        }),
      );
      const resolver = createCanonicalPresetResolver({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }),
        listed = await resolver.list({ verticalId: "software/coding" }),
        result = await resolver.resolve({
          presetId: "standard-task",
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        });
      assert.deepEqual(
        listed.map(({ id, layer, validity, errorCode, missingProviderIds }) => ({
          id,
          layer,
          validity,
          errorCode,
          missingProviderIds,
        })),
        [
          {
            id: "standard-task",
            layer: "user",
            validity: "blocked",
            errorCode: "shadow_invalid",
            missingProviderIds: [],
          },
        ],
      );
      assert.match(listed[0]?.nextAction ?? "", /repair.*shadow_invalid.*ha preset list/iu);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "shadow_invalid");
    } finally {
      fixture.cleanup();
    }
  });

  test(
    "a symbolic-link active pointer blocks the bundled package",
    {
      skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false,
    },
    async () => {
      const fixture = makeFixture();
      try {
        write(
          path.join(path.dirname(fixture.userRoot), "outside-pointer.json"),
          JSON.stringify({ schema: "preset-active-pointer/v1" }),
        );
        mkdirSync(path.join(fixture.userRoot, "active"), { recursive: true });
        symlinkSync(
          path.join(path.dirname(fixture.userRoot), "outside-pointer.json"),
          path.join(fixture.userRoot, "active/standard-task.json"),
        );
        const result = await createCanonicalPresetResolver({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }).resolve({
          presetId: "standard-task",
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        });
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.error.code, "shadow_invalid");
      } finally {
        fixture.cleanup();
      }
    },
  );

  test(
    "a symbolic-link pointer blocks the same preset id in every vertical",
    {
      skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false,
    },
    async () => {
      const fixture = makeFixture();
      try {
        writePackage(fixture.bundledRoot, "other-task", {
          vertical: "other/vertical",
        });
        write(path.join(path.dirname(fixture.userRoot), "outside-pointer.json"), "{}");
        mkdirSync(path.join(fixture.userRoot, "active"), { recursive: true });
        symlinkSync(
          path.join(path.dirname(fixture.userRoot), "outside-pointer.json"),
          path.join(fixture.userRoot, "active/other-task.json"),
        );
        const result = await createCanonicalPresetResolver({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }).resolve({
          presetId: "other-task",
          verticalId: "other/vertical",
          locale: "en-US",
          purpose: "inspect",
        });
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.error.code, "shadow_invalid");
      } finally {
        fixture.cleanup();
      }
    },
  );

  test("a symbolic-link active inventory root fails closed", async () => {
    const fixture = makeFixture(),
      outsideActive = path.join(path.dirname(fixture.userRoot), "outside-active");
    try {
      mkdirSync(outsideActive, { recursive: true });
      removeTempRepository(path.join(fixture.userRoot, "active"));
      symlinkSync(
        outsideActive,
        path.join(fixture.userRoot, "active"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "standard-task",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "invalid_pointer_root");
      assert.throws(
        () =>
          installPresetPackage({
            source: path.join(fixture.bundledRoot, "standard-task"),
            userRoot: fixture.userRoot,
          }),
        (error: unknown) => (error as { code?: string }).code === "invalid_install_root",
      );
      assert.equal(existsSync(path.join(outsideActive, "standard-task.json")), false);
    } finally {
      fixture.cleanup();
    }
  });

  test("an invalid pointer preserves its declared vertical and blocks that bundled shadow", async () => {
    const fixture = makeFixture();
    try {
      writePackage(fixture.bundledRoot, "other-task", {
        vertical: "other/vertical",
      });
      const digest = "e".repeat(64);
      write(
        path.join(fixture.userRoot, "active/other-task.json"),
        JSON.stringify({
          schema: "preset-active-pointer/v1",
          presetId: "other-task",
          verticalId: "other/vertical",
          digest,
        }),
      );
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "other-task",
        verticalId: "other/vertical",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "shadow_invalid");
    } finally {
      fixture.cleanup();
    }
  });

  test(
    "package decoder rejects symlinks and missing PRESET or script files",
    {
      skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false,
    },
    () => {
      const fixture = makeFixture();
      try {
        const complete = path.join(fixture.bundledRoot, "standard-task"),
          missingDocument = path.join(path.dirname(fixture.bundledRoot), "missing-document"),
          missingScript = path.join(path.dirname(fixture.bundledRoot), "missing-script");
        symlinkSync("preset.json", path.join(complete, "manifest-link.json"));
        assert.throws(
          () => decodePresetPackageV3(complete),
          (error: unknown) => (error as { code?: string }).code === "symlink_forbidden",
        );
        write(path.join(missingDocument, "preset.json"), JSON.stringify({ schema: "preset-manifest/v3" }));
        assert.throws(
          () => decodePresetPackageV3(missingDocument),
          (error: unknown) => (error as { code?: string }).code === "missing_preset_document",
        );
        write(
          path.join(missingScript, "preset.json"),
          JSON.stringify({
            schema: "preset-manifest/v3",
            id: "scripted",
            title: "Scripted",
            vertical: "software/coding",
            version: "3.0.0",
            kind: "process-action",
            outputShape: "repository-diff",
            kernelVersionRange: { min: "1.0.0" },
            capabilityImports: [],
            entrypoints: {
              run: {
                type: "script",
                intent: "Run",
                inputs: [],
                requires: [],
                produces: [],
                sideEffects: [],
                command: "scripts/run.mjs",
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
          path.join(missingScript, "PRESET.md"),
          "---\nschema: preset-document/v1\ndescription: Script\nwhenToUse: Run it.\n---\n# Script\n",
        );
        assert.throws(
          () => decodePresetPackageV3(missingScript),
          (error: unknown) => (error as { code?: string }).code === "missing_script",
        );
      } finally {
        fixture.cleanup();
      }
    },
  );

  test("resolver rejects extends cycles before producing a snapshot", async () => {
    const fixture = makeFixture();
    try {
      writePackage(fixture.bundledRoot, "cycle-a", { extends: "cycle-b" });
      writePackage(fixture.bundledRoot, "cycle-b", { extends: "cycle-a" });
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "cycle-a",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "extends_cycle");
    } finally {
      fixture.cleanup();
    }
  });
});

describe("preset-resolver-snapshot-templates", () => {
  const write = writeResolverFixture;
  const runPresetAction = (input: Parameters<typeof runProjectedPresetAction>[0]) =>
    runProjectedPresetAction({ ...input, settings: INITIAL_SETTINGS_V1 });
  test("snapshot upgrade atomically replaces the complete snapshot and typed task contract without touching task prose", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-upgrade-")),
      sourceRoot = path.join(rootDir, "source"),
      userRoot = path.join(rootDir, ".harness/presets"),
      taskId = "task-upgrade";
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Preset Test");
      git(rootDir, "config", "user.email", "preset@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      mkdirSync(path.join(rootDir, ".github"), { recursive: true });
      writeFileSync(path.join(rootDir, ".github", "pull_request_template.md"), "# Summary\n\n-\n");
      writePackage(sourceRoot, "upgrade-task", { version: "3.1.0" });
      installPresetPackage({
        source: path.join(sourceRoot, "upgrade-task"),
        userRoot,
      });
      const bootstrap = compileTaskBootstrap({
          userRoot,
          repoRoot: rootDir,
          verticalId: "software/coding",
          profileId: "baseline",
          locale: "en-US",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          occurredAt: "2026-08-14T00:00:00.000Z",
          taskId,
          title: "Stable package",
          slug: "stable-package",
          presetId: "upgrade-task",
          workspaceRevision: 1,
          eventId: "event-upgrade-create",
          opId: "op-upgrade-create",
        }),
        historical: TaskEventV1 = {
          schema: "task-event/v1",
          eventId: "event-upgrade-create",
          workspaceRevision: 1,
          opId: "op-upgrade-create",
          taskId,
          type: "task_created",
          actor: bootstrap.event.actor,
          source: bootstrap.event.source,
          occurredAt: bootstrap.event.occurredAt,
          payload: {
            task: {
              ...bootstrap.event.payload.task,
              metadata: { ...bootstrap.metadata, longRunning: false },
            } as typeof bootstrap.event.payload.task,
            documentClaims: [],
          },
        },
        _initialized = activateEmptyCanonicalGeneration({ repoId: "preset-upgrade", rootInput: rootDir }),
        ledger = openSqliteEventStore({ repoId: "preset-upgrade", rootInput: rootDir, generation: 3 });
      try {
        assert.deepEqual(
          migrateEventsToSqlite({
            store: ledger,
            repoId: "preset-upgrade",
            events: [historical],
            holder: "direct-store",
          }),
          { migrated: 1, revision: 1 },
        );
      } finally {
        ledger.close();
      }
      const store = makeTaskEventStore({ repoId: "preset-upgrade", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.rebuild();
      const planPath = path.join(rootDir, "harness", bootstrap.packagePath, "task_plan.md"),
        editedPlan = "# User plan\n\nKeep this prose.\n";
      mkdirSync(path.dirname(planPath), { recursive: true });
      writeFileSync(planPath, editedPlan);
      writePackage(sourceRoot, "upgrade-task", { version: "3.2.0" });
      installPresetPackage({
        source: path.join(sourceRoot, "upgrade-task"),
        userRoot,
      });
      const task = projection.read(taskId).snapshot.task!,
        contractPath = `${bootstrap.packagePath}/task-contract.json`,
        contract = {
          body: bootstrap.documents.find(({ relativePath }) => relativePath === "task-contract.json")!.body,
        };
      const incompleteContract = JSON.parse(contract.body) as { documents: Array<{ path: string }> };
      incompleteContract.documents = incompleteContract.documents.filter(
        ({ path: documentPath }) => documentPath !== "INDEX.md" && documentPath !== "task-contract.json",
      );
      assert.throws(
        () =>
          compilePresetSnapshotUpgrade({
            userRoot,
            task,
            taskContractBody: JSON.stringify(incompleteContract),
            actor: { principal: { personId: "person-1" }, executor: null },
            source: "local",
            workspaceRevision: 2,
            eventId: "event-upgrade-missing-documents",
            opId: "op-upgrade-missing-documents",
            occurredAt: "2026-08-14T00:01:00.000Z",
          }),
        (error: unknown) => (error as { code?: string }).code === "upgrade_document_set_changed",
      );
      let upgraded: ReturnType<typeof compilePresetSnapshotUpgrade> | undefined;
      assert.doesNotThrow(() => {
        upgraded = compilePresetSnapshotUpgrade({
          userRoot,
          task,
          taskContractBody: JSON.stringify(incompleteContract),
          documentExists: (relativePath) => relativePath === "INDEX.md" || relativePath === "task-contract.json",
          actor: { principal: { personId: "person-1" }, executor: null },
          source: "local",
          workspaceRevision: 2,
          eventId: "event-upgrade",
          opId: "op-upgrade",
          occurredAt: "2026-08-14T00:01:00.000Z",
        });
      }, "a persisted package slug must not be reported as a changed document set");
      assert.ok(upgraded);
      assert.notEqual(upgraded.snapshot.digest, task.presetSnapshotDigest);
      assert.equal(upgraded.snapshot.identity.version, "3.2.0");
      assert.equal(upgraded.event.payload.taskContractClaim.path, contractPath);
      const legacyContract = JSON.parse(contract.body) as { documents: Array<{ path: string }> };
      legacyContract.documents = legacyContract.documents.filter(
        ({ path: documentPath }) => documentPath !== "artifacts/explainer.html",
      );
      const legacyUpgrade = compilePresetSnapshotUpgrade({
        userRoot,
        repoRoot: rootDir,
        task,
        taskContractBody: JSON.stringify(legacyContract),
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        workspaceRevision: 2,
        eventId: "event-upgrade-legacy-docs",
        opId: "op-upgrade-legacy-docs",
        occurredAt: "2026-08-14T00:01:00.000Z",
      });
      assert.equal(Object.hasOwn(upgraded.event.payload.task.metadata ?? {}, "longRunning"), false);
      assert.equal(
        JSON.parse(
          upgraded.blobs.find(({ sha256 }) => sha256 === upgraded!.event.payload.taskContractClaim.sha256)!.body,
        ).packagePath,
        bootstrap.packagePath,
      );
      store.append(legacyUpgrade);
      projection.apply(legacyUpgrade.event, legacyUpgrade.plan);
      await store.settlePendingMaterialization();
      assert.equal(projection.read(taskId).snapshot.task?.presetSnapshotDigest, legacyUpgrade.snapshot.digest);
      assert.deepEqual(projection.readPresetSnapshot(legacyUpgrade.snapshot.digest).snapshot, legacyUpgrade.snapshot);
      assert.equal(
        JSON.parse(projection.readDocument(contractPath).document!.body).presetSnapshotDigest,
        legacyUpgrade.snapshot.digest,
      );
      assert.equal(readFileSync(planPath, "utf8"), editedPlan);
      assert.throws(
        () =>
          compilePresetSnapshotUpgrade({
            userRoot,
            task: projection.read(taskId).snapshot.task!,
            taskContractBody: projection.readDocument(contractPath).document!.body,
            actor: { principal: { personId: "person-1" }, executor: null },
            source: "local",
            workspaceRevision: 3,
            eventId: "event-current",
            opId: "op-current",
            occurredAt: "2026-08-14T00:02:00.000Z",
          }),
        (error: unknown) => (error as { code?: string }).code === "snapshot_current",
      );
      writePackage(sourceRoot, "upgrade-task", { version: "3.2.1" });
      installPresetPackage({
        source: path.join(sourceRoot, "upgrade-task"),
        userRoot,
      });
      const retiredContract = JSON.parse(projection.readDocument(contractPath).document!.body) as {
        documents: Array<{ path: string }>;
      };
      retiredContract.documents.push({
        ...retiredContract.documents.find(({ path: item }) => item === "task_plan.md")!,
        path: "facts.md",
      });
      const dropped = compilePresetSnapshotUpgrade({
        userRoot,
        task: projection.read(taskId).snapshot.task!,
        taskContractBody: JSON.stringify(retiredContract),
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        workspaceRevision: 3,
        eventId: "event-document-drop",
        opId: "op-document-drop",
        occurredAt: "2026-08-14T00:02:30.000Z",
      });
      assert.equal(dropped.snapshot.identity.version, "3.2.1");
      assert.equal(
        (
          JSON.parse(
            dropped.blobs.find(({ sha256 }) => sha256 === dropped.event.payload.taskContractClaim.sha256)!.body,
          ) as { documents: Array<{ path: string }> }
        ).documents.some(({ path: item }) => item === "facts.md"),
        false,
        "a document slot the preset retired must upgrade without a migration",
      );
      const profiles = [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [
            {
              slot: "task.upgrade.evidence",
              templateRef: "template://upgrade/evidence@1",
              materializeAs: "upgrade-evidence.md",
              localePolicy: { prefer: "preset", fallback: "en-US" },
            },
          ],
        },
      ];
      writePackage(sourceRoot, "upgrade-task", { version: "3.3.0", profiles });
      write(
        path.join(sourceRoot, "upgrade-task/template-catalog.json"),
        JSON.stringify(
          templateCatalog(
            [
              {
                id: "upgrade/evidence",
                version: "1",
                documentKind: "upgrade-evidence",
                slot: "task.upgrade.evidence",
                materializeAs: "upgrade-evidence.md",
                frontmatterSchema: "task-package/v2",
                requiredAnchors: ["## Evidence"],
                fallbackLocale: "en-US",
                locales: [
                  {
                    locale: "en-US",
                    anchors: ["## Evidence"],
                    bodyPath: "templates/upgrade-evidence.md",
                  },
                ],
              },
            ],
            "upgrade-task",
          ),
        ),
      );
      write(
        path.join(sourceRoot, "upgrade-task/templates/upgrade-evidence.md"),
        "# Upgrade evidence\n\n## Evidence\n\nAdded by the changed preset definition.\n",
      );
      installPresetPackage({
        source: path.join(sourceRoot, "upgrade-task"),
        userRoot,
      });
      assert.throws(
        () =>
          compilePresetSnapshotUpgrade({
            userRoot,
            task: projection.read(taskId).snapshot.task!,
            taskContractBody: projection.readDocument(contractPath).document!.body,
            actor: { principal: { personId: "person-1" }, executor: null },
            source: "local",
            workspaceRevision: 3,
            eventId: "event-document-change",
            opId: "op-document-change",
            occurredAt: "2026-08-14T00:03:00.000Z",
          }),
        (error: unknown) =>
          (error as { code?: string; message?: string }).code === "upgrade_document_set_changed" &&
          (error as Error).message ===
            "Preset upgrade adds documents the task package does not have (upgrade-evidence.md); " +
              "recreate the task instead.",
      );
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  });

  test("user template selections resolve only package-local canonical catalog bodies", async () => {
    const fixture = makeFixture(),
      sourceRoot = path.join(path.dirname(fixture.bundledRoot), "user-source"),
      profile = [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [
            {
              slot: "task.user.impact",
              templateRef: "template://analysis/code-impact@1",
              materializeAs: "user-impact.md",
              localePolicy: { prefer: "preset", fallback: "en-US" },
            },
          ],
        },
      ];
    try {
      writePackage(sourceRoot, "user-impact", { profiles: profile });
      assert.throws(
        () =>
          installPresetPackage({
            source: path.join(sourceRoot, "user-impact"),
            userRoot: fixture.userRoot,
          }),
        (error: unknown) => (error as { code?: string }).code === "missing_template_catalog",
      );
      write(path.join(sourceRoot, "outside.md"), "# Outside\n\n## User Impact\n\nMust not be read.\n");
      write(
        path.join(sourceRoot, "user-impact/template-catalog.json"),
        JSON.stringify(
          templateCatalog(
            [
              {
                id: "analysis/code-impact",
                version: "1",
                documentKind: "user-impact",
                slot: "task.user.impact",
                materializeAs: "user-impact.md",
                frontmatterSchema: "task-package/v2",
                requiredAnchors: ["## User Impact"],
                fallbackLocale: "en-US",
                locales: [
                  {
                    locale: "en-US",
                    anchors: ["## User Impact"],
                    bodyPath: "../outside.md",
                  },
                ],
              },
            ],
            "user-impact",
          ),
        ),
      );
      assert.throws(
        () =>
          installPresetPackage({
            source: path.join(sourceRoot, "user-impact"),
            userRoot: fixture.userRoot,
          }),
        (error: unknown) => (error as { code?: string }).code === "missing_template",
      );
      write(
        path.join(sourceRoot, "user-impact/template-catalog.json"),
        JSON.stringify(
          templateCatalog(
            [
              {
                id: "analysis/code-impact",
                version: "1",
                documentKind: "user-impact",
                slot: "task.user.impact",
                materializeAs: "user-impact.md",
                frontmatterSchema: "task-package/v2",
                requiredAnchors: ["## User Impact"],
                fallbackLocale: "en-US",
                locales: [
                  {
                    locale: "en-US",
                    anchors: ["## User Impact"],
                    bodyPath: "templates/user-impact.md",
                  },
                ],
              },
            ],
            "user-impact",
          ),
        ),
      );
      write(path.join(sourceRoot, "user-impact/templates/user-impact.md"), "# Local only\n\nPackage body.\n");
      assert.throws(
        () =>
          installPresetPackage({
            source: path.join(sourceRoot, "user-impact"),
            userRoot: fixture.userRoot,
          }),
        (error: unknown) => (error as { code?: string }).code === "invalid_template_catalog",
      );
      write(
        path.join(sourceRoot, "user-impact/templates/user-impact.md"),
        "# Local only\n\n## User Impact\n\nPackage body.\n",
      );
      installPresetPackage({
        source: path.join(sourceRoot, "user-impact"),
        userRoot: fixture.userRoot,
      });
      const resolved = createRuntime({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolveInternal({
        presetId: "user-impact",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "task-create",
      });
      assert.match(resolved.documents.find(({ slot }) => slot === "task.user.impact")?.body ?? "", /Package body/u);
      assert.equal(resolved.snapshot.identity.layer, "user");
    } finally {
      fixture.cleanup();
    }
  });

  test("the same self-contained package has identical bundled and user snapshot content semantics", async () => {
    const fixture = makeFixture(),
      packageRoot = path.join(fixture.bundledRoot, "local-impact"),
      profile = [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [
            {
              slot: "task.user.impact",
              templateRef: "template://analysis/local-impact@1",
              materializeAs: "local-impact.md",
              localePolicy: { prefer: "preset", fallback: "en-US" },
            },
          ],
        },
      ];
    try {
      writePackage(fixture.bundledRoot, "local-impact", {
        profiles: profile,
        policyPath: "policy.json",
      });
      write(path.join(packageRoot, "policy.json"), JSON.stringify({ schema: "preset-policy/v1", requires: [] }));
      write(
        path.join(packageRoot, "template-catalog.json"),
        JSON.stringify(
          templateCatalog(
            [
              {
                id: "analysis/local-impact",
                version: "1",
                documentKind: "local-impact",
                slot: "task.user.impact",
                materializeAs: "local-impact.md",
                frontmatterSchema: "task-package/v2",
                requiredAnchors: ["## Local Impact"],
                fallbackLocale: "en-US",
                locales: [
                  {
                    locale: "en-US",
                    anchors: ["## Local Impact"],
                    bodyPath: "templates/local-impact.md",
                  },
                ],
              },
            ],
            "local-impact",
          ),
        ),
      );
      write(path.join(packageRoot, "templates/local-impact.md"), "# Local only\n\n## Local Impact\n\nPackage body.\n");
      const request = {
          presetId: "local-impact",
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "task-create" as const,
        },
        bundled = createRuntime({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }).resolveInternal(request);
      installPresetPackage({ source: packageRoot, userRoot: fixture.userRoot });
      const user = createRuntime({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolveInternal(request);
      const semantics = ({ snapshot, documents }: typeof bundled) => ({
        profile: snapshot.profile,
        guidance: snapshot.guidance,
        scaffold: snapshot.scaffold,
        templates: snapshot.templates,
        entrypoints: snapshot.entrypoints,
        provenance: snapshot.provenance,
        documents,
      });
      assert.deepEqual(semantics(user), semantics(bundled));
      assert.equal(bundled.snapshot.identity.layer, "bundled");
      assert.equal(user.snapshot.identity.layer, "user");
      write(path.join(packageRoot, "policy.json"), JSON.stringify({ schema: "preset-policy/v0", requires: [] }));
      assert.equal(
        (
          (await runPresetAction({
            rootDir: path.dirname(fixture.userRoot),
            action: { kind: "preset-validate", packageSource: packageRoot },
          })) as { issues: Array<{ code: string }> }
        ).issues[0]?.code,
        "invalid_policy",
      );
      assert.throws(
        () =>
          installPresetPackage({
            source: packageRoot,
            userRoot: fixture.userRoot,
          }),
        (error: unknown) => (error as { code?: string }).code === "invalid_policy",
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("seed and audit dry-runs report the two-layer inventory without mutation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-seed-audit-")),
      userRoot = path.join(rootDir, ".harness/presets");
    try {
      const audit = (await runPresetAction({
        rootDir,
        action: { kind: "preset-audit" },
      })) as {
        schema: string;
        total: number;
        valid: number;
        unavailable: number;
        blocked: number;
        issues: Array<{ presetId: string; code: string }>;
      };
      assert.deepEqual(
        {
          schema: audit.schema,
          total: audit.total,
          valid: audit.valid,
          unavailable: audit.unavailable,
          blocked: audit.blocked,
          issues: audit.issues.map(({ presetId, code }) => ({ presetId, code })),
        },
        {
          schema: "preset-audit-report/v1",
          total: 14,
          valid: 14,
          unavailable: 0,
          blocked: 0,
          issues: [],
        },
      );
      const drySeed = (await runPresetAction({
        rootDir,
        action: { kind: "preset-seed", dryRun: true },
      })) as {
        schema: string;
        mode: string;
        packageCount: number;
        packages: Array<{ presetId: string }>;
      };
      assert.equal(drySeed.schema, "preset-seed-report/v1");
      assert.equal(drySeed.mode, "dry-run");
      assert.equal(drySeed.packageCount, 14);
      assert.deepEqual(
        drySeed.packages.map(({ presetId }) => presetId),
        [
          "architecture-rot-audit",
          "code-impact-analysis",
          "create-work",
          "decision-conformance",
          "docs-task",
          "github-issue-repair",
          "gui-development",
          "legacy-migration",
          "lifecycle-blackbox-acceptance",
          "live-acceptance",
          "standard-task",
          "subtask-expansion",
          "work-closeout",
          "worker-dispatch",
        ],
      );
      assert.equal(existsSync(userRoot), false);
      const seeded = (await runPresetAction({
        rootDir,
        action: { kind: "preset-seed" },
      })) as { mode: string; packageCount: number };
      assert.deepEqual({ mode: seeded.mode, packageCount: seeded.packageCount }, { mode: "apply", packageCount: 14 });
      assert.equal(readdirSync(path.join(userRoot, "active")).length, 14);
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("a preset document parses the same on a CRLF checkout as on an LF checkout", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-preset-crlf-"));
    try {
      const manifest = JSON.stringify({
        schema: "preset-manifest/v3",
        id: "crlf",
        title: "CRLF",
        vertical: "software/coding",
        version: "3.0.0",
        kind: "template-content",
        outputShape: "repository-diff",
        kernelVersionRange: { min: "1.0.0" },
        capabilityImports: [],
        profiles: [
          {
            id: "baseline",
            title: "Baseline",
            completionGates: [],
            templateSelections: [],
          },
        ],
        defaultProfile: "baseline",
      });
      const frontmatter = (eol: string): string =>
        `---${eol}schema: preset-document/v1${eol}description: CRLF package${eol}whenToUse: Use on a Windows checkout.${eol}---${eol}# CRLF${eol}`;
      const lfRoot = path.join(root, "lf"),
        crlfRoot = path.join(root, "crlf");
      write(path.join(lfRoot, "preset.json"), manifest);
      write(path.join(lfRoot, "PRESET.md"), frontmatter("\n"));
      write(path.join(crlfRoot, "preset.json"), manifest);
      write(path.join(crlfRoot, "PRESET.md"), frontmatter("\r\n"));

      // Git for Windows checks out CRLF by default, so the frontmatter grammar
      // cannot encode LF. Field values must not carry the carriage return either.
      const lf = decodePresetPackageV3(lfRoot).document,
        crlf = decodePresetPackageV3(crlfRoot).document;
      assert.deepEqual({ ...crlf, body: null }, { ...lf, body: null });
      assert.equal(crlf.description, "CRLF package");
      assert.equal(crlf.whenToUse, "Use on a Windows checkout.");
    } finally {
      removeTempRepository(root);
    }
  });
});
