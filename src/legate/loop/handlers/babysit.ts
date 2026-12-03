import { sameThreadFixPr, threadFixCount, threadFixPr } from "../../../herald/thread-fix-budget.js";
import { inlineFixFeedback } from "../pure/thread-fix.js";
import type { HandlerContext, HandlerResult, LoopState, SliceExternalState } from "../state/types.js";
import { emptyHandlerResult } from "../state/types.js";
import { prNumber, workerBySessionId } from "../pure/session.js";
import type { ReviewObservation } from "../../../observe/sense-io.js";
import { hashText } from "../pure/hash.js";
import { approvalSatisfied, changesRequestedSatisfied, eligibleReviewer, resolveMergeRequirements, type MergePolicy } from "../../../herald/profiles/merge-policy.js";
import { awaitingSuccessfulIntegration, mergeBlocker, mergeReadiness, taskTypeForSlice } from "../pure/slice.js";
import { NEEDS_STEERING_LABEL, prNeedsSteering } from "../../../shared/steering.js";
import { parseMs } from "../pure/self-heal.js";
import { emitLoopSpan } from "../../../observability/loop-spans.js";
import {
  activeReviewCap, outstandingReviewCapHolds, REVIEW_ROUNDS_EXHAUSTED,
  type EventBody, type ReviewCapPr, type StewardReviewVerdict, type SystemState,
} from "../../../herald/events.js";
import {
  clearBackoff,
  coolingDown,
  retryAttempts,
  scheduleBackoff,
  setRetryAttempts,
  type RetryDomain,
} from "../pure/self-heal-pacer.js";
import {
  CI_RECOVERY_DOMAIN,
  decideCiFix,
  recordCiFixAttempt,
  resetCiFixRecovery,
} from "../steps/ci-fix.js";
import {
  ciFixMessage,
  commentFixMessage,
  commentsNeedingResponse,
  conflictMessage,
  failedChecksSummary,
  loginRequiredDetail,
  loginResumeMessage,
  reviewFixMessage,
  threadsNeedingResponse,
  workerErrorDetail,
} from "../pure/messages.js";

/**
 * Babysit: the steward watchdog. For every slice with a live worker session it
 * reacts to the worker's status and its PR's state — login-block recovery,
 * worker-error escalation, stranded-steward nudges, PR discovery, conflict /
 * review-thread / CI handling, and post-dispatch re-nudges for parked workers.
 *
 * Two-stage: assess() is PURE. It reads the per-slice PR + recent output that
 * Stage 1 (senseFromHerald) already gathered (the folded inbox surface) plus the
 * cadence counters living on each slice, and emits a flat list of
 * {@link BabysitDecision}s. apply() performs every send / state mutation /
 * judgement request and persists. Decisions are emitted in original tick order;
 * a single slice can yield several (e.g. clear-worker-error + a PR action, or
 * pr-snapshot + a PR action).
 */

// Stranded-steward watchdog: a slice stuck in "implementing" with no PR has
// almost certainly exited mid-workflow. Nudge at 10min, re-nudge every 5min,
// fire a one-time operator alert at 25min — but keep nudging (giving up strands
// the slice).
const STRANDED = { initialNudgeMs: 10 * 60 * 1000, repeatNudgeMs: 5 * 60 * 1000, alertEscalateMs: 25 * 60 * 1000 };

// Post-dispatch stuck-worker watchdog: after sending a /smithy.fix or conflict
// prompt, a worker that parks in waiting/idle gets the message re-delivered at
// 5min, every 5min, escalating after 3 unanswered re-nudges (~15min).
const POST_DISPATCH = { initialNudgeMs: 5 * 60 * 1000, repeatNudgeMs: 5 * 60 * 1000, escalateAfterNudges: 3 };

// Steward-stuck grace (#non-thread-comments): how long after a comment-fix dispatch
// a steward may sit parked (waiting/idle) without pushing before the slice is
// escalated as "steward stuck" — visible in the work-status dashboard + the
// /escalations endpoint. The legate-agent/human path that would otherwise drive a
// parked steward isn't built yet, so surfacing it is the resolution lever.
const STEWARD_STUCK_GRACE_MIN = 5;

// Review-fix safety cap (#224): the most DISTINCT /smithy.fix rounds the loop
// will dispatch for a single review thread. A round = one dispatch that included
// a genuinely new (unseen) comment on that thread. A thread that won't clear
// after this many rounds is a real review dispute or a stuck worker — escalate
// to the operator rather than keep poking the steward.
const REVIEW_FIX_MAX_ROUNDS = 3;

// CI-failure self-heal (#506) is a STEP: babysit coordinates WHEN (a red PR),
// and `steps/ci-fix.ts` owns the action's self-heal policy + accounting (indefinite
// backoff-paced re-dispatch, per-head-SHA attempt keying, notify-once), layered on
// the shared `pure/self-heal-pacer.ts` the relaunch and dispatch-recovery domains
// reuse. See that module for the full rationale; this handler just calls
// decideCiFix / recordCiFixAttempt / resetCiFixRecovery.

// Merge-conflict self-heal (#504). A conflict is never "done" — a resolved one can
// be RE-CREATED the moment another PR merges into the base — so the loop
// re-dispatches the conflict-fix INDEFINITELY rather than escalating once and
// parking the slice. Pacing uses the shared self-heal-pacer (#506) — the same
// building blocks the CI-fix, steward relaunch, and spawn re-dispatch domains use:
// a durable per-slice attempt counter + a warm backoff-window map, with the
// exponential-backoff + per-slice jitter math from `pure/self-heal.ts`. The first
// fix goes out immediately; each still-conflicting re-try waits ever-longer
// (2min → … → 6h plateau). The operator is notified ONCE at
// CONFLICT_NOTIFY_ATTEMPT (visible, not a give-up).
const CONFLICT_RECOVERY_DOMAIN: RetryDomain = {
  retryKey: (sliceId) => "conflict-recovery:" + sliceId,
  backoffField: "conflict_recovery_backoff_until",
};
const CONFLICT_NOTIFY_ATTEMPT = 3;

// A Steward publishes in two prompted phases. Hatchery's handoff prompt runs the
// `march-steward:steward-review` skill, which ends in a typed verdict
// (`march steward report review`, folded as `stewardReview`). Babysit answers a
// verdict that approves the change with {@link publishMessage}, which runs the
// `march-steward:steward-pr` skill; that ends in `march steward report published`
// (folded as `stewardPublished`). Each prompt states its contract in full, so a
// Steward whose skill failed to load can still finish.

/** The review verdicts that let the Steward open the pull request. */
export const PUBLISHABLE_VERDICTS: ReadonlySet<StewardReviewVerdict> = new Set(["passed", "unavailable", "steering"]);

const STEERING_LINE = "Your verdict is steering: open the pull request as a draft, add the " + NEEDS_STEERING_LABEL
  + " label, and list the open questions under '## Steering required' in the description.";

/** The second-phase prompt: sent once per recorded review verdict. */
export function publishMessage(verdict: StewardReviewVerdict): string {
  return [
    "[STEWARD-PUBLISH] Your review verdict (" + verdict + ") is recorded. Open the pull request for this slice now.",
    "Use the march-steward:steward-pr skill. If the skill does not load, do this:",
    "1. Commit the reviewed change on this branch and push the branch.",
    "2. Open the pull request. Title it '<verb>: <goal>', the verb being the Smithy command without its",
    "   'smithy.' prefix. Describe in prose what the change does and why.",
    "3. Run 'march steward report published' in this checkout.",
    ...(verdict === "steering" ? [STEERING_LINE] : []),
    "",
    "End your turn only after the report succeeds, with 'PR: <url>' on the final line, or escalate with",
    "'NEED: <summary> -- <next action>'.",
  ].join("\n");
}

/** Stranded in the first phase: handed off, parked, and no verdict reported. */
export const STRANDED_REVIEW_MESSAGE = [
  "[STRANDED-STEWARD-NUDGE] The deterministic loop has no review verdict for this slice yet.",
  "Finish the march-steward:steward-review skill where you left off: review the applied change, run the",
  "smallest meaningful verification, correct what you can, then report the verdict:",
  "  march steward report review --verdict <passed|unavailable|failed|steering>",
  "The loop asks you to open the pull request once it has the verdict.",
  "",
  "End your turn only after the report succeeds, with 'REVIEW: <verdict>' on the final line, or escalate",
  "with 'NEED: <summary> -- <next action>'.",
].join("\n");

/** Stranded in the second phase: the publish prompt was sent and no PR followed. */
export function strandedPublishMessage(verdict: StewardReviewVerdict): string {
  return [
    "[STRANDED-STEWARD-NUDGE] Your review verdict is recorded, but the deterministic loop sees no pull",
    "request for this slice yet. Finish the march-steward:steward-pr skill where you left off:",
    "- If the reviewed change is not committed: commit it.",
    "- If the branch is not pushed: 'git push -u origin <branch>'.",
    "- If no pull request is open: 'gh pr create', titled '<verb>: <goal>' with a prose description.",
    "- Then run 'march steward report published' in this checkout.",
    ...(verdict === "steering" ? [STEERING_LINE] : []),
    "",
    "Hatchery dispatches have no tracking issue. If a repo-local PR skill gates on finding a linked",
    "issue, skip the issue search and open the pull request without an issue link.",
    "",
    "End your turn only after 'march steward report published' succeeds, with 'PR: <url>' on the final",
    "line, or escalate with 'NEED: <summary> -- <next action>'.",
  ].join("\n");
}

const TERMINAL_RESET_STAGES = ["pr-in-fix", "pr-resolving-conflicts", "pr-rebasing", "pr-in-rerun", "implementing"];

/** A judgement request to fire via {@link BabysitDeps.requestJudgement}. */
export interface JudgementInput {
  ts: string;
  slice: any;
  requestKey: string;
  sliceId: string;
  sessionId: string | null;
  pr?: any;
  prNumber?: any;
  reason: string;
  detail: string;
}

/** Side-effect seams (Castra send + the legate-judgement emitter from events). */
export interface BabysitDeps {
  recordReviewCapHold?: (sliceId: string, target: ReviewCapPr) => Promise<void>;
  /** Send a prompt to a worker session; rejects on transport failure. */
  /**
   * Send a prompt to a steward. `traceKey` (the slice id) forwards as the Castra
   * span-correlation header so the babysit `/smithy.fix` castra.send nests under
   * the slice's trace instead of orphaning a root (#234).
   */
  sendMessage: (sessionId: string, message: string, traceKey?: string) => Promise<void>;
  /** Append + doorbell a judgement request; resolves to the event, or null if deduped. */
  requestJudgement: (input: JudgementInput) => Promise<any | null>;
  /**
   * Squash-merge a gated PR (`gh pr merge --squash --match-head-commit`). Optional
   * so handlers/tests that never auto-merge can omit it; a `pr-auto-merge` decision
   * with no `mergePr` seam escalates to the operator instead of merging.
   */
  mergePr?: (input: { prNumber: number | string; headSha: string; repoPath?: string; sliceId?: string }) => Promise<{
    merged: boolean;
    mergeSha?: string;
    error?: string;
  }>;
  /**
   * React to a PR conversation comment (the :eyes: acknowledgement the legate
   * posts when it dispatches a comment-fix). Optional + best-effort: the persisted
   * comment-id set is the authoritative dedup, so a missing seam or a failed
   * reaction never blocks the fix. See the `comment-fix` apply case.
   */
  reactToComment?: (input: { commentId: string | number; content: string; repoPath?: string; sliceId?: string }) => Promise<void>;
}

