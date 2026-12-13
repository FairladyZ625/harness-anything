// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { findTestSourceTextGrepViolations } from "./test-tier-manifest.mjs";

test("findTestSourceTextGrepViolations rejects package tests reading src/*.ts(x) text and allows behavioral tests", () => {
  const files = [
    "packages/daemon/test/whitebox.test.ts",
    "packages/daemon/test/behavioral.test.ts",
    "packages/gui/test/style.vitest.ts",
    "packages/daemon/test/transpile.test.ts",
  ];
  const sources = new Map([
    [
      "packages/daemon/test/whitebox.test.ts",
      'const src = readFileSync(new URL("../src/foo.ts", import.meta.url), "utf8");\nassert.match(src, /bar/);',
    ],
    ["packages/daemon/test/behavioral.test.ts", 'import { bar } from "../src/foo.ts";\nassert.equal(bar(), 1);'],
    ["packages/gui/test/style.vitest.ts", 'const css = readFileSync("src/renderer/styles.css", "utf8");'],
    [
      "packages/daemon/test/transpile.test.ts",
      'const js = ts.transpileModule(readFileSync(new URL("../src/a.ts", import.meta.url), "utf8"), {});',
    ],
  ]);

  const violations = findTestSourceTextGrepViolations({
    files,
    readSource: (file) => sources.get(file) ?? "",
  });
  assert.deepEqual(
    violations.map((v) => v.file),
    ["packages/daemon/test/whitebox.test.ts"],
  );
});
