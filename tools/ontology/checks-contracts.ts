import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import * as Schema from "effect/Schema";
import { archivedSubmissionArtifactReadViolations } from "../archived-submission-artifact-read-contract.mjs";
import { evaluateApiContractRegistryWithContext } from "./checks-api-registry.ts";
import { checkCatalogSchema } from "../check-catalog-schema.mjs";
import { findCliErrorCodeViolations } from "../check-cli-error-codes.mjs";
import { findCliHelpContractViolations } from "../check-cli-help-contract.mjs";
import { checkCliPathContract } from "../check-cli-path-contract.mjs";
import { checkCliStructure } from "../check-cli-structure.mjs";
import { findErrorClassificationViolations } from "../check-error-classification.mjs";
import { checkLocaleContent } from "../check-locale-content.mjs";
import { checkTemplateCommandSurface } from "../check-template-command-surface.mjs";
import { entryPairs, entryValues, loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { validateLockfile } from "../gates/dependency-policy.mjs";
import { checkDerivedContracts, discoverContractFiles, loadContracts } from "../gates/derived-contracts.mjs";
import { validateSchemaClosure } from "../gates/schema-closure.mjs";
import { checkEntityDocContract } from "../generate-entity-doc-contract.mjs";
import { hasContractEvidence, missingEventStoreEvidence } from "../implementation-contract-evidence.mjs";
import { checkEntityIdLinksWithContext } from "./checks-entity-id-links.ts";
import type { CheckResult } from "./checks-ontology.ts";
import { TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";

export async function runApiContractRegistryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = await evaluateApiContractRegistryWithContext(ctx);
  return {
    id: "check-api-contract-registry",
    ok: violations.length === 0,
    violations,
    summary: "daemon JSON-RPC & fleet catalog verified",
  };
}

export async function runDerivedContractsAndSchemaClosureCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const derivedErrors = await checkDerivedContracts(ctx.rootDir);
  const closureErrors =
    derivedErrors.length > 0
      ? []
      : await validateSchemaClosure(ctx.rootDir, await loadContracts(ctx.rootDir, discoverContractFiles(ctx.rootDir)));
  const violations = [...derivedErrors, ...closureErrors];
  return {
    id: "schema-closure",
    ok: violations.length === 0,
    violations,
    summary: "derived contracts & schema closure verified",
  };
}

