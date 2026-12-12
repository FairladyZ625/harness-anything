// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { nonCryptoHex } from "../src/integrity/non-crypto-fingerprint.ts";

test("nonCryptoHex is deterministic across the supported lengths", () => {
  for (let length = 1; length <= 64; length += 1) {
    const fingerprint = nonCryptoHex("stable input 🌱", length);
    assert.equal(fingerprint.length, length);
    assert.match(fingerprint, /^[0-9a-f]+$/u);
    assert.equal(nonCryptoHex("stable input 🌱", length), fingerprint);
  }
});

test("nonCryptoHex keeps its cross-runtime deterministic vector", () => {
  assert.equal(nonCryptoHex("harness-anything"), "f3a124bac81c26ff68def393d1b90d70");
  assert.equal(nonCryptoHex("stable input 🌱", 64), "6e0643e4f4dd6efd7a7cc2b2347a9a8fed31d794bd370b5de753b38aefa2f7c3");
});

test("nonCryptoHex distinguishes ordinary inputs and empty strings", () => {
  assert.notEqual(nonCryptoHex("alpha"), nonCryptoHex("beta"));
  assert.notEqual(nonCryptoHex(""), nonCryptoHex("\0"));
});

test("nonCryptoHex rejects lengths outside 1 through 64", () => {
  for (const length of [0, -1, 65, 1.5, Number.NaN]) {
    assert.throws(() => nonCryptoHex("input", length), RangeError);
  }
});
