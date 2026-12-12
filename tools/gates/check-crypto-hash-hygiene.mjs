#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import ts from "typescript";

export const CLEANED_PACKAGES = Object.freeze(["application", "daemon", "cli", "gui"]);
export const GATE_ID = "check-crypto-hash-hygiene";
export const GATE_NAME = "crypto-hash hygiene";

/**
 * Remaining cryptographic calls in cleaned packages. Keep this list exact and
 * justify each file using boundary ①, ②, ③, or ④ from the task contract.
 */
const boundary = (maxCalls, reason) => Object.freeze({ maxCalls, boundary: reason });
export const ALLOWED_BOUNDARY_FILES = Object.freeze({
  // packages/application: content integrity, authentication, and persisted event identifiers.
  "packages/application/src/commands/channel-outbox.ts": boundary(
    1,
    "② SHA-256 of message bytes used as the canonical content-blob address",
  ),
  "packages/application/src/commands/entity-action-catalog-executor.ts": boundary(
    1,
    "④ persisted eventId format asserted by the replay/event fixtures",
  ),
  "packages/application/src/commands/entity-pin-action.ts": boundary(
    1,
    "④ persisted eventId format asserted by canonical event tests",
  ),
  "packages/application/src/commands/runtime-report-action.ts": boundary(
    2,
    "④ persisted inbox eventId formats used by retry/replay",
  ),
  "packages/application/src/commands/submission-artifacts.ts": boundary(
    2,
    "② SHA-256 verifies submitted artifact bytes against CAS references",
  ),
  "packages/application/src/commands/task-mutation-write.ts": boundary(
    1,
    "④ persisted task eventId format used by replay",
  ),
  "packages/application/src/commands/task-progress-append.ts": boundary(
    1,
    "④ persisted task-progress eventId format used by replay",
  ),
  "packages/application/src/commands/task-witness-action.ts": boundary(
    1,
    "④ persisted witness eventId format used by replay",
  ),
  "packages/application/src/queries/doc-sync-adjudication.ts": boundary(
    1,
    "④ persisted adjudication eventId format asserted by event fixtures",
  ),
  "packages/application/src/queries/doc-sync-reads.ts": boundary(
    2,
    "② authored document blobSha256 content references",
  ),
  "packages/application/src/queries/kb-read.ts": boundary(1, "② rendered KB content blob address"),
  "packages/application/src/queries/token-usage-detail-read.ts": boundary(
    3,
    "① cursor HMAC signing and SHA-256 derivation of server-held secret keys",
  ),
  "packages/cli/src/cli-kb-import.ts": boundary(1, "② imported content-addressed source blob verification"),
  "packages/gui/src/main/artifact-open-ipc.ts": boundary(
    1,
    "② byte-addressed local cache path for the exact artifact content opened by the system viewer",
  ),

  // packages/daemon: ① credentials/authentication, ② content integrity, ③ snapshots, ④ persisted or wire digests.
  "packages/daemon/src/daemon-host/access-admin-edge-join.ts": boundary(
    1,
    "① X.509 certificate SPKI SHA-256 pin required by the TLS join contract",
  ),
  "packages/daemon/src/daemon-host/access-admin-service.ts": boundary(
    1,
    "① credential digest used to compare access-admin secret material",
  ),
  "packages/daemon/src/daemon-host/agent-runtime-snapshot.ts": boundary(
    1,
    "④ agent-definition snapshot v1 serializes baseUrlHash with sha256 prefix",
  ),
  "packages/daemon/src/daemon-host/agent-skill-snapshot.ts": boundary(
    2,
    "② skill snapshot file digests bind the transferred skill bytes",
  ),
  "packages/daemon/src/daemon-host/artifact-entity-action.ts": boundary(
    1,
    "② artifact entity content-object address from exact bytes",
  ),
  "packages/daemon/src/daemon-host/distill-actions.ts": boundary(1, "② persisted distilled content-object digest"),
  "packages/daemon/src/daemon-host/doc-sync-candidate-scanner.ts": boundary(
    2,
    "② authored document candidate blob verification",
  ),
  "packages/daemon/src/daemon-host/doc-sync-command-actions.ts": boundary(
    5,
    "② document publication and authored blob integrity checks",
  ),
  "packages/daemon/src/daemon-host/doc-sync-details.ts": boundary(
    1,
    "② authored document bytes checked against projected blobSha256",
  ),
  "packages/daemon/src/daemon-host/doc-sync-publication.ts": boundary(
    4,
    "② authored blob integrity and ④ stable runtime-archive operation lookup",
  ),
  "packages/daemon/src/daemon-host/doc-sync-reads.ts": boundary(2, "② read document content-addressed blob references"),
  "packages/daemon/src/daemon-host/entity-document-rematerialize.ts": boundary(
    1,
    "② document blobSha256 comparison before rematerialization",
  ),
  "packages/daemon/src/daemon-host/fleet/blob-fetch.ts": boundary(
    2,
    "② streamed Fleet blob digest and received-byte verification",
  ),
  "packages/daemon/src/daemon-host/fleet/center-lease-claims.ts": boundary(
    1,
    "② downloaded lease artifact bytes checked against the claim digest",
  ),
  "packages/daemon/src/daemon-host/fleet/command-transfer.ts": boundary(
    2,
    "② content digest verification across Fleet transfer boundaries",
  ),
  "packages/daemon/src/daemon-host/fleet/disaster-backup-store.ts": boundary(
    2,
    "② disaster-backup content integrity and ④ stable on-disk namespace",
  ),
  "packages/daemon/src/daemon-host/fleet/center-disaster-backup.ts": boundary(
    1,
    "④ sha256(repoId) is the published disaster-backup directory layout",
  ),
  "packages/daemon/src/daemon-host/fleet/edge-join.ts": boundary(
    1,
    "① edge-join bearer token digest compared with timingSafeEqual",
  ),
  "packages/daemon/src/daemon-host/fleet/peer.ts": boundary(2, "① TLS certificate public-key pin verification"),
  "packages/daemon/src/daemon-host/fleet/upload-client.ts": boundary(
    3,
    "② upload payload and receipt CAS digest verification",
  ),
  "packages/daemon/src/daemon-host/fleet/walreceiver.ts": boundary(
    4,
    "② streamed WAL/basebackup checksums across the Fleet transfer boundary",
  ),
  "packages/daemon/src/daemon-host/fleet-edge-content.ts": boundary(1, "② streamed edge content-object digest"),
  "packages/daemon/src/daemon-host/fleet-edge-doc-read.ts": boundary(1, "② edge document base blob digest"),
  "packages/daemon/src/daemon-host/fleet-edge-mirror.ts": boundary(
    5,
    "② mirror file/blob integrity and ④ persisted headDigest contract",
  ),
  "packages/daemon/src/daemon-host/fleet-edge-task.ts": boundary(
    3,
    "② closeout and authored document blob integrity checks",
  ),
  "packages/daemon/src/daemon-host/gui-catalog.ts": boundary(1, "④ gui-catalog-snapshot/v2 catalogDigest wire field"),
  "packages/daemon/src/daemon-host/kb-publish-action.ts": boundary(
    2,
    "② sanitized KB content digest and published content verification",
  ),
  "packages/daemon/src/daemon-host/local-kb-store.ts": boundary(
    5,
    "② local KB document and asset content-addressed digests",
  ),
  "packages/daemon/src/daemon-host/oidc-center-selection.ts": boundary(1, "① OIDC credential/session selection digest"),
  "packages/daemon/src/daemon-host/peer-handoff-bundle.ts": boundary(
    2,
    "② handoff bundle byte digests verified at both transfer ends",
  ),
  "packages/daemon/src/daemon-host/person-action-runtime.ts": boundary(
    1,
    "④ persisted person-action eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/protocol/daemon-result-validation.ts": boundary(
    1,
    "② daemon result blobSha256 computed from exact transferred bytes",
  ),
  "packages/daemon/src/daemon-host/repo-bootstrap.ts": boundary(
    1,
    "④ stable digest of Git bootstrap content used by the repository bootstrap contract",
  ),
  "packages/daemon/src/daemon-host/repo-cell-action-dispatch.ts": boundary(
    1,
    "④ persisted action eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-api.ts": boundary(
    1,
    "② daemon API result blob reference from exact response bytes",
  ),
  "packages/daemon/src/daemon-host/repo-cell-command-witness.ts": boundary(
    1,
    "④ command-witness anchorsDigest wire field",
  ),
  "packages/daemon/src/daemon-host/repo-cell-command.ts": boundary(2, "④ persisted consent ID and eventId formats"),
  "packages/daemon/src/daemon-host/repo-cell-completion.ts": boundary(
    1,
    "④ persisted completion eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-execution-selection.ts": boundary(
    1,
    "④ persisted execution-selection eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-packets.ts": boundary(
    1,
    "④ sha256-prefixed repository packet wire digest",
  ),
  "packages/daemon/src/daemon-host/repo-cell-runtime-ingress.ts": boundary(
    2,
    "④ deterministic persisted dispatch identity and runtime-ingress eventId used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-settings-state.ts": boundary(
    1,
    "④ persisted Settings eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-submit.ts": boundary(
    1,
    "② submitted document bytes verified against candidate blobSha256",
  ),
  "packages/daemon/src/daemon-host/repo-cell-task-command-docs.ts": boundary(
    4,
    "② authored document blob digests and ④ canonical persisted event digests",
  ),
  "packages/daemon/src/daemon-host/repo-cell-task-create.ts": boundary(
    2,
    "④ persisted task-created eventId format used by replay",
  ),
  "packages/daemon/src/daemon-host/repo-cell-task-maintenance.ts": boundary(
    2,
    "④ persisted task-maintenance eventId formats used by replay",
  ),
  "packages/daemon/src/daemon-host/reviewer-artifact-publication.ts": boundary(
    7,
    "② reviewer artifact and report blob integrity at publication and read boundaries",
  ),
  "packages/daemon/src/daemon-host/runtime-continuation-safety.ts": boundary(
    1,
    "④ persisted continuation specDigest contract",
  ),
  "packages/daemon/src/daemon-host/runtime-execution-principal-store.ts": boundary(
    1,
    "① runtime execution credential digest",
  ),
  "packages/daemon/src/daemon-host/runtime-relay-target.ts": boundary(
    1,
    "④ stable local IPC endpoint identity kept compatible with an already-running daemon",
  ),
  "packages/daemon/src/daemon-host/runtime-handoff-store.ts": boundary(
    2,
    "② runtime handoff blob verification and ④ sha256-prefixed goalDigest",
  ),
  "packages/daemon/src/daemon-host/runtime-handoff.ts": boundary(1, "② checkpoint content blob integrity"),
  "packages/daemon/src/daemon-host/runtime-orphan-recovery.ts": boundary(
    1,
    "② resultRef artifact:runtime-result/sha256 content address",
  ),
  "packages/daemon/src/daemon-host/runtime-session-action-runtime.ts": boundary(
    1,
    "② runtime result artifact content address",
  ),
  "packages/daemon/src/daemon-host/runtime-spawn-adoption.ts": boundary(1, "② runtime result artifact content address"),
  "packages/daemon/src/daemon-host/runtime-spawn-control.ts": boundary(
    8,
    "② runtime result payload integrity and ④ persisted cancel/steer operation and event ID formats",
  ),
  "packages/daemon/src/daemon-host/runtime-queued-steer.ts": boundary(
    1,
    "② queued steer prompt content-blob address validated against the exact prompt bytes",
  ),
  "packages/daemon/src/daemon-host/runtime-spawn-fallback.ts": boundary(
    1,
    "② fallback runtime result artifact content address",
  ),
  "packages/daemon/src/daemon-host/runtime-spawn-settlement.ts": boundary(
    2,
    "② runtime result artifact content addresses",
  ),
  "packages/daemon/src/daemon-host/runtime-spawner.ts": boundary(1, "② runtime result artifact content address"),
  "packages/daemon/src/daemon-host/submit-closeout-facts.ts": boundary(
    3,
    "② submitted closeout artifact content verification",
  ),
  "packages/daemon/src/daemon-host/task-dispatch-recovery.ts": boundary(
    1,
    "④ deterministic persisted dispatch/runtime identity across restarts",
  ),
  "packages/daemon/src/daemon-host/task-review-dispatch.ts": boundary(
    1,
    "④ deterministic persisted review dispatch identity across retries",
  ),
  "packages/daemon/src/daemon-host/transition-document-access.ts": boundary(
    1,
    "② overridden authored document blobSha256",
  ),
  "packages/daemon/src/daemon-host/vertical-script-actions.ts": boundary(
    2,
    "③ preset script output and plan snapshot checksums",
  ),
  "packages/daemon/src/fleet-sync/fleet/replica-install-worker.ts": boundary(
    2,
    "② replica archive and installed content verification",
  ),
  "packages/daemon/src/fleet-sync/fleet/replica-stream-unpack.ts": boundary(1, "② replica archive stream integrity"),
  "packages/daemon/src/runtime-engine/runtime-imported-settlement.ts": boundary(
    1,
    "④ canonical imported-settlement result digest contract",
  ),
  "packages/daemon/src/runtime-engine/skill-eval-runner.ts": boundary(
    1,
    "② runtime resultRef artifact:runtime-result/sha256 content address",
  ),
});

const HASH_CALLS = new Set([
  "createHash",
  "createHmac",
  "sha256Text",
  "sha256Bytes",
  "digestText",
  "stablePayloadHash",
  "stableDigest",
]);

function sourceFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!new Set(["node_modules", "dist", "generated"]).has(entry.name)) files.push(...sourceFiles(absolutePath));
    } else if (
      /\.(?:ts|tsx|js|jsx|mjs)$/u.test(entry.name) &&
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name) &&
      !/\.d\.ts$/u.test(entry.name)
    ) {
      files.push(absolutePath);
    }
  }
  return files;
}

function jsonMethodCallName(node, aliases) {
  if (!ts.isCallExpression(node)) return null;
  const expression = node.expression;
  if (ts.isPropertyAccessExpression(expression) && expression.expression.getText() === "JSON") {
    return expression.name.text;
  }
  return ts.isIdentifier(expression) ? (aliases.get(expression.text) ?? null) : null;
}

function hashCallName(node, aliases) {
  if (!ts.isCallExpression(node)) return null;
  const expression = node.expression;
  if (ts.isIdentifier(expression)) {
    const importedName = aliases.get(expression.text) ?? expression.text;
    if (HASH_CALLS.has(importedName)) return importedName;
  }
  if (ts.isPropertyAccessExpression(expression) && HASH_CALLS.has(expression.name.text)) return expression.name.text;
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === "digest") {
    const callee = expression.getText();
    if (callee.endsWith(".subtle.digest")) return "crypto.subtle.digest";
  }
  return null;
}

