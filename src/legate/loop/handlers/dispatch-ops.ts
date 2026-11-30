/**
 * Dispatch ops (#144 phase 3) — the bodies behind the dispatch handler's
 * {@link ./dispatch.ts} injected seams. Two operations, both small:
 *
 *   - launchDispatch                    → ask Hatchery to spawn a codex worker for
 *     a ready item, and record `slice.dispatched`.
 *   - completePendingHatcheryDispatches → poll in-flight Hatchery jobs and either
 *     promote the slice to `implementing` (success) or escalate it for judgement
 *     (failure). No retries, no ghost-session reclamation, no direct-steward
 *     fallback — the legate asks services to act and records the outcome; it does
 *     not perform recovery surgery (that machinery, lifted verbatim from the old
 *     generated .mjs, was deleted in #144: its in-memory state — job ids aside —
 *     was never durable across a restart, so it could not be relied on anyway).
 *
 * The poll is a known interim: completion should ultimately be a Herald
 * observation event the legate folds, not a direct Hatchery poll (see the
 * follow-up issue). Persisting the job id in the fold (`slice.dispatched.jobId`)
 * keeps the poll correct across restarts until then.
 *
 * All effects route through {@link DispatchIoDeps}; the pure id/prompt helpers are
 * imported directly. Each op unit-tests against fakes.
 */
import { randomUUID } from "node:crypto";
import { parseIntegrationOutcome } from "../../../brood/service/integration.js";
import type { AgentFailureReason } from "../../../observability/agent-output.js";
import type { PrIntegrationResult } from "../../../brood/service/types.js";
import type { JobRecord } from "../../../hatchery/service/types.js";
import { emitLoopSpan } from "../../../observability/loop-spans.js";
import type { DispatchIoDeps } from "./dispatch-io.js";
import {
  actionArguments,
  actionCommandLine,
  dispatchActionKeyFields,
  dispatchBranch,
  dispatchIdentity,
  dispatchTitle,
} from "../pure/dispatch-id.js";
import { buildSmithySpawnPrompt } from "../pure/messages.js";
import { hashText } from "../pure/hash.js";
import {
  DISPATCH_RECOVERY_DOMAIN,
  DISPATCH_RECOVERY_LIMIT,
  recoveryAttemptKey,
  recoveryBudgetExhausted,
  scheduleDispatchRecoveryBackoff,
  clearDispatchRecoveryBackoff,
  decreaseDispatchRecoveryRate,
  increaseDispatchRecoveryRate,
} from "../pure/slice.js";
import { LEGATE_DISPATCH_BACKEND } from "../../../spawn/backends.js";
import { parseMs } from "../pure/self-heal.js";
import { backoffUntil } from "../pure/self-heal-pacer.js";
import {
  isHeldPolicy,
  launchFailureFromReason,
  parseLaunchFailure,
  type LaunchFailure,
} from "../../../hatchery/launch-failure.js";

/**
 * The structured launch failure a failed job reports (`job.error.failure`), else
 * one derived from the integration `failureReason` — never from the message
 * text. Undefined when neither is available (an older Hatchery on the job-only
 * path), which keeps today's auto-retry.
 */
export function failureOfJob(job: any, integrationFailure?: Extract<PrIntegrationResult, { status: "failed" }>): LaunchFailure | undefined {
  const reported = parseLaunchFailure(job?.error?.failure);
  if (reported) return reported;
  return integrationFailure ? launchFailureFromReason(integrationFailure.failureReason) : undefined;
}

/** One line naming why a held launch failure is not retried, with its evidence. */
export function describeHeldFailure(failure: LaunchFailure): string {
  const e = failure.evidence ?? {};
  switch (failure.retry) {
    case "operator": {
      const commits = e.commits?.length ? " (" + e.commits.map((c) => c.slice(0, 8)).join(", ")
        + (e.commitCount && e.commitCount > e.commits.length ? ", …" : "") + ")" : "";
      return "Branch " + (e.branch ?? "?") + " holds " + (e.commitCount ?? e.commits?.length ?? "unknown")
        + " unpushed commit(s)" + commits + " touching " + (e.touchedFileCount ?? "?") + " file(s)"
        + (e.worktreePath ? " in " + e.worktreePath : "")
        + ". The loop will not retry; an operator must keep or discard that work (requeue) before this slice can dispatch.";
    }
    case "until_input_changes":
      return "The agent declined to build this slice" + (e.agentMessage ? ": " + e.agentMessage : ".")
        + "\n\nThe loop will not retry until the task file or its parent spec changes on the default branch"
        + (e.artifacts?.length ? " (" + e.artifacts.map((a) => a.path).join(", ") + ")" : "")
        + "; it then dispatches once.";
    case "adopt":
      return "An open PR (" + (e.prNumbers?.map((n) => "#" + n).join(", ") || "?") + ") already owns branch "
        + (e.branch ?? "?") + "; the loop adopts it instead of spawning again.";
    default:
      return "";
  }
}

/**
 * Self-heal bookkeeping for a FAILED (re-)dispatch (#460): schedule the slice's
 * next exponential-backoff window and apply the AIMD rate DECREASE. Shared by both
 * escalation sites — the synchronous launch throw and the async spawn-result
 * drain. `attempt` is the failure count so far (recovery counter + 1) so the
 * backoff doubles per failure.
 */
