import { execFile } from "node:child_process";
import type { HostingPrState } from "@harness-anything/kernel/internal/domain/operational-status.ts";
import {
  daemonProtocolFleetPolicy,
  daemonRuntimePolicy,
} from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { scrubProviderValue } from "./dispatch-stream.ts";
import { exponentialBackoffMs, retryableHttpStatus, runDaemonRetry, transientNetworkFailure } from "./daemon-retry.ts";
import {
  detectHostingProvider,
  hostingCredentialConfigurationAdvice,
  type HostingProvider,
} from "./hosting-provider.ts";
import { isJsonObject } from "./protocol/json-rpc-types.ts";
import {
  publicationHostingToken,
  resolvePublicationGitEnvironment,
  type PublicationCredentialInstance,
} from "./runtime-github-credentials.ts";
import { writePortExternalObservation } from "./write-port-external-observation.ts";

export type HostingPrMergeStrategy = "merge-commit";

export type HostingPrMergeability = "CLEAN" | "BLOCKED" | "BEHIND" | "DIRTY" | "UNKNOWN" | "MERGED" | "CLOSED";

export interface HostingPrCheckSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly failedNames: readonly string[];
  readonly pendingNames: readonly string[];
}

export interface HostingPrStatus {
  readonly schema: "task-pr-status/v1";
  readonly taskId: string;
  readonly provider: "github" | "gitlab";
  readonly number: number;
  readonly url: string;
  readonly state: HostingPrState;
  readonly isDraft: boolean;
  readonly isCrossRepository: boolean;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly mergeCommitSha: string | null;
  readonly mergeability: HostingPrMergeability;
  readonly mergeable: boolean | null;
  readonly rawMergeState: string;
  readonly checks: HostingPrCheckSummary;
}

export interface HostingPrRerunResult {
  readonly pr: HostingPrStatus;
  readonly rerunCount: number;
  readonly rerunIds: readonly number[];
  readonly rerunNames: readonly string[];
}

export interface HostingPrUpdateBranchResult {
  readonly pr: HostingPrStatus;
  readonly updated: boolean;
  readonly headSha: string | null;
  readonly message: string;
}

export interface HostingPrMergeResult {
  readonly pr: HostingPrStatus;
  readonly mergeCommitSha: string;
  readonly mergeMethod: HostingPrMergeStrategy;
  readonly alreadyMerged: boolean;
}

export interface HostingPrAdapterContext {
  readonly rootDir: string;
  readonly repoId: string;
  readonly runtimeInstances?: () => readonly PublicationCredentialInstance[];
  readonly prepareDaemonGitEnvironment?: (
    instanceId: string,
    provider: "github" | "gitlab",
    repoId: string,
  ) => Promise<NodeJS.ProcessEnv | null>;
  readonly operatorEnvironment?: NodeJS.ProcessEnv;
}

interface HostingGetResponse {
  readonly status: number;
  readonly value: unknown;
  readonly hasNextPageHeader: boolean;
  readonly nextPage: number | null;
  readonly hasNextLink: boolean;
}

interface HostingApiClient {
  readonly hosting: HostingProvider;
  readonly apiBase: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly get: (url: string) => Promise<HostingGetResponse>;
  readonly mutate: (
    method: "POST" | "PUT" | "PATCH",
    url: string,
    options?: {
      readonly body?: Record<string, unknown>;
      readonly allowConflictStatuses?: readonly number[];
    },
  ) => Promise<{ readonly status: number; readonly value: unknown }>;
}

const SHA40_PATTERN = /^[0-9a-f]{40}$/u;
const HOSTING_PAGE_SIZE = 100;
const MAX_HOSTING_PAGINATION_PAGES = 50;
const FORBIDDEN_MERGE_KEYS = [
  "mergeMethod",
  "merge_method",
  "mergeStrategy",
  "merge_strategy",
  "squash",
  "rebase",
  "force",
] as const;

function hostingHttpError(
  message: string,
  status: number,
  code?: string,
  cause?: unknown,
): Error & { httpStatus?: number; code?: string } {
  const error: Error & { httpStatus?: number; code?: string } = new Error(
    message,
    cause === undefined ? undefined : { cause },
  );
  error.httpStatus = status;
  if (code) error.code = code;
  return error;
}

function scrubDetail(error: unknown): string {
  return String(scrubProviderValue(error instanceof Error ? error.message : String(error))).slice(0, 512);
}

function hostingApiBase(hosting: HostingProvider): string {
  if (hosting.kind === "github") {
    const origin = hosting.host === "github.com" ? "https://api.github.com" : `https://${hosting.host}/api/v3`;
    return `${origin}/repos/${hosting.repository}`;
  }
  return `${hosting.apiBaseUrl}/projects/${encodeURIComponent(hosting.projectPath)}`;
}

