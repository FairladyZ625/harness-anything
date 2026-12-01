import path from "node:path";
import { runKbImport } from "../../src/cli-kb-import.ts";

// Exercise the CLI's real `kb-import` composition without touching repository writes.
export function readKbImportProbe({ rootDir }) {
  return runKbImport(
    {
      file: path.join(rootDir, "harness", "nonexistent-g38-kb-probe.md"),
      scope: "local",
      domain: "general",
      aliases: [],
      tags: [],
      json: true,
    },
    async () => {
      throw new Error("G38 read probe must stop before calling kb-put");
    },
    { rootDir, repoId: "g38-read" },
    { cwd: rootDir },
  );
}
