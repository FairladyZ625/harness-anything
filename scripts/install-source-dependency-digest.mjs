import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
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
  if (existsSync(packagesRoot)) {
    for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(path.join(packagesRoot, entry.name, "package.json"))) {
        packageFiles.push(`packages/${entry.name}/package.json`);
      }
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

/**
 * Verify that `node_modules` matches `package-lock.json`, required toolchain entries, and workspace links.
 * Used both to skip `npm ci` when `.harness-install-deps.sha256` is absent and to validate a staged install
 * before swapping it over the live `node_modules`.
 */
export function verifyInstalledDependencies(installRoot) {
  const lock = readJsonObject(path.join(installRoot, "package-lock.json"));
  if (!lock || !isPlainObject(lock.packages)) {
    return { ok: false, reason: "invalid or missing package-lock.json" };
  }
  const hidden = readJsonObject(path.join(installRoot, "node_modules", ".package-lock.json"));
  if (!hidden || !isPlainObject(hidden.packages) || hidden.lockfileVersion !== lock.lockfileVersion) {
    return { ok: false, reason: "missing or mismatched node_modules/.package-lock.json" };
  }
  for (const [key, hiddenEntry] of Object.entries(hidden.packages)) {
    const lockEntry = lock.packages[key];
    if (!isPlainObject(lockEntry) || !lockEntriesMatch(hiddenEntry, lockEntry)) {
      return { ok: false, reason: `node_modules/.package-lock.json mismatch for ${key}` };
    }
  }
  for (const [key, lockEntry] of Object.entries(lock.packages)) {
    if (key === "" || !isPlainObject(lockEntry)) continue;
    const isOptional = lockEntry.optional === true;
    const installedInHidden = Object.hasOwn(hidden.packages, key);
    if (!isOptional && !installedInHidden) {
      return { ok: false, reason: `missing non-optional lockfile entry in node_modules: ${key}` };
    }
    if (isOptional && !installedInHidden) continue;
    const packageDir = path.join(installRoot, key);
    if (!existsSync(packageDir)) {
      return { ok: false, reason: `missing installed directory: ${key}` };
    }
    if (key.startsWith("node_modules/")) {
      if (!existsSync(path.join(packageDir, "package.json"))) {
        return { ok: false, reason: `missing package.json in ${key}` };
      }
      if (lockEntry.link === true && typeof lockEntry.resolved === "string") {
        const targetDir = path.join(installRoot, lockEntry.resolved);
        if (!existsSync(targetDir) || !sameRealPath(packageDir, targetDir)) {
          return { ok: false, reason: `broken workspace link: ${key}` };
        }
      }
    }
  }
  for (const requiredFile of ["node_modules/typescript/bin/tsc", "node_modules/electron/install.js"]) {
    if (!existsSync(path.join(installRoot, requiredFile))) {
      return { ok: false, reason: `missing required dependency file: ${requiredFile}` };
    }
  }
  for (const [linkRel, targetRel] of collectWorkspaceLinks(installRoot, lock)) {
    const linkPath = path.join(installRoot, linkRel);
    const targetDir = path.join(installRoot, targetRel);
    if (!existsSync(targetDir) || !existsSync(linkPath) || !sameRealPath(linkPath, targetDir)) {
      return { ok: false, reason: `workspace link ${linkRel} does not resolve to ${targetRel}` };
    }
  }
  return { ok: true };
}

/**
 * Populate an isolated staging directory with manifests, npm config, and workspace sources needed so
 * `npm ci` (including workspace `prepare` scripts) runs without mutating the live checkout.
 */
export function prepareStagingWorkspace(installRoot, stagingDir) {
  mkdirSync(stagingDir, { recursive: true });
  for (const requiredFile of ["package.json", "package-lock.json"]) {
    copyFileSync(path.join(installRoot, requiredFile), path.join(stagingDir, requiredFile));
  }
  for (const optionalFile of [".npmrc", "tsconfig.json"]) {
    const sourcePath = path.join(installRoot, optionalFile);
    if (existsSync(sourcePath)) {
      copyFileSync(sourcePath, path.join(stagingDir, optionalFile));
    }
  }
  const packagesSrc = path.join(installRoot, "packages");
  if (existsSync(packagesSrc)) {
    const skipPackageSubdirs = new Set([
      "node_modules",
      "dist",
      "dist-electron",
      "test",
      "build-resources",
      ".runtime-cache",
    ]);
    cpSync(packagesSrc, path.join(stagingDir, "packages"), {
      recursive: true,
      filter: (sourcePath) => {
        const rel = path.relative(packagesSrc, sourcePath);
        if (!rel) return true;
        const parts = rel.split(path.sep);
        if (parts.includes("node_modules")) return false;
        return !(parts.length === 2 && skipPackageSubdirs.has(parts[1]));
      },
    });
  }
}

