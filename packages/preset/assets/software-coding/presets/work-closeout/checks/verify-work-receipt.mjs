import { readFileSync } from "node:fs";

const receiptPath = "artifacts/work-receipt.json",
  overviewPath = "artifacts/work-acceptance-overview.html",
  conformancePath = "artifacts/decision-conformance.json",
  input = JSON.parse(process.env.HA_PRESET_INPUT ?? "{}"),
  witness = JSON.parse(readFileSync(input.witnessInput, "utf8")),
  subjects = Array.isArray(witness.subjects) ? witness.subjects : [],
  findSubject = (logicalPath) => subjects.find((subject) => subject.path?.endsWith(`/${logicalPath}`));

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
            predicateType: "software-coding/work-closeout-receipt/v1",
            predicate,
            diagnostic,
          },
        },
      ],
    }),
  );
}

const receiptSubject = findSubject(receiptPath),
  overviewSubject = findSubject(overviewPath),
  conformanceSubject = findSubject(conformancePath);
if (!receiptSubject || !overviewSubject || !conformanceSubject) {
  emit("fail", {}, `Required Work receipt, L2 overview, and decision-conformance report must be submitted.`);
  process.exit(0);
}

const receipt = JSON.parse(readFileSync(receiptSubject.file, "utf8")),
  overview = readFileSync(overviewSubject.file, "utf8"),
  conformanceDocument = JSON.parse(readFileSync(conformanceSubject.file, "utf8")),
  conformance =
    typeof conformanceDocument.evidence === "string" ? JSON.parse(conformanceDocument.evidence) : conformanceDocument,
  conformant =
    conformance.schema === "vertical-script-result/v1" &&
    conformance.scriptId === "vertical:software-coding:decision-conformance" &&
    conformance.mode === "apply" &&
    conformance.ok === true &&
    conformance.status === "conformant" &&
    Array.isArray(conformance.report?.issues) &&
    conformance.report.issues.length === 0 &&
    Number.isInteger(conformance.report.taskCount) &&
    Number.isInteger(conformance.report.decisionCount),
  tasks = Array.isArray(receipt.tasks) ? receipt.tasks : [],
  work = receipt.work,
  hasChapter = (taskId) => {
    const chapter = overview.split(`<section data-task-id="${taskId}">`)[1]?.split("</section>")[0] ?? "";
    return /<h[1-6]\b[^>]*>[^<]+<\/h[1-6]>/i.test(chapter) && /<p\b[^>]*>[^<]+<\/p>/i.test(chapter);
  },
  allSettled =
    receipt.schema === "work-settlement-receipt/v1" &&
    work?.settled === true &&
    work.counts?.open === 0 &&
    tasks.length > 0 &&
    tasks.every(
      (task) =>
        task.status === "done" &&
        typeof task.closeoutPath === "string" &&
        task.closeoutPath.length > 0 &&
        Array.isArray(task.artifactRefs) &&
        task.artifactRefs.length > 0 &&
        hasChapter(task.taskId),
    );

if (!allSettled || !conformant || !overview.includes("<!doctype html>") || !overview.includes("</html>")) {
  emit(
    "fail",
    {},
    `Work settlement, drift-free decision report, approved child evidence, or a complete L2 chapter is missing (settled=${allSettled}, conformant=${conformant}, doctype=${overview.includes("<!doctype html>")}, htmlEnd=${overview.includes("</html>")}).`,
  );
  process.exit(0);
}

emit(
  "pass",
  {
    workId: work.taskId,
    settled: true,
    openCount: work.counts.open,
    leafCount: tasks.length,
    overviewPath,
    decisionConformant: true,
  },
  "Work receipt is settled, decision report is drift-free, and every approved leaf has a substantive L2 chapter.",
);
