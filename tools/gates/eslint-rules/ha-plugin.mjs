import { readFileSync } from "node:fs";
import noAuthorizedCapabilityCast from "./no-authorized-capability-cast.js";
import noManualContractProjection from "./no-manual-contract-projection.js";
import noPollSpin from "./no-poll-spin.js";
import noSwallowedFailure from "./no-swallowed-failure.js";
import noWriterBypass from "./no-writer-bypass.js";
import processPortOnly from "./process-port-only.js";
import { noSwallowedFailureBaseline } from "../no-swallowed-failure-baseline.mjs";
import { processPortOnlyBaseline } from "../process-port-only-baseline.mjs";

const pollSpinBaseline = JSON.parse(
  readFileSync(new URL("../../gate-allowlists/check-poll-spin-boundary.json", import.meta.url), "utf8"),
).entries.exceptions.map((entry) => entry.key);
const fallbackBaseline = JSON.parse(
  readFileSync(new URL("../../gate-allowlists/check-fallback-boundaries.json", import.meta.url), "utf8"),
).entries.catchSubstitutions;

function withDefaultOptions(rule, buildDefaults) {
  const buildVisitor = rule.create;
  return {
    meta: rule.meta,
    create(context) {
      const options = context.options ?? [];
      if (options.length > 0 && options[0] && Object.keys(options[0]).length > 0 && options[0].baseline !== undefined) {
        return buildVisitor(context);
      }
      const merged = { ...buildDefaults(), ...(options[0] ?? {}) };
      const proxied = {
        ...context,
        id: context.id,
        filename: context.filename,
        physicalFilename: context.physicalFilename,
        cwd: context.cwd,
        sourceCode: context.sourceCode,
        settings: context.settings,
        languageOptions: context.languageOptions,
        parserPath: context.parserPath,
        parserOptions: context.parserOptions,
        options: [merged],
        report: (descriptor) => context.report(descriptor),
      };
      return buildVisitor(proxied);
    },
  };
}

export default {
  meta: { name: "ha" },
  rules: {
    "no-manual-contract-projection": noManualContractProjection,
    "no-writer-bypass": noWriterBypass,
    "no-authorized-capability-cast": noAuthorizedCapabilityCast,
    "no-swallowed-failure": withDefaultOptions(noSwallowedFailure, () => ({
      baseline: noSwallowedFailureBaseline,
      substitutionBaseline: fallbackBaseline,
    })),
    "process-port-only": withDefaultOptions(processPortOnly, () => ({
      baseline: processPortOnlyBaseline,
    })),
    "no-poll-spin": withDefaultOptions(noPollSpin, () => ({
      baseline: pollSpinBaseline,
    })),
  },
};
