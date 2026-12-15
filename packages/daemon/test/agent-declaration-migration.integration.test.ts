// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentDeclarationV1,
  compileAgentRetired,
  type EntityStore,
  sha256Text,
  validateAgentDeclarationV1,
} from "@harness-anything/kernel";
import { listBundledAgentDeclarationIds } from "@harness-anything/preset";
import { closeSqliteEventStoresUnder, makeTaskProjection, openEntityStore } from "@harness-anything/storage";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { migrateAgentDeclarations } from "../src/daemon-host/agent-declaration-migration.ts";
import {
  assertBundledAgentLifecycleOpen,
  readAgentDeclaration,
  readAgentDeclarationResolution,
} from "../src/daemon-host/agent-declaration-resolution.ts";
import { prepareAgentEntityDelete, prepareAgentEntityInstall } from "../src/daemon-host/agent-entities.ts";
import {
  diffAgentDeclarations,
  diffInstructionLines,
  readAgentDiff,
  readAgentHistory,
  readAgentVersion,
  summarizeAgentDeclaration,
} from "../src/daemon-host/agent-version-read.ts";
import { validateAgentHistory, validateAgentVersion } from "../src/daemon-host/protocol/agent-entity-contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { createAgentEntitiesCases, createBundledGenericAgentsCases } from "./agent-declaration-migration.cases.ts";
import { appendLegacyAgentDeclaration, initRepo, install, run } from "./agent-entities.fixtures.ts";