async function createHostingApiClient(context: HostingPrAdapterContext): Promise<HostingApiClient> {
  const hosting = await detectHostingProvider(context.rootDir, undefined, true);
  if (!hosting) {
    throw cellCodedError(
      "hosting_provider_unknown",
      "Repository origin is not a supported GitHub or GitLab hosting provider.",
    );
  }
  const env = await resolvePublicationGitEnvironment({
    provider: hosting.kind,
    repoId: context.repoId,
    instances: context.runtimeInstances?.(),
    prepareInstanceEnvironment: context.prepareDaemonGitEnvironment,
    ...(context.operatorEnvironment ? { operatorEnvironment: context.operatorEnvironment } : {}),
  });
  const token = publicationHostingToken(env ?? undefined, hosting.kind);
  if (!token) {
    throw cellCodedError(
      "runtime_credential_unavailable",
      `Hosting PR operation requires the daemon-held hosting credential. ${hostingCredentialConfigurationAdvice(hosting.kind, "<instance-id>", context.repoId)}.`,
    );
  }
  const timeoutMs = daemonRuntimePolicy.defaultValue.runtime.taskPublicationTimeoutMs;
  const endAtMs = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> =
    hosting.kind === "github"
      ? {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        }
      : {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        };
  const {
    reconnectAttemptLimit: retryAttemptLimit,
    reconnectBaseDelayMs: retryBaseDelayMs,
    reconnectMaxDelayMs: retryMaxDelayMs,
  } = daemonProtocolFleetPolicy.defaultValue.client;

  const rawRequest = async (
    url: string,
    options: {
      readonly method?: "GET" | "POST" | "PUT" | "PATCH";
      readonly body?: Record<string, unknown>;
      readonly allowConflictStatuses?: readonly number[];
    } = {},
  ) => {
    const method = options.method ?? "GET";
    writePortExternalObservation.noteNetworkRoundTrip();
    const response = await fetch(url, {
      method,
      headers,
      signal,
      redirect: "error",
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch (error) {
        throw hostingHttpError(
          `Hosting ${method} returned HTTP ${response.status}: ${scrubDetail(text)}`,
          response.status,
          undefined,
          error,
        );
      }
    }
    const allowedConflict = options.allowConflictStatuses?.includes(response.status) === true;
    if (!response.ok && !allowedConflict) {
      const apiMessage = isJsonObject(parsed) && typeof parsed.message === "string" ? `: ${parsed.message}` : "";
      throw hostingHttpError(
        `Hosting ${method} returned HTTP ${response.status}${scrubDetail(apiMessage)}`,
        response.status,
      );
    }
    const nextPageHeader = response.headers.get("x-next-page")?.trim() ?? "";
    const hasNextPageHeader = response.headers.has("x-next-page");
    const nextPage = /^[1-9]\d*$/u.test(nextPageHeader) ? Number(nextPageHeader) : null;
    const linkHeader = response.headers.get("link") ?? "";
    const hasNextLink = /<[^>]+>;\s*rel=(?:"next"|next)/iu.test(linkHeader);
    return { status: response.status, value: parsed, hasNextPageHeader, nextPage, hasNextLink };
  };

  const get: HostingApiClient["get"] = (url) =>
    runDaemonRetry({
      signal,
      retryDelay: (settled, attempt) => {
        if (settled.ok || signal.aborted || attempt >= retryAttemptLimit) return null;
        const status =
          typeof settled.error === "object" && settled.error !== null && "httpStatus" in settled.error
            ? (settled.error as { readonly httpStatus?: unknown }).httpStatus
            : undefined;
        const transient =
          typeof status === "number" ? retryableHttpStatus(status) : transientNetworkFailure(settled.error);
        const remaining = endAtMs - Date.now();
        return transient && remaining > 0
          ? Math.min(exponentialBackoffMs({ attempt, baseMs: retryBaseDelayMs, maxMs: retryMaxDelayMs }), remaining)
          : null;
      },
      run: () => rawRequest(url, { method: "GET" }),
    });

  const mutate: HostingApiClient["mutate"] = (method, url, options = {}) => rawRequest(url, { method, ...options });

  return {
    hosting,
    apiBase: hostingApiBase(hosting),
    env: env ?? undefined,
    get,
    mutate,
  };
}

function pickPreferredPrRow(
  rows: readonly unknown[],
  branchField: "github" | "gitlab",
  taskId: string,
): Record<string, unknown> | null {
  const matching = rows.filter((row): row is Record<string, unknown> => {
    if (!isJsonObject(row)) return false;
    if (branchField === "github") {
      return isJsonObject(row.head) && row.head.ref === taskId;
    }
    return row.source_branch === taskId;
  });
  if (matching.length === 0) return null;
  const open = matching.find((row) => (branchField === "github" ? row.state === "open" : row.state === "opened"));
  if (open) return open;
  const merged = matching.find((row) =>
    branchField === "github" ? typeof row.merged_at === "string" || row.merged === true : row.state === "merged",
  );
  return merged ?? matching[0]!;
}

function resolveNextHostingPage(
  response: HostingGetResponse,
  currentPage: number,
  itemCount: number,
  pageSize: number,
): number | null {
  if (response.hasNextPageHeader) {
    return response.nextPage !== null && response.nextPage > currentPage ? response.nextPage : null;
  }
  if (response.hasNextLink) return currentPage + 1;
  return itemCount >= pageSize ? currentPage + 1 : null;
}

async function collectPaginatedHostingItems(
  client: HostingApiClient,
  buildUrl: (page: number) => string,
  extractItems: (value: unknown) => readonly unknown[],
  pageSize = HOSTING_PAGE_SIZE,
): Promise<readonly Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  let page: number | null = 1;
  for (let steps = 0; page !== null && steps < MAX_HOSTING_PAGINATION_PAGES; steps += 1) {
    const response = await client.get(buildUrl(page));
    const rawItems = extractItems(response.value);
    for (const item of rawItems) {
      if (isJsonObject(item)) collected.push(item);
    }
    page = resolveNextHostingPage(response, page, rawItems.length, pageSize);
  }
  if (page !== null) {
    throw cellCodedError(
      "pr_checks_truncated",
      `Hosting pagination exceeded ${MAX_HOSTING_PAGINATION_PAGES} pages; refusing incomplete check evaluation.`,
    );
  }
  return collected;
}

