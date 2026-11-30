import { BroodClient } from "../brood/service/client.js";
import type { PrIntegrationResult } from "../brood/service/types.js";
import type { AgentFailureReason } from "../observability/agent-output.js";
import type { LaunchFailure, LaunchFailureClass } from "./launch-failure.js";
import type { PatchApplicationResult } from "./spawn-handoff.js";
import { buildTraceparent, spanIdForDispatch, traceIdForDispatch } from "../observability/trace-ids.js";
import type { DispatchTrace } from "../observability/spawn-trace.js";
import { stewardDeadlineExpired, stewardTimeRemaining } from "./integration-deadline.js";

type FailedOutcome = Extract<PrIntegrationResult, { status: "failed" }>;
type FailureReason = FailedOutcome["failureReason"];
type Artifacts = Pick<FailedOutcome, "application" | "stewardSessionId" | "worktreePath" | "artifactsDir">;

const diagnostics: Record<FailureReason, string> = {
  spawn_failed: "The spawn failed before the worker produced a patch.",
  extraction_rejected: "Spawn output did not yield an eligible patch.",
  missing_lifecycle: "Brood has no lifecycle record for this spawn.",
  patch_conflict: "The validated patch could not be applied to the Steward checkout.",
  handoff_failed: "The Steward could not be asked to review the applied patch.",
  // Hatchery no longer commits, pushes or opens the pull request, so it never
  // produces the next three. They stay for outcomes recorded while it did.
  commit_failed: "The integration commit could not be created or verified.",
  push_failed: "The integration commit could not be pushed.",
  pr_failed: "The reviewed pull request could not be published.",
  timeout: "The Steward integration timed out.",
  persistence: "Brood could not confirm the integration attempt or its outcome.",
};

/**
 * The fixed diagnostic of a `spawn_failed` outcome, per launch-failure class, so
 * the text an operator reads names what failed without echoing raw subprocess
 * output. Classes that have their own integration reason use its diagnostic.
 */
const SPAWN_FAILED_DIAGNOSTICS: Readonly<Record<LaunchFailureClass, string>> = {
  castra_error: "Castra could not launch the Steward session.",
  docker_error: "Docker could not build or run the worker container.",
  timeout: diagnostics.timeout,
  result_missing: "The worker result was missing or unusable.",
  worker_exit: "The worker exited with an error before producing a patch.",
  tessera_unreachable: "Hatchery could not reach Tessera or GitHub to pin the worker's base.",
  rate_limit: "The agent was rate-limited.",
  patch_apply_failed: "The worker's patch could not be applied.",
  patch_conflict: diagnostics.patch_conflict,
  extraction_rejected: diagnostics.extraction_rejected,
  commit_failed: diagnostics.commit_failed,
  push_failed: diagnostics.push_failed,
  pr_failed: diagnostics.pr_failed,
  persistence: "Hatchery could not record the spawn.",
  missing_lifecycle: diagnostics.missing_lifecycle,
  branch_collision: "The dispatch branch already exists.",
  agent_declined: "The agent made no change and declined the task.",
  auth: "A credential is missing or was rejected (Tessera, or the agent's login).",
  other: diagnostics.spawn_failed,
};

/** The fixed diagnostic for a failure reason, refined by the launch class for `spawn_failed`. */
export function integrationDiagnostic(reason: FailureReason, cls?: LaunchFailureClass): string {
  return reason === "spawn_failed" && cls ? SPAWN_FAILED_DIAGNOSTICS[cls] : diagnostics[reason];
}

/** Structured failure details that the job API reports beside the outcome. */
export interface IntegrationErrorDetails {
  readonly application?: PatchApplicationResult;
  /**
   * Set when the Steward had been prompted before the failure, so Hatchery kept
   * its session, checkout and branch instead of rolling them back. It happens
   * when the handoff could not be recorded: what Brood holds for the attempt is
   * unknown, and the Legate reconciles against it.
   */
  readonly stewardKept?: true;
}

