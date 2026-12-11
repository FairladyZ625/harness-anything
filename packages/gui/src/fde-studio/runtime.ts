import type { IncomingMessage } from "node:http";
import { requestLocalDaemonJsonRpc } from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import {
  createDefaultFdeDraft,
  type FdeDomainDraft,
  type FdeLocale,
  type ScaffoldPresetInput,
  type SimulationSamplePair,
} from "@harness-anything/preset";
import {
  applyPresetScaffold,
  compileStudioDraft,
  persistStudioDraft,
  previewPresetScaffold,
  simulateStudioDraft,
} from "./simulator.ts";
import type { FdeBootstrapPayload } from "./studio-api.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface FdeStudioDaemonVerticals {
  readonly connected: boolean;
  readonly verticals: readonly { readonly id: string; readonly title: string }[];
  readonly reason?: string;
}

export interface FdeStudioApiResult {
  readonly status: number;
  readonly payload?: unknown;
}

export async function defaultQueryDaemonVerticals(rootDir: string): Promise<FdeStudioDaemonVerticals> {
  try {
    const response = (await requestLocalDaemonJsonRpc(
      rootDir,
      "repo.task.run",
      { payload: { action: { kind: "vertical-list" } } } as never,
      5,
    )) as { readonly ok?: boolean; readonly evidence?: string };
    if (response?.ok !== true || typeof response.evidence !== "string") {
      return { connected: true, verticals: [] };
    }
    const parsed = JSON.parse(response.evidence) as {
      readonly verticals?: readonly { readonly id?: string; readonly title?: string }[];
    };
    const verticals = (parsed.verticals ?? [])
      .filter((item): item is { readonly id: string; readonly title: string } => typeof item.id === "string")
      .map((item) => ({ id: item.id, title: item.title ?? item.id }));
    return { connected: true, verticals };
  } catch (error) {
    return { connected: false, verticals: [], reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function dispatchFdeStudioApi(
  request: IncomingMessage,
  pathname: string,
  context: {
    readonly rootDir: string;
    readonly queryDaemonVerticals: (rootDir: string) => Promise<FdeStudioDaemonVerticals>;
  },
): Promise<FdeStudioApiResult> {
  try {
    if (pathname === "/api/bootstrap" && request.method === "GET") {
      const daemonState = await context.queryDaemonVerticals(context.rootDir);
      const payload: FdeBootstrapPayload = {
        rootDir: context.rootDir,
        draft: createDefaultFdeDraft(),
        daemonConnected: daemonState.connected,
        installedVerticals: daemonState.verticals,
      };
      return { status: 200, payload };
    }
    if (request.method !== "POST") return { status: 405 };
    const body = await readJsonBody(request);
    if (pathname === "/api/compile") {
      const draft = body.draft as FdeDomainDraft;
      return { status: 200, payload: compileStudioDraft(draft, context.rootDir) };
    }
    if (pathname === "/api/simulate") {
      const draft = body.draft as FdeDomainDraft;
      const result = await simulateStudioDraft({
        draft,
        rootDir: context.rootDir,
        ...(typeof body.locale === "string" ? { locale: body.locale as FdeLocale } : {}),
        ...(typeof body.presetId === "string" ? { presetId: body.presetId } : {}),
        ...(typeof body.profileId === "string" ? { profileId: body.profileId } : {}),
        ...(body.sampleOverrides && typeof body.sampleOverrides === "object"
          ? { sampleOverrides: body.sampleOverrides as Readonly<Record<string, SimulationSamplePair>> }
          : {}),
      });
      return { status: 200, payload: result };
    }
    if (pathname === "/api/persist") {
      const draft = body.draft as FdeDomainDraft;
      const result = persistStudioDraft({
        draft,
        rootDir: context.rootDir,
        overwrite: body.overwrite === true,
        dryRun: body.dryRun === true,
      });
      return { status: 200, payload: result };
    }
    if (pathname === "/api/preset/scaffold") {
      const presetInput: ScaffoldPresetInput = {
        rootDir: context.rootDir,
        presetId: String(body.presetId ?? ""),
        verticalId: String(body.verticalId ?? ""),
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        overwrite: body.overwrite === true,
        dryRun: body.dryRun === true,
      };
      const result = body.previewOnly === true ? previewPresetScaffold(presetInput) : applyPresetScaffold(presetInput);
      return { status: 200, payload: result };
    }
    return { status: 404 };
  } catch (error) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: {
          code:
            typeof (error as { readonly code?: unknown })?.code === "string"
              ? String((error as { readonly code: string }).code)
              : "fde_studio_error",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    };
  }
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request payload exceeds 2 MiB."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const parsed = parseJsonObject(Buffer.concat(chunks).toString("utf8"));
      if (!parsed.ok) {
        reject(parsed.error);
        return;
      }
      resolve(parsed.value);
    });
    request.on("error", reject);
  });
}

function parseJsonObject(
  raw: string,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: unknown } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: new Error("Request payload must be a JSON object.") };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error };
  }
}
