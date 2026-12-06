import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import type { RepoCellApiContext } from "./repo-cell-types.ts";
import type { PreparedSubmissionDelivery } from "./submission-delivery.ts";
import { runProcessExitAsync } from "./process-port.ts";

function findPrettierBinary(anchor: string): string | undefined {
  try {
    return createRequire(anchor).resolve("prettier/bin/prettier.cjs");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
    ) {
      consumeKnownError(error);
      return undefined;
    }
    throw error;
  }
}

function locatePrettierForRepository(
  repositoryRoot: string,
  hostAnchor: string,
): { readonly available: boolean; readonly fallbackBin: string | undefined } {
  const packageManifest = path.join(repositoryRoot, "package.json"),
    prettierConfig = path.join(repositoryRoot, "prettier.config.mjs"),
    localBinary = findPrettierBinary(packageManifest);
  if (localBinary) return { available: true, fallbackBin: undefined };
  const configuredRepository = existsSync(prettierConfig) && existsSync(packageManifest);
  if (configuredRepository) {
    const fallbackBin = findPrettierBinary(hostAnchor);
    if (fallbackBin) return { available: true, fallbackBin };
  }
  return { available: false, fallbackBin: undefined };
}

export async function runSubmitPreflight(
  delivery: PreparedSubmissionDelivery,
  cellCodedError: RepoCellApiContext["extracted"]["cellCodedError"],
  hostPrettierAnchor: string = import.meta.url,
): Promise<readonly string[]> {
  const changedFiles = delivery.facts?.changedFiles ?? [],
    commitSha = delivery.facts?.commitSha,
    hasCommit = Boolean(commitSha),
    candidateFiles = commitSha ? (delivery.facts?.deliverables ?? changedFiles) : changedFiles,
    sourceFiles = candidateFiles.filter(
      (file) =>
        /\.(?:ts|tsx|js|mjs)$/u.test(file) && (hasCommit || existsSync(path.join(delivery.repositoryRoot, file))),
    ),
    warnings: string[] = [];
  if (sourceFiles.length > 0) {
    const checker = path.join(delivery.repositoryRoot, "tools", "check-format.mjs");
    if (!existsSync(checker))
      warnings.push("Format preflight skipped: tools/check-format.mjs is unavailable in this repository.");
    else {
      const prettier = locatePrettierForRepository(delivery.repositoryRoot, hostPrettierAnchor);
      if (!prettier.available)
        warnings.push("Format preflight skipped: local Prettier is unavailable in this repository.");
      else {
        const args = [
            checker,
            ...(commitSha ? ["--commit", commitSha] : []),
            ...(prettier.fallbackBin ? ["--prettier-bin", prettier.fallbackBin] : []),
            "--files",
            ...sourceFiles,
          ],
          deadline = AbortSignal.timeout(5_000);
        let result;
        try {
          result = await runProcessExitAsync(
            process.execPath,
            args,
            delivery.repositoryRoot,
            undefined,
            undefined,
            deadline,
            { maxBuffer: 256 * 1024 },
          );
        } catch (error) {
          if (!deadline.aborted) throw error;
          warnings.push("Format preflight skipped: local Prettier exceeded the 5 second limit.");
          warnings.push(...submitGenerationHints(changedFiles, delivery.repositoryRoot));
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
  }
  warnings.push(...submitGenerationHints(changedFiles, delivery.repositoryRoot));
  return warnings;
}

export function submitGenerationHints(changedFiles: readonly string[], repositoryRoot?: string): readonly string[] {
  const hints: string[] = [],
    protocolGenerator = repositoryRoot
      ? existsSync(path.join(repositoryRoot, "tools/generate-task-action-protocol.mjs"))
      : true,
    ontologyGenerator = repositoryRoot
      ? existsSync(path.join(repositoryRoot, "tools/refresh-ontology-facets.mjs"))
      : true;
  if (
    protocolGenerator &&
    changedFiles.some((file) =>
      /^(?:tools\/generate-task-action-protocol\.mjs|packages\/(?:kernel\/src\/domain\/(?:entity-kind-registry|settings|task-action-(?:contract|input))\.ts|preset\/src\/(?:preset-command-contract\.ts|(?:task-action|task-create|settings-field)-projection\.generated\.ts)))$/u.test(
        file,
      ),
    )
  )
    hints.push("Deterministic projection check may be needed: node tools/generate-task-action-protocol.mjs --check");
  if (
    ontologyGenerator &&
    changedFiles.some((file) =>
      /^(?:tools\/refresh-ontology-facets\.mjs|packages\/kernel\/src\/domain\/(?:action-source-facets(?:\.generated\.ts|\/.*)|source-contract-facets\/.*))$/u.test(
        file,
      ),
    )
  )
    hints.push("Ontology facet consistency check may be needed: npm run harness:check-ontology-facets");
  return hints;
}
