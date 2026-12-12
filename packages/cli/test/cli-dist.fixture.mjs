import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

// The static gates check types. Only repeat the production emit and asset step for the latency fixture.
export function buildCliDist() {
  execFileSync(process.execPath, ["packages/cli/scripts/copy-assets.mjs"]);
}

export async function assertJavaScriptCli(builtCli) {
  const source = path.resolve("packages/cli/src/index.ts");
  const help = (args) => execFileSync(process.execPath, [...args, "--help"], { encoding: "utf8" });
  // Node normally strips TypeScript silently, including extensionless exports that resolve to .ts.
  assert.equal(help(["--no-experimental-strip-types", builtCli]), help([source]));

  // Check lazy branches too. Parse the emitted JS independently of the build's AST transformer.
  const dist = path.resolve(path.dirname(builtCli), "../..");
  for (const file of globSync("**/*.js", { cwd: dist })) {
    const text = readFileSync(path.join(dist, file), "utf8");
    if (!text.includes("@harness-anything/") && !text.includes(".ts")) continue;
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      assert.doesNotMatch(fileName, /^@harness-anything\/|\.ts$/u, file);
    }
  }

  // An incomplete GUI installation must not make the compiled CLI import the source Studio runtime.
  const { startBrowserGuiBroker } = await import(
    pathToFileURL(path.join(dist, "cli/src/cli/gui-browser-broker.js")).href
  );
  await assert.rejects(startBrowserGuiBroker(dist, dist, undefined, { studio: "fde" }), /fde-studio-runtime\.js/u);
}