export type BabysitDecision =
  | { kind: "review-cap-hold"; sliceId: string; target: ReviewCapPr }
  | { kind: "login-block"; sliceId: string; sessionId: string; outputHash: string; requestKey: string; detail: string }
  | { kind: "login-resume-unverifiable"; sliceId: string; sessionId: string; requestKey: string; detail: string }
  | { kind: "login-resume-send"; sliceId: string; sessionId: string; key: string; message: string }
  | { kind: "worker-error"; sliceId: string; sessionId: string; requestKey: string; detail: string }
  | { kind: "clear-worker-error"; sliceId: string }
  | { kind: "steward-nudge"; sliceId: string; sessionId: string; nudge: boolean; alert: boolean; nextCount: number; detail: string; alertRequestKey: string; alertDetail: string; message: string }
  | { kind: "steward-publish"; sliceId: string; sessionId: string; verdict: StewardReviewVerdict; reviewAt: string; key: string; message: string }
  | { kind: "steward-review-failed"; sliceId: string; sessionId: string; reviewAt: string; requestKey: string; detail: string }
  | { kind: "steward-review-cleared"; sliceId: string; sessionId: string; verdict: StewardReviewVerdict }
  | { kind: "query-failed"; sliceId: string; sessionId: string; requestKey: string; detail: string; prNumber?: any }
  | { kind: "pr-snapshot"; sliceId: string; pr: any }
  | { kind: "discover-pr"; sliceId: string; sessionId: string; pr: any }
  | { kind: "unknown-pr-state"; sliceId: string; sessionId: string; pr: any; requestKey: string; detail: string }
  | { kind: "conflict-fix"; sliceId: string; sessionId: string; pr: any; key: string; message: string; attempt: number; notify: boolean }
  | { kind: "post-dispatch-nudge"; sliceId: string; sessionId: string; pr: any; key: string; count: number; message: string; detail: string }
  | { kind: "nudge-exhausted"; sliceId: string; sessionId: string; pr: any; requestKey: string; reason: string; detail: string }
  | { kind: "review-fix"; sliceId: string; sessionId: string; pr: any; key: string; message: string; detail: string; threadIds: string[]; commentIds: string[] }
  | { kind: "review-fix-exhausted"; sliceId: string; sessionId: string; pr: any; requestKey: string; reason: string; detail: string; commentIds: string[] }
  | { kind: "comment-fix"; sliceId: string; sessionId: string; pr: any; key: string; message: string; detail: string; commentIds: string[] }
  | { kind: "steward-stuck"; sliceId: string; sessionId: string; pr: any; requestKey: string; reason: string; detail: string }
  | { kind: "steward-unstuck"; sliceId: string; sessionId: string; pr: any }
  | { kind: "steward-awaiting-input"; sliceId: string; sessionId: string; detail: string }
  | { kind: "steward-awaiting-clear"; sliceId: string; sessionId: string; cause?: "verdict" }
  | { kind: "ci-fix"; sliceId: string; sessionId: string; pr: any; key: string; message: string; detail: string; attempt: number; notify: boolean }
  | { kind: "pr-open-clear"; sliceId: string; sessionId: string; pr: any }
  | { kind: "review-record-retry"; sliceId: string; sessionId: string; pr: any }
  | { kind: "pr-auto-merge"; sliceId: string; sessionId: string; pr: any; key: string }
  | { kind: "pr-steering-hold"; sliceId: string; sessionId: string; pr: any; key: string };

// ---- pure helpers ---------------------------------------------------------

function actionKey(action: string, pr: any, extra = ""): string {
  return [action, pr?.number || "", pr?.state || "", pr?.mergeable || "", pr?.checks || "", pr?.head_branch || "", extra].join(":");
}

function workerErrorRequestKey(sessionId: string, slice: any, recent: any): string {
  const stage = slice.stage || "unknown";
  const pr = prNumber(slice) || "none";
  return `worker-error:${sessionId}:${stage}:${pr}:${hashText(recent.output || recent.error || "")}`;
}

function hasClaudeLoginBlock(output: any): boolean {
  const text = String(output || "");
  return text.includes("Please run /login") || text.includes("API Error: 401 Invalid authentication credentials");
}

/** A concise detail for a steward-awaiting-input escalation, from the steward's
 *  self-reported summary (so the operator sees what it's asking). */
function awaitingInputDetail(summary: any): string {
  const s = String(summary || "").trim();
  const base = "Steward is parked awaiting your response";
  return s ? `${base}: ${s}` : `${base}. Attach to the session to see the prompt.`;
}

/** The operator-facing detail for a `failed` review verdict: what the Steward
 *  said, where the uncommitted change is, and how the hold is released. */
function reviewFailedDetail(summary: unknown, worktreePath: unknown): string {
  const said = String(summary || "").trim();
  return "The Steward reviewed the applied change and reported a problem it could not correct"
    + (said ? ": " + said : ".")
    + " The change is applied in " + (worktreePath || "the Steward's checkout") + " and is not committed."
    + " Correct it with the Steward in its session; once it reports a new verdict the loop continues by itself.";
}

function alreadyDispatched(slice: any, key: string): boolean {
  return slice.last_processor_action_key === key;
}

/**
 * Every review-comment id on a thread, as strings (#224). Falls back to the
 * thread id — which IS the first comment's databaseId — when sense-io did not
 * carry the per-comment list (older snapshots / hand-built test fixtures), so a
 * thread always contributes at least one id.
 */
export function threadCommentIds(thread: any): string[] {
  const raw = Array.isArray(thread?.comment_ids) ? thread.comment_ids : [];
  const ids = raw.map((id: any) => String(id)).filter((id: string) => id.length > 0 && id !== "null" && id !== "undefined");
  if (ids.length > 0) return ids;
  const fallback = thread?.id;
  return fallback != null && String(fallback).length > 0 ? [String(fallback)] : [];
}

/** Distinct review-comment ids across a set of threads. */
function commentIdsAcross(threads: any[]): string[] {
  const ids = new Set<string>();
  for (const thread of threads) for (const id of threadCommentIds(thread)) ids.add(id);
  return [...ids];
}

function minutesSince(ts: string, since: string | undefined): number {
  return Math.round((Date.parse(ts) - Date.parse(since || ts)) / 60000);
}

/** Pure stranded-steward cadence: whether to nudge / alert this tick. */
/**
 * Is a recorded review verdict still waiting for the loop to act on it? True
 * from the moment the verdict folds until the publish prompt for it goes out,
 * and for as long as a failed verdict holds the slice. In that window the
 * Steward's last reply is the one that reported the verdict, so the self-report
 * hook's reading of how that reply was worded ("waiting for the publish
 * request") must not escalate the slice as awaiting input and hide the typed
 * result. Once the publish prompt is out, an `awaiting_input` report is honored
 * again: that is the Steward failing to publish.
 */
function reviewVerdictPending(slice: any, ext: SliceExternalState): boolean {
  const review = ext.stewardReview;
  if (!review || slice.pr || ext.stewardPublished) return false;
  const held = slice.stage === "escalated" && slice.escalated_reason === "steward_review_failed";
  // A slice latched as awaiting input before the verdict arrived is `escalated`
  // too. Without a pull request it can only have come from `implementing`.
  const latched = slice.stage === "escalated" && slice.escalated_reason === "steward_awaiting_input";
  const stage = latched ? slice.pre_awaiting_stage ?? "implementing" : slice.stage;
  if (stage !== "implementing" && !held) return false;
  if (held || review.verdict === "failed") return true;
  return PUBLISHABLE_VERDICTS.has(review.verdict) && slice.steward_publish_review_at !== review.at;
}

function strandedNudge(slice: any, sessionId: string, ts: string, phaseStartedAt?: string): { nudge: boolean; alert: boolean; nextCount: number } | null {
  if (slice.stage !== "implementing" || !sessionId) return null;
  // `phaseStartedAt` is when the publish prompt went out: the second phase gets
  // its own window instead of inheriting the time the review took.
  const startedAt = Date.parse(phaseStartedAt || slice.implementing_started_at || slice.last_action || "");
  const nowMs = Date.parse(ts);
  if (!Number.isFinite(startedAt) || !Number.isFinite(nowMs)) return null;
  const elapsed = nowMs - startedAt;
  if (elapsed < STRANDED.initialNudgeMs) return null;
  const nudgedAt = Date.parse(slice.steward_nudge_sent_at || "");
  if (!Number.isFinite(nudgedAt)) return { nudge: true, alert: false, nextCount: 1 };
  const alert = elapsed >= STRANDED.alertEscalateMs && !slice.steward_stranded_escalated_at;
  if (nowMs - nudgedAt < STRANDED.repeatNudgeMs) {
    return alert ? { nudge: false, alert: true, nextCount: slice.steward_nudge_count || 1 } : null;
  }
  return { nudge: true, alert, nextCount: (slice.steward_nudge_count || 1) + 1 };
}

/** Pure post-dispatch cadence: re-nudge a parked worker, or signal escalation. */
function postDispatchNudge(slice: any, workerStatus: string, ts: string, key: string): { nudge: boolean; escalate: boolean; count: number } {
  const none = { nudge: false, escalate: false, count: 0 };
  if (workerStatus !== "waiting" && workerStatus !== "idle") return none;
  const lastDispatchAt = Date.parse(slice.last_processor_action_at || "");
  const nowMs = Date.parse(ts);
  if (!Number.isFinite(lastDispatchAt) || !Number.isFinite(nowMs)) return none;
  // A new dispatch (different action key) invalidates the prior nudge count.
  const reset = slice.post_dispatch_nudge_for_key !== key;
  const count = reset ? 0 : slice.post_dispatch_nudge_count || 0;
  const sentAt = reset ? NaN : Date.parse(slice.post_dispatch_nudge_sent_at || "");
  if (nowMs - lastDispatchAt < POST_DISPATCH.initialNudgeMs) return { nudge: false, escalate: false, count };
  if (count >= POST_DISPATCH.escalateAfterNudges) return { nudge: false, escalate: true, count };
  if (Number.isFinite(sentAt) && nowMs - sentAt < POST_DISPATCH.repeatNudgeMs) return { nudge: false, escalate: false, count };
  return { nudge: true, escalate: false, count: count + 1 };
}

// ---- assess ---------------------------------------------------------------

