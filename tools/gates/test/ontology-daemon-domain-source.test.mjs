// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { auditWithBaseline as auditDurableActionAuthorization, domainSourceInputs } from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const { inputs, owners, effects } = await domainSourceInputs();

// dec_7E44897ECDCAEF2B92EC66A260/CH1: a green owner row cannot substitute for the
// real settings publisher or rework service. Both must be reached through their caller frames.
test("domain-service proofs retain both canonical effect owners", () => {
  assert.deepEqual(
    effects.map((source) => source.route),
    owners,
  );
  assert.equal(new Set(effects.map((source) => source.candidateId)).size, owners.length);
});

for (const kind of owners)
  test(`${kind} reaches its canonical business source`, () => {
    const result = auditDurableActionAuthorization(repoRoot, inputs, { only: [kind] }),
      source = effects.find((entry) => entry.route === kind),
      row = result.sourceRows.find((entry) => entry.id === source.candidateId),
      owner = result.rows.find((entry) => entry.id === kind);
    assert.equal(owner?.ok, true, JSON.stringify({ owner, source: row }));
    assert.equal(row?.ok, true, JSON.stringify(row));
    assert.deepEqual(result.findings, []);
  });
