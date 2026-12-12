// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { ALLOWED_BOUNDARY_FILES, findSourceViolations, runGate } from "./check-crypto-hash-hygiene.mjs";

test("the production gate accepts the registered crypto boundaries and zero deep clones", () => {
  const result = runGate();
  assert.equal(result.ok, true, result.violations.join("\n"));
  assert.equal(result.totalDeepClones, 0);
  assert.equal(Object.keys(ALLOWED_BOUNDARY_FILES).length > 0, true);
});

test("unregistered SHA-256 calls fail in a cleaned package", () => {
  const source = `
    import { createHash } from "node:crypto";
    export const internalId = createHash("sha256").update("id").digest("hex");
  `;
  const violations = findSourceViolations(source, "packages/application/src/internal-id.ts", {});
  assert.equal(violations.length, 1);
  assert.match(violations[0], /unregistered createHash call/u);
});

test("AST detection follows renamed crypto imports and aliased JSON clone calls", () => {
  const source = `
    import { createHash as hashValue } from "node:crypto";
    const parse = JSON.parse;
    const stringify = JSON.stringify;
    export const hash = hashValue("sha256");
    export const copy = (value: unknown) => parse(stringify(value));
  `;
  const violations = findSourceViolations(source, "packages/daemon/src/aliases.ts", {});
  assert.equal(violations.length, 2);
  assert.ok(violations.some((violation) => /createHash/u.test(violation)));
  assert.ok(violations.some((violation) => /JSON\.parse\(JSON\.stringify/u.test(violation)));
});

test("the gate enforces each registered file cap", () => {
  const source = `
    import { createHash } from "node:crypto";
    export const first = createHash("sha256");
    export const second = createHash("sha256");
  `;
  const allowedFiles = {
    "packages/application/src/boundary.ts": { maxCalls: 1, boundary: "② CAS bytes" },
  };
  const violations = findSourceViolations(source, "packages/application/src/boundary.ts", allowedFiles);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /exceed cap 1/u);
});

test("JSON stringify/parse deep clones fail while ordinary parsing and nonCryptoHex pass", () => {
  const clone = `export const copy = (value: unknown) => JSON.parse(JSON.stringify(value));`;
  const violations = findSourceViolations(clone, "packages/daemon/src/clone.ts", {});
  assert.equal(violations.length, 1);
  assert.match(violations[0], /JSON\.parse\(JSON\.stringify/u);

  const clean = `
    import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
    export const key = nonCryptoHex(JSON.parse("{\\"id\\":1}").id, 24);
  `;
  assert.deepEqual(findSourceViolations(clean, "packages/daemon/src/key.ts", {}), []);
});

test("comments and strings containing forbidden examples do not produce AST findings", () => {
  const source = `
    // createHash("sha256") and JSON.parse(JSON.stringify(value)) are forbidden patterns.
    export const guidance = "createHash('sha256') JSON.parse(JSON.stringify(x))";
    export const value = JSON.parse("{}" );
  `;
  assert.deepEqual(findSourceViolations(source, "packages/application/src/guidance.ts", {}), []);
});