export function reviewCapBlocks(cap: ReturnType<typeof activeReviewCap>, policy: MergePolicy | undefined, verb: string | undefined): boolean {
  if (!cap) return false;
  if (cap.escalationSeq !== undefined) return true;
  const threshold = resolveMergeRequirements(policy, verb).maxChangeRequestRounds;
  return threshold !== undefined && cap.peak >= threshold && cap.peak > (cap.acknowledgedPeak ?? 0);
}

/**
 * Every PR key that no profile may land automatically this tick: an active cap
 * that blocks under its profile's policy, or an outstanding hold on any slice
 * (including one that no longer tracks the PR). A dependency update or a second
 * profile can see the same PR, so the set spans all profiles.
 */
export function blockedReviewCapKeys(
  byProfile: Record<string, SystemState | undefined>,
  profiles: readonly { profile: string; mergePolicy?: MergePolicy }[],
): Set<string> {
  const blocked = new Set<string>();
  for (const { profile, mergePolicy } of profiles) {
    const sys = byProfile[profile];
    if (!sys) continue;
    for (const [sliceId, slice] of Object.entries(sys.slices)) {
      const cap = activeReviewCap(sys, slice);
      if (cap && reviewCapBlocks(cap, mergePolicy, taskTypeForSlice(sliceId, slice))) blocked.add(cap.key);
      for (const key of outstandingReviewCapHolds(slice)) blocked.add(key);
    }
  }
  return blocked;
}

export function assess(state: LoopState): BabysitDecision[] {
  const out: BabysitDecision[] = [];
  const workers = workerBySessionId(state.sessions, state.workerGroup);

  for (const [sliceId, slice] of Object.entries(state.slices) as [string, any][]) {
    if (!slice || typeof slice !== "object") continue;
    const ext = state.perSlice[sliceId] || {};
    const cap = ext.reviewCap;
    if (reviewCapBlocks(cap, state.mergePolicy, taskTypeForSlice(sliceId, slice))) {
      if (cap && cap.escalationSeq === undefined) {
        out.push({ kind: "review-cap-hold", sliceId, target: { repository: cap.repository, prNumber: cap.prNumber } });
      }
      continue;
    }
    if (cap && state.blockedReviewCapPrs?.has(cap.key)) continue;
    if (awaitingSuccessfulIntegration(slice) || slice.resume_pending === "selected") continue;
    const sessionId = String(slice.worker_session_id || "");
    const worker = workers.get(sessionId);
    if (!worker && ext.reviewCap?.acknowledgedPeak !== undefined &&
        (slice.stage === "implementing" || String(slice.stage).startsWith("pr-")) && !slice.steward_stuck_at &&
        !slice.steward_awaiting_input_at && !slice.login_blocked_at &&
        // The cap hold skipped the latch, so honor a current awaiting-input report here.
        !(ext.stewardReport?.status === "awaiting_input" && !reviewVerdictPending(slice, ext))) {
      const decisions: BabysitDecision[] = [];
      evaluatePr(state, sliceId, { ...slice, pr: ext.pr }, sessionId, "idle", ext, decisions);
      out.push(...decisions.filter((decision) => decision.kind === "pr-auto-merge" || decision.kind === "pr-snapshot"));
      continue;
    }
    if (!sessionId) continue;
    if (!worker) {
      // A review verdict is a fact about the work, so the failed-review hold is
      // raised and released whether or not the Steward that reported it is
      // still there. Relaunch does not re-attach a Steward to a failed review
      // or to an escalated slice, so without this a failed slice would sit in
      // `implementing` with nothing acting on it, and a hold corrected in the
      // preserved checkout (a newer verdict) would never be released.
      const review = ext.stewardReview;
      // The same precedence the live path applies: a verdict the loop has not
      // acted on outranks an awaiting-input latch. Without a session nothing
      // else clears it, and relaunch leaves an escalated slice alone, so the
      // verdict would never be published. Cleared here, the slice is
      // `implementing` again and the branches below, or relaunch, take it.
      if (slice.steward_awaiting_input_at && reviewVerdictPending(slice, ext)) {
        out.push({ kind: "steward-awaiting-clear", sliceId, sessionId, cause: "verdict" });
        continue;
      }
      const reviewHeld = slice.stage === "escalated" && slice.escalated_reason === "steward_review_failed";
      if (review && !slice.pr && !ext.stewardPublished && (slice.stage === "implementing" || reviewHeld) &&
          slice.steward_review_escalated_for !== review.at) {
        if (review.verdict === "failed") {
          out.push({
            kind: "steward-review-failed",
            sliceId,
            sessionId,
            reviewAt: review.at,
            requestKey: "steward-review-failed:" + sliceId + ":" + review.at,
            detail: reviewFailedDetail(review.summary, slice.worktree_path),
          });
        } else if (reviewHeld) {
          // Back to `implementing`; relaunch re-attaches a Steward to publish.
          out.push({ kind: "steward-review-cleared", sliceId, sessionId, verdict: review.verdict });
        }
      }
      continue;
    }
    const workerStatus = worker.status || "other";
    const recent = ext.recentOutput || { output: "" };

    // 1. Login block.
    if (hasClaudeLoginBlock(recent.output)) {
      const outputHash = hashText(recent.output || recent.error || "");
      out.push({
        kind: "login-block",
        sliceId,
        sessionId,
        outputHash,
        requestKey: `login-required:${sessionId}:${outputHash}`,
        detail: loginRequiredDetail({ sliceId, slice, sessionId, recent }),
      });
      continue;
    }

    // 2. Login-blocked → maybe resume (output is no longer blocked here).
    if (slice.login_blocked_at || slice.login_blocked_session_id || slice.login_blocked_reason) {
      if (recent.error) {
        out.push({
          kind: "login-resume-unverifiable",
          sliceId,
          sessionId,
          requestKey: `login-refresh-unknown:${sessionId}:${hashText(recent.error)}`,
          detail: `Could not read worker output to verify login refresh for ${sliceId}: ${recent.error}`,
        });
        continue;
      }
      const key = ["login-resume", sessionId, slice.stage || "", prNumber(slice) || "", slice.login_blocked_at || ""].join(":");
      if (!alreadyDispatched(slice, key)) {
        out.push({ kind: "login-resume-send", sliceId, sessionId, key, message: loginResumeMessage(sliceId, slice) });
      }
      continue;
    }

    // 3. Worker error. (A `stopped` worker falls through as "other": it can't
    // receive a message, so castra-recover restarts it and relaunch replaces it
    // once that budget is spent, #587 — babysit takes no action on it.)
    if (workerStatus === "error") {
      // A worker Castra is still auto-recovering (within its restart budget) is
      // marked `recovery_pending` by the castra-recover handler, which runs just
      // before babysit. Defer the worker-error escalation until that budget is
      // exhausted (the marker clears) so a slow restart / missed picker doesn't
      // cry wolf on the first recovery attempt.
      if (worker.recovery_pending) continue;
      out.push({
        kind: "worker-error",
        sliceId,
        sessionId,
        requestKey: workerErrorRequestKey(sessionId, slice, recent),
        detail: workerErrorDetail({ sliceId, slice, worker, sessionId, recent }),
      });
      continue;
    }

    // 4. Clear a stale worker-error marker (bookkeeping; not terminal).
    if (slice.worker_error_last_seen_at) out.push({ kind: "clear-worker-error", sliceId });

    // 4.5 Steward awaiting-user-response escalation (#steward-self-report). The
    // signal is the steward's own SELF-REPORT folded from Herald (its hook pushes
    // `status: awaiting_input` when it parks on a prompt) — NOT a scrape of the
    // (stale, transcript-only) session output. Escalate so it shows on the
    // work-status dashboard (escalated_by_reason{steward_awaiting_input}) +
    // /escalations; latched, and cleared once the steward reports a non-awaiting
    // state (its hook fires again) or resumes running.
    const report = ext.stewardReport;
    // A review verdict the loop has not acted on yet outranks the hook's reading
    // of the reply that reported it (see reviewVerdictPending).
    const awaitingNow = report?.status === "awaiting_input" && !reviewVerdictPending(slice, ext);
    if (slice.steward_awaiting_input_at) {
      if (workerStatus === "running" || !awaitingNow) {
        out.push({ kind: "steward-awaiting-clear", sliceId, sessionId });
        // fall through — steward resumed; resume normal handling below.
      } else {
        continue; // still awaiting — hold the escalation, take no other action.
      }
    } else if (awaitingNow && workerStatus !== "running") {
      // The hook reports when a turn ends, so while the Steward runs, the report
      // in the fold is the previous turn's: the reply that came before the
      // publish prompt, or before an operator's answer. Raising the latch from it
      // would escalate a working Steward, and the running check above would then
      // clear and re-raise it tick after tick. The same report still escalates
      // once the Steward parks with it.
      out.push({ kind: "steward-awaiting-input", sliceId, sessionId, detail: awaitingInputDetail(report?.summary) });
      continue;
    }

    // 5. Running workers are healthy — nothing to do.
    if (workerStatus === "running") continue;

    // 6. PR logic.
    evaluatePr(state, sliceId, slice, sessionId, workerStatus, ext, out);
  }
  return out;
}