async function readGithubChecks(client: HostingApiClient, headSha: string): Promise<HostingPrCheckSummary> {
  const checkRunByName = new Map<string, { readonly status: string; readonly conclusion: string | null }>();
  const runs = await collectPaginatedHostingItems(
    client,
    (page) =>
      `${client.apiBase}/commits/${encodeURIComponent(headSha)}/check-runs?filter=latest&per_page=${HOSTING_PAGE_SIZE}&page=${page}`,
    (value) => (isJsonObject(value) && Array.isArray(value.check_runs) ? value.check_runs : []),
  );
  for (const run of runs) {
    if (typeof run.name !== "string") continue;
    const status = typeof run.status === "string" ? run.status : "unknown";
    const conclusion = typeof run.conclusion === "string" ? run.conclusion : null;
    checkRunByName.set(run.name, { status, conclusion });
  }

  const commitStatuses = await collectPaginatedHostingItems(
    client,
    (page) =>
      page === 1
        ? `${client.apiBase}/commits/${encodeURIComponent(headSha)}/status`
        : `${client.apiBase}/commits/${encodeURIComponent(headSha)}/status?per_page=${HOSTING_PAGE_SIZE}&page=${page}`,
    (value) => (isJsonObject(value) && Array.isArray(value.statuses) ? value.statuses : []),
  );
  const legacyByContext = new Map<string, string>();
  for (const item of commitStatuses) {
    if (typeof item.context !== "string" || typeof item.state !== "string") continue;
    if (!checkRunByName.has(item.context) && !legacyByContext.has(item.context)) {
      legacyByContext.set(item.context, item.state);
    }
  }

  let passed = 0;
  let failed = 0;
  let pending = 0;
  const failedNames: string[] = [];
  const pendingNames: string[] = [];

  for (const [name, run] of checkRunByName.entries()) {
    if (run.status !== "completed") {
      pending += 1;
      pendingNames.push(name);
    } else if (run.conclusion === "success" || run.conclusion === "neutral" || run.conclusion === "skipped") {
      passed += 1;
    } else {
      failed += 1;
      failedNames.push(name);
    }
  }

  for (const [name, state] of legacyByContext.entries()) {
    if (state === "success") {
      passed += 1;
    } else if (state === "pending") {
      pending += 1;
      pendingNames.push(name);
    } else {
      failed += 1;
      failedNames.push(name);
    }
  }

  return {
    total: passed + failed + pending,
    passed,
    failed,
    pending,
    failedNames,
    pendingNames,
  };
}

function mapGithubMergeability(
  state: HostingPrState,
  mergeableState: string,
  mergeable: boolean | null,
): HostingPrMergeability {
  if (state === "MERGED") return "MERGED";
  if (state === "CLOSED") return "CLOSED";
  const normalized = mergeableState.toLowerCase();
  if (normalized === "clean") return "CLEAN";
  if (normalized === "behind") return "BEHIND";
  if (normalized === "dirty") return "DIRTY";
  if (normalized === "blocked" || normalized === "unstable" || normalized === "has_hooks" || normalized === "draft") {
    return "BLOCKED";
  }
  if (normalized === "unknown" || mergeable === null) return "UNKNOWN";
  return mergeable ? "CLEAN" : "BLOCKED";
}

