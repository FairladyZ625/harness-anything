// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";

/**
 * favorites.ts 的持久化是 localStorage + React state。Node test 环境(window undefined)
 * 无法直接驱动 React hook,但可以验证模块在 window 缺失时不抛错(降级路径)。
 */
test("favorites module loads without window and exports useFavorites", async () => {
  const mod = await import("../src/renderer/model/favorites.ts");
  assert.equal(typeof mod.useFavorites, "function", "useFavorites must be exported");
});