/** Appended to the error text of a failure whose Steward was kept. Fixed text, like the diagnostics. */
export const STEWARD_KEPT_NOTE =
  "The Steward had already been prompted, so its session, checkout and branch were kept.";

export class IntegrationOutcomeError extends Error {
  details: IntegrationErrorDetails = {};
  /**
   * The launch-failure class behind this outcome, when Hatchery knew one (e.g. a
   * diverged-branch collision or an agent that declined). The Brood outcome's
   * `failureReason` stays the integration vocabulary; the job record reports
   * this class so the legate's retry follows it.
   */
  launchFailure?: LaunchFailure;

  constructor(readonly outcome: FailedOutcome, readonly agentFailureReason?: Exclude<AgentFailureReason, "none">) {
    super(outcome.diagnostic);
    this.name = "IntegrationOutcomeError";
  }

  withDetails(details: IntegrationErrorDetails): this {
    this.details = { ...this.details, ...details };
    // The text follows the structured detail, so it reads the same on both
    // sides of the worker boundary (only the details cross it).
    this.message = this.details.stewardKept
      ? `${this.outcome.diagnostic} ${STEWARD_KEPT_NOTE}`
      : this.outcome.diagnostic;
    return this;
  }
}

function failedOutcome(
  spawnId: string | null, failureReason: FailureReason, artifacts: Artifacts, cls?: LaunchFailureClass,
): FailedOutcome {
  const diagnostic = integrationDiagnostic(failureReason, cls);
  return {
    ...artifacts,
    // Use fixed diagnostics for the terminal API. Subprocess messages and
    // remote responses may contain credentials or raw backend output.
    application: artifacts.application && {
      ...artifacts.application,
      ...(artifacts.application.diagnostic && { diagnostic }),
    },
    spawnId,
    status: "failed",
    failureReason,
    diagnostic,
    completedAt: new Date().toISOString(),
  };
}

export function workerIntegrationError(deadline: string): IntegrationOutcomeError {
  return new IntegrationOutcomeError(failedOutcome(null, Date.now() >= Date.parse(deadline) ? "timeout" : "persistence", {}));
}

const BROOD_TIMEOUT_MS = 2_000;

export class IntegrationAttempt {
  private spawnId: string;
  private bound = false;
  private priorOutcome?: PrIntegrationResult;
  artifacts: Artifacts = {};
  timedOut = false;

  constructor(
    readonly attemptId: string,
    private readonly stewardDeadline: string,
    spawnId: string,
    private readonly dispatch: DispatchTrace,
    traceKey: string,
    readonly client = new BroodClient({
      timeoutMs: BROOD_TIMEOUT_MS,
      traceparent: dispatch.traceparent() ?? buildTraceparent(traceIdForDispatch(traceKey), spanIdForDispatch(traceKey)),
    }),
  ) {
    this.spawnId = spawnId;
  }

  isBound(): boolean {
    return this.bound;
  }

  async bind(spawnId: string): Promise<void> {
    this.spawnId = spawnId;
    try {
      await this.dispatch.spanAsync("steward.integration.bind", async () => {
        const expected = { attemptId: this.attemptId, spawnId, stewardDeadline: this.stewardDeadline };
        let state;
        try {
          state = await this.client.registerIntegrationAttempt(expected);
        } catch {
          // A lost response may hide a committed registration.
          state = await this.client.readIntegrationAttempt(this.attemptId);
          if (!state.spawnId && !state.fenced && !stewardDeadlineExpired()) {
            state = await this.client.registerIntegrationAttempt(expected);
          }
        }
        if (state.fenced || state.spawnId !== spawnId || state.stewardDeadline !== this.stewardDeadline) {
          throw new Error(diagnostics.persistence);
        }
        this.bound = true;
        this.priorOutcome = state.outcome ?? undefined;
      });
    } catch {
      throw new IntegrationOutcomeError(failedOutcome(spawnId, "persistence", this.artifacts));
    }
  }

