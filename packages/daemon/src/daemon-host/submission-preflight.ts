import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import type { PreparedSubmissionDelivery } from "./submission-delivery.ts";

function isSpawnTimeout(error: Error | undefined): boolean {
  return error !== undefined && "code" in error && error.code === "ETIMEDOUT";
}

export function runSubmitPreflight(
  delivery: PreparedSubmissionDelivery,
  cellCodedError: RepoCellApiContext["extracted"]["cellCodedError"],
): readonly string[] {
  const changedFiles = delivery.facts?.changedFiles ?? [],
    sourceFiles = changedFiles.filter(
      (file) => /\.(?:ts|tsx|js|mjs)$/u.test(file) && existsSync(path.join(delivery.repositoryRoot, file)),
    ),
    warnings: string[] = [];
  if (sourceFiles.length > 0) {
    const checker = path.join(delivery.repositoryRoot, "tools", "check-format.mjs");
    if (!existsSync(checker))
      warnings.push("Format preflight skipped: tools/check-format.mjs is unavailable in this repository.");
    else {
      const result = spawnSync(process.execPath, [checker, "--files", ...sourceFiles], {
        cwd: delivery.repositoryRoot,
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 256 * 1024,
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
        timedOut = isSpawnTimeout(result.error);
      if (result.status !== 0 && !timedOut) {
        const repairFiles = sourceFiles.map((file) => `"${file.replaceAll('"', '\\"')}"`).join(" ");
        throw Object.assign(
          cellCodedError(
            "invalid_submission",
            `Changed JavaScript/TypeScript files failed the submit format preflight. ${output} ` +
              `Run \`npx prettier --write ${repairFiles}\`, then commit the formatted files and retry ha task submit.`,
          ),
          { nextAction: `npx prettier --write ${repairFiles}` },
        );
      }
      if (timedOut) warnings.push("Format preflight skipped: local Prettier exceeded the 5 second limit.");
      else if (output.includes("Preflight skipped:")) warnings.push(output);
    }
  }
  warnings.push(...submitGenerationHints(changedFiles));
  return warnings;
}

export function submitGenerationHints(changedFiles: readonly string[]): readonly string[] {
  const hints: string[] = [];
  if (
    changedFiles.some((file) =>
      /^(?:tools\/generate-task-action-protocol\.mjs|packages\/(?:kernel\/src\/domain\/(?:entity-kind-registry|settings)\.ts|preset\/src\/(?:preset-command-contract\.ts|(?:task-action|task-create|settings-field)-projection\.generated\.ts)))$/u.test(
        file,
      ),
    )
  )
    hints.push("Deterministic projection check may be needed: node tools/generate-task-action-protocol.mjs --check");
  if (
    changedFiles.some((file) =>
      /^(?:tools\/refresh-ontology-facets\.mjs|packages\/kernel\/src\/domain\/action-source-facets(?:\.generated\.ts|\/.*))$/u.test(
        file,
      ),
    )
  )
    hints.push("Ontology facet consistency check may be needed: npm run harness:check-ontology-facets");
  return hints;
}
