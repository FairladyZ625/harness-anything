import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "workspaces",
];

export function sourceDependencyDigest(installRoot) {
  const packageFiles = ["package.json"];
  const packagesRoot = path.join(installRoot, "packages");
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(path.join(packagesRoot, entry.name, "package.json"))) {
      packageFiles.push(`packages/${entry.name}/package.json`);
    }
  }
  const files = ["package-lock.json", ...packageFiles].sort();
  const hash = createHash("sha256");
  hash.update(
    `node-major:${process.versions.node.split(".", 1)[0]}\0platform:${process.platform}\0arch:${process.arch}\0`,
  );
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    const source = readFileSync(path.join(installRoot, file), "utf8");
    const manifest = file === "package-lock.json" ? source : dependencyProjection(source);
    hash.update(manifest);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function dependencyProjection(source) {
  const manifest = JSON.parse(source);
  return JSON.stringify(Object.fromEntries(Object.entries(manifest).filter(([key]) => dependencyFields.includes(key))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(sourceDependencyDigest(path.resolve(process.argv[2] ?? process.cwd())));
}