function recordDispatchRecoveryFailure(
  state: any,
  sliceId: string,
  ts: string,
  failure?: { class?: string; retry?: string },
): { retryAt?: string } {
  const counts = state?.transient_retry_counts && typeof state.transient_retry_counts === "object" ? state.transient_retry_counts : {};
  const used = Number.isFinite(counts[recoveryAttemptKey(sliceId)]) ? counts[recoveryAttemptKey(sliceId)] : 0;
  scheduleDispatchRecoveryBackoff(state, sliceId, used + 1, parseMs(ts));
  decreaseDispatchRecoveryRate(state);
  // The scheduled time rides on the `slice.escalated` the caller emits, so the
  // fold keeps it and a restart does not release the backoff.
  const until = backoffUntil(state, DISPATCH_RECOVERY_DOMAIN, sliceId);
  if (!(until > 0)) return {};
  const retryAt = new Date(until).toISOString();
  // The auto-retry leg, for both escalation sites: the trace says when the next
  // attempt is, and the escalation carries the same time.
  emitLoopSpan({
    name: "legate.dispatch.backoff", traceKey: sliceId, root: false, error: true,
    attributes: {
      "march.failure_class": failure?.class ?? "unclassified",
      "march.retry_policy": failure?.retry ?? "auto",
      "march.retry_at": retryAt,
    },
  });
  return { retryAt };
}

/** A judgement-request notification (the dispatch handler fires these). */
export interface DispatchNotification {
  slice: any;
  sliceId: string;
  requestKey: string;
  reason: string;
  detail: string;
}

/** Shape returned to the dispatch handler's apply() (CompletionResult/LaunchResult). */
export interface DispatchOutcome {
  actions: any[];
  failures: any[];
  mutated: boolean;
  notifications: DispatchNotification[];
}

// #173: adopt the slice's own open PR on a branch-collision instead of escalating.
//
// When the loop re-dispatches a slice whose branch is already alive with an open
// PR, the spawn fails with "branch '<name>' already exists". Hatchery's #245
// self-heal correctly REFUSES to delete that branch when it is unsafe (open-pr /
// diverged) — protecting real work — and surfaces the collision rather than
// reconciling it: the forge-truth decision (an open PR must not be deleted) is the
// legate's to make, not hatchery's (orphan-branch.ts:140-143).
//
// This is a FOLD READ — no forge I/O from the loop. Herald is the observer (per
// CLAUDE.md): it watches every tracked branch (including escalated slices, #173)
// and emits `slice.pr.changed`, which the legate folds into `slice.pr`. So on a
// collision we simply read `slice.pr`: if the fold already carries the slice's
// open PR, adopt it (stage → "pr-open") and hand off to babysit's pr-open → fix →
// merge pipeline. The caller falls through to its normal escalate path when this
// returns null (not a collision, or no observed open PR yet).
//
// Eventual-consistency window: the FIRST collision after a fresh dispatch may see
// `slice.pr == null` (Herald has not observed the branch yet) → returns null → the
// caller escalates as today. Bounded auto-recovery (#211) re-dispatches on the next
// tick, by which point Herald has published `slice.pr.changed` and the fold
// reflects it, so the adopt fires then. That one extra escalate event is the
// accepted cost of keeping forge I/O in Herald and out of the legate's hot path.
//
// Returns the adopt action to record, or null when nothing was adopted.
async function adoptOpenPrOnCollision(
  state: any,
  ts: string,
  sliceId: string,
  errorText: string,
  deps: DispatchIoDeps,
  failure?: LaunchFailure,
): Promise<any | null> {
  // Only a "branch already exists" collision is an adopt candidate; everything
  // else escalates as before. A structured class decides when one is present.
  const collision = failure ? failure.class === "branch_collision" : /already exists/i.test(errorText);
  if (!collision) return null;
  const slice = state.slices?.[sliceId];
  if (!slice || typeof slice !== "object") return null;

  // Fold read — Herald owns PR discovery and emits `slice.pr.changed`; the legate
  // never calls gh from the loop. A genuine orphan branch (or a not-yet-observed
  // PR) leaves slice.pr null → no adoption, the caller escalates as today.
  const pr = slice.pr;
  const number = pr?.number;
  if (!pr || typeof number !== "number" || !(number > 0)) return null;
  if (pr.state && String(pr.state).toUpperCase() !== "OPEN") return null;

  // Adopt: hand the slice to babysit's pr-open → fix → merge pipeline.
  slice.stage = "pr-open";
  // Clear any escalation residue — adoption resolves the situation cleanly, so the
  // slice must not read as operator-only.
  slice.escalated_reason = undefined;
  slice.launch_failure = undefined;
  slice.last_action = ts;
  slice.last_action_note = "Adopted existing open PR #" + number + " on branch-collision (#173)";
  // Record the stage transition in the fold (#255). No `slice.pr.changed` re-emit:
  // Herald owns that event class and the fold already carries the PR, so emitting
  // it here would double-count the observation. Carry the steward sessionId when
  // known so the durable slice→session link (#210/#218) keeps holding.
  const sessionId = slice.worker_session_id || undefined;
  deps.emitTransition({
    type: "slice.stage.changed",
    sliceId,
    stage: "pr-open",
    ...(sessionId ? { sessionId } : {}),
  });
  deps.log("[" + ts + "] dispatch " + sliceId + ": adopted PR #" + number + " on branch-collision");
  return {
    action: "adopt-pr",
    sliceId,
    sessionId: slice.worker_session_id || null,
    detail: "adopted existing open PR #" + number + " from branch-collision",
  };
}

