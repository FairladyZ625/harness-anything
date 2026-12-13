import { decodeCatalog } from "./preset-assets.ts";
import { parsePresetJson } from "./preset-json.ts";
import { safeTemplatePath } from "./preset-materialization.ts";
import { isPresetResolutionRecord, presetFailure, resolverContentHash } from "./preset-resolver-common.ts";
import type { DecodedPresetPackageV3, PresetPackageScript } from "./preset-resolver-types.ts";
import { canonicalPresetBytes, parsePresetManifestV3, validatePresetDocumentV1 } from "./preset.contract.ts";
import type { PresetDocumentV1 } from "./preset.contract.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseDocument as parseYamlDocument } from "yaml";

export function decodePresetPackageV3(root: string): DecodedPresetPackageV3 {
  return decodePackage(path.resolve(root), true);
}

export function decodePackage(
  root: string,
  requireLocalCatalog = false,
  trustedDigest?: string,
  scannedFiles?: Map<string, string>,
): DecodedPresetPackageV3 {
  const files = scannedFiles ?? scan(root),
    manifestBody = file(files, "preset.json", "missing_manifest"),
    presetBody = file(files, "PRESET.md", "missing_preset_document"),
    manifest = parsePresetManifestV3(parsePresetJson(manifestBody, "invalid_manifest")),
    document = parseDocument(presetBody),
    task = manifest;
  for (const [name, entrypoint] of Object.entries(task?.entrypoints ?? {}))
    if (!files.has(entrypoint.command))
      throw presetFailure("missing_script", `Entrypoint ${name} command ${entrypoint.command} is missing.`);
  if (task?.policyPath) validatePackagePolicy(file(files, task.policyPath, "missing_policy"));
  const catalogBody = files.get("template-catalog.json"),
    hasSelections = task?.profiles.some((profile) => profile.templateSelections.length > 0) ?? false;
  if (requireLocalCatalog && hasSelections && catalogBody === undefined)
    throw presetFailure(
      "missing_template_catalog",
      `User preset ${manifest.id} must provide template-catalog.json for its template selections.`,
    );
  if (catalogBody !== undefined)
    decodeCatalog(catalogBody, root, ({ locale }) => {
      const target = safeTemplatePath(root, locale.bodyPath, manifest.id),
        relative = path.relative(root, target).split(path.sep).join("/");
      return file(files, relative, "missing_template");
    });
  const packageDigest =
    trustedDigest ??
    (() => {
      const digest = createHash("sha256");
      for (const [name, body] of [...files].sort(([left], [right]) => left.localeCompare(right)))
        digest.update(`${name}\0${Buffer.byteLength(body)}\0`).update(body);
      return digest.digest("hex");
    })();
  return {
    manifest,
    document,
    root,
    files,
    packageDigest,
    manifestSha256: resolverContentHash(canonicalPresetBytes(manifest)),
  } as DecodedPresetPackageV3;
}

export function scan(root: string): Map<string, string> {
  if (!existsSync(root) || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink())
    throw presetFailure("invalid_package", `Preset package ${root} is not a regular directory.`);
  const files = new Map<string, string>(),
    visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name),
          relative = path.relative(root, absolute).split(path.sep).join("/");
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
          throw presetFailure("symlink_forbidden", `Preset package entry ${relative} is not regular.`);
        if (entry.isDirectory()) visit(absolute);
        else files.set(relative, readFileSync(absolute, "utf8"));
      }
    };
  visit(root);
  return files;
}

export function presetPackageScripts(files: Map<string, string>): readonly PresetPackageScript[] {
  const scripts: PresetPackageScript[] = [];
  for (const [name, body] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    if (name === "scripts")
      throw presetFailure("invalid_preset_scripts", `Preset package ships scripts as a non-directory node.`);
    if (!name.startsWith("scripts/")) continue;
    const entry = name.split("/")[1]!;
    if (name.slice("scripts/".length) !== entry)
      throw presetFailure(
        "invalid_preset_scripts",
        `Preset scripts entry scripts/${entry} is not a regular file; ` +
          "subdirectories and other node kinds are not materialized.",
      );
    scripts.push({ name: entry, body });
  }
  return scripts;
}

export function parseDocument(body: string): PresetDocumentV1 {
  const value = presetDocumentValue(body),
    errors = validatePresetDocumentV1(value);
  if (errors.length) throw presetFailure("invalid_preset_document", errors.join("; "));
  if (!isPresetDocumentV1(value)) throw presetFailure("invalid_preset_document", "PRESET.md document is invalid.");
  return value;
}

export function isPresetDocumentV1(value: unknown): value is PresetDocumentV1 {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { schema?: unknown }).schema === "preset-document/v1" &&
    typeof (value as { description?: unknown }).description === "string" &&
    typeof (value as { whenToUse?: unknown }).whenToUse === "string" &&
    typeof (value as { body?: unknown }).body === "string"
  );
}

export function presetDocumentValue(body: string): Record<string, unknown> | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(body);
  if (!match) return null;
  const document = parseYamlDocument(match[1]!, { uniqueKeys: true });
  if (document.errors.length > 0) return null;
  const frontmatter = document.toJS({ maxAliasCount: 0 });
  if (!isPresetResolutionRecord(frontmatter)) return null;
  return {
    ...frontmatter,
    body: match[2]!,
  };
}

export function validatePackagePolicy(body: string): void {
  const value = parsePresetJson(body, "invalid_policy");
  if (
    !isPresetResolutionRecord(value) ||
    Object.keys(value).some((key) => !["schema", "requires"].includes(key)) ||
    value.schema !== "preset-policy/v1" ||
    !Array.isArray(value.requires) ||
    value.requires.some((item) => typeof item !== "string" || !item.trim()) ||
    new Set(value.requires).size !== value.requires.length
  )
    throw presetFailure("invalid_policy", "Preset package policy is invalid.");
}

export function file(files: Map<string, string>, name: string, code: string): string {
  const body = files.get(name);
  if (body === undefined) throw presetFailure(code, `Preset package is missing ${name}.`);
  return body;
}
