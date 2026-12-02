import type { PrIntegrationFailure, PrIntegrationResult } from "../../brood/service/types.js";
import type { AgentFailureReason } from "../../observability/agent-output.js";
import type { HatcherySpawnResult, PatchApplicationResult } from "../spawn-handoff.js";
import type { LaunchFailure } from "../launch-failure.js";
import type { CanaryResult } from "../canary.js";

/**
 * Wire shape for a spawn request. Mirrors {@link HatcherySpawnOptions} but with
 * `backend` as a NAME string (resolved server-side) so the payload is JSON-safe.
 * `repoPath` is resolved host-side by the client (only the caller knows its repo)
 * and must be valid INSIDE the container — the repo + worktree-parent dir is
 * bind-mounted at the identical absolute path.
 */
export interface SpawnRequest {
  readonly prompt: string;
  readonly backend: string;
  readonly repoPath: string;
  readonly agentDeckProfile?: string;
  readonly managerGroup?: string;
  readonly title?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly profile?: string;
  readonly taskType?: string;
  readonly taskName?: string;
  readonly sliceId?: string;
  readonly attemptId?: string;
  readonly stewardDeadline?: string;
  /**
   * Not a wire field: `validateSpawnRequest` never copies it from a request
   * body. The job store sets it on the request it hands to the worker: true
   * when the caller supplied `attemptId` (only the Legate does, and it then
   * asks the Steward to publish), false when the store invented the attempt id.
   */
  readonly legateTracked?: boolean;
  /** Per-profile worker toolchain override (issue #287); `auto`/undefined → detect. */
  readonly toolchain?: string;
  /** Repo-relative plan artifacts (task file, parent spec) this dispatch builds from. */
  readonly artifactPaths?: readonly string[];
}

export type JobStatus = "pending" | "running" | "succeeded" | "failed";

export interface JobError {
  readonly message: string;
  readonly agentFailureReason?: Exclude<AgentFailureReason, "none">;
  readonly application?: PatchApplicationResult;
  /**
   * Set when the Steward had been prompted before the failure and Hatchery kept
   * its session, checkout and branch (the handoff could not be recorded). The
   * caller reads Brood's record for the attempt to learn which way it went.
   */
  readonly stewardKept?: true;
  /**
   * The structured failure class, retry policy, and bounded evidence. Present on
   * every failed job; the legate's retry decision follows `failure.retry`
   * instead of matching on `message`.
   */
  readonly failure?: LaunchFailure;
}

/** A spawn job tracked by the service. `id` is a server UUID, distinct from the inner spawnId. */
export interface JobRecord {
  readonly id: string;
  status: JobStatus;
  readonly createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: HatcherySpawnResult;
  integrationOutcome?: PrIntegrationResult;
  error?: JobError;
}

/** Message posted from the spawn worker thread back to the service. */
export type SpawnWorkerMessage =
  | { readonly ok: true; readonly result: HatcherySpawnResult }
  | { readonly ok: false; readonly error: string; readonly integrationOutcome?: PrIntegrationFailure; readonly agentFailureReason?: JobError["agentFailureReason"]; readonly application?: PatchApplicationResult; readonly stewardKept?: true; readonly launchFailure?: LaunchFailure };

/** workerData passed into the spawn worker thread: a spawn, or a canary. */
export type SpawnWorkerData =
  | { readonly request: SpawnRequest }
  | { readonly canary: CanaryWorkerRequest };

/** One canary run in the worker thread. */
export interface CanaryWorkerRequest {
  readonly backend: string;
  readonly timeoutMs: number;
}

/** Message posted from a canary worker thread. */
export interface CanaryWorkerMessage {
  readonly canary: CanaryResult;
}
