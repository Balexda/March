import { pendingTeardowns, setTeardownPending } from "../state/pending-teardown.js";
import fs from "node:fs";
import path from "node:path";
import type { HandlerContext, HandlerResult, LoopState } from "../state/types.js";
import { emptyHandlerResult } from "../state/types.js";
import { isWorkerSession, managerWorkspace } from "../pure/session.js";
import { awaitingSuccessfulIntegration } from "../pure/slice.js";
import { actionCommandLine } from "../pure/dispatch-id.js";
import type { StewardReviewVerdict } from "../../../herald/events.js";
import { PUBLISHABLE_VERDICTS, publishMessage } from "./babysit.js";
import { execText } from "../clients/exec.js";
import { unescalate } from "../steps/unescalate.js";
import { dropSession } from "../state/mutations.js";
import { MAX_RECOVER_ATTEMPTS } from "./castra-recover.js";
import {
  backoffMs,
  parseMs,
  readRecoveryRate,
  stepRecoveryRate,
  BACKOFF_BASE_MS,
  BACKOFF_JITTER,
  BACKOFF_MAX_MS,
} from "../pure/self-heal.js";
import {
  clearBackoff,
  retryAttempts,
  scheduleBackoff,
  setRetryAttempts,
  whenDue,
  type RetryDomain,
} from "../pure/self-heal-pacer.js";

/**
 * Steward relaunch: a non-terminal slice that still has an open PR but whose
 * worker session has vanished (crashed/removed) gets a fresh opus steward
 * re-attached to its EXISTING worktree/branch (createBranch:false), so future
 * babysit messages have somewhere to land. assess() is pure; apply() recreates
 * the worktree if needed, launches via Castra, sends a resume-context prompt,
 * and rewrites the slice's worker pointer.
 *
 * SELF-HEALING PACE (AIMD + exponential backoff, supersedes the old hard
 * `RELAUNCH_LIMIT` give-up). A stranded slice surfaces a `march_legate_slices_stranded`
 * count but the old relaunch capped at 3 attempts and then PARKED the slice
 * forever — so a transient outage (codex auth expiry, a Castra-unreachable
 * window, a host reboot) stranded work until an operator ran `march legate
 * recover`. The automatic path now:
 *
 *  - retries INDEFINITELY with EXPONENTIAL BACKOFF + per-slice JITTER
 *    (`relaunch_backoff_until[sliceId]`, warm-only): a genuinely-broken slice is
 *    probed ever-further apart (plateauing at {@link RELAUNCH_BACKOFF_MAX_MS}),
 *    so it costs almost nothing yet self-heals the instant the world recovers
 *    (e.g. the operator re-auths codex → the next cheap probe succeeds). Jitter
 *    de-correlates slices that failed in the same burst so they don't re-probe in
 *    lock-step.
 *  - is rate-limited by a GLOBAL per-profile AIMD rate `raw.recovery_rate` R:
 *    each tick attempts at most R backoff-eligible slices (longest-waiting
 *    first); a fully-successful, rate-limited sweep adds 1 (additive increase),
 *    any failure halves R (multiplicative decrease, floored at
 *    {@link RECOVERY_RATE_MIN}). After an outage R collapses to 1, so recovery
 *    probes ONE slice, and only ramps back up as probes succeed — no
 *    thundering-herd re-attempt when a budget threshold elapses.
 *  - covers ESCALATED-with-dead-steward slices by un-escalating them in place
 *    first, then relaunching. Infra-failure reasons ({@link AUTO_RECOVERABLE_REASONS})
 *    always qualify. Human-hold reasons ({@link HUMAN_HOLD_REASONS}) qualify ONLY
 *    once the steward's session has VANISHED: a steward genuinely awaiting the user
 *    is held for the operator while a LIVE session can still receive the answer
 *    (such a slice is skipped by the liveness gate and never reaches the auto path),
 *    but once its session is gone there is no live prompt to resolve — holding it
 *    for an operator is pointless, so the auto path re-attaches a steward to the
 *    preserved PR/worktree (if the question still stands the fresh steward re-asks
 *    with a live session, re-escalating it back into the operator's hands). It
 *    never nukes: the destructive tombstone+re-dispatch stays in the operator's
 *    graduated-recovery ladder.
 *
 * The OPERATOR ladder path (#413) is unchanged: a slice the ladder is driving
 * (carrying `recovery_rung`) keeps the old bounded, every-tick, not-rate-limited
 * behavior so `march legate recover` stays prompt and walks to the nuke on
 * `relaunchRetryKey >= RELAUNCH_LIMIT`.
 *
 * STOPPED stewards (#587): a session agent-deck still LISTS but reports
 * `stopped` (tmux gone, e.g. after a long host pause) is as dead as a vanished
 * one — no babysit message can reach it. castra-recover (earlier in the tick)
 * restarts it in place first and marks it `recovery_pending` while its restart
 * budget lasts; relaunch leaves such a session alone. Only once that budget is
 * CONFIRMED spent (`castra_recover_attempts[id] >= MAX_RECOVER_ATTEMPTS`, and the
 * session isn't pending from this tick's sweep) does relaunch treat the stopped
 * session as gone — a merely stale `stopped` observation never authorizes it:
 * it drops the stale session first (`removeSession`, worktree NOT pruned — the
 * documented manual workaround, automated) so it can't keep holding the
 * worktree, then re-attaches a fresh steward as usual. `error` sessions keep
 * their own path (castra-recover → babysit escalation → recovery ladder).
 *
 * NO PULL REQUEST YET. The Steward reviews the applied change and then opens the
 * pull request, so a slice is `implementing` with no pull request for that whole
 * time. A Steward that dies in it would otherwise strand the slice: babysit acts
 * only on a slice with a live worker. The automatic path therefore also
 * re-attaches a Steward to an `implementing` slice with no adopted pull request,
 * in one of three {@link RelaunchPhase phases} read from the fold: `review` (no
 * verdict recorded: review the change again), `publish` (an approving verdict:
 * open the pull request) and `adopt` (a pull request was reported or observed:
 * stand by, as for an adopted one). A `failed` verdict is babysit's hold and is
 * left alone. The `review` and `publish` phases need the EXISTING checkout,
 * because it holds the only copy of the applied change: a missing worktree is
 * never recreated for them. That attempt fails, backs off like any other, and
 * raises one operator request. For the same reason a launch that Castra reports
 * in any other worktree fails before the slice is rebound, and the session it
 * created is removed. The operator ladder and an operator relaunch
 * keep their rules for a slice with no pull request (fresh dispatch; refused).
 *
 * Brood reconciliation AT THE SOURCE (#308): a relaunch mints a NEW session id
 * (the prior one vanished) and may land on a NEW worktree, but it only used to
 * rewrite the legate's in-memory pointer — Brood was never told. So the prior
 * attempt's row stayed registered (torndown later, possibly resolving the wrong
 * session by worktree match, #304) and the new attempt was never registered →
 * an untracked orphan the moment its slice completes. apply() now closes that at
 * the source: after a successful launch it REGISTERS the new session+worktree
 * with Brood and REAPS the prior steward's Brood record, so at most one live
 * steward + worktree per slice exists and Brood always tracks the live one. The
 * prior reap is GUARDED on a distinct worktree path: Brood's steward removal
 * resolves the live session by exact worktree (#304), so tearing down the prior
 * when both share a worktree path would pull the checkout out from under the
 * freshly relaunched session. Both Brood calls are best-effort — a failure logs
 * and records a note but never fails the relaunch (the #304 sweep is the net).
 */

