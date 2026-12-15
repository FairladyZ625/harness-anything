// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { INITIAL_SETTINGS_V1 } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  compileRepoTaskPackage,
  compileRepositoryScaffold,
  createCanonicalPresetResolver,
  installPresetPackage,
  listGovernanceScaffoldOverlays,
  runPresetAction as runProjectedPresetAction,
  uninstallPresetPackage,
} from "../src/index.ts";
import { decodePresetPackageV3 } from "../src/preset-resolver.ts";
import { makeFixture, templateCatalog, write, writePackage } from "./preset-resolver.fixtures.ts";

test("project task scaffold replaces and adds prose while base ownership, anchors, and portable paths fail closed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-task-scaffold-")),
    scaffold = path.join(root, "governance/task-scaffold.json"),
    template =
      "# Project Plan\n\n## Brief\n\nB\n\n## Goal\n\nG\n\n## Cheaper Alternatives\n\nA\n\n## Context\n\nC\n\n## Required Reading\n\nR\n\n## Entry Conditions\n\nE\n\n## Dependencies\n\nD\n\n## Execution Surface\n\nE\n\n## Constraints\n\nC\n\n## Checkpoint\n\nC\n\n## Implementation Plan\n\nP\n\n## Deliverable Contract\n\nD\n\n## Evidence Protocol\n\nE\n\n## Verification\n\nV\n";
  try {
    write(path.join(root, "templates/plan.md"), template);
    write(path.join(root, "templates/notes.md"), "# Notes\n\n## Project Notes\n\nCustom.\n");
    const valid = {
      schema: "task-scaffold/v1",
      replaceTemplate: [{ slot: "task.plan", template: "templates/plan.md" }],
      addDocument: [
        {
          slot: "project.notes",
          path: "notes.md",
          template: "templates/notes.md",
          requiredAnchors: ["## Project Notes"],
        },
      ],
    };
    write(scaffold, JSON.stringify(valid));
    const resolve = () =>
      createCanonicalPresetResolver({
        userRoot: path.join(root, "user"),
        projectRoot: root,
        projectScaffold: scaffold,
      }).resolve({
        presetId: "code-impact-analysis",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      });
    const applied = await resolve();
    assert.equal(applied.ok, true);
    if (applied.ok) {
      assert.equal(applied.snapshot.templates.length, 4);
      assert.equal(applied.snapshot.templates[0]?.owner, "doc-sync");
      assert.equal(applied.snapshot.templates[0]?.templateRef, "project://templates/plan.md");
      assert.deepEqual(
        applied.snapshot.templates.slice(-2).map(({ slot }) => slot),
        ["project.notes", "task.code.impact.analysis"],
      );
      assert.match(String(applied.snapshot.scaffold.overlayDigest), /^sha256:/u);
    }
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        replaceTemplate: [{ ...valid.replaceTemplate[0], owner: "machine" }],
      }),
    );
    let rejected = await resolve();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, "invalid_task_scaffold");
    write(path.join(root, "templates/plan.md"), "# Missing anchors\n");
    write(scaffold, JSON.stringify(valid));
    rejected = await resolve();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, "required_anchor");
    write(path.join(root, "templates/plan.md"), template);
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        addDocument: [{ ...valid.addDocument[0], path: "TASK_PLAN.md" }],
      }),
    );
    rejected = await resolve();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, "reserved_path");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        addDocument: [{ ...valid.addDocument[0], path: "notes.json" }],
      }),
    );
    rejected = await resolve();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, "invalid_task_scaffold");
    write(scaffold, JSON.stringify({ ...valid, deleteDocument: ["task.plan"] }));
    rejected = await resolve();
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.error.code, "invalid_task_scaffold");
  } finally {
    removeTempRepository(root);
  }
});