function evaluatePr(
  state: LoopState,
  sliceId: string,
  slice: any,
  sessionId: string,
  workerStatus: string,
  ext: SliceExternalState,
  out: BabysitDecision[],
): void {
  const ts = state.ts;
  let pr: any = null;
  let discovered = false;

  if (!slice.pr && slice.stage === "implementing" && (workerStatus === "waiting" || workerStatus === "idle")) {
    const cand = ext.pr;
    if (cand && !cand.skipped && !cand.error && cand.number) {
      pr = cand;
      discovered = true;
      out.push({ kind: "discover-pr", sliceId, sessionId, pr });
    }
  }

  if (!pr) {
    if (!slice.pr) {
      const review = ext.stewardReview;
      const published = ext.stewardPublished;
      // A slice held for a failed review is released by the Steward's next
      // verdict: an operator corrected it in the session and it reviewed again.
      const reviewHeld = slice.stage === "escalated" && slice.escalated_reason === "steward_review_failed";
      // evaluatePr runs only for a worker that is not running, so the Steward
      // has ended the turn that reported this verdict.
      if (review && !published && (slice.stage === "implementing" || reviewHeld)) {
        if (review.verdict === "failed") {
          // Once per review: the hold has no retry, so a human corrects it.
          if (slice.steward_review_escalated_for !== review.at) {
            out.push({
              kind: "steward-review-failed",
              sliceId,
              sessionId,
              reviewAt: review.at,
              requestKey: "steward-review-failed:" + sliceId + ":" + review.at,
              detail: reviewFailedDetail(review.summary, slice.worktree_path),
            });
          }
          return;
        }
        if (reviewHeld) {
          if (slice.steward_review_escalated_for !== review.at) {
            out.push({ kind: "steward-review-cleared", sliceId, sessionId, verdict: review.verdict });
          }
          return; // the publish prompt goes out next tick, from `implementing`
        }
        // One prompt per review. `steward_publish_review_at` outlives a later
        // `mark` (a login resume), which the action key alone would not.
        const key = "steward-publish:" + review.at;
        if (PUBLISHABLE_VERDICTS.has(review.verdict) &&
            slice.steward_publish_review_at !== review.at && !alreadyDispatched(slice, key)) {
          // A stopped or starting session cannot take the prompt. castra-recover
          // restarts it (relaunch replaces it once that budget is spent) and the
          // prompt goes out on the tick that finds it parked.
          if (workerStatus !== "waiting" && workerStatus !== "idle") return;
          out.push({
            kind: "steward-publish",
            sliceId,
            sessionId,
            verdict: review.verdict,
            reviewAt: review.at,
            key,
            message: publishMessage(review.verdict),
          });
          return;
        }
      }
      // Stranded-steward watchdog, by phase.
      if (published) {
        // The Steward did its part; Herald's observer adopts the reported PR by
        // number. Nothing to send. Alert once if it never shows up.
        const reportedAt = Date.parse(published.at);
        const nowMs = Date.parse(ts);
        if (slice.stage === "implementing" && !slice.steward_stranded_escalated_at &&
            Number.isFinite(reportedAt) && Number.isFinite(nowMs) && nowMs - reportedAt >= STRANDED.alertEscalateMs) {
          out.push({
            kind: "steward-nudge",
            sliceId,
            sessionId,
            nudge: false,
            alert: true,
            nextCount: slice.steward_nudge_count || 0,
            detail: "reported PR #" + published.prNumber + " is not observed",
            alertRequestKey: actionKey("steward-stranded", { number: published.prNumber }, "published"),
            alertDetail: "The Steward reported opening PR #" + published.prNumber + " (" + published.url + ") " + minutesSince(ts, published.at) + "min ago, but Herald has not observed an open PR for this slice. Check that the PR exists and that its head branch is " + published.headBranch + ".",
            message: "",
          });
        }
        return;
      }
      const publishPhase = !!review && slice.steward_publish_review_at === review.at;
      const sd = strandedNudge(slice, sessionId, ts, publishPhase ? slice.steward_publish_sent_at : undefined);
      if (sd && (sd.nudge || sd.alert)) {
        const since = publishPhase ? slice.steward_publish_sent_at : slice.implementing_started_at;
        out.push({
          kind: "steward-nudge",
          sliceId,
          sessionId,
          nudge: sd.nudge,
          alert: sd.alert,
          nextCount: sd.nextCount,
          detail: "sent stranded-steward nudge (count " + sd.nextCount + ") — "
            + (publishPhase ? "asked to open the PR " : "implementing for ") + minutesSince(ts, since) + "min "
            + (publishPhase ? "ago with no PR" : "with no review verdict"),
          alertRequestKey: actionKey("steward-stranded", { number: 0 }, publishPhase ? "alert-publish" : "alert"),
          alertDetail: publishPhase
            ? "The Steward was asked to open the pull request >" + STRANDED.alertEscalateMs / 60000 + "min ago and none is observed. The watchdog is still re-nudging every 5 min; operator can manually inspect the worktree at " + (slice.worktree_path || "(unknown)") + " and open the PR (then run 'march steward report published' there) if the steward is genuinely stuck."
            : "Slice has been in 'implementing' for >" + STRANDED.alertEscalateMs / 60000 + "min with no review verdict from the Steward. The watchdog is still re-nudging every 5 min; operator can manually inspect the worktree at " + (slice.worktree_path || "(unknown)") + " if the steward is genuinely stuck.",
          message: publishPhase && review ? strandedPublishMessage(review.verdict) : STRANDED_REVIEW_MESSAGE,
        });
      }
      return;
    }
    const queried = ext.pr;
    if (!queried || queried.error) {
      if (queried && queried.error) {
        out.push({
          kind: "query-failed",
          sliceId,
          sessionId,
          requestKey: actionKey("query-failed", slice.pr || {}, "query"),
          detail: queried.error,
          prNumber: slice.pr?.number,
        });
      }
      return;
    }
    if (queried.skipped) return;
    pr = queried;
    out.push({ kind: "pr-snapshot", sliceId, pr });
  }

  // Merged/closed PR short-circuit (#224): a merged PR must stop being babysat
  // regardless of thread state — no review-fix, no conflict-fix, no CI poke —
  // so a PR waiting on a default-branch sync can't keep getting prodded. The
  // pr-snapshot above already recorded its terminal state for cleanup to act on.
  if (pr.state === "MERGED" || pr.state === "CLOSED") return;
  if (pr.state !== "OPEN") {
    out.push({ kind: "unknown-pr-state", sliceId, sessionId, pr, requestKey: actionKey("unknown-pr-state", pr), detail: `state=${pr.state}` });
    return;
  }

  // Steward-stuck latch (#non-thread-comments): once a slice is escalated as
  // "steward stuck", hold the escalation — take no further babysit action — until
  // the steward demonstrably acts: a PUSH (head SHA advanced past the escalation
  // point) is the concrete evidence it responded. This keeps the slice visible and
  // stable on the dashboard instead of being re-poked, without prematurely clearing
  // on an ambiguous status flip; the push clears it (steward-unstuck) and normal
  // handling resumes. (A merge/close still archives it via cleanup regardless.)
  if (slice.steward_stuck_at) {
    const advanced = !!pr.head_sha && !!slice.steward_stuck_head_sha && pr.head_sha !== slice.steward_stuck_head_sha;
    if (advanced) {
      out.push({ kind: "steward-unstuck", sliceId, sessionId, pr });
      // fall through — the steward pushed, so resume normal babysit handling.
    } else {
      return;
    }
  }

  // A rejected thread-fix delivery record or all-clear reset stays pending
  // until Herald accepts it. Retry it before anything else this tick; automatic
  // thread fixes wait for it. An all-clear this tick records the reset itself.
  if (slice.review_fix_unrecorded?.length ||
      (slice.review_fix_reset_pending && sameThreadFixPr(slice.review_fix_reset_pending, threadFixPr(pr)))) {
    out.push({ kind: "review-record-retry", sliceId, sessionId, pr });
  }

  // Evaluate threads/stage as the worker would see them post-discovery.
  const evalSlice = discovered ? { ...slice, stage: "pr-open", pr_open_at: ts } : slice;

  if (pr.mergeable === "CONFLICTING") {
    // Self-heal (#504): the FIRST fix goes out immediately; every later
    // still-conflicting tick re-dispatches, gated by exponential backoff + jitter so
    // a parked/slow steward — or a conflict that keeps regenerating as the base moves
    // — is re-poked ever-further apart, never every tick, and forever (no give-up).
    // A conflict is a FRESH episode when the last observed snapshot was definitively
    // non-conflicting (MERGEABLE) — the prior conflict fully cleared, even if the PR
    // then sat on another blocker (CI/review) and so never reached the all-clear
    // reset. Skip the backoff gate so the first fix fires immediately; the dispatch
    // overwrites the durable counter + warm window. "UNKNOWN" (GitHub still
    // recomputing mid-episode) is NOT a clear, so it does not reset. Codex #504.
    const clearedSinceLastConflict = slice.pr?.mergeable === "MERGEABLE";
    const nowMs = parseMs(ts);
    if (!clearedSinceLastConflict && coolingDown(state.raw, CONFLICT_RECOVERY_DOMAIN, sliceId, nowMs)) {
      return; // still cooling down — hold in pr-resolving-conflicts, act next window
    }
    const prev = clearedSinceLastConflict ? 0 : retryAttempts(state.raw, CONFLICT_RECOVERY_DOMAIN, sliceId);
    const attempt = prev + 1;
    out.push({
      kind: "conflict-fix",
      sliceId,
      sessionId,
      pr,
      // Key varies by attempt so `mark`/dedup never suppress a legitimate re-try.
      key: actionKey("conflict-fix", pr, `attempt-${attempt}`),
      message: conflictMessage(slice, pr, state.raw),
      attempt,
      notify: attempt === CONFLICT_NOTIFY_ATTEMPT,
    });
    return;
  }

  const neededThreads = threadsNeedingResponse(evalSlice, pr);
  if (neededThreads.length > 0) {
    // Remember the external comment IDs already dispatched for so a change
    // in thread timestamps alone never re-arms a review fix.
    const seen = new Set<string>((slice.review_fix_seen_comment_ids || []).map((id: any) => String(id)));
    const threadsWithNew = neededThreads.filter((thread: any) => threadCommentIds(thread).some((id) => !seen.has(id)));

    if (threadsWithNew.length === 0) {
      // No unseen comments on any needed thread. Never start a fresh /smithy.fix
      // here — only re-nudge a worker that parked after a review-fix dispatch it
      // never acted on (the genuine stuck-worker case), bounded + escalating.
      if (slice.last_processor_action === "review-fix" && !slice.review_fix_escalated_at) {
        const key = slice.last_processor_action_key || actionKey("review-fix", pr);
        const nd = postDispatchNudge(slice, workerStatus, ts, key);
        if (nd.nudge) {
          out.push({
            kind: "post-dispatch-nudge",
            sliceId,
            sessionId,
            pr,
            key,
            count: nd.count,
            message: reviewFixMessage(pr, neededThreads),
            detail: `re-sent /smithy.fix (nudge ${nd.count}/${POST_DISPATCH.escalateAfterNudges}) — worker ${workerStatus} ${minutesSince(ts, slice.last_processor_action_at)}min after dispatch`,
          });
        } else if (nd.escalate) {
          out.push({
            kind: "nudge-exhausted",
            sliceId,
            sessionId,
            pr,
            requestKey: actionKey("review-nudges-exhausted", pr, key),
            reason: "worker_unresponsive_after_review_fix",
            detail: `Sent ${nd.count} /smithy.fix nudges to PR #${pr.number} worker (session ${sessionId}) and still ${workerStatus} with ${neededThreads.length} thread(s) needing response. Likely parked at a permission prompt or a stuck spinner. Operator should attach and inspect, or close the slice if the worker is unrecoverable.`,
          });
        }
      }
      return;
    }

    // New, unseen comments exist. Bound distinct /smithy.fix rounds per thread
    // (#224): beyond REVIEW_FIX_MAX_ROUNDS, a thread that won't clear is a
    // genuine dispute or a stuck worker — escalate instead of re-dispatching.
    const rounds: Record<string, number> | undefined = slice.review_fix_pr &&
      !sameThreadFixPr(slice.review_fix_pr, threadFixPr(pr)) ? undefined : slice.review_fix_rounds;
    const dispatchable = threadsWithNew.filter((thread: any) => threadFixCount(rounds, String(thread.id)) < REVIEW_FIX_MAX_ROUNDS);
    const exhausted = threadsWithNew.filter((thread: any) => threadFixCount(rounds, String(thread.id)) >= REVIEW_FIX_MAX_ROUNDS);

    if (exhausted.length > 0) {
      out.push({
        kind: "review-fix-exhausted",
        sliceId,
        sessionId,
        pr,
        requestKey: actionKey("review-fix-rounds-exhausted", pr, exhausted.map((thread: any) => String(thread.id)).join(",")),
        reason: "review_fix_rounds_exhausted",
        detail: `PR #${pr.number} has ${exhausted.length} review thread(s) still unresolved after ${REVIEW_FIX_MAX_ROUNDS} /smithy.fix round(s) each. This is likely a genuine review dispute or a stuck worker, not something the loop should keep poking. Operator should review the threads and resolve them, re-instruct the steward, or close the slice.`,
        commentIds: commentIdsAcross(exhausted),
      });
    }

    if (dispatchable.length > 0) {
      const newIds = commentIdsAcross(dispatchable).filter((id) => !seen.has(id));
      const key = actionKey("review-fix", pr, [...newIds].sort().join(","));
      out.push({
        kind: "review-fix",
        sliceId,
        sessionId,
        pr,
        key,
        message: reviewFixMessage(pr, dispatchable),
        detail: `sent /smithy.fix for ${dispatchable.length} review thread(s) (${newIds.length} new comment(s))`,
        threadIds: dispatchable.map((thread: any) => String(thread.id)),
        commentIds: newIds,
      });
    }
    return;
  }

  if (pr.checks === "FAIL") {
    // CI-fix step (#506): coordinate WHEN — the step decides the attempt / backoff
    // hold / notify (per-head-SHA keyed) via the shared self-heal pacer.
    const plan = decideCiFix(state.raw, sliceId, slice, pr, parseMs(ts));
    if (plan) {
      out.push({
        kind: "ci-fix",
        sliceId,
        sessionId,
        pr,
        // Key varies by attempt so `mark`/dedup never suppress a legitimate re-try.
        key: actionKey("ci-fix", pr, `attempt-${plan.attempt}`),
        message: ciFixMessage(slice, pr, state.raw),
        detail:
          plan.attempt > 1
            ? `re-sent ci-fix /smithy.fix (auto attempt ${plan.attempt}, backing off) for failing CI on PR #${pr.number}`
            : `sent ci-fix /smithy.fix for failing CI on PR #${pr.number}`,
        attempt: plan.attempt,
        notify: plan.notify,
      });
    }
    return;
  }

  // Conversation (non-thread) comments: reviewer feedback posted on the PR
  // conversation, not attached to a code line — so there's no review thread to
  // resolve and the thread/review signals miss it entirely. Without this a
  // commented-but-otherwise-clean PR sits "waiting for merge" forever. Each
  // distinct comment id is dispatched once, then acked (:eyes:) + recorded in the
  // durable seen-set. A later reviewer reply carries a new ID and re-arms.
  const unhandledComments = commentsNeedingResponse(evalSlice, pr);
  if (unhandledComments.length > 0) {
    const seen = new Set<string>((slice.comment_fix_seen_comment_ids || []).map((id: any) => String(id)));
    const fresh = unhandledComments.filter((c: any) => c.id != null && !seen.has(String(c.id)));
    if (fresh.length > 0) {
      const commentIds = fresh.map((c: any) => String(c.id));
      out.push({
        kind: "comment-fix",
        sliceId,
        sessionId,
        pr,
        key: actionKey("comment-fix", pr, commentIds.join(",")),
        message: commentFixMessage(pr, fresh),
        detail: `sent /smithy.fix for ${fresh.length} conversation comment(s) on PR #${pr.number}`,
        commentIds,
      });
      return;
    }
    // Every unacked comment is already in the seen-set (we dispatched for it; the
    // :eyes: write may have lagged). Nothing new to send — fall through to the
    // steward-stuck check / merge gate below.
  }

  // Steward-stuck detection (#non-thread-comments): we dispatched a comment-fix but
  // the steward parked (waiting/idle) and has NOT pushed since (head SHA unchanged)
  // for longer than the grace window. Since the legate-agent/human path that would
  // drive it isn't built yet, escalate the slice as "steward stuck" so the operator
  // sees it on the work-status dashboard + the /escalations endpoint, instead of
  // silently treating the comment as handled.
  if (
    !slice.steward_stuck_at &&
    slice.last_processor_action === "comment-fix" &&
    (workerStatus === "waiting" || workerStatus === "idle") &&
    !!pr.head_sha &&
    pr.head_sha === slice.comment_fix_head_sha &&
    minutesSince(ts, slice.last_processor_action_at) >= STEWARD_STUCK_GRACE_MIN
  ) {
    out.push({
      kind: "steward-stuck",
      sliceId,
      sessionId,
      pr,
      requestKey: actionKey("steward-stuck", pr),
      reason: "steward_unresponsive_after_comment_fix",
      detail: `PR #${pr.number}: the steward was sent /smithy.fix for a reviewer conversation comment ${minutesSince(ts, slice.last_processor_action_at)}min ago but is parked (${workerStatus}) with no push since. The legate-agent/human path to drive it isn't built yet, so it is escalated for manual resolution.`,
    });
    return;
  }

  // "All-clear" CI precondition: the checks are green (`PASS`) OR there are none
  // to wait on (`NONE`). A docs-only PR that triggers no workflow (e.g. a cut PR
  // whose diff only touches `specs/`) sits at `checks: "NONE"` permanently, so the
  // old `=== "PASS"` gate could NEVER auto-merge it — it stuck at pr-open/pr-in-fix
  // forever despite being MERGEABLE/CLEAN with no open threads. `NONE` can also
  // briefly mean "checks not registered yet" for a PR that WILL run CI (see
  // state/sense.ts `prChecksUnsettled`), but accepting it here cannot merge
  // anything GitHub considers unmergeable: the merge is still gated below on
  // GitHub's own `mergeStateStatus === "clean"` (which stays non-clean while
  // required checks are pending/blocked) and on the resolved
  // review requirements.
  const checksClear = pr.checks === "PASS" || pr.checks === "NONE";
  if (checksClear && pr.needs_response_count === 0 && pr.mergeable !== "CONFLICTING") {
    // Record the one-time transition into the all-clear `pr-open` stage (the loop
    // confirmed CI/threads/conflicts). This happens regardless of the merge gate.
    if (TERMINAL_RESET_STAGES.includes(slice.stage)) {
      out.push({ kind: "pr-open-clear", sliceId, sessionId, pr });
    }
    // Steering hold (launch-failure recovery plan, step 1): a planning PR that
    // gates a slice on an unresolved decision carries the steering label until a
    // human answers. Refuse to auto-merge it whatever the merge policy relaxes —
    // this is the deterministic backstop that does not depend on the steward's
    // self-report being classified as awaiting input. Removing the label (the
    // steward does it after applying the answer) re-arms the gate below.
    if (prNeedsSteering(pr)) {
      // `steering_unconfirmed`: the hold comes from the review verdict, because
      // Herald has no record that the Steward applied it to the pull request
      // (see steeringUnconfirmed). It gets its own key so the label landing
      // later records the confirmed hold.
      const key = actionKey("pr-steering-hold", pr, String(pr.head_sha || "") + (pr.steering_unconfirmed ? "|unconfirmed" : ""));
      if (!alreadyDispatched(slice, key)) {
        out.push({ kind: "pr-steering-hold", sliceId, sessionId, pr, key });
      }
      return;
    }
    // Apply the review policy for the verb after the CI, conflict, and thread checks.
    const req = resolveMergeRequirements(state.mergePolicy, taskTypeForSlice(sliceId, slice));
    const approvalOk = approvalSatisfied(req, pr);
    const crOk = changesRequestedSatisfied(req, pr);
    // Only attempt the merge when GitHub itself says the button is available
    // (mergeStateStatus == clean) — this enforces the repo's own branch-protection
    // rules and avoids dispatching a merge GitHub will reject (DRAFT/BLOCKED/BEHIND).
    const mergeStateOk = String(pr.merge_state_status || "").toLowerCase() === "clean";
    if (approvalOk && crOk && mergeStateOk && pr.head_sha) {
      // Dedup on every gate-relevant dynamic field, not head_sha alone (#283
      // review): a failed/transient attempt must re-arm if the merge state clears,
      // an approval is added, or a CR is dismissed without a new push — otherwise
      // the PR could stay stuck in pr-open until the head SHA changes.
      const reviews: readonly ReviewObservation[] | undefined = pr.reviews;
      const verdicts = reviews?.filter((review) => review.state !== "COMMENTED" && eligibleReviewer(req, review));
      const key = actionKey(
        "pr-auto-merge",
        pr,
        [
          pr.head_sha,
          pr.merge_state_status,
          pr.human_approval_count ?? "",
          pr.changes_requested_count ?? "",
          // The steering hold is part of the gate. Its release re-arms the merge
          // even without a new push: the hold records its own key, so the next
          // auto-merge key never matches a stale one.
          String(pr.needs_steering ?? ""),
          verdicts ? hashText(JSON.stringify(verdicts)) : pr.coderabbit?.decision_at ?? "",
          ...(ext.reviewCap?.acknowledgedPeak === undefined ? [] : [ext.reviewCap.acknowledgedPeak]),
        ].join("|"),
      );
      if (!alreadyDispatched(slice, key)) {
        out.push({ kind: "pr-auto-merge", sliceId, sessionId, pr, key });
      }
    }
    return;
  }
  // PENDING / UNKNOWN: nothing to do this tick.
}