/**
 * Ensure every workspace link under `node_modules` resolves directly to `installRoot/packages/*`
 * (using relative symlinks on POSIX and junctions on Windows) after moving staged `node_modules`.
 */
export function repairWorkspaceLinks(installRoot) {
  const lock = readJsonObject(path.join(installRoot, "package-lock.json"));
  for (const [linkRel, targetRel] of collectWorkspaceLinks(installRoot, lock)) {
    const linkPath = path.join(installRoot, linkRel);
    const targetDir = path.join(installRoot, targetRel);
    if (!existsSync(targetDir)) continue;
    mkdirSync(path.dirname(linkPath), { recursive: true });
    const existing = lstatSync(linkPath, { throwIfNoEntry: false });
    const hasRelativePosixLink =
      existing?.isSymbolicLink() &&
      (process.platform === "win32" || !path.isAbsolute(readlinkSync(linkPath))) &&
      sameRealPath(linkPath, targetDir);
    if (!hasRelativePosixLink) {
      rmSync(linkPath, { recursive: true, force: true });
      const linkTarget = process.platform === "win32" ? targetDir : path.relative(path.dirname(linkPath), targetDir);
      symlinkSync(linkTarget, linkPath, process.platform === "win32" ? "junction" : "dir");
    }
    if (!sameRealPath(linkPath, targetDir)) {
      throw new Error(`Workspace link ${linkRel} failed to resolve to ${targetRel}`);
    }
  }
}

function collectWorkspaceLinks(installRoot, lock) {
  const links = new Map();
  if (lock && isPlainObject(lock.packages)) {
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (
        key.startsWith("node_modules/") &&
        isPlainObject(entry) &&
        entry.link === true &&
        typeof entry.resolved === "string"
      ) {
        links.set(key, entry.resolved);
      }
    }
  }
  const rootManifest = readJsonObject(path.join(installRoot, "package.json"));
  const packagesRoot = path.join(installRoot, "packages");
  if (rootManifest && Array.isArray(rootManifest.workspaces) && existsSync(packagesRoot)) {
    for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgManifest = readJsonObject(path.join(packagesRoot, entry.name, "package.json"));
      if (pkgManifest && typeof pkgManifest.name === "string" && pkgManifest.name.length > 0) {
        links.set(`node_modules/${pkgManifest.name}`, `packages/${entry.name}`);
      }
    }
  }
  return links;
}

function lockEntriesMatch(hiddenEntry, lockEntry) {
  if (!isPlainObject(hiddenEntry) || !isPlainObject(lockEntry)) return false;
  return (
    hiddenEntry.version === lockEntry.version &&
    hiddenEntry.resolved === lockEntry.resolved &&
    hiddenEntry.integrity === lockEntry.integrity &&
    Boolean(hiddenEntry.link) === Boolean(lockEntry.link)
  );
}

function sameRealPath(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dependencyProjection(source) {
  const manifest = JSON.parse(source);
  return JSON.stringify(Object.fromEntries(Object.entries(manifest).filter(([key]) => dependencyFields.includes(key))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === "--verify-installed") {
    const result = verifyInstalledDependencies(path.resolve(args[1] ?? process.cwd()));
    if (!result.ok) {
      process.stderr.write(`${result.reason}\n`);
      process.exit(1);
    }
  } else if (args[0] === "--prepare-staging") {
    prepareStagingWorkspace(path.resolve(args[1]), path.resolve(args[2]));
  } else if (args[0] === "--repair-workspace-links") {
    repairWorkspaceLinks(path.resolve(args[1] ?? process.cwd()));
  } else {
    process.stdout.write(sourceDependencyDigest(path.resolve(args[0] ?? process.cwd())));
  }
}
