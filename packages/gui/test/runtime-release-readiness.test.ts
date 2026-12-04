// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import {
  harnessRuntimeReleaseReadiness,
  validateRuntimeReleaseReadiness,
  type RuntimeReleaseReadinessPolicy,
} from "../src/index.ts";

test("runtime release readiness policy covers source, check, package smoke and GUI build", () => {
  const result = validateRuntimeReleaseReadiness(harnessRuntimeReleaseReadiness);
  assert.deepEqual(result, { ok: true, errors: [] });
  assert.equal(harnessRuntimeReleaseReadiness.currentStatus, "macos-local-v1-release-candidate");
  assert.deepEqual(harnessRuntimeReleaseReadiness.supportedNodeMajors, [24, 26]);
  assert.deepEqual(harnessRuntimeReleaseReadiness.commands.map((command) => command.surface).sort(), [
    "full-check",
    "gui-build",
    "package-smoke",
    "pr-check",
    "source-run",
  ]);
  assert.deepEqual(
    Object.fromEntries(harnessRuntimeReleaseReadiness.commands.map((command) => [command.surface, command.command])),
    {
      "source-run": "node packages/cli/src/index.ts --help",
      "full-check": "npm run check",
      "pr-check": "npm run check:pr",
      "package-smoke": "npm run harness:smoke-cli-package",
      "gui-build": "npm run -w @harness-anything/gui build",
    },
  );
  assert.deepEqual(harnessRuntimeReleaseReadiness.releaseBoundary, {
    packagesPrivateExceptPublicReady: true,
    internalWorkspaceVersion: "0.0.1",
    productVersion: "0.1.0",
    publicReadyPackageVersion: "0.1.0",
    npmReleaseClaimed: false,
    signedInstallersShipped: false,
    notarizedBuildsShipped: false,
    autoUpdateShipped: false,
    releaseFeedsShipped: false,
    releaseArtifactsPublished: false,
  });
});

test("runtime release readiness rejects missing Node 26 coverage", () => {
  const policy = clonePolicy();
  policy.supportedNodeMajors = [24, 24] as unknown as RuntimeReleaseReadinessPolicy["supportedNodeMajors"];

  assert.deepEqual(
    validateRuntimeReleaseReadiness(policy).errors.map((error) => error.code),
    ["missing_node_coverage"],
  );
});

test("runtime release readiness rejects shipped release artifacts before release work", () => {
  const policy = clonePolicy();
  policy.releaseBoundary = {
    ...policy.releaseBoundary,
    signedInstallersShipped: true,
  } as RuntimeReleaseReadinessPolicy["releaseBoundary"];

  assert.deepEqual(
    validateRuntimeReleaseReadiness(policy).errors.map((error) => error.code),
    ["invalid_release_boundary"],
  );
});

function clonePolicy(): RuntimeReleaseReadinessPolicy & {
  supportedNodeMajors: RuntimeReleaseReadinessPolicy["supportedNodeMajors"];
  releaseBoundary: RuntimeReleaseReadinessPolicy["releaseBoundary"];
} {
  return structuredClone(harnessRuntimeReleaseReadiness);
}

test("runtime readiness rejects every unshipped release claim without narrowing Node coverage", () => {
  for (const [field, value] of [
    ["packagesPrivateExceptPublicReady", false],
    ["internalWorkspaceVersion", "0.0.2"],
    ["productVersion", "0.2.0"],
    ["publicReadyPackageVersion", "0.2.0"],
    ["npmReleaseClaimed", true],
    ["signedInstallersShipped", true],
    ["notarizedBuildsShipped", true],
    ["autoUpdateShipped", true],
    ["releaseFeedsShipped", true],
    ["releaseArtifactsPublished", true],
  ] as const) {
    const candidate = {
      ...harnessRuntimeReleaseReadiness,
      releaseBoundary: { ...harnessRuntimeReleaseReadiness.releaseBoundary, [field]: value },
    } as RuntimeReleaseReadinessPolicy;
    assert.deepEqual(
      validateRuntimeReleaseReadiness(candidate).errors.map(({ code }) => code),
      ["invalid_release_boundary"],
      field,
    );
  }
  const additionalMajor = {
    ...harnessRuntimeReleaseReadiness,
    supportedNodeMajors: [24, 26, 28],
  } as unknown as RuntimeReleaseReadinessPolicy;
  assert.equal(validateRuntimeReleaseReadiness(additionalMajor).ok, true);
});

test("runtime readiness rejects runtime kinds missing unsettled-turn continuation or unsupported reason", () => {
  const result = validateRuntimeReleaseReadiness(harnessRuntimeReleaseReadiness, [
    { kindId: "agy", unsettledTurnContinuation: { maxContinuations: 3 } },
    { kindId: "zcode", unsettledTurnContinuationUnsupportedReason: "Argv prompt only." },
    { kindId: "unverified-kind" },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.errors.map((error) => ({ code: error.code, kindId: error.kindId })),
    [{ code: "missing_unsettled_turn_continuation", kindId: "unverified-kind" }],
  );
});