export async function runSchemaContractsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const registryPath = "packages/kernel/src/schemas/registry.ts";
  if (!existsSync(path.join(ctx.rootDir, registryPath))) {
    return { id: "check-schema-contracts", ok: false, violations: [`missing ${registryPath}`], summary: "0 schemas" };
  }
  const { schemaRegistry } = await ctx.importRepoModule(registryPath);
  const expectedSchemaIds = [
    "harness-config",
    "task-frontmatter",
    "decision-package",
    "entity-relations",
    "fact-event",
    "task-snapshot",
    "publishable-projection",
    "template-catalog",
    "vertical-definition",
    "legacy-index",
    "legacy-collision-report",
    "sqlite-task-row",
    "harness-check-report",
    "docs-release-promotion-bundle",
    "subtask-plan",
  ];
  const violations: string[] = [];
  const registryIds = schemaRegistry.map((entry: any) => entry.id).sort();
  const expectedIds = [...expectedSchemaIds].sort();
  if (JSON.stringify(registryIds) !== JSON.stringify(expectedIds)) {
    violations.push(`schema registry ids must be exactly: ${expectedIds.join(", ")}`);
  }

  for (const entry of schemaRegistry) {
    for (const filePath of [entry.jsonSchemaPath, entry.validFixturePath, entry.invalidFixturePath]) {
      if (!existsSync(path.join(ctx.rootDir, filePath))) violations.push(`${entry.id}: missing ${filePath}`);
    }
    const jsonSchemaAbs = path.join(ctx.rootDir, entry.jsonSchemaPath);
    if (existsSync(jsonSchemaAbs)) {
      const jsonSchema = JSON.parse(ctx.readText(entry.jsonSchemaPath));
      if (jsonSchema["x-harness-schema-id"] !== entry.id) {
        violations.push(`${entry.jsonSchemaPath}: x-harness-schema-id must be ${entry.id}`);
      }
      if (jsonSchema.$schema !== "https://json-schema.org/draft/2020-12/schema") {
        violations.push(`${entry.jsonSchemaPath}: $schema must be draft 2020-12`);
      }
      if (jsonSchema.type !== "object") {
        violations.push(`${entry.jsonSchemaPath}: top-level type must be object`);
      }
      if (!Array.isArray(jsonSchema.required) || jsonSchema.required.length === 0) {
        violations.push(`${entry.jsonSchemaPath}: required must name the contract-critical fields`);
      }
    }
    if (existsSync(path.join(ctx.rootDir, entry.validFixturePath))) {
      const fixture = JSON.parse(ctx.readText(entry.validFixturePath));
      try {
        Schema.decodeUnknownSync(entry.schema)(fixture);
      } catch (error: any) {
        violations.push(`${entry.validFixturePath}: valid fixture failed decode: ${error.message}`);
      }
    }
    if (existsSync(path.join(ctx.rootDir, entry.invalidFixturePath))) {
      const fixture = JSON.parse(ctx.readText(entry.invalidFixturePath));
      try {
        Schema.decodeUnknownSync(entry.schema)(fixture);
        violations.push(`${entry.invalidFixturePath}: invalid fixture unexpectedly decoded`);
      } catch {
        // expected
      }
    }
  }
  const fixtureRoot = path.join(ctx.rootDir, "packages/kernel/fixtures/schemas");
  if (existsSync(fixtureRoot)) {
    const fixtureDirs = readdirSync(fixtureRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    if (JSON.stringify(fixtureDirs) !== JSON.stringify(expectedIds)) {
      violations.push(`schema fixture directories must match registry ids: ${expectedIds.join(", ")}`);
    }
  }
  return {
    id: "check-schema-contracts",
    ok: violations.length === 0,
    violations,
    summary: `${schemaRegistry.length} schemas verified`,
  };
}

export function checkEntityFieldCoverage(
  contracts: Record<string, any>,
  expectedFields: Record<string, string[]>,
  decisionAmendableFields: readonly string[],
): string[] {
  const violations: string[] = [];
  for (const entityKind of Object.keys(contracts)) {
    if (!Object.hasOwn(expectedFields, entityKind)) {
      violations.push(`${entityKind}: field contracts exist without an external expected field list`);
    }
  }
  for (const [entityKind, expected] of Object.entries(expectedFields)) {
    const fields = contracts[entityKind];
    if (!fields || typeof fields !== "object" || Object.keys(fields).length === 0) {
      violations.push(`${entityKind}: field contract table must not be empty`);
      continue;
    }
    const actual = Object.keys(fields).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      const missing = expected.filter((f) => !actual.includes(f));
      const extra = actual.filter((f) => !expected.includes(f));
      if (missing.length > 0) violations.push(`${entityKind}: missing field contracts: ${missing.join(", ")}`);
      if (extra.length > 0) violations.push(`${entityKind}: unknown field contracts: ${extra.join(", ")}`);
    }
    for (const [fieldName, contract] of Object.entries<any>(fields)) {
      const prefix = `${entityKind}.${fieldName}`;
      if (!contract || typeof contract !== "object") {
        violations.push(`${prefix}: missing field contract`);
        continue;
      }
      if (!["immutable", "lifecycle", "amendable", "derived"].includes(contract.mutability)) {
        violations.push(`${prefix}: unsupported mutability ${String(contract.mutability)}`);
      }
      const read = Array.isArray(contract.read) ? contract.read : [];
      if (!read.some((s: any) => s?.kind === "projection" || s?.kind === "show")) {
        violations.push(`${prefix}: field must be readable through projection or show output`);
      }
      for (const surface of read) {
        if (!surface?.path || typeof surface.path !== "string")
          violations.push(`${prefix}: read surface must name a path`);
        if (surface?.kind === "projection" && typeof surface.queryable !== "boolean") {
          violations.push(`${prefix}: projection read surface must declare queryable boolean`);
        }
      }
      const write = Array.isArray(contract.write) ? contract.write : [];
      if (contract.mutability === "amendable" && !write.some((s: any) => s?.kind === "amend")) {
        violations.push(`${prefix}: amendable field must declare an amend write surface`);
      }
      if (contract.mutability === "lifecycle" && !write.some((s: any) => s?.kind === "lifecycle")) {
        violations.push(`${prefix}: lifecycle field must declare a lifecycle write surface`);
      }
      if (
        (contract.mutability === "immutable" || contract.mutability === "derived") &&
        (!contract.reason || typeof contract.reason !== "string")
      ) {
        violations.push(`${prefix}: ${contract.mutability} field must declare a reason`);
      }
      if ((contract.mutability === "immutable" || contract.mutability === "derived") && write.length > 0) {
        violations.push(`${prefix}: ${contract.mutability} field must not declare write surfaces`);
      }
    }
  }
  const declaredDecisionAmendable = Object.entries(contracts.decision ?? {})
    .filter(([, c]: [string, any]) => c?.mutability === "amendable")
    .map(([field]) => field)
    .sort();
  const routedDecisionAmendable = [...decisionAmendableFields].sort();
  if (JSON.stringify(declaredDecisionAmendable) !== JSON.stringify(routedDecisionAmendable)) {
    violations.push(
      `decision: amendable fields must match amend routing: declared=${declaredDecisionAmendable.join(", ")} routed=${routedDecisionAmendable.join(", ")}`,
    );
  }
  return violations;
}

export async function runSchemaFieldCoverageCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const mod = await ctx.importRepoModule("packages/kernel/src/domain/entity-field-contracts.ts");
  const allowlist = loadGateAllowlist("check-schema-field-coverage", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["expectedFields"],
    report: false,
  });
  const expectedFields: Record<string, string[]> = {};
  for (const entry of allowlist.expectedFields) {
    if (!entry || typeof entry.entityKind !== "string" || entry.entityKind.trim() === "") {
      return {
        id: "check-schema-field-coverage",
        ok: false,
        violations: ["expectedFields entries must name a non-empty entityKind"],
        summary: "invalid allowlist",
      };
    }
    expectedFields[entry.entityKind] = [...entry.fields].sort();
  }
  const violations = checkEntityFieldCoverage(mod.entityFieldContracts, expectedFields, mod.decisionAmendableFields);
  return {
    id: "check-schema-field-coverage",
    ok: violations.length === 0,
    violations,
    summary: `${Object.keys(expectedFields).length} entity field contracts verified`,
  };
}

export async function runImplementationContractsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const root = ctx.rootDir;
  const allowlist = loadGateAllowlist("check-implementation-contracts", {
    allowlistRoot: path.join(root, "tools/gate-allowlists"),
    requiredSections: [
      "expectedRuntimeTestFiles",
      "packageLockVersions",
      "forbiddenLockfiles",
      "expectedWorkspaceTsconfigs",
      "requiredCompilerOptions",
      "portablePathRequiredSnippets",
      "portablePathTestEvidence",
      "guiCliTextFiles",
      "guiImplementationSnippets",
      "applicationServiceSnippets",
      "guiSecurityEvidence",
      "storeRequiredSnippets",
      "localLifecycleCliTextFiles",
      "localLifecycleRequiredSnippets",
      "taskProjectionRequiredSnippets",
      "extensionRequiredSnippets",
      "extensionSchemaPaths",
      "browserWindowRequiredPatterns",
    ],
    report: false,
  });
  const violations: string[] = [];
  const readJson = (rel: string) => JSON.parse(ctx.readText(rel));
  const rootPackage = readJson("package.json");
  const rootTsconfig = readJson("tsconfig.json");
  if (rootPackage.engines?.node !== ">=24") violations.push("root engines.node must remain >=24");
  if (rootPackage.dependencies?.effect !== "3.22.5") violations.push("effect version must remain 3.22.5");
  if (rootPackage.devDependencies?.typescript !== "5.9.3") violations.push("typescript version must remain 5.9.3");
  if (rootPackage.devDependencies?.["@types/node"] !== "24.13.2")
    violations.push("@types/node version must remain 24.13.2");
  if (!existsSync(path.join(root, "package-lock.json"))) {
    violations.push("package-lock.json is required");
  } else {
    const packageLock = readJson("package-lock.json");
    for (const [lockPath, expected] of entryPairs(allowlist.packageLockVersions, "path", "version")) {
      const actual = packageLock.packages?.[lockPath]?.version;
      if (actual !== expected)
        violations.push(`package-lock ${lockPath} must be ${expected}, got ${actual ?? "missing"}`);
    }
  }
  for (const forbidden of entryValues(allowlist.forbiddenLockfiles)) {
    if (existsSync(path.join(root, forbidden))) violations.push(`${forbidden} is not allowed`);
  }
  const expectedTsconfigs = entryValues(allowlist.expectedWorkspaceTsconfigs).sort();
  const workspaceTsconfigs = (rootTsconfig.references ?? [])
    .map((ref: any) => `${ref.path.replace(/^\.\//, "")}/tsconfig.json`)
    .sort();
  if (JSON.stringify(workspaceTsconfigs) !== JSON.stringify(expectedTsconfigs)) {
    violations.push(`tsconfig references must match expected workspaces: ${expectedTsconfigs.join(", ")}`);
  }
  const reqOpts = Object.fromEntries(allowlist.requiredCompilerOptions.map((e: any) => [e.option, e.value]));
  for (const tsconfigPath of workspaceTsconfigs) {
    const opts = readJson(tsconfigPath).compilerOptions ?? {};
    for (const [key, expected] of Object.entries(reqOpts)) {
      if (opts[key] !== expected)
        violations.push(`${tsconfigPath} compilerOptions.${key} must be ${JSON.stringify(expected)}`);
    }
  }

  const pkgFiles = ctx.listFiles(["packages"]);
  for (const rel of pkgFiles.filter((f) => f.endsWith(".d.ts") && /\/src\//u.test(f))) {
    violations.push(`${rel}: declaration artifacts must be emitted to dist/, never live in src/`);
  }
  const portablePathRel = "packages/kernel/src/layout/portable-path.ts";
  if (!ctx.hasFile(portablePathRel)) {
    violations.push(`missing ${portablePathRel}`);
  } else {
    const text = ctx.readText(portablePathRel);
    for (const snippet of entryValues(allowlist.portablePathRequiredSnippets)) {
      if (!text.includes(snippet)) violations.push(`portable path contract must include ${snippet}`);
    }
  }
  const portableTestRel = "packages/kernel/test/layout/portable-path.test.ts";
  if (!ctx.hasFile(portableTestRel)) {
    violations.push(`missing ${portableTestRel}`);
  } else {
    const text = ctx.readText(portableTestRel);
    for (const ev of entryValues(allowlist.portablePathTestEvidence)) {
      if (!text.includes(ev)) violations.push(`portable path tests must prove: ${ev}`);
    }
  }
  const expectedTests = Object.fromEntries(
    Object.entries(allowlist.expectedRuntimeTestFiles).map(([k, v]) => [k, entryValues(v)]),
  );
  for (const kind of ["gui", "store"] as const) {
    for (const reqPath of expectedTests[kind] ?? []) {
      if (!existsSync(path.join(root, reqPath))) violations.push(`${kind} requires contract test: ${reqPath}`);
    }
  }

  const guiFiles = pkgFiles.filter(
    (f) => f.startsWith("packages/gui/") && /\.(?:ts|tsx|mts|js|jsx|mjs|html)$/u.test(f),
  );
  const guiText = guiFiles.map((f) => ctx.readText(f)).join("\n");
  for (const snippet of entryValues(allowlist.guiImplementationSnippets)) {
    if (!guiText.includes(snippet)) violations.push(`GUI implementation must include ${snippet}`);
  }
  const appText = pkgFiles
    .filter((f) => f.startsWith("packages/application/") && /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(f))
    .map((f) => ctx.readText(f))
    .join("\n");
  for (const snippet of entryValues(allowlist.applicationServiceSnippets)) {
    if (!appText.includes(snippet)) violations.push(`application service must include ${snippet}`);
  }
  for (const { path: testPath, value: id } of allowlist.guiSecurityEvidence) {
    if (!existsSync(path.join(root, testPath)) || !hasContractEvidence(ctx.readText(testPath), id)) {
      violations.push(`${testPath}: missing test contract marker ${id}`);
    }
  }
  const storeText = pkgFiles
    .filter((f) => f.startsWith("packages/storage/src/store/") && !f.endsWith(".d.ts"))
    .map((f) => ctx.readText(f))
    .join("\n");
  for (const snippet of entryValues(allowlist.storeRequiredSnippets)) {
    if (!storeText.includes(snippet)) violations.push(`store implementation must include ${snippet}`);
  }
  if (ctx.readText("packages/kernel/src/index.ts").includes("./store/")) {
    violations.push("kernel public index must not export internal store implementations");
  }
  const storeTest = ctx.readText("packages/storage/test/store/task-event-store.test.ts");
  const daemonTest = ctx.readText("packages/daemon/test/json-rpc-task-settlement.integration.test.ts");
  for (const ev of missingEventStoreEvidence(storeTest, daemonTest)) {
    violations.push(`W3 event-store tests must prove ${ev}`);
  }
  const browserPatterns = allowlist.browserWindowRequiredPatterns.map((e: any) => new RegExp(e.pattern));
  const rendererCredentialPattern = new RegExp(
    [
      "\\.harness-private",
      "raw project paths",
      "bearer(?:[_-]?tokens?)?\\b",
      "(?:access|auth|session|refresh|api|client|operator)[_-]?tokens?\\b",
    ].join("|"),
    "iu",
  );
  for (const rel of pkgFiles.filter((f) => /\.(?:ts|tsx|mts|js|jsx|mjs|html)$/u.test(f) && !f.endsWith(".d.ts"))) {
    const text = ctx.readText(rel);
    const isTest = TEST_OR_FIXTURE_RE.test(rel);
    if (/\/Users\/lizeyu\/Projects\/multica|from\s+["']@multica\//u.test(text)) {
      violations.push(`${rel}: Multica source may not be referenced from public implementation`);
    }
    if (rel.startsWith("packages/kernel/src/domain/")) {
      if (
        /\bfrom\s+["']effect["']|\bimport\s*\(\s*["']effect["']\s*\)|\b(?:Effect|Context|Layer|Queue|Semaphore)\b/u.test(
          text,
        )
      ) {
        violations.push(`${rel}: domain must not use Effect runtime, Context, Layer, Queue, or Semaphore`);
      }
      if (/\bData\.TaggedError\b/u.test(text)) {
        violations.push(`${rel}: domain errors must be plain readonly _tag unions, not Data.TaggedError`);
      }
      if (/\b(?:async\s+function|Promise<|new\s+Promise|fetch\s*\(|Date\.now\s*\(|Math\.random\s*\()/mu.test(text)) {
        violations.push(`${rel}: domain must stay deterministic and synchronous`);
      }
    }
    if (
      !rel.startsWith("packages/cli/src/") &&
      /\b(?:Effect|E|Fx)\.runPromise\w*\s*\(|\brunPromise\w*\s*\(/u.test(text)
    ) {
      violations.push(`${rel}: Effect.runPromise* is only allowed at controller composition roots`);
    }
    if (
      !rel.startsWith("packages/storage/src/store/") &&
      !isTest &&
      /\.(?:writeDocument|archivePackage)\s*\(/u.test(text)
    ) {
      violations.push(`${rel}: authored writes must go through the RepoCell-owned event store`);
    }
    if (rel.startsWith("packages/gui/src/renderer/") && rendererCredentialPattern.test(text)) {
      violations.push(`${rel}: renderer must not access private paths, credentials, or raw project paths`);
    }
    if (rel.startsWith("packages/gui/")) {
      if (/nodeIntegration\s*:\s*true/u.test(text)) violations.push(`${rel}: Electron nodeIntegration must stay false`);
      if (/contextIsolation\s*:\s*false/u.test(text))
        violations.push(`${rel}: Electron contextIsolation must stay true`);
      if (/webSecurity\s*:\s*false/u.test(text)) violations.push(`${rel}: Electron webSecurity must stay true`);
      if (/loadURL\s*\(\s*["']https?:\/\//u.test(text)) violations.push(`${rel}: GUI V1 must not load remote content`);
      if (/\.listen\s*\(\s*["'](?:0\.0\.0\.0|::)["']/u.test(text))
        violations.push(`${rel}: local API must bind to 127.0.0.1 only`);
    }
    if (/new\s+BrowserWindow\s*\(/u.test(text)) {
      for (const req of browserPatterns) {
        if (!req.test(text)) violations.push(`${rel}: BrowserWindow must set ${req.source}`);
      }
    }
    if (
      rel.startsWith("packages/daemon/src/daemon-host/protocol/") &&
      !/(?:^|[-.])(?:contract|validate|validation|types|vocabulary|schema|identifiers|version)(?:[-.]|$)/u.test(rel)
    ) {
      if (/switch\s*\([^)]*status[^)]*\)|if\s*\([^)]*status[^)]*(?:===|!==|==|!=)/iu.test(text)) {
        violations.push(`${rel}: daemon protocol handlers must not infer business state from status values`);
      }
    }
  }
  violations.push(...archivedSubmissionArtifactReadViolations(root));
  return {
    id: "check-implementation-contracts",
    ok: violations.length === 0,
    violations,
    summary: "implementation contracts verified",
  };
}

export async function runEntityDocContractCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  try {
    await checkEntityDocContract(ctx.readText("packages/gui/src/renderer/entity-docs.ts"));
  } catch (error: any) {
    violations.push(error?.message ?? String(error));
  }
  return {
    id: "check-entity-doc-contract",
    ok: violations.length === 0,
    violations,
    summary: "entity-docs generated contract up to date",
  };
}

export async function runCliContractsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  const pathResult = checkCliPathContract({ workspaceRoot: ctx.rootDir });
  violations.push(...pathResult.violations);
  violations.push(...checkCliStructure(ctx.rootDir));
  violations.push(...(await findCliHelpContractViolations(ctx.rootDir)));
  violations.push(...findCliErrorCodeViolations(ctx.rootDir));
  for (const v of findErrorClassificationViolations(ctx.rootDir)) {
    violations.push(`${v.file}:${v.line} [${v.rule}] ${v.reason}`);
  }
  violations.push(...checkLocaleContent({ rootDir: ctx.rootDir }).failures);
  violations.push(...checkTemplateCommandSurface({ rootDir: ctx.rootDir }).failures);
  const contractMod = await ctx.importRepoModule(
    "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts",
  );
  violations.push(...checkCatalogSchema({ rootDir: ctx.rootDir, entries: contractMod.thinCliCommands }).failures);

  return {
    id: "check-cli-contracts",
    ok: violations.length === 0,
    violations,
    summary: `${pathResult.counts.commands} CLI commands & error/help/path contracts verified`,
  };
}

export async function runEntityIdLinksCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = checkEntityIdLinksWithContext(ctx);
  return {
    id: "entity-id-links",
    ok: violations.length === 0,
    violations,
    summary: "entity-id-links static S1/S2/S3 verified",
  };
}

export async function runDependencyPolicyLockCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = validateLockfile(ctx.rootDir);
  return {
    id: "dependency-policy",
    ok: violations.length === 0,
    violations,
    summary: "workspace lockfile policy verified",
  };
}