function mapGitlabMergeability(
  state: HostingPrState,
  detailedStatus: string,
  mergeStatus: string,
  hasConflicts: boolean,
): HostingPrMergeability {
  if (state === "MERGED") return "MERGED";
  if (state === "CLOSED") return "CLOSED";
  if (hasConflicts || detailedStatus === "conflict") return "DIRTY";
  if (detailedStatus === "need_rebase") return "BEHIND";
  if (detailedStatus === "mergeable" || (detailedStatus === "" && mergeStatus === "can_be_merged")) return "CLEAN";
  if (detailedStatus === "checking" || detailedStatus === "unchecked" || mergeStatus === "unchecked") return "UNKNOWN";
  return "BLOCKED";
}

async function readGitlabPipelineAndJobs(
  client: HostingApiClient,
  iid: number,
  mr: Record<string, unknown>,
): Promise<{
  readonly pipelineId: number | null;
  readonly pipelineStatus: string | null;
  readonly jobs: readonly Record<string, unknown>[];
  readonly checks: HostingPrCheckSummary;
}> {
  const pipelinesRaw = (await client.get(`${client.apiBase}/merge_requests/${iid}/pipelines?per_page=5`)).value;
  const pipelines = Array.isArray(pipelinesRaw) ? pipelinesRaw.filter(isJsonObject) : [];
  const headPipeline = isJsonObject(mr.head_pipeline) ? mr.head_pipeline : null;
  const latest = pipelines[0] ?? headPipeline;
  const pipelineId = latest && typeof latest.id === "number" ? latest.id : null;
  const pipelineStatus = latest && typeof latest.status === "string" ? latest.status : null;
  if (pipelineId === null) {
    return {
      pipelineId: null,
      pipelineStatus: null,
      jobs: [],
      checks: { total: 0, passed: 0, failed: 0, pending: 0, failedNames: [], pendingNames: [] },
    };
  }
  const rawJobs = await collectPaginatedHostingItems(
    client,
    (page) => `${client.apiBase}/pipelines/${pipelineId}/jobs?per_page=${HOSTING_PAGE_SIZE}&page=${page}`,
    (value) => (Array.isArray(value) ? value : []),
  );
  const seenJobIds = new Set<number>();
  const jobs: Record<string, unknown>[] = [];
  for (const job of rawJobs) {
    if (typeof job.id === "number") {
      if (seenJobIds.has(job.id)) continue;
      seenJobIds.add(job.id);
    }
    jobs.push(job);
  }
  let passed = 0;
  let failed = 0;
  let pending = 0;
  const failedNames: string[] = [];
  const pendingNames: string[] = [];

  for (const job of jobs) {
    const name = typeof job.name === "string" ? job.name : `job#${String(job.id ?? "unknown")}`;
    const status = typeof job.status === "string" ? job.status : "unknown";
    const allowFailure = job.allow_failure === true;
    if (status === "success" || status === "skipped") {
      passed += 1;
    } else if (
      status === "created" ||
      status === "waiting_for_resource" ||
      status === "preparing" ||
      status === "pending" ||
      status === "running"
    ) {
      pending += 1;
      pendingNames.push(name);
    } else if (status === "failed" || status === "canceled") {
      if (allowFailure) {
        passed += 1;
      } else {
        failed += 1;
        failedNames.push(name);
      }
    } else if (status === "manual" || status === "scheduled") {
      if (!allowFailure) {
        pending += 1;
        pendingNames.push(name);
      } else {
        passed += 1;
      }
    } else {
      pending += 1;
      pendingNames.push(name);
    }
  }

  if (jobs.length === 0 && pipelineStatus !== null) {
    if (pipelineStatus === "success" || pipelineStatus === "skipped") {
      passed = 1;
    } else if (pipelineStatus === "failed" || pipelineStatus === "canceled") {
      failed = 1;
      failedNames.push(`pipeline:${pipelineId}`);
    } else {
      pending = 1;
      pendingNames.push(`pipeline:${pipelineId}`);
    }
  } else if (pipelineStatus !== null) {
    if ((pipelineStatus === "failed" || pipelineStatus === "canceled") && failed === 0) {
      failed += 1;
      failedNames.push(`pipeline:${pipelineId}`);
    } else if (
      (pipelineStatus === "created" ||
        pipelineStatus === "waiting_for_resource" ||
        pipelineStatus === "preparing" ||
        pipelineStatus === "pending" ||
        pipelineStatus === "running") &&
      pending === 0
    ) {
      pending += 1;
      pendingNames.push(`pipeline:${pipelineId}`);
    }
  }

  return {
    pipelineId,
    pipelineStatus,
    jobs,
    checks: {
      total: passed + failed + pending,
      passed,
      failed,
      pending,
      failedNames,
      pendingNames,
    },
  };
}