test("task and repository overlays share replace/add validation while keeping separate schemas and slots", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-repository-scaffold-")),
    authoredRoot = path.join(root, "harness"),
    scaffold = path.join(authoredRoot, "governance/repository-scaffold.json");
  try {
    write(
      path.join(authoredRoot, "templates/architecture.md"),
      "# Architecture\n\n## Purpose\n\nProject architecture entry.\n\n## Opt-in Boundary\n\nNo model is enabled by init.\n",
    );
    write(path.join(authoredRoot, "templates/project.md"), "# Project Context\n\n## Project Notes\n\nCustom.\n");
    const valid = {
      schema: "repository-scaffold/v1",
      replaceTemplate: [
        {
          slot: "repository.context.architecture",
          template: "templates/architecture.md",
        },
      ],
      addDocument: [
        {
          slot: "repository.context.project",
          path: "harness/context/project.md",
          template: "templates/project.md",
          requiredAnchors: ["## Project Notes"],
        },
      ],
    };
    write(scaffold, JSON.stringify(valid));
    const compile = () =>
      compileRepositoryScaffold({
        rootDir: root,
        verticalId: "software/coding",
        locale: "en-US",
        projectScaffold: scaffold,
      });
    const applied = compile();
    assert.equal(applied.documents.length, 14);
    assert.deepEqual(
      applied.documents.map(({ disposition }) => disposition),
      Array(14).fill("created"),
    );
    assert.equal(
      applied.documents.find(({ slot }) => slot === "repository.context.architecture")?.templateRef,
      "project://templates/architecture.md",
    );
    assert.deepEqual(
      applied.documents.filter(({ slot }) => slot.startsWith("repository.standard.")).map(({ path: target }) => target),
      [
        "harness/governance/standards/README.md",
        "harness/governance/standards/repository-governance.md",
        "harness/governance/standards/decision-writing.md",
      ],
    );
    assert.match(String(applied.projectOverlayDigest), /^sha256:/u);
    assert.match(applied.baseScaffoldDigest, /^sha256:/u);
    write(scaffold, JSON.stringify({ ...valid, schema: "task-scaffold/v1" }));
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "invalid_repository_scaffold");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        replaceTemplate: [{ ...valid.replaceTemplate[0], owner: "machine" }],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "invalid_repository_scaffold");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        replaceTemplate: [
          {
            slot: "repository.walls.manifest",
            template: "templates/architecture.md",
          },
        ],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "invalid_repository_scaffold");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        addDocument: [
          {
            ...valid.addDocument[0],
            path: "harness/context/architecture/README.md",
          },
        ],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "reserved_path");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        addDocument: [{ ...valid.addDocument[0], path: "harness/standards/README.md" }],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "reserved_path");
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        addDocument: [
          {
            ...valid.addDocument[0],
            path: "harness/governance/standards/project.md",
          },
        ],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "reserved_path");
    write(
      path.join(root, "outside/architecture.md"),
      "# Architecture\n\n## Purpose\n\nOutside.\n\n## Opt-in Boundary\n\nNo model.\n",
    );
    symlinkSync(path.join(root, "outside"), path.join(authoredRoot, "linked"));
    write(
      scaffold,
      JSON.stringify({
        ...valid,
        replaceTemplate: [
          {
            slot: "repository.context.architecture",
            template: "linked/architecture.md",
          },
        ],
      }),
    );
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "invalid_repository_scaffold");
    write(path.join(authoredRoot, "templates/architecture.md"), "# Missing anchors\n");
    write(scaffold, JSON.stringify(valid));
    assert.throws(compile, (error: unknown) => (error as { code?: string }).code === "required_anchor");
  } finally {
    removeTempRepository(root);
  }
});

