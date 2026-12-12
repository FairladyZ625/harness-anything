import { createHash } from "node:crypto";

export type ProofArtifact = string | Uint8Array;

export type ProofManifest = {
  readonly schema?: string;
  readonly runtimeTarget?: { readonly surface?: string };
  readonly outcomeWalkthrough?: {
    readonly title?: string;
    readonly steps?: readonly {
      readonly id?: string;
      readonly title?: string;
      readonly status?: string;
      readonly surface?: string;
      readonly screenshot?: string;
      readonly screenshotSha256?: string;
      readonly caption?: string;
      readonly chapter?: string;
      readonly terminal?: string;
      readonly http?: string;
    }[];
  };
  readonly connectivityProbes?: readonly Record<string, unknown>[];
  readonly negativeProbes?: readonly Record<string, unknown>[];
  readonly [key: string]: unknown;
};

export type ProofPrivacyIssue = {
  readonly kind: "external-request" | "local-path" | "secret";
  readonly location: string;
};

const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(
    /[&<>"']/gu,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const asUtf8 = (value: ProofArtifact): string =>
  typeof value === "string" ? value : new TextDecoder("utf-8", { fatal: true }).decode(value);

const externalRequestPattern = /\b(?:src|href|poster|srcset)\s*=\s*["']?(?!["'#]|data:)[^\s>]/iu;
const cssExternalPattern = /url\(\s*(["']?)(?:https?:)?\/\//iu;
const localPathPattern =
  /(?:\b[A-Z]:[\\/]|file:\/\/|\\\\[^\\]+\\|\/(?:Users|home|private|tmp|var|mnt|Volumes|opt|root)\/)/iu;
const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/iu,
  /\bsk-[\w-]{16,}|\bAKIA[A-Z0-9]{16}/u,
  /\b(?:api[_-]?key|client[_-]?secret|password|(?:access[_-]?)?token|secret)["']?\s*[=:]\s*["']?[^\s"'<>]+/iu,
];

export function scanProofPrivacy(value: unknown): readonly ProofPrivacyIssue[] {
  const issues: ProofPrivacyIssue[] = [];
  const visit = (entry: unknown, location: string): void => {
    if (typeof entry === "string") {
      if (localPathPattern.test(entry)) issues.push({ kind: "local-path", location });
      if (secretPatterns.some((pattern) => pattern.test(entry))) issues.push({ kind: "secret", location });
      if (externalRequestPattern.test(entry) || cssExternalPattern.test(entry))
        issues.push({ kind: "external-request", location });
      return;
    }
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => visit(item, `${location}[${index}]`));
      return;
    }
    if (entry && typeof entry === "object")
      Object.entries(entry).forEach(([key, item]) =>
        visit(typeof item === "string" ? `${key}=${item}` : item, `${location}.${key}`),
      );
  };
  visit(value, "$");
  return issues;
}

function artifactDataUrl(file: string, artifact: ProofArtifact): string {
  const extension = file.toLowerCase().split(".").at(-1);
  const mime =
    extension === "svg"
      ? "image/svg+xml"
      : extension === "png"
        ? "image/png"
        : extension === "jpg" || extension === "jpeg"
          ? "image/jpeg"
          : extension === "webp"
            ? "image/webp"
            : undefined;
  if (!mime) throw new TypeError(`Unsupported screenshot format: ${file}`);
  if (extension === "svg") {
    const source = asUtf8(artifact);
    if (
      /<script\b|\bon[a-z]+\s*=|<!DOCTYPE|<!ENTITY|<foreignObject|@import/iu.test(source) ||
      scanProofPrivacy(source).length
    )
      throw new TypeError(`SVG screenshot contains active or external content: ${file}`);
  }
  const bytes = typeof artifact === "string" ? Buffer.from(artifact, "utf8") : Buffer.from(artifact);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function renderProofHtml(manifest: ProofManifest, artifacts: Readonly<Record<string, ProofArtifact>>): string {
  if (manifest.schema !== "live-proof-manifest/v1") throw new TypeError("Expected live-proof-manifest/v1.");
  assertProofArtifacts(manifest, artifacts);
  if (scanProofPrivacy(manifest).length) throw new TypeError("Manifest contains a privacy leak.");
  const steps = manifest.outcomeWalkthrough?.steps;
  if (!Array.isArray(steps) || steps.length === 0)
    throw new TypeError("Proof walkthrough must contain at least one step.");
  const chapters = new Map<string, string[]>();
  const frames = steps.map((step, index) => {
    const chapter = step.chapter ?? manifest.outcomeWalkthrough?.title ?? "Walkthrough";
    const links = chapters.get(chapter) ?? [];
    links.push(`<li><button data-goto="${index}">${index + 1}. ${escapeHtml(step.title)}</button></li>`);
    chapters.set(chapter, links);
    const image = step.screenshot
      ? `<div class="frame"><img src="${artifactDataUrl(step.screenshot, artifacts[step.screenshot])}" alt="${escapeHtml(step.title)}"></div>`
      : "";
    return `<article ${index ? "hidden" : ""}><h2>${escapeHtml(step.title)}</h2><p>${escapeHtml(step.caption)}</p>${image}
      <small>${escapeHtml(step.status)} · ${escapeHtml(step.surface)} ${escapeHtml(step.screenshotSha256)}</small>
      <pre>${escapeHtml(step.terminal)}</pre><pre>${escapeHtml(step.http)}</pre></article>`;
  });
  const tree = Array.from(
    chapters,
    ([name, buttons]) => `<details open><summary>${escapeHtml(name)}</summary><ul>${buttons.join("")}</ul></details>`,
  );
  const probes = [...(manifest.connectivityProbes ?? []), ...(manifest.negativeProbes ?? [])];
  const records = probes.map(
    (probe) => `<section><strong>${escapeHtml(probe.id)} · ${probe.ok === true ? "PASS" : "FAIL"}</strong>
    <pre>${escapeHtml([probe.kind ?? probe.category, probe.target ?? probe.command, probe.statusCode ?? probe.actualStatus ?? probe.exitCode, probe.stdout, probe.stderr].join("\n"))}</pre></section>`,
  );
  const title = escapeHtml(manifest.outcomeWalkthrough?.title ?? "Acceptance proof");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
body{margin:3vw;background:#f5f5ef;color:#183632;font:16px/1.5 system-ui;overflow-wrap:anywhere}
main{display:grid;grid-template-columns:1fr 3fr 1fr;gap:1rem}nav,aside,.viewer{background:white;padding:1rem;border-radius:12px;min-width:0}
button,select{font:inherit;color:inherit;background:#edf4f1;border:0;border-radius:6px;padding:.45rem;cursor:pointer;text-align:left}
button[aria-current=true],#play{background:#116454;color:white}ul{padding:0;list-style:none}li{margin:.4rem 0}
pre{white-space:pre-wrap;max-height:45vh;overflow:auto}section{border-top:1px solid #ccd9d6;padding-top:1rem}
.frame{overflow:auto;max-height:60vh;background:#edf4f1}img{display:block;width:100%}.zoom img{width:200%}
@media(max-width:850px){main{display:block}nav,aside{margin:1rem 0}}
</style></head><body><h1>${title}</h1><main><nav>${tree.join("")}</nav><div class="viewer">
<button id="play">Play</button> <button id="spotlight" aria-pressed="false">Spotlight</button>
<label>Speed <select id="speed">${[0.5, 1, 1.5, 2, 3].map((rate) => `<option value="${rate}" ${rate === 1 ? "selected" : ""}>${rate}x</option>`).join("")}</select></label>
<output></output>${frames.join("")}</div><aside><h3>Terminal / HTTP record</h3>${records.join("")}</aside></main>
<script>
const steps=document.querySelectorAll('article'),links=document.querySelectorAll('[data-goto]');
const play=document.querySelector('#play'),speed=document.querySelector('#speed'),zoom=document.querySelector('#spotlight');
let current=0,timer;
function show(index){
  current=index%steps.length;
  steps.forEach((step,number)=>step.hidden=number!==current);
  links.forEach(link=>link.setAttribute('aria-current',String(Number(link.dataset.goto)===current)));
  document.querySelector('output').textContent=(current+1)+' / '+steps.length;
  zoom.disabled=!steps[current].querySelector('img');
}
function playback(active){
  clearInterval(timer);
  timer=active?setInterval(()=>show(current+1),2000/Number(speed.value)):undefined;
  play.textContent=active?'Pause':'Play';
}
links.forEach(link=>link.onclick=()=>{playback(false);show(Number(link.dataset.goto))});
play.onclick=()=>playback(!timer);
speed.onchange=()=>playback(Boolean(timer));
zoom.onclick=()=>zoom.setAttribute('aria-pressed',String(document.querySelector('.viewer').classList.toggle('zoom')));
show(0);
</script></body></html>`;
}

export function assertProofArtifacts(
  manifest: ProofManifest,
  artifacts: Readonly<Record<string, ProofArtifact>>,
): void {
  const seen = new Set<string>();
  for (const step of manifest.outcomeWalkthrough?.steps ?? []) {
    if (
      (step.surface ?? manifest.runtimeTarget?.surface) === "cli" &&
      step.screenshot === undefined &&
      step.screenshotSha256 === undefined
    )
      continue;
    const value = step.screenshot ? artifacts[step.screenshot] : undefined;
    if (!value?.length) throw new TypeError("Missing screenshot artifact.");
    const digest = createHash("sha256").update(value).digest("hex");
    if (digest !== step.screenshotSha256) throw new TypeError("Screenshot digest mismatch.");
    if (seen.has(digest)) throw new TypeError("Duplicate screenshot digest.");
    seen.add(digest);
  }
}
