export const generationMigrationCommand = {
  id: "migrate-ledger",
  path: ["migrate", "ledger"],
  usage:
    "ha migrate ledger --source <backup> --mode <dry-run|convert|verify|activate> [--destination <absolute-path>] [--fleet-state-root <absolute-path>] [--snapshot-gaps <json-file>]",
  summary: "Convert a verified generation 1 or 2 backup to an isolated generation 3 candidate.",
  help: "    Preserves the source; reports unsupported history and never activates the live repository.",
  helpCommand: "ha migrate ledger --help",
  inputs: [
    { name: "--source", kind: "single", required: true, error: { code: "missing_field" } },
    {
      name: "--mode",
      kind: "single",
      required: true,
      enum: ["dry-run", "convert", "verify", "activate"],
      error: { code: "invalid_field" },
    },
    { name: "--snapshot-gaps", kind: "single", required: false, error: { code: "invalid_field" } },
    { name: "--fleet-state-root", kind: "single", required: false, error: { code: "invalid_field" } },
    { name: "--destination", kind: "single", required: false, error: { code: "invalid_field" } },
  ],
} as const;
export const completionMigrationCommand = {
  id: "migrate-completion",
  path: ["migrate", "completion"],
  usage:
    "ha migrate completion --source <declaration-file|preset-package> --mode <dry-run|convert> [--destination <new-path>]",
  summary: "Convert retired checkerProfile declarations and installed preset packages once, preserving the source.",
  help: "    For an installed pin, use its preset-objects/<digest> directory as --source and a new directory as --destination. Activate with ha preset install --source <candidate-directory> through the target repository writer.\n    Declaration candidates must be reviewed and accepted with ha doc sync --submit --path harness/vertical.json.\n    Historical ledger/snapshot conversion uses ha migrate ledger --help; this command does not rewrite accepted history.",
  helpCommand: "ha migrate completion --help",
  inputs: [
    { name: "--source", kind: "single", required: true, error: { code: "missing_field" } },
    { name: "--mode", kind: "single", required: true, enum: ["dry-run", "convert"], error: { code: "invalid_field" } },
    { name: "--destination", kind: "single", required: false, error: { code: "invalid_field" } },
  ],
} as const;
export const agentDeclarationMigrationCommand = {
  id: "migrate-agent-declaration",
  path: ["migrate", "agent-declaration"],
  usage:
    "ha migrate agent-declaration --source <declaration-file|agents-directory> --mode <dry-run|convert> [--destination <new-path>]",
  summary:
    "Convert pre-runtimes agent declarations (runtime_type plus top-level model) to the runtimes shape once, preserving the source.",
  help: "    Handles one declaration file or a whole harness/agents directory. Unconvertible files are reported per file and never abort the batch.\n    Declarations naming runtime kinds or models without an enabled instance on this node still convert; the receipt lists the exact install-time issue (agent_runtime_type_unavailable / agent_model_unavailable) so the operator can enable an instance or install on another node first.\n    Review the candidates, replace the originals, and reinstall each agent with ha agent install --source harness/agents/<id>.json.",
  helpCommand: "ha migrate agent-declaration --help",
  inputs: [
    { name: "--source", kind: "single", required: true, error: { code: "missing_field" } },
    { name: "--mode", kind: "single", required: true, enum: ["dry-run", "convert"], error: { code: "invalid_field" } },
    { name: "--destination", kind: "single", required: false, error: { code: "invalid_field" } },
  ],
} as const;

export const writerEpochMigrationCommand = {
  id: "migrate-writer-epoch",
  path: ["migrate", "writer-epoch"],
  usage: "ha migrate writer-epoch",
  summary: "Import legacy writer-epoch floors into per-repository databases.",
  help:
    "    Stop every daemon using this user root first. The source is marked migrated only after every readable repo floor is imported. " +
    "Unreadable repos are reported separately; restore the legacy database from a backup before retrying.",
  helpCommand: "ha migrate writer-epoch --help",
  inputs: [],
} as const;

export const pgSchemaMigrationCommand = {
  id: "migrate-pg",
  path: ["migrate", "pg"],
  usage:
    "ha migrate pg [--check|--dry-run|--mode <check|dry-run|apply>] [--url <postgres-url>|--url-env <env-var>|--url-stdin] [--schema-owner <role>] [--json]",
  summary:
    "Check or apply online-safe, idempotent PostgreSQL DDL migrations, projection schema, and least-privilege runtime grants.",
  help:
    "    Runs outside the resident daemon in autocommit mode (two-phase NOT VALID -> VALIDATE CONSTRAINT and concurrent index builds).\n" +
    "    `--check` inspects `pg_catalog` for missing tables, columns, validated CHECK constraints, RLS policies, and `ha_runtime` DML grants without writing (exits 1 when pending).\n" +
    "    `--dry-run` inspects pending schema gaps and previews the online migration plan without writing.\n" +
    "    `apply` (default) requires an explicit `ha_schema_owner` or database admin connection (defaults to `HARNESS_PG_SCHEMA_OWNER_URL` / `HARNESS_PG_MIGRATION_URL`), assumes `--schema-owner` (default `ha_schema_owner`) when present, and refuses `ha_runtime`.",
  helpCommand: "ha migrate pg --help",
  inputs: [
    { name: "--check", kind: "boolean", required: false, error: { code: "invalid_field" } },
    { name: "--dry-run", kind: "boolean", required: false, error: { code: "invalid_field" } },
    {
      name: "--mode",
      kind: "single",
      required: false,
      enum: ["check", "dry-run", "apply"],
      error: { code: "invalid_field" },
    },
    { name: "--url", kind: "single", required: false, error: { code: "invalid_field" } },
    { name: "--url-env", kind: "single", required: false, error: { code: "invalid_field" } },
    { name: "--url-stdin", kind: "boolean", required: false, error: { code: "invalid_field" } },
    { name: "--schema-owner", kind: "single", required: false, error: { code: "invalid_field" } },
  ],
} as const;
