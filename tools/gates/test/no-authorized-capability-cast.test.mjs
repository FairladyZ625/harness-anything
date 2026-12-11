// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import rule from "../eslint-rules/no-authorized-capability-cast.js";

function lint(source, filename = "packages/example/src/forge.ts") {
  const linter = new Linter({ configType: "flat" });
  return linter.verify(
    source,
    {
      files: ["**/*.ts"],
      languageOptions: {
        parser: tseslint.parser,
        ecmaVersion: 2024,
        sourceType: "module",
      },
      plugins: { ha: { rules: { "no-authorized-capability-cast": rule } } },
      rules: { "ha/no-authorized-capability-cast": "error" },
    },
    { filename },
  );
}

test("rejects AuthorizedCapability casts outside the mint module", () => {
  const direct = lint("export const token = value as AuthorizedCapability;");
  assert.equal(direct.length, 1);
  assert.match(direct[0].message, /AuthorizedCapability/u);
  const doubled = lint("export const token = value as unknown as AuthorizedCapability;");
  assert.equal(doubled.length, 2);
  assert.match(doubled.map((entry) => entry.message).join("\n"), /AuthorizedCapability/u);
  const viaAny = lint("export const token = value as any as AuthorizedCapability;");
  assert.equal(viaAny.length, 2);
});

test("allows the mint module and casts that do not name AuthorizedCapability", () => {
  const minted = lint(
    "export const token = Object.freeze(scope) as AuthorizedCapability<ActionKind, Scope>;",
    "packages/kernel/src/domain/authorization-capability.ts",
  );
  assert.deepEqual(minted, []);
  assert.deepEqual(lint("export const name = value as string; const loose = value as any;"), []);
});
