#!/usr/bin/env node
/**
 * Workspace dead-export, orphan-file, and phantom-dependency ratchet backed by `knip`.
 *
 * Zero new dead exports, unused exported types, duplicate exports, orphan files,
 * unlisted/phantom dependencies, or unresolved imports are permitted across any workspace.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ALLOWLIST = "tools/gate-allowlists/knip-ratchet.json";
const ZERO_TOLERANCE_SECTIONS = ["dependencies", "devDependencies", "unlisted", "unresolved", "binaries"];

function resolveKnipBin(rootDir) {
  for (const base of [rootDir, path.resolve(import.meta.dirname, "../..")]) {
    for (const rel of ["node_modules/knip/bin/knip.js", "node_modules/knip/bin/knip.ts"]) {
      const candidate = path.join(base, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function runKnipJson(rootDir = process.cwd(), { config = "knip.json", useCache = true } = {}) {
  const bin = resolveKnipBin(rootDir);
  if (!bin) throw new Error("knip binary not found in node_modules");
  const args = [bin, "--config", config, "--no-config-hints", "--reporter", "json"];
  if (useCache && existsSync(path.join(rootDir, "node_modules"))) {
    args.push("--cache");
  }
  const result = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  const raw = (result.stdout ?? "").trim();
  if (!raw) {
    throw new Error(`knip produced no JSON output (exit ${result.status}): ${(result.stderr ?? "").trim()}`);
  }
  return JSON.parse(raw);
}

export function collectKnipFindings(report) {
  const filesSet = new Set([...(report.files ?? [])].map((f) => String(f).replaceAll("\\", "/")));
  const hard = [];
  const exportsSet = new Set();
  const typesSet = new Set();
  const duplicatesSet = new Set();

  for (const issue of report.issues ?? []) {
    const file = String(issue.file ?? "").replaceAll("\\", "/");
    for (const item of issue.files ?? []) {
      const name = typeof item === "string" ? item : (item?.name ?? file);
      if (name) filesSet.add(String(name).replaceAll("\\", "/"));
    }
    for (const section of ZERO_TOLERANCE_SECTIONS) {
      for (const item of issue[section] ?? []) {
        const name = typeof item === "string" ? item : (item?.name ?? JSON.stringify(item));
        hard.push(`${section}: ${file} -> ${name}`);
      }
    }
    for (const item of issue.exports ?? []) {
      exportsSet.add(`${file}#${item.name}`);
    }
    for (const item of issue.types ?? []) {
      typesSet.add(`${file}#${item.name}`);
    }
    for (const group of issue.duplicates ?? []) {
      const names = (Array.isArray(group) ? group : [group])
        .map((d) => d.name ?? d)
        .sort()
        .join("|");
      duplicatesSet.add(`${file}#${names}`);
    }
  }

  return {
    files: [...filesSet].sort(),
    hard: hard.sort(),
    exports: [...exportsSet].sort(),
    types: [...typesSet].sort(),
    duplicates: [...duplicatesSet].sort(),
  };
}

function diffRatchet(label, actualList, baselineList) {
  const actual = new Set(actualList);
  const baseline = new Set(baselineList);
  const violations = [];
  for (const key of actual) {
    if (!baseline.has(key)) violations.push(`unlisted ${label}: ${key}`);
  }
  for (const key of baseline) {
    if (!actual.has(key)) violations.push(`stale ${label} (remove from allowlist): ${key}`);
  }
  return violations;
}

export function checkKnipRatchet(rootDir = process.cwd(), options = {}) {
  const allowlistRel = options.allowlistPath ?? DEFAULT_ALLOWLIST;
  const allowlistAbs = path.join(rootDir, allowlistRel);
  const report = runKnipJson(rootDir, { config: options.config ?? "knip.json", useCache: options.useCache ?? true });
  const findings = collectKnipFindings(report);

  if (options.update) {
    const doc = {
      schema: "harness-anything/gate-allowlist/v1",
      gateId: "check-dead-exports",
      baseline: "Shrink-only knip baseline for legacy workspace exports/types/duplicates; zero growth allowed.",
      entries: {
        exports: findings.exports,
        types: findings.types,
        duplicates: findings.duplicates,
      },
    };
    writeFileSync(allowlistAbs, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    return { ok: true, violations: [], findings };
  }

  const violations = [...findings.files.map((f) => `orphan unused file: ${f}`), ...findings.hard];
  const allowlist = JSON.parse(readFileSync(allowlistAbs, "utf8"));
  const entries = allowlist?.entries ?? {};
  violations.push(...diffRatchet("unused export", findings.exports, entries.exports ?? []));
  violations.push(...diffRatchet("unused exported type", findings.types, entries.types ?? []));
  violations.push(...diffRatchet("duplicate export", findings.duplicates, entries.duplicates ?? []));

  return { ok: violations.length === 0, violations, findings };
}

export function main(argv = process.argv.slice(2)) {
  const update = argv.includes("--update");
  const rootArg = argv.find((a) => !a.startsWith("--"));
  const rootDir = path.resolve(rootArg ?? process.cwd());
  const result = checkKnipRatchet(rootDir, { update });
  if (!result.ok) {
    console.error(`check-dead-exports (knip) failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations.slice(0, 50)) console.error(`  - ${v}`);
    if (result.violations.length > 50) console.error(`  ... and ${result.violations.length - 50} more`);
    return 1;
  }
  console.log(
    `check-dead-exports (knip): ok (0 orphan files, 0 phantom deps, baseline exports=${result.findings.exports.length} types=${result.findings.types.length} duplicates=${result.findings.duplicates.length})`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