export function scanSource(sourceText, relativePath) {
  const sourceFile = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true);
  const hashes = [];
  const deepClones = [];
  const hashAliases = new Map();
  const jsonAliases = new Map();
  function collectAliases(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const moduleName = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          if ((moduleName === "node:crypto" || moduleName === "crypto") && HASH_CALLS.has(importedName)) {
            hashAliases.set(element.name.text, importedName);
          }
          if (HASH_CALLS.has(importedName)) {
            hashAliases.set(element.name.text, importedName);
          }
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isPropertyAccessExpression(node.initializer)
    ) {
      if (
        node.initializer.expression.getText() === "JSON" &&
        ["parse", "stringify"].includes(node.initializer.name.text)
      ) {
        jsonAliases.set(node.name.text, node.initializer.name.text);
      }
    }
    ts.forEachChild(node, collectAliases);
  }
  collectAliases(sourceFile);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      const kind = hashCallName(node, hashAliases);
      if (kind) hashes.push({ kind, line });
      const parseCall = jsonMethodCallName(node, jsonAliases) === "parse";
      if (
        parseCall &&
        node.arguments.length > 0 &&
        jsonMethodCallName(node.arguments[0], jsonAliases) === "stringify"
      ) {
        deepClones.push({ line });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  const cryptoHits = hashes.map((hit) => ({ file: relativePath, ...hit }));
  const deepCloneHits = deepClones.map((hit) => ({ file: relativePath, ...hit }));
  return { hashes, deepClones, cryptoHits, deepCloneHits };
}

