import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { OntologyVerifyContext } from "./context.ts";

const ENTITY_KINDS = Object.freeze(["task", "decision", "fact", "agent", "squad", "provider", "session"]);
const CANONICAL_REF_HEAD = new RegExp(`^(?:${ENTITY_KINDS.join("|")})/`, "u");
const RENDERER_ROOT = "packages/gui/src/renderer";
const LINK_PRIMITIVE_PATH = "packages/gui/src/renderer/components/EntityRefLink.tsx";
const LINK_PRIMITIVE_NAME = "EntityRefLink";
const BEHAVIORAL_TEST_PATH = "packages/gui/test/entity-id-links.vitest.ts";
const ACTIVATABLE_INTRINSICS = new Set(["button", "a"]);
const ACTIVATABLE_PROPS = new Set(["onClick", "onDoubleClick", "onActivate", "onPointerDown"]);
const SANCTIONED_COMPONENTS = new Set([LINK_PRIMITIVE_NAME]);

function forEachDescendant(node: ts.Node, visit: (n: ts.Node) => void): void {
  const recurse = (current: ts.Node) => {
    visit(current);
    current.forEachChild(recurse);
  };
  node.forEachChild(recurse);
}

export function isActivatableElement(node: ts.Node): boolean {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  if (!ts.isJsxOpeningElement(opening) && !ts.isJsxSelfClosingElement(opening)) return false;
  const tag = opening.tagName;
  if (ts.isIdentifier(tag)) {
    if (SANCTIONED_COMPONENTS.has(tag.text)) return true;
    if (ACTIVATABLE_INTRINSICS.has(tag.text.toLowerCase())) return true;
    const props = opening.attributes?.properties ?? [];
    return props.some((prop) => ts.isJsxAttribute(prop) && ACTIVATABLE_PROPS.has(prop.name.text));
  }
  return false;
}

export function hasActivatableAncestor(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (isActivatableElement(current)) return true;
    current = current.parent;
  }
  return false;
}

function staticStringValue(
  expression: ts.Expression | undefined,
  locals: Map<string, ts.Expression>,
  depth = 0,
): string | null {
  if (depth > 8 || expression === undefined) return null;
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  if (ts.isTemplateExpression(expression)) {
    let value = expression.head.text;
    for (const span of expression.templateSpans) {
      const inner = staticStringValue(span.expression, locals, depth + 1);
      if (inner === null) return null;
      value += inner + span.literal.text;
    }
    return value;
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringValue(expression.left, locals, depth + 1);
    const right = staticStringValue(expression.right, locals, depth + 1);
    return left === null || right === null ? null : left + right;
  }
  if (ts.isIdentifier(expression)) {
    const binding = locals.get(expression.text);
    return binding === undefined ? null : staticStringValue(binding, locals, depth + 1);
  }
  return null;
}

function staticRefHead(expression: ts.Expression, locals: Map<string, ts.Expression>, depth = 0): string | null {
  const direct = staticStringValue(expression, locals, depth);
  if (direct !== null) return CANONICAL_REF_HEAD.test(direct) ? direct : null;
  if (ts.isTemplateExpression(expression) && CANONICAL_REF_HEAD.test(expression.head.text))
    return `${expression.head.text}…`;
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringValue(expression.left, locals, depth + 1);
    if (left !== null && CANONICAL_REF_HEAD.test(left)) return `${left}…`;
  }
  if (ts.isIdentifier(expression)) {
    const binding = locals.get(expression.text);
    return binding === undefined ? null : staticRefHead(binding, locals, depth + 1);
  }
  return null;
}

function findStaticRefViolations(sourceFile: ts.SourceFile, fileName: string): string[] {
  const locals = new Map<string, ts.Expression>();
  forEachDescendant(sourceFile, (node) => {
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) locals.set(decl.name.text, decl.initializer);
      }
    }
  });
  const violations: string[] = [];
  const record = (value: string | null, node: ts.Node) => {
    if (value === null || hasActivatableAncestor(node)) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push(`${fileName}:${line + 1}: static unlinked entity ref ${value}`);
  };
  forEachDescendant(sourceFile, (node) => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sourceFile);
      if (CANONICAL_REF_HEAD.test(text.trimStart())) record(text.trimStart(), node);
      return;
    }
    const expression = ts.isJsxExpression(node) ? node.expression : undefined;
    if (expression === undefined || ts.isJsxAttribute(node.parent)) return;
    record(staticRefHead(expression, locals), expression);
  });
  return violations;
}

export function checkEntityIdLinksWithContext(ctx: OntologyVerifyContext): string[] {
  const violations: string[] = [];
  for (const file of ctx.listFiles([RENDERER_ROOT]).filter((f) => /\.(?:ts|tsx)$/u.test(f))) {
    const text = ctx.readText(file);
    if (!/(?:task|decision|fact|agent|squad|provider|session)\//u.test(text)) continue;
    violations.push(...findStaticRefViolations(ctx.getSourceFile(file), file));
  }
  if (!existsSync(path.join(ctx.rootDir, LINK_PRIMITIVE_PATH))) {
    violations.push(`${LINK_PRIMITIVE_PATH}: 被批准的实体链接原语不存在 —— 不变量没有统一的合法出口`);
  } else {
    const primitiveText = ctx.readText(LINK_PRIMITIVE_PATH);
    if (!primitiveText.includes(LINK_PRIMITIVE_NAME))
      violations.push(`${LINK_PRIMITIVE_PATH}: 链接原语 ${LINK_PRIMITIVE_NAME} 未导出`);
    const sf = ctx.getSourceFile(LINK_PRIMITIVE_PATH);
    let interactiveWithHandler = false;
    let refTextInsideInteractive = false;
    forEachDescendant(sf, (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : "";
        const hasHandler = (node.attributes?.properties ?? []).some(
          (p) => ts.isJsxAttribute(p) && ACTIVATABLE_PROPS.has(p.name.text),
        );
        if (ACTIVATABLE_INTRINSICS.has(tag.toLowerCase()) && hasHandler) {
          interactiveWithHandler = true;
          const jsxElement = ts.isJsxElement(node.parent) ? node.parent : null;
          for (const child of jsxElement?.children ?? []) {
            forEachDescendant(child, (desc) => {
              if (ts.isIdentifier(desc) && desc.text === "entityRef") refTextInsideInteractive = true;
            });
          }
        }
      }
    });
    if (!interactiveWithHandler) violations.push(`${LINK_PRIMITIVE_PATH}: 链接原语必须渲染一个带点击处理的 button/a`);
    else if (!refTextInsideInteractive)
      violations.push(`${LINK_PRIMITIVE_PATH}: entityRef 文本必须落在带点击处理的交互元素内部`);
  }
  if (!existsSync(path.join(ctx.rootDir, BEHAVIORAL_TEST_PATH))) {
    violations.push(`${BEHAVIORAL_TEST_PATH}: 行为半边测试不存在(DOM 扫描是本不变量的主判据)`);
  }
  return violations;
}
