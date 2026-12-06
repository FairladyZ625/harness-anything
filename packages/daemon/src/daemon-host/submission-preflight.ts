import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import type { PreparedSubmissionDelivery } from "./submission-delivery.ts";
import { runProcessExitAsync } from "./process-port.ts";

function localPrettierAvailable(repositoryRoot: string): boolean {
  try {
    createRequire(path.join(repositoryRoot, "package.json")).resolve("prettier/bin/prettier.cjs");
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
    )
      return false;
    throw error;
  }
}

export async function runSubmitPreflight(
  delivery: PreparedSubmissionDelivery,
  cellCodedError: RepoCellApiContext["extracted"]["cellCodedError"],
): Promise<readonly string[]> {
  const changedFiles = delivery.facts?.changedFiles ?? [],
    sourceFiles = changedFiles.filter(
      (file) => /\.(?:ts|tsx|js|mjs)$/u.test(file) && existsSync(path.join(delivery.repositoryRoot, file)),
    ),
    warnings: string[] = [];
  if (sourceFiles.length > 0) {
    const checker = path.join(delivery.repositoryRoot, "tools", "check-format.mjs");
    if (!existsSync(checker))
      warnings.push("Format preflight skipped: tools/check-format.mjs is unavailable in this repository.");
    else if (!localPrettierAvailable(delivery.repositoryRoot))
      warnings.push("Format preflight skipped: local Prettier is unavailable in this repository.");
    else {
      const deadline = AbortSignal.timeout(5_000);
      let result;
      try {
        result = await runProcessExitAsync(
          process.execPath,
          [checker, "--files", ...sourceFiles],
          delivery.repositoryRoot,
          undefined,
          undefined,
          deadline,
          { maxBuffer: 256 * 1024 },
        );
      } catch (error) {
        if (!deadline.aborted) throw error;
        warnings.push("Format preflight skipped: local Prettier exceeded the 5 second limit.");
        warnings.push(...submitGenerationHints(changedFiles));
        return warnings;
      }
      const output = `${result.stdout}${result.stderr}`.trim();
      if (result.exitCode !== 0) {
        const repairFiles = sourceFiles.map((file) => `"${file.replaceAll('"', '\\"')}"`).join(" ");
        throw cellCodedError(
          "invalid_submission",
          `Changed JavaScript/TypeScript files failed the submit format preflight. ${output} ` +
            `Run \`npx prettier --write ${repairFiles}\`, then commit the formatted files and retry ha task submit.`,
        );
      }
      if (output.includes("Preflight skipped:")) warnings.push(output);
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
