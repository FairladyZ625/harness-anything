import { spawnSync } from "node:child_process";

// Same marker contract as cli, daemon, and gui: honor HARNESS_BUILD_COMMIT when set,
// resolve HEAD inside a git checkout, and fall back to "source-archive" in gitless archive trees.
export function resolveBuildCommit(rootDir, env = process.env) {
  const stamped = env.HARNESS_BUILD_COMMIT?.trim();
  if (stamped) return stamped;
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" });
  if (commit.status === 0) {
    const resolved = (commit.stdout ?? "").trim();
    if (resolved) return resolved;
  }
  return "source-archive";
}
