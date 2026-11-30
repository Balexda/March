/**
 * Brood session-registry wire + storage types.
 *
 * Brood is the session-state + lifecycle/teardown authority for March. Every
 * containerized or interactive session the system manages — a headless spawn,
 * its PR-steward agent-deck session, or a long-lived legate — is tracked here as
 * a {@link SessionRecord}. The registry is the single source of truth teardown
 * reads to remove artifacts by *exact tracked path* (never a blanket prune).
 */

import type { DiscardRefusal, ExpectDiscard } from "../../shared/branch-discard.js";

/**
 * The kind of managed session. A `spawn` is the headless container executor; a
 * `steward` is the agent-deck session that turns spawn output into a PR (one per
 * spawn, sharing the spawn's worktree); a `legate` is a long-lived orchestrator
 * container. The discriminator lets a steward row point back at its spawn via
 * {@link SessionRecord.parentId}.
 */
export type SessionKind = "spawn" | "steward" | "legate";

/**
 * Lifecycle status. `created | running | stopped | failed` mirror the persisted
 * `SpawnStatus` so imported spawn records map 1:1. `tearing-down` and `torndown`
 * are brood-owned teardown states — a record is never deleted, so "disposed" is
 * derived from `torndown`.
 */
export type SessionStatus =
  | "created"
  | "running"
  | "stopped"
  | "failed"
  | "tearing-down"
  | "torndown";

export type ExtractionBackend = "claude-code" | "codex";

export interface SpawnPatch {
  spawnId: string;
  backend: ExtractionBackend;
  patchText: string;
  touchedPaths: string[];
  sha256: string;
}

export type ExtractionResult =
  | {
      spawnId: string;
      backend: ExtractionBackend;
      status: "succeeded";
      patch: SpawnPatch;
      diagnostic?: string;
      extractedAt: string;
    }
  | {
      spawnId: string;
      backend: ExtractionBackend;
      status: "failed";
      failureReason: string;
      diagnostic?: string;
      extractedAt: string;
    };

export type SucceededExtractionResult = Extract<
  ExtractionResult,
  { status: "succeeded" }
>;
export type FailedExtractionResult = Extract<
  ExtractionResult,
  { status: "failed" }
>;

/**
 * Lifecycle read view for downstream PR-integration gating. Missing extraction
 * state is explicit so autonomous callers can distinguish "not extracted yet"
 * from terminal success or failure without scraping backend logs.
 */
export type ExtractionReadiness =
  | {
      spawnId: string;
      status: "missing";
      prReady: false;
    }
  | {
      spawnId: string;
      status: "failed";
      prReady: false;
      result: FailedExtractionResult;
    }
  | {
      spawnId: string;
      status: "succeeded";
      prReady: true;
      result: SucceededExtractionResult;
    };

/** A managed session as stored in the registry and surfaced over the API. */
export interface SessionRecord {
  /** Spawn id, steward agent-deck session id, or legate conductor name. */
  id: string;
  kind: SessionKind;
  status: SessionStatus;
  /** For a steward row, the spawn id it belongs to. */
  parentId?: string;
  /** Absolute source repository root. */
  repoPath?: string;
  /** Git branch created for the session (`march/spawn/<id>` for spawns). */
  branch?: string;
  /** Absolute worktree path — the load-bearing field for safe teardown. */
  worktreePath?: string;
  /** Docker container id (spawn / legate). */
  containerId?: string;
  /** agent-deck session id of the steward (also the steward row's `id`). */
  agentDeckSessionId?: string;
  /** agent-deck profile, needed to address `agent-deck -p <profile> ...`. */
  profile?: string;
  /** agent-deck group. */
  group?: string;
  backend?: string;
  /** Current persisted Feature 5 extraction result, when extraction has completed. */
  extractionResult?: ExtractionResult;
  imageId?: string;
  exitCode?: number;
  /** Human-readable failure context (closes the dropped-error gap in spawn-record). */
  failureReason?: string;
  teardownReason?: string;
  /** Durable admission decision for an in-progress teardown. */
  teardownRequiresForce?: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  stoppedAt?: string;
  torndownAt?: string;
}