async function readTaskPrWithClient(client: HostingApiClient, taskId: string): Promise<HostingPrStatus> {
  if (client.hosting.kind === "github") {
    const owner = client.hosting.repository.split("/")[0] ?? "";
    const headQuery = `${owner}:${taskId}`;
    let rows = (
      await client.get(`${client.apiBase}/pulls?state=open&head=${encodeURIComponent(headQuery)}&per_page=10`)
    ).value;
    let picked = Array.isArray(rows) ? pickPreferredPrRow(rows, "github", taskId) : null;
    if (!picked) {
      rows = (await client.get(`${client.apiBase}/pulls?state=all&head=${encodeURIComponent(headQuery)}&per_page=10`))
        .value;
      picked = Array.isArray(rows) ? pickPreferredPrRow(rows, "github", taskId) : null;
    }
    if (!picked || typeof picked.number !== "number") {
      throw cellCodedError("pr_not_found", `No GitHub pull request found for task branch ${taskId}.`);
    }
    const detail = (await client.get(`${client.apiBase}/pulls/${picked.number}`)).value;
    if (!isJsonObject(detail) || typeof detail.number !== "number") {
      throw cellCodedError("pr_not_found", `GitHub pull request #${picked.number} returned malformed metadata.`);
    }
    const head = isJsonObject(detail.head) ? detail.head : null;
    const base = isJsonObject(detail.base) ? detail.base : null;
    const headSha = head && typeof head.sha === "string" ? head.sha : "";
    const headBranch = head && typeof head.ref === "string" ? head.ref : taskId;
    const baseBranch = base && typeof base.ref === "string" ? base.ref : "main";
    const headRepo = head && isJsonObject(head.repo) ? head.repo : null;
    const baseRepo = base && isJsonObject(base.repo) ? base.repo : null;
    const isCrossRepository =
      (headRepo && typeof headRepo.full_name === "string" && baseRepo && typeof baseRepo.full_name === "string"
        ? headRepo.full_name !== baseRepo.full_name
        : false) ||
      (headRepo?.fork === true && headRepo.full_name !== client.hosting.repository);
    const merged = detail.merged === true || typeof detail.merged_at === "string";
    const state: HostingPrState = merged ? "MERGED" : detail.state === "open" ? "OPEN" : "CLOSED";
    const mergeable = typeof detail.mergeable === "boolean" ? detail.mergeable : null;
    const rawMergeState =
      typeof detail.mergeable_state === "string" ? detail.mergeable_state : state === "MERGED" ? "merged" : "unknown";
    const mergeCommitSha =
      typeof detail.merge_commit_sha === "string" && SHA40_PATTERN.test(detail.merge_commit_sha)
        ? detail.merge_commit_sha
        : null;
    const checks = headSha
      ? await readGithubChecks(client, headSha)
      : { total: 0, passed: 0, failed: 0, pending: 0, failedNames: [], pendingNames: [] };

    return {
      schema: "task-pr-status/v1",
      taskId,
      provider: "github",
      number: detail.number,
      url: typeof detail.html_url === "string" ? detail.html_url : "",
      state,
      isDraft: detail.draft === true,
      isCrossRepository,
      baseBranch,
      headBranch,
      headSha,
      mergeCommitSha,
      mergeability: mapGithubMergeability(state, rawMergeState, mergeable),
      mergeable,
      rawMergeState,
      checks,
    };
  }

  let rows = (
    await client.get(
      `${client.apiBase}/merge_requests?state=opened&source_branch=${encodeURIComponent(taskId)}&per_page=10`,
    )
  ).value;
  let picked = Array.isArray(rows) ? pickPreferredPrRow(rows, "gitlab", taskId) : null;
  if (!picked) {
    rows = (
      await client.get(
        `${client.apiBase}/merge_requests?state=all&source_branch=${encodeURIComponent(taskId)}&per_page=10`,
      )
    ).value;
    picked = Array.isArray(rows) ? pickPreferredPrRow(rows, "gitlab", taskId) : null;
  }
  if (!picked || typeof picked.iid !== "number") {
    throw cellCodedError("pr_not_found", `No GitLab merge request found for task branch ${taskId}.`);
  }
  const detail = (await client.get(`${client.apiBase}/merge_requests/${picked.iid}`)).value;
  if (!isJsonObject(detail) || typeof detail.iid !== "number") {
    throw cellCodedError("pr_not_found", `GitLab merge request !${picked.iid} returned malformed metadata.`);
  }
  const state: HostingPrState = detail.state === "merged" ? "MERGED" : detail.state === "opened" ? "OPEN" : "CLOSED";
  const diffRefs = isJsonObject(detail.diff_refs) ? detail.diff_refs : null;
  const headSha =
    typeof detail.sha === "string"
      ? detail.sha
      : diffRefs && typeof diffRefs.head_sha === "string"
        ? diffRefs.head_sha
        : "";
  const baseBranch = typeof detail.target_branch === "string" ? detail.target_branch : "main";
  const headBranch = typeof detail.source_branch === "string" ? detail.source_branch : taskId;
  const isCrossRepository =
    typeof detail.source_project_id === "number" &&
    typeof detail.target_project_id === "number" &&
    detail.source_project_id !== detail.target_project_id;
  const detailedStatus = typeof detail.detailed_merge_status === "string" ? detail.detailed_merge_status : "";
  const mergeStatus = typeof detail.merge_status === "string" ? detail.merge_status : "";
  const hasConflicts = detail.has_conflicts === true;
  const mergeability = mapGitlabMergeability(state, detailedStatus, mergeStatus, hasConflicts);
  const mergeable = state === "OPEN" ? mergeability === "CLEAN" : null;
  const mergeCommitSha =
    typeof detail.merge_commit_sha === "string" && SHA40_PATTERN.test(detail.merge_commit_sha)
      ? detail.merge_commit_sha
      : null;
  const { checks } = await readGitlabPipelineAndJobs(client, detail.iid, detail);

  return {
    schema: "task-pr-status/v1",
    taskId,
    provider: "gitlab",
    number: detail.iid,
    url: typeof detail.web_url === "string" ? detail.web_url : "",
    state,
    isDraft: detail.draft === true || detail.work_in_progress === true,
    isCrossRepository,
    baseBranch,
    headBranch,
    headSha,
    mergeCommitSha,
    mergeability,
    mergeable,
    rawMergeState: detailedStatus || mergeStatus || state.toLowerCase(),
    checks,
  };
}