/** Working steward stages relaunch acts on directly (no un-escalation needed). */
const ELIGIBLE_STAGES = new Set([
  "implementing",
  "pr-open",
  "pr-in-fix",
  "pr-resolving-conflicts",
  "pr-rebasing",
  "pr-in-rerun",
]);

/** Escalation reasons the AUTOMATIC path may un-escalate and relaunch: a dead
 *  steward behind an infrastructure failure, not a human decision. Auto-recovery
 *  un-escalates these in place (PR/worktree preserved) and re-attaches a steward. */
export const AUTO_RECOVERABLE_REASONS = new Set([
  "hatchery_dispatch_failed",
  "real_spawn_error",
  "steward_stuck",
]);

/** Escalation reasons that hold a slice for a human WHILE the steward session is
 *  LIVE — silently relaunching a live steward would paper over a real prompt the
 *  operator must answer. The automatic path skips these for a live session (left
 *  for `respond` / the operator's graduated-recovery ladder), but recovers them
 *  once the session has VANISHED: a dead session has no prompt left to answer, so
 *  re-attaching a steward is the non-destructive way back (see assess()). */
export const HUMAN_HOLD_REASONS = new Set([
  "steward_awaiting_input",
  "needs_human",
  "needs_human_judgement",
]);

/** Max steward relaunch attempts per slice the OPERATOR ladder waits through
 *  before descending a rung. The automatic path no longer hard-stops here (it
 *  backs off); exported so the graduated-recovery driver (#413) reads the SAME
 *  budget — its rung-1→2 descent fires once relaunch has accrued this many
 *  failures and the session is still gone. */
export const RELAUNCH_LIMIT = 3;

/** AIMD bounds + exponential-backoff schedule for the automatic path. The math
 *  lives in the shared {@link ../pure/self-heal.js self-heal} module (identical to
 *  the spawn re-dispatch path, #460); these aliases keep relaunch's historical
 *  export names stable for its callers/tests. */
export { RECOVERY_RATE_MIN, RECOVERY_RATE_MAX } from "../pure/self-heal.js";
export const RELAUNCH_BACKOFF_BASE_MS = BACKOFF_BASE_MS;
export const RELAUNCH_BACKOFF_MAX_MS = BACKOFF_MAX_MS;
export const RELAUNCH_BACKOFF_JITTER = BACKOFF_JITTER;

/** The transient-retry-counts key for a slice's steward-relaunch budget. Shared
 *  with the recovery driver (#413) so both sides key the counter identically. */
export const relaunchRetryKey = (sliceId: string): string => "relaunch-steward:" + sliceId;

/** This domain's ({@link relaunchRetryKey}, `relaunch_backoff_until`) pair for the
 *  shared self-heal {@link RetryDomain pacer} — the same durable-counter +
 *  warm-backoff-window bookkeeping the dispatch-recovery and CI-fix domains use.
 *  The AIMD rate + operator ladder remain relaunch's own policy, layered on top. */
export const RELAUNCH_DOMAIN: RetryDomain = {
  retryKey: relaunchRetryKey,
  backoffField: "relaunch_backoff_until",
};

/**
 * What a relaunched Steward is attached to. `pr`: the slice's adopted pull
 * request. The other three are an `implementing` slice with no adopted pull
 * request: `review` (no review verdict is recorded), `publish` (an approving
 * verdict is recorded and no pull request was reported) and `adopt` (the Steward
 * reported a pull request, or Herald observed one, that babysit has yet to
 * adopt). Low-cardinality: it is the `march.relaunch.phase` span attribute.
 */
export const RELAUNCH_PHASES = ["pr", "review", "publish", "adopt"] as const;
export type RelaunchPhase = (typeof RELAUNCH_PHASES)[number];

/** The recorded review a `publish` relaunch asks the new Steward to act on. */
export interface RelaunchReview {
  readonly at: string;
  readonly verdict: StewardReviewVerdict;
  readonly summary?: string;
  readonly questions?: readonly string[];
}

export interface RelaunchDecision {
  readonly sliceId: string;
  readonly phase: RelaunchPhase;
  /** publish only: the review whose verdict the publish prompt answers. */
  readonly review?: RelaunchReview;
  /** review and publish: what the slice record says produced the change. */
  readonly commandLine?: string;
  readonly artifactPath?: string;
  readonly spawnId?: string;
  readonly backend?: string;
  readonly bareBranch: string;
  readonly featureBranch: string;
  readonly expectedDirName: string;
  readonly worktreePath: string;
  readonly launchTitle: string;
  readonly prNumber: number;
  readonly prUrl: string;
  /** This attempt's 1-based count (== persisted counter after apply). */
  readonly attempt: number;
  readonly limit: number;
  /** "ladder" = driven by the operator's graduated recovery (`recovery_rung`):
   *  bounded by RELAUNCH_LIMIT, every tick, not rate-limited/backed-off.
   *  "auto" = the self-healing path: exponential backoff + AIMD rate. */
  readonly mode: "ladder" | "auto" | "operator";
  /** auto only: an escalated-infra slice to un-escalate before launching. */
  readonly unescalateStage?: string;
  /** operator only (#593): the `slice.relaunch.requested` seq this settles. */
  readonly requestSeq?: number;
  /** operator only: why the request cannot be carried out (refused in apply). */
  readonly refusal?: string;
  /** auto only: more backoff-eligible candidates existed than the AIMD rate R
   *  allowed this tick — a clean sweep should additively increase R. */
  readonly autoRateLimited?: boolean;
  /** The steward's session is still listed but `stopped` with its in-place
   *  restart budget spent (#587): drop it (worktree preserved) before launching. */
  readonly removeStaleSessionId?: string;
}

/** Side-effect seams for apply — injectable so the git/fs writes are testable. */
export interface RelaunchDeps {
  worktreeExists: (p: string) => boolean;
  ensureWorktree: (worktreePath: string, featureBranch: string, repoPath: string) => Promise<void>;
}

const defaultRelaunchDeps: RelaunchDeps = {
  worktreeExists: (p) => fs.existsSync(p),
  ensureWorktree: async (worktreePath, featureBranch, repoPath) => {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await execText("git", ["worktree", "add", worktreePath, featureBranch], { cwd: repoPath });
  },
};

function errMsg(err: any): string {
  return (err?.message || String(err)).slice(0, 200);
}

/** Pure: do two worktree paths name the same checkout? Compared as written,
 *  after normalising separators and a trailing slash; no filesystem read. */