  async requireLifecycle(backend: string): Promise<void> {
    stewardTimeRemaining(BROOD_TIMEOUT_MS);
    if (this.priorOutcome) {
      if (this.priorOutcome.status === "failed") throw new IntegrationOutcomeError(this.priorOutcome);
      // An attempt that already handed off is terminal and must not run again.
      throw new IntegrationOutcomeError(failedOutcome(this.spawnId, "persistence", this.priorOutcome));
    }
    let present;
    try {
      present = await this.dispatch.spanAsync("steward.integration.lifecycle", () =>
        this.client.get(this.spawnId));
    } catch {
      throw new IntegrationOutcomeError(failedOutcome(this.spawnId, "persistence", this.artifacts));
    }
    if (present?.kind !== "spawn" || present.status === "tearing-down" || present.status === "torndown") {
      await this.fail("missing_lifecycle");
    }
    if (present?.backend !== backend) await this.fail("extraction_rejected");
    stewardTimeRemaining(BROOD_TIMEOUT_MS);
  }

  /** Record a failed outcome; `cls` picks a `spawn_failed` outcome's fixed diagnostic. */
  async fail(reason: FailureReason, cls?: LaunchFailureClass): Promise<never> {
    this.timedOut = reason === "timeout";
    const outcome = failedOutcome(this.spawnId, reason, this.artifacts, cls);
    if (!this.bound) throw new IntegrationOutcomeError(outcome);
    const recorded = await this.persist(outcome);
    if (recorded.status === "failed") throw new IntegrationOutcomeError(recorded);
    throw new IntegrationOutcomeError(failedOutcome(this.spawnId, "persistence", recorded));
  }

  /**
   * Record the handoff: the patch is applied in the Steward's checkout on
   * `branch` and the Steward was asked to review it. The Steward's own results
   * (the review verdict, the pull request) go to Herald, not to this outcome.
   */
  async succeed(
    application: Extract<PrIntegrationResult, { status: "succeeded" }>["application"],
    branch: string,
  ): Promise<Extract<PrIntegrationResult, { status: "succeeded" }>> {
    this.artifacts = { ...this.artifacts, application };
    if (stewardDeadlineExpired()) await this.fail("timeout");
    const recorded = await this.persist({
      ...this.artifacts,
      spawnId: this.spawnId, status: "succeeded", application, branch,
      completedAt: new Date().toISOString(),
    });
    if (recorded.status === "failed") throw new IntegrationOutcomeError(recorded);
    return recorded;
  }

  private async persist(outcome: PrIntegrationResult): Promise<PrIntegrationResult> {
    try {
      return await this.dispatch.spanAsync("steward.integration.persist", async (span) => {
        span.setAttributes({ "march.spawn_id": this.spawnId });
        if (outcome.status === "failed") {
          span.setAttributes({ "march.failure_reason": outcome.failureReason });
          span.setError(outcome.diagnostic);
        }
        try {
          return await this.client.writeIntegrationOutcome(this.attemptId, outcome);
        } catch {
          const state = await this.client.readIntegrationAttempt(this.attemptId);
          if (state.outcome) return state.outcome;
          if (state.fenced || state.spawnId !== this.spawnId) throw new Error(diagnostics.persistence);
          // Retry with an identical body, including its original completedAt.
          const retry = stewardDeadlineExpired() && !(outcome.status === "failed" && outcome.failureReason === "timeout")
            ? failedOutcome(this.spawnId, "timeout", this.artifacts)
            : outcome;
          return this.client.writeIntegrationOutcome(this.attemptId, retry);
        }
      });
    } catch {
      throw new IntegrationOutcomeError(failedOutcome(this.spawnId, "persistence", this.artifacts));
    }
  }
}
