// Consolidated test case bodies for agent-declaration-migration.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  getEntityKindContract,
  validateAgentDeclarationV1,
  validateSquadDeclarationV1,
} from "@harness-anything/kernel";
import { readBundledAgentDeclaration } from "@harness-anything/preset";
import { makeTaskEventReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  prepareAgentEntityInstall,
  readAgentDeclaration,
  readAgentEntityGuiProjection,
  resolveSquadDispatch,
  validateAgentEntityAction,
} from "../src/daemon-host/agent-entities.ts";
import {
  agentRuntimeKindMatches,
  agentRuntimeTargetForKind,
  agentRuntimeTargetSummary,
} from "../src/daemon-host/agent-runtime-contract.ts";
import { discoverAgentSkills, resolveAgentSkills } from "../src/daemon-host/agent-skills.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import {
  serializeAgentEntityCatalog,
  serializeSquadEntityCatalog,
  validateAgentEntityCatalog,
  validateAgentEntityDetail,
  validateSquadEntityCatalog,
} from "../src/daemon-host/protocol/agent-entity-contract.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { resolveRuntimeInstanceCandidates } from "../src/daemon-host/runtime-spawn-mission.ts";
import type { RuntimeAgent } from "../src/daemon-host/runtime-spawn-types.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { agent, appendLegacyAgentDeclaration, install, run, squad, writeEntity } from "./agent-entities.fixtures.ts";
import { initIngressRepo, spawnCli } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createAgentEntitiesCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  let case3!: Wave11CaseFn;
  let case4!: Wave11CaseFn;
  let case5!: Wave11CaseFn;
  let case6!: Wave11CaseFn;
  let case7!: Wave11CaseFn;
  let case8!: Wave11CaseFn;
  let case9!: Wave11CaseFn;
  let case10!: Wave11CaseFn;
  let case11!: Wave11CaseFn;
  let case12!: Wave11CaseFn;
  let case13!: Wave11CaseFn;
  let case14!: Wave11CaseFn;
  let case15!: Wave11CaseFn;
  let case16!: Wave11CaseFn;
  let case17!: Wave11CaseFn;
  let case18!: Wave11CaseFn;
  let case19!: Wave11CaseFn;
  let case20!: Wave11CaseFn;
  let case21!: Wave11CaseFn;
  let case22!: Wave11CaseFn;
  let case23!: Wave11CaseFn;
  let case24!: Wave11CaseFn;
  let case25!: Wave11CaseFn;
  let case26!: Wave11CaseFn;
  let case27!: Wave11CaseFn;
  let case28!: Wave11CaseFn;
  let case29!: Wave11CaseFn;
  let case30!: Wave11CaseFn;
  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-entities-")),
      source = path.join(rootDir, "source");
    try {
      writeEntity(source, "terra", "agent", agent);
      writeEntity(source, "core-squad", "squad", squad);
      assert.equal(
        (run({ rootDir, kind: "agent-validate", packageSource: path.join(source, "terra") }) as { valid: boolean })
          .valid,
        true,
      );
      assert.equal(
        (run({ rootDir, kind: "squad-validate", packageSource: path.join(source, "core-squad") }) as { valid: boolean })
          .valid,
        true,
      );
      await install({ rootDir, kind: "agent-install", packageSource: path.join(source, "terra") });
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "core-squad") });
      assert.equal(
        readFileSync(path.join(rootDir, "harness/agents/terra.json"), "utf8"),
        `${JSON.stringify(agent, null, 2)}\n`,
      );
      assert.deepEqual(
        (
          run({ rootDir, kind: "agent-list" }) as {
            agents: Array<{
              id: string;
              runtimes: readonly { readonly type: string; readonly model?: string }[];
              layer: string;
            }>;
          }
        ).agents.map(({ id, runtimes, layer }) => ({ id, runtimes, layer })),
        [{ id: "terra", runtimes: [{ type: "codex", model: "gpt-5.6-terra" }], layer: "user" }],
      );
      assert.deepEqual(
        (
          run({ rootDir, kind: "squad-list" }) as {
            squads: Array<{ id: string; leader: string; workers: string[] }>;
          }
        ).squads.map(({ id, leader, workers }) => ({ id, leader, workers })),
        [{ id: "core-squad", leader: "terra", workers: ["terra"] }],
      );
      assert.deepEqual((run({ rootDir, kind: "agent-inspect", agentId: "terra" }) as { agent: unknown }).agent, agent);
      assert.equal(
        (run({ rootDir, kind: "squad-inspect", squadId: "core-squad" }) as { squad: { roster: string } }).squad.roster,
        squad.roster,
      );
      const edited = { ...squad, roster: "# Core Squad\n\nTerra leads; humans can edit this roster." };
      writeEntity(source, "core-squad", "squad", edited);
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "core-squad") });
      assert.equal(
        (run({ rootDir, kind: "squad-inspect", squadId: "core-squad" }) as { squad: { roster: string } }).squad.roster,
        edited.roster,
      );
      assert.throws(
        () => run({ rootDir, kind: "agent-inspect", agentId: "unknown" }),
        (error: unknown) => (error as { code?: string }).code === "agent_not_found",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-placeholder-"));
    try {
      assert.throws(
        () =>
          getEntityKindContract("squad")!.actionCatalog!.actions.find((action) => action.id === "install")!.execution
            .compile!({
            action: { declaration: { ...squad, roster: "## Squad Roster\n（待补写）" } },
            actor: { principal: { personId: "agent-entities-test" }, executor: null },
            source: "local",
            session: { kind: "local-process", processId: "agent-entities-test" },
            opId: "op-agent-entities-placeholder",
            occurredAt: "2026-08-25T00:00:00.000Z",
            workspaceRevision: 1,
          }),
        (error: unknown) => (error as { readonly code?: unknown }).code === "roster_placeholder",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case2 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-runtime-type-")),
      source = path.join(rootDir, "source");
    try {
      for (const kind of ["opencode", "dsh", "grok", "kiro", "glm"])
        assert.deepEqual(validateAgentDeclarationV1({ ...agent, id: "worker", runtimes: [{ type: kind }] }), [], kind);
      for (const kind of ["../etc/passwd", "claude codex", " ", "Claude", "claude/../../bin", ""])
        assert.match(
          validateAgentDeclarationV1({ ...agent, id: "worker", runtimes: [{ type: kind }] }).join("\n"),
          /type.*lowercase runtime identifier/u,
          kind,
        );
      const opencode = { ...agent, id: "opencode-worker", name: "Opencode Worker", runtimes: [{ type: "opencode" }] };
      writeEntity(source, "opencode-worker", "agent", opencode);
      const report = run({ rootDir, kind: "agent-validate", packageSource: path.join(source, "opencode-worker") }) as {
        valid: boolean;
        entity?: { id: string };
      };
      assert.deepEqual(
        { valid: report.valid, entity: report.entity },
        { valid: true, entity: { id: "opencode-worker" } },
      );
      await install({ rootDir, kind: "agent-install", packageSource: path.join(source, "opencode-worker") });
      assert.deepEqual(
        (
          run({ rootDir, kind: "agent-inspect", agentId: "opencode-worker" }) as {
            agent: { runtimes: readonly { readonly type: string }[] };
          }
        ).agent.runtimes,
        [{ type: "opencode" }],
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case3 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-private-bindings-"));
    try {
      for (const fields of [{ instance: "old-node" }, { preferredInstances: ["old-node"] }]) {
        const declaration = { ...agent, ...fields };
        assert.match(validateAgentDeclarationV1(declaration).join("\n"), /instance|preferredInstances/iu);
        await assert.rejects(
          () => install({ rootDir, kind: "agent-install", declaration }),
          (error: unknown) => (error as { code?: string }).code === "invalid_manifest",
        );
      }
      await appendLegacyAgentDeclaration(rootDir, {
        ...agent,
        instance: "old-node",
        preferredInstances: ["old-node"],
      });
      const installed = readAgentDeclaration({ rootDir, agentId: agent.id });
      assert.deepEqual(installed.runtimes, agent.runtimes);
      assert.equal(Object.hasOwn(installed, "instance"), false);
      assert.equal(Object.hasOwn(installed, "preferredInstances"), false);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case4 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-skill-validate-")),
      source = path.join(rootDir, "source");
    try {
      // The fixture repo owns harness/skills/review (see initRepo); a dangling reference must
      // fail validate here instead of surfacing agent_skill_not_found at the first dispatch.
      writeEntity(source, "dangling-skill", "agent", {
        ...agent,
        id: "dangling-skill",
        skills: [{ id: "review", path: "skills/not-there" }],
      });
      const report = run({ rootDir, kind: "agent-validate", packageSource: path.join(source, "dangling-skill") }) as {
        valid: boolean;
        issues: Array<{ readonly code: string; readonly message: string }>;
      };
      assert.equal(report.valid, false);
      assert.deepEqual(
        report.issues.map(({ code }) => code),
        ["agent_skill_not_found"],
      );
      assert.match(report.issues.map(({ message }) => message).join("\n"), /skills[\\/]not-there/u);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case5 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-skill-install-")),
      source = path.join(rootDir, "source");
    try {
      // A declaration copied from another repository names its host's skill directories. The write
      // boundary must resolve them here: accepting the declaration only moves the same
      // agent_skill_not_found to the first dispatch that selects it.
      writeEntity(source, "dangling-install", "agent", {
        ...agent,
        id: "dangling-install",
        skills: [{ id: "self-iteration", path: "skills/self-iteration" }],
      });
      await assert.rejects(
        install({ rootDir, kind: "agent-install", packageSource: path.join(source, "dangling-install") }),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "agent_skill_not_found");
          assert.match(String((error as Error).message), /skills[\\/]self-iteration/u);
          return true;
        },
      );
      assert.throws(
        () => readAgentDeclaration({ rootDir, agentId: "dangling-install" }),
        (error: unknown) => (error as { code?: string }).code === "agent_not_found",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case6 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-bypass-"));
    try {
      await install({ rootDir, kind: "agent-install", declaration: agent });
      const bypass = { ...agent, id: "bypass", name: "Bypass" },
        bypassPath = path.join(rootDir, "harness", "agents", "bypass.json");
      writeFileSync(bypassPath, `${JSON.stringify(bypass, null, 2)}\n`);

      const listed = run({ rootDir, kind: "agent-list" }) as { agents: Array<{ id: string }> };
      assert.deepEqual(
        listed.agents.map(({ id }) => id),
        ["terra"],
      );
      assert.throws(
        () => run({ rootDir, kind: "agent-inspect", agentId: "bypass" }),
        (error: unknown) => (error as { code?: string }).code === "agent_not_found",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case7 = () => {
    assert.deepEqual(validateAgentDeclarationV1({ ...agent, runtimes: [{ type: "codex" }] }), []);
    for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"])
      assert.deepEqual(validateAgentDeclarationV1({ ...agent, runtimes: [{ type: "codex", effort }] }), [], effort);
    for (const effort of ["", "ultra", 42, []])
      assert.match(
        validateAgentDeclarationV1({ ...agent, runtimes: [{ type: "codex", effort }] }).join("\n"),
        /effort.*minimal, low, medium, high, xhigh, max/u,
      );
    for (const model of ["", " ", 42, []])
      assert.match(
        validateAgentDeclarationV1({ ...agent, runtimes: [{ type: "codex", model }] }).join("\n"),
        /model.*non-empty string/u,
      );
    assert.match(
      validateAgentDeclarationV1({ ...agent, model: "orphan-model" }).join("\n"),
      /field "model" is unknown/u,
    );
  };

  case8 = () => {
    assert.match(validateAgentDeclarationV1({ ...agent, fallback: {} }).join("\n"), /fallback.*unknown/u);
  };

  case9 = () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-install-repair-"));
    try {
      mkdirSync(path.join(rootDir, "harness", "skills", "review"), { recursive: true });
      writeFileSync(path.join(rootDir, "harness", "skills", "review", "SKILL.md"), "# Review\n");
      const staleStore = {
          get: () => {
            throw Object.assign(new Error('agent declaration field "fallback.enabled" is unknown; remove it.'), {
              code: "invalid_entity_contract",
            });
          },
        } as never,
        prepared = prepareAgentEntityInstall({
          rootDir,
          entityStore: staleStore,
          action: { kind: "agent-install", declaration: { ...agent, id: "glm-5-3", name: "GLM 5.3" } },
        });

      assert.equal(prepared.report.changed, true);
      assert.equal(prepared.declaration.id, "glm-5-3");
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case10 = () => {
    const corruptStore = {
      get: () => {
        throw new Error("entity declaration blob hash mismatch");
      },
    } as never;
    assert.throws(
      () =>
        prepareAgentEntityInstall({
          rootDir: "/unused",
          entityStore: corruptStore,
          action: { kind: "agent-install", declaration: agent },
        }),
      /blob hash mismatch/u,
    );
  };

  case11 = () => {
    assert.deepEqual(validateAgentDeclarationV1(agent), []);
    assert.deepEqual(validateAgentDeclarationV1({ ...agent, role: "worker" }), []);
    assert.deepEqual(validateAgentDeclarationV1({ ...agent, role: "reviewer" }), []);
    assert.deepEqual(validateAgentDeclarationV1({ ...agent, role: "commander" }), []);
    assert.match(
      validateAgentDeclarationV1({ ...agent, role: "ceo" }).join("\n"),
      /role.*worker, commander, or reviewer/u,
    );
  };

  case12 = () => {
    for (const skills of [
      ["review"],
      [{ id: "review" }],
      [
        { id: "review", path: "skills/review" },
        { id: "review", path: "skills/another-review" },
      ],
    ])
      assert.match(
        validateAgentDeclarationV1({ ...agent, skills }).join("\n"),
        /skills.*unique \{id, path\}/u,
        JSON.stringify(skills),
      );
  };

  case13 = () => {
    const { leaderTurnBudget: _leaderTurnBudget, ...missing } = squad;
    assert.match(validateSquadDeclarationV1(missing).join("\n"), /missing required field "leaderTurnBudget"/u);
    for (const leaderTurnBudget of [0, -1, 1.5, "8", null])
      assert.match(
        validateSquadDeclarationV1({ ...squad, leaderTurnBudget }).join("\n"),
        /leaderTurnBudget.*positive integer/u,
      );
    assert.deepEqual(validateSquadDeclarationV1(squad), []);
  };

  case14 = () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-agent-skill-discovery-")),
      rootDir = path.join(parent, "repo"),
      userHome = path.join(parent, "home"),
      userSkill = path.join(userHome, ".claude", "skills", "user-review"),
      userAgentSkill = path.join(userHome, ".agents", "skills", "agent-only"),
      userCodexSkill = path.join(userHome, ".codex", "skills", "codex-only"),
      userAgentShared = path.join(userHome, ".agents", "skills", "shared"),
      userCodexShared = path.join(userHome, ".codex", "skills", "shared"),
      projectSkill = path.join(rootDir, "harness", "skills", "project-test"),
      repoClaudeSkill = path.join(rootDir, ".claude", "skills", "repo-plan"),
      repoSkill = path.join(rootDir, "skills", "repo-shared"),
      repoAgentLink = path.join(rootDir, ".agents", "skills", "repo-shared"),
      linkedProjectSkill = path.join(parent, "linked-project-agent-only"),
      linkedProjectAgentLink = path.join(rootDir, ".agents", "skills", "project-agent-only"),
      archivedSkill = path.join(userHome, ".agents", "skills-archive", "archived"),
      disabledSkill = path.join(userHome, ".agents", "skills-disabled-2026-05-08", "disabled");
    try {
      for (const skillDir of [
        userSkill,
        userAgentSkill,
        userCodexSkill,
        userAgentShared,
        userCodexShared,
        projectSkill,
        repoClaudeSkill,
        repoSkill,
        linkedProjectSkill,
        archivedSkill,
        disabledSkill,
      ]) {
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(path.join(skillDir, "SKILL.md"), `# ${path.basename(skillDir)}\n`);
      }
      mkdirSync(path.dirname(repoAgentLink), { recursive: true });
      symlinkSync(repoSkill, repoAgentLink, "dir");
      symlinkSync(linkedProjectSkill, linkedProjectAgentLink, "dir");
      mkdirSync(path.join(rootDir, "harness", "skills", "incomplete"), { recursive: true });
      const expected = [
        { id: "agent-only", path: realpathSync(userAgentSkill), source: "user" },
        { id: "codex-only", path: realpathSync(userCodexSkill), source: "user" },
        { id: "linked-project-agent-only", path: realpathSync(linkedProjectSkill), source: "project" },
        { id: "project-test", path: realpathSync(projectSkill), source: "project" },
        { id: "repo-plan", path: realpathSync(repoClaudeSkill), source: "project" },
        { id: "repo-shared", path: realpathSync(repoSkill), source: "project" },
        { id: "shared", path: realpathSync(userAgentShared), source: "user" },
        { id: "shared", path: realpathSync(userCodexShared), source: "user" },
        { id: "user-review", path: realpathSync(userSkill), source: "user" },
      ].sort((left, right) => left.id.localeCompare(right.id) || left.path.localeCompare(right.path));
      assert.deepEqual(discoverAgentSkills({ rootDir, userHome }), expected);
    } finally {
      removeTempRepository(parent);
    }
  };

  case15 = () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-agent-skill-nested-")),
      rootDir = path.join(parent, "repo"),
      userHome = path.join(parent, "home"),
      nestedSkill = path.join(userHome, ".agents", "skills", "workspace-snapshot", "old-skill");
    try {
      mkdirSync(nestedSkill, { recursive: true });
      writeFileSync(path.join(nestedSkill, "SKILL.md"), "# old skill\n");
      assert.deepEqual(discoverAgentSkills({ rootDir, userHome }), []);
    } finally {
      removeTempRepository(parent);
    }
  };

  case16 = () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-agent-skill-case-")),
      rootDir = path.join(parent, "repo"),
      userHome = path.join(parent, "home"),
      malformedSkill = path.join(userHome, ".agents", "skills", "lowercase-manifest");
    try {
      mkdirSync(malformedSkill, { recursive: true });
      writeFileSync(path.join(malformedSkill, "skill.md"), "# wrong case\n");
      assert.deepEqual(discoverAgentSkills({ rootDir, userHome }), []);
    } finally {
      removeTempRepository(parent);
    }
  };

  case17 = () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-skills-")),
      skillDir = path.join(rootDir, "harness", "skills", "review"),
      externalSkillDir = path.join(rootDir, "external", "outside");
    try {
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: review\ndescription: Review\n---\nReview carefully.\n",
      );
      mkdirSync(externalSkillDir, { recursive: true });
      writeFileSync(path.join(externalSkillDir, "SKILL.md"), "# Outside\n");
      const resolved = resolveAgentSkills({ rootDir, skills: [{ id: "review", path: "skills/review" }] });
      assert.deepEqual(
        resolved.map(({ id, sourceDir, skillFile }) => ({ id, sourceDir, skillFile })),
        [{ id: "review", sourceDir: realpathSync(skillDir), skillFile: path.join(realpathSync(skillDir), "SKILL.md") }],
      );
      assert.deepEqual(
        resolveAgentSkills({ rootDir, skills: [{ id: "outside", path: externalSkillDir }] }).map(
          ({ id, sourceDir }) => ({
            id,
            sourceDir,
          }),
        ),
        [{ id: "outside", sourceDir: realpathSync(externalSkillDir) }],
      );
      assert.throws(
        () => resolveAgentSkills({ rootDir, skills: [{ id: "missing", path: "skills/missing" }] }),
        (error: unknown) =>
          (error as { code?: string; message?: string }).code === "agent_skill_not_found" &&
          /select an available skill directory.*SKILL\.md/u.test(String((error as Error).message)),
      );
      mkdirSync(path.join(rootDir, "harness", "skills", "broken"), { recursive: true });
      assert.throws(
        () => resolveAgentSkills({ rootDir, skills: [{ id: "broken", path: "skills/broken" }] }),
        (error: unknown) =>
          (error as { code?: string; message?: string }).code === "agent_skill_manifest_missing" &&
          /add SKILL\.md/u.test(String((error as Error).message)),
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case18 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-runtime-compat-")),
      source = path.join(rootDir, "source"),
      generated = { ...agent, id: "generated", name: "Generated", instructions: "Generated instructions." };
    try {
      const runtimeInstances = [{ kindId: "codex", models: ["gpt-5.6-sol", "gpt-5.6-terra"], enabled: true }];
      const unknown = { ...generated, id: "unknown-generated", runtimes: [{ type: "opencode" }] };
      writeEntity(source, unknown.id, "agent", unknown);
      await assert.rejects(
        () =>
          install({
            rootDir,
            kind: "agent-install",
            packageSource: path.join(source, unknown.id),
            runtimeInstances,
          }),
        (error: unknown) =>
          (error as { code?: string; message?: string }).code === "agent_runtime_type_unavailable" &&
          /ha runtime instance list/u.test(String((error as Error).message)),
      );
      const unsupported = {
        ...generated,
        id: "unsupported-generated",
        runtimes: [{ type: "codex", model: "missing-model" }],
      };
      writeEntity(source, unsupported.id, "agent", unsupported);
      await assert.rejects(
        () =>
          install({
            rootDir,
            kind: "agent-install",
            packageSource: path.join(source, unsupported.id),
            runtimeInstances,
          }),
        (error: unknown) =>
          (error as { code?: string; message?: string }).code === "agent_model_unavailable" &&
          /ha runtime instance list/u.test(String((error as Error).message)),
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case19 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-errors-")),
      source = path.join(rootDir, "source");
    try {
      writeEntity(source, "missing-runtime", "agent", {
        schema: "agent-declaration/v1",
        id: "missing-runtime",
        name: "Missing Runtime",
        instructions: "Review precisely.",
      });
      const missing = run({ rootDir, kind: "agent-validate", packageSource: path.join(source, "missing-runtime") }) as {
        valid: boolean;
        issues: Array<{ message: string }>;
      };
      assert.equal(missing.valid, false);
      assert.match(missing.issues.map(({ message }) => message).join("\n"), /missing required field "runtimes"/u);
      writeEntity(source, "wrong-kind", "squad", squad);
      const mismatch = run({ rootDir, kind: "agent-validate", packageSource: path.join(source, "wrong-kind") }) as {
        valid: boolean;
        issues: Array<{ message: string }>;
      };
      assert.equal(mismatch.valid, false);
      assert.match(mismatch.issues.map(({ message }) => message).join("\n"), /missing agent\.json/u);
      writeEntity(source, "orphan-squad", "squad", { ...squad, id: "orphan-squad", leader: "ghost" });
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "orphan-squad") });
      assert.throws(
        () => run({ rootDir, kind: "squad-inspect", squadId: "orphan-squad" }),
        (error: unknown) => (error as { code?: string }).code === "squad_agent_not_found",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  // The GUI read contract (repo.agent.entities.list / repo.agent.entity.read and
  // the squad twins) consumes exactly this closed projection; keep its shape fixed.
  case20 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-entities-gui-")),
      source = path.join(rootDir, "source");
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      writeEntity(source, "terra", "agent", agent);
      writeEntity(source, "core-squad", "squad", squad);
      await install({ rootDir, kind: "agent-install", packageSource: path.join(source, "terra") });
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "core-squad") });
      const eventStore = makeTaskEventStore({ repoId: "agent-entities", rootDir });
      let canonicalReads = 0;
      const guardedEventStore = {
        ...eventStore,
        read: () => {
          canonicalReads += 1;
          return eventStore.read();
        },
      };
      projection = makeTaskProjection({ rootDir, eventStore: guardedEventStore });
      projection.catchUp();
      const agentRows = readAgentEntityGuiProjection({ kind: "agent-list", projection }),
        squadRows = readAgentEntityGuiProjection({ kind: "squad-list", projection });
      assert.equal(agentRows.schema, "agent-entity-catalog/v1");
      assert.equal(agentRows.ok, true);
      assert.deepEqual(
        agentRows.agents.map(({ id, runtimes, role, layer }) => ({
          id,
          runtimes,
          role,
          layer,
        })),
        [{ id: "terra", runtimes: [{ type: "codex", model: "gpt-5.6-terra" }], role: "worker", layer: "user" }],
      );
      assert.deepEqual(Object.keys(agentRows.agents[0]!).sort(), [
        "hostAccess",
        "hostAccessSource",
        "id",
        "instance",
        "layer",
        "mcpPolicy",
        "name",
        "permissionMode",
        "retirement",
        "role",
        "runtimes",
      ]);
      assert.equal(squadRows.schema, "squad-entity-catalog/v1");
      assert.equal(squadRows.ok, true);
      assert.deepEqual(
        squadRows.squads.map(({ id, leader, workers }) => ({ id, leader, workers })),
        [{ id: "core-squad", leader: "terra", workers: ["terra"] }],
      );
      const agentDetail = readAgentEntityGuiProjection({
          kind: "agent-inspect",
          entityId: "terra",
          projection,
        }),
        squadDetail = readAgentEntityGuiProjection({
          kind: "squad-inspect",
          entityId: "core-squad",
          projection,
        });
      assert.equal(canonicalReads, 0, "GUI projection reads must not replay the canonical event stream");
      assert.equal(agentDetail.ok, true);
      assert.equal(squadDetail.ok, true);
      const { revision: agentRevision, retirement: agentRetirement, ...agentDetailFields } = agentDetail.agent;
      // The detail carries the declaration's own entity revision (the delete fence) and a null
      // retirement block while in use.
      assert.equal(Number.isSafeInteger(agentRevision) && agentRevision >= 1, true);
      assert.equal(agentRetirement, null);
      assert.deepEqual(agentDetailFields, {
        id: "terra",
        name: "Terra",
        runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
        instance: null,
        permissionMode: null,
        mcpPolicy: null,
        hostAccess: "operator",
        hostAccessSource: "default",
        role: "worker",
        instructions: "Review precisely.",
        skills: [{ id: "review", path: "skills/review" }],
        prompts: ["prompt://review"],
        preset: "standard-task",
      });
      const { revision: squadRevision, ...squadDetailFields } = squadDetail.squad;
      assert.equal(Number.isSafeInteger(squadRevision) && squadRevision >= 1, true);
      assert.deepEqual(squadDetailFields, {
        id: "core-squad",
        name: "Core Squad",
        leader: "terra",
        workers: ["terra"],
        leaderTurnBudget: 8,
        roster: squad.roster,
      });
      assert.throws(
        () => readAgentEntityGuiProjection({ kind: "agent-inspect", entityId: "unknown", projection: projection! }),
        (error: unknown) => (error as { code?: string }).code === "agent_not_found",
      );
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  };

  case21 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-entities-reviewer-")),
      source = path.join(rootDir, "source");
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      writeEntity(source, "voice-reviewer", "agent", {
        ...agent,
        id: "voice-reviewer",
        name: "Voice Reviewer",
        runtimes: [{ type: "codex", model: "gpt-5.6-terra", effort: "high" }],
        role: "reviewer",
      });
      await install({ rootDir, kind: "agent-install", packageSource: path.join(source, "voice-reviewer") });
      const eventStore = makeTaskEventStore({ repoId: "agent-entities", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore });
      projection.catchUp();
      const catalog = readAgentEntityGuiProjection({ kind: "agent-list", projection });
      assert.deepEqual(catalog.agents, [
        {
          id: "voice-reviewer",
          name: "Voice Reviewer",
          runtimes: [{ type: "codex", model: "gpt-5.6-terra", effort: "high" }],
          instance: null,
          permissionMode: null,
          mcpPolicy: null,
          hostAccess: "operator",
          hostAccessSource: "default",
          role: "reviewer",
          layer: "user",
          retirement: null,
        },
      ]);
      assert.deepEqual(validateAgentEntityCatalog(catalog), []);
      const detail = readAgentEntityGuiProjection({ kind: "agent-inspect", entityId: "voice-reviewer", projection });
      assert.equal(detail.agent.role, "reviewer");
      assert.deepEqual(validateAgentEntityDetail(detail), []);
      for (const hostAccess of ["isolated", "operator", "bypass"] as const)
        assert.deepEqual(
          validateAgentEntityCatalog({
            ...catalog,
            agents: [{ ...catalog.agents[0]!, hostAccess, hostAccessSource: "declared" }],
          }),
          [],
          hostAccess,
        );
      assert.match(
        validateAgentEntityCatalog({ ...catalog, agents: [{ ...catalog.agents[0]!, hostAccess: "host" }] }).join("\n"),
        /hostAccess must be isolated, operator, or bypass/u,
      );
      assert.match(
        validateAgentEntityDetail({ ...detail, agent: { ...detail.agent, hostAccessSource: "guessed" } }).join("\n"),
        /hostAccessSource must be declared or default/u,
      );
      // Roles outside the Kernel AgentRole enum keep failing both read faces.
      assert.deepEqual(validateAgentEntityCatalog({ ...catalog, agents: [{ ...catalog.agents[0]!, role: "ceo" }] }), [
        "agent catalog row role must be worker, commander, or reviewer.",
      ]);
      assert.match(
        validateAgentEntityDetail({ ...detail, agent: { ...detail.agent, role: "ceo" } }).join("\n"),
        /agent detail needs non-empty id, name, role, and instructions/u,
      );
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  };

  case22 = () => {
    const current = {
        kind: "agent",
        id: "terra",
        ownerId: null,
        workspaceRevision: 3,
        freshness: "current",
        currentVersion: 3,
        value: agent,
      },
      invalidAgent = {
        ...current,
        id: "broken-agent",
        workspaceRevision: 4,
        currentVersion: 4,
        value: { ...agent, id: "broken-agent", runtimes: [{ type: "NOT VALID" }] },
      },
      // The migration-window row: replay recorded this stored declaration uninterpretable.
      legacyAgent = {
        ...current,
        id: "legacy-worker",
        workspaceRevision: 4,
        freshness: "unknown",
        currentVersion: null,
        value: {
          schema: "agent-declaration/v1",
          id: "legacy-worker",
          name: agent.name,
          instructions: agent.instructions,
          runtime_type: "zcode",
          model: "GLM-5.3",
        },
      },
      currentSquad = {
        kind: "squad",
        id: "core-squad",
        ownerId: null,
        workspaceRevision: 5,
        freshness: "current",
        currentVersion: 5,
        value: squad,
      },
      missingMemberSquad = {
        ...currentSquad,
        id: "orphan-squad",
        workspaceRevision: 6,
        currentVersion: 6,
        value: { ...squad, id: "orphan-squad", name: "Orphan Squad", leader: "ghost" },
      },
      projection = {
        listEntities: (kind: string) =>
          kind === "agent"
            ? [current, invalidAgent, legacyAgent]
            : kind === "squad"
              ? [currentSquad, missingMemberSquad]
              : [],
        getEntity: (kind: string, id: string) => {
          const rows = kind === "agent" ? [current, invalidAgent, legacyAgent] : [currentSquad, missingMemberSquad];
          return rows.find((row) => row.id === id) ?? null;
        },
      } as never;

    const agents = readAgentEntityGuiProjection({ kind: "agent-list", projection }),
      squads = readAgentEntityGuiProjection({ kind: "squad-list", projection });
    assert.equal(agents.agents.length, 3);
    assert.deepEqual(agents.agents[0], {
      id: "terra",
      name: "Terra",
      runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
      instance: null,
      permissionMode: null,
      mcpPolicy: null,
      hostAccess: "operator",
      hostAccessSource: "default",
      role: "worker",
      layer: "user",
      retirement: null,
    });
    assert.deepEqual(agents.agents[1], {
      id: "broken-agent",
      layer: "user",
      state: "invalid",
      error: {
        code: "invalid_entity_contract",
        hint:
          "Agent broken-agent is installed, but its stored declaration no longer satisfies agent-declaration/v1 " +
          '(agent declaration field "runtimes"[0] field "type" must be a non-empty lowercase runtime identifier such ' +
          "as claude, codex, or opencode.). Rewrite harness/agents/broken-agent.json with the current declaration " +
          "shape, then run ha agent install --source harness/agents/broken-agent.json.",
      },
    });
    assert.deepEqual(agents.agents[2], {
      id: "legacy-worker",
      layer: "user",
      state: "invalid",
      error: {
        code: "invalid_entity_projection",
        hint:
          "Agent legacy-worker is installed, but its stored declaration no longer satisfies agent-declaration/v1 " +
          '(agent declaration is missing required field "runtimes".; agent declaration field "runtime_type" is ' +
          'unknown; remove it.; agent declaration field "model" is unknown; remove it.). Rewrite ' +
          "harness/agents/legacy-worker.json with the current declaration shape, then run ha agent install " +
          "--source harness/agents/legacy-worker.json.",
      },
    });
    assert.throws(
      () => readAgentEntityGuiProjection({ kind: "agent-inspect", entityId: "legacy-worker", projection }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "agent_declaration_invalid");
        assert.match(
          String((error as Error).message),
          /ha agent install --source harness\/agents\/legacy-worker\.json/u,
        );
        return true;
      },
    );
    assert.equal(squads.squads.length, 2);
    assert.deepEqual(squads.squads[1], {
      id: "orphan-squad",
      layer: "user",
      state: "missing",
      error: {
        code: "squad_agent_not_found",
        hint: "Squad orphan-squad references unavailable agents: ghost.",
      },
    });
    assert.deepEqual(validateAgentEntityCatalog(agents), []);
    assert.deepEqual(validateSquadEntityCatalog(squads), []);
    // Identity envelopes carry no usage telemetry, so credential-shaped key names — including the
    // delimited token spellings — stay rejected on this surface; the dispatch scrubber's value-type
    // line does not apply here.
    for (const key of ["token", "access_token", "id_token"])
      assert.notDeepEqual(validateAgentEntityCatalog({ ...agents, [key]: "opaque" }), [], `${key} must stay rejected`);

    const healthyAgents = { ...agents, agents: [agents.agents[0]!] },
      healthySquads = { ...squads, squads: [squads.squads[0]!] };
    assert.equal(serializeAgentEntityCatalog(healthyAgents), `${JSON.stringify(healthyAgents, null, 2)}\n`);
    assert.equal(serializeSquadEntityCatalog(healthySquads), `${JSON.stringify(healthySquads, null, 2)}\n`);
    assert.equal(Object.hasOwn(healthyAgents.agents[0]!, "state"), false);
    assert.equal(Object.hasOwn(healthySquads.squads[0]!, "state"), false);
  };

  case23 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-squad-dispatch-")),
      source = path.join(rootDir, "source"),
      fable = { ...agent, id: "fable", name: "Fable" },
      luna = { ...agent, id: "luna", name: "Luna" },
      outsider = { ...agent, id: "outsider", name: "Outsider" };
    try {
      for (const declaration of [fable, luna, outsider]) {
        writeEntity(source, declaration.id, "agent", declaration);
        await install({ rootDir, kind: "agent-install", packageSource: path.join(source, declaration.id) });
      }
      writeEntity(source, "core-squad", "squad", { ...squad, leader: "fable", workers: ["luna"] });
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "core-squad") });
      assert.deepEqual(resolveSquadDispatch({ rootDir, leaderId: "fable", workerId: "luna" }), {
        squadId: "core-squad",
        leader: fable,
        worker: luna,
      });
      assert.throws(
        () => resolveSquadDispatch({ rootDir, leaderId: "fable", workerId: "outsider" }),
        (error: unknown) => (error as { code?: string }).code === "squad_member_not_found",
      );
      writeEntity(source, "other-squad", "squad", {
        ...squad,
        id: "other-squad",
        name: "Other Squad",
        leader: "fable",
        workers: ["luna"],
      });
      await install({ rootDir, kind: "squad-install", packageSource: path.join(source, "other-squad") });
      assert.throws(
        () => resolveSquadDispatch({ rootDir, leaderId: "fable", workerId: "luna" }),
        (error: unknown) => (error as { code?: string }).code === "squad_member_ambiguous",
      );
      writeFileSync(path.join(rootDir, "harness/squads/broken.json"), "{not-json\n");
      assert.throws(
        () => resolveSquadDispatch({ rootDir, leaderId: "fable", workerId: "luna" }),
        (error: unknown) => (error as { code?: string }).code === "squad_member_ambiguous",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case24 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-entities-gui-write-")),
      roster = "## Blue Squad\n\n  Fable leads.\n\n";
    try {
      await install({ rootDir, kind: "agent-install", declaration: { ...agent, id: "gui-agent", name: "GUI Agent" } });
      await install({
        rootDir,
        kind: "squad-install",
        declaration: {
          ...squad,
          id: "gui-squad",
          name: "GUI Squad",
          leader: "gui-agent",
          workers: ["gui-agent"],
          roster,
        },
      });
      assert.equal(
        (run({ rootDir, kind: "squad-inspect", squadId: "gui-squad" }) as { squad: { roster: string } }).squad.roster,
        roster,
      );
      await assert.rejects(
        () => install({ rootDir, kind: "agent-install", declaration: { ...agent, id: "Bad ID" } }),
        (error: unknown) => (error as { code?: string }).code === "invalid_manifest",
      );
      assert.equal(existsSync(path.join(rootDir, "harness", "agents", "Bad ID.json")), false);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case25 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-single-file-")),
      source = path.join(rootDir, "source");
    mkdirSync(source, { recursive: true });
    try {
      const terraFile = path.join(source, "terra.json");
      writeFileSync(terraFile, `${JSON.stringify(agent, null, 2)}\n`);
      const report = run({ rootDir, kind: "agent-validate", packageSource: terraFile }) as {
        valid: boolean;
        entity?: { id: string };
      };
      assert.deepEqual({ valid: report.valid, entity: report.entity }, { valid: true, entity: { id: "terra" } });
      await install({ rootDir, kind: "agent-install", packageSource: terraFile });
      assert.deepEqual((run({ rootDir, kind: "agent-inspect", agentId: "terra" }) as { agent: unknown }).agent, agent);
      const squadFile = path.join(source, "core-squad.json");
      writeFileSync(squadFile, `${JSON.stringify(squad, null, 2)}\n`);
      await install({ rootDir, kind: "squad-install", packageSource: squadFile });
      assert.equal(
        (run({ rootDir, kind: "squad-inspect", squadId: "core-squad" }) as { squad: { roster: string } }).squad.roster,
        squad.roster,
      );

      // Every other source shape still fails closed: irregular files, wrong-kind manifests, broken directories.
      const notJson = path.join(source, "not-json.json");
      writeFileSync(notJson, "{not-json\n");
      const invalid = run({ rootDir, kind: "agent-validate", packageSource: notJson }) as {
        valid: boolean;
        issues: Array<{ code: string }>;
      };
      assert.equal(invalid.valid, false);
      assert.deepEqual(
        invalid.issues.map(({ code }) => code),
        ["invalid_manifest"],
      );
      const wrongKind = path.join(source, "wrong-kind.json");
      writeFileSync(wrongKind, `${JSON.stringify(squad, null, 2)}\n`);
      const mismatch = run({ rootDir, kind: "agent-validate", packageSource: wrongKind }) as {
        valid: boolean;
        issues: Array<{ message: string }>;
      };
      assert.equal(mismatch.valid, false);
      assert.match(mismatch.issues.map(({ message }) => message).join("\n"), /must equal "agent-declaration\/v1"/u);
      const linked = path.join(source, "linked.json");
      symlinkSync(terraFile, linked);
      const irregular = run({ rootDir, kind: "agent-validate", packageSource: linked }) as {
        valid: boolean;
        issues: Array<{ code: string }>;
      };
      assert.equal(irregular.valid, false);
      assert.deepEqual(
        irregular.issues.map(({ code }) => code),
        ["invalid_package"],
      );
      const emptyPackage = path.join(source, "empty-package");
      mkdirSync(emptyPackage);
      const missing = run({ rootDir, kind: "agent-validate", packageSource: emptyPackage }) as {
        valid: boolean;
        issues: Array<{ code: string }>;
      };
      assert.equal(missing.valid, false);
      assert.deepEqual(
        missing.issues.map(({ code }) => code),
        ["missing_manifest"],
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case26 = () => {
    const runtimes = [
        { type: "zcode", model: "GLM-5.3" },
        { type: "claude", model: "GLM-5.3[1m]" },
      ] as const,
      instance = (instanceId: string, kindId: string, models: readonly string[]) =>
        ({
          instanceId,
          kindId,
          models,
          enabled: true,
          providerId: "local",
          authReadiness: { status: "ready", code: null, hint: null },
        }) as never;
    assert.equal(agentRuntimeKindMatches(runtimes, "zcode"), true);
    assert.equal(agentRuntimeKindMatches(runtimes, "claude"), true);
    assert.equal(agentRuntimeKindMatches(runtimes, "codex"), false);
    assert.equal(agentRuntimeTargetForKind(runtimes, "claude")?.model, "GLM-5.3[1m]");
    assert.equal(agentRuntimeTargetForKind(runtimes, "zcode")?.model, "GLM-5.3");
    assert.equal(agentRuntimeTargetForKind(runtimes, "codex"), undefined);
    assert.equal(agentRuntimeTargetSummary(runtimes), "zcode, claude");
    assert.equal(agentRuntimeKindMatches([], "codex"), true);
    assert.equal(agentRuntimeKindMatches([], "agy"), true);
    assert.equal(agentRuntimeTargetSummary([]), "any");

    const instances = [
        instance("zcode-one", "zcode", ["GLM-5.3"]),
        instance("claude-one", "claude", ["GLM-5.3[1m]"]),
        instance("codex-one", "codex", ["gpt-5.6"]),
      ],
      declaration = { id: "glm", runtimes } as RuntimeAgent,
      allowedInstanceIds = instances.map((row) => row.instanceId);
    assert.deepEqual(
      resolveRuntimeInstanceCandidates({ agent: declaration, instances, sessions: [], allowedInstanceIds }).sort(),
      ["claude-one", "zcode-one"],
    );
    assert.deepEqual(
      resolveRuntimeInstanceCandidates({
        agent: { id: "open", runtimes: [] } as RuntimeAgent,
        instances,
        sessions: [],
        allowedInstanceIds,
      }).sort(),
      ["claude-one", "codex-one", "zcode-one"],
    );
    assert.deepEqual(
      resolveRuntimeInstanceCandidates({
        agent: declaration,
        model: "GLM-5.3",
        instances,
        sessions: [],
        allowedInstanceIds,
      }),
      ["zcode-one"],
    );
    assert.throws(
      () =>
        resolveRuntimeInstanceCandidates({
          agent: declaration,
          model: "missing-model",
          instances,
          sessions: [],
          allowedInstanceIds,
        }),
      (error: unknown) => (error as { code?: string }).code === "agent_model_unavailable",
    );
  };

  case27 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-entities-window-"));
    try {
      appendLegacyAgentDeclaration(rootDir);
      // Q4 shape: dispatch-facing resolution fails as one agent with an actionable command, never a
      // raw EntitySchemaContractError and never a silent "any runtime".
      assert.throws(
        () => readAgentDeclaration({ rootDir, agentId: "legacy-worker" }),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, "agent_declaration_invalid");
          assert.match(String((error as Error).message), /runtime_type/u);
          assert.match(
            String((error as Error).message),
            /ha agent install --source harness\/agents\/legacy-worker\.json/u,
          );
          return true;
        },
      );
      // Q3 shape: installing the current shape over the legacy row is not locked out.
      const report = (await install({
        rootDir,
        kind: "agent-install",
        declaration: {
          ...agent,
          id: "legacy-worker",
          name: "Legacy Worker",
          runtimes: [
            { type: "zcode", model: "GLM-5.3" },
            { type: "claude", model: "GLM-5.3[1m]" },
          ],
        },
      })) as { readonly mode: string; readonly changed: boolean };
      assert.equal(report.mode, "apply");
      assert.equal(report.changed, true);
      const resolved = readAgentDeclaration({ rootDir, agentId: "legacy-worker" });
      assert.deepEqual(resolved.runtimes, [
        { type: "zcode", model: "GLM-5.3" },
        { type: "claude", model: "GLM-5.3[1m]" },
      ]);
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case28 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-instance-ambiguity-")),
      // dec_DA1602487428A58E8B446ECE38/CH3: only unstated cross-kind choices warn.
      runtimeInstances = [
        { instanceId: "ds-bailian", kindId: "deepseek-harness", models: ["deepseek-v4.1-flash"], enabled: true },
        { instanceId: "ds-harness-api", kindId: "codex", models: ["Deepseek-V4.1-Flash"], enabled: true },
      ],
      declaration = {
        ...agent,
        id: "lab-glm-reviewer",
        name: "Lab reviewer",
        runtimes: [
          { type: "deepseek-harness", model: "deepseek-v4.1-flash" },
          { type: "codex", model: "Deepseek-V4.1-Flash" },
        ],
      };
    try {
      const report = (await install({ rootDir, kind: "agent-install", declaration, runtimeInstances })) as {
        warnings?: readonly { readonly code: string; readonly message: string }[];
      };
      assert.equal(report.warnings?.length, 1);
      assert.equal(report.warnings?.[0]?.code, "agent_runtime_instance_ambiguous");
      assert.match(report.warnings![0]!.message, /ds-bailian/u);
      assert.match(report.warnings![0]!.message, /ds-harness-api/u);

      // validate reads a package source, so write the same declaration as an Agent package.
      const source = path.join(rootDir, "validate-source");
      writeEntity(source, declaration.id, "agent", declaration);
      const validateReport = validateAgentEntityAction({
        rootDir,
        action: { kind: "agent-validate", packageSource: path.join(source, declaration.id) },
        runtimeInstances,
      });
      assert.equal(validateReport.valid, true);
      assert.equal(validateReport.warnings?.length, 1);
      assert.equal(validateReport.warnings?.[0]?.code, "agent_runtime_instance_ambiguous");
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case29 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-unavailable-model-")),
      declaration = {
        ...agent,
        id: "gpt-family-reviewer",
        name: "GPT family reviewer",
        runtimes: [{ type: "codex", model: "gpt-6.1-astra" }],
      };
    try {
      await assert.rejects(
        () =>
          install({
            rootDir,
            kind: "agent-install",
            declaration,
            runtimeInstances: [
              { instanceId: "codex-single-family", kindId: "codex", models: ["gpt-5.6-sol"], enabled: true },
            ],
          }),
        (error: unknown) =>
          (error as { readonly code?: string }).code === "agent_model_unavailable" &&
          /ha runtime instance list/u.test(String((error as Error).message)),
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };

  case30 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-agent-fleet-scope-")),
      sharedAgent = {
        ...agent,
        id: "fleet-shared",
        scope: "shared" as const,
        runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
      },
      localAgent = { ...sharedAgent, id: "fleet-local", scope: "local" as const },
      enabledFleet = [{ instanceId: "edge-codex", kindId: "codex", models: ["gpt-5.6-sol"], enabled: true }],
      disabledFleet = [{ instanceId: "edge-codex", kindId: "codex", models: ["gpt-5.6-sol"], enabled: false }],
      source = path.join(rootDir, "source");
    try {
      writeEntity(source, sharedAgent.id, "agent", sharedAgent);
      writeEntity(source, localAgent.id, "agent", localAgent);
      await install({
        rootDir,
        kind: "agent-install",
        declaration: sharedAgent,
        runtimeInstances: [],
        fleetRuntimeInstances: enabledFleet,
      });

      const validatedShared = run({
        rootDir,
        kind: "agent-validate",
        packageSource: path.join(source, sharedAgent.id),
        runtimeInstances: [],
        fleetRuntimeInstances: enabledFleet,
      }) as { valid: boolean };
      assert.equal(validatedShared.valid, true);

      await assert.rejects(
        () =>
          install({
            rootDir,
            kind: "agent-install",
            scope: "local",
            declaration: localAgent,
            runtimeInstances: [],
            fleetRuntimeInstances: enabledFleet,
          }),
        (error: unknown) => (error as { readonly code?: string }).code === "agent_runtime_type_unavailable",
      );

      const validatedLocal = run({
        rootDir,
        kind: "agent-validate",
        packageSource: path.join(source, localAgent.id),
        runtimeInstances: [],
        fleetRuntimeInstances: enabledFleet,
      }) as { valid: boolean; issues: readonly { readonly code: string }[] };
      assert.equal(validatedLocal.valid, false);
      assert.equal(validatedLocal.issues[0]?.code, "agent_runtime_type_unavailable");

      await assert.rejects(
        () =>
          install({
            rootDir,
            kind: "agent-install",
            declaration: sharedAgent,
            runtimeInstances: [],
            fleetRuntimeInstances: disabledFleet,
          }),
        (error: unknown) => (error as { readonly code?: string }).code === "agent_runtime_type_unavailable",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  };
  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
    case19,
    case20,
    case21,
    case22,
    case23,
    case24,
    case25,
    case26,
    case27,
    case28,
    case29,
    case30,
  };
}

export function createBundledGenericAgentsCases() {
  let case0!: Wave11CaseFn;
  case0 = async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-generic-agents-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      home = path.join(parent, "home"),
      repoId = "generic-agents",
      daemonId = "generic-agents",
      instanceId = "portable-provider",
      realm = await serveKeycloak(),
      promptFile = path.join(parent, "launched-prompt.txt");
    let stop = async (): Promise<void> => {};
    t.after(async () => {
      await stop();
      await realm.close();
      removeTempRepository(parent);
    });
    mkdirSync(home);
    initIngressRepo(root, process.getuid?.() ?? 0);
    execFileSync("git", ["-C", root, "update-ref", "refs/remotes/origin/main", "HEAD"]);
    realm.bind(userRoot);
    realm.keycloak.account("owner");
    realm.keycloak.permit("owner", repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
    signInAt(userRoot, "owner");
    registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    // A real child process speaks the provider protocol without using host credentials or an API.
    const executablePath = writeProviderExecutable(
        path.join(parent, "provider.mjs"),
        `import fs from "node:fs";
if (process.argv[2] === "auth" || process.argv[2] === "login") process.exit(0);
const prompt = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(promptFile)}, prompt);
for (const frame of [
  { type: "thread.started", thread_id: "portable-worker-session" },
  { type: "item.completed", item: { id: "result", type: "agent_message", text: "portable worker completed" } },
  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }
]) console.log(JSON.stringify(frame));
`,
      ),
      daemon = await startDaemon({
        daemonId,
        userRoot,
        buildSupersessionEnabled: false,
        runtimeDiscover: () => [
          {
            installationId: "portable-installation",
            kindId: "codex",
            executablePath,
            version: "1.0.0",
            observedAt: new Date().toISOString(),
          },
        ],
      });
    assert.ok("stop" in daemon);
    stop = daemon.stop;
    const rpc = (method: string, params: JsonObject) =>
        requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000),
      run = (action: JsonObject) => rpc("repo.task.run", { repo: { repoId }, payload: { action } }),
      cli = async (expectedExit: number, ...args: string[]): Promise<JsonObject> => {
        const result = await spawnCli(["--root", root, "--json", ...args], {
          HOME: home,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null",
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_DAEMON_ID: daemonId,
          HARNESS_DAEMON_ENDPOINT: daemon.endpoint,
          HARNESS_DAEMON_REPO_ID: repoId,
        });
        assert.equal(result.status, expectedExit, `${result.stderr}\n${result.stdout}`);
        return JSON.parse(result.stdout) as JsonObject;
      };
    const configured = await rpc("daemon.runtimeInstance.create", {
      payload: {
        instanceId,
        name: "Portable provider",
        kindId: "codex",
        installationId: "portable-installation",
        providerId: "openai",
        models: ["portable-model"],
        permissionMode: "workspace-write",
        authMode: "subscription",
      },
    });
    assert.equal(configured.ok, true, JSON.stringify(configured));
    const roles = { defaultWorker: "worker", defaultReviewer: "reviewer", defaultCommander: "commander" };
    assert.equal((await cli(0, "settings", "update", "--roles", JSON.stringify(roles))).outcome, "applied");
    const created = await cli(0, "task", "create", "--title", "Portable worker dispatch", "--risk-tier", "low");
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const taskId = String(created.taskId);
    await realizeTaskPlanFixture(root, String(created.workspacePackagePath), (planPath: string) =>
      run({ kind: "doc-submit", paths: [planPath] }),
    );
    assert.equal(existsSync(path.join(root, "harness", "skills")), false);

    // Fresh repositories can use the shipped identities before installing any override.
    for (const role of ["worker", "reviewer", "commander"] as const) {
      const preview = await cli(
        0,
        "agent",
        "run",
        role,
        "--task",
        taskId,
        "--instance",
        instanceId,
        "--prompt",
        "Inspect the task.",
        "--dry-run",
      );
      assert.notEqual(preview.ok, false, JSON.stringify(preview));
      assert.equal(existsSync(promptFile), false, "dry-run must not launch the provider");
      const declaration = readBundledAgentDeclaration(role, "software/coding");
      assert.ok(declaration);
      const source = path.join(parent, `${role}.json`);
      writeFileSync(source, JSON.stringify(declaration));
      const installed = await cli(0, "agent", "install", "--source", source, "--expected-version", "0");
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      const published = await cli(
        0,
        "receipt",
        "show",
        String(installed.opId),
        "--wait",
        "git_verified,worktree_visible",
      );
      assert.equal((published.wait as JsonObject).state, "satisfied", JSON.stringify(published));
      const materialized = JSON.parse(readFileSync(path.join(root, "harness", "agents", `${role}.json`), "utf8"));
      assert.deepEqual(materialized, declaration);
      assert.deepEqual(materialized.skills, []);
      t.diagnostic(`install ${role}: ${JSON.stringify(installed)}`);
    }
    assert.equal((await cli(0, "task", "start", taskId)).outcome, "applied");
    const receipt = await cli(0, "agent", "run", "worker", "--task", taskId);
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.equal(receipt.outcome, "running", JSON.stringify(receipt));
    assert.equal(typeof receipt.dispatchId, "string", JSON.stringify(receipt));
    assert.equal(typeof receipt.runtimeSessionId, "string", JSON.stringify(receipt));
    const settled = await cli(1, "runtime", "status", String(receipt.runtimeSessionId), "--wait", "--no-stream");
    assert.equal(settled.ok, true, JSON.stringify(settled));
    // A dispatch-only provider submits no delivery: the task protocol must report that stop.
    assert.equal(settled.outcome, "stopped", JSON.stringify(settled));
    assert.equal(settled.code, "provider_exit");
    assert.equal(((settled.session as JsonObject).activity as JsonObject).exitCode, 0);
    assert.match(String((settled.result as JsonObject).text), /portable worker completed/u);
    assert.match(String(settled.reason), /worker exited without a submitted delivery/u);
    assert.match(readFileSync(promptFile, "utf8"), /# Agent Identity: worker \(worker\)/u);
    assert.match(readFileSync(promptFile, "utf8"), /# Worker Role/u);
    assert.match(readFileSync(promptFile, "utf8"), /Portable worker dispatch/u);
    assert.doesNotMatch(readFileSync(promptFile, "utf8"), /# Required Skills/u);
    const reader = makeTaskEventReader({ repoId, rootDir: root });
    try {
      const dispatched = reader
        .read()
        .events.find(
          (event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchId === receipt.dispatchId,
        );
      assert.ok(dispatched?.type === "runtime_dispatch_requested");
      assert.equal(dispatched.payload.agentId, "worker");
      assert.equal(dispatched.payload.taskId, taskId);
      assert.equal(dispatched.payload.instanceId, instanceId);
      assert.equal(dispatched.payload.definitionSnapshot?.model, "portable-model");
      assert.equal(typeof dispatched.payload.executionId, "string");
    } finally {
      await reader.drain();
    }
    t.diagnostic(`worker dispatch: ${JSON.stringify(receipt)}`);
    t.diagnostic(`worker settlement: ${JSON.stringify(settled)}`);
  };
  return { case0 };
}
