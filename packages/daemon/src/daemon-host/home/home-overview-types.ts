import type { DaemonRepoMode } from "@harness-anything/kernel";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";

/**
 * 跨仓库主页聚合结果(dec_C612E69B7C7E3480A5F9D2CAD3 / dec_66CE6F92D92CE3424C44B985D2):
 * daemon 侧唯一的跨仓聚合读，供 GUI 重构区「主页」一屏尽览所有活跃、离线与静止仓库。
 */
export interface DaemonHomeMatter {
  readonly key: string;
  readonly tag: string;
  readonly text: string;
  readonly tone: "danger" | "warning" | "active" | "neutral" | "done";
  readonly taskId?: string;
  readonly ref?: string;
}

export interface DaemonHomeAwaitingReply {
  readonly count: number;
  readonly more: boolean;
}

export interface DaemonHomeRepoOverview {
  readonly repoId: string;
  readonly displayName: string;
  readonly canonicalRoot: string | null;
  readonly authoredBranch: string | null;
  readonly registrationState: OperationalStatus.RepoRegistrationState;
  readonly connectionId?: string;
  readonly mode: DaemonRepoMode;
  readonly cellState: OperationalStatus.RepoCellState;
  readonly status: OperationalStatus.HomeRepoStatus;
  readonly unavailableReason: string | null;
  /** 等你处理 N(attn 桶未结事项计数);离线/未附着为 null */
  readonly waitingCount: number | null;
  /** 正在跑 N(live 会话总数);离线/未附着为 null */
  readonly runningCount: number | null;
  /** 刚交付 N(24小时内完成任务数);离线/未附着为 null */
  readonly deliveredCount: number | null;
  /** 进行中任务数(workspace summary tasks.byStatus.active);离线/未附着/失败为 null */
  readonly active: number | null;
  /** 评审中任务数(workspace summary tasks.byStatus.in_review);离线/未附着/失败为 null */
  readonly inReview: number | null;
  /** 阻塞任务数(workspace summary tasks.byStatus.blocked);离线/未附着/失败为 null */
  readonly blocked: number | null;
  /** 项目级等你处理总数(submitted + decisionsInboxCount + awaitingReply.count);离线/未附着/失败为 null */
  readonly awaitingYou: number | null;
  /** 待裁决定数(workspace summary decisions.inboxCount);离线/未附着/失败为 null */
  readonly decisionsInboxCount: number | null;
  /** 等待当前人答复的条数及是否还有下一页;离线/未附着/失败为 null */
  readonly awaitingReply: DaemonHomeAwaitingReply | null;
  /** 工作区任务最近变更时间(workspace summary tasks.lastChangedAt);无任务或离线为 null */
  readonly lastChangedAt: string | null;
  /** 在跑 agent 会话数(live runtime overlay);离线/未附着/失败为 null */
  readonly liveAgents: number | null;
  /** 最要紧的 1~3 件事各一句话(人话摘要) */
  readonly topMatters: readonly DaemonHomeMatter[];
  /** 独立于 topMatters 限额的重叠摘要，最多三对。 */
  readonly surfaceOverlaps?: readonly DaemonHomeMatter[];
  /** 重叠摘要超出三对或 agenda 候选集被截断时为 true。 */
  readonly surfaceOverlapsTruncated?: true;
  /** 是否静止仓库(0等你 + 0在跑 + 0刚交付且无近期活动;供前端折叠收纳) */
  readonly isQuiet: boolean;
  readonly lastActivityAt: string | null;
}

export interface DaemonHomeOverviewResult {
  readonly schema: "daemon.gui.home-overview/v1";
  readonly ok: true;
  readonly observedAt: string;
  readonly repos: readonly DaemonHomeRepoOverview[];
}

export interface RepoHomeSummaryQuery {
  readonly since24hIso: string;
}

export interface RepoHomeSummaryDeliveredTask {
  readonly taskId: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface RepoHomeSummaryRuntimeGroup {
  readonly key: string;
  readonly label: string;
  readonly taskId?: string;
  readonly runningCount: number;
  readonly runningSessionIds: readonly string[];
  readonly latestStatus: string;
  readonly latestActivityAt: string | null;
  readonly latestAgentName: string | null;
}

/** Pure SQLite projection summary read in one read-worker transaction per repo (dec_25C40712521008951E7EBDF56B/CH1). */
export interface RepoHomeSummary {
  readonly watermark: number;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly windowStartMs: number;
  readonly agenda: {
    readonly awaitingYou: readonly {
      readonly relationId: string;
      readonly sourceRef: string;
      readonly title: string;
      readonly question?: string | null;
    }[];
    readonly awaitingRework: readonly {
      readonly taskId: string;
      readonly title: string;
    }[];
    readonly awaitingAdjudication: readonly {
      readonly taskId: string;
      readonly title: string;
    }[];
    readonly underReview: readonly {
      readonly taskId: string;
      readonly title: string;
    }[];
    readonly surfaceOverlaps: readonly {
      readonly taskId: string;
      readonly title: string;
      readonly targetTaskId: string;
      readonly targetTitle: string;
      readonly paths: readonly string[];
      readonly confidence: string;
    }[];
    readonly surfaceOverlapsTruncated: boolean;
    readonly awaitingReplyMore: boolean;
  };
  readonly workspace: {
    readonly active: number;
    readonly submitted: number;
    readonly inReview: number;
    readonly blocked: number;
    readonly lastChangedAt: string | null;
    readonly decisionsInboxCount: number;
  };
  readonly deliveredTasks: readonly RepoHomeSummaryDeliveredTask[];
  readonly runtimeGroups: readonly RepoHomeSummaryRuntimeGroup[];
  readonly runningSessionIds: readonly string[];
}
