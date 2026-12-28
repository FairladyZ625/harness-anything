// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { cliInputHelp } from "@harness-anything/preset/internal/preset-command-contract";
import { reviewResponsePacket } from "../src/daemon-host/repo-cell-packets.ts";
import { decisionLifecycleProtocolCommands } from "../src/daemon-host/protocol/daemon-protocol-commands-decision-lifecycle.ts";
import { derivedTaskActionProtocolCommands } from "../src/daemon-host/protocol/daemon-protocol-commands-task.ts";

const facts = ['"reviewId"', '"findingId"', '"disposition"', '"rationale"', '"adopt"', '"rebut"'];
const respond = (response: Record<string, unknown>) =>
  reviewResponsePacket("/unused", { kind: "task-respond-review", responses: [response] });

test("a review response states its exact fields in both command helps and in the rejection", () => {
  const packets = [...derivedTaskActionProtocolCommands, ...decisionLifecycleProtocolCommands]
    .filter(({ id }) => id === "task-respond-review" || id === "decision-respond-review")
    .flatMap(({ inputs }) => (inputs ?? []).filter((input) => input.jsonFields?.includes("responses")));
  // --from-file and --json-input on the task command, --from-file on the decision command.
  assert.equal(packets.length, 3);
  for (const input of packets)
    for (const fact of facts) assert.ok(cliInputHelp(input).includes(fact), `${input.name} help omits ${fact}`);

  // The field name workers guessed from the previous wording.
  assert.throws(
    () => respond({ finding: "review-1/F1", disposition: "fixed", rationale: "done" }),
    (error: Error) => facts.every((fact) => error.message.includes(fact)),
  );
  const accepted = { reviewId: "review-1", findingId: "F1", disposition: "adopt", rationale: "done" };
  assert.deepEqual(respond(accepted).value, [accepted]);
});
