import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { checkAuthorizationProviderBoundary } from "../gates/authorization-provider-boundary.mjs";
import { EVIDENCE_INDEX } from "../gates/evidence-index.mjs";
import { lineNumber } from "../gates/ontology-gate-lib.mjs";
import type { CheckResult } from "./checks-ontology.ts";
import type { OntologyVerifyContext } from "./context.ts";

const RECEIPT_PATH = "packages/kernel/src/domain/receipt-domain-registry.ts";
const CAPABILITY_MINT_PATH = "packages/kernel/src/domain/authorization-capability.ts";
const REPO_CELL_AUTH_PATH = "packages/daemon/src/daemon-host/repo-cell-write-authorization.ts";
const REPO_CELL_PATH = "packages/daemon/src/daemon-host/repo-cell.ts";
const CLOUD_WRITER_PATH = "packages/daemon/src/writer-cell/cloud-writer-shard.ts";
const VALID_HOST_AUTHORITIES = new Set([
  "local-process",
  "local-transport",
  "own-session",
  "operator-process",
  "signed-in-person",
]);

function typeContainsNullish(node: ts.TypeNode): boolean {
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.UndefinedKeyword) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (ts.isTypeNode(child) && typeContainsNullish(child)) found = true;
  });
  return found;
}

export async function runDurableActionCapabilityCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];

  // 1. WriteReceipt.authorizationDecision must be non-nullable
  if (!existsSync(path.join(ctx.rootDir, RECEIPT_PATH))) {
    violations.push(`${RECEIPT_PATH}: missing receipt domain registry`);
  } else {
    const sf = ctx.getSourceFile(RECEIPT_PATH);
    let member: ts.PropertySignature | null = null;
    const visit = (node: ts.Node): void => {
      if (!member && ts.isInterfaceDeclaration(node) && node.name.text === "WriteReceipt") {
        const found = node.members.find(
          (candidate): candidate is ts.PropertySignature =>
            ts.isPropertySignature(candidate) &&
            (ts.isIdentifier(candidate.name) || ts.isStringLiteral(candidate.name)) &&
            candidate.name.text === "authorizationDecision",
        );
        if (found) member = found;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (!member) {
      violations.push(`${RECEIPT_PATH}: WriteReceipt.authorizationDecision property is missing`);
    } else {
      const prop = member as ts.PropertySignature;
      if (prop.questionToken || !prop.type || typeContainsNullish(prop.type)) {
        violations.push(
          `${RECEIPT_PATH}:${lineNumber(sf, prop.getStart(sf))}: WriteReceipt.authorizationDecision must be non-nullable`,
        );
      }
    }
  }

  // 2. AuthorizedCapability minting module & no-cast boundary across production + eslint/oxlint config
  if (!existsSync(path.join(ctx.rootDir, CAPABILITY_MINT_PATH))) {
    violations.push(`${CAPABILITY_MINT_PATH}: missing AuthorizedCapability minting module`);
  } else {
    const mintText = ctx.readText(CAPABILITY_MINT_PATH);
    for (const token of [
      "authorizedCapabilityTypeBrand",
      "AuthorizedCapability",
      "createWriteAuthorizationBoundary",
      "resourceScopeForAuthorizedWrite",
    ]) {
      if (!mintText.includes(token)) {
        violations.push(`${CAPABILITY_MINT_PATH}: missing capability token ${token}`);
      }
    }
  }

  for (const file of ctx.listFiles(["packages"]).filter((f) => /\/src\/.*\.(?:ts|tsx|mts|js|mjs)$/u.test(f))) {
    if (file === CAPABILITY_MINT_PATH) continue;
    const text = ctx.readText(file);
    if (!text.includes("AuthorizedCapability")) continue;
    const sf = ctx.getSourceFile(file);
    const checkCast = (node: ts.Node): void => {
      if (
        (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
        node.type.getText(sf).includes("AuthorizedCapability")
      ) {
        violations.push(
          `${file}:${lineNumber(sf, node.getStart(sf))}: casting to AuthorizedCapability outside ${CAPABILITY_MINT_PATH} is forbidden`,
        );
      }
      ts.forEachChild(node, checkCast);
    };
    checkCast(sf);
  }

  const eslintText = existsSync(path.join(ctx.rootDir, "eslint.config.mjs")) ? ctx.readText("eslint.config.mjs") : "";
  if (!eslintText.includes("no-authorized-capability-cast")) {
    violations.push("eslint.config.mjs: missing ha/no-authorized-capability-cast guard");
  }
  const oxlintText = existsSync(path.join(ctx.rootDir, ".oxlintrc.json")) ? ctx.readText(".oxlintrc.json") : "";
  if (!oxlintText.includes("no-authorized-capability-cast")) {
    violations.push(".oxlintrc.json: missing ha/no-authorized-capability-cast guard");
  }

  // 3. RepoCell & CloudWriter capability enforcement wiring
  if (!existsSync(path.join(ctx.rootDir, REPO_CELL_AUTH_PATH))) {
    violations.push(`${REPO_CELL_AUTH_PATH}: missing write authorization boundary`);
  } else {
    const text = ctx.readText(REPO_CELL_AUTH_PATH);
    for (const token of ["createWriteAuthorizationBoundary", "guardRepoCellWriteStore", "boundary.commit("]) {
      if (!text.includes(token)) violations.push(`${REPO_CELL_AUTH_PATH}: missing ${token}`);
    }
  }
  if (existsSync(path.join(ctx.rootDir, REPO_CELL_PATH))) {
    const cellText = ctx.readText(REPO_CELL_PATH);
    if (!cellText.includes("guardRepoCellWriteStore")) {
      violations.push(`${REPO_CELL_PATH}: must wrap repoCell store with guardRepoCellWriteStore`);
    }
  }
  if (existsSync(path.join(ctx.rootDir, CLOUD_WRITER_PATH))) {
    const cloudText = ctx.readText(CLOUD_WRITER_PATH);
    if (!cloudText.includes("AuthorizedCapability") || !cloudText.includes("createWriteAuthorizationBoundary")) {
      violations.push(`${CLOUD_WRITER_PATH}: cloud writer shard must enforce AuthorizedCapability boundary`);
    }
  }

  // 4. Protocol descriptors -> ActionDeclaration / hostAuthority / kindRewrite binding integrity
  const contractRel = "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts";
  if (existsSync(path.join(ctx.rootDir, contractRel))) {
    const contractMod = await ctx.importRepoModule(contractRel);
    const snapshot = ctx.getClosureSnapshot();
    const actions = snapshot.actions ?? [];
    const actionsByKind = new Map<string, any>(actions.map((a: any) => [a.kind, a]));
    const descriptors = [
      ...(contractMod.daemonProtocolCommands ?? []),
      ...(contractMod.daemonActionRoutes ?? []),
      ...(contractMod.entityActionRoutes ?? []),
    ];
    const today = new Date().toISOString().slice(0, 10);
    const knownDecisions = new Set<string>(EVIDENCE_INDEX?.decisions ?? []);

    const readMethods = new Set(
      descriptors.filter((d: any) => d?.commandClass === "repo-read").map((d: any) => d.method),
    );
    let nonReadCount = 0;
    for (const descriptor of descriptors) {
      if (!descriptor || descriptor.commandClass === "repo-read") continue;
      nonReadCount += 1;
      const effectiveKind = descriptor.kindRewrite?.authorizedKind ?? descriptor.actionKind ?? descriptor.id;
      if (descriptor.kindRewrite) {
        const decisionId = descriptor.kindRewrite.decisionId ?? descriptor.kindRewrite.decision;
        const expiresOn = descriptor.kindRewrite.expiresOn;
        if (!decisionId || !knownDecisions.has(decisionId)) {
          violations.push(
            `descriptor ${descriptor.id}: kindRewrite decision ${String(decisionId)} is missing from tools/gates/evidence-index.mjs`,
          );
        }
        if (typeof expiresOn === "string" && expiresOn < today) {
          violations.push(`descriptor ${descriptor.id}: kindRewrite expired on ${expiresOn}`);
        }
      }
      if (descriptor.hostAuthority !== undefined) {
        if (!VALID_HOST_AUTHORITIES.has(descriptor.hostAuthority)) {
          violations.push(
            `descriptor ${descriptor.id}: invalid hostAuthority ${JSON.stringify(descriptor.hostAuthority)}`,
          );
        } else if (descriptor.hostAuthority === "local-process" && !readMethods.has(descriptor.method)) {
          violations.push(
            `descriptor ${descriptor.id}: local-process hostAuthority cannot share a non-read RPC method ${descriptor.method}`,
          );
        }
        continue;
      }
      const action = actionsByKind.get(effectiveKind);
      if (!action) {
        violations.push(
          `descriptor ${descriptor.id}: non-read descriptor action ${effectiveKind} has no ActionDeclaration and no hostAuthority`,
        );
        continue;
      }
      if (action.ontology) {
        const sources = action.ontology.sources ?? [];
        const exemptions = action.ontology.exemptions ?? [];
        for (const source of sources) {
          if (!source?.candidateId || !source?.route) {
            violations.push(`action ${action.kind}: invalid ontology source binding`);
          }
        }
        const requiresSources =
          action.residency?.scope === "canonical" && action.receiptSettlement !== "none" && !action.catalogId;
        if (requiresSources && sources.length === 0 && exemptions.length === 0) {
          violations.push(`action ${action.kind}: durable action lacks ontology.sources registration`);
        }
      }
    }
    if (nonReadCount === 0) {
      violations.push(`${contractRel}: zero non-read descriptors discovered (refusing vacuous proof)`);
    }
  }

  return {
    id: "durable-action-capability",
    ok: violations.length === 0,
    violations,
    summary: "T4-1 AuthorizedCapability + descriptor/action bindings verified",
  };
}

export async function runAuthorizationProviderBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = checkAuthorizationProviderBoundary(ctx.rootDir);
  return {
    id: "authorization-provider-boundary",
    ok: violations.length === 0,
    violations,
    summary: `${violations.length} provider boundary violation(s)`,
  };
}
