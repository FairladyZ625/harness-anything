// harness-test-tier: fast
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { exportJWK, SignJWT } from "jose";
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

test("LocalJwksVerifier falls back to last-known-good JWKS on transient refresh failure within stale grace window and fails closed after grace expiry", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = await exportJWK(publicKey);
  jwk.kid = "kid-stale-test";
  jwk.use = "sig";
  jwk.alg = "RS256";
  const url = "https://issuer.invalid";
  const realm = "test";
  const issuer = `${url}/realms/${realm}`;
  const baseNow = 1_700_000_000_000;
  const token = await new SignJWT({ sub: "user-1", harness_person_id: "person_1" })
    .setProtectedHeader({ alg: "RS256", kid: "kid-stale-test" })
    .setIssuer(issuer)
    .setAudience("harness-center")
    .setIssuedAt(Math.floor(baseNow / 1_000))
    .setExpirationTime(Math.floor(baseNow / 1_000) + 3_600)
    .sign(privateKey);

  const verifier = new LocalJwksVerifier({ jwksTtlMs: 5_000, jwksStaleMaxAgeMs: 20_000 });
  let mode: "ok" | "abort" | "503" | "invalid" = "ok";
  const fetchPort: typeof globalThis.fetch = async () => {
    if (mode === "abort") throw new DOMException("This operation was aborted", "AbortError");
    if (mode === "503") return new Response(null, { status: 503 });
    if (mode === "invalid") return new Response(JSON.stringify({ bad: true }), { status: 200 });
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  // Initial fetch populates fresh and last-known-good caches.
  const first = await verifier.verifyJwt({
    url,
    realm,
    issuer,
    audience: "harness-center",
    token,
    now: baseNow,
    fetch: fetchPort,
  });
  assert.equal(first.sub, "user-1");

  // After fresh TTL expires (6s > 5s), transient AbortError falls back to last-known-good JWKS.
  mode = "abort";
  const duringAbort = await verifier.verifyJwt({
    url,
    realm,
    issuer,
    audience: "harness-center",
    token,
    now: baseNow + 6_000,
    fetch: fetchPort,
  });
  assert.equal(duringAbort.sub, "user-1");

  // Transient HTTP 503 within stale grace window (10s < 20s) also uses last-known-good JWKS.
  mode = "503";
  const during503 = await verifier.verifyJwt({
    url,
    realm,
    issuer,
    audience: "harness-center",
    token,
    now: baseNow + 10_000,
    fetch: fetchPort,
  });
  assert.equal(during503.sub, "user-1");

  // Malformed JWKS payload is NOT transient and must fail closed immediately.
  mode = "invalid";
  await assert.rejects(
    () =>
      verifier.verifyJwt({
        url,
        realm,
        issuer,
        audience: "harness-center",
        token,
        now: baseNow + 12_000,
        fetch: fetchPort,
      }),
    { code: "keycloak_jwks_invalid" },
  );

  // Past stale grace window (25s > 20s), transient AbortError fails closed.
  mode = "abort";
  await assert.rejects(
    () =>
      verifier.verifyJwt({
        url,
        realm,
        issuer,
        audience: "harness-center",
        token,
        now: baseNow + 25_000,
        fetch: fetchPort,
      }),
    { code: "daemon_error" },
  );
});
