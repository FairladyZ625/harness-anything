import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import type { AgentSkillDeclarationV1 } from "@harness-anything/kernel";
import { lookupAgentSkillGitTree, type AgentSkillGitTree } from "./agent-skill-git-tree.ts";

export interface ResolvedAgentSkill {
  readonly id: string;
  readonly sourceDir: string;
  readonly skillFile: string;
  /** Set when the work tree does not hold the directory and the repository's Git tree supplies it. */
  readonly gitTree?: AgentSkillGitTree;
}
export interface AgentSkillCatalogRow {
  readonly id: string;
  readonly path: string;
  readonly source: "user" | "project";
}

export interface AgentSkillCatalogReadOptions {
  /** `execution` is the minimal projection a runtime execution credential may receive. */
  readonly projection?: "gui" | "execution";
  /** Fixture seam for discovery tests; production uses the serving user's home. */
  readonly userHome?: string;
}

/** The `repo.agent.skills.list` result: discovery and its GUI envelope live in one place. */
export function readAgentSkillsGui(
  rootDir: string,
  options: AgentSkillCatalogReadOptions = {},
): {
  readonly schema: "agent-skill-catalog/v1";
  readonly ok: true;
  readonly skills: readonly AgentSkillCatalogRow[];
} {
  const skills = discoverAgentSkills({
    rootDir,
    ...(options.userHome === undefined ? {} : { userHome: options.userHome }),
  });
  return {
    schema: "agent-skill-catalog/v1",
    ok: true,
    skills: options.projection === "execution" ? executionAgentSkillCatalog(rootDir, skills) : skills,
  };
}

/**
 * A runtime execution credential may read the catalog but not the host's skill roots. Keep only
 * repository-owned rows and address each by a POSIX path relative to the served repository.
 * User-level skills and project links that resolve outside the repository are host state the
 * relay cannot rely on, so they are omitted rather than disclosed.
 */
function executionAgentSkillCatalog(
  rootDir: string,
  rows: readonly AgentSkillCatalogRow[],
): readonly AgentSkillCatalogRow[] {
  const lexicalRoot = path.resolve(rootDir),
    repositoryRoot = existsSync(lexicalRoot) ? realpathSync(lexicalRoot) : lexicalRoot;
  return rows.flatMap((row) => {
    if (row.source !== "project") return [];
    const relative = path.relative(repositoryRoot, row.path);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return [];
    return [{ ...row, path: relative === "" ? "." : relative.split(path.sep).join(path.posix.sep) }];
  });
}
export function discoverAgentSkills(input: {
  readonly rootDir: string;
  readonly userHome?: string;
}): readonly AgentSkillCatalogRow[] {
  const projectRoot = path.resolve(input.rootDir),
    userHome = input.userHome ?? homedir(),
    roots: readonly {
      readonly root: string;
      readonly source: AgentSkillCatalogRow["source"];
      readonly followSkillLinks?: boolean;
    }[] = [
      { root: path.join(userHome, ".claude", "skills"), source: "user" },
      { root: path.join(userHome, ".agents", "skills"), source: "user" },
      { root: path.join(userHome, ".codex", "skills"), source: "user" },
      { root: path.join(projectRoot, ".claude", "skills"), source: "project" },
      { root: path.join(projectRoot, "skills"), source: "project" },
      { root: path.join(projectRoot, ".agents", "skills"), source: "project", followSkillLinks: true },
      { root: path.join(resolveHarnessLayout(projectRoot).authoredRoot, "skills"), source: "project" },
    ];
  const rows = new Map<string, AgentSkillCatalogRow>(),
    visitedRoots = new Set<string>();
  for (const candidate of roots)
    discoverSkillRoot(candidate.root, candidate.source, rows, visitedRoots, candidate.followSkillLinks === true);
  return [...rows.values()].sort(
    (left, right) => left.id.localeCompare(right.id) || left.path.localeCompare(right.path),
  );
}
export function resolveAgentSkills(input: {
  readonly rootDir: string;
  readonly skills?: readonly AgentSkillDeclarationV1[];
}): readonly ResolvedAgentSkill[] {
  const layout = resolveHarnessLayout(input.rootDir),
    lexicalRoot = path.resolve(layout.authoredRoot),
    rootDir = existsSync(lexicalRoot) ? realpathSync(lexicalRoot) : lexicalRoot,
    lexicalRepoRoot = path.resolve(layout.rootDir),
    repoRoot = existsSync(lexicalRepoRoot) ? realpathSync(lexicalRepoRoot) : lexicalRepoRoot,
    skills = input.skills ?? [];
  return skills.map((skill) => resolveAgentSkill(rootDir, repoRoot, skill));
}

/**
 * Repository skills are a property of the serving repository, not of a portable Agent identity:
 * a user-level Agent copied between repositories must not fail because one repository owns a
 * procedure the identity does not carry. The repository Settings add those directories for every
 * dispatch; the Agent's own declaration wins when both name the same skill id.
 */