/**
 * Non-persisted operator read view derived from a session record. Brood owns
 * this shape so CLI and scripts never re-open registry, Docker, worktree,
 * branch, or archive state to render list rows.
 */
export interface BroodReadView {
  record: SessionRecord;
  age: string;
  needsAttention: boolean;
  disposed: boolean;
  containerLive: boolean | null;
  reconciled: boolean;
}

/** Fields accepted when registering a session (idempotent upsert on `id`). */
export interface RegisterSessionInput {
  id: string;
  kind: SessionKind;
  status?: SessionStatus;
  parentId?: string;
  repoPath?: string;
  branch?: string;
  worktreePath?: string;
  containerId?: string;
  agentDeckSessionId?: string;
  profile?: string;
  group?: string;
  backend?: string;
  extractionResult?: ExtractionResult;
  imageId?: string;
  exitCode?: number;
  failureReason?: string;
}

/** Mutable fields accepted on a lifecycle update. Only defined keys are applied. */
export interface UpdateSessionInput {
  teardownReason?: string;
  teardownRequiresForce?: boolean;
  status?: SessionStatus;
  containerId?: string;
  imageId?: string;
  exitCode?: number;
  failureReason?: string;
  agentDeckSessionId?: string;
  worktreePath?: string;
  branch?: string;
  profile?: string;
  group?: string;
  extractionResult?: ExtractionResult;
  startedAt?: string;
  stoppedAt?: string;
  torndownAt?: string;
}

/** Filter for {@link SessionStore.list}. Omitted fields match everything. */
export interface ListSessionsFilter {
  kind?: SessionKind;
  status?: SessionStatus;
  parentId?: string;
}

/** Body of `POST /sessions/:id/teardown`. */
export interface TeardownRequest {
  /** Permit teardown of a created or running spawn and protected retries. */
  force?: boolean;
  /** Skip graceful stop and force removal after the archive succeeds. */
  kill?: boolean;
  /** Operator-supplied reason, recorded as `teardownReason`. */
  reason?: string;
  /**
   * The discard set the caller confirmed (launch-failure recovery step 3): the
   * branch, and the newest unpushed commit it agreed to lose (`null` = none).
   * Brood re-checks it after stopping every writer and before any Git step, and
   * deletes the branch only by compare-and-delete against the head it read.
   * A mismatch is a refusal ({@link TeardownResult.refusal}); nothing is
   * deleted. Absent = today's unconditional teardown.
   */
  expectDiscard?: ExpectDiscard;
}

/**
 * Why a guarded teardown kept the workspace. `discard_moved`: the branch holds
 * unpushed work nobody confirmed (or is not the confirmed branch, or moved
 * after the check). `unverified`: git could not say what deleting it would lose.
 */
export interface TeardownRefusal {
  reason: DiscardRefusal;
  branch: string;
  /** The branch tip Brood observed, when it could read one. */
  observedHead?: string;
  /** Unpushed commits Brood observed on it, when it could count them. */
  commitCount?: number;
  detail: string;
}

/** Outcome of a single teardown step. */
export interface TeardownStep {
  step: "stop" | "archive" | "container" | "steward" | "worktree" | "branch";
  outcome: "ok" | "skipped" | "failed";
  detail?: string;
}

/** Result of a teardown request. */
export interface TeardownResult {
  id: string;
  status: SessionStatus;
  steps: TeardownStep[];
  warnings: string[];
  /**
   * Present only when an `expectDiscard` teardown refused to delete the
   * workspace. The session stays `tearing-down` and retryable, and the
   * `branch` step is `failed` with a detail starting `discard refused:`.
   */
  refusal?: TeardownRefusal;
}

export type LogReadSourceKind = "live-container" | "castra-session" | "archive";