// ---- apply ----------------------------------------------------------------

function mark(slice: any, action: string, key: string, note: string, ts: string): void {
  slice.last_processor_action = action;
  slice.last_processor_action_key = key;
  slice.last_processor_action_at = ts;
  slice.last_action = ts;
  slice.last_action_note = note;
}

function snapshot(slice: any, pr: any, sliceId: string, mergePolicy: MergePolicy | undefined): void {
  slice.pr = { number: pr.number, url: pr.url, state: pr.state, checks: pr.checks, mergeable: pr.mergeable };
  if (pr.head_branch) slice.actual_branch = pr.head_branch;
  slice.thread_count = pr.thread_count;
  slice.needs_response_count = pr.needs_response_count;
  slice.unresolved_threads = pr.unresolved_threads;
  // Stamp the merge-readiness 3-way from the LIVE PR (ready / waiting-approval /
  // blocked-merge-state / not-ready), the same gate babysit's auto-merge decision
  // uses. The summary tallies this stamp instead of recomputing from the
  // possibly-stale persisted slice.pr (#stack-observability).
  slice.merge_gate = mergeReadiness(sliceId, slice, pr, mergePolicy);
  // Stamp the complementary merge-BLOCKER (conflicting / owes_review_threads /
  // owes_comments / ci_failing / none) — the not-ready reasons the 3-way gauge
  // collapses away. summarizeSlicesByStage tallies this stamp into the pr_blocker
  // gauge (#non-thread-comments observability).
  slice.pr_blocker = mergeBlocker(slice, pr);
}

