// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { LocalJwksVerifier } from "../../src/keycloak/local-jwks-verifier.ts";

test("JWKS failure reaches both callers once and releases the in-flight key for retry", async (t) => {
  const unhandled: unknown[] = [];
  const observe = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", observe);
  t.after(() => process.off("unhandledRejection", observe));

  const verifier = new LocalJwksVerifier();
  const cause = new Error("connection reset");
  let calls = 0;
  const verify = () =>
    verifier.verifyJwt({
      url: "https://issuer.invalid",
      realm: "test",
      issuer: "test",
      audience: "client",
      token: "header.payload.signature",
      now: 0,
      fetch: async () => {
        if (++calls === 1) throw cause;
        return new Response(null, { status: 503 });
      },
    });

  const [first, second] = await Promise.allSettled([verify(), verify()]);
  assert.equal(calls, 1);
  assert.equal(first.status, "rejected");
  assert.equal(second.status, "rejected");
  assert.equal(first.reason, second.reason);
  assert.equal(first.reason.code, "daemon_error");
  assert.equal(first.reason.cause, cause);
  await assert.rejects(verify(), { code: "keycloak_jwks_unavailable", status: 503 });
  assert.equal(calls, 2);

  await setImmediate();
  t.diagnostic(`JWKS callers shared the error, retry returned 503, unhandledRejection=${unhandled.length}`);
  assert.deepEqual(unhandled, []);
});
