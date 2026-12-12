// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import process from "node:process";
import {
  ALLOWED_BOUNDARY_FILES,
  findSourceCryptoHygieneViolations,
  findSourceViolations,
  scanSourceCryptoHygiene,
} from "../check-crypto-hash-hygiene.mjs";

describe("crypto-hash hygiene gate", () => {
  it("rejects raw crypto calls in a business source file", () => {
    const source = `import { createHash } from "node:crypto"; export const id = createHash("sha256").update("x").digest("hex");`;
    const violations = findSourceCryptoHygieneViolations(source, "packages/application/src/business.ts");
    assert.equal(violations.length, 1);
    assert.match(violations[0], /createHash/u);
  });

  it("rejects stable-hash wrappers and serialization deep clones", () => {
    const source = `import { sha256Text } from "@harness-anything/kernel"; export const id = sha256Text("x"); export const copy = JSON.parse(JSON.stringify({ x: 1 }));`;
    const violations = findSourceCryptoHygieneViolations(source, "packages/application/src/business.ts");
    assert.equal(violations.length, 2);
    assert.ok(violations.some((violation) => violation.includes("sha256Text")));
    assert.ok(violations.some((violation) => violation.includes("JSON.parse")));
  });

  it("detects HMAC, subtle.digest, and aliased wrapper calls", () => {
    const source = `import { createHmac as hmac, stablePayloadHash as digest } from "node:crypto"; export function f(buf) { return [hmac("sha256", "k"), crypto.subtle.digest("SHA-256", buf), digest(buf)]; }`;
    const result = scanSourceCryptoHygiene(source, "packages/application/src/business.ts");
    assert.deepEqual(
      result.cryptoHits.map((hit) => hit.kind),
      ["createHmac", "crypto.subtle.digest", "stablePayloadHash"],
    );
  });

  it("allows an explicitly registered cryptographic boundary", () => {
    const source = `import { createHash } from "node:crypto"; export const digest = createHash("sha256");`;
    assert.deepEqual(
      findSourceCryptoHygieneViolations(source, "packages/kernel/src/integrity/stable-hash.ts", {
        allowedBoundaryFiles: { "packages/kernel/src/integrity/stable-hash.ts": { maxCalls: 1 } },
      }),
      [],
    );
  });

  it("accepts registered queued-steer CAS and disaster-backup namespace hashes", () => {
    const source = `import { sha256Text } from "@harness-anything/kernel"; export const digest = sha256Text(value);`;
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

  it("runs the standalone production scan successfully", () => {
    const result = spawnSync(process.execPath, ["tools/gates/check-crypto-hash-hygiene.mjs", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.totalDeepClones, 0);
    process.stdout.write(
      `crypto-hash hygiene package counts: ${JSON.stringify(report.packageCounts)} total=${report.totalCryptoCalls} deepClones=${report.totalDeepClones}\n`,
    );
  });
});