/** Fold handled comment ids into the review-fix dedup set, union-merged so a
 *  comment is only ever recorded as seen once it has actually been dispatched
 *  for (or escalated) — never speculatively before a send that may fail (#224). */
function markCommentsSeen(slice: any, commentIds: string[]): void {
  slice.review_fix_seen_comment_ids = [...new Set([...(slice.review_fix_seen_comment_ids || []).map((id: any) => String(id)), ...commentIds])];
}

/** Same union-merge for the conversation-comment dispatch set (the authoritative
 *  half of the non-thread-comment dedup; recorded only after a successful send). */
function markCommentFixSeen(slice: any, commentIds: string[]): void {
  slice.comment_fix_seen_comment_ids = [...new Set([...(slice.comment_fix_seen_comment_ids || []).map((id: any) => String(id)), ...commentIds])];
}

function clearLoginBlocked(slice: any): void {
  delete slice.login_blocked_at;
  delete slice.login_blocked_session_id;
  delete slice.login_blocked_reason;
  delete slice.login_blocked_output_hash;
}

/**
 * Record the all-clear budget reset at the slice's current stage. A rejected
 * append keeps the reset pending, so sense does not restore the spent budget
 * from Herald and babysit retries it before the next automatic thread fix.
 * Returns whether Herald accepted it.
 */
