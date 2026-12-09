import type { EntityActionContract, EntityActionInputField } from "@harness-anything/kernel";

type EntityCliInputCodec = NonNullable<NonNullable<EntityActionInputField["cli"]>["codec"]>;

export interface CliInputError {
  readonly code: string;
}
/** Help-section metadata: inputs whose `group` matches `id` render under `title`. */
export interface CliInputGroup {
  readonly id: string;
  readonly title: string;
}
// "edge-replica": a remote edge answers the read from its own replica of the center cut, never by forwarding.
export type CommandAdmissionRoute = "direct" | "via-node" | "via-center-forward" | "edge-replica" | "rejected";
export type CommandAdmission = Readonly<
  Record<"local" | "remote-proxy" | "remote-center" | "remote-edge", CommandAdmissionRoute>
>;
export interface CommandTopology {
  readonly commandClass: "admin" | "repo-write" | "repo-read" | "arbiter";
  readonly repoCellExecution?: "query-only" | "writer";
  readonly admission: CommandAdmission;
}
export type PathKind = "task-artifact" | "ledger-document" | "workspace-file" | "cli-local" | "host-path" | "non-path";
/** Non-codec paths name their daemon, document, host or CLI-local boundary. */
export type PathReader = "doc-action" | "workspace-text" | "cli-local" | "host" | "none";
/** The declared zero-hit behaviour of a write command's workspace-file selection. */
export type ZeroHitPolicy = "refused" | "no_changes" | "not-a-selection";
/** A positional path token (`<batch-file>`), declared where the registry owns the syntax. */
export interface CliPositionalInputFacet {
  readonly name: string;
  readonly pathKind: PathKind;
  readonly pathReader?: PathReader;
  readonly codec?: EntityCliInputCodec;
  /** What a write command does when this positional selection matches zero write targets. */
  readonly zeroHit?: ZeroHitPolicy;
}
export interface CliInputFacet {
  readonly name: string;
  readonly description?: string;
  /** One concrete sentence on what changing this input does (settings fields carry it from declarations). */
  readonly effect?: string;
  /** Presentation group id; rendered as a header block in command help when inputGroups is supplied. */
  readonly group?: string;
  readonly kind: "single" | "repeated" | "boolean";
  readonly required: boolean;
  readonly enum?: readonly string[];
  readonly regex?: string;
  readonly error: CliInputError;
  readonly jsonFields?: readonly string[];
  readonly jsonAllowedFields?: readonly string[];
  readonly jsonDefaultFields?: readonly string[];
  readonly jsonEnums?: Readonly<Record<string, readonly string[]>>;
  readonly format?: string;
  /**
   * Which coordinate a path input is read in. A flag whose name ends in `-file` (or is `--path`)
   * must declare one so the CLI path-contract gate can evaluate every registered command; the
   * value names the reader that owns the boundary, not a per-command choice. `cli-local` is the
   * one exempt category: files on the machine running the CLI, such as credential material
   * (fact F-0B58827E) and caller-local artifact sources, never repository content. It pairs with
   * `pathReader: "cli-local"`.
   */
  readonly pathKind?: PathKind;
  /**
   * Non-codec paths name their existing boundary here. File codecs own CLI file IO and
   * containment directly; they do not declare a second reader.
   */
  readonly pathReader?: PathReader;
  /**
   * What a write command does when a workspace-file input selects zero write targets. Mandatory on
   * every workspace-file input of a write command: silence is what let a new selector return
   * `applied` for zero matches. `refused` promises a coded error; `no_changes` promises an explicit
   * settled no-write receipt; `not-a-selection` says the file supplies content or names an output,
   * so there is no selection to hit.
   */
  readonly zeroHit?: ZeroHitPolicy;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly lengthUnit?: "characters" | "bytes";
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly unique?: boolean;
  readonly requiredWhen?: { readonly field: string; readonly values: readonly string[] };
  readonly allowedWhen?: { readonly field: string; readonly values: readonly string[] };
  readonly requires?: readonly string[];
  readonly requiresAny?: readonly string[];
  readonly conflictsWith?: readonly string[];
  /** Wire encoding for an edge-local file/value before it enters a Fleet action. */
  readonly codec?: EntityCliInputCodec;
}
export type RpcShape = {
  readonly fields: Readonly<
    Record<
      string,
      "string" | "number" | "boolean?" | "number?" | "string?" | "json" | "json?" | "array" | "array?" | RpcShape
    >
  >;
  readonly open?: boolean;
};
export type GeneratedTaskActionInputField = Pick<EntityActionInputField, "field" | "enum" | "regex"> & {
  readonly type: NonNullable<EntityActionInputField["type"]>;
  readonly required: boolean;
  readonly wire?: { readonly maxLength: number };
  readonly cli?: Omit<NonNullable<EntityActionInputField["cli"]>, "jsonSchema" | "error"> & {
    readonly error: string;
  };
};
export interface GeneratedTaskActionProtocolDeclaration {
  readonly id: string;
  readonly input: {
    readonly schema: "entity-action-input/v1";
    readonly fields: readonly GeneratedTaskActionInputField[];
    readonly exactlyOneOf: readonly (readonly string[])[];
  };
  readonly explain: string;
  readonly execution: Pick<
    NonNullable<EntityActionContract["execution"]>,
    "ingress" | "topology" | "remoteEdgeAdmission"
  > & {
    readonly lifecycle: Pick<
      NonNullable<NonNullable<EntityActionContract["execution"]>["lifecycle"]>,
      "transitionId" | "commandType" | "targetIdField" | "coordination"
    >;
  };
}
export interface GeneratedTaskActionProtocolProjection {
  readonly writeReceiptFields: readonly string[];
  readonly actions: readonly GeneratedTaskActionProtocolDeclaration[];
}

export interface GeneratedTaskCreateProjection {
  readonly taskCreateResultFields: readonly string[];
  readonly action: GeneratedTaskActionProtocolDeclaration;
}

export interface GeneratedSettingsActionInputField {
  readonly field: string;
  readonly description?: string;
  readonly type: NonNullable<EntityActionInputField["type"]>;
  readonly required: boolean;
  readonly enum?: readonly string[];
}

export interface GeneratedSettingsFieldGroup {
  readonly id: string;
  readonly title: string;
  readonly advanced?: boolean;
}

export interface GeneratedSettingsCliInputField {
  readonly field: string;
  readonly description: string;
  readonly group: string;
  readonly effect: string;
  readonly name: string;
  readonly kind: "single" | "repeated" | "boolean";
  readonly regex?: string;
  readonly enum?: readonly string[];
  readonly format?: string;
  readonly projection?: "number" | "boolean" | "json-object" | "json-object-array";
}

export interface GeneratedSettingsFieldProtocolProjection {
  readonly groups: readonly GeneratedSettingsFieldGroup[];
  readonly actionInputs: readonly GeneratedSettingsActionInputField[];
  readonly cliInputs: readonly GeneratedSettingsCliInputField[];
}