export async function readTaskHostingPrStatus(
  context: HostingPrAdapterContext,
  taskId: string,
): Promise<HostingPrStatus> {
  const client = await createHostingApiClient(context);
  return readTaskPrWithClient(client, taskId);
}

export async function rerunTaskHostingPrFailedChecks(
  context: HostingPrAdapterContext,
  taskId: string,
): Promise<HostingPrRerunResult> {
  const client = await createHostingApiClient(context);
  const pr = await readTaskPrWithClient(client, taskId);
  if (pr.state !== "OPEN") {
    throw cellCodedError(
      "pr_not_open",
      `PR #${pr.number} is ${pr.state}; failed checks can only be rerun on open PRs.`,
    );
  }
  if (pr.isCrossRepository) {
    throw cellCodedError(
      "pr_cross_repository_forbidden",
      `PR #${pr.number} comes from a fork and cannot be controlled.`,
    );
  }
  if (!pr.headSha) {
    throw cellCodedError("pr_head_missing", `PR #${pr.number} has no head commit SHA.`);
  }

  if (client.hosting.kind === "github") {
    const runs = await collectPaginatedHostingItems(
      client,
      (page) =>
        page === 1
          ? `${client.apiBase}/actions/runs?head_sha=${encodeURIComponent(pr.headSha)}&per_page=${HOSTING_PAGE_SIZE}`
          : `${client.apiBase}/actions/runs?head_sha=${encodeURIComponent(pr.headSha)}&per_page=${HOSTING_PAGE_SIZE}&page=${page}`,
      (value) => (isJsonObject(value) && Array.isArray(value.workflow_runs) ? value.workflow_runs : []),
    );
    const failedRuns = runs.filter(
      (run): run is Record<string, unknown> & { readonly id: number } =>
        typeof run.id === "number" &&
        run.status === "completed" &&
        run.conclusion !== "success" &&
        run.conclusion !== "neutral" &&
        run.conclusion !== "skipped",
    );
    const rerunIds: number[] = [];
    const rerunNames: string[] = [];
    for (const run of failedRuns) {
      await client.mutate("POST", `${client.apiBase}/actions/runs/${run.id}/rerun-failed-jobs`);
      rerunIds.push(run.id);
      rerunNames.push(typeof run.name === "string" ? run.name : `run:${run.id}`);
    }
    return {
      pr,
      rerunCount: rerunIds.length,
      rerunIds,
      rerunNames,
    };
  }

  const { pipelineId, pipelineStatus, jobs } = await readGitlabPipelineAndJobs(client, pr.number, {});
  if (pipelineId === null) {
    return { pr, rerunCount: 0, rerunIds: [], rerunNames: [] };
  }
  const failedJobs = jobs.filter(
    (job): job is Record<string, unknown> & { readonly id: number } =>
      typeof job.id === "number" &&
      (job.status === "failed" || job.status === "canceled") &&
      job.allow_failure !== true,
  );
  const rerunIds: number[] = [];
  const rerunNames: string[] = [];
  if (failedJobs.length > 0) {
    for (const job of failedJobs) {
      await client.mutate("POST", `${client.apiBase}/jobs/${job.id}/retry`);
      rerunIds.push(job.id);
      rerunNames.push(typeof job.name === "string" ? job.name : `job:${job.id}`);
    }
  } else if (pipelineStatus === "failed" || pipelineStatus === "canceled") {
    await client.mutate("POST", `${client.apiBase}/pipelines/${pipelineId}/retry`);
    rerunIds.push(pipelineId);
    rerunNames.push(`pipeline:${pipelineId}`);
  }
  return {
    pr,
    rerunCount: rerunIds.length,
    rerunIds,
    rerunNames,
  };
}

