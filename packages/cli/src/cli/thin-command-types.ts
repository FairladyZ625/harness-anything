import type { daemonProtocolCommands } from "@harness-anything/daemon/internal/protocol/daemon-protocol-commands";
import type { SafePath } from "@harness-anything/daemon/internal/protocol/daemon-protocol-identifiers";

export interface ThinCommand {
  /** The declared CLI command id (route id); the daemon logs it as the invocation's command key. */
  readonly id?: string;
  readonly rootDir: SafePath;
  readonly repoId?: string;
  readonly json: boolean;
  /** Presentation filter for task-list pages, applied to the closed action's result. */
  readonly tasksOnly?: boolean;
  /** CLI-only transport metadata; never part of the closed Task Action input. */
  readonly pathCoordinate?: "workspace" | "task-artifact";
  /** Directory for `ha task artifact read --out`. Stays off the daemon payload. */
  readonly artifactExportDir?: string;
  /** CLI-only watch controls, stripped from the daemon read action. */
  readonly workWatch?: { readonly once: boolean; readonly timeoutMs?: number; readonly intervalMs?: number };
  /** CLI-only label for the `--plan-file` source the CLI already read; names it in diagnostics. */
  readonly planSource?: string;
  readonly method: string;
  readonly action: Readonly<Record<string, unknown>> & {
    readonly kind: string;
  };
}

export type ThinParseResult =
  | { readonly ok: true; readonly command: ThinCommand }
  | {
      readonly ok: false;
      readonly code: string;
      readonly nextAction: string;
      readonly json: boolean;
    };

export type ThinHelpOverlayRoute =
  | { readonly ok: true; readonly argv: readonly string[] }
  | {
      readonly ok: false;
      readonly code: string;
      readonly nextAction: string;
      readonly json: boolean;
    };

export interface ThinCliInput {
  readonly name: string;
  readonly description?: string;
  readonly kind: "single" | "repeated" | "boolean";
  readonly required: boolean;
  readonly enum?: readonly string[];
  readonly regex?: string;
  readonly format?: string;
  readonly field?: string;
  readonly projection?: "number" | "boolean" | "fact-hold-array" | "json-object" | "json-object-array";
  readonly requiredWhen?: { readonly field: string; readonly values: readonly string[] };
  readonly allowedWhen?: { readonly field: string; readonly values: readonly string[] };
  readonly requires?: readonly string[];
  readonly conflictsWith?: readonly string[];
  readonly error: { readonly code: string };
}

export type ProtocolCommand = (typeof daemonProtocolCommands)[number];

export type ThinCliInputDirectory = ReadonlyMap<
  string,
  {
    readonly inputs: readonly ThinCliInput[];
    readonly helpCommand: string;
    readonly actionDefaults?: Readonly<Record<string, unknown>>;
    readonly actionConstraints?: readonly (readonly string[])[];
  }
>;