export type LogReadSource =
  | {
      kind: "live-container";
      containerId: string;
      available: true;
    }
  | {
      kind: "castra-session";
      agentDeckSessionId: string;
      available: true;
    }
  | {
      kind: "archive";
      archivePath: string;
      available: true;
    };

export interface SessionLogResult {
  source: LogReadSource;
  content: string;
}

export interface SessionLogResponse {
  source: {
    kind: LogReadSourceKind;
  };
  content: string;
}

/**
 * Error code on the 409 Brood returns while a group's workspace is being
 * reclaimed. A producer that just launched a steward into that workspace must
 * roll the launch back rather than keep running unregistered.
 */
export const WORKSPACE_RECLAIMING_CODE = "workspace_reclaiming";

/**
 * Why an integration attempt failed. `handoff_failed`: the patch was applied
 * but the Steward could not be asked to review it. `commit_failed`,
 * `push_failed` and `pr_failed` date from when Hatchery published; nothing
 * records them now, and they stay so stored outcomes still parse.
 */
export const INTEGRATION_FAILURE_REASONS = [
  // The spawn failed before the worker produced a patch (Castra, Docker,
  // Tessera, the agent, a leftover branch, …). The launch-failure class on the
  // Hatchery job names which; the diagnostic is that class's fixed text.
  "spawn_failed",
  "extraction_rejected",
  "missing_lifecycle",
  "patch_conflict",
  "handoff_failed",
  "commit_failed",
  "push_failed",
  "pr_failed",
  "timeout",
  "persistence",
] as const;

export type IntegrationFailureReason = typeof INTEGRATION_FAILURE_REASONS[number];

export interface IntegrationApplication {
  readonly spawnId: string;
  readonly status: "applied" | "failed";
  readonly touchedPaths: readonly string[];
  readonly diagnostic?: string;
  readonly appliedAt?: string;
}

export interface IntegrationCommitRecord {
  readonly spawnId: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly patchSha256: string;
  readonly committedAt: string;
}

export interface IntegrationPullRequestRecord {
  readonly provider: "github";
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: "open" | "closed" | "merged";
  readonly createdAt?: string;
  readonly observedAt: string;
}

interface IntegrationArtifacts {
  readonly completedAt: string;
  readonly stewardSessionId?: string;
  readonly worktreePath?: string;
  readonly artifactsDir?: string;
  /** The branch the Steward works on and publishes from. */
  readonly branch?: string;
}

export type PrIntegrationFailure = IntegrationArtifacts & {
  /** Null when an orchestration attempt failed before a spawn was linked. */
  readonly spawnId: string | null;
  readonly status: "failed";
  readonly failureReason: IntegrationFailureReason;
  readonly diagnostic: string;
  readonly application?: IntegrationApplication;
  readonly commit?: IntegrationCommitRecord;
  readonly pullRequest?: IntegrationPullRequestRecord;
};

/**
 * A success is the handoff: the validated patch is applied in the Steward's
 * checkout and the Steward was asked to review it. The Steward commits, pushes
 * and opens the pull request afterwards, and reports each through Herald
 * (`slice.steward.review`, `slice.steward.published`). `commit` and
 * `pullRequest` appear only on results recorded while Hatchery published.
 */
export type PrIntegrationResult = PrIntegrationFailure | (IntegrationArtifacts & {
  readonly spawnId: string;
  readonly status: "succeeded";
  readonly application: IntegrationApplication;
  readonly commit?: IntegrationCommitRecord;
  readonly pullRequest?: IntegrationPullRequestRecord;
});

export interface RegisterIntegrationAttempt {
  readonly attemptId: string;
  readonly spawnId: string;
  readonly stewardDeadline: string;
}

export interface IntegrationAttemptState {
  readonly attemptId: string;
  readonly spawnId: string | null;
  readonly stewardDeadline: string | null;
  readonly fenced: boolean;
  readonly outcome: PrIntegrationResult | null;
}
