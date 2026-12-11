import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const workspaceReferences = [
  "kernel",
  "storage",
  "application",
  "authorization",
  "preset",
  "dsh-plugin",
  "daemon",
  "cli",
  "gui",
];

export function isLinkedWorktree(repoRoot) {
  try {
    return lstatSync(path.join(repoRoot, ".git")).isFile();
  } catch {
    return false;
  }
}

export function prewarmWorkspaceBuildCache({
  repoRoot,
  cacheRoot = path.join(tmpdir(), "harness-local-check-build-cache"),
}) {
  if (!isLinkedWorktree(repoRoot)) return { enabled: false, restored: [], keys: new Map() };
  const keys = workspaceKeys(repoRoot);
  const restored = [];
  mkdirSync(cacheRoot, { recursive: true });

  for (const [workspace, key] of keys) {
    const source = path.join(cacheRoot, workspace, key);
    const distSource = path.join(source, "dist");
    const infoSource = path.join(source, "tsconfig.tsbuildinfo");
    const packageRoot = path.join(repoRoot, "packages", workspace);
    const distTarget = path.join(packageRoot, "dist");
    const infoTarget = path.join(packageRoot, "tsconfig.tsbuildinfo");
    if (!existsSync(distSource) || !existsSync(infoSource) || existsSync(distTarget) || existsSync(infoTarget))
      continue;

    const stagedDist = `${distTarget}.restore-${randomUUID()}`;
    const stagedInfo = `${infoTarget}.restore-${randomUUID()}`;
    try {
      cpSync(distSource, stagedDist, { recursive: true, errorOnExist: true });
      copyFileSync(infoSource, stagedInfo);
      const now = new Date();
      for (const file of sourceFiles(stagedDist)) utimesSync(file, now, now);
      utimesSync(stagedInfo, now, now);
      if (existsSync(distTarget) || existsSync(infoTarget)) continue;
      renameSync(stagedDist, distTarget);
      renameSync(stagedInfo, infoTarget);
      restored.push(workspace);
    } finally {
      rmSync(stagedDist, { recursive: true, force: true });
      rmSync(stagedInfo, { force: true });
    }
  }
  return { enabled: true, restored, keys };
}

export function publishWorkspaceBuildCache({
  repoRoot,
  keys,
  cacheRoot = path.join(tmpdir(), "harness-local-check-build-cache"),
}) {
  if (!isLinkedWorktree(repoRoot)) return { published: [] };
  const published = [];
  mkdirSync(cacheRoot, { recursive: true });

  for (const [workspace, key] of keys) {
    const packageRoot = path.join(repoRoot, "packages", workspace);
    const distSource = path.join(packageRoot, "dist");
    const infoSource = path.join(packageRoot, "tsconfig.tsbuildinfo");
    if (!existsSync(distSource) || !existsSync(infoSource)) continue;
    const workspaceCache = path.join(cacheRoot, workspace);
    const target = path.join(workspaceCache, key);
    if (existsSync(target)) continue;

    mkdirSync(workspaceCache, { recursive: true });
    const stage = mkdtempSync(path.join(workspaceCache, ".stage-"));
    try {
      cpSync(distSource, path.join(stage, "dist"), { recursive: true, errorOnExist: true });
      copyFileSync(infoSource, path.join(stage, "tsconfig.tsbuildinfo"));
      writeFileSync(path.join(stage, "key"), `${key}\n`, { flag: "wx" });
      try {
        renameSync(stage, target);
        published.push(workspace);
      } catch (error) {
        if (!existsSync(target)) throw error;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  return { published };
}

function workspaceKeys(repoRoot) {
  const compilerVersion = JSON.parse(
    readFileSync(path.join(repoRoot, "node_modules/typescript/package.json"), "utf8"),
  ).version;
  const rootConfig = readFileSync(path.join(repoRoot, "tsconfig.json"));
  const rootLock = readFileSync(path.join(repoRoot, "package-lock.json"));
  const rootManifest = readFileSync(path.join(repoRoot, "package.json"));
  const memo = new Map();
  const keyFor = (workspace) => {
    if (memo.has(workspace)) return memo.get(workspace);
    const packageRoot = path.join(repoRoot, "packages", workspace);
    const hash = createHash("sha256");
    hash.update(
      JSON.stringify([
        compilerVersion,
        rootConfig.toString("base64"),
        rootLock.toString("base64"),
        rootManifest.toString("base64"),
      ]),
    );
    const packageJsonPath = path.join(packageRoot, "package.json");
    const configPath = path.join(packageRoot, "tsconfig.json");
    hash.update(readFileSync(packageJsonPath)).update(readFileSync(configPath));
    for (const file of sourceFiles(path.join(packageRoot, "src"))) {
      const relativePath = path.relative(packageRoot, file);
      const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
      hash.update(JSON.stringify([relativePath, digest]));
    }
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    for (const reference of config.references ?? []) {
      const target = path.resolve(packageRoot, reference.path);
      const targetIsDirectory = lstatSync(target).isDirectory();
      const referencedConfigPath = targetIsDirectory ? path.join(target, "tsconfig.json") : target;
      const referencedWorkspace = targetIsDirectory ? path.basename(target) : undefined;
      if (referencedWorkspace && workspaceReferences.includes(referencedWorkspace)) {
        hash.update(keyFor(referencedWorkspace));
      }
      hash.update(readFileSync(referencedConfigPath));
    }
    const key = hash.digest("hex");
    memo.set(workspace, key);
    return key;
  };
  for (const workspace of workspaceReferences) keyFor(workspace);
  return memo;
}

function sourceFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) return sourceFiles(target);
      return entry.isFile() ? [target] : [];
    })
    .sort();
}