async function recordThreadFixReset(
  d: { sliceId: string; sessionId: string; pr: any },
  slice: any,
  ctx: HandlerContext,
  res: HandlerResult,
  requestAfterFailure: (action: string, input: JudgementInput) => Promise<void>,
  ts: string,
): Promise<boolean> {
  const threadFixReset = threadFixPr(d.pr);
  try {
    // Herald builds no budget for a PR without an identity, so nothing is spent.
    if (!threadFixReset) throw new Error("observed PR is missing its repository identity");
    const transition = { type: "slice.stage.changed", sliceId: d.sliceId, stage: String(slice.stage), threadFixReset } as const;
    if (ctx.recordTransition) await ctx.recordTransition(transition);
    else ctx.emitTransition?.(transition);
    delete slice.review_fix_reset_pending;
    // Unrecorded deliveries counted against the budget this reset clears.
    delete slice.review_fix_unrecorded;
    return true;
  } catch (err) {
    if (threadFixReset) slice.review_fix_reset_pending = threadFixReset;
    res.failures.push({ action: "pr-open", slice_id: d.sliceId, failure_stage: "record", error: String(err) });
    await requestAfterFailure("pr-open", { ts, slice, requestKey: actionKey("review-reset-record-failed", d.pr), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to record the review-thread budget reset", detail: String(err) });
    return false;
  }
}

/**
 * Replay delivered thread fixes Herald rejected, in order and at the slice's
 * current stage, then any pending all-clear reset. Herald counts each delivery
 * identity once, so a replay of an accepted record changes nothing. Stops at
 * the first rejection and keeps the rest pending. Returns whether all landed.
 */
async function retryThreadFixRecords(
  d: { sliceId: string; sessionId: string; pr: any },
  slice: any,
  ctx: HandlerContext,
  res: HandlerResult,
  requestAfterFailure: (action: string, input: JudgementInput) => Promise<void>,
  ts: string,
): Promise<boolean> {
  while (slice.review_fix_unrecorded?.length) {
    const transition = { ...slice.review_fix_unrecorded[0], stage: String(slice.stage) };
    try {
      if (ctx.recordTransition) await ctx.recordTransition(transition);
      else ctx.emitTransition?.(transition);
    } catch (err) {
      res.failures.push({ action: "review-fix", slice_id: d.sliceId, failure_stage: "record", error: String(err) });
      await requestAfterFailure("review-fix", { ts, slice, requestKey: actionKey("review-record-failed", d.pr, transition.handledFeedback?.dispatchKey), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to record delivered review-thread /smithy.fix", detail: String(err) });
      return false;
    }
    slice.review_fix_unrecorded.shift();
  }
  delete slice.review_fix_unrecorded;
  return !slice.review_fix_reset_pending || await recordThreadFixReset(d, slice, ctx, res, requestAfterFailure, ts);
}

export async function apply(decisions: BabysitDecision[], ctx: HandlerContext, state: LoopState, deps: BabysitDeps): Promise<HandlerResult> {
  const res = emptyHandlerResult();
  const ts = ctx.ts;
  const fireRequest = async (input: JudgementInput): Promise<void> => {
    const event = await deps.requestJudgement(input);
    if (event) {
      res.requests.push(event);
      res.mutated = true;
    }
  };
  // After a failed record, the failure is already in res.failures; a failing
  // judgement request is reported beside it instead of aborting the tick.
  const requestAfterFailure = async (action: string, input: JudgementInput): Promise<void> => {
    try {
      await fireRequest(input);
    } catch (err) {
      res.failures.push({ action, slice_id: input.sliceId, failure_stage: "request", error: String(err) });
    }
  };

  for (const d of decisions) {
    const slice = state.slices[d.sliceId];
    if (!slice) continue;

    switch (d.kind) {
      case "review-cap-hold": {
        let outcome = "recorded";
        try {
          if (!deps.recordReviewCapHold) throw new Error("Review cap escalation writer is unavailable.");
          await deps.recordReviewCapHold(d.sliceId, d.target);
        } catch (error) {
          outcome = "failed";
          res.failures.push({ action: "review-cap-hold", sliceId: d.sliceId, detail: String(error) });
        }
        emitLoopSpan({
          name: "legate.babysit.review-cap",
          traceKey: d.sliceId,
          root: false,
          error: outcome === "failed",
          attributes: { "march.reason": REVIEW_ROUNDS_EXHAUSTED, "march.outcome": outcome },
        });
        break;
      }
      case "login-block": {
        if (!slice.login_blocked_at) slice.login_blocked_at = ts;
        slice.login_blocked_session_id = d.sessionId;
        slice.login_blocked_reason = "claude_api_401_login_required";
        slice.login_blocked_output_hash = d.outputHash;
        slice.last_action = ts;
        slice.last_action_note = "worker blocked on Claude Code login refresh";
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: slice.pr || null, reason: "claude_api_401_login_required", detail: d.detail });
        res.mutated = true;
        break;
      }
      case "login-resume-unverifiable":
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: slice.pr || null, reason: "could not verify Claude login refresh", detail: d.detail });
        break;
      case "login-resume-send": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          await fireRequest({ ts, slice, requestKey: `login-resume-send-failed:${d.sessionId}:${slice.login_blocked_at || ""}`, sliceId: d.sliceId, sessionId: d.sessionId, pr: slice.pr || null, reason: "processor failed to send login-refresh resume prompt", detail: err?.message || String(err) });
          break;
        }
        clearLoginBlocked(slice);
        mark(slice, "login-resume", d.key, "processor sent login-refresh resume prompt", ts);
        res.actions.push({ action: "login-resume", sliceId: d.sliceId, sessionId: d.sessionId, pr: slice.pr || null, detail: "sent resume prompt after Claude login refresh" });
        res.mutated = true;
        break;
      }
      case "worker-error": {
        if (!slice.worker_error_detected_at) slice.worker_error_detected_at = ts;
        slice.worker_error_last_seen_at = ts;
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: slice.pr || null, reason: "worker_session_error", detail: d.detail });
        res.mutated = true;
        break;
      }
      case "clear-worker-error":
        delete slice.worker_error_detected_at;
        delete slice.worker_error_last_seen_at;
        res.mutated = true;
        break;
      case "steward-nudge": {
        // The nudge and the escalation are recorded as distinct actions so each
        // is metricized on its own (#212): a runaway watchdog shows up as a
        // sustained `steward-nudge` rate, an escalation as `steward-stranded`.
        if (d.nudge) {
          try {
            await deps.sendMessage(d.sessionId, d.message, d.sliceId);
            slice.steward_nudge_sent_at = ts;
            slice.steward_nudge_count = d.nextCount;
            // Record the action only after a successful send so steward_nudge_count
            // (and the exported metric) counts nudges actually delivered — a
            // messaging outage must not masquerade as a runaway-nudge loop.
            res.actions.push({ action: "steward-nudge", sliceId: d.sliceId, sessionId: d.sessionId, detail: d.detail });
          } catch {
            // send failed — leave counters unrecorded; next tick retries.
          }
        }
        if (d.alert) {
          slice.steward_stranded_escalated_at = ts;
          await fireRequest({ ts, slice, requestKey: d.alertRequestKey, sliceId: d.sliceId, sessionId: d.sessionId, reason: "steward stranded after dispatch (watchdog still nudging)", detail: d.alertDetail });
          res.actions.push({ action: "steward-stranded", sliceId: d.sliceId, sessionId: d.sessionId, detail: d.alertDetail });
        }
        res.mutated = true;
        break;
      }
      case "steward-publish": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          // Retried next tick. The failure is recorded once per review, so an
          // outage shows as one errored span and one request, not one per tick.
          if (slice.steward_publish_send_failed_for !== d.reviewAt) {
            const detail = "could not send the publish prompt: " + (err?.message || String(err));
            await fireRequest({ ts, slice, requestKey: "steward-publish-send-failed:" + d.sliceId + ":" + d.reviewAt, sliceId: d.sliceId, sessionId: d.sessionId, reason: "processor failed to send the publish prompt", detail });
            // Marked only once the request is recorded, so a failed append is
            // raised again by the next failed send (same key).
            slice.steward_publish_send_failed_for = d.reviewAt;
            res.actions.push({ action: "steward-publish-failed", sliceId: d.sliceId, sessionId: d.sessionId, verdict: d.verdict, detail });
            res.mutated = true;
          }
          break;
        }
        delete slice.steward_publish_send_failed_for;
        slice.steward_publish_review_at = d.reviewAt;
        slice.steward_publish_sent_at = ts;
        // The second phase starts its own stranded window and nudge count.
        delete slice.steward_nudge_sent_at;
        delete slice.steward_nudge_count;
        delete slice.steward_stranded_escalated_at;
        mark(slice, "steward-publish", d.key, "processor asked the Steward to open the pull request (review " + d.verdict + ")", ts);
        res.actions.push({ action: "steward-publish", sliceId: d.sliceId, sessionId: d.sessionId, verdict: d.verdict, detail: "sent the publish prompt (review " + d.verdict + ")" });
        res.mutated = true;
        break;
      }
      case "steward-review-failed": {
        // Held for a human: no automatic path re-dispatches or relaunches this
        // reason. The Steward's next verdict releases it (steward-review-cleared).
        const alreadyHeld = slice.stage === "escalated" && slice.escalated_reason === "steward_review_failed";
        slice.stage = "escalated";
        slice.escalated_reason = "steward_review_failed";
        slice.last_action = ts;
        slice.last_action_note = d.detail;
        if (!alreadyHeld) ctx.emitTransition?.({ type: "slice.escalated", sliceId: d.sliceId, reason: "steward_review_failed" });
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, reason: "steward_review_failed", detail: d.detail });
        // Marked only once the request is recorded. If recording throws, the
        // hold stands and the next tick raises the request again (same key).
        slice.steward_review_escalated_for = d.reviewAt;
        res.actions.push({ action: "steward-review-failed", sliceId: d.sliceId, sessionId: d.sessionId, verdict: "failed", detail: d.detail });
        res.mutated = true;
        break;
      }
      case "steward-review-cleared": {
        delete slice.steward_review_escalated_for;
        slice.escalated_reason = undefined;
        slice.stage = "implementing";
        // The review phase is over; the publish prompt restarts the clock again.
        slice.implementing_started_at = ts;
        delete slice.steward_nudge_sent_at;
        delete slice.steward_nudge_count;
        delete slice.steward_stranded_escalated_at;
        slice.last_action = ts;
        slice.last_action_note = "Steward reported a new review verdict (" + d.verdict + ") — cleared the failed-review hold";
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "implementing" });
        res.actions.push({ action: "steward-review-cleared", sliceId: d.sliceId, sessionId: d.sessionId, verdict: d.verdict, detail: "a new review verdict (" + d.verdict + ") released the failed-review hold" });
        res.mutated = true;
        break;
      }
      case "query-failed":
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, prNumber: d.prNumber, reason: "processor could not query PR state", detail: d.detail });
        break;
      case "pr-snapshot":
        snapshot(slice, d.pr, d.sliceId, state.mergePolicy);
        res.mutated = true;
        break;
      case "discover-pr":
        // Set the stage BEFORE snapshot so the merge-gate stamp sees pr-open.
        slice.stage = "pr-open";
        slice.pr_open_at = ts;
        snapshot(slice, d.pr, d.sliceId, state.mergePolicy);
        mark(slice, "discover-pr", actionKey("discover-pr", d.pr), "processor discovered PR", ts);
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-open" });
        res.actions.push({ action: "discover-pr", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: "discovered worker PR" });
        res.mutated = true;
        break;
      case "unknown-pr-state":
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "unknown PR state", detail: d.detail });
        break;
      case "conflict-fix": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          await fireRequest({ ts, slice, requestKey: actionKey("conflict-send-failed", d.pr), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to send conflict-resolution prompt", detail: err?.message || String(err) });
          break;
        }
        slice.stage = "pr-resolving-conflicts";
        // Self-heal bookkeeping (#504): record this attempt durably and schedule the
        // next exponential-backoff window (warm) via the shared pacer (#506).
        const attempt = Number.isFinite(d.attempt) && d.attempt > 0 ? d.attempt : 1;
        setRetryAttempts(state.raw, CONFLICT_RECOVERY_DOMAIN, d.sliceId, attempt);
        ctx.emitTransition?.({ type: "retry.counted", key: CONFLICT_RECOVERY_DOMAIN.retryKey(d.sliceId), count: attempt });
        scheduleBackoff(state.raw, CONFLICT_RECOVERY_DOMAIN, d.sliceId, attempt, parseMs(ts));
        mark(slice, "conflict-fix", d.key, `processor sent conflict-resolution fix (attempt ${attempt})`, ts);
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-resolving-conflicts" });
        res.actions.push({
          action: "conflict-fix",
          sliceId: d.sliceId,
          sessionId: d.sessionId,
          pr: d.pr,
          detail: attempt > 1 ? `re-sent conflict-resolution prompt (auto attempt ${attempt}, backing off)` : "sent conflict-resolution prompt",
        });
        res.mutated = true;
        // Notify the operator ONCE at the threshold — visible, but the loop keeps
        // retrying (this is not a give-up; #504).
        if (d.notify) {
          await fireRequest({
            ts,
            slice,
            requestKey: actionKey("conflict-unresolved", d.pr),
            sliceId: d.sliceId,
            sessionId: d.sessionId,
            pr: d.pr,
            reason: "merge conflict persists after repeated auto-resolution attempts",
            detail: `PR #${d.pr.number} is still CONFLICTING after ${attempt} conflict-fix attempts; the loop keeps retrying with exponential backoff + jitter. Operator can inspect the branch if it never clears.`,
          });
        }
        break;
      }
      case "post-dispatch-nudge": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch {
          break;
        }
        slice.post_dispatch_nudge_for_key = d.key;
        slice.post_dispatch_nudge_sent_at = ts;
        slice.post_dispatch_nudge_count = d.count;
        res.actions.push({ action: "post-dispatch-nudge", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        break;
      }
      case "nudge-exhausted":
        // A steward stayed parked after we re-nudged a conflict/review/CI fix — the
        // same "steward stuck" condition as the comment-fix path. Surface it as
        // escalated (steward stuck) on the dashboard + /escalations (latched), not
        // just an invisible judgement request to the not-yet-built legate-agent.
        slice.stage = "escalated";
        slice.escalated_reason = "steward_stuck";
        slice.steward_stuck_at = ts;
        slice.steward_stuck_head_sha = d.pr?.head_sha ?? null;
        slice.last_action = ts;
        slice.last_action_note = d.detail;
        ctx.emitTransition?.({ type: "slice.escalated", sliceId: d.sliceId, reason: "steward_stuck" });
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: d.reason, detail: d.detail });
        res.actions.push({ action: "steward-stuck", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        break;
      case "review-fix": {
        // An earlier delivery or the budget reset this fix would count against
        // is not on record yet.
        if (slice.review_fix_reset_pending || slice.review_fix_unrecorded?.length) break;
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          await fireRequest({ ts, slice, requestKey: actionKey("review-send-failed", d.pr, d.key), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to send review-thread /smithy.fix", detail: err?.message || String(err) });
          break;
        }
        slice.stage = "pr-in-fix";
        // Only NOW — after a successful send — record these comments as seen, so
        // a transient send failure above is retried next tick instead of being
        // silently dropped (#224). Count this distinct round against each
        // dispatched thread's safety cap and clear any prior exhaustion marker.
        markCommentsSeen(slice, d.commentIds || []);
        delete slice.review_fix_escalated_at;
        mark(slice, "review-fix", d.key, "processor sent review-thread /smithy.fix", ts);
        let transition: Extract<EventBody, { type: "slice.stage.changed" }> | undefined;
        try {
          const observedThreads = new Map<string, { id: string | number; source_review_id?: number }>(
            d.pr.unresolved_threads?.map((thread: { id: string | number }) => [String(thread.id), thread]),
          );
          const threads = d.threadIds.map((id) => observedThreads.get(id) ?? { id });
          const handledFeedback = inlineFixFeedback(slice, d.pr, threads, d.commentIds, d.key);
          transition = { type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-in-fix", handledFeedback };
          if (ctx.recordTransition) await ctx.recordTransition(transition);
          else ctx.emitTransition?.(transition);
        } catch (err) {
          // The worker has this round: keep it counted, and the record pending
          // for retry, until Herald accepts it.
          if (transition) slice.review_fix_unrecorded = [...(slice.review_fix_unrecorded ?? []), transition];
          res.failures.push({ action: "review-fix", slice_id: d.sliceId, failure_stage: "record", error: String(err) });
          await requestAfterFailure("review-fix", { ts, slice, requestKey: actionKey("review-record-failed", d.pr, d.key), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to record delivered review-thread /smithy.fix", detail: String(err) });
        }
        res.actions.push({ action: "review-fix", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        break;
      }
      case "comment-fix": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          await fireRequest({ ts, slice, requestKey: actionKey("comment-send-failed", d.pr, d.key), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to send conversation-comment /smithy.fix", detail: err?.message || String(err) });
          break;
        }
        slice.stage = "pr-in-fix";
        // Record seen ONLY after a successful send so a transport failure retries
        // next tick instead of silently dropping the comment (mirrors review-fix).
        markCommentFixSeen(slice, d.commentIds || []);
        ctx.emitTransition?.({
          type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-in-fix",
          handledFeedback: {
            kind: "conversation", commentIds: d.commentIds || [], dispatchKey: d.key,
            ...(d.pr?.head_sha ? { headSha: String(d.pr.head_sha) } : {}),
          },
        });
        // Acknowledge dispatch visibly on GitHub. Reactions run concurrently
        // and a failed reaction leaves the folded IDs available for dedup.
        const reactToComment = deps.reactToComment;
        if (reactToComment) {
          await Promise.all(
            (d.commentIds || []).map((id) =>
              reactToComment({ commentId: id, content: "eyes", repoPath: state.repoPath, sliceId: d.sliceId }).catch(() => {}),
            ),
          );
        }
        // Record the head SHA at dispatch so the steward-stuck check can tell a
        // parked-and-did-nothing steward (head unchanged) from one that pushed a fix.
        slice.comment_fix_head_sha = d.pr?.head_sha ?? null;
        mark(slice, "comment-fix", d.key, "processor sent conversation-comment /smithy.fix", ts);
        res.actions.push({ action: "comment-fix", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        break;
      }
      case "steward-stuck": {
        // Surface a parked, unresponsive steward as escalated (steward stuck) so it
        // shows on the work-status dashboard (slices{stage=escalated} +
        // escalated_by_reason{steward_stuck}) and the /escalations endpoint. Latched
        // via steward_stuck_at; ALSO fire the judgement request for when the
        // legate-agent path exists. Record the head SHA so a later push un-sticks it.
        slice.stage = "escalated";
        slice.escalated_reason = "steward_stuck";
        slice.steward_stuck_at = ts;
        slice.steward_stuck_head_sha = d.pr?.head_sha ?? null;
        slice.last_action = ts;
        slice.last_action_note = d.detail;
        ctx.emitTransition?.({ type: "slice.escalated", sliceId: d.sliceId, reason: "steward_stuck" });
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: d.reason, detail: d.detail });
        res.actions.push({ action: "steward-stuck", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        break;
      }
      case "steward-unstuck": {
        // The steward resumed (running) or pushed — clear the steward-stuck
        // escalation and return the slice to pr-open so normal babysit handling
        // (re-observe, merge gate) resumes.
        delete slice.steward_stuck_at;
        delete slice.steward_stuck_head_sha;
        slice.escalated_reason = undefined;
        slice.stage = "pr-open";
        slice.last_action = ts;
        slice.last_action_note = "steward resumed — cleared steward-stuck escalation";
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-open" });
        res.actions.push({ action: "steward-unstuck", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: "steward resumed" });
        res.mutated = true;
        break;
      }
      case "steward-awaiting-input": {
        // The steward is parked on Claude's interactive prompt awaiting the user.
        // Escalate so it shows on the dashboard (escalated_by_reason) + /escalations;
        // save the prior stage so steward-awaiting-clear can restore it on resume.
        if (slice.stage !== "escalated") slice.pre_awaiting_stage = slice.stage;
        slice.stage = "escalated";
        slice.escalated_reason = "steward_awaiting_input";
        slice.steward_awaiting_input_at = ts;
        slice.last_action = ts;
        slice.last_action_note = d.detail;
        ctx.emitTransition?.({ type: "slice.escalated", sliceId: d.sliceId, reason: "steward_awaiting_input" });
        res.actions.push({ action: "steward-awaiting-input", sliceId: d.sliceId, sessionId: d.sessionId, detail: d.detail });
        res.mutated = true;
        break;
      }
      case "steward-awaiting-clear": {
        // The steward resumed (running) or the prompt cleared — un-escalate and
        // restore the prior stage so normal babysit handling resumes.
        delete slice.steward_awaiting_input_at;
        slice.escalated_reason = undefined;
        // The stage before the latch is working state only: a restart, or a latch
        // that landed on an already-escalated slice, leaves none. A slice with no
        // pull request can only resume as `implementing`; `pr-open` there would
        // put it out of reach of both the review logic and PR discovery.
        slice.stage = slice.pre_awaiting_stage || (slice.pr?.number ? "pr-open" : "implementing");
        delete slice.pre_awaiting_stage;
        // Time held for a human does not count against the Steward.
        if (slice.stage === "implementing") slice.implementing_started_at = ts;
        slice.last_action = ts;
        slice.last_action_note = d.cause === "verdict"
          ? "a recorded review verdict outranks the awaiting-input report — cleared the escalation"
          : "steward resumed — cleared awaiting-input escalation";
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: slice.stage });
        res.actions.push({ action: "steward-awaiting-clear", sliceId: d.sliceId, sessionId: d.sessionId, detail: d.cause === "verdict" ? "a recorded review verdict released the awaiting-input hold" : "steward resumed" });
        res.mutated = true;
        break;
      }
      case "review-fix-exhausted":
        // Latch so the no-new-comment branch stops re-nudging /smithy.fix for a
        // thread set we just told the operator to take over (#224). Cleared on
        // the next genuine dispatch or when the PR goes all-clear. Mark the
        // escalated comments seen so the escalation isn't recomputed every tick.
        slice.review_fix_escalated_at = ts;
        markCommentsSeen(slice, d.commentIds || []);
        await fireRequest({ ts, slice, requestKey: d.requestKey, sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: d.reason, detail: d.detail });
        res.mutated = true;
        break;
      case "ci-fix": {
        try {
          await deps.sendMessage(d.sessionId, d.message, d.sliceId);
        } catch (err: any) {
          await fireRequest({ ts, slice, requestKey: actionKey("ci-fix-send-failed", d.pr), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "processor failed to send CI-fix prompt", detail: err?.message || String(err) });
          break;
        }
        slice.stage = "pr-in-rerun";
        // Self-heal bookkeeping (#506) via the CI-fix step: record the attempt +
        // schedule the next backoff window + stamp the SHA it reflects. Only now
        // (after a successful send) so a transient outage is retried next tick
        // rather than burning an attempt. The pacer doesn't emit — we do.
        const attempt = recordCiFixAttempt(state.raw, d.sliceId, slice, d.pr?.head_sha, d.attempt, parseMs(ts));
        ctx.emitTransition?.({ type: "retry.counted", key: CI_RECOVERY_DOMAIN.retryKey(d.sliceId), count: attempt });
        mark(slice, "ci-fix", d.key, `processor sent CI-failure fix (attempt ${attempt})`, ts);
        ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "pr-in-rerun" });
        res.actions.push({ action: "ci-fix", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: d.detail });
        res.mutated = true;
        // Notify the operator ONCE at the threshold — visible, but the loop keeps
        // retrying (this is not a give-up; #506). A genuinely broken PR diff may
        // never self-heal, so surface it for a human while still probing forever.
        if (d.notify) {
          await fireRequest({
            ts,
            slice,
            // Key by the failing head SHA so the one-time notify fires again for a
            // NEW failing commit after an all-clear reset. `requestJudgement`
            // dedups on `slice.last_processor_request_key`, which `pr-open-clear`
            // does NOT clear — a SHA-less key would suppress the notify for a
            // re-created CI failure whose PR fields (number/state/checks) match the
            // prior episode's. Attempt alone can't discriminate (it resets across
            // episodes); the head SHA is distinct per failing commit.
            requestKey: actionKey("ci-unresolved", d.pr, String(d.pr?.head_sha || "")),
            sliceId: d.sliceId,
            sessionId: d.sessionId,
            pr: d.pr,
            reason: "CI still failing after repeated auto-fix attempts",
            detail: `PR #${d.pr.number} still has failing CI after ${attempt} deterministic steward fix attempt(s) (rebase + /smithy.fix); the loop keeps retrying with exponential backoff + jitter. This may be a real PR-diff failure a human should take over. Failed checks:\n${failedChecksSummary(d.pr)}`,
          });
        }
        break;
      }
      case "pr-open-clear": {
        slice.stage = "pr-open";
        slice.pr_open_at = ts;
        // PR is all-clear: reset the per-thread round counters and clear the
        // exhaustion latch so a future review thread starts a fresh budget (#224).
        delete slice.review_fix_rounds;
        delete slice.review_fix_escalated_at;
        // CI self-heal budget (#506): CI cleared, so the CI-fix step resets the
        // durable attempt counter + drops the warm backoff window and tracked SHA —
        // a future re-failure (a base movement broke it again) re-probes promptly.
        if (resetCiFixRecovery(state.raw, d.sliceId, slice)) {
          ctx.emitTransition?.({ type: "retry.counted", key: CI_RECOVERY_DOMAIN.retryKey(d.sliceId), count: 0 });
        }
        // Conflict self-heal budget (#504): the conflict cleared, so reset the durable
        // attempt counter + drop the warm backoff window via the shared pacer — a
        // future re-conflict (another PR merged into the base) re-probes promptly.
        if (retryAttempts(state.raw, CONFLICT_RECOVERY_DOMAIN, d.sliceId) > 0) {
          setRetryAttempts(state.raw, CONFLICT_RECOVERY_DOMAIN, d.sliceId, 0);
          ctx.emitTransition?.({ type: "retry.counted", key: CONFLICT_RECOVERY_DOMAIN.retryKey(d.sliceId), count: 0 });
        }
        clearBackoff(state.raw, CONFLICT_RECOVERY_DOMAIN, d.sliceId);
        mark(slice, "pr-open", actionKey("pr-open", d.pr), "processor observed PR all clear", ts);
        await recordThreadFixReset(d, slice, ctx, res, requestAfterFailure, ts);
        res.actions.push({ action: "pr-open", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: "observed PR all clear" });
        res.mutated = true;
        break;
      }
      case "review-record-retry":
        // An all-clear this tick records the reset and supersedes the
        // unrecorded deliveries it clears; do not record the reset twice.
        if (decisions.some((other) => other.kind === "pr-open-clear" && other.sliceId === d.sliceId)) break;
        if (await retryThreadFixRecords(d, slice, ctx, res, requestAfterFailure, ts)) {
          res.actions.push({ action: "review-record-retry", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: "recorded the pending review-thread fix records" });
        }
        res.mutated = true;
        break;
      case "pr-steering-hold": {
        // Recorded once per head: the span (legate.babysit, march.action =
        // pr-steering-hold) and the needs_steering blocker gauge show the hold.
        const unconfirmed = d.pr.steering_unconfirmed === true;
        if (unconfirmed) {
          // The Steward's turn is over (babysit only gets here for a parked
          // worker) and the pull request is still not a labelled draft on record.
          // Nothing releases this hold by itself, so tell the operator once.
          // Raised before the hold key is recorded: if recording the request
          // throws, the key stays unset and the next tick raises it again. The
          // hold does not depend on the key; the merge gate reads the verdict.
          await fireRequest({
            ts, slice, requestKey: "steering-hold-unconfirmed:" + d.sliceId + ":" + d.pr.number, sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr,
            reason: "steering_hold_unconfirmed",
            detail: `The Steward's review verdict for this slice is steering, but PR #${d.pr.number} is not on record as held: Herald has no published result showing it as a draft with the ${NEEDS_STEERING_LABEL} label. The loop will not merge it. Ask the Steward to make it a draft, add the label and run 'march steward report published'; or, once the decision is applied, to report a new review verdict with 'march steward report review'.`,
          });
        }
        mark(slice, "pr-steering-hold", d.key, unconfirmed
          ? `holding PR #${d.pr.number}: the review verdict is steering and the hold is not confirmed on the pull request`
          : `holding PR #${d.pr.number}: ${NEEDS_STEERING_LABEL} is set — a human must answer its steering question before it merges`, ts);
        res.actions.push({
          action: "pr-steering-hold", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr,
          detail: unconfirmed
            ? `auto-merge held on the steering verdict for PR #${d.pr.number} (the hold is not confirmed on the pull request)`
            : `auto-merge held for a steering decision on PR #${d.pr.number}`,
        });
        res.mutated = true;
        break;
      }
      case "pr-auto-merge": {
        if (!deps.mergePr) {
          // No merge seam wired — surface it rather than silently stalling.
          await fireRequest({ ts, slice, requestKey: actionKey("auto-merge-unconfigured", d.pr, String(d.pr.head_sha)), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "auto_merge_unconfigured", detail: `PR #${d.pr.number} cleared the merge gate but no merge seam is configured.` });
          break;
        }
        // Mark BEFORE awaiting so a failed/transient attempt isn't retried against
        // the same head SHA every tick (dedup key includes head_sha). A new worker
        // push changes the SHA → a fresh key → a fresh attempt.
        mark(slice, "pr-auto-merge", d.key, `auto-merging PR #${d.pr.number} (squash, sha=${d.pr.head_sha})`, ts);
        let result: { merged: boolean; mergeSha?: string; error?: string };
        try {
          result = await deps.mergePr({ prNumber: d.pr.number, headSha: String(d.pr.head_sha), repoPath: state.repoPath, sliceId: d.sliceId });
        } catch (err: any) {
          result = { merged: false, error: err?.message || String(err) };
        }
        if (result.merged) {
          slice.stage = "merged";
          if (slice.pr) slice.pr.state = "MERGED";
          slice.last_action_note = `merged via legate auto-merge — squash, sha=${result.mergeSha || d.pr.head_sha}`;
          ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: "merged" });
          res.actions.push({ action: "pr-auto-merge", sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, detail: `squash-merged PR #${d.pr.number} (sha=${result.mergeSha || d.pr.head_sha})` });
          res.mutated = true;
        } else {
          // Merge failed (head-SHA race, transient gh error, repo rule). Leave the
          // slice at pr-open and escalate; cleanup will sweep it if it actually
          // merged out-of-band, the gate re-evaluates next tick otherwise.
          slice.last_action_note = `auto-merge failed: ${result.error || "unknown error"}`;
          await fireRequest({ ts, slice, requestKey: actionKey("auto-merge-failed", d.pr, String(d.pr.head_sha)), sliceId: d.sliceId, sessionId: d.sessionId, pr: d.pr, reason: "auto_merge_failed", detail: `auto-merge of PR #${d.pr.number} failed: ${result.error || "unknown error"}` });
          res.mutated = true;
        }
        break;
      }
    }
  }

  return res;
}
