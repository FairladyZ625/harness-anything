// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const codexWitness: RuntimeInstallationWitness = {
  installationId: "codex_show_probe_cache",
  kindId: "codex",
  executablePath: "/opt/not-a-real/codex",
  executableEntryPath: "/opt/not-a-real/codex",
  version: "codex 1.2.3",
  observedAt: "2026-12-11T00:00:00.000Z",
};

test("daemon.runtimeInstance.show reuses cached installation witness on --probe and never scans on non-probe", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-show-probe-cache-"));
  const userRoot = path.join(parent, "user");
  let discoveries = 0;
  const availableWitnesses: readonly RuntimeInstallationWitness[] = [codexWitness];
  const host = await openDaemonHost({
    daemonId: "runtime-show-probe-cache",
    userRoot,
    runtimeDiscover: () => {
      discoveries += 1;
      return availableWitnesses;
    },
  });
  try {
    await host.attachmentsSettled();

    // Create a subscription instance and an api-key instance (each create witnesses once).
    const createdSub = (await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-sub",
        name: "Codex Sub",
        kindId: "codex",
        installationId: codexWitness.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      },
      auth,
    )) as Record<string, unknown>;
    assert.equal(createdSub.ok, true, JSON.stringify(createdSub));

    const createdKey = (await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-key",
        name: "Codex Key",
        kindId: "codex",
        installationId: codexWitness.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "api-key",
        credentialRef: "credential:v1:codex-key",
      },
      auth,
    )) as Record<string, unknown>;
    assert.equal(createdKey.ok, true, JSON.stringify(createdKey));
    assert.equal(discoveries, 2);

    // Non-probe show must perform 0 installation scans.
    discoveries = 0;
    const plainShow = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-sub" },
      auth,
    )) as Record<string, unknown>;
    assert.equal(plainShow.ok, true, JSON.stringify(plainShow));
    assert.equal(discoveries, 0, "non-probe show must never call refreshInstallations");

    // --probe show with a cached witness must perform 0 installation scans for both auth modes.
    const probedSub = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-sub", probe: true },
      auth,
    )) as Record<string, unknown>;
    assert.equal(probedSub.ok, true, JSON.stringify(probedSub));
    assert.equal(discoveries, 0, "show --probe must reuse cached witness for subscription instance");

    const probedKey = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-key", probe: true },
      auth,
    )) as Record<string, unknown>;
    assert.equal(probedKey.ok, true, JSON.stringify(probedKey));
    assert.equal(discoveries, 0, "show --probe must reuse cached witness for api-key instance");

    // --probe show for an unknown instance must not waste a full 21-CLI scan.
    await assert.rejects(
      host.runtimeInstance("daemon.runtimeInstance.show", { instanceId: "does-not-exist", probe: true }, auth),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_instance_not_found",
    );
    assert.equal(discoveries, 0, "show --probe for unknown instance must not scan installations");

    // Fresh daemon with empty in-memory witness cache: first show --probe refreshes once, second reuses cache.
    await host.close();
    discoveries = 0;
    const coldHost = await openDaemonHost({
      daemonId: "runtime-show-probe-cold",
      userRoot,
      runtimeDiscover: () => {
        discoveries += 1;
        return availableWitnesses;
      },
    });
    try {
      await coldHost.attachmentsSettled();
      assert.equal(discoveries, 0);

      const firstColdProbe = (await coldHost.runtimeInstance(
        "daemon.runtimeInstance.show",
        { instanceId: "codex-key", probe: true },
        auth,
      )) as Record<string, unknown>;
      assert.equal(firstColdProbe.ok, true, JSON.stringify(firstColdProbe));
      assert.equal(discoveries, 1, "cold show --probe refreshes missing witness once");

      const secondColdProbe = (await coldHost.runtimeInstance(
        "daemon.runtimeInstance.show",
        { instanceId: "codex-sub", probe: true },
        auth,
      )) as Record<string, unknown>;
      assert.equal(secondColdProbe.ok, true, JSON.stringify(secondColdProbe));
      assert.equal(discoveries, 1, "subsequent show --probe reuses the cached witness");
    } finally {
      await coldHost.close();
    }
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
