import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

const directory = path.resolve(process.argv[2]);
await mkdir(path.join(directory, "screenshots"), { recursive: true });
const manifest = path.join(directory, "live-proof-manifest.json");
const run = async (verb, ...flags) => {
  const args = [
    path.resolve(import.meta.dirname, "../src/index.ts"),
    "proof",
    verb,
    "--manifest",
    manifest,
    "--json",
    ...flags,
  ];
  const { stdout } = await promisify(execFile)(process.execPath, args).catch((error) => {
    if (error.code !== 1 || verb !== "selfcheck") throw error;
    return error;
  });
  return JSON.parse(stdout);
};
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 620 } });
  const sample = JSON.parse(
    await readFile(
      new URL(
        "../../preset/assets/software-coding/presets/live-acceptance/samples/live-acceptance-proof/positive.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const input = sample.artifacts["artifacts/live-proof-manifest.json"];
  const steps = [];
  for (const verb of ["render", "selfcheck"]) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      path.resolve(import.meta.dirname, "../src/index.ts"),
      "proof",
      verb,
      "--help",
    ]);
    await page.setContent(
      '<pre style="white-space:pre-wrap;background:#163638;color:white;font:24px monospace;padding:2em"></pre>',
    );
    await page.locator("pre").evaluate((element, text) => (element.textContent = text), stdout);
    const bytes = await page.screenshot({ path: path.join(directory, "screenshots", `${verb}.png`) });
    steps.push({
      id: verb,
      chapter: verb,
      title: `ha proof ${verb} --help`,
      surface: "cli",
      status: "PASS",
      terminal: stdout,
      screenshot: `artifacts/screenshots/${verb}.png`,
      screenshotSha256: hash("sha256", bytes),
    });
  }
  input.outcomeWalkthrough = { title: "Proof CLI · headless capture of help output", steps };
  delete input.selfcheck;
  await writeFile(manifest, JSON.stringify(input));
  const rendered = await run("render");
  assert.ok(rendered.ok, JSON.stringify(rendered));
  const html = await readFile(rendered.output, "utf8");
  await page.clock.install();
  await page.setContent(html);
  await page.click("#spotlight");
  assert.equal(await page.locator(".zoom img").count(), 2);
  await page.selectOption("#speed", "0.5");
  await page.click("#play");
  await page.clock.fastForward(1000);
  assert.equal(await page.textContent("output"), "1 / 2");
  await page.selectOption("#speed", "3");
  await page.clock.fastForward(700);
  assert.equal(await page.textContent("output"), "2 / 2");
  await page.click('[data-goto="0"]');
  assert.equal(await page.textContent("output"), "1 / 2");
  const positive = await run("selfcheck", "--write-back");
  console.log(positive);
  assert.equal(positive.ok, true);
  assert.equal(JSON.parse(await readFile(manifest, "utf8")).selfcheck.htmlPath, "artifacts/acceptance-proof.html");
  const file = path.join(directory, `negative-${process.pid}.html`);
  await writeFile(
    file,
    html +
      `<a href="https://example.invalid">link</a><img src="data:image/png;base64,AA=="><p>/home/example/demo api_key=synthetic-test-only</p><script>console.error('test');throw Error('test')</script>`,
  );
  const negative = await run("selfcheck", "--html", file).finally(() => unlink(file));
  console.log(negative);
  assert.equal(negative.ok, false);
  for (const field of [
    "externalRequests",
    "brokenImages",
    "consoleErrors",
    "pageErrors",
    "localPathLeaks",
    "secretLeaks",
  ])
    assert.ok(negative[field] > 0, field);
  await writeFile(
    path.join(directory, "browser.json"),
    JSON.stringify(
      {
        positive,
        negative,
        interaction: ["Spotlight", "0.5x", "3x", "navigation"],
        frames: steps.map((step) => step.screenshotSha256),
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
