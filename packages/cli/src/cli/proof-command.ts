import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { renderProofHtml, scanProofPrivacy, type ProofManifest } from "@harness-anything/preset";
import { clientLocalCommands } from "./thin-command-help.ts";
import { globalOption, stripGlobals } from "./thin-command-flags.ts";
import { writeOperatorCopy } from "./submission-artifact-export.ts";

async function measure(html: string, manifest: ProofManifest) {
  const findings = scanProofPrivacy([manifest, html]);
  const count = (kind: string) => findings.filter((issue) => issue.kind === kind).length;
  const counts = {
    consoleErrors: 0,
    pageErrors: 0,
    http5xx: 0,
    brokenImages: 0,
    externalRequests: 0,
    localPathLeaks: count("local-path"),
    secretLeaks: count("secret"),
  };
  const driver = createRequire(path.resolve("package.json"));
  const { chromium } = driver("playwright-core") as typeof import("playwright-core");
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    await context.route("**/*", (route) => route.abort());
    await context.routeWebSocket("**/*", async (socket) => {
      counts.externalRequests++;
      await socket.close();
    });
    context.on("request", (request) => {
      if (!request.url().startsWith("data:")) counts.externalRequests++;
    });
    context.on("response", (response) => {
      if (response.status() >= 500) counts.http5xx++;
    });
    context.on("console", (message) => {
      if (message.type() === "error") counts.consoleErrors++;
    });
    context.on("weberror", () => {
      counts.pageErrors++;
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load" });
    counts.brokenImages = await page
      .locator("img")
      .evaluateAll(
        (images) =>
          images.filter((image) => !(image instanceof HTMLImageElement) || !image.complete || !image.naturalWidth)
            .length,
      );
    counts.externalRequests = Math.max(counts.externalRequests, count("external-request"));
    return counts;
  } finally {
    await browser.close();
  }
}

function confined(root: string, file: string) {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
    throw new TypeError("Expected a file inside artifacts/.");
  return relative.split(path.sep).join("/");
}

export async function runProofCommand(argv: readonly string[]): Promise<number> {
  const args = stripGlobals(argv);
  const route = clientLocalCommands.find((entry) => entry.path.every((token, index) => args[index] === token));
  const { values } = parseArgs({
    args: args.slice(route?.path.length),
    options: {
      manifest: { type: "string" },
      output: { type: "string" },
      html: { type: "string" },
      "write-back": { type: "boolean" },
    },
  });
  const render = route?.id === "proof-render";
  if (
    render
      ? values.html !== undefined || values["write-back"]
      : route?.id !== "proof-selfcheck" || values.output !== undefined
  )
    throw new TypeError("See ha proof --help for supported options.");
  const root = path.resolve(globalOption(argv, "--root") ?? ".");
  const file = path.resolve(root, values.manifest ?? "artifacts/live-proof-manifest.json");
  const directory = path.dirname(file);
  const artifacts = path.basename(directory) === "artifacts" ? directory : path.join(directory, "artifacts");
  const manifest = JSON.parse(await readFile(file, "utf8")) as ProofManifest;
  const output = path.resolve(root, values.output ?? values.html ?? path.join(artifacts, "acceptance-proof.html"));
  if (!/\.html?$/iu.test(output) || output === file) throw new TypeError("Expected a separate HTML file.");
  const captures: Record<string, Buffer> = {};
  const base = await realpath(artifacts);
  for (const step of manifest.outcomeWalkthrough?.steps ?? []) {
    const name = step.screenshot;
    if (name === undefined) continue;
    if (
      !/^artifacts\/(?:[\w.-]+\/)*[\w.-]+\.(png|jpe?g|webp|svg)$/iu.test(name) ||
      name.split("/").some((part) => part === ".." || part === ".")
    )
      throw new TypeError("Invalid screenshot path.");
    const capture = await realpath(path.join(base, name.slice("artifacts/".length)));
    confined(base, capture);
    captures[name] = await readFile(capture);
  }
  const expected = renderProofHtml(manifest, captures);
  if (render) {
    await writeOperatorCopy(output, Buffer.from(expected));
    console.log(argv.includes("--json") ? JSON.stringify({ ok: true, output }) : output);
    return 0;
  }
  const html = await readFile(output, "utf8");
  const counts = await measure(html, manifest);
  const matches = html === expected;
  const ok = matches && Object.values(counts).every((value) => value === 0);
  const selfcheck = { checkedAt: new Date().toISOString(), ...counts };
  if (values["write-back"] && matches) {
    const htmlPath = `artifacts/${confined(base, await realpath(output))}`;
    await writeOperatorCopy(
      file,
      Buffer.from(`${JSON.stringify({ ...manifest, selfcheck: { ...selfcheck, htmlPath } }, null, 2)}\n`),
    );
  }
  console.log(JSON.stringify({ ok, matches, ...selfcheck }));
  return ok ? 0 : 1;
}
