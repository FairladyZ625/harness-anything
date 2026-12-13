// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { INITIAL_SETTINGS_V1, resolveCompletionContract } from "@harness-anything/kernel";
import { simulateVerticalPackage } from "../src/index.ts";
import { createRuntime, validatePresetPackage, validateVerticalSource } from "../src/preset-resolver.ts";
import { defaultAssets, defaultBundled } from "../src/preset-resolver-common.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const presetDir = path.join(defaultBundled, "live-acceptance");
const sampleDir = path.join(presetDir, "samples", "live-acceptance-proof");
const scriptPath = path.join(presetDir, "checks", "verify-live-proof.mjs");

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function loadSampleArtifacts(filePath: string): Record<string, string> {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { artifacts: Record<string, unknown> };
  const result: Record<string, string> = {};
  for (const [artifactPath, body] of Object.entries(parsed.artifacts)) {
    result[artifactPath] = typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`;
  }
  return result;
}

test("live-acceptance preset validates cleanly, preserves standard-task baseline, and resolves completion contract", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-live-acceptance-contract-"));
  try {
    const presetReport = validatePresetPackage({ source: presetDir });
    assert.equal(presetReport.valid, true, JSON.stringify(presetReport.issues));

    const verticalReport = validateVerticalSource({
      source: defaultAssets,
      presetId: "live-acceptance",
      userRoot,
    });
    assert.equal(verticalReport.valid, true, JSON.stringify(verticalReport.issues));

    const runtime = createRuntime({ userRoot });
    const standardBaseline = await runtime.resolver.resolve({
      presetId: "standard-task",
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      purpose: "task-create",
    });
    assert.equal(standardBaseline.ok, true);
    if (standardBaseline.ok) assert.deepEqual(standardBaseline.snapshot.profile.completionGateIds, []);

    const gui = await runtime.resolver.resolve({
      presetId: "gui-development",
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      purpose: "task-create",
    });
    assert.equal(gui.ok, true);
    if (gui.ok) assert.deepEqual(gui.snapshot.profile.completionGateIds, ["live-acceptance-proof"]);

    const live = await runtime.resolver.resolve({
      presetId: "live-acceptance",
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      purpose: "task-create",
    });
    assert.equal(live.ok, true);
    if (!live.ok) return;

    assert.deepEqual(live.snapshot.profile.completionGateIds, ["live-acceptance-proof"]);
    assert.ok(live.snapshot.completionPackages["software-coding/live-acceptance-proof"]);

    const resolvedContract = resolveCompletionContract(
      live.snapshot.profile.completionGateIds,
      { gates: INITIAL_SETTINGS_V1.gates, closeout: INITIAL_SETTINGS_V1.closeout },
      { digest: live.snapshot.digest, completion: live.snapshot.completion },
    );
    assert.equal(resolvedContract.ok, true);
    if (!resolvedContract.ok) return;

    assert.equal(resolvedContract.contract.gates.length, 1);
    const gate = resolvedContract.contract.gates[0]!;
    assert.equal(gate.gateId, "live-acceptance-proof");
    assert.equal(gate.appliesTo, "submission");
    assert.deepEqual(gate.subjects, ["artifacts/live-proof-manifest.json"]);
    assert.equal(gate.witness.kind, "command");
    assert.deepEqual(Object.keys(gate.bindings ?? {}).sort(), [
      "brokenImages",
      "commitSha",
      "consoleErrors",
      "externalRequests",
      "generatedAt",
      "http5xx",
      "localPathLeaks",
      "mockMode",
      "multiTenantEnabled",
      "pageErrors",
      "runningProcessCommit",
      "schema",
      "secretLeaks",
      "startedAt",
    ]);

    const presetDoc = readFileSync(path.join(presetDir, "PRESET.md"), "utf8");
    assert.match(presetDoc, /live-proof-manifest\/v1/u);
    assert.match(presetDoc, /verify-live-proof\.mjs/u);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("verify-live-proof script enforces all seven anti-forgery invariants and four-line diagnostics", () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "ha-verify-live-proof-script-")),
    commitSha = "a".repeat(40),
    shot1 =
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#4a7c59"/></svg>\n',
    shot2 =
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#4a6b8a"/></svg>\n',
    shot1Sha = sha256(shot1),
    shot2Sha = sha256(shot2);

  const runScript = (
    manifestRaw: string,
    opts?: {
      codeCommitSha?: string | null;
      extraArtifacts?: Record<string, string>;
      subjectPath?: string;
      omitManifestSubject?: boolean;
    },
  ) => {
    const inputDir = path.join(sandbox, "input");
    mkdirSync(inputDir, { recursive: true });
    const manifestFile = path.join(inputDir, "manifest.json");
    writeFileSync(manifestFile, manifestRaw, "utf8");
    const artifacts: Array<{ path: string; revision: number; blobSha256: string; file: string }> = [];
    const manifestSubjectPath = opts?.subjectPath ?? "tasks/task-live/artifacts/live-proof-manifest.json";
    if (!opts?.omitManifestSubject) {
      artifacts.push({
        path: manifestSubjectPath,
        revision: 1,
        blobSha256: sha256(manifestRaw),
        file: manifestFile,
      });
    }
    const extraArtifacts = opts?.extraArtifacts ?? {
      "artifacts/screenshots/step-1.svg": shot1,
      "artifacts/screenshots/step-2.svg": shot2,
    };
    let idx = 0;
    for (const [logicalPath, content] of Object.entries(extraArtifacts)) {
      const f = path.join(inputDir, `extra-${idx++}`);
      writeFileSync(f, content, "utf8");
      artifacts.push({
        path: `tasks/task-live/${logicalPath}`,
        revision: 1,
        blobSha256: sha256(content),
        file: f,
      });
    }
    const subjects = opts?.omitManifestSubject ? [] : [artifacts[0]!];
    const witnessPath = path.join(inputDir, "witness.json");
    writeFileSync(
      witnessPath,
      JSON.stringify({
        schema: "witness-input/v1",
        code:
          opts?.codeCommitSha === null
            ? null
            : { commitSha: opts?.codeCommitSha ?? commitSha, directory: "input/code" },
        subjects,
        artifacts,
      }),
      "utf8",
    );
    const stdout = execFileSync(
      process.execPath,
      ["--permission", `--allow-fs-read=${sandbox}/*`, `--allow-fs-read=${path.dirname(scriptPath)}/*`, scriptPath],
      {
        cwd: sandbox,
        encoding: "utf8",
        env: { ...process.env, HA_PRESET_INPUT: JSON.stringify({ witnessInput: witnessPath }) },
      },
    );
    const parsed = JSON.parse(stdout) as {
      schema: string;
      produces: Array<{
        capabilityId: string;
        payload: {
          result: "pass" | "fail";
          subjects: Array<{ path: string }>;
          predicateType: string;
          predicate: Record<string, unknown>;
          diagnostic: string;
        };
      }>;
    };
    assert.equal(parsed.schema, "preset-script-result/v1");
    assert.equal(parsed.produces[0]?.capabilityId, "completion-witness");
    const payload = parsed.produces[0]!.payload;
    if (payload.result === "fail") {
      assert.ok(Buffer.byteLength(stdout, "utf8") < 1024, `fail frame >= 1024B: ${Buffer.byteLength(stdout, "utf8")}`);
      assert.match(payload.diagnostic, /^\[门禁 live-acceptance-proof\] 违反：/u);
      assert.match(payload.diagnostic, /\n依据：dec_05DBFA5824232BAEC18EB45430\/CH1\n/u);
      assert.match(
        payload.diagnostic,
        /\n规范：packages\/preset\/assets\/software-coding\/presets\/live-acceptance\/PRESET\.md\n/u,
      );
      assert.match(payload.diagnostic, /\n修复：/u);
    }
    return payload;
  };

  const baseManifest = () => ({
    schema: "live-proof-manifest/v1",
    commitSha,
    generatedAt: "2026-12-13T00:05:00.000Z",
    mockMode: "none",
    runtimeTarget: {
      surface: "gui",
      baseUrl: "http://127.0.0.1:4173",
      startedAt: "2026-12-13T00:00:00.000Z",
      runningProcessCommit: commitSha,
      multiTenant: { enabled: true, isolationMode: "force-rls" },
    },
    connectivityProbes: [
      { id: "healthz", kind: "http", target: "http://127.0.0.1:4173/healthz", statusCode: 200, ok: true },
    ],
    outcomeWalkthrough: {
      title: "E2E Verification",
      steps: [
        {
          id: "step-1",
          title: "Load workspace",
          status: "PASS",
          surface: "gui",
          screenshot: "artifacts/screenshots/step-1.svg",
          screenshotSha256: shot1Sha,
        },
        {
          id: "step-2",
          title: "Persist record",
          status: "PASS",
          surface: "gui",
          screenshot: "artifacts/screenshots/step-2.svg",
          screenshotSha256: shot2Sha,
        },
      ],
    },
    negativeProbes: [
      {
        id: "cross-tenant",
        category: "tenant-isolation",
        target: "GET http://127.0.0.1:4173/api/tenants/b/items",
        expectedStatus: 403,
        actualStatus: 403,
        ok: true,
      },
    ],
    selfcheck: {
      checkedAt: "2026-12-13T00:04:00.000Z",
      consoleErrors: 0,
      pageErrors: 0,
      http5xx: 0,
      brokenImages: 0,
      externalRequests: 0,
      localPathLeaks: 0,
      secretLeaks: 0,
    },
  });

  try {
    // Positive with frozen code commitSha
    const pass = runScript(JSON.stringify(baseManifest()));
    assert.equal(pass.result, "pass", pass.diagnostic);
    assert.equal(pass.predicate.connectivityProbeCount, 1);
    assert.equal(pass.predicate.stepCount, 2);
    assert.equal(pass.predicate.tenantIsolationPassed, true);

    // Positive with CLI surface (no screenshots) and multi-tenant disabled
    const cliManifest = baseManifest();
    cliManifest.runtimeTarget.surface = "cli";
    cliManifest.runtimeTarget.multiTenant.enabled = false;
    cliManifest.negativeProbes = [];
    cliManifest.outcomeWalkthrough.steps = [
      { id: "cli-1", title: "Run CLI probe", status: "PASS", surface: "cli" } as never,
    ];
    assert.equal(runScript(JSON.stringify(cliManifest), { extraArtifacts: {} }).result, "pass");

    // Missing or archive-only manifest fails
    assert.equal(runScript(JSON.stringify(baseManifest()), { omitManifestSubject: true }).result, "fail");
    assert.equal(
      runScript(JSON.stringify(baseManifest()), {
        subjectPath: "tasks/task-live/artifacts/archive/artifacts/live-proof-manifest.json",
      }).result,
      "fail",
    );

    // Duplicate top-level key fails
    const dupRaw = `{"schema":"live-proof-manifest/v1","schema":"live-proof-manifest/v1","commitSha":"${commitSha}"}`;
    assert.match(runScript(dupRaw).diagnostic, /Duplicate top-level key "schema"/u);

    // Invariant 1: runningProcessCommit mismatch against frozen commitSha
    const staleProcess = baseManifest();
    staleProcess.runtimeTarget.runningProcessCommit = "b".repeat(40);
    assert.match(
      runScript(JSON.stringify(staleProcess)).diagnostic,
      /runningProcessCommit does not match frozen commitSha/u,
    );

    // Even if manifest.commitSha AND runningProcessCommit both lie, frozen witness.code.commitSha catches it
    const forgedBoth = baseManifest();
    forgedBoth.commitSha = "c".repeat(40);
    forgedBoth.runtimeTarget.runningProcessCommit = "c".repeat(40);
    assert.match(runScript(JSON.stringify(forgedBoth)).diagnostic, /commitSha does not match frozen commitSha/u);

    // Invariant 2: generatedAt < runtimeTarget.startedAt
    const staleTime = baseManifest();
    staleTime.generatedAt = "2026-12-12T23:59:59.000Z";
    assert.match(runScript(JSON.stringify(staleTime)).diagnostic, /predates runtimeTarget\.startedAt/u);

    // Invariant 3: forbidden mockMode
    const badMock = baseManifest();
    badMock.mockMode = "full-mock";
    assert.match(runScript(JSON.stringify(badMock)).diagnostic, /mockMode/u);

    // Invariant 4: 0 connectivityProbes and failed probe
    const noProbes = baseManifest();
    noProbes.connectivityProbes = [];
    assert.match(runScript(JSON.stringify(noProbes)).diagnostic, /connectivityProbes/u);

    const failedProbe = baseManifest();
    failedProbe.connectivityProbes[0]!.ok = false;
    assert.match(runScript(JSON.stringify(failedProbe)).diagnostic, /connectivityProbes\[0\] failed/u);

    // Invariant 5: non-PASS step, missing screenshot, wrong SHA-256, duplicate screenshot bytes
    const failStep = baseManifest();
    failStep.outcomeWalkthrough.steps[1]!.status = "FAIL";
    assert.match(runScript(JSON.stringify(failStep)).diagnostic, /status must equal "PASS"/u);

    const missingShot = baseManifest();
    assert.match(
      runScript(JSON.stringify(missingShot), { extraArtifacts: { "artifacts/screenshots/step-1.svg": shot1 } })
        .diagnostic,
      /missing from submitted artifacts/u,
    );

    const badHash = baseManifest();
    badHash.outcomeWalkthrough.steps[1]!.screenshotSha256 = "0".repeat(64);
    assert.match(runScript(JSON.stringify(badHash)).diagnostic, /SHA-256 mismatch/u);

    const dupShot = baseManifest();
    dupShot.outcomeWalkthrough.steps[1]!.screenshotSha256 = shot1Sha;
    assert.match(
      runScript(JSON.stringify(dupShot), {
        extraArtifacts: {
          "artifacts/screenshots/step-1.svg": shot1,
          "artifacts/screenshots/step-2.svg": shot1,
        },
      }).diagnostic,
      /Duplicate screenshot SHA-256/u,
    );

    // Invariant 6: each of the 7 selfcheck fields > 0 fails
    for (const field of [
      "consoleErrors",
      "pageErrors",
      "http5xx",
      "brokenImages",
      "externalRequests",
      "localPathLeaks",
      "secretLeaks",
    ] as const) {
      const m = baseManifest();
      m.selfcheck[field] = 1;
      assert.match(runScript(JSON.stringify(m)).diagnostic, new RegExp(`selfcheck\\.${field}=1 must be 0`, "u"));
    }

    // Invariant 6b: HTML external link leak & local path leak even if counters lie and claim 0
    const htmlLeak = baseManifest();
    (htmlLeak.selfcheck as Record<string, unknown>).htmlPath = "artifacts/acceptance-proof.html";
    assert.match(
      runScript(JSON.stringify(htmlLeak), {
        extraArtifacts: {
          "artifacts/screenshots/step-1.svg": shot1,
          "artifacts/screenshots/step-2.svg": shot2,
          "artifacts/acceptance-proof.html": '<img src="https://evil.example.com/pixel.png">',
        },
      }).diagnostic,
      /External URL leak/u,
    );

    const pathLeak = baseManifest();
    (pathLeak.outcomeWalkthrough.steps[0] as Record<string, unknown>).caption = "C:\\Users\\alice\\secret\\shot.png";
    assert.match(runScript(JSON.stringify(pathLeak)).diagnostic, /Local filesystem path leak/u);

    // Invariant 7: multi-tenant enabled without passing tenant-isolation negative probe
    const noTenantNeg = baseManifest();
    noTenantNeg.negativeProbes = [];
    assert.match(runScript(JSON.stringify(noTenantNeg)).diagnostic, /tenant-isolation/u);

    const failedTenantNeg = baseManifest();
    failedTenantNeg.negativeProbes[0]!.ok = false;
    assert.match(runScript(JSON.stringify(failedTenantNeg)).diagnostic, /negativeProbes\[0\] failed/u);
  } finally {
    removeTempRepository(sandbox);
  }
});

test("vertical simulate passes positive fixture and blocks all seven anti-forgery negative classes with gate_witness_missing", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-live-acceptance-simulate-"));
  try {
    // 1. Default bundled simulation (reads presets/live-acceptance/samples/live-acceptance-proof/{positive,negative}.json)
    const defaultReport = await simulateVerticalPackage({
      rootDir: repoRoot,
      source: "software/coding",
      presetId: "live-acceptance",
      userRoot,
    });
    assert.equal(defaultReport.ok, true, JSON.stringify(defaultReport, null, 2));
    assert.equal(defaultReport.zeroLedgerWrites, true);
    assert.equal(defaultReport.gates.length, 1);
    const defaultGate = defaultReport.gates[0]!;
    assert.equal(defaultGate.gateId, "live-acceptance-proof");
    assert.equal(defaultGate.positive.result, "pass");
    assert.deepEqual(defaultGate.positive.predicateIssues, []);
    assert.equal(defaultGate.negative.result, "fail");
    assert.equal(defaultGate.negative.blockerCode, "gate_witness_missing");
    assert.equal(existsSync(path.join(repoRoot, "harness/tasks/task_sim_regular_0001")), false);

    // 2. All seven named negative cheat classes
    const positiveArtifacts = loadSampleArtifacts(path.join(sampleDir, "positive.json"));
    const negativeCases = [
      "negative-stale-commit.json",
      "negative-duplicate-screenshot.json",
      "negative-zero-connectivity.json",
      "negative-console-5xx-errors.json",
      "negative-missing-tenant-isolation.json",
      "negative-external-link-leak.json",
      "negative-local-path-leak.json",
    ] as const;

    for (const fileName of negativeCases) {
      const negativeArtifacts = loadSampleArtifacts(path.join(sampleDir, "negatives", fileName));
      const report = await simulateVerticalPackage({
        rootDir: repoRoot,
        source: "software/coding",
        presetId: "live-acceptance",
        userRoot,
        samplePayloads: {
          "live-acceptance-proof": {
            positive: positiveArtifacts,
            negative: negativeArtifacts,
          },
        },
      });
      assert.equal(report.ok, true, `${fileName}: ${JSON.stringify(report.diagnostics)}`);
      assert.equal(report.zeroLedgerWrites, true);
      const gate = report.gates.find((g) => g.gateId === "live-acceptance-proof");
      assert.ok(gate, fileName);
      assert.equal(gate.positive.ok, true, `${fileName} positive`);
      assert.equal(gate.positive.result, "pass", `${fileName} positive result`);
      assert.deepEqual(gate.positive.predicateIssues, [], `${fileName} predicateIssues`);
      assert.equal(gate.negative.ok, true, `${fileName} negative`);
      assert.equal(gate.negative.result, "fail", `${fileName} negative result`);
      assert.equal(gate.negative.blockerCode, "gate_witness_missing", `${fileName} blockerCode`);
    }
  } finally {
    removeTempRepository(userRoot);
  }
});
