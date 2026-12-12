import { hash } from "node:crypto";
import { readFileSync } from "node:fs";

const PREDICATE_TYPE = "software-coding/live-acceptance-proof/v1";
const SCHEMA_ID = "live-proof-manifest/v1";
const MANIFEST_PATH = "artifacts/live-proof-manifest.json";
const SHA1_RE = /^[0-9a-f]{40}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const SAFE_ARTIFACT = /^artifacts\/(?:(?!\.\.?\/)[^/\\]+\/)*(?!\.\.?$)[^/\\]+$/u;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|svg)$/iu;
const ALLOWED_MOCK_MODES = new Set(["none", "external-sandbox-only"]);
const ALLOWED_SURFACES = new Set(["gui", "cli", "hybrid"]);
const ALLOWED_STEP_SURFACES = new Set(["gui", "cli"]);
const SELFCHECK_ZERO_KEYS = [
  "consoleErrors",
  "pageErrors",
  "http5xx",
  "brokenImages",
  "externalRequests",
  "localPathLeaks",
  "secretLeaks",
];
const LOCAL_PATH_LEAK_RE = /(?:\/Users\/[^\s"'<>]+|\/home\/[^\s"'<>]+|[A-Za-z]:\\[^\s"'<>]+|file:\/\/\/[^\s"'<>]+)/u;
const EXTERNAL_URL_RE = /https?:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$|\s|["'<>]))[^\s"'<>]+/iu;
const HTML_EXTERNAL_REF_RE =
  /(?:(?:src|href|action|poster)\s*=\s*["']https?:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[:/"'])|url\(\s*["']?https?:\/\/(?!(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[:/"']))/iu;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function findRootSubject(subjects, logicalPath) {
  const pattern = new RegExp(`^(?:(?!artifacts\\/)[^/]+\\/)*${escapeRegex(logicalPath)}$`, "u");
  return subjects.find((item) => typeof item?.path === "string" && pattern.test(item.path));
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function parseIsoTimestamp(value) {
  if (typeof value !== "string" || !ISO_TS_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function scanDuplicateTopLevelKeys(raw) {
  const seen = new Set();
  const duplicates = [];
  for (let i = 0, depth = 0, strStart = -1, escaped = false; i < raw.length; i += 1) {
    const ch = raw[i];
    if (strStart >= 0) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        if (depth === 1) {
          let j = i + 1;
          while (/\s/u.test(raw[j] ?? "")) j += 1;
          if (raw[j] === ":") {
            const key = JSON.parse(raw.slice(strStart, i + 1));
            if (seen.has(key) && !duplicates.includes(key)) duplicates.push(key);
            seen.add(key);
          }
        }
        strStart = -1;
      }
    } else if (ch === '"') strStart = i;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return duplicates;
}

function scanLocalPathLeaks(value, pointer, errors) {
  if (typeof value === "string") {
    if (LOCAL_PATH_LEAK_RE.test(value)) {
      errors.push(`Local filesystem path leak in ${pointer}.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanLocalPathLeaks(value[i], `${pointer}[${i}]`, errors);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      scanLocalPathLeaks(entry, `${pointer}.${key}`, errors);
    }
  }
}

function formatFourLineDiagnostic(summary) {
  const trimmed = String(summary).replace(/\s+/gu, " ").trim();
  return (
    `[门禁 live-acceptance-proof] 违反：${trimmed}\n` +
    `依据：dec_05DBFA5824232BAEC18EB45430/CH1\n` +
    `规范：packages/preset/assets/software-coding/presets/live-acceptance/PRESET.md\n` +
    `修复：修复 live-proof-manifest.json 与截帧并重跑 ha proof selfcheck --write-back 后执行 ha task submit --amend`
  );
}

function emit(result, subjects, predicate, rawMessage) {
  const frame = (diagnostic) =>
    JSON.stringify({
      schema: "preset-script-result/v1",
      produces: [
        {
          capabilityId: "completion-witness",
          payload: {
            result,
            subjects,
            predicateType: PREDICATE_TYPE,
            predicate,
            diagnostic,
          },
        },
      ],
    });
  if (result === "pass") {
    console.log(frame(rawMessage));
    return;
  }
  let summary = String(rawMessage).replace(/\s+/gu, " ").trim();
  let output = frame(formatFourLineDiagnostic(summary));
  while (Buffer.byteLength(output) > 959 && summary.length > 0) {
    summary = summary.slice(0, Math.floor(summary.length * 0.7));
    output = frame(formatFourLineDiagnostic(summary ? `${summary}...` : "Invalid live-proof manifest."));
  }
  console.log(output);
}

const inputPath = JSON.parse(process.env.HA_PRESET_INPUT ?? "{}").witnessInput;
const witness = JSON.parse(readFileSync(inputPath, "utf8"));
const rawSubjects = Array.isArray(witness.subjects) ? witness.subjects : [];
const readableArtifacts = Array.isArray(witness.artifacts) ? witness.artifacts : rawSubjects;
const subjects = rawSubjects.map(({ file: _file, ...identity }) => identity);

const manifestSubject = findRootSubject(rawSubjects, MANIFEST_PATH);
if (!manifestSubject) {
  emit("fail", subjects, {}, `Missing required artifact ${MANIFEST_PATH}.`);
  process.exit(0);
}

const rawManifest = readFileSync(manifestSubject.file, "utf8");
let manifest;
try {
  manifest = JSON.parse(rawManifest);
} catch (error) {
  emit("fail", subjects, {}, `Invalid JSON in ${MANIFEST_PATH}: ${error?.message ?? error}`);
  process.exit(0);
}
if (!isRecord(manifest)) {
  emit("fail", subjects, {}, `${MANIFEST_PATH} must be a JSON object.`);
  process.exit(0);
}

const errors = scanDuplicateTopLevelKeys(rawManifest).map((key) => `Duplicate top-level key "${key}".`);
if (manifest.schema !== SCHEMA_ID) errors.push(`schema must equal "${SCHEMA_ID}".`);

// Invariant 1: runningProcessCommit matches frozen commitSha
const rt = isRecord(manifest.runtimeTarget) ? manifest.runtimeTarget : null;
if (!rt) {
  errors.push('Missing object "runtimeTarget".');
}
const hasCommitField = Object.hasOwn(manifest, "commitSha");
const declaredCommit = manifest.commitSha;
const runningCommit = rt ? rt.runningProcessCommit : undefined;
if (
  !hasCommitField ||
  (declaredCommit !== null && (typeof declaredCommit !== "string" || !SHA1_RE.test(declaredCommit)))
) {
  errors.push('Field "commitSha" must be a 40-char lowercase SHA-1 hex string or null.');
}
if (rt) {
  if (runningCommit !== null && (typeof runningCommit !== "string" || !SHA1_RE.test(runningCommit))) {
    errors.push('Field "runtimeTarget.runningProcessCommit" must be a 40-char lowercase SHA-1 hex string or null.');
  }
  if (witness.code !== null && witness.code !== undefined) {
    const frozenSha = witness.code?.commitSha;
    if (typeof frozenSha !== "string" || !SHA1_RE.test(frozenSha)) {
      errors.push("Frozen witness.code.commitSha is invalid.");
    } else {
      if (declaredCommit !== frozenSha) {
        errors.push(`commitSha does not match frozen commitSha (${frozenSha.slice(0, 12)}).`);
      }
      if (runningCommit !== frozenSha) {
        errors.push(`runtimeTarget.runningProcessCommit does not match frozen commitSha (${frozenSha.slice(0, 12)}).`);
      }
    }
  } else if (hasCommitField) {
    if (declaredCommit === null && runningCommit !== null) {
      errors.push("runtimeTarget.runningProcessCommit must be null when commitSha is null.");
    } else if (typeof declaredCommit === "string" && runningCommit !== declaredCommit) {
      errors.push("runtimeTarget.runningProcessCommit does not match commitSha.");
    }
  }
}

// Invariant 2: generatedAt >= runtimeTarget.startedAt
const generatedAtMs = parseIsoTimestamp(manifest.generatedAt);
if (generatedAtMs === null) {
  errors.push('Field "generatedAt" must be a valid ISO-8601 timestamp with timezone.');
}
const startedAtMs = rt ? parseIsoTimestamp(rt.startedAt) : null;
if (rt && startedAtMs === null) {
  errors.push('Field "runtimeTarget.startedAt" must be a valid ISO-8601 timestamp with timezone.');
}
if (generatedAtMs !== null && startedAtMs !== null && generatedAtMs < startedAtMs) {
  errors.push("generatedAt predates runtimeTarget.startedAt (stale proof).");
}

// Invariant 3: mockMode restricted to "none" or "external-sandbox-only"
if (typeof manifest.mockMode !== "string" || !ALLOWED_MOCK_MODES.has(manifest.mockMode)) {
  errors.push('Field "mockMode" must be "none" or "external-sandbox-only".');
}

// Invariant 4: connectivityProbes >= 1 and all ok
if (!Array.isArray(manifest.connectivityProbes) || manifest.connectivityProbes.length === 0) {
  errors.push('Field "connectivityProbes" must contain at least 1 passing probe.');
} else {
  for (const [index, probe] of manifest.connectivityProbes.entries()) {
    if (!isRecord(probe)) {
      errors.push(`connectivityProbes[${index}] must be an object.`);
      continue;
    }
    if (!nonEmptyString(probe.id)) errors.push(`connectivityProbes[${index}].id must be non-empty.`);
    if (!nonEmptyString(probe.target)) errors.push(`connectivityProbes[${index}].target must be non-empty.`);
    if (probe.ok !== true) errors.push(`connectivityProbes[${index}] failed (ok !== true).`);
    if (
      probe.statusCode !== undefined &&
      (!Number.isSafeInteger(probe.statusCode) || probe.statusCode < 100 || probe.statusCode >= 500)
    ) {
      errors.push(`connectivityProbes[${index}].statusCode=${String(probe.statusCode)} is invalid or 5xx.`);
    }
  }
}

// Invariant 5: outcomeWalkthrough.steps >= 1, all PASS, GUI screenshots exist, match SHA-256, and are globally unique
const surface = rt && typeof rt.surface === "string" && ALLOWED_SURFACES.has(rt.surface) ? rt.surface : null;
if (rt && !surface) {
  errors.push('Field "runtimeTarget.surface" must be "gui", "cli", or "hybrid".');
}
const walkthrough = isRecord(manifest.outcomeWalkthrough) ? manifest.outcomeWalkthrough : null;
const seenScreenshots = new Map();
const screenshotDigests = [];
let guiScreenshotCount = 0;

if (!walkthrough) {
  errors.push('Missing object "outcomeWalkthrough".');
} else {
  if (!nonEmptyString(walkthrough.title)) errors.push('Field "outcomeWalkthrough.title" must be non-empty.');
  if (!Array.isArray(walkthrough.steps) || walkthrough.steps.length === 0) {
    errors.push('Field "outcomeWalkthrough.steps" must contain at least 1 PASS step.');
  } else {
    for (const [index, step] of walkthrough.steps.entries()) {
      if (!isRecord(step)) {
        errors.push(`outcomeWalkthrough.steps[${index}] must be an object.`);
        continue;
      }
      const stepId = nonEmptyString(step.id) ? step.id : `#${index}`;
      if (!nonEmptyString(step.id)) errors.push(`steps[${index}].id must be non-empty.`);
      if (!nonEmptyString(step.title)) errors.push(`steps[${index}].title must be non-empty.`);
      if (step.status !== "PASS") errors.push(`steps[${index}] (${stepId}) status must equal "PASS".`);

      const stepSurface = step.surface ?? (surface === "hybrid" ? "gui" : surface);
      if (typeof stepSurface !== "string" || !ALLOWED_STEP_SURFACES.has(stepSurface)) {
        errors.push(`steps[${index}].surface must be "gui" or "cli".`);
      }

      if (stepSurface === "gui" || step.screenshot !== undefined || step.screenshotSha256 !== undefined) {
        if (typeof step.screenshot !== "string" || EXTERNAL_URL_RE.test(step.screenshot)) {
          errors.push(`steps[${index}].screenshot external URL or non-string path is forbidden.`);
          continue;
        }
        if (!SAFE_ARTIFACT.test(step.screenshot) || !IMAGE_EXT_RE.test(step.screenshot)) {
          errors.push(`steps[${index}].screenshot "${step.screenshot}" must be a safe artifacts/... image path.`);
          continue;
        }
        if (typeof step.screenshotSha256 !== "string" || !SHA256_RE.test(step.screenshotSha256)) {
          errors.push(`steps[${index}].screenshotSha256 must be a 64-char lowercase SHA-256 hex digest.`);
          continue;
        }
        const shotSubject = findRootSubject(readableArtifacts, step.screenshot);
        if (!shotSubject) {
          errors.push(`Screenshot "${step.screenshot}" is missing from submitted artifacts.`);
          continue;
        }
        const bytes = readFileSync(shotSubject.file);
        if (bytes.length === 0) {
          errors.push(`Screenshot "${step.screenshot}" is empty.`);
          continue;
        }
        const actualSha = hash("sha256", bytes, "hex");
        if (actualSha !== step.screenshotSha256) {
          errors.push(
            `Screenshot SHA-256 mismatch for "${step.screenshot}": declared ${step.screenshotSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}.`,
          );
          continue;
        }
        if (seenScreenshots.has(actualSha)) {
          errors.push(
            `Duplicate screenshot SHA-256 detected between steps "${seenScreenshots.get(actualSha)}" and "${stepId}".`,
          );
          continue;
        }
        seenScreenshots.set(actualSha, stepId);
        screenshotDigests.push(actualSha);
        guiScreenshotCount += 1;
      }
    }
    if ((surface === "gui" || surface === "hybrid") && guiScreenshotCount === 0) {
      errors.push(`Surface "${surface}" requires at least 1 verified GUI screenshot step.`);
    }
  }
}

// Invariant 6: selfcheck 7 error/leak counts all === 0 + structural leak scan
const selfcheck = isRecord(manifest.selfcheck) ? manifest.selfcheck : null;
if (!selfcheck) {
  errors.push('Missing object "selfcheck".');
} else {
  if (parseIsoTimestamp(selfcheck.checkedAt) === null) {
    errors.push('Field "selfcheck.checkedAt" must be a valid ISO-8601 timestamp with timezone.');
  }
  for (const field of SELFCHECK_ZERO_KEYS) {
    const count = selfcheck[field];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count !== 0) {
      errors.push(`selfcheck.${field}=${String(count)} must be 0.`);
    }
  }
  if (selfcheck.htmlPath !== undefined) {
    if (typeof selfcheck.htmlPath !== "string" || EXTERNAL_URL_RE.test(selfcheck.htmlPath)) {
      errors.push("selfcheck.htmlPath external URL is forbidden.");
    } else if (!SAFE_ARTIFACT.test(selfcheck.htmlPath) || !/\.html?$/iu.test(selfcheck.htmlPath)) {
      errors.push(`selfcheck.htmlPath "${selfcheck.htmlPath}" must be a safe artifacts/...html path.`);
    } else {
      const htmlSubject = findRootSubject(readableArtifacts, selfcheck.htmlPath);
      if (!htmlSubject) {
        errors.push(`HTML proof "${selfcheck.htmlPath}" is missing from submitted artifacts.`);
      } else {
        const htmlBody = readFileSync(htmlSubject.file, "utf8");
        if (HTML_EXTERNAL_REF_RE.test(htmlBody)) {
          errors.push(`External URL leak detected inside "${selfcheck.htmlPath}".`);
        }
        if (LOCAL_PATH_LEAK_RE.test(htmlBody)) {
          errors.push(`Local filesystem path leak detected inside "${selfcheck.htmlPath}".`);
        }
      }
    }
  }
}
scanLocalPathLeaks(manifest, "manifest", errors);
if (walkthrough && Array.isArray(walkthrough.steps)) {
  for (const [index, step] of walkthrough.steps.entries()) {
    if (!isRecord(step)) continue;
    for (const key of ["screenshot", "caption", "artifactRef", "htmlAnchor"]) {
      if (typeof step[key] === "string" && EXTERNAL_URL_RE.test(step[key])) {
        errors.push(`External URL leak in outcomeWalkthrough.steps[${index}].${key}.`);
      }
    }
  }
}

// Invariant 7: multi-tenant enabled requires passing tenant-isolation negative probe
const multiTenant = rt && isRecord(rt.multiTenant) ? rt.multiTenant : null;
const multiTenantEnabled = multiTenant && typeof multiTenant.enabled === "boolean" ? multiTenant.enabled : null;
if (rt && multiTenantEnabled === null) {
  errors.push('Field "runtimeTarget.multiTenant.enabled" must be a boolean.');
}
let tenantIsolationPassed = false;
if (!Array.isArray(manifest.negativeProbes)) {
  errors.push('Field "negativeProbes" must be an array.');
} else {
  for (const [index, probe] of manifest.negativeProbes.entries()) {
    if (!isRecord(probe)) {
      errors.push(`negativeProbes[${index}] must be an object.`);
      continue;
    }
    if (!nonEmptyString(probe.id)) errors.push(`negativeProbes[${index}].id must be non-empty.`);
    if (!nonEmptyString(probe.category)) errors.push(`negativeProbes[${index}].category must be non-empty.`);
    if (!nonEmptyString(probe.target)) errors.push(`negativeProbes[${index}].target must be non-empty.`);
    if (probe.ok !== true) errors.push(`negativeProbes[${index}] failed (ok !== true).`);
    else if (probe.category === "tenant-isolation") tenantIsolationPassed = true;
  }
  if (multiTenantEnabled === true && !tenantIsolationPassed) {
    errors.push('Multi-tenant mode is enabled but "negativeProbes" lacks a passing "tenant-isolation" probe.');
  }
}

if (errors.length > 0) {
  emit("fail", subjects, {}, errors.join(" "));
} else {
  const screenshotDigest =
    screenshotDigests.length > 0
      ? hash("sha256", JSON.stringify(screenshotDigests), "hex")
      : hash("sha256", "cli-no-screenshots", "hex");
  emit(
    "pass",
    subjects,
    {
      schema: manifest.schema,
      commitSha: manifest.commitSha,
      runningProcessCommit: rt.runningProcessCommit,
      generatedAt: manifest.generatedAt,
      startedAt: rt.startedAt,
      mockMode: manifest.mockMode,
      connectivityProbeCount: manifest.connectivityProbes.length,
      stepCount: walkthrough.steps.length,
      screenshotDigest,
      multiTenantEnabled,
      tenantIsolationPassed,
      consoleErrors: selfcheck.consoleErrors,
      pageErrors: selfcheck.pageErrors,
      http5xx: selfcheck.http5xx,
      brokenImages: selfcheck.brokenImages,
      externalRequests: selfcheck.externalRequests,
      localPathLeaks: selfcheck.localPathLeaks,
      secretLeaks: selfcheck.secretLeaks,
    },
    `Verified live-proof-manifest/v1 (${manifest.connectivityProbes.length} connectivity probes, ${walkthrough.steps.length} PASS steps, ${guiScreenshotCount} unique screenshots).`,
  );
}