export function scanSourceCryptoHygiene(sourceText, relativePath, existingSourceFile) {
  if (!existingSourceFile) return scanSource(sourceText, relativePath);
  const sourceFileText = existingSourceFile.getFullText();
  return scanSource(sourceFileText, relativePath);
}

export function findSourceViolations(sourceText, relativePath, allowedBoundaryFiles = ALLOWED_BOUNDARY_FILES) {
  const scan = scanSource(sourceText, relativePath);
  const violations = scan.deepClones.map(
    ({ line }) => `${relativePath}:${line}: JSON.parse(JSON.stringify(...)) deep clone is forbidden`,
  );
  if (scan.hashes.length === 0) return violations;

  const allowed = allowedBoundaryFiles[relativePath];
  if (!allowed) {
    for (const hit of scan.hashes) {
      violations.push(`${relativePath}:${hit.line}: unregistered ${hit.kind} call in a cleaned package`);
    }
  } else if (scan.hashes.length > allowed.maxCalls) {
    violations.push(
      `${relativePath}: ${scan.hashes.length} hash calls exceed cap ${allowed.maxCalls} (${allowed.boundary})`,
    );
  }
  return violations;
}

export function findSourceCryptoHygieneViolations(sourceText, relativePath, options = {}) {
  return findSourceViolations(sourceText, relativePath, options.allowedBoundaryFiles ?? ALLOWED_BOUNDARY_FILES);
}