// --- Original host: agent-declaration-migration.integration.test.ts ---
describe("agent-declaration-migration", () => {
  const cli = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));

  const legacyDevin = {
      schema: "agent-declaration/v1",
      id: "de-ml",
      name: "AI4S 蛋白 ML 工程师",
      instructions: "迁移前的旧格式声明。",
      runtime_type: "devin",
      model: "swe2",
    },
    legacyZcode = {
      schema: "agent-declaration/v1",
      id: "legacy-zcode",
      name: "Legacy Zcode",
      instructions: "旧格式，无顶层 model。",
      runtime_type: "zcode",
      permissionMode: "workspace-write",
      role: "worker",
    },
    currentAgent = {
      schema: "agent-declaration/v1",
      id: "current",
      name: "Current",
      instructions: "Already on runtimes.",
      runtimes: [{ type: "zcode", model: "GLM-5.3" }],
    };

  function writeJson(root: string, name: string, value: unknown): string {
    writeFileSync(path.join(root, name), `${JSON.stringify(value, null, 2)}\n`);
    return path.join(root, name);
  }

  function userRootWithInstances(root: string, instances: readonly unknown[]): string {
    writeFileSync(
      path.join(root, "runtime-instances.json"),
      JSON.stringify({ schema: "runtime-instances/v1", instances }),
    );
    return root;
  }

  function cliMigrate(
    args: readonly string[],
    env: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string; receipt: Record<string, unknown> } {
    const result = spawnSync(process.execPath, [cli, "migrate", "agent-declaration", ...args, "--json"], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    assert.ok(result.stdout.trim(), result.stderr);
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      receipt: JSON.parse(result.stdout.trim()) as Record<string, unknown>,
    };
  }

  test("legacy runtime_type and model declarations convert to runtimes, schema-valid, source untouched", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-decl-migration-")),
      source = path.join(root, "agents"),
      destination = path.join(root, "converted"),
      userRoot = userRootWithInstances(mkdirSync(path.join(root, "user"), { recursive: true }), [
        { instanceId: "zcode-main", kindId: "zcode", models: ["GLM-5.3"], enabled: true },
      ]);
    try {
      mkdirSync(source);
      writeJson(source, "de-ml.json", legacyDevin);
      writeJson(source, "legacy-zcode.json", legacyZcode);
      const currentBytes = readFileSync(writeJson(source, "current.json", currentAgent), "utf8");
      const before = readFileSync(path.join(source, "de-ml.json"), "utf8");

      const preview = migrateAgentDeclarations({ source, dryRun: true, userRoot });
      assert.equal(preview.ok, true);
      assert.equal(existsSync(destination), false);
      assert.deepEqual(
        preview.entries.map(({ file, outcome }) => ({ file, outcome })),
        [
          { file: "current.json", outcome: "current" },
          { file: "de-ml.json", outcome: "converted" },
          { file: "legacy-zcode.json", outcome: "converted" },
        ],
      );

      const converted = migrateAgentDeclarations({ source, destination, dryRun: false, userRoot });
      assert.equal(converted.ok, true);
      assert.equal(readFileSync(path.join(source, "de-ml.json"), "utf8"), before);
      const devin = JSON.parse(readFileSync(path.join(destination, "de-ml.json"), "utf8"));
      assert.deepEqual(devin.runtimes, [{ type: "devin", model: "swe2" }]);
      assert.equal(Object.hasOwn(devin, "runtime_type"), false);
      assert.equal(Object.hasOwn(devin, "model"), false);
      assert.equal(devin.permissionMode, undefined);
      const zcode = JSON.parse(readFileSync(path.join(destination, "legacy-zcode.json"), "utf8"));
      assert.deepEqual(zcode.runtimes, [{ type: "zcode" }]);
      assert.equal(zcode.permissionMode, "workspace-write");
      assert.equal(zcode.role, "worker");
      for (const name of ["de-ml.json", "legacy-zcode.json", "current.json"]) {
        const value = JSON.parse(readFileSync(path.join(destination, name), "utf8"));
        assert.deepEqual(validateAgentDeclarationV1(value), [], `${name}: ${JSON.stringify(value)}`);
      }
      assert.equal(readFileSync(path.join(destination, "current.json"), "utf8"), currentBytes);

      const rerun = migrateAgentDeclarations({ source: destination, dryRun: true, userRoot });
      assert.equal(rerun.converted, 0);
      assert.equal(rerun.current, 3);
    } finally {
      removeTempRepository(root);
    }
  });

  test("unavailable runtime kinds surface the install-time issue without failing conversion", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-decl-unavailable-")),
      source = path.join(root, "agents"),
      destination = path.join(root, "converted"),
      userRoot = userRootWithInstances(mkdirSync(path.join(root, "user"), { recursive: true }), [
        { instanceId: "zcode-main", kindId: "zcode", models: ["GLM-5.3"], enabled: true },
        { instanceId: "devin-old", kindId: "devin", models: ["swe2"], enabled: false },
      ]);
    try {
      mkdirSync(source);
      writeJson(source, "de-ml.json", legacyDevin);
      writeJson(source, "de-zcode.json", {
        schema: "agent-declaration/v1",
        id: "de-zcode",
        name: "Zcode Worker",
        instructions: "模型本机未提供。",
        runtime_type: "zcode",
        model: "GLM-5.9-unheard",
      });
      writeJson(source, "de-zcode-ok.json", {
        schema: "agent-declaration/v1",
        id: "de-zcode-ok",
        name: "Zcode OK",
        instructions: "模型本机已提供。",
        runtime_type: "zcode",
        model: "GLM-5.3",
      });

      const converted = migrateAgentDeclarations({ source, destination, dryRun: false, userRoot });
      assert.equal(converted.ok, true);
      assert.equal(converted.runtimeAvailability, "checked");
      assert.deepEqual(
        converted.runtimeIssues.map(({ id, code }) => ({ id, code })),
        [
          { id: "de-ml", code: "agent_runtime_type_unavailable" },
          { id: "de-zcode", code: "agent_model_unavailable" },
        ],
      );
      for (const issue of converted.runtimeIssues) assert.match(issue.message, /ha runtime instance list/u);
      assert.equal(existsSync(path.join(destination, "de-ml.json")), true);

      const unknown = migrateAgentDeclarations({
        source,
        dryRun: true,
        userRoot: path.join(root, "no-instances-here"),
      });
      assert.equal(unknown.ok, true);
      assert.equal(unknown.runtimeAvailability, "unknown");
      assert.deepEqual(unknown.runtimeIssues, []);
    } finally {
      removeTempRepository(root);
    }
  });

  test("unconvertible files are rejected per file without aborting the batch", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-decl-rejected-")),
      source = path.join(root, "agents"),
      destination = path.join(root, "converted"),
      userRoot = userRootWithInstances(mkdirSync(path.join(root, "user"), { recursive: true }), [
        { instanceId: "zcode-main", kindId: "zcode", models: ["GLM-5.3"], enabled: true },
      ]);
    try {
      mkdirSync(source);
      writeJson(source, "good.json", legacyZcode);
      writeJson(source, "fallback.json", {
        schema: "agent-declaration/v1",
        id: "with-fallback",
        name: "With Fallback",
        instructions: "退役字段必须显式处置。",
        runtime_type: "zcode",
        fallback: { providerPriority: ["codex"], backoff: { baseMs: 100, maxMs: 1000 } },
      });
      writeJson(source, "ambiguous.json", {
        schema: "agent-declaration/v1",
        id: "ambiguous",
        name: "Ambiguous",
        instructions: "两种形状同时出现。",
        runtime_type: "zcode",
        runtimes: [{ type: "zcode" }],
      });
      writeJson(source, "orphan-model.json", {
        schema: "agent-declaration/v1",
        id: "orphan-model",
        name: "Orphan Model",
        instructions: "有 model 无 runtime_type。",
        model: "GLM-5.3",
      });
      writeJson(source, "squad.json", {
        schema: "squad-declaration/v1",
        id: "core-squad",
        name: "Core Squad",
        leader: "good",
        workers: ["good"],
        leaderTurnBudget: 8,
        roster: "# roster",
      });
      writeFileSync(path.join(source, "garbage.json"), "{ not json");

      const converted = migrateAgentDeclarations({ source, destination, dryRun: false, userRoot });
      assert.equal(converted.ok, false);
      assert.equal(converted.converted, 1);
      assert.equal(converted.rejected, 5);
      const rejected = Object.fromEntries(
        converted.entries.filter(({ outcome }) => outcome === "rejected").map(({ file, issues }) => [file, issues]),
      );
      assert.match(rejected["fallback.json"]!.join("\n"), /fallback/u);
      assert.match(rejected["ambiguous.json"]!.join("\n"), /runtimes/u);
      assert.match(rejected["orphan-model.json"]!.join("\n"), /runtime_type/u);
      assert.match(rejected["squad.json"]!.join("\n"), /agent-declaration\/v1/u);
      assert.match(rejected["garbage.json"]!.join("\n"), /not valid JSON/u);
      assert.equal(existsSync(path.join(destination, "good.json")), true);
      assert.equal(existsSync(path.join(destination, "fallback.json")), false);
    } finally {
      removeTempRepository(root);
    }
  });

  test("converted declarations validate, install, and list as valid through the production path", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-decl-e2e-")),
      source = path.join(root, "agents"),
      destination = path.join(root, "converted"),
      userRoot = userRootWithInstances(mkdirSync(path.join(root, "user"), { recursive: true }), [
        { instanceId: "zcode-main", kindId: "zcode", models: ["GLM-5.3"], enabled: true },
      ]),
      instances = [{ instanceId: "zcode-main", kindId: "zcode", models: ["GLM-5.3"], enabled: true }];
    try {
      mkdirSync(source);
      writeJson(source, "de-ml.json", legacyDevin);
      writeJson(source, "legacy-zcode.json", legacyZcode);
      migrateAgentDeclarations({ source, destination, dryRun: false, userRoot });

      const packageDir = path.join(root, "package");
      mkdirSync(packageDir);
      writeFileSync(
        path.join(packageDir, "agent.json"),
        readFileSync(path.join(destination, "legacy-zcode.json"), "utf8"),
      );
      assert.equal(
        (
          run({ rootDir: root, kind: "agent-validate", packageSource: packageDir, runtimeInstances: instances }) as {
            valid: boolean;
          }
        ).valid,
        true,
      );
      await install({ rootDir: root, kind: "agent-install", packageSource: packageDir, runtimeInstances: instances });
      assert.deepEqual(
        (
          run({ rootDir: root, kind: "agent-list", runtimeInstances: instances }) as {
            agents: Array<{ id: string; runtimes: readonly { type: string }[] }>;
          }
        ).agents.map(({ id, runtimes }) => ({ id, runtimes })),
        [{ id: "legacy-zcode", runtimes: [{ type: "zcode" }] }],
      );

      const devinPackage = path.join(root, "devin-package");
      mkdirSync(devinPackage);
      writeFileSync(path.join(devinPackage, "agent.json"), readFileSync(path.join(destination, "de-ml.json"), "utf8"));
      const devinReport = run({
        rootDir: root,
        kind: "agent-validate",
        packageSource: devinPackage,
        runtimeInstances: instances,
      }) as { valid: boolean; issues: readonly { code: string }[] };
      assert.equal(devinReport.valid, false);
      assert.equal(devinReport.issues[0]?.code, "agent_runtime_type_unavailable");
    } finally {
      removeTempRepository(root);
    }
  });

  test("the CLI routes migrate agent-declaration through the offline daemon bin", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-decl-cli-")),
      userRoot = mkdirSync(path.join(root, "user"), { recursive: true });
    try {
      const file = writeJson(root, "de-ml.json", legacyDevin);
      const preview = cliMigrate(["--source", file, "--mode", "dry-run"], { HARNESS_DAEMON_USER_ROOT: userRoot });
      assert.equal(preview.status, 0, preview.stderr);
      assert.equal(preview.receipt.schema, "agent-declaration-migration-receipt/v1");
      assert.equal(preview.receipt.kind, "declaration");
      assert.equal(preview.receipt.ok, true);

      const destination = path.join(root, "converted.json");
      const converted = cliMigrate(["--source", file, "--mode", "convert", "--destination", destination], {
        HARNESS_DAEMON_USER_ROOT: userRoot,
      });
      assert.equal(converted.status, 0, converted.stderr);
      assert.deepEqual((JSON.parse(readFileSync(destination, "utf8")) as { runtimes: unknown }).runtimes, [
        { type: "devin", model: "swe2" },
      ]);
      assert.match(String(converted.receipt.next), /ha agent install/u);

      const missingDestination = cliMigrate(["--source", file, "--mode", "convert"], {
        HARNESS_DAEMON_USER_ROOT: userRoot,
      });
      assert.equal(missingDestination.status, 1);
      assert.match(String(missingDestination.receipt.hint), /--destination/u);
    } finally {
      removeTempRepository(root);
    }
  });

  describe("agent-declaration-resolution-lifecycle", () => {
    test("repeated schedule agent resolution keeps SQLite ledger handles bounded", async (t) => {
      if (!existsSync("/proc/self/fd")) {
        t.skip("requires Linux /proc/self/fd for SQLite file-descriptor counting");
        return;
      }
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-resolution-lifecycle-"));
      try {
        await install({
          rootDir,
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "scheduled-reviewer",
            name: "Scheduled reviewer",
            instructions: "Review precisely.",
            runtimes: [{ type: "codex" }],
          },
        });
        closeSqliteEventStoresUnder(rootDir);
        const before = readdirSync("/proc/self/fd").length;
        for (let index = 0; index < 50; index += 1) {
          assert.equal(
            readAgentDeclarationResolution({ rootDir, agentId: "scheduled-reviewer" })?.declaration.id,
            "scheduled-reviewer",
          );
        }
        const openedDescriptors = readdirSync("/proc/self/fd").length - before;
        assert.ok(
          openedDescriptors <= 2,
          `50 schedule eligibility reads opened ${openedDescriptors} SQLite file descriptors`,
        );
      } finally {
        closeSqliteEventStoresUnder(rootDir);
        removeTempRepository(rootDir);
      }
    });
  });

  describe("agent-declaration-resolution", () => {
    const installed: AgentDeclarationV1 = {
      schema: "agent-declaration/v1",
      id: "closeout-reviewer",
      name: "Repository reviewer",
      instructions: "Review precisely.",
      runtimes: [{ type: "codex", model: "review-model" }],
      role: "worker",
    };

    function entityStore(declaration: AgentDeclarationV1 | null): EntityStore {
      return {
        upsert: () => {
          throw new Error("unused");
        },
        get: <T>() =>
          declaration
            ? ({
                kind: "agent",
                id: declaration.id,
                value: declaration as T,
                documentPath: "harness/agents/closeout-reviewer.json",
                documentSha256: "fixture",
                workspaceRevision: 1,
              } as const)
            : null,
        list: () => [],
      };
    }

    test("installed Agent declarations shadow the bundled product declaration", () => {
      const bundled = readAgentDeclarationResolution({
        rootDir: "/unused",
        agentId: "closeout-reviewer",
        entityStore: entityStore(null),
        verticalId: "software/coding",
      });
      assert.ok(bundled);
      assert.equal(bundled.layer, "bundled");
      assert.deepEqual(bundled.declaration.runtimes, []);

      const resolved = readAgentDeclarationResolution({
        rootDir: "/unused",
        agentId: "closeout-reviewer",
        entityStore: entityStore(installed),
        verticalId: "software/coding",
      });
      assert.ok(resolved);
      assert.equal(resolved.layer, "installed");
      assert.equal(resolved.declaration.name, "Repository reviewer");
      assert.deepEqual(
        readAgentDeclaration({
          rootDir: "/unused",
          agentId: "closeout-reviewer",
          entityStore: entityStore(installed),
          verticalId: "software/coding",
        }).runtimes,
        [{ type: "codex", model: "review-model" }],
      );
    });

    test("unknown and invalid Agent ids resolve as absent", () => {
      assert.equal(
        readAgentDeclarationResolution({
          rootDir: "/unused",
          agentId: "not-bundled",
          entityStore: entityStore(null),
          verticalId: "software/coding",
        }),
        null,
      );
      assert.equal(
        readAgentDeclarationResolution({
          rootDir: "/unused",
          agentId: "../invalid",
          entityStore: entityStore(null),
          verticalId: "software/coding",
        }),
        null,
      );
      // Omitting verticalId never silently falls back to software/coding bundled agents.
      assert.equal(
        readAgentDeclarationResolution({
          rootDir: "/unused",
          agentId: "closeout-reviewer",
          entityStore: entityStore(null),
        }),
        null,
      );
    });

    test("an installed declaration the current schema rejects resolves as an actionable reinstall error", () => {
      const invalidStore = {
        upsert: () => {
          throw new Error("unused");
        },
        // The entity store throws exactly this for a stored declaration the schema rejects.
        get: () => {
          throw Object.assign(
            new Error(
              'agent declaration is missing required field "runtimes".; agent declaration field "runtime_type" is unknown; remove it.',
            ),
            { code: "invalid_entity_contract" },
          );
        },
        list: () => [],
      } as unknown as EntityStore;
      assert.throws(
        () => readAgentDeclaration({ rootDir: "/unused", agentId: "legacy-worker", entityStore: invalidStore }),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "agent_declaration_invalid");
          assert.match(
            String((error as Error).message),
            /ha agent install --source harness\/agents\/legacy-worker\.json/u,
          );
          return true;
        },
      );
      assert.throws(
        () =>
          readAgentDeclarationResolution({ rootDir: "/unused", agentId: "legacy-worker", entityStore: invalidStore }),
        (error: unknown) => (error as { code?: string }).code === "agent_declaration_invalid",
      );
    });

    test("bundled agent resolution scopes by verticalId for office/collab while preserving software/coding defaults", () => {
      const empty = entityStore(null);
      for (const role of ["coordinator", "contributor", "reviewer", "closeout-reviewer"] as const) {
        const office = readAgentDeclarationResolution({
          rootDir: "/unused",
          agentId: role,
          entityStore: empty,
          verticalId: "office/collab",
        });
        assert.ok(office, role);
        assert.equal(office.layer, "bundled");
        assert.equal(office.declaration.id, role);
        assert.throws(() => assertBundledAgentLifecycleOpen(role), { code: "agent_system_builtin" });
      }
      assert.equal(
        readAgentDeclarationResolution({
          rootDir: "/unused",
          agentId: "coordinator",
          entityStore: empty,
          verticalId: "software/coding",
        }),
        null,
      );
      // HA09-9: repo-wide retire/delete lifecycle guard protects system-bundled roles across all built-in verticals
      for (const builtinId of ["worker", "reviewer", "closeout-reviewer", "coordinator", "contributor"] as const) {
        assert.throws(() => assertBundledAgentLifecycleOpen(builtinId), { code: "agent_system_builtin" });
      }
      assert.doesNotThrow(() => assertBundledAgentLifecycleOpen("custom-installed-agent"));

      // Same-name reviewer & closeout-reviewer resolve deterministically per vertical
      const codingReviewer = readAgentDeclaration({
        rootDir: "/unused",
        agentId: "reviewer",
        entityStore: empty,
        verticalId: "software/coding",
      });
      const officeReviewer = readAgentDeclaration({
        rootDir: "/unused",
        agentId: "reviewer",
        entityStore: empty,
        verticalId: "office/collab",
      });
      assert.notEqual(codingReviewer.instructions, officeReviewer.instructions);
      assert.match(officeReviewer.instructions, /deliverable or handoff package/u);

      const codingCloseout = readAgentDeclaration({
        rootDir: "/unused",
        agentId: "closeout-reviewer",
        entityStore: empty,
        verticalId: "software/coding",
      });
      const officeCloseout = readAgentDeclaration({
        rootDir: "/unused",
        agentId: "closeout-reviewer",
        entityStore: empty,
        verticalId: "office/collab",
      });
      assert.notEqual(codingCloseout.instructions, officeCloseout.instructions);
      assert.match(officeCloseout.instructions, /collaboration task execution/u);

      // dec_42EB7B8F636C12381A447E52A3/CH1: unknown/non-builtin verticals never fall back to software/coding agents
      const customUnknown = readAgentDeclarationResolution({
        rootDir: "/unused",
        agentId: "closeout-reviewer",
        entityStore: empty,
        verticalId: "science/experiment",
      });
      assert.equal(customUnknown, null);
      assert.deepEqual(listBundledAgentDeclarationIds("science/experiment", "/unused"), []);
    });

    test("dec_42EB7B8F636C12381A447E52A3/CH1: local vertical agents resolve directly, shadowed builtin without agents/ falls back to its own builtin agents, and installed overrides win", () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-local-office-agents-")),
        pureBuiltinRoot = mkdtempSync(path.join(tmpdir(), "ha-builtin-office-agents-")),
        empty = entityStore(null);
      try {
        const localOfficeDir = path.join(rootDir, "verticals", "legacy-office");
        mkdirSync(localOfficeDir, { recursive: true });
        writeFileSync(path.join(localOfficeDir, "vertical.json"), JSON.stringify({ id: "office/collab" }));

        const builtinOfficeReviewer = readAgentDeclaration({
          rootDir: pureBuiltinRoot,
          agentId: "reviewer",
          entityStore: empty,
          verticalId: "office/collab",
        });

        // Without a local agents/ directory, local shadow of office/collab falls back to builtin office/collab agents (never software/coding)
        assert.equal(
          readAgentDeclaration({ rootDir, agentId: "reviewer", entityStore: empty, verticalId: "office/collab" })
            .instructions,
          builtinOfficeReviewer.instructions,
        );
        assert.equal(
          readAgentDeclarationResolution({
            rootDir,
            agentId: "worker",
            entityStore: empty,
            verticalId: "office/collab",
          }),
          null,
        );
        // dec_4276A0CEACD4D402F122295925/CH1 adds bundled chronicler for living dossiers
        assert.deepEqual(listBundledAgentDeclarationIds("office/collab", rootDir), [
          "chronicler",
          "closeout-reviewer",
          "contributor",
          "coordinator",
          "reviewer",
        ]);
        assert.throws(() => assertBundledAgentLifecycleOpen("worker", rootDir), {
          code: "agent_system_builtin",
        });
        assert.throws(() => assertBundledAgentLifecycleOpen("contributor", rootDir), {
          code: "agent_system_builtin",
        });

        // When local vertical provides agents/*.json, those local roles resolve directly without falling back to software/coding
        const localAgentsDir = path.join(localOfficeDir, "agents");
        mkdirSync(localAgentsDir, { recursive: true });
        writeFileSync(
          path.join(localAgentsDir, "reviewer.json"),
          JSON.stringify({
            schema: "agent-declaration/v1",
            id: "reviewer",
            name: "Local Office Reviewer",
            role: "reviewer",
            instructions: "Apply local office custom checklist.",
            runtimes: [],
            skills: [],
          }),
        );
        writeFileSync(
          path.join(localAgentsDir, "analyst.json"),
          JSON.stringify({
            schema: "agent-declaration/v1",
            id: "analyst",
            name: "Local Office Analyst",
            role: "worker",
            instructions: "Synthesize local office brief.",
            runtimes: [],
            skills: [],
          }),
        );

        const reviewerWithLocalFile = readAgentDeclarationResolution({
          rootDir,
          agentId: "reviewer",
          entityStore: empty,
          verticalId: "office/collab",
        });
        assert.ok(reviewerWithLocalFile);
        assert.equal(reviewerWithLocalFile.layer, "bundled");
        assert.equal(reviewerWithLocalFile.declaration.instructions, "Apply local office custom checklist.");
        const analystResolution = readAgentDeclarationResolution({
          rootDir,
          agentId: "analyst",
          entityStore: empty,
          verticalId: "office/collab",
        });
        assert.ok(analystResolution);
        assert.equal(analystResolution.layer, "bundled");
        assert.equal(analystResolution.declaration.instructions, "Synthesize local office brief.");
        // Local-only agent is not a system-bundled builtin shipped with Harness
        assert.doesNotThrow(() => assertBundledAgentLifecycleOpen("analyst", rootDir));
        assert.equal(
          readAgentDeclarationResolution({
            rootDir,
            agentId: "worker",
            entityStore: empty,
            verticalId: "office/collab",
          }),
          null,
        );
        assert.deepEqual(listBundledAgentDeclarationIds("office/collab", rootDir), ["analyst", "reviewer"]);

        // Pure custom vertical (non-builtin) resolves its own verticals/<dir>/agents/*.json and never falls back to software/coding
        const customAuditDir = path.join(rootDir, "verticals", "finance-audit");
        mkdirSync(path.join(customAuditDir, "agents"), { recursive: true });
        writeFileSync(path.join(customAuditDir, "vertical.json"), JSON.stringify({ id: "finance/audit" }));
        writeFileSync(
          path.join(customAuditDir, "agents", "auditor.json"),
          JSON.stringify({
            schema: "agent-declaration/v1",
            id: "auditor",
            name: "Finance Auditor",
            role: "worker",
            instructions: "Audit financial controls and record findings.",
            runtimes: [],
            skills: [],
          }),
        );
        assert.deepEqual(listBundledAgentDeclarationIds("finance/audit", rootDir), ["auditor"]);
        const auditor = readAgentDeclarationResolution({
          rootDir,
          agentId: "auditor",
          entityStore: empty,
          verticalId: "finance/audit",
        });
        assert.equal(auditor?.declaration.name, "Finance Auditor");
        assert.equal(
          readAgentDeclarationResolution({
            rootDir,
            agentId: "worker",
            entityStore: empty,
            verticalId: "finance/audit",
          }),
          null,
        );

        // Installed canonical Agent entities still shadow the bundled/local-vertical layer cleanly
        const installedReviewer: AgentDeclarationV1 = {
          schema: "agent-declaration/v1",
          id: "reviewer",
          name: "Installed Canonical Reviewer",
          role: "reviewer",
          instructions: "Canonical installed reviewer instructions.",
          runtimes: [{ type: "codex", model: "review-model" }],
        };
        const installedResolution = readAgentDeclarationResolution({
          rootDir,
          agentId: "reviewer",
          entityStore: entityStore(installedReviewer),
          verticalId: "office/collab",
        });
        assert.ok(installedResolution);
        assert.equal(installedResolution.layer, "installed");
        assert.equal(installedResolution.declaration.instructions, installedReviewer.instructions);

        // Pure built-in office/collab (no local vertical override) continues selecting bundled office agents
        const pureOfficeReviewer = readAgentDeclarationResolution({
          rootDir: pureBuiltinRoot,
          agentId: "reviewer",
          entityStore: empty,
          verticalId: "office/collab",
        });
        assert.ok(pureOfficeReviewer);
        assert.equal(pureOfficeReviewer.layer, "bundled");
        assert.match(pureOfficeReviewer.declaration.instructions, /deliverable or handoff package/u);
        // dec_4276A0CEACD4D402F122295925/CH1 adds bundled chronicler for living dossiers
        assert.deepEqual(listBundledAgentDeclarationIds("office/collab", pureBuiltinRoot), [
          "chronicler",
          "closeout-reviewer",
          "contributor",
          "coordinator",
          "reviewer",
        ]);
      } finally {
        removeTempRepository(rootDir);
        removeTempRepository(pureBuiltinRoot);
      }
    });

    test("HA09-10: already-retired custom agent colliding with a newly shipped bundled id can be deleted or reinstalled while active overrides and ordinary retired agents stay guarded", () => {
      const retiredCollision = {
        schema: "agent-declaration/v1" as const,
        id: "contributor",
        name: "Pre-upgrade custom contributor",
        role: "worker" as const,
        instructions: "Legacy custom contributor instructions.",
        runtimes: [{ type: "codex" as const, model: "legacy-model" }],
        lifecycleState: "retired" as const,
        retirement: { retiredAt: "2026-10-01T00:00:00.000Z", reason: "Retired before office/collab shipped" },
      };
      const activeCollision: AgentDeclarationV1 = {
        schema: "agent-declaration/v1",
        id: "contributor",
        name: "Active contributor override",
        role: "worker",
        instructions: "Active override instructions.",
        runtimes: [{ type: "codex", model: "active-model" }],
      };
      const retiredOrdinary = {
        schema: "agent-declaration/v1" as const,
        id: "retired-custom-only",
        name: "Retired ordinary custom agent",
        role: "worker" as const,
        instructions: "Retired ordinary custom instructions.",
        runtimes: [{ type: "codex" as const, model: "legacy-model" }],
        lifecycleState: "retired" as const,
        retirement: { retiredAt: "2026-10-01T00:00:00.000Z", reason: "Retired ordinary custom agent" },
      };
      const makeStore = (record: Record<string, unknown> | null): EntityStore => ({
        upsert: () => {
          throw new Error("unused");
        },
        get: <T>() =>
          record
            ? ({
                kind: "agent",
                id: String(record.id),
                value: record as T,
                documentPath: `harness/agents/${String(record.id)}.json`,
                documentSha256: "sha-retired-collision",
                workspaceRevision: 10,
              } as const)
            : null,
        list: () => [],
      });
      const emptyProjection = {
        countRuntimeDispatchesByAgent: () => 0,
        listEntities: () => [],
        readRelationQuery: () => ({ rows: [] }),
      } as never;

      // 1. Deleting an already-retired custom collision passes the builtin guard and prepares deletion.
      const preparedDelete = prepareAgentEntityDelete({
        rootDir: "/unused",
        action: {
          kind: "agent-delete",
          agentId: "contributor",
          expectedVersion: 10,
          reason: "Clear retired pre-upgrade collision so bundled office/collab contributor is usable",
        },
        entityStore: makeStore(retiredCollision),
        projection: emptyProjection,
      });
      assert.deepEqual(preparedDelete, { entityId: "contributor", baseBlobSha256: "sha-retired-collision" });

      // 2. Reinstalling/updating an already-retired custom collision prepares an active overriding declaration.
      const preparedReinstall = prepareAgentEntityInstall({
        rootDir: "/unused",
        action: {
          kind: "agent-install",
          declaration: activeCollision,
          expectedVersion: 10,
        },
        entityStore: makeStore(retiredCollision),
      });
      assert.equal(preparedReinstall.declaration.id, "contributor");
      assert.equal(preparedReinstall.declaration.name, "Active contributor override");

      // 3. Partial agentId update on an already-retired custom collision strips retired metadata and succeeds.
      const preparedPatch = prepareAgentEntityInstall({
        rootDir: "/unused",
        action: {
          kind: "agent-install",
          agentId: "contributor",
          mcpPolicy: "disabled",
          expectedVersion: 10,
        },
        entityStore: makeStore(retiredCollision),
      });
      assert.equal(preparedPatch.declaration.mcpPolicy, "disabled");
      assert.equal("lifecycleState" in preparedPatch.declaration, false);

      // 4. Active override of a bundled id is STILL protected from deletion (HA09-9 preserved).
      assert.throws(
        () =>
          prepareAgentEntityDelete({
            rootDir: "/unused",
            action: { kind: "agent-delete", agentId: "contributor", expectedVersion: 10, reason: "attempt delete" },
            entityStore: makeStore(activeCollision),
            projection: emptyProjection,
          }),
        { code: "agent_system_builtin" },
      );

      // 5. Ordinary non-bundled retired custom agent is STILL blocked from reinstallation.
      assert.throws(
        () =>
          prepareAgentEntityInstall({
            rootDir: "/unused",
            action: {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: "retired-custom-only",
                name: "Revive attempt",
                role: "worker",
                instructions: "Must remain blocked.",
                runtimes: [{ type: "codex", model: "active-model" }],
              },
              expectedVersion: 10,
            },
            entityStore: makeStore(retiredOrdinary),
          }),
        { code: "agent_retired" },
      );
    });
  });

  describe("agent-version-read", () => {
    /**
     * The ledger is already the version history. These tests pin the three things the read surface is
     * responsible for: it reports every upsert as a version with the body digest the content object
     * really holds, it reports the declaration revision (never the retire-advanced projection row
     * revision), and a diff of two revisions states the real field changes.
     */

    const declaration = (instructions: string, extra: Record<string, unknown> = {}) => ({
        schema: "agent-declaration/v1",
        id: "versioned",
        name: "Versioned",
        instructions,
        runtimes: [{ type: "codex" }],
        ...extra,
      }),
      actor = { principal: { personId: "person-version" }, executor: null };

    interface Fixture {
      readonly rootDir: string;
      readonly revisions: readonly number[];
      readonly projection: ReturnType<typeof makeTaskProjection>;
      readonly store: ReturnType<typeof makeSqliteTaskEventStore>;
    }

    /** Writes declarations through the real install preparation, so the stored bodies are what the
     *  daemon would publish: JSON.stringify(declaration, null, 2) + "\n". */
    function fixture(bodies: readonly Record<string, unknown>[]): Fixture {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-version-"));
      initRepo(rootDir);
      const store = makeSqliteTaskEventStore({ repoId: "agent-entities", rootDir, generation: 3 }),
        revisions: number[] = [];
      for (const [index, body] of bodies.entries()) {
        const prepared = prepareAgentEntityInstall({
            rootDir,
            action: { kind: "agent-install", declaration: body },
            entityStore: openEntityStore(rootDir),
          }),
          revision = (store.readHead()?.revision ?? 0) + 1;
        store.append(
          openEntityStore(rootDir).upsert({
            entityKind: "agent",
            entity: prepared.declaration,
            eventId: `event-${index}`,
            opId: `op-${index}`,
            workspaceRevision: revision,
            actor,
            source: "local",
            occurredAt: `2026-10-26T00:00:0${index}.000Z`,
          }),
        );
        revisions.push(revision);
      }
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.catchUp();
      return { rootDir, revisions, projection, store };
    }

    function ports(f: Fixture) {
      return { projection: f.projection, store: f.store };
    }

    /** Windows reports a still-open SQLite handle on the directory as EPERM instead of ignoring it. */
    function dispose(f: Fixture): void {
      f.projection.close();
      closeSqliteEventStoresUnder(f.rootDir);
      removeTempRepository(f.rootDir);
    }

    test("history lists every version newest-first with the body digest the content object holds", () => {
      const f = fixture([declaration("first body"), declaration("second body"), declaration("third body")]);
      try {
        const history = readAgentHistory(ports(f), { agentId: "versioned" });
        assert.equal(history.schema, "agent-history/v1");
        assert.deepEqual(
          history.versions.map((row) => row.revision),
          [...f.revisions].reverse(),
          "newest first",
        );
        assert.equal(history.revision, f.revisions.at(-1), "the live declaration revision");
        assert.equal(history.hasMore, false);
        assert.equal(history.nextCursor, null);
        assert.deepEqual(
          history.versions.map((row) => row.current),
          [true, false, false],
          "exactly one current version, and it is first",
        );
        // The claim digest is not decoration: it must be the digest of the bytes the read returns.
        for (const row of history.versions) {
          const bytes = f.store.readContentBlob(row.sha256);
          assert.ok(bytes, `content object ${row.sha256} must be retained`);
          assert.equal(sha256Text(new TextDecoder().decode(bytes)), row.sha256);
          assert.equal(row.size, bytes.byteLength);
        }
        assert.deepEqual(
          history.versions.map((row) => row.summary),
          [
            "instructions 10 B · 0 skills · 1 runtime",
            "instructions 11 B · 0 skills · 1 runtime",
            "instructions 10 B · 0 skills · 1 runtime",
          ],
        );
        assert.deepEqual(validateAgentHistory(history), []);
        assert.doesNotThrow(() => parseDaemonReadResult("repo.agent.history.read", history));
      } finally {
        dispose(f);
      }
    });

    test("history paging crosses the last page and then reports no more rows", () => {
      const f = fixture([declaration("v1"), declaration("v2"), declaration("v3")]);
      try {
        const seen: number[] = [];
        let cursor: string | undefined,
          pages = 0;
        // Terminate on the reader's own signal (`hasMore`), never on a non-null cursor.
        for (;;) {
          const page = readAgentHistory(ports(f), {
            agentId: "versioned",
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          });
          pages += 1;
          seen.push(...page.versions.map((row) => row.revision));
          if (!page.hasMore) {
            assert.equal(page.nextCursor, null);
            break;
          }
          assert.ok(page.nextCursor, "a page with hasMore must name its next boundary");
          cursor = page.nextCursor;
          assert.ok(pages < 10, "paging must terminate");
        }
        assert.deepEqual(seen, [...f.revisions].reverse(), "every version once, newest first");
        // The page past the end is the empty page, not a repeat of the last one.
        const exhausted = readAgentHistory(ports(f), {
          agentId: "versioned",
          limit: 2,
          cursor: String(f.revisions[0]),
        });
        assert.deepEqual(exhausted.versions, []);
        assert.equal(exhausted.hasMore, false);
      } finally {
        dispose(f);
      }
    });

    test("--no-summary reads no body: history still answers from the claim alone", () => {
      const f = fixture([declaration("v1"), declaration("v2")]);
      try {
        const history = readAgentHistory(ports(f), { agentId: "versioned", summaries: false });
        assert.deepEqual(
          history.versions.map((row) => row.summary),
          [null, null],
        );
        assert.deepEqual(validateAgentHistory(history), []);
      } finally {
        dispose(f);
      }
    });

    test("a missing agent is agent_not_found, not an empty history", () => {
      const f = fixture([declaration("v1")]);
      try {
        assert.throws(
          () => readAgentHistory(ports(f), { agentId: "absent" }),
          (error: Error & { readonly code?: string }) => error.code === "agent_not_found",
        );
      } finally {
        dispose(f);
      }
    });

    test("a stored declaration this cut cannot interpret is unavailable, not missing", () => {
      // A migration-window declaration (pre-runtimes shape) keeps its row as `unknown` freshness rather
      // than failing the rebuild. The row exists, so "not an installed agent" would name the wrong
      // problem and send the caller to install a different agent; the honest answer is that this
      // agent's versions cannot be read until it is reinstalled.
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-version-degraded-"));
      let projection: ReturnType<typeof makeTaskProjection> | undefined;
      try {
        appendLegacyAgentDeclaration(rootDir);
        const store = makeSqliteTaskEventStore({ repoId: "agent-entities", rootDir, generation: 3 });
        projection = makeTaskProjection({ rootDir, eventStore: store });
        projection.catchUp();
        assert.equal(projection.getEntity("agent", "legacy-worker")?.freshness, "unknown", "fixture sanity");
        for (const read of [
          () => readAgentHistory({ projection: projection!, store }, { agentId: "legacy-worker" }),
          () => readAgentVersion({ projection: projection!, store }, { agentId: "legacy-worker", revision: 1 }),
        ])
          assert.throws(read, (error: Error & { readonly code?: string }) => {
            assert.equal(error.code, "agent_version_unavailable");
            assert.match(error.message, /cannot interpret/u);
            assert.doesNotMatch(error.message, /not an installed agent/u);
            return true;
          });
      } finally {
        projection?.close();
        closeSqliteEventStoresUnder(rootDir);
        removeTempRepository(rootDir);
      }
    });

    test("retiring an agent does not add a version and does not move the revision", () => {
      const f = fixture([declaration("v1"), declaration("v2")]);
      try {
        const before = readAgentHistory(ports(f), { agentId: "versioned" }),
          live = before.revision;
        // Retire through the kernel's own compiler: agent_retired advances the projection row's
        // workspaceRevision but is not a declaration version.
        const revision = (f.store.readHead()?.revision ?? 0) + 1;
        f.store.append(
          compileAgentRetired({
            entityId: "versioned",
            priorVersion: live,
            retiredAt: "2026-10-26T00:00:09.000Z",
            reason: "superseded",
            eventId: "event-retire",
            opId: "op-retire",
            workspaceRevision: revision,
            actor,
            source: "local",
            occurredAt: "2026-10-26T00:00:09.000Z",
          }),
        );
        const after = makeTaskProjection({ rootDir: f.rootDir, eventStore: f.store });
        after.catchUp();
        const projectionRow = after.getEntity("agent", "versioned");
        assert.ok(projectionRow, "the retired row stays readable");
        const history = readAgentHistory(ports({ ...f, projection: after }), { agentId: "versioned" });
        assert.equal(history.revision, live, "the declaration revision is unchanged by retirement");
        assert.deepEqual(
          history.versions.map((row) => row.revision),
          [...f.revisions].reverse(),
          "retirement is not a version",
        );
        assert.equal(
          history.versions.some((row) => row.revision === revision),
          false,
          "the agent_retired event revision must not appear as a version",
        );
        assert.ok(
          projectionRow.workspaceRevision > live,
          "fixture sanity: the projection row revision did advance, so the read would fail if it used it",
        );
      } finally {
        dispose(f);
      }
    });

    test("one version read returns the retained body and its difference to the live declaration", () => {
      const f = fixture([declaration("v1 body"), declaration("v2 body"), declaration("v3 body")]);
      try {
        const read = readAgentVersion(ports(f), { agentId: "versioned", revision: f.revisions[0]! });
        assert.equal(read.schema, "agent-version/v1");
        assert.equal(read.version.revision, f.revisions[0]);
        assert.equal(read.version.current, false);
        assert.equal(read.current.revision, f.revisions.at(-1));
        assert.equal(read.declaration.instructions, "v1 body");
        assert.deepEqual(validateAgentVersion(read), []);
        assert.doesNotThrow(() => parseDaemonReadResult("repo.agent.version.read", read));
        const instructions = read.fields.find((field) => field.field === "instructions");
        assert.ok(instructions && "lines" in instructions);
        assert.deepEqual(
          instructions.lines.map((line) => [line.kind, line.text]),
          [
            ["remove", "v1 body"],
            ["add", "v3 body"],
          ],
        );

        const current = readAgentVersion(ports(f), { agentId: "versioned", revision: f.revisions.at(-1)! });
        assert.equal(current.version.current, true);
        assert.deepEqual(current.fields, [], "the live version differs from itself in no field");
        assert.equal(current.truncated, false);
      } finally {
        dispose(f);
      }
    });

    test("an out-of-range revision is agent_version_not_found, not a neighbouring version", () => {
      const f = fixture([declaration("v1"), declaration("v2")]);
      try {
        for (const revision of [99, f.revisions[1]! + 5]) {
          assert.throws(
            () => readAgentVersion(ports(f), { agentId: "versioned", revision }),
            (error: Error & { readonly code?: string }) => error.code === "agent_version_not_found",
            `revision ${revision}`,
          );
        }
        // A retried op id does not create a revision, so asking for a gap above the live revision must
        // not silently answer with the newest version.
        assert.throws(
          () => readAgentDiff(ports(f), { agentId: "versioned", from: f.revisions[0]!, to: 42 }),
          (error: Error & { readonly code?: string }) => error.code === "agent_version_not_found",
        );
      } finally {
        dispose(f);
      }
    });

    test("diff states instructions as lines and skills/runtimes as set changes", () => {
      const f = fixture([
        declaration("line one\nline two", { skills: [{ id: "review", path: "skills/review" }] }),
        declaration("line one\nline two changed\nline three", {
          skills: [
            { id: "review", path: "skills/review" },
            { id: "gui", path: "skills/gui" },
          ],
          runtimes: [{ type: "codex" }, { type: "claude" }],
          hostAccess: "isolated",
        }),
      ]);
      try {
        const diff = readAgentDiff(ports(f), { agentId: "versioned", from: f.revisions[0]!, to: f.revisions[1]! });
        assert.equal(diff.schema, "agent-diff/v1");
        assert.deepEqual(diff.from, {
          revision: f.revisions[0],
          sha256: readAgentVersion(ports(f), { agentId: "versioned", revision: f.revisions[0]! }).version.sha256,
        });
        const byField = new Map(diff.fields.map((field) => [field.field, field]));
        const instructions = byField.get("instructions");
        assert.ok(instructions && "lines" in instructions);
        assert.deepEqual(
          instructions.lines.map((line) => [line.kind, line.text]),
          [
            ["context", "line one"],
            ["remove", "line two"],
            ["add", "line two changed"],
            ["add", "line three"],
          ],
        );
        const skills = byField.get("skills");
        assert.ok(skills && "added" in skills);
        assert.deepEqual(skills.added, [{ id: "gui", path: "skills/gui" }]);
        assert.deepEqual(skills.removed, []);
        const runtimes = byField.get("runtimes");
        assert.ok(runtimes && "added" in runtimes);
        assert.deepEqual(runtimes.added, [{ type: "claude" }]);
        assert.deepEqual(runtimes.removed, []);
        // hostAccess is a declaration facet: version diffs must show it like the other scalar fields.
        const hostAccess = byField.get("hostAccess");
        assert.ok(hostAccess && "from" in hostAccess);
        assert.deepEqual([hostAccess.from, hostAccess.to], [null, "isolated"]);
        // Same revision on both sides is an empty difference, not a truncation.
        const empty = readAgentDiff(ports(f), { agentId: "versioned", from: f.revisions[1]!, to: f.revisions[1]! });
        assert.deepEqual(empty.fields, []);
        assert.equal(empty.truncated, false);
      } finally {
        dispose(f);
      }
    });

    test("a key-order change is not a field difference", () => {
      const before = {
          schema: "agent-declaration/v1",
          id: "a",
          name: "A",
          instructions: "body",
          runtimes: [{ type: "codex" }],
        },
        reordered = {
          instructions: "body",
          id: "a",
          runtimes: [{ type: "codex" }],
          name: "A",
          schema: "agent-declaration/v1",
        };
      assert.deepEqual(diffAgentDeclarations(before, reordered), { fields: [], truncated: false });
    });

    test("the line diff bounds its output and falls back to a block replace for large inputs", () => {
      const small = diffInstructionLines("a\nb", "a\nc");
      assert.equal(small.truncated, false);
      assert.deepEqual(
        small.lines.map((line) => [line.kind, line.text]),
        [
          ["context", "a"],
          ["remove", "b"],
          ["add", "c"],
        ],
      );
      // Over the LCS cell budget the same two texts still diff completely, only coarsely.
      const big = Array.from({ length: 900 }, (_, index) => `line ${index}`),
        bigChanged = Array.from({ length: 900 }, (_, index) => `line ${index} changed`),
        coarse = diffInstructionLines(big.join("\n"), bigChanged.join("\n"));
      assert.equal(coarse.lines.length, 1_800);
      assert.equal(
        coarse.lines.filter((line) => line.kind === "remove").length,
        900,
        "every old line is still reported",
      );
      assert.equal(coarse.lines.filter((line) => line.kind === "add").length, 900, "every new line is still reported");
    });

    test("the version summary states real body measurements", () => {
      assert.equal(
        summarizeAgentDeclaration({
          instructions: "12345",
          skills: [
            { id: "a", path: "p" },
            { id: "b", path: "q" },
          ],
          runtimes: [{ type: "codex" }],
        }),
        "instructions 5 B · 2 skills · 1 runtime",
      );
      // Multi-byte instructions are counted in bytes, not code points.
      assert.equal(
        summarizeAgentDeclaration({ instructions: "版本", runtimes: [] }),
        "instructions 6 B · 0 skills · 0 runtimes",
      );
    });

    test("scheduling strategy survives Agent update preparation and appears in canonical version diffs", () => {
      const f = fixture([
        declaration("same", { selectionStrategy: "sticky" }),
        declaration("same", { selectionStrategy: "lru" }),
      ]);
      try {
        const prepared = prepareAgentEntityInstall({
          rootDir: f.rootDir,
          entityStore: openEntityStore(f.rootDir),
          action: { kind: "agent-install", agentId: "versioned", selectionStrategy: "sticky" },
        });
        assert.equal(prepared.declaration.selectionStrategy, "sticky");
        assert.throws(
          () =>
            prepareAgentEntityInstall({
              rootDir: f.rootDir,
              entityStore: openEntityStore(f.rootDir),
              action: { kind: "agent-install", agentId: "versioned", selectionStrategy: "random" },
            }),
          /selectionStrategy/u,
        );
        const diff = readAgentDiff(ports(f), { agentId: "versioned", from: f.revisions[0]!, to: f.revisions[1]! });
        assert.deepEqual(diff.fields, [{ field: "selectionStrategy", kind: "changed", from: "sticky", to: "lru" }]);
        assert.deepEqual(
          validateAgentVersion(readAgentVersion(ports(f), { agentId: "versioned", revision: f.revisions[0]! })),
          [],
        );
      } finally {
        dispose(f);
      }
    });
  });
});

