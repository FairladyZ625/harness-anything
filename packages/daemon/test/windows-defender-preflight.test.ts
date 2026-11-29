// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAddMpPreferenceCommand,
  formatWindowsDefenderAdvisory,
  isWindowsPathCoveredByExclusion,
  normalizeWindowsPathForExclusion,
  probeWindowsDefenderExclusions,
  windowsDefenderDoctorCheck,
} from "../src/daemon-host/windows-defender-preflight.ts";

test("normalizeWindowsPathForExclusion and prefix matching handle case, slashes, and directory boundaries", () => {
  assert.equal(normalizeWindowsPathForExclusion("d:/Harness-Edge/Canonical/"), "d:\\harness-edge\\canonical");
  assert.equal(
    isWindowsPathCoveredByExclusion("D:\\harness-edge\\canonical", "d:/Harness-Edge/"),
    true,
  );
  assert.equal(
    isWindowsPathCoveredByExclusion("D:\\harness-edge\\canonical", "D:\\harness-edge\\canonical"),
    true,
  );
  assert.equal(
    isWindowsPathCoveredByExclusion("D:\\harness-edge-other\\canonical", "D:\\harness-edge"),
    false,
    "prefix matching must respect directory boundaries",
  );
  assert.equal(isWindowsPathCoveredByExclusion("D:\\harness-edge\\canonical", "D:\\"), true);
});

test("admin mode reports covered when parent exclusions match userRoot, repoRoot, and tmpDir", async () => {
  const result = await probeWindowsDefenderExclusions({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "D:\\harness-edge\\canonical",
    tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp",
    runProbe: async ({ drives }) => {
      assert.deepEqual([...drives].sort(), ["C", "D"]);
      return {
        ok: true,
        stdout: JSON.stringify({
          isAdmin: true,
          realTimeProtectionEnabled: true,
          exclusions: [
            "c:/users/alice/.harness/",
            "D:\\harness-edge",
            "C:\\Users\\ALICE\\AppData\\Local\\Temp",
          ],
          exclusionError: null,
          drives: [
            { drive: "C", fs: "NTFS" },
            { drive: "D", fs: "ReFS" },
          ],
        }),
      };
    },
  });

  assert.equal(result.skipped, false);
  assert.equal(result.status, "covered");
  assert.equal(result.isAdmin, true);
  assert.equal(result.realTimeProtectionEnabled, true);
  assert.deepEqual(result.missingPaths, []);
  assert.equal(result.remediationCommand, null);
  assert.equal(result.paths.length, 3);
  assert.equal(result.paths.find((item) => item.labels.includes("repoRoot"))?.isReFs, true);
  assert.equal(result.paths.find((item) => item.labels.includes("userRoot"))?.filesystem, "NTFS");
  assert.equal(formatWindowsDefenderAdvisory(result), null);

  const doctor = await windowsDefenderDoctorCheck({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "D:\\harness-edge\\canonical",
    tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp",
    runProbe: async () => ({
      ok: true,
      stdout: JSON.stringify({
        isAdmin: true,
        realTimeProtectionEnabled: true,
        exclusions: ["C:\\Users\\alice\\.harness", "D:\\harness-edge", "C:\\Users\\alice\\AppData\\Local\\Temp"],
        exclusionError: null,
        drives: [
          { drive: "C", fs: "NTFS" },
          { drive: "D", fs: "ReFS" },
        ],
      }),
    }),
  });
  assert.equal(doctor.id, "windows-defender-exclusion");
  assert.equal(doctor.status, "ok");
  assert.equal(doctor.count, 0);
});

test("admin mode flags missing paths such as %USERPROFILE%\\.harness and emits exact Add-MpPreference command", async () => {
  const doctor = await windowsDefenderDoctorCheck({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "E:\\harness-edge\\canonical",
    tmpDir: "C:\\Users\\alice\\AppData\\Local\\Temp",
    runProbe: async () => ({
      ok: true,
      stdout: JSON.stringify({
        isAdmin: true,
        realTimeProtectionEnabled: true,
        exclusions: ["E:\\harness-edge", "C:\\Users\\alice\\AppData\\Local\\Temp"],
        exclusionError: null,
        drives: [
          { drive: "C", fs: "NTFS" },
          { drive: "E", fs: "ReFS" },
        ],
      }),
    }),
  });

  assert.equal(doctor.status, "warn");
  assert.equal(doctor.count, 1);
  assert.match(doctor.summary, /missing 1 path/u);
  assert.match(doctor.summary, /userRoot=C:\\Users\\alice\\\.harness \[NTFS\]/u);
  assert.match(doctor.next, /Add-MpPreference -ExclusionPath 'C:\\Users\\alice\\\.harness'/u);
  assert.doesNotMatch(doctor.next, /E:\\harness-edge\\canonical/u);
});

