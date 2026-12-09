import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { authoritySessionFor } from "./authorization-provider.ts";
import { consumeKnownError } from "@harness-anything/kernel";
import {
  configureLedgerMaintenance,
  HARNESS_LEDGER_WRITER_ENV,
  installLedgerCommitGuard,
} from "@harness-anything/storage";
import {
  assertCurrentWriter,
  DEFAULT_HARNESS_LOCAL_ROOT,
  DEFAULT_TASK_WIP_LIMIT,
  INITIAL_SETTINGS_V1,
  readSettingsFacet,
  resolveHarnessLayout,
  type SettingsV1,
  type ActorIdentity,
  type WriterGeneration,
  type WriterGenerationToken,
} from "@harness-anything/kernel";
import {
  assertRepositoryScaffoldPlanCurrent,
  compileRepoRepositoryScaffold,
  resolveRepoBootstrapDefaults,
  type RepositoryScaffoldPlan,
} from "@harness-anything/preset";
import {
  canonicalRoot,
  workspaceId,
  type CanonicalRoot,
  type WorkspaceId,
} from "./protocol/daemon-protocol.contract.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";
import { runProcessText } from "./process-port.ts";

export interface RepoBootstrapRequest {
  readonly rootDir: string;
  readonly repoId?: string;
  readonly personId?: string;
  readonly displayName?: string;
  readonly name?: string;
  readonly vertical?: string;
  readonly preset?: string;
  readonly addNpmScripts?: boolean;
  readonly configureOnly?: boolean;
}
interface BootstrapDocument {
  readonly path: string;
  readonly body: string;
  readonly contentSha256: string;
  readonly existingSha256: string | null;
  readonly disposition: OperationalStatus.BootstrapDocumentDisposition;
  readonly updatedRef?: string;
}
export interface RepoBootstrapInput {
  readonly rootDir: CanonicalRoot;
  readonly repoId: WorkspaceId;
  readonly machineDocuments: readonly BootstrapDocument[];
  readonly settingsBootstrap: readonly [settings: SettingsV1, documentBody: string];
  readonly identityAuthorization?: import("./repo-cell-types.ts").RepoCellBinding["identityAuthorization"];
  readonly repositoryPlan: RepositoryScaffoldPlan;
  readonly outputShape: string | null;
  readonly actor: ActorIdentity;
  readonly configureOnly?: boolean;
}
export interface RepoBootstrapReceipt {
  readonly authoredBranch: string | null;
  readonly outcome: OperationalStatus.RepoBootstrapOutcome;
  readonly summary: string;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly preserved: readonly string[];
  readonly drifted: readonly string[];
  readonly commit: string | null;
  readonly next: string;
  readonly plan: Readonly<Record<string, unknown>>;
  readonly publication: {
    readonly ok: boolean;
    readonly commit: string | null;
    readonly changedPaths: readonly string[];
  };
  readonly code?: "bootstrap_readback_failed" | "configure_verify_failed";
  readonly error?: { readonly code: "bootstrap_readback_failed" | "configure_verify_failed"; readonly hint: string };
  readonly nextAction?: string;
}
export function resolveRepoBootstrap(
  request: RepoBootstrapRequest,
  auth: DaemonAuthenticationContext,
): RepoBootstrapInput {
  const uid = auth.unixSocketOwnerBoundary?.ownerUid;
  if (typeof uid !== "number")
    throw repoBootstrapError("bootstrap_identity_unavailable", "Bootstrap requires the local socket owner boundary.");
  const rootDir = canonicalRoot(request.rootDir, true),
    repoId = request.repoId ?? defaultRepoId(rootDir),
    displayName = request.displayName ?? gitIdentity(rootDir);
  if (displayName === undefined)
    throw repoBootstrapError(
      "bootstrap_identity_unavailable",
      'Bootstrap needs --display-name or a configured git user.name; run git config user.name "Your Name".',
    );
  const personId = request.personId ?? `person-${slug(displayName)}`;
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,62}$/u.test(personId))
    throw repoBootstrapError(
      "invalid_person_id",
      "person-id must start with a letter and use letters, numbers, hyphens, or underscores.",
    );
  if (!displayName.trim() || /[\r\n]/u.test(displayName))
    throw repoBootstrapError("invalid_display_name", "display-name must be one non-empty line.");
  if (request.name !== undefined && (!request.name.trim() || /[\r\n]/u.test(request.name)))
    throw repoBootstrapError("invalid_name", "name must be one non-empty line.");
  const layout = resolveHarnessLayout(rootDir),
    existingConfig = configuredBody(layout),
    existingSettings = existingConfig === undefined ? null : readSettingsFacet(existingConfig);
  const normalizedRepoId = workspaceId(repoId),
    requestedVertical = request.vertical?.trim(),
    requestedPreset = request.preset?.trim(),
    bootstrapDefaults = request.configureOnly
      ? {
          verticalId: INITIAL_SETTINGS_V1.defaultVertical,
          presetId: INITIAL_SETTINGS_V1.defaultPreset,
          profileId: INITIAL_SETTINGS_V1.defaultProfile,
          outputShape: null,
        }
      : existingSettings !== null
        ? resolveRepoBootstrapDefaults({
            rootDir,
            verticalId: existingSettings.defaultVertical,
            presetId: existingSettings.defaultPreset,
          })
        : resolveRepoBootstrapDefaults({
            rootDir,
            verticalId: requestedVertical || INITIAL_SETTINGS_V1.defaultVertical,
            ...(requestedPreset ? { presetId: requestedPreset } : {}),
            ...(!requestedPreset && (!requestedVertical || requestedVertical === INITIAL_SETTINGS_V1.defaultVertical)
              ? { preferredPresetId: INITIAL_SETTINGS_V1.defaultPreset }
              : {}),
          }),
    config = [
      "schema: harness-anything/v1",
      `name: ${request.name === undefined ? repoId : JSON.stringify(request.name)}`,
      "layout:",
      "  authoredRoot: harness",
      // A new repository is seeded with the documented default, which is also what the layout parser
      // falls back to when a harness.yaml declares no localRoot at all.
      `  localRoot: ${DEFAULT_HARNESS_LOCAL_ROOT}`,
      "  contextRoot: harness/context",
      "  governanceRoot: harness/governance",
      "settings:",
      `  defaultVertical: ${bootstrapDefaults.verticalId}`,
      `  defaultPreset: ${bootstrapDefaults.presetId}`,
      `  defaultProfile: ${bootstrapDefaults.profileId}`,
      "  tasks:",
      `    wipLimit: ${DEFAULT_TASK_WIP_LIMIT}`,
      "  agenda:",
      `    pinLimit: ${INITIAL_SETTINGS_V1.agenda.pinLimit}`,
      "  scaffolds:",
      `    task: ${INITIAL_SETTINGS_V1.scaffolds.task}`,
      `    repository: ${INITIAL_SETTINGS_V1.scaffolds.repository}`,
      // dec_8B3FCCD256CAC5B0BF3CCEDE58: init is the one place the ecosystem is detected, and the answer is written
      // as a visible setting; nothing guesses again when a worktree is checked out.
      ...(npmWorkspaces(rootDir) ? ["  worktree:", "    setup:", "      - node-modules"] : []),
      "",
    ].join("\n"),
    machineRoot = machineDocumentRoot(rootDir, layout),
    harnessDocument = machineDocument(rootDir, `${machineRoot}/harness.yaml`, existingConfig ?? config, request.name),
    identityDocuments = [harnessDocument],
    initialized = harnessDocument.existingSha256 !== null;
  if (request.configureOnly && !initialized)
    throw repoBootstrapError(
      "workspace_not_initialized",
      "--configure-only reapplies machine configuration to an initialized workspace; run init without it first.",
    );
  const machineDocuments = [...identityDocuments, ...(request.addNpmScripts ? [npmScriptsDocument(rootDir)] : [])],
    settings = readSettingsFacet(harnessDocument.body);
  const oldStandardsRoot = path.join(layout.authoredRoot, "standards");
  if (oldStandardsRoot !== layout.standardsRoot && existsSync(oldStandardsRoot) && !existsSync(layout.standardsRoot))
    throw repoBootstrapError(
      "standards_migration_required",
      "Legacy standards exist without canonical governance standards. Resolve them through an explicit governance task before running init; init will not migrate or dual-read standards.",
    );
  return {
    rootDir,
    repoId: normalizedRepoId,
    actor: { principal: { personId: auth.oidcPrincipal?.personId ?? personId }, executor: null },
    machineDocuments,
    settingsBootstrap: [settings, harnessDocument.body],
    ...(auth.oidcPrincipal === undefined
      ? {}
      : {
          identityAuthorization: {
            session: authoritySessionFor({
              authority: auth.oidcPrincipal.authority,
              provider: auth.oidcPrincipal.provider,
              personId: auth.oidcPrincipal.personId,
              accessToken: auth.oidcPrincipal.accessToken,
              ...(auth.localSessionAccessToken ? { currentAccessToken: auth.localSessionAccessToken } : {}),
            }),
          },
        }),
    repositoryPlan: compileRepoRepositoryScaffold(rootDir, settings),
    outputShape: bootstrapDefaults.outputShape,
    ...(request.configureOnly ? { configureOnly: true } : {}),
  };
}