function sameCheckout(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** Pure read of the relaunch AIMD recovery rate (its own `recovery_rate` scalar),
 *  clamped to [MIN, MAX]. Default MIN. */
function readRate(raw: any): number {
  return readRecoveryRate(raw, "recovery_rate");
}

/** Exponential backoff with per-slice jitter for the Nth failure (1-based).
 *  Historical name; delegates to the shared {@link backoffMs}. */
export const relaunchBackoffMs = backoffMs;

function stewardResumeMessage(d: RelaunchDecision): string {
  return [
    "[STEWARD RESUME] You are the re-launched March Hatchery management session for PR #" + d.prNumber + ".",
    "Branch: " + d.featureBranch,
    "PR: " + d.prUrl,
    "",
    "The previous steward session for this slice was removed; the loop has attached you to the",
    "existing worktree so future babysit messages have somewhere to go. Stand by for:",
    "  - '/smithy.fix <thread-summary>' if review threads need a response.",
    "  - Conflict-resolution prompts if the branch develops merge conflicts.",
    "  - CI-failure judgement requests.",
    "",
    "When such a message arrives, act on it directly: inspect, fix, commit, push.",
    "Do not pre-emptively rewrite anything; the PR is already open and may be in review.",
  ].join("\n");
}

/** What the slice record says produced the change, for a Steward that starts
 *  with none of the previous session's context. Lines for known facts only. */
function provenanceLines(d: RelaunchDecision): string[] {
  return [
    "Slice: " + d.sliceId,
    "Branch: " + d.featureBranch,
    "Checkout: " + d.worktreePath,
    ...(d.commandLine ? ["Smithy command: " + d.commandLine] : []),
    ...(d.artifactPath ? ["Artifact: " + d.artifactPath] : []),
    ...(d.spawnId ? ["Spawn: " + d.spawnId + (d.backend ? " (" + d.backend + ")" : "")] : []),
  ];
}

const EMPTY_CHECKOUT_LINE =
  "The change is in the checkout named above; work there. If it holds no change for this slice (nothing staged "
  + "and no commit ahead of the base branch), the change is lost: do not go on, escalate with the NEED line below.";

/** `review` phase: the previous Steward ended before it reported a verdict. Ends
 *  with the same contract as babysit's stranded-review nudge. */
function reviewResumeMessage(d: RelaunchDecision): string {
  return [
    "[STEWARD RESUME] You are the re-launched March Steward for a slice whose review was not finished.",
    ...provenanceLines(d),
    "",
    "The previous Steward session for this slice ended before it reported a review verdict. Hatchery applied",
    "a worker's change to this checkout. It may be staged, or partly committed by the previous session.",
    "Nothing has been pushed and no pull request is open.",
    "",
    "Use the march-steward:steward-review skill: review the applied change against the command and its",
    "artifact, run the smallest meaningful verification, correct what you can, then report the verdict:",
    "  march steward report review --verdict <passed|unavailable|failed|steering>",
    "Do not push or open a pull request in this turn. The loop asks you to open it once it has the verdict.",
    EMPTY_CHECKOUT_LINE,
    "",
    "End your turn only after the report succeeds, with 'REVIEW: <verdict>' on the final line, or escalate",
    "with 'NEED: <summary> -- <next action>'.",
  ].join("\n");
}

/** `publish` phase: the verdict is recorded, the pull request is not open. The
 *  new Steward did not do the review, so it gets what the fold recorded of it,
 *  then babysit's own publish prompt. */
function publishResumeMessage(d: RelaunchDecision, review: RelaunchReview): string {
  return [
    "[STEWARD RESUME] You are the re-launched March Steward for a slice that was reviewed and not published.",
    ...provenanceLines(d),
    "",
    "The previous Steward session reviewed the change in this checkout and recorded the verdict '" + review.verdict + "'.",
    "It ended before the pull request was opened. You do not have its notes: read 'git status', 'git diff --cached'",
    "and 'git log' to see the change and any correction it made. Part of the work may already be done (a commit,",
    "a push, even the pull request): check before you repeat a step.",
    ...(review.summary ? ["Its review summary: " + review.summary] : []),
    ...(review.questions?.length ? ["Its steering questions:", ...review.questions.map((question) => "  - " + question)] : []),
    EMPTY_CHECKOUT_LINE,
    "",
    publishMessage(review.verdict),
  ].join("\n");
}

/** The first prompt a relaunched Steward gets, by phase. */
export function relaunchPrompt(d: RelaunchDecision): string {
  if (d.phase === "review") return reviewResumeMessage(d);
  if (d.phase === "publish" && d.review) return publishResumeMessage(d, d.review);
  return stewardResumeMessage(d);
}

/** How a slice with no adopted pull request gets its Steward back. */
interface NoPrTarget {
  readonly phase: Exclude<RelaunchPhase, "pr">;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly review?: RelaunchReview;
}

/**
 * Pure: the phase for an `implementing` slice with no adopted pull request, or
 * undefined when relaunch must leave it alone. `liveWorktrees` are the
 * checkouts live worker sessions sit on: a slice that lost track of its session
 * id must not get a second Steward in a checkout one is still working in.
 */
function noPrTarget(state: LoopState, sliceId: string, slice: any, liveWorktrees: ReadonlySet<string>): NoPrTarget | undefined {
  if (slice.stage !== "implementing") return undefined;
  // The operator ladder sends a slice with no pull request to a fresh dispatch.
  if (slice.recovery_rung !== undefined) return undefined;
  // A Hatchery job, or a failed integration, still owns the slice.
  if (awaitingSuccessfulIntegration(slice) || slice.resume_pending) return undefined;
  // Only the recorded checkout is trusted: it holds the applied change.
  const worktree = typeof slice.worktree_path === "string" ? slice.worktree_path : "";
  if (worktree.length === 0 || liveWorktrees.has(worktree)) return undefined;
  const ext = state.perSlice?.[sliceId] ?? {};
  // A pull request exists: stand by for babysit to adopt it, as the PR path does.
  const published = ext.stewardPublished;
  if (published) return { phase: "adopt", prNumber: published.prNumber, prUrl: published.url };
  const seen = ext.pr;
  if (seen && !seen.skipped && !seen.error && seen.number) {
    return { phase: "adopt", prNumber: seen.number, prUrl: seen.url || "(unknown)" };
  }
  const review = ext.stewardReview;
  if (!review) return { phase: "review", prNumber: 0, prUrl: "" };
  // A failed review is babysit's hold; a human corrects it.
  if (!PUBLISHABLE_VERDICTS.has(review.verdict)) return undefined;
  return {
    phase: "publish",
    prNumber: 0,
    prUrl: "",
    review: {
      at: review.at,
      verdict: review.verdict,
      ...(review.summary ? { summary: review.summary } : {}),
      ...(review.questions?.length ? { questions: [...review.questions] } : {}),
    },
  };
}

/** Shared per-candidate fields (everything but the mode-specific bits). */
function baseDecision(
  sliceId: string,
  slice: any,
  attempt: number,
  repoPath: string,
  noPr?: NoPrTarget,
): Omit<RelaunchDecision, "mode" | "unescalateStage" | "autoRateLimited" | "removeStaleSessionId"> {
  const { bareBranch, worktreePath } = managerWorkspace(slice, repoPath);
  const featureBranch = "feature/" + bareBranch;
  const expectedDirName = "feature-" + bareBranch.replace(/\//g, "-");
  const pr = slice.pr || {};
  const needsProvenance = noPr?.phase === "review" || noPr?.phase === "publish";
  const spawnId = typeof slice.hatchery?.spawn_id === "string" ? slice.hatchery.spawn_id : "";
  const backend = typeof slice.hatchery?.backend === "string" ? slice.hatchery.backend : "";
  return {
    sliceId,
    phase: noPr?.phase ?? "pr",
    ...(noPr?.review ? { review: noPr.review } : {}),
    ...(needsProvenance && typeof slice.command === "string" && slice.command.length > 0
      ? { commandLine: actionCommandLine({ command: slice.command, arguments: slice.arguments }) }
      : {}),
    ...(needsProvenance && typeof slice.artifact_path === "string" && slice.artifact_path.length > 0
      ? { artifactPath: slice.artifact_path }
      : {}),
    ...(needsProvenance && spawnId ? { spawnId, ...(backend ? { backend } : {}) } : {}),
    bareBranch,
    featureBranch,
    expectedDirName,
    worktreePath,
    launchTitle: slice.worker_title || "steward: " + sliceId,
    prNumber: noPr ? noPr.prNumber : pr.number,
    prUrl: noPr ? noPr.prUrl : pr.url || "(unknown)",
    attempt,
    limit: RELAUNCH_LIMIT,
  };
}

/**
 * Pure: which slices have lost their steward and should be relaunched this tick.
 * Produces ladder decisions (operator-driven, bounded, unconditional) plus up to
 * R auto decisions (self-healing, backoff-gated, longest-waiting first).
 */
export function assess(state: LoopState): RelaunchDecision[] {
  const repoPath = state.repoPath;
  if (typeof repoPath !== "string" || repoPath.length === 0) return [];

  // Listed worker sessions count as live, EXCEPT a `stopped` one whose in-place
  // restart budget is confirmed spent and that this tick's sweep didn't just
  // touch (#587): that one is dead and recorded so apply() can drop it first.
  const recoverAttempts: Record<string, number> = state.raw?.castra_recover_attempts ?? {};
  const liveSessionIds = new Set<string>();
  const staleStoppedIds = new Set<string>();
  // Checkouts a live worker session sits on (see noPrTarget).
  const liveWorktrees = new Set<string>();
  for (const s of state.sessions) {
    if (!isWorkerSession(s, state.workerGroup) || typeof s?.id !== "string") continue;
    const budgetSpent = (recoverAttempts[s.id] ?? 0) >= MAX_RECOVER_ATTEMPTS;
    if (s.status === "stopped" && budgetSpent && !s.recovery_pending) {
      staleStoppedIds.add(s.id);
      continue;
    }
    liveSessionIds.add(s.id);
    const sessionWorktree = s.worktree_path || s.worktreePath || s.path;
    if (typeof sessionWorktree === "string" && sessionWorktree.length > 0) liveWorktrees.add(sessionWorktree);
  }
  const nowMs = parseMs(state.ts);
  // Slices with a pending operator recovery request this tick belong to the
  // graduated-recovery ladder (recovery.ts runs LATER in the pipeline). Relaunch
  // must not act on them first — the auto path would otherwise un-escalate +
  // relaunch a slice the operator just asked the ladder to walk, pre-empting the
  // least-destructive-first descent (#413).
  const requested = new Set(Array.isArray(state.recoveryRequests) ? state.recoveryRequests : []);

  // Operator relaunch requests (#593) come first and own their slices this tick:
  // they bypass the liveness skip, the backoff and the AIMD rate, and replace a
  // still-live steward. Requests already settled this incarnation are skipped.
  // A slice whose cleanup teardown is still pending must not be relaunched: the
  // retry targets the old session's tracked worktree and would reclaim the new
  // steward's checkout. Excluded from every path (operator, ladder, auto) until
  // cleanup confirms; an operator request stays unsettled and runs afterwards.
  const pendingCleanup = new Set(pendingTeardowns(state, "cleanup").map(({ traceKey }) => traceKey));
  const operator = operatorDecisions(state, repoPath).filter((d) => !pendingCleanup.has(d.sliceId));
  const operatorOwned = new Set(operator.map((d) => d.sliceId));

  const ladder: RelaunchDecision[] = [];
  // Auto candidates collected first, then sorted + rate-capped.
  const autoCandidates: {
    sliceId: string;
    slice: any;
    attempt: number;
    until: number;
    unescalateStage?: string;
    removeStaleSessionId?: string;
    noPr?: NoPrTarget;
  }[] = [];

  for (const [sliceId, slice] of Object.entries(state.slices) as [string, any][]) {
    if (!slice || typeof slice !== "object") continue;
    if (requested.has(sliceId)) continue; // the recovery ladder owns it this tick
    if (operatorOwned.has(sliceId)) continue; // an operator relaunch owns it this tick
    if (pendingCleanup.has(sliceId)) continue; // cleanup teardown still pending
    const pr = slice.pr || {};
    // Relaunch re-attaches to an EXISTING pull request, or to an `implementing`
    // slice whose Steward died before it opened one (automatic path only).
    const noPr = pr.number ? undefined : noPrTarget(state, sliceId, slice, liveWorktrees);
    if (!pr.number && !noPr) continue;
    const rawBranch = typeof slice.branch === "string" ? slice.branch : "";
    if (rawBranch.length === 0) continue;
    // Only act when the steward is actually gone.
    const sessId = slice.worker_session_id;
    if (typeof sessId === "string" && sessId.length > 0 && liveSessionIds.has(sessId)) continue;
    const removeStaleSessionId =
      typeof sessId === "string" && staleStoppedIds.has(sessId) ? sessId : undefined;
    const staleField = removeStaleSessionId ? { removeStaleSessionId } : {};

    // The operator's graduated ladder owns slices it is walking (`recovery_rung`):
    // keep the bounded, every-tick behavior so `march legate recover` stays prompt
    // — no backoff gate, so it reads the attempt directly rather than via whenDue.
    if (slice.recovery_rung !== undefined) {
      const attempt = retryAttempts(state.raw, RELAUNCH_DOMAIN, sliceId) + 1;
      if (!ELIGIBLE_STAGES.has(slice.stage)) continue;
      if (attempt > RELAUNCH_LIMIT) continue;
      ladder.push({ ...baseDecision(sliceId, slice, attempt, repoPath), mode: "ladder", ...staleField });
      continue;
    }

    // Automatic self-healing path.
    let unescalateStage: string | undefined;
    if (ELIGIBLE_STAGES.has(slice.stage)) {
      // working steward stage — relaunch directly
    } else if (
      slice.stage === "escalated" &&
      (AUTO_RECOVERABLE_REASONS.has(slice.escalated_reason) || HUMAN_HOLD_REASONS.has(slice.escalated_reason))
    ) {
      // An escalated slice whose steward is DEAD → un-escalate first, then relaunch.
      // Infra-failure reasons (AUTO_RECOVERABLE_REASONS) always qualify. Human-hold
      // reasons (awaiting_input / needs_human) qualify HERE too, but ONLY because
      // control already passed the liveness gate above — a slice with a live worker
      // session was skipped. A steward genuinely awaiting the user is held for the
      // operator only while it can still BE answered; once its session has vanished
      // there is no live prompt to resolve, so silently relaunching it (re-attaching
      // a steward to the preserved PR/worktree) is the non-destructive way back —
      // if the question still stands the fresh steward re-asks with a LIVE session,
      // which re-escalates and is once again held for the operator. Never nukes.
      // It has a PR: a slice with none is relaunched only from `implementing`.
      unescalateStage = "pr-open";
    } else {
      continue; // non-steward stages are not auto-recovered
    }

    // The pacer's "it's time" gate: the callback fires only once the slice is past
    // its backoff window (a candidate still cooling down is skipped).
    whenDue(state.raw, RELAUNCH_DOMAIN, sliceId, nowMs, (attempt, until) => {
      autoCandidates.push({ sliceId, slice, attempt, until, unescalateStage, removeStaleSessionId, ...(noPr ? { noPr } : {}) });
    });
  }

  // Longest-waiting first: smallest next-eligible timestamp (never-tried = 0) wins.
  autoCandidates.sort((a, b) => a.until - b.until);
  const rate = readRate(state.raw);
  const autoRateLimited = autoCandidates.length > rate;
  const selected = autoCandidates.slice(0, rate);
  const auto: RelaunchDecision[] = selected.map((c) => ({
    ...baseDecision(c.sliceId, c.slice, c.attempt, repoPath, c.noPr),
    mode: "auto",
    autoRateLimited,
    ...(c.unescalateStage ? { unescalateStage: c.unescalateStage } : {}),
    ...(c.removeStaleSessionId ? { removeStaleSessionId: c.removeStaleSessionId } : {}),
  }));

  return [...operator, ...ladder, ...auto];
}

/** Warm record of operator relaunch request seqs already settled (see requeue). */
function relaunchHandledSeqs(raw: any): Record<string, number> {
  if (!raw.relaunch_handled_seq || typeof raw.relaunch_handled_seq !== "object") raw.relaunch_handled_seq = {};
  return raw.relaunch_handled_seq;
}

/** Stages an operator relaunch may not touch: nothing to re-attach to. */
const OPERATOR_RELAUNCH_REFUSED_STAGES = new Set(["merged", "hatchery-pending"]);

/** Pure: one `mode:"operator"` decision per pending operator relaunch request. */
function operatorDecisions(state: LoopState, repoPath: string): RelaunchDecision[] {
  const handled = (state.raw?.relaunch_handled_seq ?? {}) as Record<string, number>;
  const out: RelaunchDecision[] = [];
  for (const { sliceId, seq } of state.relaunchRequests ?? []) {
    if (typeof handled[sliceId] === "number" && seq <= handled[sliceId]) continue;
    const slice = state.slices?.[sliceId];
    const refuse = (refusal: string) =>
      out.push({
        sliceId,
        phase: "pr",
        bareBranch: "",
        featureBranch: "",
        expectedDirName: "",
        worktreePath: "",
        launchTitle: "",
        prNumber: 0,
        prUrl: "",
        attempt: 0,
        limit: 0,
        mode: "operator",
        requestSeq: seq,
        refusal,
      });
    if (!slice || typeof slice !== "object" || slice.recovered) {
      refuse("slice is not in flight (unknown, archived or already recovered)");
      continue;
    }
    if (OPERATOR_RELAUNCH_REFUSED_STAGES.has(slice.stage)) {
      refuse(`slice is ${slice.stage} — there is no steward to relaunch`);
      continue;
    }
    if (!slice.pr?.number || typeof slice.branch !== "string" || slice.branch.length === 0) {
      refuse("slice has no PR and branch to re-attach a steward to (requeue it instead)");
      continue;
    }
    out.push({
      ...baseDecision(sliceId, slice, 0, repoPath),
      mode: "operator",
      requestSeq: seq,
      ...(slice.stage === "escalated" ? { unescalateStage: "pr-open" } : {}),
    });
  }
  return out;
}

/**
 * Reconcile Brood after a successful relaunch (#308). Registers the LIVE steward
 * (new session id + its real worktree) so Brood owns its #155-safe teardown, then
 * reaps the prior steward's Brood record. The reap is GUARDED on a distinct
 * worktree path: Brood resolves the steward's real session by exact worktree
 * (#304), so tearing down the prior when it shares the live worktree would remove
 * the freshly relaunched session/checkout. Returns a short note for the action
 * log (or "" when nothing notable happened). Never throws — Brood unavailability
 * must not fail a relaunch; the #304 sweep remains the safety net.
 */
async function reconcileBrood(
  ctx: HandlerContext,
  state: LoopState,
  d: RelaunchDecision,
  ids: {
    newSessionId: string;
    liveWorktree: string;
    priorSessionId: string;
    priorWorktree: string;
    /** Hatchery spawn id this steward belongs to (#308) — preserved as the new
     *  row's parentId so terminal teardown resolves & archives the spawn group. */
    parentSpawnId: string;
    /** The prior checkout holds an applied change that is not pushed: retire the
     *  prior row but never tear its worktree down, wherever the launch landed. */
    keepPriorWorktree?: boolean;
  },
): Promise<string> {
  const notes: string[] = [];

  // Register the live steward FIRST so a crash between the two calls leaves the
  // live one tracked rather than orphaned.
  if (ctx.broodRegister) {
    try {
      const reg = await ctx.broodRegister({
        id: ids.newSessionId,
        kind: "steward",
        status: "running",
        // Preserve the spawn parent (#308): Brood teardown uses a steward's
        // parentId to resolve/mark the spawn+steward group; without it the
        // relaunched steward looks unparented and terminal cleanup leaves the
        // original spawn row active/unarchived. Omit when there is no spawn id
        // (a steward not backed by a Hatchery spawn).
        ...(ids.parentSpawnId ? { parentId: ids.parentSpawnId } : {}),
        agentDeckSessionId: ids.newSessionId,
        profile: ctx.meta.profile,
        repoPath: state.repoPath as string,
        branch: d.featureBranch,
        worktreePath: ids.liveWorktree,
        ...(ctx.meta.worker_group ? { group: ctx.meta.worker_group } : {}),
      });
      notes.push(reg.ok ? "registered live steward with Brood" : "Brood register failed: " + reg.detail);
      if (!reg.ok) ctx.log(`relaunch ${d.sliceId}: Brood register of ${ids.newSessionId} failed: ${reg.detail}`);
    } catch (err) {
      notes.push("Brood register errored: " + errMsg(err));
      ctx.log(`relaunch ${d.sliceId}: Brood register of ${ids.newSessionId} errored: ${errMsg(err)}`);
    }
  }

  // Reap the prior steward — only when it is a DISTINCT session on a DISTINCT
  // worktree (else the worktree-match teardown would reap the live one, #304).
  const distinctSession = ids.priorSessionId.length > 0 && ids.priorSessionId !== ids.newSessionId;
  const distinctWorktree =
    !ids.keepPriorWorktree && ids.priorWorktree.length > 0 && ids.priorWorktree !== ids.liveWorktree;
  if (distinctSession && distinctWorktree) {
    try {
      const teardown = await ctx.broodTeardown(ids.priorSessionId, {
        force: true,
        reason: "steward-relaunch",
        traceKey: d.sliceId,
      });
      if (teardown.ok) {
        dropSession(state, ids.priorSessionId);
        notes.push("reaped prior steward " + ids.priorSessionId);
      } else if (teardown.notTracked) notes.push("prior steward " + ids.priorSessionId + " not tracked by Brood");
      else {
        setTeardownPending(state, ctx, "relaunch", ids.priorSessionId, d.sliceId, true);
        notes.push("prior reap failed: " + teardown.detail);
        ctx.log(`relaunch ${d.sliceId}: Brood teardown of prior ${ids.priorSessionId} failed: ${teardown.detail}`);
      }
    } catch (err) {
      setTeardownPending(state, ctx, "relaunch", ids.priorSessionId, d.sliceId, true);
      notes.push("prior reap errored: " + errMsg(err));
      ctx.log(`relaunch ${d.sliceId}: Brood teardown of prior ${ids.priorSessionId} errored: ${errMsg(err)}`);
    }
  } else if (distinctSession && !distinctWorktree) {
    // Same worktree path: a teardown would resolve the live session by worktree
    // and remove it (#304), so we must NOT tear down. But the register above only
    // upserts the NEW id — it does not retire the PRIOR row, so Brood would track
    // BOTH stewards on this worktree and the stale row (its worktree still
    // present) is not even a #304 sweep candidate, lingering forever. Retire the
    // prior row (status → torndown, no worktree prune) so exactly ONE active row
    // remains for the worktree (#308).
    if (ctx.broodRetire) {
      try {
        const retired = await ctx.broodRetire(ids.priorSessionId);
        if (retired.ok) notes.push("retired prior steward " + ids.priorSessionId + " (shared worktree)");
        else if (retired.notTracked) notes.push("prior steward " + ids.priorSessionId + " not tracked by Brood");
        else {
          notes.push("prior retire failed: " + retired.detail);
          ctx.log(`relaunch ${d.sliceId}: Brood retire of prior ${ids.priorSessionId} failed: ${retired.detail}`);
        }
      } catch (err) {
        notes.push("prior retire errored: " + errMsg(err));
        ctx.log(`relaunch ${d.sliceId}: Brood retire of prior ${ids.priorSessionId} errored: ${errMsg(err)}`);
      }
    } else {
      notes.push("prior steward shares live worktree — broodRetire unavailable");
    }
  }

  return notes.join("; ");
}

export async function apply(
  decisions: RelaunchDecision[],
  ctx: HandlerContext,
  state: LoopState,
  deps: RelaunchDeps = defaultRelaunchDeps,
): Promise<HandlerResult> {
  const res = emptyHandlerResult();
  for (const { sessionId, traceKey } of pendingTeardowns(state, "relaunch")) {
    try {
      const teardown = await ctx.broodTeardown(sessionId, { force: true, reason: "steward-relaunch", traceKey });
      if (teardown.ok) {
        setTeardownPending(state, ctx, "relaunch", sessionId, traceKey, false);
        dropSession(state, sessionId);
        res.mutated = true;
      } else if (teardown.notTracked) {
        // Brood has no record — same terminal outcome as the first attempt's
        // not-tracked branch; stop re-requesting a deterministic 404.
        setTeardownPending(state, ctx, "relaunch", sessionId, traceKey, false);
        res.mutated = true;
      }
    } catch (err) {
      ctx.log(`relaunch ${traceKey}: retrying prior teardown of ${sessionId} failed: ${errMsg(err)}`);
    }
  }
  if (decisions.length === 0) return res;
  const nowMs = parseMs(ctx.ts);

  // AIMD accumulators over THIS tick's automatic attempts.
  let autoAttempts = 0;
  let autoFailures = 0;
  let autoRateLimited = false;

  // Persist THIS attempt against the budget (via the shared self-heal pacer).
  // Called on success AND on every failure path: the counter advances the operator
  // ladder's descent and the automatic backoff exponent alike.
  const recordAttempt = (d: RelaunchDecision): void => {
    setRetryAttempts(state.raw, RELAUNCH_DOMAIN, d.sliceId, d.attempt);
    ctx.emitTransition?.({ type: "retry.counted", key: relaunchRetryKey(d.sliceId), count: d.attempt });
  };

  // A failed automatic attempt schedules the next backoff window and signals the
  // AIMD decrease. (Ladder failures advance only the counter — the operator path
  // is not rate-limited.)
  // An operator relaunch (#593) that cannot be carried out is settled with a
  // refusal (no retry budget, no backoff) — the operator re-asks once fixed.
  const refuseOperator = (d: RelaunchDecision, reason: string): void => {
    if (typeof d.requestSeq === "number") relaunchHandledSeqs(state.raw)[d.sliceId] = d.requestSeq;
    ctx.emitTransition?.({ type: "slice.operator.refused", sliceId: d.sliceId, action: "relaunch", reason, ...(typeof d.requestSeq === "number" ? { requestSeq: d.requestSeq } : {}) });
  };

  const recordFailure = (d: RelaunchDecision, detail: string): void => {
    if (d.mode === "operator") {
      refuseOperator(d, detail);
      return;
    }
    recordAttempt(d);
    if (d.mode !== "auto") return;
    autoFailures++;
    scheduleBackoff(state.raw, RELAUNCH_DOMAIN, d.sliceId, d.attempt, nowMs);
  };

  for (const d of decisions) {
    if (d.mode === "auto") {
      autoAttempts++;
      if (d.autoRateLimited) autoRateLimited = true;
    }

    if (d.mode === "operator" && d.refusal) {
      refuseOperator(d, d.refusal);
      res.mutated = true;
      res.actions.push({ action: "relaunch-refused", sliceId: d.sliceId, sessionId: null, detail: "operator relaunch refused: " + d.refusal });
      continue;
    }

    const slice = state.slices[d.sliceId];
    // Mark the warm slice while this relaunch is between its first await and the
    // rebind of worker_session_id (#593): an operator resend that overlaps it must
    // not record feedback as handled for a steward that is being replaced. The
    // generation bumps on every attempt, so a resend that captured the old value
    // is refused even if the relaunch removed the session and then failed to launch.
    slice.relaunch_in_progress = true;
    slice.relaunch_generation = (typeof slice.relaunch_generation === "number" ? slice.relaunch_generation : 0) + 1;
    // An operator relaunch that removed the live steward but never rebinds a
    // replacement must still retire the removed steward's Brood row (the Castra
    // DELETE doesn't touch Brood, and reconcileBrood only runs on success).
    let removedPrior = "";
    let rebound = false;
    try {

      // Operator relaunch (#593): REPLACE a still-live steward — remove its session
      // (keeping the worktree, which the fresh steward re-attaches to) before the
      // launch. A dead or absent session needs no removal.
      if (d.mode === "operator") {
        const prior = typeof slice.worker_session_id === "string" ? slice.worker_session_id : "";
        if (prior && state.sessionsById.get(prior)) {
          try {
            await ctx.castra.removeSession({ profile: ctx.meta.profile, sessionId: prior, pruneWorktree: false, traceKey: d.sliceId });
            dropSession(state, prior);
            removedPrior = prior;
          } catch (err) {
            const detail = "removing the live steward " + prior + " failed: " + errMsg(err);
            recordFailure(d, detail);
            res.mutated = true;
            res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: prior, phase: d.phase, detail: "operator relaunch: " + detail });
            continue;
          }
        }
      }

      // Auto path: an escalated-infra slice is un-escalated in place first so the
      // relaunch re-attaches to its preserved PR/worktree (never nukes).
      if (d.unescalateStage && slice) {
        const stageChanged = unescalate(
          slice,
          d.unescalateStage,
          ctx.ts,
          d.mode === "operator"
            ? "Operator relaunch: un-escalated to re-attach a fresh steward (#593)"
            : "Auto-recovery: un-escalated for steward relaunch (infra failure, #stranded)",
        );
        if (stageChanged) {
          ctx.emitTransition?.({ type: "slice.stage.changed", sliceId: d.sliceId, stage: d.unescalateStage });
        }
      }

      // With no pull request the checkout holds the only copy of the applied
      // change, so a missing one is never recreated: a fresh checkout of the
      // branch would hand the Steward an empty change to review or publish.
      const unpublished = d.phase === "review" || d.phase === "publish";
      if (!deps.worktreeExists(d.worktreePath)) {
        if (unpublished) {
          const detail =
            "worktree " + d.worktreePath + " is gone, and with it the applied change that has no pull request yet (" +
            d.phase + " phase, " + attemptLabel(d) + "); requeue the slice to run it again";
          recordFailure(d, detail);
          // Backoff keeps probing in case the checkout returns; the operator hears once.
          if (!slice.relaunch_change_lost_at && ctx.requestJudgement) {
            try {
              const event = await ctx.requestJudgement({
                ts: ctx.ts,
                slice,
                requestKey: "relaunch-change-lost:" + d.sliceId,
                sliceId: d.sliceId,
                sessionId: typeof slice.worker_session_id === "string" ? slice.worker_session_id : null,
                reason: "steward-change-lost",
                detail:
                  "The Steward session for this slice is gone and so is its worktree (" + d.worktreePath + "). The " +
                  "applied change was never pushed, so there is nothing to re-attach a Steward to. Requeue the slice " +
                  "(march legate requeue " + d.sliceId + "); the spawn's patch is still in the Hatchery artifacts.",
              });
              if (event) res.requests.push(event);
              // Marked only once the request is recorded: a failed append leaves
              // it unset, so the next backed-off attempt raises it again.
              slice.relaunch_change_lost_at = ctx.ts;
            } catch (err) {
              ctx.log(`relaunch ${d.sliceId}: could not raise the change-lost request: ${errMsg(err)}`);
            }
          }
          res.mutated = true;
          res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: null, phase: d.phase, detail });
          continue;
        }
        try {
          await deps.ensureWorktree(d.worktreePath, d.featureBranch, state.repoPath as string);
        } catch (err) {
          const detail =
            "could not recreate worktree at " + d.worktreePath + " from branch " + d.featureBranch +
            " (" + attemptLabel(d) + "): " + errMsg(err);
          recordFailure(d, detail);
          res.mutated = true;
          res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: null, phase: d.phase, detail });
          continue;
        }
      }

      // Capture the PRIOR steward's identity BEFORE the rebind so we can reap its
      // Brood record after the new one is registered (#308).
      const priorSessionId = typeof slice.worker_session_id === "string" ? slice.worker_session_id : "";
      const priorWorktree = typeof slice.worktree_path === "string" ? slice.worktree_path : "";
      // The Hatchery spawn this steward belongs to — re-registered as the new
      // row's parentId so Brood keeps the spawn↔steward group intact (#308).
      const parentSpawnId =
        slice.hatchery && typeof slice.hatchery.spawn_id === "string" ? slice.hatchery.spawn_id : "";

      // #587: drop the stale stopped session (worktree/branch/PR preserved) so it
      // stops holding the worktree and no ghost is left behind. Best-effort — a
      // failure is noted but never blocks the relaunch.
      let staleNote = "";
      if (d.removeStaleSessionId) {
        try {
          await ctx.castra.removeSession({
            profile: ctx.meta.profile,
            sessionId: d.removeStaleSessionId,
            pruneWorktree: false,
            traceKey: d.sliceId,
          });
          staleNote = "dropped stopped session " + d.removeStaleSessionId;
        } catch (err) {
          staleNote = "could not drop stopped session " + d.removeStaleSessionId + " (" + errMsg(err) + ")";
          ctx.log(`relaunch ${d.sliceId}: removeSession ${d.removeStaleSessionId} failed: ${errMsg(err)}`);
        }
      }

      // The dispatch attempt this Steward serves. Castra writes it into the
      // session record, and Herald refuses a `march steward report` whose attempt
      // is not the slice's current one, so a relaunched Steward must carry it.
      const attemptId =
        slice.hatchery && typeof slice.hatchery.attempt_id === "string" ? slice.hatchery.attempt_id : "";

      let newSessionId: string | null = null;
      let liveWorktree = d.worktreePath;
      try {
        const relaunched = await ctx.castra.launchSession({
          profile: ctx.meta.profile,
          repoPath: state.repoPath as string,
          branch: d.bareBranch,
          title: d.launchTitle,
          group: ctx.meta.worker_group,
          model: "opus",
          // Attach to the EXISTING branch/PR — never `-b` (it already exists). This
          // flag was previously dropped by the async client, collapsing the attach
          // into a create that always failed "branch already exists".
          createBranch: false,
          traceKey: d.sliceId,
          // Self-describe the session as the Hatchery launch does (#214): Castra
          // keys the session record on `sliceId`, so without it the replacement
          // has no record of its own to report from.
          metadata: { sliceId: d.sliceId, ...(attemptId ? { attemptId } : {}) },
        });
        newSessionId = relaunched.sessionId;
        // The launch response carries the session's REAL worktree (agent-deck may
        // pick a fresh hashed path when feature-<branch> already exists); register
        // and track THAT, not the assess-time guess, so Brood owns the live path.
        if (typeof relaunched.worktreePath === "string" && relaunched.worktreePath.length > 0) {
          liveWorktree = relaunched.worktreePath;
        }
      } catch (err) {
        const detail = "castra launch failed (" + attemptLabel(d) + "): " + errMsg(err) + (staleNote ? "; " + staleNote : "");
        recordFailure(d, detail);
        res.mutated = true;
        res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: null, phase: d.phase, detail });
        continue;
      }
      if (!newSessionId) {
        const detail = "castra launch returned no identifiable new session (" + attemptLabel(d) + ")";
        recordFailure(d, detail);
        res.mutated = true;
        res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: null, phase: d.phase, detail });
        continue;
      }

      // An unpublished change lives only in the recorded checkout, so a session
      // that Castra attached anywhere else cannot review or publish it. Fail
      // before anything is rebound: the slice keeps its recorded checkout and
      // its prior Brood row, and the next backed-off attempt tries again.
      if (unpublished && !sameCheckout(liveWorktree, d.worktreePath)) {
        // Never pruned: the reported path may be the recorded checkout under
        // another spelling, and that checkout holds the only copy of the change.
        let removal = "removed the new session " + newSessionId;
        try {
          await ctx.castra.removeSession({
            profile: ctx.meta.profile,
            sessionId: newSessionId,
            pruneWorktree: false,
            traceKey: d.sliceId,
          });
        } catch (err) {
          removal = "could not remove the new session " + newSessionId + " (" + errMsg(err) + "); it is not bound to the slice";
          ctx.log(`relaunch ${d.sliceId}: removeSession ${newSessionId} failed after a checkout mismatch: ${errMsg(err)}`);
        }
        const detail =
          "launch landed in " + liveWorktree + " but the applied change, which has no pull request yet, is in " +
          d.worktreePath + " (" + d.phase + " phase, " + attemptLabel(d) + "); " + removal + (staleNote ? "; " + staleNote : "");
        recordFailure(d, detail);
        res.mutated = true;
        res.actions.push({ action: "relaunch-failed", sliceId: d.sliceId, sessionId: null, phase: d.phase, detail });
        continue;
      }

      let promptSent = false;
      try {
        await ctx.castra.sendPrompt({ profile: ctx.meta.profile, sessionId: newSessionId, prompt: relaunchPrompt(d), traceKey: d.sliceId } as any);
        promptSent = true;
      } catch {
        // Best-effort: the session is alive, and babysit reaches it next. For a
        // slice with no pull request that is its publish prompt (the markers
        // below stay unset) or its stranded-review nudge.
      }

      // #308: register the LIVE steward with Brood and reap the prior one's record
      // so Brood tracks exactly one live steward + worktree per slice. Best-effort
      // — neither call may fail the relaunch (the live session must serve the PR).
      const reconcileNote = await reconcileBrood(ctx, state, d, {
        newSessionId,
        liveWorktree,
        priorSessionId,
        priorWorktree,
        parentSpawnId,
        ...(unpublished ? { keepPriorWorktree: true } : {}),
      });

      slice.worker_session_id = newSessionId;
      rebound = true;
      slice.worker_title = d.launchTitle;
      slice.worktree_path = liveWorktree;
      delete slice.relaunch_change_lost_at;
      if (unpublished) {
        // A new session starts the phase again: babysit's stranded watchdog and
        // its nudge count run from this relaunch, not from the first handoff.
        slice.implementing_started_at = ctx.ts;
        delete slice.steward_nudge_sent_at;
        delete slice.steward_nudge_count;
        delete slice.steward_stranded_escalated_at;
      }
      if (d.phase === "publish" && d.review) {
        // A publish prompt the previous session received says nothing about this
        // one. Its markers are cleared, and set again only for a prompt this
        // session was sent; otherwise babysit sends the publish prompt itself.
        delete slice.steward_publish_review_at;
        delete slice.steward_publish_sent_at;
        if (slice.last_processor_action === "steward-publish") {
          delete slice.last_processor_action;
          delete slice.last_processor_action_key;
          delete slice.last_processor_action_at;
        }
        if (promptSent) {
          // What babysit's `steward-publish` records, so it does not send a second
          // publish prompt for this review and times the publish phase from now.
          delete slice.steward_publish_send_failed_for;
          slice.steward_publish_review_at = d.review.at;
          slice.steward_publish_sent_at = ctx.ts;
          slice.last_processor_action = "steward-publish";
          slice.last_processor_action_key = "steward-publish:" + d.review.at;
          slice.last_processor_action_at = ctx.ts;
        }
      }
      slice.last_action = ctx.ts;
      slice.last_action_note = "Re-launched steward for " + attachedTo(d) + " (" + attemptLabel(d) + "); new session " + newSessionId;
      // Record the LIVE worktree (the launch-reported path, which may be a fresh
      // agent-deck hash) so the fold keeps it durably — a cold-start rebuild then
      // re-attaches to the real worktree instead of re-guessing a colliding one
      // (#410/#412).
      ctx.emitTransition?.({
        type: "steward.relaunched",
        sliceId: d.sliceId,
        sessionId: newSessionId,
        worktreePath: liveWorktree,
        // Operator mode names the request it settles, so a newer one stays pending.
        ...(d.mode === "operator" && typeof d.requestSeq === "number" ? { requestSeq: d.requestSeq } : {}),
      });
      if (d.mode === "operator") {
        // Settled by the `steward.relaunched` above (its requestSeq clears this request);
        // the warm seq keeps the in-flight fold from re-reading it next tick.
        if (typeof d.requestSeq === "number") relaunchHandledSeqs(state.raw)[d.sliceId] = d.requestSeq;
      } else {
        recordAttempt(d);
      }
      // Healed: clear any pending backoff window so a future re-strand re-probes
      // promptly (its first backoff is short again).
      if (d.mode === "auto") clearBackoff(state.raw, RELAUNCH_DOMAIN, d.sliceId);
      res.mutated = true;
      res.actions.push({
        action: "relaunch-steward",
        sliceId: d.sliceId,
        sessionId: newSessionId,
        phase: d.phase,
        detail:
          "re-attached opus steward to " + attachedTo(d) + " on " + d.featureBranch +
          " (" + attemptLabel(d) + ")" + (unpublished && !promptSent ? "; resume prompt not delivered" : "") +
          (staleNote ? "; " + staleNote : "") + (reconcileNote ? "; " + reconcileNote : ""),
      });
    } finally {
      delete slice.relaunch_in_progress;
      if (removedPrior && !rebound && ctx.broodRetire) {
        // Best-effort, like reconcileBrood: Brood must not report the removed
        // steward as active. Same retire as the shared-worktree success path.
        try {
          const retired = await ctx.broodRetire(removedPrior);
          if (!retired.ok && !retired.notTracked) {
            ctx.log(`relaunch ${d.sliceId}: Brood retire of removed steward ${removedPrior} failed: ${retired.detail}`);
          }
        } catch (err) {
          ctx.log(`relaunch ${d.sliceId}: Brood retire of removed steward ${removedPrior} failed: ${errMsg(err)}`);
        }
      }
    }
  }

  // AIMD: a fully-successful rate-limited sweep earns +1; ANY failure halves R.
  if (autoAttempts > 0) {
    const current = readRate(state.raw);
    const next = stepRecoveryRate(current, { failures: autoFailures, rateLimited: autoRateLimited });
    if (next !== current) state.raw.recovery_rate = next;
  }

  return res;
}

/** What the relaunched Steward serves, for the action log. */
function attachedTo(d: RelaunchDecision): string {
  if (d.phase === "review") return "the unreviewed change (no pull request yet)";
  if (d.phase === "publish") return "the reviewed change (" + (d.review?.verdict ?? "approved") + ", no pull request yet)";
  return "PR #" + d.prNumber + (d.phase === "adopt" ? " (not adopted yet)" : "");
}

/** Human-readable attempt label: bounded "N/limit" for the ladder, open-ended
 *  "attempt N, backing off" for the self-healing path. */
function attemptLabel(d: RelaunchDecision): string {
  if (d.mode === "operator") return "operator request";
  return d.mode === "ladder" ? "attempt " + d.attempt + "/" + d.limit : "auto attempt " + d.attempt + ", backing off";
}