export function runGate(root = process.cwd()) {
  const violations = [];
  const packageCounts = {};
  const files = {};
  let totalCryptoCalls = 0;
  let totalDeepClones = 0;

  for (const packageName of fs.readdirSync(path.join(root, "packages"), { withFileTypes: true })) {
    if (!packageName.isDirectory()) continue;
    const packageRoot = path.join("packages", packageName.name, "src");
    for (const absolutePath of sourceFiles(path.join(root, packageRoot))) {
      const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
      const sourceText = fs.readFileSync(absolutePath, "utf8");
      const scan = scanSource(sourceText, relativePath);
      totalDeepClones += scan.deepClones.length;
      if (scan.deepClones.length > 0 || CLEANED_PACKAGES.includes(packageName.name)) {
        violations.push(...findSourceViolations(sourceText, relativePath));
      }
      if (scan.hashes.length > 0) files[relativePath] = scan.hashes.length;
      const packageKey = `packages/${packageName.name}`;
      packageCounts[packageKey] = (packageCounts[packageKey] ?? 0) + scan.hashes.length;
      totalCryptoCalls += scan.hashes.length;
      if (CLEANED_PACKAGES.includes(packageName.name)) {
        // The per-file boundary table is fail-closed for packages cleaned by this task.
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    packageCounts,
    files,
    totalCryptoCalls,
    totalDeepClones,
    gateId: GATE_ID,
    gateName: GATE_NAME,
    violationCount: violations.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = runGate();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    if (result.ok) console.log(`${GATE_NAME}: PASS (crypto=${result.totalCryptoCalls}, deepClones=0)`);
    else {
      console.error(`${GATE_NAME}: FAIL (${result.violationCount} violation(s))`);
      for (const violation of result.violations) console.error(`  - ${violation}`);
    }
  }
  if (!result.ok) process.exitCode = 1;
}
