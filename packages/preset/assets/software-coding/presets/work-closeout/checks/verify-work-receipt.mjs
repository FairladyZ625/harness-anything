import { readFileSync } from "node:fs";

const receiptPath = "artifacts/work-receipt.json",
  overviewPath = "artifacts/work-acceptance-overview.html",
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
  overviewSubject = findSubject(overviewPath);
if (!receiptSubject || !overviewSubject) {
  emit("fail", {}, `Required Work receipt and L2 overview artifacts must be submitted.`);
  process.exit(0);
}

const receipt = JSON.parse(readFileSync(receiptSubject.file, "utf8")),
  overview = readFileSync(overviewSubject.file, "utf8"),
  tasks = Array.isArray(receipt.tasks) ? receipt.tasks : [],
  work = receipt.work,
  allSettled =
    receipt.schema === "work-settlement-receipt/v1" &&
    work?.settled === true &&
    work.counts?.open === 0 &&
    tasks.length > 0 &&
    tasks.every(
      (task) =>
        task.status === "done" &&
        task.latestReviewVerdict === "approved" &&
        typeof task.commitSha === "string" &&
        task.commitSha.length > 0 &&
        typeof task.closeoutPath === "string" &&
        task.closeoutPath.length > 0 &&
        Array.isArray(task.artifactRefs) &&
        task.artifactRefs.length > 0 &&
        overview.includes(task.taskId),
    );

if (!allSettled || !overview.includes("<!doctype html>") || !overview.includes("</html>")) {
  emit("fail", {}, "Work settlement, approved child evidence, or a chapter in the L2 overview is missing.");
  process.exit(0);
}

emit(
  "pass",
  {
    workId: work.taskId,
    settled: true,
    openCount: work.counts.open,
    leafCount: tasks.length,
    reviewedCount: tasks.filter((task) => task.latestReviewVerdict === "approved").length,
    overviewPath,
  },
  "Work receipt and every approved leaf chapter are represented in the submitted L2 overview.",
);
