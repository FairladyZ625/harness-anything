import { readFileSync } from "node:fs";
import path from "node:path";

// Real task ids come in exactly two shapes: ULID (uppercase Crockford base32) or lowercase hex, both 26 chars.
const ownerTaskShape = /^task_(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{26})$/u;
const DAY_MS = 86_400_000;
const ISO_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/u;
const ALLOWED_ENTRY_FIELDS = new Set(["test", "ownerTask", "quarantinedAt", "expiresOn"]);

export const DEFAULT_MAX_QUARANTINE_DAYS = 14;

function parseIsoDateMs(value) {
  if (typeof value !== "string" || !ISO_DATE_SHAPE.test(value)) return Number.NaN;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return Number.NaN;
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : Number.NaN;
}

function resolveNowMs(now = new Date()) {
  if (now instanceof Date) {
    const ms = now.getTime();
    if (Number.isFinite(ms)) return ms;
    throw new Error("test quarantine validation requires a valid Date for now");
  }
  if (typeof now === "number") {
    if (Number.isFinite(now)) return now;
    throw new Error("test quarantine validation requires a finite timestamp for now");
  }
  if (typeof now === "string") {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
    throw new Error(`test quarantine validation received invalid now timestamp: ${now}`);
  }
  throw new Error("test quarantine validation requires now to be a Date, ISO string, or epoch ms");
}

function resolveMaxQuarantineDays(maxQuarantineDays = DEFAULT_MAX_QUARANTINE_DAYS) {
  if (!Number.isSafeInteger(maxQuarantineDays) || maxQuarantineDays <= 0) {
    throw new Error(
      `test quarantine validation requires a positive integer maxQuarantineDays: ${String(maxQuarantineDays)}`,
    );
  }
  return maxQuarantineDays;
}

export function validateTestQuarantine(value, options = {}) {
  const nowMs = resolveNowMs(options.now);
  const maxDays = resolveMaxQuarantineDays(options.maxQuarantineDays);
  const errors = [];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.schema !== "harness-test-quarantine/v1" ||
    !Array.isArray(value.tests)
  ) {
    return ["test quarantine must be a harness-test-quarantine/v1 object with a tests array"];
  }
  const seen = new Set();
  for (const [index, entry] of value.tests.entries()) {
    const label = `test quarantine entry ${index + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const fields = Object.keys(entry);
    if (fields.some((field) => !ALLOWED_ENTRY_FIELDS.has(field))) errors.push(`${label} has unknown fields`);
    const target = typeof entry.test === "string" && entry.test.trim() ? entry.test : "unknown";
    if (typeof entry.test !== "string" || !entry.test.trim()) errors.push(`${label} requires a non-empty test name`);
    if (typeof entry.ownerTask !== "string" || !ownerTaskShape.test(entry.ownerTask))
      errors.push(`${label} requires ownerTask task_<id>`);
    const quarantinedMs = parseIsoDateMs(entry.quarantinedAt);
    if (!Number.isFinite(quarantinedMs)) errors.push(`${label} requires quarantinedAt YYYY-MM-DD`);

    let expiresMs = Number.NaN;
    let hasValidExpiresOn = false;
    if (entry.expiresOn !== undefined) {
      expiresMs = parseIsoDateMs(entry.expiresOn);
      if (!Number.isFinite(expiresMs)) {
        errors.push(`${label} requires expiresOn YYYY-MM-DD`);
      } else if (Number.isFinite(quarantinedMs)) {
        if (expiresMs < quarantinedMs) {
          errors.push(`${label} expiresOn (${entry.expiresOn}) cannot precede quarantinedAt (${entry.quarantinedAt})`);
        } else if (expiresMs - quarantinedMs > maxDays * DAY_MS) {
          errors.push(
            `${label} expiresOn (${entry.expiresOn}) exceeds max ${maxDays}-day TTL from ${entry.quarantinedAt}`,
          );
        } else {
          hasValidExpiresOn = true;
        }
      }
    }

    if (Number.isFinite(quarantinedMs)) {
      if (hasValidExpiresOn) {
        const daysPastExpiry = Math.floor((nowMs - expiresMs) / DAY_MS);
        if (daysPastExpiry > 0) {
          errors.push(`${label} (${target}) expired on ${entry.expiresOn} (quarantinedAt ${entry.quarantinedAt})`);
        }
      } else {
        const ageDays = Math.floor((nowMs - quarantinedMs) / DAY_MS);
        if (ageDays > maxDays) {
          errors.push(
            `${label} (${target}) expired after ${maxDays}-day TTL (quarantinedAt ${entry.quarantinedAt}, age ${ageDays} days)`,
          );
        }
      }
    }

    if (typeof entry.test === "string") {
      if (seen.has(entry.test)) errors.push(`${label} duplicates ${entry.test}`);
      seen.add(entry.test);
    }
  }
  return errors;
}

export function readTestQuarantine(repoRoot, options = {}) {
  const value = JSON.parse(readFileSync(path.join(repoRoot, "tools/test-quarantine.json"), "utf8"));
  const errors = validateTestQuarantine(value, options);
  if (errors.length) throw new Error(errors.join("\n"));
  return value.tests;
}
