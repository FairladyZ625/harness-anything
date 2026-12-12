// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import {
  runtimeInstanceDispatchModels,
  runtimeInstanceModelCatalogWarning,
} from "../src/domain/runtime-instance-contract.ts";

test("a lagging model/list cannot veto configured Codex models or add unconfigured ones", () => {
  const models = ["gpt-6.3-astra"],
    availableModels = ["gpt-6.2-sol"];
  assert.deepEqual(runtimeInstanceDispatchModels({ models, availableModels }), models);
  for (const credentialSource of ["operator", "instance"] as const) {
    const account = { kindId: "codex", credentialSource, models, availableModels };
    assert.deepEqual(runtimeInstanceDispatchModels(account), models);
    const both = [...models, ...availableModels];
    assert.deepEqual(runtimeInstanceDispatchModels({ ...account, models: both }), both);
  }
});

test("independent accounts need a probe and tier-specific catalogs retain their entitlement boundary", () => {
  const account = { credentialSource: "instance" as const, models: ["new"] };
  assert.deepEqual(runtimeInstanceDispatchModels({ ...account, kindId: "codex" }), []);
  assert.deepEqual(runtimeInstanceDispatchModels({ ...account, kindId: "agy", availableModels: ["old"] }), []);
});

test("model warnings need an observation and ignore case and unselected provider models", () => {
  const instance = { instanceId: "test", kindId: "codex", models: ["Astra"] };
  assert.equal(runtimeInstanceModelCatalogWarning(instance), "");
  assert.equal(runtimeInstanceModelCatalogWarning({ ...instance, availableModels: ["astra", "sol"] }), "");
  assert.equal(runtimeInstanceModelCatalogWarning({ ...instance, models: [], availableModels: ["sol"] }), "");
});
