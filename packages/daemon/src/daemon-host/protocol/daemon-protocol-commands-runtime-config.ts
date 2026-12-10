import {
  cliInput,
  defineCliCommand,
  defineHostAdminCommand,
  defineLedgerWriteCommand,
  defineRepoReadCommand,
  nodeLocalWriteCommandTopology,
} from "@harness-anything/preset/internal/preset-command-contract";
import { daemonRepoModeWords } from "./daemon-protocol-vocabulary.ts";

const credentialReferenceRegex =
  "^credential:v1:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$|^keychain:[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$";
const deepseekWireApiValues = ["openai-completions", "openai-responses", "anthropic-messages"] as const;

// The CLI's per-kind input summary, mirroring the runtime-inventory catalog entries: which auth modes
// the create command accepts, the kind configuration field names (and which one is the
// effort field), and whether the kind has a fast tier at all.
export const builtInRuntimeProviderInputDeclaration = Object.freeze({
  claude: Object.freeze({
    authModes: ["subscription", "api-key"] as const,
    fields: ["effort", "baseUrl"] as const,
    effortField: "effort",
    fast: false,
  }),
  codex: Object.freeze({
    authModes: ["subscription", "api-key"] as const,
    fields: [
      "reasoningEffort",
      "fast",
      "webSearch",
      "baseUrl",
      "allowInsecureHttp",
      "wireApi",
      "requiresOpenAiAuth",
      "httpHeaders",
      "credentialHeader",
    ] as const,
    effortField: "reasoningEffort",
    fast: true,
  }),
  agy: Object.freeze({
    authModes: ["subscription"] as const,
    fields: ["effort"] as const,
    effortField: "effort",
    fast: false,
  }),
  devin: Object.freeze({
    authModes: ["subscription", "api-key"] as const,
    fields: [] as const,
    effortField: "effort",
    fast: false,
  }),
  "deepseek-harness": Object.freeze({
    authModes: ["subscription", "api-key"] as const,
    fields: ["baseUrl", "wireApi"] as const,
    effortField: "effort",
    fast: false,
    wireApiValues: deepseekWireApiValues,
  }),
});

