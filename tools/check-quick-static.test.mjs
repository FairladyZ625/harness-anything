import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
  buildQuickStaticGatePlan,
  quickStaticGates,
  runQuickStatic,
  selectChangedFiles,
} from "./check-quick-static.mjs";

afterEach(() => {
  console.error = originalConsoleError;
  console.log = originalConsoleLog;
});

const originalConsoleError = console.error;
const originalConsoleLog = console.log;

it("keeps all five required gates in the quick check plan", () => {
  assert.deepEqual(
    quickStaticGates.map(({ name }) => name),
    [
      "check-ontology-facets",
      "ontology-closure",
      "check-import-boundaries",
      "check-fallback-boundaries",
      "check-poll-spin-boundary",
    ],
  );
});

it("resolves each required gate from the manifest and pins ontology closure to the base", () => {
  const plan = buildQuickStaticGatePlan("abc123");
  assert.deepEqual(
    plan.map(({ id }) => id),
    quickStaticGates.map(({ name }) => name),
  );
  assert.match(plan.find(({ id }) => id === "ontology-closure").command, /--base abc123/u);
});

it("selects existing changed files once for ESLint and Prettier", () => {
  const files = selectChangedFiles(
    ["src\\changed.ts", "src/changed.ts", "docs/guide.md", "skills/example.toml", "removed.ts", "image.png"],
    {
      exists: (file) => file !== "removed.ts",
    },
  );

  assert.deepEqual(files.eslint, ["src/changed.ts"]);
  assert.deepEqual(files.prettier, ["docs/guide.md", "src/changed.ts"]);
  assert.deepEqual(files.prettier, ["docs/guide.md", "src/changed.ts"]);
});

it("reports every failed check and returns non-zero", async () => {
  const invoked = [];
  const errors = [];
  console.error = (message) => errors.push(message);
  const exitCode = await runQuickStatic({
    rootDir: "/repo",
    changedPaths: [],
    exists: () => true,
    runGates: async (plan) => {
      invoked.push(...plan.map(({ id }) => id));
      return {
        results: [{ id: "check-import-boundaries", ok: false, detail: "exit 2" }],
        failedGateIds: ["check-import-boundaries"],
      };
    },
  });

  assert.equal(exitCode, 1);
  assert.equal(invoked.length, 5);
  assert.ok(errors.some((message) => message.includes("FAILED check-import-boundaries (exit 2)")));
});
