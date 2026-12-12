// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { ALLOWED_BOUNDARY_FILES, findSourceViolations } from "../check-crypto-hash-hygiene.mjs";

test("registered queued-steer CAS and disaster-backup namespace hashes remain accepted", () => {
  const source = `
    import { sha256Text } from "@harness-anything/kernel";
    export const promptBlobAddress = sha256Text(prompt);
    export const backupDirectory = sha256Text(repoId);
  `;

  assert.deepEqual(
    findSourceViolations(source, "packages/daemon/src/daemon-host/runtime-queued-steer.ts", ALLOWED_BOUNDARY_FILES),
    [],
  );
  assert.deepEqual(
    findSourceViolations(
      source,
      "packages/daemon/src/daemon-host/fleet/center-disaster-backup.ts",
      ALLOWED_BOUNDARY_FILES,
    ),
    [],
  );
});