export const runtimeConfigProtocolCommands = Object.freeze([
  defineHostAdminCommand({
    id: "runtime-instance-hosting-credential-set",
    actionKind: "runtime-instance-hosting-credential-set",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "hosting-credential", "set", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: "Bind a GitHub or GitLab credential reference to an existing runtime instance for one repository.",
    method: "daemon.runtimeInstance.hostingCredential.set",
    inputs: [
      cliInput("--repo-id", "single", true, { code: "missing_field" }, { pathKind: "non-path" }),
      cliInput(
        "--provider",
        "single",
        true,
        { code: "invalid_field" },
        { pathKind: "non-path", enum: ["github", "gitlab"] },
      ),
      cliInput(
        "--ref",
        "single",
        true,
        { code: "invalid_field" },
        { pathKind: "non-path", regex: credentialReferenceRegex },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-hosting-credential-unset",
    actionKind: "runtime-instance-hosting-credential-unset",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "hosting-credential", "unset", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: "Unbind a GitHub or GitLab credential reference from an existing runtime instance for one repository.",
    method: "daemon.runtimeInstance.hostingCredential.unset",
    inputs: [
      cliInput("--repo-id", "single", true, { code: "missing_field" }, { pathKind: "non-path" }),
      cliInput(
        "--provider",
        "single",
        true,
        { code: "invalid_field" },
        { pathKind: "non-path", enum: ["github", "gitlab"] },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "ledger-backup",
    phase: "Repo-Lifecycle",
    path: ["backup"],
    syntaxPath: ["backup", "<absolute-directory>"],
    summary: "Back up the registered repository through its daemon writer queue.",
    method: "daemon.repo.backup",
    inputs: [],
    positionalInputs: [{ name: "<absolute-directory>", pathKind: "host-path", pathReader: "host" }],
  }),
  defineHostAdminCommand({
    id: "ledger-restore-drill",
    phase: "Repo-Lifecycle",
    path: ["restore", "--drill"],
    syntaxPath: ["restore", "--drill", "<backup-directory>"],
    summary: "Verify and restore-drill a backup through its repository daemon.",
    method: "daemon.repo.restoreDrill",
    inputs: [cliInput("--shadow-parent", "single", false, { code: "invalid_field" }, { pathKind: "non-path" })],
    positionalInputs: [{ name: "<backup-directory>", pathKind: "host-path", pathReader: "host" }],
  }),
  defineLedgerWriteCommand({
    id: "daemon-projection-rebuild",
    phase: "B2-S1",
    path: ["daemon", "projection", "rebuild"],
    summary: "Rebuild the local task projection in place from the canonical ledger.",
    method: "repo.task.run",
    actionKind: "projection-rebuild",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "daemon-repo-register",
    phase: "W3",
    path: ["daemon", "repo", "register"],
    summary: "Register an initialized workspace with an explicit service mode.",
    method: "daemon.repo.register",
    inputs: [
      cliInput(
        "--repo-id",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--root",
        "single",
        false,
        {
          code: "missing_field",
        },
        { pathKind: "host-path" },
      ),
      cliInput(
        "--mode",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path", enum: daemonRepoModeWords },
      ),
      cliInput(
        "--endpoint",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--connection",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--display-name",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-repo-update",
    phase: "PLT-EdgeGUI-W2",
    path: ["daemon", "repo", "update"],
    summary: "Update one machine-local repository registration.",
    method: "daemon.repo.update",
    inputs: [
      cliInput(
        "--repo-id",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--root",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--display-name",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--mode",
        "single",
        false,
        { code: "invalid_field" },
        { pathKind: "non-path", enum: daemonRepoModeWords },
      ),
      cliInput(
        "--connection",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--endpoint",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--state",
        "single",
        false,
        { code: "invalid_field" },
        { pathKind: "non-path", enum: ["enabled", "disabled"] },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "repo-unbind",
    phase: "Repo-Lifecycle",
    path: ["repo", "unbind"],
    syntaxPath: ["repo", "unbind", "<repo-id>"],
    summary: "Detach a repository from this local daemon without deleting repository data.",
    method: "daemon.repo.unbind",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "repo-purge",
    phase: "Repo-Lifecycle",
    path: ["repo", "purge"],
    syntaxPath: ["repo", "purge", "<repo-id>"],
    summary: "Unbind a repository and remove derived state, or back up and remove all Harness data.",
    method: "daemon.repo.purge",
    inputs: [
      cliInput("--scope", "single", true, { code: "missing_field" }, { pathKind: "non-path", enum: ["cache", "all"] }),
      cliInput("--backup", "single", false, { code: "invalid_field" }, { pathKind: "host-path", pathReader: "host" }),
      cliInput("--confirm", "single", false, { code: "invalid_field" }, { pathKind: "non-path" }),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-connection-add",
    phase: "PLT-EdgeGUI-W2",
    path: ["daemon", "connection", "add"],
    summary: "Add a remote daemon endpoint connection.",
    method: "daemon.connection.register",
    inputs: [
      cliInput(
        "--connection",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--display-name",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--endpoint",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-connection-update",
    phase: "PLT-EdgeGUI-W2",
    path: ["daemon", "connection", "update"],
    summary: "Update a remote daemon endpoint connection.",
    method: "daemon.connection.update",
    inputs: [
      cliInput(
        "--connection",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--display-name",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--endpoint",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--state",
        "single",
        false,
        { code: "invalid_field" },
        { pathKind: "non-path", enum: ["enabled", "disabled"] },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-connection-remove",
    phase: "PLT-EdgeGUI-W2",
    path: ["daemon", "connection", "remove"],
    summary: "Disable a remote daemon endpoint connection.",
    method: "daemon.connection.unregister",
    inputs: [
      cliInput(
        "--connection",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-connection-probe",
    phase: "PLT-EdgeGUI-W2",
    path: ["daemon", "connection", "probe"],
    summary: "Probe a remote daemon endpoint and list its repositories.",
    method: "daemon.connection.probe",
    inputs: [
      cliInput(
        "--endpoint",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "daemon-service-install",
    hostAuthority: "local-process",
    phase: "Edge-Resident-H1",
    path: ["daemon", "service", "install"],
    summary:
      "Install the user-level service unit (launchd or systemd) that starts the daemon at boot and after a crash.",
    method: "protocol.hello",
    inputs: [],
  }),
  defineRepoReadCommand({
    id: "daemon-service-status",
    phase: "Edge-Resident-H1",
    path: ["daemon", "service", "status"],
    summary: "Show whether the service unit is installed and whether the running daemon is the one it supervises.",
    method: "protocol.hello",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "daemon-service-uninstall",
    hostAuthority: "local-process",
    phase: "Edge-Resident-H1",
    path: ["daemon", "service", "uninstall"],
    summary: "Stop the supervised daemon and remove its service unit.",
    method: "protocol.hello",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "daemon-start",
    hostAuthority: "local-process",
    phase: "W3",
    path: ["daemon", "start", "--service"],
    summary: "Explicitly start the resident daemon.",
    method: "protocol.hello",
    inputs: [],
  }),
  defineRepoReadCommand({
    id: "daemon-status",
    phase: "W3",
    path: ["daemon", "status"],
    summary: "Show daemon and RepoCell status.",
    method: "daemon.status",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "daemon-node-auto-claim",
    phase: "Edge-Resident-H1",
    path: ["daemon", "auto-claim", "<operation>"],
    positional: "operation",
    positionalInputs: [{ name: "<operation>", pathKind: "non-path", pathReader: "none" }],
    summary: "Read or update the local node auto-claim policy and wake the resident daemon.",
    method: "daemon.nodeAutoClaim.configure",
    inputs: [
      cliInput("--agent", "repeated", false, { code: "invalid_field" }, { pathKind: "non-path" }),
      cliInput("--allow-person", "repeated", false, { code: "invalid_field" }, { pathKind: "non-path" }),
      cliInput("--allow-team", "repeated", false, { code: "invalid_field" }, { pathKind: "non-path" }),
      cliInput("--max-concurrent", "single", false, { code: "invalid_field" }, { pathKind: "non-path" }),
    ],
  }),
  defineHostAdminCommand({
    id: "edge-auto-upgrade",
    phase: "Edge-Resident-H1",
    path: ["edge", "auto-upgrade", "<operation>"],
    positional: "operation",
    positionalInputs: [{ name: "<operation>", pathKind: "non-path", pathReader: "none" }],
    summary: "Read or update the local opt-in edge auto-upgrade policy and unblock failed commits.",
    method: "daemon.edgeAutoUpgrade.configure",
    inputs: [
      cliInput("--commit", "single", false, { code: "invalid_field" }, { pathKind: "non-path" }),
      cliInput("--delay-ms", "single", false, { code: "invalid_field" }, { pathKind: "non-path" }),
    ],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-create",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "create"],
    summary: "Create one machine-local runtime instance bound to a witnessed installation.",
    method: "daemon.runtimeInstance.create",
    inputs: [
      cliInput(
        "--tier",
        "single",
        false,
        { code: "invalid_runtime_tier" },
        { pathKind: "non-path", regex: "^[1-9]$", projection: "number" },
      ),
      cliInput(
        "--api-key-stdin",
        "boolean",
        false,
        { code: "invalid_field" },
        { conflictsWith: ["--api-key-file", "--credential-ref"] },
      ),
      cliInput(
        "--api-key-file",
        "single",
        false,
        { code: "invalid_field" },
        { pathKind: "cli-local", pathReader: "cli-local", conflictsWith: ["--api-key-stdin", "--credential-ref"] },
      ),
      cliInput(
        "--id",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path", regex: "^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$" },
      ),
      cliInput(
        "--name",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--kind",
        "single",
        true,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--installation",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--provider",
        "single",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--model",
        "repeated",
        true,
        {
          code: "missing_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--default-model",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--permission-mode",
        "single",
        false,
        {
          code: "invalid_runtime_permission",
        },
        { pathKind: "non-path", enum: ["bypass", "workspace-write", "read-only"] },
      ),
      cliInput(
        "--mcp-policy",
        "single",
        false,
        {
          code: "invalid_runtime_mcp_policy",
        },
        { pathKind: "non-path", enum: ["disabled", "inherit"] },
      ),
      cliInput(
        "--isolation",
        "single",
        false,
        {
          code: "invalid_runtime_isolation",
        },
        { pathKind: "non-path", enum: ["enforced", "operator-environment"] },
      ),
      cliInput(
        "--credential-source",
        "single",
        false,
        { code: "invalid_runtime_credential_source" },
        { pathKind: "non-path", enum: ["operator", "instance"] },
      ),
      cliInput(
        "--effort",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput("--fast", "boolean", false, {
        code: "invalid_runtime_fast",
      }),
      cliInput(
        "--web-search",
        "single",
        false,
        {
          code: "invalid_runtime_web_search",
        },
        { pathKind: "non-path", enum: ["disabled", "cached", "live"] },
      ),
      cliInput(
        "--base-url",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput("--allow-insecure-http", "boolean", false, {
        code: "invalid_field",
      }),
      cliInput(
        "--wire-api",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput("--requires-openai-auth", "boolean", false, {
        code: "invalid_field",
      }),
      cliInput(
        "--http-header",
        "repeated",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--credential-header",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--auth",
        "single",
        true,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path", enum: ["subscription", "api-key"] },
      ),
      cliInput(
        "--credential-ref",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path", regex: credentialReferenceRegex },
      ),
    ],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-list",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "list"],
    summary: [
      "List enabled runtime instances and currently witnessed installations ",
      "without secrets or host paths; use --all to include disabled instances and --probe to check provider authentication readiness.",
    ].join(""),
    method: "daemon.runtimeInstance.list",
    inputs: [
      cliInput("--all", "boolean", false, {
        code: "invalid_field",
      }),
      cliInput("--probe", "boolean", false, {
        code: "invalid_field",
      }),
    ],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-show",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "show", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary:
      "Show one redacted machine-local runtime instance; use --probe to check provider authentication readiness.",
    method: "daemon.runtimeInstance.show",
    inputs: [
      cliInput("--probe", "boolean", false, {
        code: "invalid_field",
      }),
    ],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-delete",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "delete", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: "Delete one runtime instance and any instance-managed state.",
    method: "daemon.runtimeInstance.delete",
    inputs: [],
  }),
  defineHostAdminCommand({
    id: "runtime-instance-update",
    phase: "Runtime-Instances-S1",
    path: ["runtime", "instance", "update", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: [
      "Update a runtime instance's installation, metadata, models, permissions, isolation, ",
      "reasoning effort, native web search tier, enabled state, or API key via --api-key-stdin/--api-key-file.",
    ].join(""),
    method: "daemon.runtimeInstance.update",
    inputs: [
      cliInput(
        "--tier",
        "single",
        false,
        { code: "invalid_runtime_tier" },
        { pathKind: "non-path", regex: "^[1-9]$", projection: "number" },
      ),
      cliInput("--api-key-stdin", "boolean", false, { code: "invalid_field" }, { conflictsWith: ["--api-key-file"] }),
      cliInput(
        "--api-key-file",
        "single",
        false,
        { code: "invalid_field" },
        { pathKind: "cli-local", pathReader: "cli-local", conflictsWith: ["--api-key-stdin"] },
      ),
      cliInput(
        "--name",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--installation",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--model",
        "repeated",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--default-model",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--base-url",
        "single",
        false,
        {
          code: "invalid_base_url",
        },
        { pathKind: "non-path" },
      ),
      cliInput(
        "--effort",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
      cliInput("--fast", "boolean", false, {
        code: "invalid_runtime_fast",
      }),
      cliInput(
        "--web-search",
        "single",
        false,
        {
          code: "invalid_runtime_web_search",
        },
        { pathKind: "non-path", enum: ["disabled", "cached", "live"] },
      ),
      cliInput(
        "--permission-mode",
        "single",
        false,
        {
          code: "invalid_runtime_permission",
        },
        { pathKind: "non-path", enum: ["bypass", "workspace-write", "read-only"] },
      ),
      cliInput(
        "--mcp-policy",
        "single",
        false,
        {
          code: "invalid_runtime_mcp_policy",
        },
        { pathKind: "non-path", enum: ["disabled", "inherit"], conflictsWith: ["--clear-mcp-policy"] },
      ),
      cliInput(
        "--clear-mcp-policy",
        "boolean",
        false,
        {
          code: "invalid_runtime_mcp_policy",
        },
        { conflictsWith: ["--mcp-policy"] },
      ),
      cliInput(
        "--isolation",
        "single",
        false,
        {
          code: "invalid_runtime_isolation",
        },
        { pathKind: "non-path", enum: ["enforced", "operator-environment"] },
      ),
      cliInput(
        "--credential-source",
        "single",
        false,
        { code: "invalid_runtime_credential_source" },
        { pathKind: "non-path", enum: ["operator", "instance"] },
      ),
      cliInput("--enable", "boolean", false, {
        code: "invalid_field",
      }),
      cliInput("--disable", "boolean", false, {
        code: "invalid_field",
      }),
      cliInput("--clear-freeze", "boolean", false, {
        code: "invalid_field",
      }),
    ],
  }),
  defineCliCommand({
    ...nodeLocalWriteCommandTopology,
    id: "runtime-instance-login",
    phase: "Runtime-Instances-S3",
    path: ["runtime", "instance", "login", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: "Bridge your terminal to provider-native sign-in when supported by the runtime kind.",
    method: "repo.runtimeInstance.auth.login",
    inputs: [
      cliInput(
        "--idempotency-key",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
  defineCliCommand({
    ...nodeLocalWriteCommandTopology,
    id: "runtime-instance-logout",
    phase: "Runtime-Instances-S3",
    path: ["runtime", "instance", "logout", "<instance-id>"],
    positional: "instanceId",
    positionalInputs: [{ name: "<instance-id>", pathKind: "non-path", pathReader: "none" }],
    summary: "Remove provider credentials through provider-native sign-out when supported by the runtime kind.",
    method: "repo.runtimeInstance.auth.logout",
    inputs: [
      cliInput(
        "--idempotency-key",
        "single",
        false,
        {
          code: "invalid_field",
        },
        { pathKind: "non-path" },
      ),
    ],
  }),
] as const);