test("repository init plan consumes the declaration and composes package-local AGENTS layers", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-repository-plan-"));
  try {
    const vertical = JSON.parse(
        readFileSync(new URL("../assets/software-coding/vertical.json", import.meta.url), "utf8"),
      ) as {
        repositoryScaffold: {
          seededDocs: Array<{ slot: string }>;
          agentsEntry: { repoSpecificsAnchor: string };
        };
      },
      expectedSlots = [
        ...vertical.repositoryScaffold.seededDocs.map(({ slot }) => slot),
        "repository.agent.entry",
      ].sort();
    for (const locale of ["en-US", "zh-CN"]) {
      const plan = compileRepositoryScaffold({
          rootDir,
          verticalId: "software/coding",
          locale,
        }),
        agents = plan.documents.find(({ slot }) => slot === "repository.agent.entry");
      assert.deepEqual(plan.documents.map(({ slot }) => slot).sort(), expectedSlots);
      assert.equal(agents?.path, "AGENTS.md");
      assert.match(agents?.body ?? "", /## Context Loading/u);
      assert.match(agents?.body ?? "", /## Harness CLI \(software\/coding\)/u);
      assert.match(agents?.body ?? "", /## Repository Specifics/u);
      // Issue #4257: the delivery path must not promise independent review unconditionally; the
      // low-tier exception has to reach every generated AGENTS.md locale.
      assert.match(agents?.body ?? "", /review waived: effective risk tier low/u);
      assert.equal(agents?.requiredAnchors.includes(vertical.repositoryScaffold.agentsEntry.repoSpecificsAnchor), true);
      assert.equal(
        plan.documents.some(
          ({ path: target }) => target.includes("harness/standards/") || target.includes("architecture-manifest.json"),
        ),
        false,
      );
    }
    assert.throws(
      () =>
        compileRepositoryScaffold({
          rootDir,
          verticalId: "software-coding",
          locale: "en-US",
        }),
      (error: unknown) =>
        (error as { code?: string; message?: string }).code === "missing_vertical" &&
        /Available vertical ids: software\/coding, office\/collab\./u.test(
          (error as { message?: string }).message ?? "",
        ),
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("governance scaffold discovery enumerates overlay documents by declared schema, not by filename", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-scaffold-discovery-"));
  try {
    write(
      path.join(root, "harness/governance/task-scaffold.json"),
      JSON.stringify({ schema: "task-scaffold/v1", replaceTemplate: [], addDocument: [] }),
    );
    write(
      path.join(root, "harness/governance/nested/repository-scaffold.json"),
      JSON.stringify({ schema: "repository-scaffold/v1", replaceTemplate: [], addDocument: [] }),
    );
    // 同名但 schema 不匹配:不是合法取值,不得因为文件名像就出现在选项里。
    write(path.join(root, "harness/governance/task-scaffold-draft.json"), JSON.stringify({ schema: "draft/v1" }));
    // 解析失败的邻居文件不拖垮整个读面。
    write(path.join(root, "harness/governance/broken.json"), "{ not json");
    write(path.join(root, "harness/governance/generated/Template-Projections.json"), JSON.stringify({ rows: [] }));
    const overlays = listGovernanceScaffoldOverlays(root);
    assert.deepEqual(overlays.task, ["governance/task-scaffold.json"]);
    assert.deepEqual(overlays.repository, ["governance/nested/repository-scaffold.json"]);
    // 没有 governance 根的仓库读到的是空清单,而不是错误。
    const bare = mkdtempSync(path.join(tmpdir(), "ha-scaffold-discovery-bare-"));
    try {
      assert.deepEqual(listGovernanceScaffoldOverlays(bare), { task: [], repository: [] });
    } finally {
      removeTempRepository(bare);
    }
  } finally {
    removeTempRepository(root);
  }
});

describe("preset-resolver-discovery-shadowing", () => {
  const runPresetAction = (input: Parameters<typeof runProjectedPresetAction>[0]) =>
    runProjectedPresetAction({ ...input, settings: INITIAL_SETTINGS_V1 });
  test("template and script discovery expose builtin content with typed vertical execution", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-discovery-"));
    try {
      const templates = (await runPresetAction({
        rootDir,
        action: { kind: "template-list" },
      })) as Array<{
        templateRef: string;
        slot: string;
        materializeAs: string;
        locales: string[];
      }>;
      assert.equal(templates.length, 30);
      assert.equal(
        templates.find(({ templateRef }) => templateRef === "template://planning/closeout-lightweight@1")?.slot,
        "task.closeout",
      );
      assert.deepEqual(
        templates,
        [...templates].sort((left, right) => left.templateRef.localeCompare(right.templateRef)),
      );
      assert.deepEqual(
        templates.find(({ templateRef }) => templateRef === "template://repository/architecture-manifest@1"),
        {
          templateRef: "template://repository/architecture-manifest@1",
          slot: "repository.architecture.manifest",
          materializeAs: "{{paths.contextRoot}}/architecture/architecture-manifest.json",
          locales: ["en-US"],
        },
      );
      const rendered = (await runPresetAction({
        rootDir,
        action: {
          kind: "template-render",
          templateRef: "template://repository/architecture-manifest@1",
          locale: "zh-CN",
        },
      })) as {
        schema: string;
        source: string;
        templateRef: string;
        locale: string;
        path: string;
        body: string;
        digest: string;
      };
      assert.equal(rendered.schema, "template-render/v1");
      assert.equal(rendered.source, "builtin:software/coding");
      assert.equal(rendered.templateRef, "template://repository/architecture-manifest@1");
      assert.equal(rendered.locale, "en-US");
      assert.equal(rendered.path, "{{paths.contextRoot}}/architecture/architecture-manifest.json");
      assert.match(rendered.body, /"schema": "architecture-manifest\/v1"/u);
      assert.match(rendered.digest, /^sha256:[0-9a-f]{64}$/u);
      const scripts = (await runPresetAction({
        rootDir,
        action: { kind: "script-list" },
      })) as Array<{ id: string; purpose: string; execution: string }>;
      assert.equal(scripts.length, 4);
      assert.deepEqual(
        scripts.map(({ id }) => id),
        [...scripts.map(({ id }) => id)].sort(),
      );
      assert.ok(scripts.every(({ execution }) => execution === "available"));
      const inspected = (await runPresetAction({
        rootDir,
        action: {
          kind: "script-inspect",
          scriptId: "vertical:software-coding:repository-audit",
        },
      })) as {
        schema: string;
        declaration: { command: string; writes: string[] };
        execution: { available: boolean; code: string };
      };
      assert.equal(inspected.schema, "vertical-script-inspection/v1");
      assert.equal(inspected.declaration.command, "scripts/repository-audit.mjs");
      assert.deepEqual(inspected.declaration.writes, []);
      assert.deepEqual(inspected.execution, {
        available: true,
        code: "script_run_available",
        nextAction: "Run ha script run vertical:software-coding:repository-audit [--dry-run].",
      });
      await assert.rejects(
        runPresetAction({
          rootDir,
          action: {
            kind: "script-run",
            scriptId: "vertical:software-coding:repository-audit",
          },
        }),
        (error: unknown) => (error as { code?: string }).code === "unsupported_command",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("user shadow lifecycle dry-runs mutation, blocks invalid content, and reveals bundled on uninstall", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-shadow-lifecycle-")),
      sourceRoot = path.join(rootDir, "source", "standard-task"),
      userRoot = path.join(rootDir, ".harness/presets");
    try {
      writePackage(path.dirname(sourceRoot), "standard-task", {
        version: "3.1.0",
      });
      const validated = (await runPresetAction({
        rootDir,
        action: { kind: "preset-validate", packageSource: sourceRoot },
      })) as {
        schema: string;
        valid: boolean;
        source: string;
        preset?: { id: string; digest: string };
        issues: unknown[];
      };
      assert.equal(validated.schema, "preset-validate-report/v1");
      assert.equal(validated.valid, true);
      assert.equal(validated.source, sourceRoot);
      assert.equal(validated.preset?.id, "standard-task");
      assert.match(validated.preset?.digest ?? "", /^[0-9a-f]{64}$/u);
      assert.deepEqual(validated.issues, []);
      const dryInstall = (await runPresetAction({
        rootDir,
        action: {
          kind: "preset-install",
          packageSource: sourceRoot,
          dryRun: true,
        },
      })) as { mode: string; changed: boolean; presetId: string };
      assert.deepEqual(
        {
          mode: dryInstall.mode,
          changed: dryInstall.changed,
          presetId: dryInstall.presetId,
        },
        { mode: "dry-run", changed: true, presetId: "standard-task" },
      );
      assert.equal(existsSync(userRoot), false);
      await runPresetAction({
        rootDir,
        action: { kind: "preset-install", packageSource: sourceRoot },
      });
      const shadow = (await runPresetAction({
        rootDir,
        action: { kind: "preset-list" },
      })) as Array<{
        id: string;
        layer: string;
        source: string;
        issues: unknown[];
      }>;
      assert.deepEqual(
        shadow.find(({ id }) => id === "standard-task") && {
          layer: shadow.find(({ id }) => id === "standard-task")!.layer,
          source: shadow.find(({ id }) => id === "standard-task")!.source,
          issues: shadow.find(({ id }) => id === "standard-task")!.issues,
        },
        {
          layer: "user",
          source: path.join(userRoot, "preset-objects", validated.preset!.digest),
          issues: [],
        },
      );
      write(path.join(userRoot, "preset-objects", validated.preset!.digest, "preset.json"), "{}");
      const blocked = (await runPresetAction({
        rootDir,
        action: { kind: "preset-list" },
      })) as Array<{
        id: string;
        validity: string;
        errorCode?: string;
        issues: Array<{ code: string }>;
      }>;
      assert.deepEqual(
        blocked.find(({ id }) => id === "standard-task") && {
          validity: blocked.find(({ id }) => id === "standard-task")!.validity,
          errorCode: blocked.find(({ id }) => id === "standard-task")!.errorCode,
          issues: blocked.find(({ id }) => id === "standard-task")!.issues.map(({ code }) => code),
        },
        {
          validity: "blocked",
          errorCode: "shadow_invalid",
          issues: ["shadow_invalid"],
        },
      );
      const audited = (await runPresetAction({
        rootDir,
        action: { kind: "preset-audit" },
      })) as {
        blocked: number;
        issues: Array<{
          presetId: string;
          code: string;
          source: string;
          message: string;
        }>;
      };
      assert.equal(audited.blocked, 1);
      assert.match(
        audited.issues.find(({ presetId }) => presetId === "standard-task")?.message ?? "",
        /preset\.json is missing required field "schema".*bundled standard-task remains blocked/u,
      );
      await assert.rejects(
        runPresetAction({
          rootDir,
          action: { kind: "preset-inspect", presetId: "standard-task" },
        }),
        (error: unknown) => (error as { code?: string }).code === "shadow_invalid",
      );
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: {
            kind: "preset-uninstall",
            presetId: "standard-task",
            dryRun: true,
          },
        }),
        {
          presetId: "standard-task",
          mode: "dry-run",
          active: true,
          removed: false,
        },
      );
      assert.equal(existsSync(path.join(userRoot, "active/standard-task.json")), true);
      assert.deepEqual(
        await runPresetAction({
          rootDir,
          action: { kind: "preset-uninstall", presetId: "standard-task" },
        }),
        { presetId: "standard-task", mode: "apply", active: true, removed: true },
      );
      assert.equal(existsSync(path.join(userRoot, "preset-objects", validated.preset!.digest)), true);
      const revealed = (await runPresetAction({
        rootDir,
        action: { kind: "preset-list" },
      })) as Array<{ id: string; layer: string }>;
      assert.equal(revealed.find(({ id }) => id === "standard-task")?.layer, "bundled");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("profile precedence is explicit action, then projected settings", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-profile-")),
      sourceRoot = path.join(rootDir, "source"),
      profiles = [
        {
          id: "baseline",
          title: "Baseline",
          completionGates: [],
          templateSelections: [],
        },
        {
          id: "relaxed",
          title: "Relaxed",
          completionGates: [],
          templateSelections: [],
        },
      ];
    try {
      writePackage(sourceRoot, "profile-task", {
        profiles,
        defaultProfile: "relaxed",
      });
      installPresetPackage({
        source: path.join(sourceRoot, "profile-task"),
        userRoot: path.join(rootDir, ".harness/presets"),
      });
      let settings = { ...INITIAL_SETTINGS_V1, defaultProfile: "relaxed" };
      const compile = (profileId?: string) =>
        compileRepoTaskPackage({
          rootDir,
          settings,
          taskId: "task-profile",
          action: {
            kind: "task-create",
            title: "Profile",
            presetId: "profile-task",
            ...(profileId ? { profileId } : {}),
          },
        }).snapshot.profile.id;
      assert.equal(compile(), "relaxed");
      settings = INITIAL_SETTINGS_V1;
      assert.equal(compile(), "baseline");
      assert.equal(compile("relaxed"), "relaxed");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("default settings resolve the standard task without hosted CI completion sources", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-ci-gate-"));
    try {
      const compile = (settings: Parameters<typeof compileRepoTaskPackage>[0]["settings"]) =>
        compileRepoTaskPackage({
          rootDir,
          settings,
          taskId: "task-ci-gate",
          action: { kind: "task-create", title: "Witness", presetId: "standard-task" },
        }).snapshot;
      const witnessless = compile(INITIAL_SETTINGS_V1);
      assert.deepEqual(witnessless.profile.completionGateIds, []);
      assert.equal(Object.hasOwn(witnessless.completion.sources, "github-actions"), false);
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("preset-resolver-inheritance-capabilities", () => {
  test("an inherited entrypoint remains bound to the package that declared its script", async () => {
    const fixture = makeFixture();
    try {
      writePackage(fixture.bundledRoot, "script-parent", {
        kind: "process-action",
        entrypoints: {
          run: {
            type: "script",
            intent: "Run parent",
            inputs: [],
            requires: [],
            produces: [],
            sideEffects: [],
            command: "scripts/run.mjs",
          },
        },
      });
      write(path.join(fixture.bundledRoot, "script-parent/scripts/run.mjs"), "export {};\n");
      writePackage(fixture.bundledRoot, "script-child", {
        extends: "script-parent",
      });
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "script-child",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "script-run",
        entrypoint: "run",
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        const parentDigest = decodePresetPackageV3(path.join(fixture.bundledRoot, "script-parent")).packageDigest;
        assert.match(result.snapshot.entrypoints.run!.commandSha256, /^[0-9a-f]{64}$/u);
        assert.equal(result.package?.packageDigest, parentDigest);
        assert.notEqual(result.snapshot.provenance.packageSha256, parentDigest);
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("resolver rejects a package outside the kernel version range", async () => {
    const fixture = makeFixture();
    try {
      writePackage(fixture.bundledRoot, "future", {
        kernelVersionRange: { min: "2.0.0" },
      });
      const result = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
        kernelVersion: "1.0.0",
      }).resolve({
        presetId: "future",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "incompatible_kernel");
    } finally {
      fixture.cleanup();
    }
  });

  test("resolver reports every missing required capability with catalog recovery fields", async () => {
    const fixture = makeFixture();
    try {
      writePackage(fixture.bundledRoot, "needs-provider", {
        capabilityImports: [
          {
            id: "policy:missing-b/v1",
            kind: "command",
            version: "1",
            required: true,
          },
          {
            id: "policy:missing-a/v1",
            kind: "command",
            version: "1",
            required: true,
          },
        ],
      });
      const resolver = createCanonicalPresetResolver({
          bundledRoot: fixture.bundledRoot,
          userRoot: fixture.userRoot,
          assetsRoot: fixture.assetsRoot,
        }),
        result = await resolver.resolve({
          presetId: "needs-provider",
          verticalId: "software/coding",
          locale: "en-US",
          purpose: "inspect",
        }),
        listed = (await resolver.list({ verticalId: "software/coding" })).find(({ id }) => id === "needs-provider");
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "missing_provider");
      assert.deepEqual(listed?.missingProviderIds, ["policy:missing-a/v1", "policy:missing-b/v1"]);
      assert.match(listed?.nextAction ?? "", /provides policy:missing-a\/v1, policy:missing-b\/v1.*ha preset list/iu);
    } finally {
      fixture.cleanup();
    }
  });

  test("entrypoint capability matching is exact and template catalog paths cannot escape assets", async () => {
    const fixture = makeFixture();
    try {
      write(
        path.join(fixture.assetsRoot, "capabilities.json"),
        JSON.stringify({
          schema: "preset-capabilities/v1",
          providers: [{ id: "cap:run/v1", kind: "checker", version: "1" }],
        }),
      );
      writePackage(fixture.bundledRoot, "scripted", {
        kind: "process-action",
        entrypoints: {
          run: {
            type: "script",
            intent: "Run",
            inputs: [],
            requires: [{ id: "cap:run/v1", kind: "command", version: "1" }],
            produces: [],
            sideEffects: [],
            command: "run.mjs",
          },
        },
      });
      write(path.join(fixture.bundledRoot, "scripted/run.mjs"), "export {};\n");
      const mismatched = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "scripted",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "script-run",
        entrypoint: "run",
      });
      assert.equal(mismatched.ok, false);
      if (!mismatched.ok) assert.equal(mismatched.error.code, "missing_provider");
      write(
        path.join(fixture.assetsRoot, "template-catalog.json"),
        JSON.stringify(
          templateCatalog([
            {
              id: "planning/task-plan",
              version: "1",
              documentKind: "task-plan",
              slot: "task.plan",
              materializeAs: "task_plan.md",
              frontmatterSchema: "task-package/v2",
              requiredAnchors: [],
              fallbackLocale: "en-US",
              locales: [{ locale: "en-US", anchors: [], bodyPath: "../escaped.md" }],
            },
          ]),
        ),
      );
      write(path.join(path.dirname(fixture.assetsRoot), "escaped.md"), "# Escaped\n");
      const escaped = await createCanonicalPresetResolver({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
      }).resolve({
        presetId: "standard-task",
        verticalId: "software/coding",
        locale: "en-US",
        purpose: "inspect",
      });
      assert.equal(escaped.ok, false);
      if (!escaped.ok) assert.equal(escaped.error.code, "missing_template");
    } finally {
      fixture.cleanup();
    }
  });

  test("whole-package install publishes only the old or new active pointer", async () => {
    const fixture = makeFixture(),
      sourceOld = path.join(path.dirname(fixture.bundledRoot), "source-old"),
      sourceNew = path.join(path.dirname(fixture.bundledRoot), "source-new");
    try {
      writePackage(sourceOld, "standard-task", { version: "3.1.0" });
      writePackage(sourceNew, "standard-task", { version: "3.2.0" });
      installPresetPackage({
        source: path.join(sourceOld, "standard-task"),
        userRoot: fixture.userRoot,
      });
      const version = async () => {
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
        assert.equal(result.ok, true);
        return result.ok ? result.snapshot.identity.version : "";
      };
      assert.equal(await version(), "3.1.0");
      assert.throws(() =>
        installPresetPackage({
          source: path.join(sourceNew, "standard-task"),
          userRoot: fixture.userRoot,
          killpoint: (point) => {
            if (point === "after-object") throw new Error("kill");
          },
        }),
      );
      assert.equal(await version(), "3.1.0");
      assert.throws(() =>
        installPresetPackage({
          source: path.join(sourceNew, "standard-task"),
          userRoot: fixture.userRoot,
          killpoint: (point) => {
            if (point === "after-pointer") throw new Error("kill");
          },
        }),
      );
      assert.equal(await version(), "3.2.0");
      uninstallPresetPackage({
        presetId: "standard-task",
        userRoot: fixture.userRoot,
      });
      assert.equal(await version(), "3.0.0");
    } finally {
      fixture.cleanup();
    }
  });
});