export function mergeRepositorySkills(
  declared: readonly AgentSkillDeclarationV1[] | undefined,
  repositoryPaths: readonly string[] | undefined,
): readonly AgentSkillDeclarationV1[] {
  const merged = [...(declared ?? [])],
    ids = new Set(merged.map((skill) => skill.id)),
    paths = new Set(merged.map((skill) => skill.path));
  for (const skillPath of repositoryPaths ?? []) {
    if (paths.has(skillPath)) continue;
    const id = path.posix.basename(skillPath);
    if (ids.has(id)) continue;
    merged.push({ id, path: skillPath });
    ids.add(id);
    paths.add(skillPath);
  }
  return merged;
}
function resolveAgentSkill(rootDir: string, repoRoot: string, skill: AgentSkillDeclarationV1): ResolvedAgentSkill {
  const candidate = path.isAbsolute(skill.path) ? path.resolve(skill.path) : path.resolve(rootDir, skill.path);
  // The work tree wins whenever it holds anything at the path; only an absent repository-relative
  // path asks the Git tree (a --no-checkout center). An absolute declaration names host state.
  if (!path.isAbsolute(skill.path) && diskEntryAbsent(candidate))
    return resolveGitTreeSkill(repoRoot, candidate, skill);
  if (!existsSync(candidate))
    throw skillError(
      "agent_skill_not_found",
      `Agent skill "${skill.id}" was not found at "${candidate}"; select an available skill directory containing SKILL.md, or correct the declaration path.`,
    );
  const stat = lstatSync(candidate),
    resolved = realpathSync(candidate);
  if (!stat.isDirectory())
    throw skillError(
      "agent_skill_not_found",
      `Agent skill "${skill.id}" is not a directory at "${candidate}"; select a directory containing SKILL.md and update the declaration path.`,
    );
  const skillFile = regularSkillManifest(resolved);
  if (!skillFile)
    throw skillError(
      "agent_skill_manifest_missing",
      `Agent skill "${skill.id}" directory "${resolved}" has no regular SKILL.md; add SKILL.md there or point the declaration at a complete skill directory.`,
    );
  return { id: skill.id, sourceDir: resolved, skillFile };
}
/** Only ENOENT is absence: a dangling link or a file blocking a parent is disk state that wins. */
function diskEntryAbsent(candidate: string): boolean {
  try {
    lstatSync(candidate);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
function resolveGitTreeSkill(repoRoot: string, candidate: string, skill: AgentSkillDeclarationV1): ResolvedAgentSkill {
  const lookup = lookupAgentSkillGitTree(repoRoot, candidate);
  if (lookup.kind === "absent")
    throw skillError(
      "agent_skill_not_found",
      `Agent skill "${skill.id}" was not found at "${candidate}" nor in the repository's Git tree; select an available skill directory containing SKILL.md, or correct the declaration path.`,
    );
  if (lookup.kind === "manifest_missing")
    throw skillError(
      "agent_skill_manifest_missing",
      `Agent skill "${skill.id}" directory "${lookup.gitTree.path}" at commit ${lookup.gitTree.commit} has no regular SKILL.md; add SKILL.md there or point the declaration at a complete skill directory.`,
    );
  return { id: skill.id, sourceDir: candidate, skillFile: path.join(candidate, "SKILL.md"), gitTree: lookup.gitTree };
}
function discoverSkillRoot(
  root: string,
  source: AgentSkillCatalogRow["source"],
  rows: Map<string, AgentSkillCatalogRow>,
  visitedRoots: Set<string>,
  followSkillLinks: boolean,
): void {
  if (!existsSync(root)) return;
  const resolved = realpathSync(root),
    stat = lstatSync(resolved);
  if (!stat.isDirectory() || visitedRoots.has(resolved)) return;
  visitedRoots.add(resolved);
  if (catalogSkillDirectory(resolved, source, rows)) return;
  for (const entry of readdirSync(resolved, { withFileTypes: true })) {
    if (!entry.isDirectory() && !(followSkillLinks && entry.isSymbolicLink())) continue;
    const candidate = path.join(resolved, entry.name);
    if (!existsSync(candidate)) continue;
    const skillDir = realpathSync(candidate);
    if (!lstatSync(skillDir).isDirectory()) continue;
    catalogSkillDirectory(skillDir, source, rows);
  }
}
function catalogSkillDirectory(
  skillDir: string,
  source: AgentSkillCatalogRow["source"],
  rows: Map<string, AgentSkillCatalogRow>,
): boolean {
  if (!regularSkillManifest(skillDir)) return false;
  if (!rows.has(skillDir)) rows.set(skillDir, { id: path.basename(skillDir), path: skillDir, source });
  return true;
}
function regularSkillManifest(skillDir: string): string | null {
  if (!readdirSync(skillDir).includes("SKILL.md")) return null;
  const manifest = path.join(skillDir, "SKILL.md"),
    stat = lstatSync(manifest);
  return stat.isFile() && !stat.isSymbolicLink() ? manifest : null;
}
function skillError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}