export async function updateTaskHostingPrBranch(
  context: HostingPrAdapterContext,
  taskId: string,
): Promise<HostingPrUpdateBranchResult> {
  const client = await createHostingApiClient(context);
  const pr = await readTaskPrWithClient(client, taskId);
  if (pr.state !== "OPEN") {
    throw cellCodedError("pr_not_open", `PR #${pr.number} is ${pr.state}; branch update requires an open PR.`);
  }
  if (pr.isCrossRepository) {
    throw cellCodedError("pr_cross_repository_forbidden", `PR #${pr.number} comes from a fork and cannot be updated.`);
  }
  if (!pr.headSha) {
    throw cellCodedError("pr_head_missing", `PR #${pr.number} has no head commit SHA.`);
  }

  if (client.hosting.kind === "github") {
    const response = await client.mutate("PUT", `${client.apiBase}/pulls/${pr.number}/update-branch`, {
      body: { expected_head_sha: pr.headSha },
      allowConflictStatuses: [422],
    });
    if (response.status === 422) {
      const msg =
        isJsonObject(response.value) && typeof response.value.message === "string"
          ? response.value.message
          : "PR branch cannot be updated without resolving conflicts.";
      throw cellCodedError(
        "pr_update_conflict",
        `GitHub refused update-branch on PR #${pr.number}: ${scrubDetail(msg)}`,
      );
    }
    const message =
      isJsonObject(response.value) && typeof response.value.message === "string"
        ? response.value.message
        : `Updated PR #${pr.number} branch from ${pr.baseBranch}.`;
    return { pr, updated: true, headSha: pr.headSha, message };
  }

  const response = await client.mutate("PUT", `${client.apiBase}/merge_requests/${pr.number}/rebase`, {
    body: { skip_ci: false },
    allowConflictStatuses: [409, 422],
  });
  if (response.status === 409 || response.status === 422) {
    const msg =
      isJsonObject(response.value) && typeof response.value.message === "string"
        ? response.value.message
        : "MR branch cannot be updated without resolving conflicts.";
    throw cellCodedError("pr_update_conflict", `GitLab refused branch update on MR !${pr.number}: ${scrubDetail(msg)}`);
  }
  return {
    pr,
    updated: true,
    headSha: pr.headSha,
    message: `Updated MR !${pr.number} branch onto ${pr.baseBranch}.`,
  };
}

/**
 * Merges a task PR strictly via `merge-commit` (dec_mras7lmq). Squash and rebase are rejected
 * unconditionally. Pre-merge checks require state=OPEN, not draft, mergeable=CLEAN, and
 * 0 failed / 0 pending checks.
 */