function defaultRepoId(rootDir: CanonicalRoot): string {
  const base = path
    .basename(rootDir)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return (/^[a-z]/u.test(base) ? base : `repo-${base || "workspace"}`).slice(0, 63);
}

function gitIdentity(rootDir: CanonicalRoot): string | undefined {
  return optionalGit(rootDir, ["config", "--get", "user.name"]) ?? undefined;
}

function slug(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return (/^[a-z]/u.test(normalized) ? normalized : `user-${normalized || "owner"}`).slice(0, 56);
}

function resolveBootstrapAuthoredBranch(rootDir: CanonicalRoot): string {
  const authoredRoot = resolveHarnessLayout(rootDir).authoredRoot;
  /* @gate-identity non-state/environment-io.cd6fcfe8c25c3338 */ mkdirSync(authoredRoot, { recursive: true });
  git(authoredRoot, ["init", "--quiet"]);
  const remote = optionalGit(authoredRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]),
    current = optionalGit(authoredRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    branch = remote?.replace(/^origin\//u, "") ?? current;
  if (!branch || !validBranch(branch))
    throw repoBootstrapError(
      "publication_indeterminate",
      "Bootstrap cannot bind a safe default authored branch before publication.",
    );
  return branch;
}
export function bootstrapRepo(
  input: RepoBootstrapInput,
  activeWriter: WriterGeneration,
  writerToken: WriterGenerationToken,
  authoredBranch?: string | null,
): RepoBootstrapReceipt {
  assertCurrentWriter(activeWriter, writerToken, input.repoId);
  if (input.configureOnly) return configureLedgerOnly(input, authoredBranch);
  assertMachinePlanCurrent(input);
  assertRepositoryScaffoldPlanCurrent(input.repositoryPlan);
  const rootDir = input.rootDir,
    layout = resolveHarnessLayout(rootDir);
  isolateLedgerFromProject(
    layout.rootDir,
    layout.authoredRoot,
    layout.localRoot,
    input.outputShape === "repository-diff",
  );
  const boundBranch = authoredBranch === null ? null : (authoredBranch ?? resolveBootstrapAuthoredBranch(rootDir)),
    ledgerRoot = layout.authoredRoot;
  /* @gate-identity non-state/environment-io.f91d4dbc214c0e3c */ mkdirSync(ledgerRoot, { recursive: true });
  let maintenanceDegraded: string | null = null;
  let before: string | null = null;
  if (boundBranch !== null) {
    git(ledgerRoot, ["init", "--quiet"]);
    const maintenance = configureLedgerMaintenance(ledgerRoot),
      guard = installLedgerCommitGuard(ledgerRoot);
    maintenanceDegraded = [maintenance.degraded, guard.degraded].filter((note) => note !== null).join(" ") || null;
    checkoutAuthoredBranch(ledgerRoot, boundBranch);
    before = optionalGit(ledgerRoot, ["rev-parse", "--verify", "HEAD"]);
  }
  const repositoryDocuments = input.repositoryPlan.documents,
    currentPaths = repositoryDocuments.map(({ path: target }) => target),
    current = new Set(currentPaths),
    orphaned = (boundBranch ? previousRepositoryPaths(ledgerRoot) : []).filter(
      (target) => !current.has(target) && existingSafePath(rootDir, target),
    ),
    createdDocuments = [...input.machineDocuments, ...repositoryDocuments].filter(
      ({ disposition }) => disposition === "created",
    ),
    updatedDocuments = input.machineDocuments.filter(({ disposition }) => disposition === "updated"),
    writtenDocuments = [...createdDocuments, ...updatedDocuments],
    created = createdDocuments.map(({ path: target }) => target),
    updated = updatedDocuments.map(({ path: target, updatedRef }) => updatedRef ?? `${target}#name`),
    preserved = [
      ...input.machineDocuments
        .filter(({ disposition }) => disposition === "preserved")
        .map(({ path: target }) => target),
      ...repositoryDocuments.filter(({ disposition }) => disposition !== "created").map(({ path: target }) => target),
    ],
    drifted = [
      ...new Set([
        ...repositoryDocuments.filter(({ disposition }) => disposition === "drifted").map(({ path: target }) => target),
        ...orphaned,
      ]),
    ];
  for (const document of writtenDocuments) {
    ensureSafeParent(rootDir, document.path);
    /* @gate-identity non-state/environment-io.81621353db3b2f8a */ writeFileSync(
      path.join(rootDir, ...document.path.split("/")),
      document.body,
      "utf8",
    );
  }
  const authoredDocuments = (before ? writtenDocuments : [...input.machineDocuments, ...repositoryDocuments]).flatMap(
      (document) => authoredDocument(layout.authoredRoot, rootDir, document),
    ),
    published = authoredDocuments.map(({ publicPath }) => publicPath),
    trackedPaths = [...new Set([...currentPaths, ...orphaned])];
  let commit: string | null = null;
  if (boundBranch && authoredDocuments.length) {
    git(ledgerRoot, ["add", "-A", "--", ...authoredDocuments.map(({ ledgerPath }) => ledgerPath)]);
    // The ledger commit guard (installed by installLedgerCommitGuard above)
    // refuses every commit without the daemon's writer env marker.
    runProcessText(
      "git",
      [
        "-C",
        ledgerRoot,
        "-c",
        "user.name=Harness Bootstrap",
        "-c",
        "user.email=harness-bootstrap@local.invalid",
        "commit",
        "--quiet",
        "--only",
        "-m",
        "Initialize harness workspace",
        "-m",
        `${repositoryPlanTrailer}${JSON.stringify(trackedPaths)}`,
        "--",
        ...authoredDocuments.map(({ ledgerPath }) => ledgerPath),
      ],
      undefined,
      { ...process.env, [HARNESS_LEDGER_WRITER_ENV]: "1" },
    );
    commit = git(ledgerRoot, ["rev-parse", "HEAD"]).trim();
  }
  const visibleCommit = commit ?? before,
    verified = writtenDocuments.every((document) => {
      const authored = authoredDocument(layout.authoredRoot, rootDir, document)[0];
      return authored && boundBranch
        ? visibleCommit !== null &&
            optionalGitText(ledgerRoot, ["show", `${visibleCommit}:${authored.ledgerPath}`]) === document.contentSha256
        : bootstrapContentHash(readFileSync(path.join(rootDir, ...document.path.split("/")), "utf8")) ===
            document.contentSha256;
    }),
    plan = receiptPlan(input.repositoryPlan),
    next = verified
      ? initNext(rootDir, input.repoId, orphaned.length > 0, maintenanceDegraded)
      : boundBranch
        ? `Inspect published commit ${commit ?? "unknown"} before retrying init.`
        : "Inspect the materialized files before retrying init.";
  return {
    authoredBranch: boundBranch,
    outcome: verified ? (writtenDocuments.length || commit ? "applied" : "noop") : "indeterminate",
    summary: verified
      ? [
          `initialized harness at ${machineDocumentRoot(rootDir, layout)}/harness.yaml`,
          ...worktreeSetupNote(input),
        ].join("\n")
      : "init publication readback failed",
    created,
    updated,
    preserved,
    drifted,
    commit,
    next,
    plan,
    publication: { ok: verified, commit, changedPaths: published },
    ...(verified
      ? {}
      : {
          code: "bootstrap_readback_failed" as const,
          error: { code: "bootstrap_readback_failed" as const, hint: next },
          nextAction: next,
        }),
  };
}
/** An npm workspaces repository shares its root dependency store with each task worktree. */
function npmWorkspaces(rootDir: string): boolean {
  const manifest = path.join(rootDir, "package.json");
  if (!existsSync(manifest)) return false;
  return (JSON.parse(readFileSync(manifest, "utf8")) as { workspaces?: unknown }).workspaces !== undefined;
}

/** The receipt names the setup init wrote and how to change it. */
function worktreeSetupNote(input: RepoBootstrapInput): readonly string[] {
  const setup = input.settingsBootstrap[0].worktree.setup,
    created = input.machineDocuments.some(
      (document) => document.path.endsWith("harness.yaml") && document.disposition === "created",
    );
  return created && setup.length
    ? [
        `worktree setup: ${setup.join("; ")} (npm workspaces detected). Every new task worktree runs it once. ` +
          "Change it with ha settings update --worktree-setup <step> (repeat per step, run: <command> for any " +
          "command) or clear it with --worktree-setup none.",
      ]
    : [];
}

/** Reapplies the ledger's machine-level Git configuration to an already-initialized workspace. Everything the full bootstrap does past that point — scaffold documents, the identity commit — is skipped, so the receipt reports no writes and no commit. */
function configureLedgerOnly(input: RepoBootstrapInput, authoredBranch?: string | null): RepoBootstrapReceipt {
  const ledgerRoot = resolveHarnessLayout(input.rootDir).authoredRoot,
    boundBranch = authoredBranch === null ? null : (authoredBranch ?? resolveBootstrapAuthoredBranch(input.rootDir)),
    maintenance = boundBranch ? configureLedgerMaintenance(ledgerRoot) : { applied: [], degraded: null },
    guard = boundBranch ? installLedgerCommitGuard(ledgerRoot) : { applied: [], degraded: null },
    applied = [...maintenance.applied, ...guard.applied],
    degraded = [maintenance.degraded, guard.degraded].filter((note) => note !== null).join(" ") || null;
  return {
    authoredBranch: boundBranch,
    outcome: applied.length ? "applied" : "noop",
    summary: applied.length
      ? `configured ledger maintenance: ${applied.join(", ")}`
      : boundBranch
        ? "ledger maintenance already current"
        : "fleet worktree configured",
    created: [],
    updated: [],
    preserved: [],
    drifted: [],
    commit: null,
    next: `ha --root ${JSON.stringify(input.rootDir)} daemon status${degraded ? ` # ${degraded}` : ""}`,
    plan: {},
    publication: { ok: true, commit: null, changedPaths: [] },
  };
}
/** Machine configuration is read and initialized under the configured authored root. */
function machineDocumentRoot(rootDir: string, layout: ReturnType<typeof resolveHarnessLayout>): string {
  return path.relative(rootDir, layout.authoredRoot).split(path.sep).join("/");
}
/** Seed authored configuration from the existing layout declaration to avoid conflicting root paths. */
function configuredBody(layout: ReturnType<typeof resolveHarnessLayout>): string | undefined {
  return layout.configPath !== undefined && existsSync(layout.configPath)
    ? readFileSync(layout.configPath, "utf8")
    : undefined;
}
function machineDocument(rootDir: string, target: string, fallbackBody: string, name?: string): BootstrapDocument {
  const absolute = path.join(rootDir, ...target.split("/")),
    exists = existsSync(absolute);
  if (exists && (!lstatSync(absolute).isFile() || lstatSync(absolute).isSymbolicLink()))
    throw repoBootstrapError("reserved_path", `${target} must be a regular file.`);
  const existingBody = exists ? readFileSync(absolute, "utf8") : null,
    body =
      existingBody === null ? fallbackBody : name === undefined ? existingBody : withTopLevelName(existingBody, name),
    disposition = existingBody === null ? "created" : body === existingBody ? "preserved" : "updated";
  return {
    path: target,
    body,
    contentSha256: bootstrapContentHash(body),
    existingSha256: existingBody === null ? null : bootstrapContentHash(existingBody),
    disposition,
  };
}
const npmScripts = {
  "harness-anything": "harness-anything",
  ha: "ha",
  "harness-anything:check": "harness-anything check",
} as const;
function npmScriptsDocument(rootDir: string): BootstrapDocument {
  const target = "package.json",
    absolute = path.join(rootDir, target),
    exists = existsSync(absolute);
  if (exists && (!lstatSync(absolute).isFile() || lstatSync(absolute).isSymbolicLink()))
    throw repoBootstrapError("reserved_path", `${target} must be a regular file.`);
  const existingBody = exists ? readFileSync(absolute, "utf8") : null;
  let body: string;
  if (existingBody === null) body = `${JSON.stringify({ private: true, scripts: npmScripts }, null, 2)}\n`;
  else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingBody);
    } catch (error) {
      consumeKnownError(error);
      throw repoBootstrapError(
        "invalid_package_json",
        "package.json must contain valid JSON before --add-npm-scripts can update it.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw repoBootstrapError("invalid_package_json", "package.json root must be an object.");
    const scripts = (parsed as { scripts?: unknown }).scripts;
    if (scripts !== undefined && (!scripts || typeof scripts !== "object" || Array.isArray(scripts)))
      throw repoBootstrapError("invalid_package_json", "package.json scripts must be an object.");
    const missing = Object.entries(npmScripts).filter(([key]) => !Object.hasOwn(scripts ?? {}, key));
    body = missing.length
      ? insertJsonProperties(
          existingBody,
          scripts === undefined ? null : rootObjectProperty(existingBody, "scripts"),
          missing,
        )
      : existingBody;
  }
  return {
    path: target,
    body,
    contentSha256: bootstrapContentHash(body),
    existingSha256: existingBody === null ? null : bootstrapContentHash(existingBody),
    disposition: existingBody === null ? "created" : body === existingBody ? "preserved" : "updated",
    updatedRef: "package.json#scripts",
  };
}
function insertJsonProperties(
  body: string,
  objectStart: number | null,
  entries: readonly (readonly [string, string])[],
): string {
  const root = body.indexOf("{"),
    start = objectStart ?? root;
  if (start < 0) throw repoBootstrapError("invalid_package_json", "package.json object could not be located.");
  const end = jsonObjectEnd(body, start),
    pretty = body.slice(start, end).includes("\n"),
    eol = body.includes("\r\n") ? "\r\n" : "\n",
    closingIndent = pretty ? body.slice(body.lastIndexOf("\n", end) + 1, end) : "",
    first = body.slice(start + 1, end).search(/\S/u),
    childIndent =
      pretty && first >= 0
        ? body.slice(body.lastIndexOf("\n", start + 1 + first) + 1, start + 1 + first)
        : `${closingIndent}${body.includes("\n\t") ? "\t" : "  "}`,
    unit = childIndent.slice(closingIndent.length) || "  ",
    values =
      objectStart === null
        ? [
            [
              "scripts",
              pretty
                ? `{${eol}${childIndent}${unit}${entries.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(`,${eol}${childIndent}${unit}`)}${eol}${childIndent}}`
                : JSON.stringify(Object.fromEntries(entries)),
            ] as const,
          ]
        : entries,
    rendered = values
      .map(
        ([key, value]) =>
          `${JSON.stringify(key)}${pretty ? ": " : ":"}${objectStart === null ? value : JSON.stringify(value)}`,
      )
      .join(`,${pretty ? `${eol}${childIndent}` : ""}`);
  let at = end;
  while (at > start + 1 && /\s/u.test(body[at - 1]!)) at -= 1;
  const occupied = body.slice(start + 1, at).trim().length > 0,
    insertion = `${occupied ? "," : ""}${pretty ? `${eol}${childIndent}` : ""}${rendered}`;
  return `${body.slice(0, at)}${insertion}${body.slice(at)}`;
}
function rootObjectProperty(body: string, key: string): number {
  let depth = 0;
  for (let at = 0; at < body.length; at += 1) {
    if (body[at] === '"') {
      const end = jsonStringEnd(body, at),
        name = depth === 1 ? (JSON.parse(body.slice(at, end + 1)) as string) : "";
      if (name === key) {
        let value = end + 1;
        while (/\s|:/u.test(body[value] ?? "")) value += 1;
        if (body[value] !== "{")
          throw repoBootstrapError("invalid_package_json", `package.json ${key} must be an object.`);
        return value;
      }
      at = end;
    } else if (body[at] === "{") depth += 1;
    else if (body[at] === "}") depth -= 1;
  }
  throw repoBootstrapError("invalid_package_json", `package.json ${key} object could not be located.`);
}
function jsonObjectEnd(body: string, start: number): number {
  let depth = 0;
  for (let at = start; at < body.length; at += 1) {
    if (body[at] === '"') at = jsonStringEnd(body, at);
    else if (body[at] === "{") depth += 1;
    else if (body[at] === "}" && --depth === 0) return at;
  }
  throw repoBootstrapError("invalid_package_json", "package.json object is incomplete.");
}
function jsonStringEnd(body: string, start: number): number {
  for (let at = start + 1; at < body.length; at += 1)
    if (body[at] === "\\") at += 1;
    else if (body[at] === '"') return at;
  throw repoBootstrapError("invalid_package_json", "package.json string is incomplete.");
}
function initNext(rootDir: string, repoId: string, orphaned: boolean, maintenanceDegraded: string | null): string {
  return [
    `ha daemon repo register --repo-id ${repoId} --root ${JSON.stringify(rootDir)}; ha --root ${JSON.stringify(rootDir)} daemon status${orphaned ? " # Resolve orphaned scaffold documents through an explicit governance task; init will not delete or migrate them." : ""}${maintenanceDegraded ? ` # ${maintenanceDegraded}` : ""}`,
    "The closeout-reviewer Agent is bundled. Configure a runtime instance to use automatic task completion review.",
    "Agent install pins a repository-local override; install custom Agents before Squads that reference them.",
    `ha --root ${JSON.stringify(rootDir)} agent install --source <directory-containing-agent.json> # optional override`,
    `ha --root ${JSON.stringify(rootDir)} squad install --source <directory-containing-squad.json>`,
  ].join("\n");
}
function withTopLevelName(body: string, name: string): string {
  const match = /^name:[ \t]*(.*?)[ \t]*(\r?)$/mu.exec(body);
  if (match && decodedName(match[1] ?? "") === name) return body;
  if (match)
    return `${body.slice(0, match.index)}name: ${JSON.stringify(name)}${match[2] ?? ""}${body.slice(match.index + match[0].length)}`;
  const eol = body.includes("\r\n") ? "\r\n" : "\n",
    firstEnd = body.indexOf("\n"),
    at = body.startsWith("schema:") && firstEnd >= 0 ? firstEnd + 1 : 0;
  return `${body.slice(0, at)}name: ${JSON.stringify(name)}${eol}${body.slice(at)}`;
}
function decodedName(raw: string): string | null {
  const value = raw.trim(),
    double = /^("(?:\\.|[^"\\])*")(?:[ \t]+#.*)?$/u.exec(value),
    single = /^'((?:''|[^'])*)'(?:[ \t]+#.*)?$/u.exec(value);
  if (double)
    try {
      return JSON.parse(double[1]!) as string;
    } catch (error) {
      consumeKnownError(error);
      return null;
    }
  return single ? single[1]!.replace(/''/gu, "'") : value.replace(/[ \t]+#.*$/u, "");
}
function assertMachinePlanCurrent(input: RepoBootstrapInput): void {
  for (const document of input.machineDocuments) {
    const absolute = path.join(input.rootDir, ...document.path.split("/"));
    if (
      document.existingSha256 === null
        ? existsSync(absolute)
        : !existsSync(absolute) ||
          !lstatSync(absolute).isFile() ||
          lstatSync(absolute).isSymbolicLink() ||
          bootstrapContentHash(readFileSync(absolute, "utf8")) !== document.existingSha256
    )
      throw repoBootstrapError("repository_plan_changed", `${document.path} changed after repository planning.`);
  }
}
function receiptPlan(plan: RepositoryScaffoldPlan): Readonly<Record<string, unknown>> {
  return {
    schema: plan.schema,
    digest: plan.digest,
    verticalId: plan.verticalId,
    verticalVersion: plan.verticalVersion,
    verticalDigest: plan.verticalDigest,
    baseScaffoldDigest: plan.baseScaffoldDigest,
    projectOverlayPath: plan.projectOverlayPath,
    projectOverlayDigest: plan.projectOverlayDigest,
    documents: plan.documents.map(({ body: _body, existingSha256: _existing, ...document }) => document),
  };
}
function ensureSafeParent(rootDir: string, target: string): void {
  const absolute = path.join(rootDir, ...target.split("/"));
  for (let current = path.dirname(absolute); current !== rootDir; current = path.dirname(current))
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      throw repoBootstrapError("reserved_path", `${target} crosses a symbolic link.`);
  /* @gate-identity non-state/environment-io.d3524ad117c02bfc */ mkdirSync(path.dirname(absolute), { recursive: true });
}
function checkoutAuthoredBranch(rootDir: string, authoredBranch: string): void {
  if (!validBranch(authoredBranch))
    throw repoBootstrapError("publication_indeterminate", "Bootstrap authored branch is invalid.");
  if (optionalGit(rootDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]) === authoredBranch) return;
  if (optionalGit(rootDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${authoredBranch}`]))
    git(rootDir, ["checkout", "--quiet", authoredBranch]);
  else if (optionalGit(rootDir, ["rev-parse", "--verify", "--quiet", "HEAD"])) {
    git(rootDir, ["branch", authoredBranch, "HEAD"]);
    git(rootDir, ["checkout", "--quiet", authoredBranch]);
  } else git(rootDir, ["symbolic-ref", "HEAD", `refs/heads/${authoredBranch}`]);
}
const repositoryPlanTrailer = "Harness-Repository-Paths: ";
function previousRepositoryPaths(rootDir: string): readonly string[] {
  const log = optionalGit(rootDir, [
      "log",
      "-n",
      "1",
      "--format=%B",
      "--fixed-strings",
      `--grep=${repositoryPlanTrailer}`,
    ]),
    line = log?.split(/\r?\n/u).find((candidate) => candidate.startsWith(repositoryPlanTrailer));
  if (!line) return [];
  try {
    const parsed = JSON.parse(line.slice(repositoryPlanTrailer.length)) as unknown;
    return Array.isArray(parsed) && parsed.every(safeRelativePath) ? parsed : [];
  } catch (error) {
    consumeKnownError(error);
    return [];
  }
}
function safeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !path.isAbsolute(value) &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.split("/").some((segment) => !segment || segment === "." || segment === "..")
  );
}
function existingSafePath(rootDir: CanonicalRoot, target: string): boolean {
  return safeRelativePath(target) && existsSync(path.join(rootDir, ...target.split("/")));
}
function authoredDocument(
  authoredRoot: string,
  rootDir: string,
  document: Pick<BootstrapDocument, "path">,
): readonly { readonly publicPath: string; readonly ledgerPath: string }[] {
  const absolute = path.resolve(rootDir, ...document.path.split("/")),
    ledgerPath = path.relative(authoredRoot, absolute).split(path.sep).join("/");
  return ledgerPath && ledgerPath !== ".." && !ledgerPath.startsWith("..")
    ? [{ publicPath: document.path, ledgerPath }]
    : [];
}
function isolateLedgerFromProject(
  rootDir: string,
  authoredRoot: string,
  localRoot: string,
  createProjectGit: boolean,
): void {
  /* @gate-identity non-state/environment-io.b172fdbbdccfd324 */ mkdirSync(rootDir, { recursive: true });
  let projectRoot = optionalGit(rootDir, ["rev-parse", "--show-toplevel"]);
  if (!projectRoot) {
    if (!createProjectGit) return;
    git(rootDir, ["init", "--quiet"]);
    projectRoot = optionalGit(rootDir, ["rev-parse", "--show-toplevel"]);
  }
  if (!projectRoot)
    throw repoBootstrapError(
      "publication_indeterminate",
      "Bootstrap cannot resolve the containing project Git repository.",
    );
  const projectPaths = projectRelativePaths(projectRoot, rootDir, authoredRoot, localRoot);
  if (projectPaths.some((target) => !target || target === ".." || target.startsWith("..")))
    throw repoBootstrapError(
      "publication_indeterminate",
      "Harness paths must be inside the containing project Git repository.",
    );
  const ignorePath = path.join(projectRoot, ".gitignore");
  if (existsSync(ignorePath) && (!lstatSync(ignorePath).isFile() || lstatSync(ignorePath).isSymbolicLink()))
    throw repoBootstrapError("reserved_path", ".gitignore must be a regular file.");
  const existing = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "",
    ignored = projectGitIgnoredTargets(projectRoot, projectPaths),
    missing = projectPaths.filter((target) => !ignored.has(target)).map((target) => `/${target}/`);
  if (missing.length)
    /* @gate-identity non-state/environment-io.236932fbb7b48e53 */ writeFileSync(
      ignorePath,
      `${existing && !existing.endsWith("\n") ? `${existing}\n` : existing}${missing.join("\n")}\n`,
      "utf8",
    );
  const dotGitHead = path.join(projectRoot, ".git", "HEAD"),
    dotGitIndex = path.join(projectRoot, ".git", "index");
  if (process.env.GIT_INDEX_FILE || !existsSync(dotGitHead) || existsSync(dotGitIndex))
    git(projectRoot, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ...projectPaths]);
}
/**
 * Whether this repository's own `.gitignore` already ignores each Harness root, decided by git
 * instead of by matching the literal rule bootstrap appends: an existing dot-directory glob already
 * covers the root. The probe is a phantom child path, so a root that does not exist yet is judged by
 * its ignore rules. Excludes that live only in this clone (`.git/info/exclude`, the user's global
 * excludesFile) are not repository rules and would not reach clones or CI, so they do not suppress
 * the durable rule.
 */
function projectGitIgnoredTargets(projectRoot: string, targets: readonly string[]): Set<string> {
  if (targets.length === 0) return new Set();
  const probes = new Map(targets.map((target) => [`${target}/__bootstrap_probe__`, target]));
  let reported: string;
  try {
    reported = git(projectRoot, [
      "-c",
      "core.quotePath=false",
      "check-ignore",
      "--no-index",
      "-v",
      "--",
      ...probes.keys(),
    ]);
  } catch (error) {
    if (typeof error === "object" && error !== null && "status" in error && error.status === 1) return new Set();
    throw error;
  }
  const ignored = new Set<string>();
  for (const line of reported.split(/\r?\n/u)) {
    if (!line) continue;
    const tab = line.lastIndexOf("\t");
    if (tab < 0) continue;
    const target = probes.get(line.slice(tab + 1));
    if (!target) continue;
    // git reports `<source>:<line>:<pattern>\t<path>`; the path holds no tab, so the head is the pattern.
    const source = /^(?<source>.*):\d+:/u.exec(line.slice(0, tab))?.groups?.source,
      resolved = source === undefined ? undefined : path.resolve(projectRoot, source);
    if (resolved === undefined || path.basename(resolved) !== ".gitignore") continue;
    const relative = path.relative(projectRoot, resolved);
    if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) ignored.add(target);
  }
  return ignored;
}
/** Removes exactly the ignore rules bootstrap added for these Harness roots; other user rules stay. */
export function removeHarnessIgnoreRules(rootDir: string, authoredRoot: string, localRoot: string): void {
  const projectRoot = optionalGit(rootDir, ["rev-parse", "--show-toplevel"]);
  if (!projectRoot) return;
  const ignorePath = path.join(projectRoot, ".gitignore");
  if (!existsSync(ignorePath)) return;
  if (!lstatSync(ignorePath).isFile() || lstatSync(ignorePath).isSymbolicLink())
    throw repoBootstrapError("reserved_path", ".gitignore must be a regular file.");
  const rules = new Set(
      projectRelativePaths(projectRoot, rootDir, authoredRoot, localRoot).map((target) => `/${target}/`),
    ),
    lines = readFileSync(ignorePath, "utf8").split(/(?<=\n)/u),
    retained = lines.filter((line) => !rules.has(line.replace(/\r?\n$/u, "")));
  if (retained.length !== lines.length)
    /* @gate-identity non-state/environment-io.cabcf5aa63dbec33 */ writeFileSync(ignorePath, retained.join(""), "utf8");
}
function projectRelativePaths(
  projectRoot: string,
  rootDir: string,
  authoredRoot: string,
  localRoot: string,
): readonly string[] {
  const canonicalRoot = realpathSync.native(rootDir);
  // Task worktrees are checked out under <root>/.worktrees/<task-id> (deriveTaskWorktreeBinding).
  return [authoredRoot, localRoot, path.join(rootDir, ".worktrees")].map((target) =>
    path
      .relative(projectRoot, path.join(canonicalRoot, path.relative(rootDir, target)))
      .split(path.sep)
      .join("/"),
  );
}
function git(rootDir: string, args: readonly string[]): string {
  return runProcessText("git", ["-C", rootDir, ...args]);
}
function optionalGit(rootDir: string, args: readonly string[]): string | null {
  try {
    const value = git(rootDir, args).trim();
    return value || null;
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}
function optionalGitText(rootDir: string, args: readonly string[]): string | null {
  try {
    return bootstrapContentHash(git(rootDir, args));
  } catch (error) {
    consumeKnownError(error);
    return null;
  }
}
function bootstrapContentHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}
function validBranch(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !/[~^:?*[\\\s]/u.test(value) &&
    !value.endsWith("/") &&
    !value.endsWith(".lock")
  );
}
function repoBootstrapError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}
