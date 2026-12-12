import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staleAssets = path.join(packageRoot, "dist/cli/src/commands");
if (existsSync(staleAssets)) rmSync(staleAssets, { recursive: true, force: true });
// tsc checks the project first. Emit once with the compiler's own output paths.
// Node resolves bare subpaths through workspace exports, even those without a .ts suffix.
const config = ts.getParsedCommandLineOfConfigFile(
  path.join(packageRoot, "tsconfig.build.json"),
  { noCheck: true, noEmit: false },
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic: fail },
);
if (config.errors.length) fail(config.errors[0]);
const program = ts.createProgram(config.fileNames, config.options);
const result = program.emit(undefined, undefined, undefined, false, { after: [linkWorkspaceImports] });
if (result.diagnostics.length) fail(result.diagnostics[0]);

function fail(diagnostic) {
  throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

function linkWorkspaceImports(context) {
  return (file) => {
    function visit(node) {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
      if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith("@harness-anything/")) {
        return ts.visitEachChild(node, visit, context);
      }
      const target = fileURLToPath(import.meta.resolve(specifier.text));
      if (!program.getSourceFile(target) || !target.endsWith(".ts")) {
        throw new Error(`Missing CLI build input for ${specifier.text} imported by ${file.fileName}`);
      }
      const relative = path
        .relative(path.dirname(file.fileName), target)
        .split(path.sep)
        .join("/")
        .replace(/\.ts$/u, ".js");
      const linked = context.factory.createStringLiteral(relative.startsWith(".") ? relative : "./" + relative);
      return ts.visitEachChild(node, (child) => (child === specifier ? linked : child), context);
    }
    return ts.visitEachChild(file, visit, context);
  };
}

const bundledPresetAssets = path.resolve(packageRoot, "../preset/assets"),
  publishedPresetAssets = path.join(packageRoot, "dist/preset/assets");
if (existsSync(publishedPresetAssets)) rmSync(publishedPresetAssets, { recursive: true, force: true });
cpSync(bundledPresetAssets, publishedPresetAssets, { recursive: true });
for (const name of ["feishu-ceo-bridge.mjs", "feishu-ceo-bridge-worker.mjs"]) {
  cpSync(path.resolve(packageRoot, "../../tools", name), path.join(packageRoot, "dist/feishu", name));
}
// The build marker identifies the source commit. Rebuilding unchanged HEAD must not make a
// resident daemon drain and restart solely because the asset-copy step generated a new UUID.
// Archive trees (clean-build gate, source tarballs) have no .git to resolve; they share one
// stable marker so a build without commit identity still never looks like a fresh build.
const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: packageRoot, encoding: "utf8" });
const buildCommit = process.env.HARNESS_BUILD_COMMIT?.trim() || commit.stdout.trim() || "source-archive";
writeFileSync(path.join(packageRoot, "dist/build-id.txt"), `${buildCommit}\n`, "utf8");