// --- Consolidated from agent-entities.test.ts ---
describe("agent-entities", () => {
  const cases = createAgentEntitiesCases();
  test("Agent and Squad entities prepare, list, inspect, and replace declarations in the authored store", cases.case0);
  test("Squad install rejects the canonical blank roster scaffold", cases.case1);
  test(
    "runtime kind is an open identifier: third-party runtimes validate while traversal and whitespace stay rejected",
    cases.case2,
  );
  test("legacy installed bindings stay readable and new writes reject both private fields", cases.case3);
  test("agent validate reports skill paths dispatch cannot resolve", cases.case4);
  test("agent install refuses a declaration whose skills are absent instead of failing at dispatch", cases.case5);
  test("direct authored-file writes never enter the canonical Agent read surface", cases.case6);
  test("runtime-row model and effort are optional and validated when declared", cases.case7);
  test("daemon Agent validation rejects the retired provider fallback authority", cases.case8);
  test("install preparation repairs a stored declaration rejected by the current schema", cases.case9);
  test("install preparation does not hide stored declaration integrity failures", cases.case10);
  test("Agent role is optional and closed to worker, commander, or reviewer", cases.case11);
  test("Agent skills only accept unique exact {id, path} declarations", cases.case12);
  test("Squad leader turn budgets are required positive integers", cases.case13);
  test("Agent skill discovery scans user and project roots and returns absolute selectable paths", cases.case14);
  test("Agent skill discovery does not index nested skills embedded inside a catalog entry", cases.case15);
  test("Agent skill discovery requires the exact SKILL.md manifest name", cases.case16);
  test(
    "Agent skills accept project-relative and absolute references and fail closed with repairable errors",
    cases.case17,
  );
  test("Agent install admits only declarations a runtime instance can run", cases.case18);
  test(
    "entity validation names every malformed manifest and refuses squads that reference missing agents",
    cases.case19,
  );
  test("the GUI entity projection lists closed rows and reads closed declarations", cases.case20);
  test("the GUI read contract carries the reviewer role and stays closed to the Kernel AgentRole enum", cases.case21);
  test("GUI Agent and Squad catalogs isolate invalid and missing projection rows", cases.case22);
  test(
    "Squad dispatch resolution selects one declared worker and rejects outsiders or ambiguous lineage",
    cases.case23,
  );
  test("GUI declaration writes validate before installing and preserve roster bytes", cases.case24);
  test("single-file declaration sources validate and install like package directories", cases.case25);
  test(
    "runtimes rows gate each runtime kind, select per-kind models, and an empty set accepts every kind",
    cases.case26,
  );
  test(
    "an old-shape stored declaration rejects dispatch with the reinstall command and reinstalls cleanly",
    cases.case27,
  );
  test("install and validate warn when a valid declaration leaves the instance choice open", cases.case28);
  test("Agent install rejects a different model with a shared version prefix", cases.case29);
  test(
    "Agent install and validate use fleetRuntimeInstances only for shared scope and reject local/disabled mismatches",
    cases.case30,
  );
});
// --- Consolidated from bundled-generic-agents.integration.test.ts ---
describe("bundled-generic-agents", () => {
  const cases = createBundledGenericAgentsCases();
  test(
    "fresh repository installs portable identities and dispatches worker through the CLI",
    { timeout: 120_000 },
    cases.case0,
  );
});