export async function mergeTaskHostingPr(
  context: HostingPrAdapterContext,
  taskId: string,
  options: {
    readonly expectedHeadSha?: string | null;
    readonly commitTitle?: string;
  } = {},
): Promise<HostingPrMergeResult> {
  const rawOptions = options as Readonly<Record<string, unknown>>;
  for (const forbidden of FORBIDDEN_MERGE_KEYS) {
    if (Object.hasOwn(rawOptions, forbidden) && rawOptions[forbidden] !== undefined) {
      throw cellCodedError(
        "pr_merge_method_forbidden",
        `Argument ${forbidden} is forbidden by dec_mras7lmq; only merge-commit is allowed.`,
      );
    }
  }

  const client = await createHostingApiClient(context);
  const pr = await readTaskPrWithClient(client, taskId);
  if (pr.isCrossRepository) {
    throw cellCodedError("pr_cross_repository_forbidden", `PR #${pr.number} comes from a fork and cannot be landed.`);
  }
  if (pr.state === "CLOSED") {
    throw cellCodedError("pr_not_open", `PR #${pr.number} is CLOSED and cannot be landed.`);
  }
  if (pr.isDraft) {
    throw cellCodedError("pr_draft_blocked", `PR #${pr.number} is still a draft.`);
  }
  if (pr.checks.failed > 0) {
    throw cellCodedError(
      "pr_checks_failed",
      `PR #${pr.number} has ${pr.checks.failed} failed check(s): ${pr.checks.failedNames.join(", ")}.`,
    );
  }
  if (pr.checks.pending > 0) {
    throw cellCodedError(
      "pr_checks_pending",
      `PR #${pr.number} has ${pr.checks.pending} pending check(s): ${pr.checks.pendingNames.join(", ")}.`,
    );
  }
  if (options.expectedHeadSha && pr.headSha !== options.expectedHeadSha) {
    throw cellCodedError(
      "pr_head_mismatch",
      `PR #${pr.number} head ${pr.headSha} does not match verified cut ${options.expectedHeadSha}.`,
    );
  }

  if (pr.state === "MERGED") {
    if (!pr.mergeCommitSha || !SHA40_PATTERN.test(pr.mergeCommitSha)) {
      throw cellCodedError("pr_merge_commit_missing", `PR #${pr.number} is MERGED but reports no merge_commit_sha.`);
    }
    return {
      pr,
      mergeCommitSha: pr.mergeCommitSha,
      mergeMethod: "merge-commit",
      alreadyMerged: true,
    };
  }

  if (pr.mergeability !== "CLEAN" || pr.mergeable !== true) {
    throw cellCodedError(
      "pr_not_mergeable",
      `PR #${pr.number} is not mergeable (mergeability=${pr.mergeability}, raw=${pr.rawMergeState}).`,
    );
  }

  if (client.hosting.kind === "github") {
    const merged = await client.mutate("PUT", `${client.apiBase}/pulls/${pr.number}/merge`, {
      body: {
        sha: pr.headSha,
        merge_method: "merge",
        ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
      },
      allowConflictStatuses: [405, 409, 422],
    });
    if (merged.status !== 200 && merged.status !== 201) {
      const msg =
        isJsonObject(merged.value) && typeof merged.value.message === "string"
          ? merged.value.message
          : `HTTP ${merged.status}`;
      throw cellCodedError("pr_merge_blocked", `GitHub refused merge-commit on PR #${pr.number}: ${scrubDetail(msg)}`);
    }
    const sha = isJsonObject(merged.value) && typeof merged.value.sha === "string" ? merged.value.sha : null;
    if (!sha || !SHA40_PATTERN.test(sha)) {
      throw cellCodedError(
        "pr_merge_commit_missing",
        `GitHub merge response for PR #${pr.number} returned no valid sha.`,
      );
    }
    return {
      pr,
      mergeCommitSha: sha,
      mergeMethod: "merge-commit",
      alreadyMerged: false,
    };
  }

  const merged = await client.mutate("PUT", `${client.apiBase}/merge_requests/${pr.number}/merge`, {
    body: {
      sha: pr.headSha,
      squash: false,
    },
    allowConflictStatuses: [405, 406, 409, 422],
  });
  if (merged.status !== 200 && merged.status !== 201) {
    const msg =
      isJsonObject(merged.value) && typeof merged.value.message === "string"
        ? merged.value.message
        : `HTTP ${merged.status}`;
    throw cellCodedError("pr_merge_blocked", `GitLab refused merge-commit on MR !${pr.number}: ${scrubDetail(msg)}`);
  }
  let sha =
    isJsonObject(merged.value) && typeof merged.value.merge_commit_sha === "string"
      ? merged.value.merge_commit_sha
      : null;
  if (!sha || !SHA40_PATTERN.test(sha)) {
    const refreshed = await readTaskPrWithClient(client, taskId);
    sha = refreshed.mergeCommitSha;
  }
  if (!sha || !SHA40_PATTERN.test(sha)) {
    throw cellCodedError(
      "pr_merge_commit_missing",
      `GitLab merge response for MR !${pr.number} returned no valid merge_commit_sha.`,
    );
  }
  return {
    pr,
    mergeCommitSha: sha,
    mergeMethod: "merge-commit",
    alreadyMerged: false,
  };
}

/** Fetches the target base branch from origin so local deliveryContainment sees the remote merge commit. */
export async function fetchHostingTargetBranch(
  context: HostingPrAdapterContext,
  targetBranch: string,
): Promise<boolean> {
  const hosting = await detectHostingProvider(context.rootDir, undefined, true);
  if (!hosting) return false;
  const env = await resolvePublicationGitEnvironment({
    provider: hosting.kind,
    repoId: context.repoId,
    instances: context.runtimeInstances?.(),
    prepareInstanceEnvironment: context.prepareDaemonGitEnvironment,
    ...(context.operatorEnvironment ? { operatorEnvironment: context.operatorEnvironment } : {}),
  });
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(env ?? {}),
    GIT_TERMINAL_PROMPT: "0",
  };
  writePortExternalObservation.noteRemoteChildProcess();
  return new Promise((resolve) => {
    execFile(
      "git",
      [
        "-C",
        context.rootDir,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      ],
      {
        env: gitEnv,
        timeout: daemonRuntimePolicy.defaultValue.runtime.workerPushTimeoutMs,
        windowsHide: true,
      },
      (error) => {
        resolve(error === null);
      },
    );
  });
}
