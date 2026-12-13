import { readFileSync } from "node:fs";

const artifactPath = "artifacts/decision-conformance.json",
  input = JSON.parse(process.env.HA_PRESET_INPUT ?? "{}"),
  witness = JSON.parse(readFileSync(input.witnessInput, "utf8")),
  subjects = Array.isArray(witness.subjects) ? witness.subjects : [],
  subject = subjects.find((entry) => entry.path?.endsWith(`/${artifactPath}`));

function emit(result, predicate, diagnostic) {
  console.log(
    JSON.stringify({
      schema: "preset-script-result/v1",
      produces: [
        {
          capabilityId: "completion-witness",
          payload: {
            result,
            subjects: subjects.map(({ file: _file, ...identity }) => identity),
            predicateType: "software-coding/decision-conformance/v1",
            predicate,
            diagnostic,
          },
        },
      ],
    }),
  );
}

if (!subject) {
  emit("fail", {}, `Required ${artifactPath} from the decision-conformance script is missing.`);
  process.exit(0);
}

const document = JSON.parse(readFileSync(subject.file, "utf8")),
  report = typeof document.evidence === "string" ? JSON.parse(document.evidence) : document,
  conformant =
    report.schema === "vertical-script-result/v1" &&
    report.scriptId === "vertical:software-coding:decision-conformance" &&
    report.mode === "apply" &&
    report.ok === true &&
    report.status === "conformant" &&
    Array.isArray(report.report?.issues) &&
    report.report.issues.length === 0 &&
    Number.isInteger(report.report.taskCount) &&
    Number.isInteger(report.report.decisionCount);

if (!conformant) {
  emit("fail", {}, "The typed decision-conformance result is missing, stale, or reports drift.");
  process.exit(0);
}

emit(
  "pass",
  {
    schema: report.schema,
    scriptId: report.scriptId,
    mode: report.mode,
    ok: report.ok,
    status: report.status,
    taskCount: report.report.taskCount,
    decisionCount: report.report.decisionCount,
    issues: report.report.issues,
  },
  "The current decision-conformance script reports no unresolved drift.",
);