/** The repo-relative plan artifacts an item builds from: its file and parent spec. */
export function dispatchArtifactPaths(item: any): string[] {
  return [...new Set([item?.path, item?.parent_path].filter((p: unknown): p is string =>
    typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.split("/").includes("..")))];
}

/** Raised before the spawn request leaves Legate, so Hatchery never saw it. */
class DispatchRejectedError extends Error {}

/**
 * True when Hatchery cannot have accepted the spawn: Legate failed before
 * sending it, or Hatchery answered with a 4xx. A transport failure, timeout,
 * or 5xx stays ambiguous because the job may exist.
 */
function dispatchDefinitelyRejected(err: unknown): boolean {
  if (err instanceof DispatchRejectedError) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

// Launch a codex spawn through the Hatchery SERVICE. POSTs the spawn request via
// the async Hatchery client and returns the server job id;
// completePendingHatcheryDispatches polls that id with getJob() across ticks
// until the job reaches a terminal state. POST /spawns returns 202 immediately
// (the server runs the spawn in the background), so this stays non-blocking for
// the tick. repoPath must be valid INSIDE the hatchery container — it bind-mounts
// the repo + worktree-parent at the identical absolute path. Telemetry is owned
// by the service; the dispatch trace is correlated server-side via sliceId.
export async function launchHatcheryDispatch(item: any, sliceId: string, deps: DispatchIoDeps,
  attempt?: { attemptId: string; stewardDeadline: string },
): Promise<{ jobId: string }> {
  const repoPath = deps.meta.repo?.path;
  if (typeof repoPath !== "string" || repoPath.length === 0) {
    throw new DispatchRejectedError("repo path is missing");
  }
  const dispatchIdent = dispatchIdentity(item);
  const spawnRequest = {
    prompt: buildSmithySpawnPrompt(item),
    backend: LEGATE_DISPATCH_BACKEND,
    repoPath,
    agentDeckProfile: deps.meta.profile,
    managerGroup: deps.meta.worker_group,
    title: dispatchTitle(item),
    branch: dispatchBranch(item),
    profile: deps.meta.profile,
    taskType: dispatchIdent.verb,
    taskName: dispatchIdent.stem,
    // Per-profile worker toolchain override (issue #287); undefined/`auto` lets
    // hatchery auto-detect the stack from the snapshot's marker files.
    toolchain: typeof deps.meta.toolchain === "string" ? deps.meta.toolchain : undefined,
    // Use the caller's slice id so the spawn, the in-memory slice, and the emitted
    // transitions all correlate under one id (single source of truth).
    sliceId,
    // The plan artifacts the slice builds from, so a declined spawn reports the
    // blob it declined at (launch-failure recovery step 2).
    ...(dispatchArtifactPaths(item).length > 0 && { artifactPaths: dispatchArtifactPaths(item) }),
    ...attempt,
  };
  const created = await deps.postSpawn(spawnRequest);
  // postSpawn's parseJsonBody yields {} on an empty/invalid 202 body, so the id
  // can be missing. Guard it: a slice recorded with no usable job_id is skipped
  // forever by completePendingHatcheryDispatches. Throw so the caller's
  // try/catch escalates the slice instead.
  if (typeof created.id !== "string" || created.id.length === 0) {
    throw new Error("hatchery POST /spawns returned no job id");
  }
  return { jobId: created.id };
}

// Best-effort cull of the steward an escalating failed spawn orphaned (see
// DispatchIoDeps.cullStewardForSlice). Pure plumbing: never throws into the
// dispatch flow (a cull failure is logged, not propagated — the slice is already
// escalated), and returns the action to push when something was actually culled,
// or null. Shared by both escalate paths (launch-throw + completion-failure).
//
// NEVER culls on a "branch already exists" collision: that branch belongs to a
// PRIOR spawn that may have an OPEN PR whose live steward the fold simply hasn't
// observed yet (`slice.pr.changed` not emitted), so `adoptOpenPrOnCollision`
// returns null this tick and re-tries the adopt on a later one. Culling by branch
// here would delete the steward/worktree backing that PR before adoption runs.
// The collision case is owned by #173 (adopt) + the Hatchery self-heal (#243),
// not the orphan cull — which exists for the genuine never-reached-steward
// failures (Castra launch timeout / crash), where the error is not a collision.
async function cullOrphanedSteward(
  sliceId: string,
  branch: string | undefined,
  errorText: string,
  ts: string,
  deps: DispatchIoDeps,
  attemptId?: string,
  failure?: LaunchFailure,
): Promise<any | null> {
  if (!deps.cullStewardForSlice) return null;
  if (/already exists/i.test(errorText)) return null;
  if (failure?.class === "branch_collision") return null;
  try {
    const res = attemptId === undefined
      ? await deps.cullStewardForSlice(sliceId, branch)
      : await deps.cullStewardForSlice(sliceId, branch, attemptId);
    if (res?.culled) {
      return {
        action: "steward-cull",
        sliceId,
        sessionId: res.sessionId,
        detail: "culled orphaned steward (spawn failed before reaching steward) for " + sliceId,
      };
    }
  } catch (err: any) {
    deps.log("[" + ts + "] steward cull failed for " + sliceId + ": " + (err?.message || String(err)));
  }
  return null;
}

// Fresh-dispatch launch for one ready item: create the hatchery-pending slice,
// fire the codex spawn, and return the action (or escalate + a notification on a
// launch throw). The dispatch handler's apply() calls this via DispatchDeps.
export async function launchDispatch(state: any, ts: string, item: any, sliceId: string, deps: DispatchIoDeps): Promise<DispatchOutcome> {
  const actions: any[] = [];
  const failures: any[] = [];
  const notifications: DispatchNotification[] = [];
  const action = item.next_action || {};
  // #173: carry forward any open-PR snapshot Herald already observed for this
  // slice id (folded onto the prior incarnation via slice.pr.changed) across the
  // re-create, so the branch-collision adopt path can read it from the fold. A
  // truly fresh dispatch has no prior slice, so this is null and behavior is
  // unchanged. Without this, re-creating the slice with pr:null would clobber the
  // observation before the collision is seen and adoption could never fire.
  const previous = state.slices?.[sliceId];
  const observedPr = previous?.pr ?? null;
  try {
    state.slices[sliceId] = {
      kind: "smithy",
      worker_session_id: null,
      worker_title: dispatchTitle(item),
      branch: dispatchBranch(item),
      actual_branch: null,
      worktree_path: null,
      stage: "hatchery-pending",
      pr: observedPr,
      command: action.command,
      arguments: actionArguments(action),
      artifact_path: item.path || null,
      hatchery: { backend: LEGATE_DISPATCH_BACKEND },
      last_action: ts,
      last_action_note: "Queued Hatchery codex spawn for " + actionCommandLine(action),
    };
    const attempt = deps.integration && {
      attemptId: randomUUID(), stewardDeadline: deps.integration.stewardDeadline(),
    };
    if (attempt && deps.integration) {
      try {
        await deps.integration.appendTransition({
          type: "slice.dispatched", sliceId, branch: dispatchBranch(item), jobId: attempt.attemptId,
          ...dispatchActionKeyFields(item), ...attempt,
        });
      } catch {
        emitLoopSpan({ name: "legate.integration.dispatch", traceKey: sliceId, root: false, error: true });
        if (previous) state.slices[sliceId] = previous;
        else delete state.slices[sliceId];
        return { actions, failures, mutated: true, notifications };
      }
      Object.assign(state.slices[sliceId].hatchery, {
        job_id: attempt.attemptId, attempt_id: attempt.attemptId, steward_deadline: attempt.stewardDeadline,
      });
    }
    const integration = deps.integration;
    const launched = attempt && integration
      ? await launchHatcheryDispatch(item, sliceId, deps, attempt).catch(async (err: unknown) => {
          emitLoopSpan({ name: "legate.integration.dispatch", traceKey: sliceId, root: false, error: true });
          // An accepted request can lose its acknowledgement. Keep polling by the
          // ID recorded before POST so Brood can settle the attempt after restart.
          if (!dispatchDefinitelyRejected(err)) return { jobId: attempt.attemptId };
          // A definite rejection fails now, once Brood fences the attempt so no
          // later write from it can publish. Without the fence, keep polling.
          const confirmed = await integration.confirmFailure(sliceId, attempt.attemptId).catch(() => undefined);
          if (!confirmed?.fenced || confirmed.outcome) return { jobId: attempt.attemptId };
          throw err;
        })
      : await launchHatcheryDispatch(item, sliceId, deps);
    state.slices[sliceId].hatchery.job_id = attempt?.attemptId ?? launched.jobId;
    actions.push({
      action: "dispatch",
      sliceId,
      sessionId: null,
      detail: "queued Hatchery codex spawn job " + launched.jobId + " for " + actionCommandLine(action),
    });
    // Persist the job id in the fold so the completion poll survives a restart
    // (rebuildWorkingState restores slice.hatchery.job_id from slice.dispatched).
    // The action key rides along (#653) so a rebuild can tell sibling rows apart.
    if (!attempt) deps.emitTransition({
      type: "slice.dispatched", sliceId, branch: dispatchBranch(item), jobId: launched.jobId,
      ...dispatchActionKeyFields(item),
    });
  } catch (err: any) {
    const error = err?.message || String(err);
    // #173: if the launch collided with a branch that already has this slice's
    // open PR, adopt the PR and let babysit drive it — no escalate, no cleanup.
    const adopted = await adoptOpenPrOnCollision(state, ts, sliceId, error, deps);
    if (adopted) {
      actions.push(adopted);
      return { actions, failures, mutated: true, notifications };
    }
    const existing = state.slices?.[sliceId];
    if (existing && existing.stage === "hatchery-pending") {
      existing.stage = "escalated";
      // Tag the recoverable class so the loop's bounded auto-recovery (#211) can
      // re-dispatch this slice; survives a restart via rebuildWorkingState.
      existing.escalated_reason = "hatchery_dispatch_failed";
      existing.last_action = ts;
      existing.last_action_note = "NEED: Hatchery dispatch launch failed: " + error;
      existing.launch_failure = undefined;
      // #460: same self-heal bookkeeping as the async drain — back off + decrease R.
      const retry = recordDispatchRecoveryFailure(state, sliceId, ts);
      deps.emitTransition({ type: "slice.escalated", sliceId, reason: "hatchery_dispatch_failed", ...retry });
      const culled = await cullOrphanedSteward(sliceId, existing.branch, error, ts, deps);
      if (culled) actions.push(culled);
      // Only bother the operator once auto-recovery is out of budget — within
      // budget the loop re-dispatches this slice itself (#211), so a judgement
      // request here would escalate prematurely and defeat bounded recovery. The
      // failure is still logged + counted below regardless.
      if (recoveryBudgetExhausted(state, sliceId)) {
        notifications.push({
          slice: existing, sliceId,
          requestKey: "hatchery-failure:" + sliceId + ":launch-throw:" + hashText(error).slice(0, 12),
          reason: "hatchery_dispatch_failed",
          detail: "Hatchery dispatch launch threw for " + actionCommandLine(action) + ".\n\nError:\n" + error
            + "\n\nThe loop auto-recovered this class " + DISPATCH_RECOVERY_LIMIT + " times and it still failed, so you are"
            + " being notified — but the loop KEEPS re-dispatching it with exponential backoff (#460), so a transient cause"
            + " self-heals on its own. For a persistent 'branch already exists' / diverged-branch collision, legate.unwedge"
            + " + a Brood teardown of the orphan branch/worktree (#155) clears it; otherwise legate.error for worker-side recovery.",
        });
      }
    }
    failures.push({ slice_id: sliceId, command: actionCommandLine(action), error });
    deps.emit({
      schema_version: 1,
      ts,
      processor: deps.meta.processor_name,
      paired_legate: deps.meta.paired_legate,
      kind: "dispatch_failure",
      slice_id: sliceId,
      command: actionCommandLine(action),
      error,
    });
    deps.log("[" + ts + "] dispatch failed " + sliceId + ": " + error);
  }
  return { actions, failures, mutated: true, notifications };
}

// Bounded auto-recovery (#211): re-dispatch a slice that escalated for a
// recoverable class (`hatchery_dispatch_failed`) by reusing the EXACT fresh-launch
// path. launchDispatch overwrites the escalated slice with a clean hatchery-pending
// slice and fires a new codex spawn, so the recovered slice flows back through the
// normal completion poll. #216 already removed any orphan branch/worktree on the
// failed-spawn rollback, so the re-dispatch is collision-free; teardown stays
// Brood's exact-path job (#155), never a worktree prune here. The retry counter is
// persisted (and folded via retry.counted) BEFORE re-launching so a crash
// mid-recovery can't reset the budget and loop forever; the budget itself is
// enforced upstream by recoverableEscalations (pure/slice.ts).
export async function recoverDispatch(
  state: any,
  ts: string,
  item: any,
  sliceId: string,
  attempt: number,
  deps: DispatchIoDeps,
): Promise<DispatchOutcome> {
  if (!state.transient_retry_counts || typeof state.transient_retry_counts !== "object") {
    state.transient_retry_counts = {};
  }
  const key = recoveryAttemptKey(sliceId);
  state.transient_retry_counts[key] = attempt;
  deps.emitTransition({ type: "retry.counted", key, count: attempt });
  deps.emitTransition({
    type: "slice.recovery.dispatched", sliceId, branch: dispatchBranch(item), ...dispatchActionKeyFields(item),
  });
  deps.log("[" + ts + "] auto-recovery re-dispatch " + sliceId + " (attempt " + attempt + ")");

  const out = await launchDispatch(state, ts, item, sliceId, deps);

  // launchDispatch records a "dispatch" action + a generic note; re-tag it so the
  // operator/telemetry see this was an auto-recovery, and surface it on the
  // (currently replay-only) recovery_dispatch action-log path → recovery span.
  for (const a of out.actions) {
    if (a.action === "dispatch") {
      a.action = "dispatch-recovery";
      // No "/limit": recovery retries indefinitely with backoff since #460, and
      // DISPATCH_RECOVERY_LIMIT is only the operator-ping threshold ("7/2" lied).
      a.detail = "auto-recovery attempt " + attempt + ": " + a.detail;
      deps.emit({
        schema_version: 1,
        ts,
        processor: deps.meta.processor_name,
        paired_legate: deps.meta.paired_legate,
        kind: "recovery_dispatch",
        action: "recovery_dispatch",
        slice_id: sliceId,
        detail: a.detail,
      });
    }
  }

  // The slice.recovery.dispatched event above already moved the fold to
  // hatchery-pending (its reducer sets stage), so no compensating
  // slice.stage.changed is needed — a restart mid-recovery rebuilds straight
  // into the completion poll (#255). If launchDispatch's own catch re-escalated
  // (the POST threw), the slice.escalated event left it escalated — correct.
  return out;
}

/**
 * A job failure or elapsed deadline supplies a fallback only if Brood's atomic
 * read finds no result and fences the attempt against a later write.
 */
async function resolveIntegrationCompletion(
  deps: DispatchIoDeps,
  integration: NonNullable<DispatchIoDeps["integration"]>,
  sliceId: string,
  attemptId: string,
  jobId: string,
  deadline: string,
  ts: string,
): Promise<{ job: JobRecord | undefined; outcome: PrIntegrationResult } | undefined> {
  const job: JobRecord | undefined = await deps.getJob(jobId).catch(() => undefined);
  const candidate = parseIntegrationOutcome(job?.integrationOutcome);
  const jobFailed = candidate?.status === "failed";
  const expired = Date.parse(ts) >= Date.parse(deadline);
  const observed = expired || job?.status === "failed" || jobFailed
    ? undefined : await integration.readAttempt(sliceId, attemptId);
  if (observed?.outcome?.status === "succeeded") return { job, outcome: observed.outcome };
  if (observed && !observed.outcome) return undefined;

  const confirmed = await integration.confirmFailure(sliceId, attemptId);
  // Hatchery records the failed outcome before its rollback finishes and only then
  // reports the launch-failure class on the job. Settle once the job is terminal
  // (or gone, or past the deadline) so the class, and its hold, is not lost.
  if (confirmed.outcome?.status === "failed" && !expired && (job?.status === "pending" || job?.status === "running")) {
    return undefined;
  }
  if (confirmed.outcome) return { job, outcome: confirmed.outcome };
  if (!confirmed.fenced) return undefined;
  const jobFailure = jobFailed && (confirmed.spawnId === null || confirmed.spawnId === candidate.spawnId)
    ? candidate : undefined;
  return {
    job,
    outcome: {
      ...jobFailure,
      spawnId: confirmed.spawnId ?? jobFailure?.spawnId ?? null,
      status: "failed",
      failureReason: expired ? "timeout" : jobFailure?.failureReason ?? "persistence",
      completedAt: jobFailure?.completedAt ?? ts,
      diagnostic: expired ? "Steward deadline expired."
        : jobFailure?.diagnostic ?? "Hatchery returned no durable integration outcome.",
    },
  };
}

// Drain pending dispatches into the Steward handoff or existing recovery policy.
// Dispatches persisted before integration tracking retain their job-only path.
export async function completePendingHatcheryDispatches(state: any, ts: string, deps: DispatchIoDeps): Promise<DispatchOutcome> {
  const actions: any[] = [];
  const failures: any[] = [];
  const notifications: DispatchNotification[] = [];
  let mutated = false;
  const slices: Record<string, any> = state?.slices && typeof state.slices === "object" ? state.slices : {};

  const escalate = async (
    slice: any, sliceId: string, errorText: string,
    integrationFailure?: Extract<PrIntegrationResult, { status: "failed" }>,
    agentFailureReason?: AgentFailureReason,
    publicationPreserved = Boolean(integrationFailure?.commit || integrationFailure?.pullRequest),
    failure?: LaunchFailure,
  ) => {
    slice.stage = "escalated";
    // Tag the recoverable class so the loop's bounded auto-recovery (#211) can
    // re-dispatch this slice; survives a restart via rebuildWorkingState.
    slice.escalated_reason = "hatchery_dispatch_failed";
    slice.last_action = ts;
    slice.last_action_note = "NEED: Hatchery dispatch failed: " + errorText;
    // Step 2: the structured class decides the retry. It rides on the folded
    // `slice.escalated` so a restart keeps the hold (no retry storm).
    slice.launch_failure = failure;
    const held = isHeldPolicy(failure?.retry);
    // #460: an `auto` failure schedules this slice's next exponential-backoff
    // window + AIMD-decreases the recovery rate, so the loop keeps re-dispatching
    // indefinitely but ever further apart and without stampeding after a burst.
    // Scheduled before the emit so the escalation carries the next attempt time.
    const retry = held && failure ? {} : recordDispatchRecoveryFailure(state, sliceId, ts, failure);
    if (!integrationFailure || failure) {
      deps.emitTransition({
        type: "slice.escalated", sliceId, reason: "hatchery_dispatch_failed", ...(failure && { failure }), ...retry,
      });
    }
    if (held && failure) {
      // A failure that needs a change is not retried, so it neither schedules a
      // backoff nor slows other slices' recovery (it is not an outage).
      emitLoopSpan({
        name: "legate.dispatch.held", traceKey: sliceId, root: false, error: true,
        attributes: { "march.failure_class": failure.class, "march.retry_policy": failure.retry },
      });
      deps.log("[" + ts + "] dispatch " + sliceId + ": held (" + failure.class + ", " + failure.retry + ") — not retried");
    }
    // The spawn failed before reaching a useful steward; cull the session it may
    // have orphaned in Castra (timeout-ambiguity / crash case the Hatchery's own
    // rollback can't reach) so it does not leak or hold a budget slot.
    // An integration failure culls only its own attempt's session, and only
    // before a commit or PR exists, so a preserved publication stays resumable.
    const attemptId = slice.hatchery?.attempt_id;
    if (!integrationFailure) {
      const culled = await cullOrphanedSteward(sliceId, slice.branch, errorText, ts, deps, undefined, failure);
      if (culled) actions.push(culled);
    } else if (typeof attemptId === "string" && !publicationPreserved) {
      const culled = await cullOrphanedSteward(sliceId, slice.branch, errorText, ts, deps, attemptId, failure);
      if (culled) actions.push(culled);
    }
    const commandLine = actionCommandLine({ command: slice.command, arguments: slice.arguments || [] });
    failures.push({
      slice_id: sliceId, command: commandLine, error: errorText,
      ...(integrationFailure && { failure_reason: integrationFailure.failureReason }),
      ...(agentFailureReason && { agent_failure_reason: agentFailureReason }),
      ...(failure && { failure_class: failure.class, retry_policy: failure.retry }),
    });
    if (held && failure) {
      // Held: tell the operator now, once per distinct failure — there is no
      // retry budget to wait out.
      notifications.push({
        slice, sliceId,
        requestKey: "hatchery-held:" + sliceId + ":" + failure.class + ":"
          + hashText(JSON.stringify(failure.evidence ?? {})).slice(0, 12),
        reason: "hatchery_dispatch_failed",
        detail: "Hatchery dispatch for " + commandLine + " failed (" + failure.class + ") and is held, not retried.\n\n"
          + describeHeldFailure(failure) + "\n\nError:\n" + errorText.trim(),
      });
      mutated = true;
      return;
    }
    // Only escalate to the operator once auto-recovery is out of budget. Within
    // budget the loop re-dispatches this slice itself (#211) on this same tick, so
    // a judgement request here fires before recovery runs and would prompt the
    // operator to intervene prematurely. The failure is still recorded above.
    if (recoveryBudgetExhausted(state, sliceId)) {
      // Stable requestKey so the judgement request fires once per distinct failure.
      notifications.push({
        slice, sliceId,
        requestKey: "hatchery-failure:" + sliceId + ":" + hashText(errorText).slice(0, 12),
        reason: "hatchery_dispatch_failed",
        detail: "Hatchery dispatch for " + commandLine + " failed and was escalated.\n\nError:\n" + errorText.trim()
          + "\n\nThe loop auto-recovered this " + DISPATCH_RECOVERY_LIMIT + " times and it still failed, so you are being"
          + " notified — but the loop KEEPS re-dispatching it with exponential backoff (#460), so a transient cause"
          + " self-heals on its own. A persistent 'branch already exists' / diverged-branch collision needs legate.unwedge"
          + " + a Brood teardown of the orphan branch/worktree (#155); otherwise run legate.error for worker-side recovery.",
      });
    }
    mutated = true;
  };

  for (const [sliceId, slice] of Object.entries(slices)) {
    if (!slice || typeof slice !== "object" || slice.stage !== "hatchery-pending") continue;
    const jobId = slice.hatchery?.job_id;
    // A pending slice always has a job id within a process (launchDispatch sets it
    // synchronously or escalates), and the fold restores it on restart. A missing
    // id here is a defensive skip, not a strand.
    if (typeof jobId !== "string" || jobId.length === 0) continue;
    let job;
    let outcome: PrIntegrationResult | undefined;
    const attemptId = slice.hatchery?.attempt_id;
    const deadline = slice.hatchery?.steward_deadline;
    if (deps.integration && typeof attemptId === "string" && typeof deadline === "string") {
      try {
        const completion = await resolveIntegrationCompletion(deps, deps.integration, sliceId, attemptId, jobId, deadline, ts);
        if (!completion) continue;
        ({ job, outcome } = completion);
        if (outcome.status === "failed") {
          const observed = outcome;
          const stored = await deps.integration.appendTransition({ type: "slice.integration.failed", sliceId, attemptId, outcome });
          // A retried append returns the event Herald kept from the first write.
          // Its outcome is the recorded one, so escalate with it.
          const storedOutcome = (stored as { type?: unknown; outcome?: unknown } | undefined)?.type === "slice.integration.failed"
            ? parseIntegrationOutcome((stored as { outcome?: unknown }).outcome) : undefined;
          if (storedOutcome?.status === "failed") outcome = storedOutcome;
          emitLoopSpan({
            name: "legate.integration.complete", traceKey: sliceId, root: false, error: true,
            attributes: { "march.failure_reason": outcome.failureReason },
          });
          slice.integration_outcome = outcome;
          // The cleanup decision keeps the newest observation: a commit or PR
          // seen after the first stored failure still protects its checkout.
          const failure = failureOfJob(job, outcome);
          // An open-PR collision is adopted from the fold, never re-spawned.
          if (failure?.retry === "adopt") {
            const adopted = await adoptOpenPrOnCollision(state, ts, sliceId, "", deps, failure);
            if (adopted) {
              actions.push(adopted);
              mutated = true;
              continue;
            }
          }
          await escalate(
            slice, sliceId, outcome.failureReason + ": " + outcome.diagnostic, outcome, job?.error?.agentFailureReason,
            Boolean(outcome.commit || outcome.pullRequest || observed.commit || observed.pullRequest),
            failure,
          );
          continue;
        }
        await deps.integration.appendTransition({
          type: "slice.stage.changed", sliceId, stage: "implementing", attemptId,
          spawnId: outcome.spawnId, branch: outcome.branch ?? outcome.commit?.branch,
          worktreePath: outcome.worktreePath ?? job?.result?.managerSession?.worktreePath,
          sessionId: outcome.stewardSessionId ?? job?.result?.managerSession?.sessionId,
        });
        emitLoopSpan({ name: "legate.integration.complete", traceKey: sliceId, root: false });
        slice.integration_outcome = outcome;
      } catch {
        emitLoopSpan({ name: "legate.integration.complete", traceKey: sliceId, root: false, error: true });
        continue;
      }
    } else {
      try {
        job = await deps.getJob(jobId);
      } catch (err: any) {
        // A network blip is transient — the Hatchery client prefixes those with
        // "Could not reach …" — so wait and re-poll next tick rather than escalating
        // a healthy in-flight spawn. Any other failure is a real lookup failure
        // (e.g. a 404 because a Hatchery restart lost the job, or a persistent
        // non-200); that would otherwise strand the slice in hatchery-pending
        // forever, so escalate it for judgement.
        const message = String(err?.message || "");
        if (message.startsWith("Could not reach")) continue;
        await escalate(slice, sliceId, "Hatchery job lookup failed: " + (message || "unknown error"));
        continue;
      }
      if (job.status !== "succeeded" && job.status !== "failed") {
        // Still pending/running — wait for the next tick.
        continue;
      }
      if (job.status === "failed" || job.result?.error) {
        const errorText = String(job.status === "failed" ? (job.error?.message || "hatchery spawn failed") : job.result.error).trim();
        // #173: a background spawn that failed because the branch already has this
        // slice's open PR is an adopt, not an escalate. The async service model
        // surfaces the collision here (the spawn runs after POST /spawns' 202), so
        // the same forge-truth check that guards the launch path guards this one.
        const failure = job.status === "failed" ? failureOfJob(job) : undefined;
        const adopted = await adoptOpenPrOnCollision(state, ts, sliceId, errorText, deps, failure);
        if (adopted) {
          actions.push(adopted);
          mutated = true;
          continue;
        }
        await escalate(slice, sliceId, errorText, undefined, undefined, undefined, failure);
        continue;
      }
    }
    // Success: hand off to the manager session Hatchery launched.
    const result = job?.result || {};
    const manager = result.managerSession || {};
    const sessionId = outcome?.stewardSessionId ?? manager.sessionId ?? null;
    const artifacts = result.artifacts || {};
    slice.worker_session_id = sessionId;
    slice.worker_title = manager.title || slice.worker_title;
    slice.branch = outcome?.branch || outcome?.commit?.branch || result.branch || manager.branch || slice.branch;
    slice.worktree_path = outcome?.worktreePath ?? manager.worktreePath ?? null;
    slice.stage = "implementing";
    // Stable handoff timestamp so stranded-steward detection measures elapsed time
    // without being reset by later last_action updates.
    slice.implementing_started_at = ts;
    slice.last_action = ts;
    slice.last_action_note = "Hatchery codex spawn completed and handed off to manager";
    slice.hatchery = {
      ...(slice.hatchery || {}),
      spawn_id: outcome?.spawnId ?? result.spawnId,
      backend: result.backend || "codex",
      artifacts_dir: outcome?.artifactsDir || artifacts.dir || null,
      patch_path: artifacts.patchPath || null,
      spawn_output_path: artifacts.spawnOutputPath || null,
      metadata_path: artifacts.metadataPath || null,
    };
    // Carry the steward sessionId on the transition so Herald's fold learns the
    // slice→session link (#210). Without it Herald's PR-discovery gate skips the
    // steward forever, leaving real PRs stranded in an endless nudge loop. A
    // restart's rebuild keeps the link too. Complements the Hatchery push (#213).
    if (!outcome) deps.emitTransition({ type: "slice.stage.changed", sliceId, stage: "implementing", sessionId: sessionId || undefined });
    // Clear any transient retry counters for this slice — it cleanly transitioned
    // to implementing, so prior transient failures no longer matter. The fold has
    // no clear event, so emit a durable retry.counted(0) per cleared key; without
    // it the counter would reappear from sys.retries on a cold start and could
    // wrongly deny recovery to a later re-incarnation of the same slice id (#211).
    if (state.transient_retry_counts && typeof state.transient_retry_counts === "object") {
      // #460: a recovery that cleanly reached `implementing` is a SUCCESS — AIMD
      // increase the recovery rate so a recovered world ramps back up. Detected
      // BEFORE the clear, off this slice's recovery counter.
      const recoveryUsed = state.transient_retry_counts[recoveryAttemptKey(sliceId)];
      if (Number.isFinite(recoveryUsed) && recoveryUsed > 0) increaseDispatchRecoveryRate(state);
      const cleared: string[] = [];
      if (Object.prototype.hasOwnProperty.call(state.transient_retry_counts, sliceId)) cleared.push(sliceId);
      for (const k of Object.keys(state.transient_retry_counts)) {
        if (k.endsWith(":" + sliceId)) cleared.push(k);
      }
      for (const k of cleared) {
        delete state.transient_retry_counts[k];
        deps.emitTransition({ type: "retry.counted", key: k, count: 0 });
      }
    }
    // Clear any dispatch-recovery backoff window — a future re-strand re-probes
    // promptly with a short first backoff (#460).
    clearDispatchRecoveryBackoff(state, sliceId);
    actions.push({
      action: "dispatch-complete",
      sliceId,
      sessionId,
      detail: "Hatchery codex spawn completed for " + actionCommandLine({ command: slice.command, arguments: slice.arguments || [] }),
    });
    mutated = true;
  }
  return { actions, failures, mutated, notifications };
}
