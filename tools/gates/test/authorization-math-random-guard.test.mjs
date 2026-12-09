// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { ESLint } from "eslint";

const root = path.resolve(import.meta.dirname, "../../..");
const eslint = new ESLint({ cwd: root });

async function lintAuthorization(source, filePath) {
  const [result] = await eslint.lintText(source, { filePath });
  assert.equal(result.fatalErrorCount, 0, JSON.stringify(result.messages));
  return result.messages;
}

test("packages/authorization/src/** rejects Math.random() in builtin and keycloak auth modules", async () => {
  for (const filePath of [
    "packages/authorization/src/builtin/probe.ts",
    "packages/authorization/src/keycloak/probe.ts",
  ]) {
    for (const randomExpression of ["Math.random()", "globalThis.Math.random()"]) {
      const messages = await lintAuthorization(
        `export const code = Math.floor(100000 + ${randomExpression} * 900000);`,
        filePath,
      );
      const restricted = messages.filter((message) => message.ruleId === "no-restricted-properties");
      const globalThisRestricted = messages.filter((message) => message.ruleId === "no-restricted-syntax");
      assert.equal(
        restricted.length + globalThisRestricted.length,
        1,
        `${filePath} ${randomExpression}: ${JSON.stringify(messages)}`,
      );
      assert.match((restricted[0] ?? globalThisRestricted[0]).message, /node:crypto/u);
    }
  }
});

test("packages/authorization/src/builtin allows node:crypto CSPRNG and preserves kernel import boundaries", async () => {
  const cleanMessages = await lintAuthorization(
    'import { randomInt } from "node:crypto";\nexport const code = `${randomInt(100_000, 1_000_000)}`;\n',
    "packages/authorization/src/builtin/probe.ts",
  );
  assert.deepEqual(cleanMessages, []);

  const deepKernelImport = await lintAuthorization(
    'import { something } from "../../kernel/src/domain/task.ts";\nexport const value = something;\n',
    "packages/authorization/src/builtin/probe.ts",
  );
  assert.ok(
    deepKernelImport.some((message) => message.ruleId === "no-restricted-imports"),
    JSON.stringify(deepKernelImport),
  );
});

test("managed-artifact-download retry backoff jitter exemption stays scoped to that file", async () => {
  const directMathMessages = await lintAuthorization(
    "// eslint-disable-next-line no-restricted-properties -- retry jitter only\nexport const jitter = () => Math.random();",
    "packages/authorization/src/keycloak/managed-artifact-download.ts",
  );
  assert.deepEqual(directMathMessages, []);

  const globalThisMessages = await lintAuthorization(
    "// eslint-disable-next-line no-restricted-properties -- retry jitter only\nexport const jitter = () => globalThis.Math.random();",
    "packages/authorization/src/keycloak/managed-artifact-download.ts",
  );
  assert.ok(globalThisMessages.some((message) => message.ruleId === "no-restricted-syntax"));

  for (const randomExpression of ["Math.random()", "globalThis.Math.random()"]) {
    const messages = await lintAuthorization(
      `export const jitter = () => ${randomExpression};`,
      "packages/authorization/src/keycloak/managed-rbac-service.ts",
    );
    assert.ok(
      messages.some(
        (message) => message.ruleId === "no-restricted-properties" || message.ruleId === "no-restricted-syntax",
      ),
    );
  }
});
