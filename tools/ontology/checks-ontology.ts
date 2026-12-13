import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { git, pathExistsAt, pullRequestBase } from "../gates/git.mjs";
import { auditOntologyClosure } from "../gates/ontology-closure-audit.mjs";
import { lineNumber } from "../gates/ontology-gate-lib.mjs";
import { checkOntologyFacetShards } from "../refresh-ontology-facets.mjs";
import type { OntologyVerifyContext } from "./context.ts";

export interface CheckResult {
  readonly id: string;
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly summary: string;
}

export async function runOntologyClosureCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const baselineFile = "tools/gate-allowlists/ontology-closure.json";
  let revision = process.env.PR_BASE_SHA ?? ctx.baseRef;
  try {
    git(ctx.rootDir, ["rev-parse", "--verify", `${revision}^{commit}`]);
  } catch {
    revision = pullRequestBase(ctx.rootDir);
    git(ctx.rootDir, ["rev-parse", "--verify", `${revision}^{commit}`]);
  }
  const baseline = loadGateAllowlist("ontology-closure", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["candidates"],
    report: false,
  }).candidates;
  const previous = pathExistsAt(ctx.rootDir, revision, baselineFile)
    ? JSON.parse(git(ctx.rootDir, ["show", `${revision}:${baselineFile}`])).entries.candidates
    : null;
  const scan = await ctx.getOntologyScan();
  const result = auditOntologyClosure({
    ...scan,
    baseline,
    previous,
    snapshot: ctx.getClosureSnapshot(),
  });
  const violations = result.findings.map(
    (finding: any) =>
      `${finding.code} ${finding.file ?? baselineFile}:${finding.line ?? ""} ${finding.id ?? ""}: ${finding.reason}`,
  );
  return {
    id: "ontology-closure",
    ok: violations.length === 0,
    violations,
    summary: `${scan.filesScanned} files, ${result.totals?.action ?? 0} actions/${result.totals?.judgment ?? 0} judgments/${result.totals?.policy ?? 0} policies`,
  };
}

export async function runOntologyKindAuthorityCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const { auditKindAuthority } = await import("../gates/ontology-kind-authority.mjs");
  const result = auditKindAuthority(ctx.rootDir);
  const violations = result.findings.map((finding: any) => `${finding.code}: ${finding.detail}`);
  return {
    id: "ontology-kind-authority",
    ok: violations.length === 0,
    violations,
    summary: `${result.canonicalKinds.length} canonical kinds`,
  };
}

export async function runOntologyEventReadTruthCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const eventReadPaths = [
    "packages/application/src/queries/task-query-read.ts",
    "packages/daemon/src/daemon-host/repo-cell-task-query.ts",
    "packages/daemon/src/daemon-host/agent-runtime-read.ts",
  ];
  const legacyReadCalls = new Set(["readFile", "readFileSync", "readMarkdown", "readTaskPackage"]);
  const materializedFields = new Set(["coverageRows", "edges", "factAnchors", "facts", "taskRows", "warnings"]);
  const violations: string[] = [];

  for (const file of eventReadPaths) {
    if (!ctx.hasFile(file) && !existsSync(path.join(ctx.rootDir, file))) {
      violations.push(`${file}: missing event read path`);
      continue;
    }
    const sourceFile = ctx.getSourceFile(file);
    const report = (node: ts.Node, reason: string) => {
      violations.push(`${file}:${lineNumber(sourceFile, node.getStart(sourceFile))}: ${reason}`);
    };
    const callName = (expr: ts.Expression): string | null =>
      ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : null;

    const visit = (node: ts.Node): void => {
      if (ts.isImportSpecifier(node) && legacyReadCalls.has(node.name.text)) {
        report(node, `imports legacy truth reader ${node.name.text}`);
      } else if (ts.isCallExpression(node)) {
        const called = callName(node.expression);
        if (called && legacyReadCalls.has(called)) report(node, `event read calls legacy truth reader ${called}`);
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "materialized" &&
        materializedFields.has(node.name.text)
      ) {
        report(node, `materialized/L1 ${node.name.text} participates in event read output`);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        const fallback = node.right.getText(sourceFile);
        if (/\b(?:source\?\.packageDisposition|l2\.get\s*\()/u.test(fallback)) {
          report(node, `L2 packageDisposition fallback participates: ${fallback}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    if (file === "packages/daemon/src/daemon-host/agent-runtime-read.ts") {
      let handler: ts.Node | null = null;
      const findEvents = (node: ts.Node): void => {
        if (
          handler === null &&
          ts.isPropertyAssignment(node) &&
          node.name.getText(sourceFile) === "events" &&
          (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
        ) {
          handler = node.initializer;
        }
        ts.forEachChild(node, findEvents);
      };
      findEvents(sourceFile);
      if (handler === null) {
        report(sourceFile, "runtime event read handler is missing");
      } else {
        let sourceDecl: ts.VariableDeclaration | null = null;
        const findSource = (node: ts.Node): void => {
          if (
            sourceDecl === null &&
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === "source"
          ) {
            sourceDecl = node;
          }
          ts.forEachChild(node, findSource);
        };
        findSource(handler);
        const expr = sourceDecl ? (sourceDecl as ts.VariableDeclaration).initializer : undefined;
        const okWatermark =
          expr !== undefined &&
          ts.isPropertyAccessExpression(expr) &&
          expr.name.text === "watermark" &&
          ts.isCallExpression(expr.expression) &&
          expr.expression.expression.getText(sourceFile) === "input.projection.readCut";
        if (!okWatermark) {
          report(handler, "runtime event source cursor must come from the projection reader watermark");
        }
      }
    }
  }
  const deduped = [...new Set(violations)];
  return {
    id: "ontology-event-read-truth",
    ok: deduped.length === 0,
    violations: deduped,
    summary: `${eventReadPaths.length} event read paths checked`,
  };
}

export async function runOntologyExplainExecutableActionsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const catalog = ctx.getCatalogSnapshot();
  const violations: string[] = [];
  for (const contract of catalog) {
    const available = new Set(contract.available ?? []);
    for (const action of contract.actions ?? []) {
      if (action.execution === null && available.has(action.id)) {
        violations.push(`${contract.kind}/${action.id}: available action must not have execution: null`);
      }
    }
  }
  return {
    id: "ontology-explain-executable-actions",
    ok: violations.length === 0,
    violations,
    summary: `${catalog.length} entity kinds checked`,
  };
}

export async function runOntologyActionConcurrencyCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const requiredFields = ["expectedVersion", "leasePolicy", "occurrenceClaim", "idempotency", "artifactOwnership"];
  const catalog = ctx.getCatalogSnapshot();
  const violations: string[] = [];
  let total = 0;
  for (const contract of catalog) {
    for (const action of contract.actions ?? []) {
      total += 1;
      const missing: string[] = [];
      if (typeof action.concurrency !== "object" || action.concurrency === null || Array.isArray(action.concurrency)) {
        missing.push("concurrency");
      }
      for (const field of requiredFields) {
        if (!Object.hasOwn(action.concurrency ?? {}, field)) missing.push(`concurrency.${field}`);
      }
      if (missing.length > 0) {
        violations.push(`${contract.kind}/${action.id}: missing ${missing.join(", ")}`);
      }
    }
  }
  return {
    id: "ontology-action-concurrency",
    ok: violations.length === 0,
    violations,
    summary: `${total} actions checked`,
  };
}

export async function runOntologyFacetsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const domain = path.join(ctx.rootDir, "packages/kernel/src/domain");
  const result = await checkOntologyFacetShards(domain, ctx.rootDir);
  const violations = [...result.drifted.map((d) => `drifted: ${d}`), ...result.diagnostic];
  return {
    id: "check-ontology-facets",
    ok: result.ok && violations.length === 0,
    violations,
    summary: `${result.checked} facet shards canonical`,
  };
}
