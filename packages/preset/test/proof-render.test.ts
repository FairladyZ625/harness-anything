// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertProofArtifacts, renderProofHtml, scanProofPrivacy } from "../src/proof-render.ts";

const sample = JSON.parse(
  readFileSync(
    new URL(
      "../assets/software-coding/presets/live-acceptance/samples/live-acceptance-proof/positive.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { artifacts: Record<string, unknown> };
const manifest = sample.artifacts["artifacts/live-proof-manifest.json"] as Parameters<typeof renderProofHtml>[0];
const artifacts = Object.fromEntries(
  Object.entries(sample.artifacts).filter(([path]) => path.endsWith(".svg")),
) as Record<string, string>;

test("renders multi-step proof deterministically with only embedded screenshots", () => {
  const html = renderProofHtml(manifest, artifacts);
  assert.equal(html, renderProofHtml(manifest, artifacts));
  assert.equal((html.match(/data:image\/svg\+xml;base64,/gu) ?? []).length, 2);
  assert.match(html, /data-goto/);
  assert.match(html, /spotlight/);
  assert.match(html, /Terminal \/ HTTP record/);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:/iu);
});

test("rejects missing captures and reports image digest mismatch", () => {
  assert.throws(() => renderProofHtml(manifest, {}), /Missing screenshot artifact/u);
  const altered = {
    ...manifest,
    outcomeWalkthrough: {
      ...manifest.outcomeWalkthrough,
      steps: manifest.outcomeWalkthrough!.steps!.map((step, index) =>
        index ? step : { ...step, screenshotSha256: "0".repeat(64) },
      ),
    },
  };
  assert.throws(() => assertProofArtifacts(altered, artifacts), /digest mismatch/u);
  assert.equal(
    createHash("sha256").update(artifacts[manifest.outcomeWalkthrough!.steps![0]!.screenshot!]!).digest("hex"),
    manifest.outcomeWalkthrough!.steps![0]!.screenshotSha256,
  );
});

test("CLI-only chapters escape transcripts without inventing captures", () => {
  const steps = ["Setup", "Check"].map((chapter) => ({
    chapter,
    surface: "cli",
    terminal: "<script>not executable</script>",
    http: "204 No Content",
  }));
  const html = renderProofHtml({ ...manifest, outcomeWalkthrough: { steps } }, {});
  assert.equal(html.match(/<details open>/gu)?.length, 2);
  assert.match(html, /&lt;script&gt;not executable/u);
  assert.match(html, /204 No Content/u);
  assert.doesNotMatch(html, /<img/u);
});

test("rejects duplicate bytes and SVG leaks even with matching hashes", () => {
  const steps = manifest.outcomeWalkthrough!.steps!;
  assert.throws(
    () => renderProofHtml({ ...manifest, outcomeWalkthrough: { steps: [steps[0]!, steps[0]!] } }, artifacts),
    /Duplicate screenshot/u,
  );
  for (const content of [
    "<script>alert(1)</script>",
    "<text>/home/example</text>",
    '<image href="https://example.invalid"/>',
  ]) {
    const source = `<svg>${content}</svg>`;
    const frame = { ...steps[0]!, screenshotSha256: createHash("sha256").update(source).digest("hex") };
    assert.throws(
      () => renderProofHtml({ ...manifest, outcomeWalkthrough: { steps: [frame] } }, { [frame.screenshot!]: source }),
      /SVG screenshot/u,
    );
  }
});

test("detects external resources, local filesystem paths, and exposed credentials", () => {
  assert.deepEqual(
    scanProofPrivacy('<img src="https://host.test/p.png"> C:\\Users\\alice\\private.png api_key=AbCdEf1234567890').map(
      ({ kind }) => kind,
    ),
    ["local-path", "secret", "external-request"],
  );
});