test("non-admin sentinel and Access is denied degrade gracefully to unverifiable_non_admin without throwing", async () => {
  for (const probePayload of [
    {
      isAdmin: false,
      realTimeProtectionEnabled: true,
      exclusions: ["N/A: Must be an administrator to view exclusions"],
      exclusionError: null,
      drives: [
        { drive: "C", fs: "NTFS" },
        { drive: "E", fs: "ReFS" },
      ],
    },
    {
      isAdmin: false,
      realTimeProtectionEnabled: true,
      exclusions: [],
      exclusionError: "ERROR: Access is denied.",
      drives: [
        { drive: "C", fs: "NTFS" },
        { drive: "E", fs: "ReFS" },
      ],
    },
  ]) {
    const result = await probeWindowsDefenderExclusions({
      platform: "win32",
      userRoot: "C:\\Users\\alice\\.harness",
      repoRoot: "E:\\harness-edge\\canonical",
      tmpDir: "E:\\tmp-work",
      env: { HARNESS_TEMP_DIR: "E:\\tmp-work" },
      runProbe: async () => ({ ok: true, stdout: JSON.stringify(probePayload) }),
    });

    assert.equal(result.skipped, false);
    assert.equal(result.status, "unverifiable_non_admin");
    assert.equal(result.isAdmin, false);
    assert.equal(result.realTimeProtectionEnabled, true);
    assert.match(result.summary, /NTFS/u);
    assert.match(result.summary, /ReFS \/ Dev Drive/u);
    assert.equal(
      result.remediationCommand,
      buildAddMpPreferenceCommand(["C:\\Users\\alice\\.harness", "E:\\harness-edge\\canonical", "E:\\tmp-work"]),
    );
    assert.match(
      result.remediationCommand ?? "",
      /Add-MpPreference -ExclusionPath 'C:\\Users\\alice\\\.harness','E:\\harness-edge\\canonical','E:\\tmp-work'/u,
    );

    const doctor = await windowsDefenderDoctorCheck({
      platform: "win32",
      userRoot: "C:\\Users\\alice\\.harness",
      repoRoot: "E:\\harness-edge\\canonical",
      tmpDir: "E:\\tmp-work",
      runProbe: async () => ({ ok: true, stdout: JSON.stringify(probePayload) }),
    });
    assert.equal(doctor.status, "warn");
    assert.equal(doctor.count, 3);
    assert.match(doctor.next, /Add-MpPreference -ExclusionPath/u);
  }
});

test("non-Windows platforms skip with zero subprocess overhead", async () => {
  let invoked = false;
  for (const platform of ["linux", "darwin"] as const) {
    const result = await probeWindowsDefenderExclusions({
      platform,
      userRoot: "/home/alice/.harness",
      repoRoot: "/home/alice/repo",
      tmpDir: "/tmp",
      runProbe: async () => {
        invoked = true;
        return { ok: true, stdout: "{}" };
      },
    });
    assert.equal(invoked, false);
    assert.equal(result.skipped, true);
    assert.equal(result.status, "skipped");
    assert.equal(result.remediationCommand, null);
    assert.equal(formatWindowsDefenderAdvisory(result), null);
  }
});

test("probe timeout, missing PowerShell, or thrown error degrades silently without blocking", async () => {
  const timeoutResult = await probeWindowsDefenderExclusions({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "C:\\repo",
    tmpDir: "C:\\Temp",
    timeoutMs: 250,
    runProbe: async () => ({ ok: false, timedOut: true, errorCode: "ETIMEDOUT", errorMessage: "timed out" }),
  });
  assert.equal(timeoutResult.status, "probe_failed");
  assert.match(timeoutResult.probeError ?? "", /timed out after 250ms/u);
  assert.match(timeoutResult.remediationCommand ?? "", /Add-MpPreference -ExclusionPath/u);

  const thrownDoctor = await windowsDefenderDoctorCheck({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "C:\\repo",
    tmpDir: "C:\\Temp",
    runProbe: async () => {
      throw Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(thrownDoctor.status, "indeterminate");
  assert.equal(thrownDoctor.count, 0);
  assert.match(thrownDoctor.summary, /ENOENT/u);
});

test("HARNESS_TEMP_DIR is picked up and duplicate paths are merged cleanly", async () => {
  const result = await probeWindowsDefenderExclusions({
    platform: "win32",
    userRoot: "C:\\Users\\alice\\.harness",
    repoRoot: "C:\\Users\\alice\\.harness",
    env: { HARNESS_TEMP_DIR: "D:\\custom-tmp" },
    runProbe: async () => ({
      ok: true,
      stdout: JSON.stringify({
        isAdmin: true,
        realTimeProtectionEnabled: false,
        exclusions: [],
        exclusionError: null,
        drives: [
          { drive: "C", fs: "NTFS" },
          { drive: "D", fs: "ReFS" },
        ],
      }),
    }),
  });
  assert.equal(result.paths.length, 2);
  assert.deepEqual(result.paths[0]?.labels, ["userRoot", "repoRoot"]);
  assert.equal(result.paths[1]?.path, "D:\\custom-tmp");
  assert.equal(formatWindowsDefenderAdvisory(result), null, "disabled real-time protection must stay quiet");
});
