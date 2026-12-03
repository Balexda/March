import { sameThreadFixPr } from "../../../herald/thread-fix-budget.js";
import { TesseraClientError } from "../../../tessera/client.js";
import type { LoopMeta } from "../meta.js";
import type { LoopState, MergeRequest, RequeueRequest, SliceExternalState, SmithyView } from "./types.js";
import { looseSessionMatch, summarizeWorkers } from "../pure/session.js";
import { DISPATCH_RECOVERY_BACKOFF_FIELD, dispatchableReady, isTerminalSlice } from "../pure/slice.js";
import { steeringUnconfirmed, withUnconfirmedSteeringHold } from "../../../shared/steering.js";
import { actionableLayer0Items, queueDepth } from "../pure/smithy-graph.js";
import { activeReviewCap, prSnapshotErrored, prSnapshotNumber, type ObservedSession, type SliceState, type SystemState } from "../../../herald/events.js";

/**
 * Stage 1: gather every external read into one {@link LoopState} snapshot. Since
 * the Herald cutover (#176) the system state is event-sourced, so there are two
 * Herald-backed entry points and NO `state.json`:
 *
 *   - {@link senseFromHerald} — the legate's Stage 1. The working state (`raw`)
 *     is held in memory across ticks and rebuilt from the Herald fold on cold
 *     start; the observed world (sessions, workers, per-slice PR/output) comes
 *     from the fold.
 *   - {@link senseObserved} — Herald's own observation Stage 1. It sources the
 *     slices-to-observe from Herald's projection (fed by the legate's
 *     `slice.dispatched` transition events) and reads the live world for them.
 *
 * The world-observing I/O is injected via {@link SenseDeps} so both paths are
 * fully unit-testable.
 */

/**
 * The minimal I/O the legate's Stage 1 ({@link senseFromHerald}) needs: it reads
 * the world from the folded Herald inbox, so the only impure read left is the
 * local smithy graph. Deliberately gh-free and Castra-free — the legate builds
 * this via `fold-deps.ts` (not `sense-io.ts`), keeping all gh sensing on the
 * Herald side. {@link SenseDeps} extends it with the gh/Castra reads that only
 * Herald's {@link senseObserved} performs.
 */
export interface FoldDeps {
  readonly meta: LoopMeta;
  readonly now: () => string;
  readonly readSmithyStatus: (repoPath: string) => Promise<any>;
  /** Sink for non-fatal sense warnings (so they surface in the action log). */
  readonly warn?: (message: string) => void;
}

/** One open PR as returned by the cheap per-profile cursor probe ({@link
 *  SenseDeps.listOpenPrs}) — just enough to decide whether the expensive
 *  per-PR detail fetch is worth running this tick. */
export interface OpenPrEntry {
  /** `pullRequest.updatedAt` — the change cursor. Bumps on any comment, review,
   *  or commit, so a value equal to the last-fetched `pr.updated_at` means
   *  nothing review-relevant moved since we last looked. */
  updatedAt: string;
  headRefName: string;
}

/** Open PRs keyed by number — the result of one `listOpenPrs` probe per tick. */
export type OpenPrIndex = Map<number, OpenPrEntry>;

/**
 * The cursor gate skips a known, idle PR's detail fetch while its `updatedAt`
 * holds steady — but a PR can go `CONFLICTING` purely because the DEFAULT BRANCH
 * moved (another PR merged), and GitHub does NOT bump the PR's `updatedAt` for
 * that. So a clean PR that silently conflicts would never be re-observed and the
 * legate's conflict-fix would never fire. This tracker drives a bounded staleness
 * sweep: each tick {@link senseObserved} force-refetches the SINGLE most-stale
 * gate-skipped PR (one extra `gh pr view` per profile per tick), on a rotating
 * basis. With one idle PR it is re-checked every {@link STALE_RECHECK_MS}; with N
 * idle PRs the 1/tick cap stretches each PR's interval to ~N ticks — eventual,
 * not immediate, but it keeps the GraphQL spend flat. The state is per-profile and
 * lives only in the observer's memory (a restart just resets the clock); it never
 * touches the fold, and a force-refetch that finds nothing changed emits no event
 * (the diff suppresses an identical snapshot), so the sweep adds zero log churn.
 */
export interface StaleRecheckTracker {
  /** Epoch ms of the last forced recheck for this PR, or undefined if never. */
  lastForcedMs(prNumber: number): number | undefined;
  /** Record that this PR was the forced recheck this tick (starts its cooldown). */
  markForced(prNumber: number, nowMs: number): void;
}

/** Minimum age before a gate-skipped PR is eligible for a forced staleness recheck. */
export const STALE_RECHECK_MS = 10 * 60 * 1000;

/** In-memory {@link StaleRecheckTracker} (the production default, one per profile). */
export function createStaleRecheckTracker(): StaleRecheckTracker {
  const lastForced = new Map<number, number>();
  return {
    lastForcedMs: (prNumber) => lastForced.get(prNumber),
    markForced: (prNumber, nowMs) => {
      lastForced.set(prNumber, nowMs);
    },
  };
}

export interface SenseDeps extends FoldDeps {
  /** Castra session list, mapped to agent-deck-shaped objects (or `{error}`). */
  readonly listSessions: () => Promise<any[] | { error: string }>;
  /** Per-slice PR state (queryPrForBabysit) for an active slice. */
  readonly queryPr: (slice: any, state: any, repoPath: string | undefined) => Promise<any>;
  /** Branch/output-based PR discovery for an implementing slice with no PR yet. */
  readonly discoverPr?: (slice: any, state: any, repoPath: string | undefined, sessionId: string) => Promise<any>;
  /** Recent session output for login/error detection. */
  readonly sessionOutput: (sessionId: string) => Promise<{ output: string; error?: string }>;
  /**
   * One cheap GraphQL probe of the repo's open PRs (number + `updatedAt`), used
   * by {@link senseObserved} as a change cursor: a known-PR slice whose live
   * `updatedAt` still equals the last-fetched value skips the expensive detail
   * fetch this tick (the GraphQL-budget fix). Optional — when absent (e.g. the
   * legate's fold-sense, or a test stub) observation degrades to fetching every
   * tracked PR every tick. A profile-wide `{error}` (probe failed) degrades the
   * same way, so a probe outage never strands a slice.
   */
  readonly listOpenPrs?: (state: any) => Promise<OpenPrIndex | { error: string }>;
  /**
   * Per-profile staleness tracker for the rotating forced-recheck sweep (the
   * default-branch-movement conflict blind spot). Optional: when absent the sweep
   * is disabled and observation behaves exactly as the pure cursor gate — so the
   * legate's fold-sense and test stubs that omit it lose nothing. See {@link
   * StaleRecheckTracker}.
   */
  readonly staleRecheck?: StaleRecheckTracker;
}

/**
 * Read the smithy graph for the local checkout. This is a pure READ — neither
 * the legate nor Herald syncs here. Herald owns the default-branch git sync and
 * performs it in its observe path before this read (#300); the legate never
 * fetches, so it can't fight Herald.
 */
async function senseSmithy(
  deps: FoldDeps,
  state: any,
  repoPath: string | undefined,
): Promise<SmithyView> {
  if (typeof repoPath !== "string" || repoPath.length === 0) {
    return { ok: false, error: "repo path is missing", ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } };
  }
  let status: any;
  try {
    status = await deps.readSmithyStatus(repoPath);
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err), ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } };
  }
  // Dispatch AND the queue metric are both measured at the smithy graph's NODE
  // level (#289 metric; #504 dispatch). `ready` is the actionable layer-0 frontier —
  // every independent layer-0 node is its own dispatch unit, so sibling
  // user-stories / task-slices in one spec launch in PARALLEL (bounded only by the
  // global spawn cap, #313) rather than serializing behind the record's single
  // `next_action` (which is a dependency-blind, one-per-record human hint —
  // Balexda/SmithyCLI#499/#501). Dependency + parent→child edges are already encoded
  // as layers ≥ 1, so parallelizing siblings never crosses a real dependency.
  const ready = actionableLayer0Items(status);
  // `dispatchable` = that frontier MINUS work already in-flight/archived (the same
  // dedup `assess()` applies). `blocked` = the next wave (layer 1, one dep away).
  // `total` = the deep backlog (layer ≥ 2).
  const dispatchable = dispatchableReady(state, ready).length;
  const { blocked, total } = queueDepth(status);
  return {
    ok: true,
    status,
    ready,
    queue: {
      dispatchable,
      total,
      blocked,
    },
  };
}

/**
 * A `slice.steward.attached` (#213) drained in the most recent {@link
 * HeraldInbox.consume}. Hatchery (and, via #265, the break-glass admin endpoint)
 * authors this event — NOT the legate — so the warm in-memory working state never
 * learns of it through the handlers; only the durable fold carries it, and the
 * fold alone reaches the warm loop on the next tick (warm-loop invisibility, the
 * same shape as `slice.recovery.requested`). The inbox surfaces the incremental
 * attachments so {@link senseFromHerald} can reconcile `raw.slices` mid-run,
 * matching what the cold-start {@link rebuildWorkingState} already maps.
 */
export interface StewardAttachment {
  readonly sliceId: string;
  readonly sessionId: string;
  readonly branch?: string;
  readonly worktreePath?: string;
}

/** A consumer of the Herald inbox — drains + folds, returning the projection. */
export interface HeraldInbox {
  consume(): Promise<SystemState>;
  /**
   * Slice ids whose operator `slice.recovery.requested` (#238) was drained in the
   * most recent {@link consume}. Optional so test stubs and pre-#238 callers can
   * omit it; the loop reconciles its in-memory working state for these.
   */
  takeRecoveryRequests?(): string[];
  /**
   * `slice.steward.attached` events (#213/#265) drained in the most recent
   * {@link consume}. Optional so test stubs can omit it; {@link senseFromHerald}
   * folds them into the running `raw.slices` so a mid-run attach (Hatchery push or
   * an operator admin event) takes effect on the next tick without a restart.
   */
  takeStewardAttachments?(): StewardAttachment[];
}

/**
 * Fold the incremental `slice.steward.attached` deltas drained this tick into the
 * running working state (#265). Mirrors the steward-attached mapping in
 * {@link rebuildWorkingState} / the events.ts reducer so the warm path and a
 * cold-start rebuild converge on the same `worker_session_id`/`branch`/
 * `worktree_path`. Only the slice→session correlation fields are touched — never
 * `stage`/`archived`/`pr`, which flow from their own (legate-authored) events.
 */
function applyStewardAttachments(slices: Record<string, any>, attachments: StewardAttachment[]): void {
  for (const att of attachments) {
    // The attach targets a slice the legate already dispatched (so it is present
    // in `raw.slices`); the cold-start rebuild reconstructs any slice the warm
    // state is missing, so skipping an unknown one here can't lose the fact.
    const slice = slices[att.sliceId];
    if (!slice) continue;
    slice.worker_session_id = att.sessionId;
    if (att.branch !== undefined) slice.branch = att.branch;
    if (att.worktreePath !== undefined) slice.worktree_path = att.worktreePath;
    // A steward attach re-establishes the slice — clear any recovery tombstone,
    // mirroring the reducer (events.ts) so cold/warm agree.
    if (slice.recovered) delete slice.recovered;
  }
}

/**
 * Map a folded {@link ObservedSession} back to the agent-deck-shaped session
 * object the Stage-2 handlers + `pure/session.ts` helpers consume (snake_case
 * fields: `worktree_path`, `created_at`, `group`, plus `name` aliasing `title`).
 */
function adaptObservedSession(s: ObservedSession): any {
  return {
    id: s.id,
    title: s.title,
    name: s.title,
    status: s.status,
    group: s.group,
    worktree_path: s.worktreePath,
    branch: s.branch,
    created_at: s.createdAt,
  };
}

/**
 * The slice's action key (#653) in the working-state shape `launchDispatch` /
 * `archiveSlice` write (`command`, `arguments`, `artifact_path`), so the dedup
 * matchers decide by key after a restart. Empty for a slice dispatched before
 * #653 — the fold has no key for it, and the matchers' keyless (#599) handling
 * applies.
 */
function restoredActionKey(s: SliceState): Record<string, unknown> {
  if (typeof s.command !== "string" || s.command.length === 0) return {};
  return {
    command: s.command,
    arguments: Array.isArray(s.arguments) ? [...s.arguments] : [],
    artifact_path: s.artifactPath ?? null,
  };
}

/**
 * Cold-start rebuild of the legate's working `raw` from the Herald fold. The
 * fold is intentionally thin (its `EventType` is a low-cardinality metric
 * label), so this restores the slice SET and the durable facts the fold carries
 * — stage, branch, worktree, session, PR snapshot, action key (#653), archive,
 * and the transient retry counters — while the loop's self-healing (PR discovery, branch-collision
 * recovery, stranded-steward nudges) re-derives the per-slice cadence fields the
 * fold does not. A restart therefore resumes against the same slices rather than
 * a blank slate, which is what makes retiring `state.json` safe (#176).
 */
export function rebuildWorkingState(sys: SystemState, meta: LoopMeta): any {
  const slices: Record<string, any> = {};
  const archivedSlices: Record<string, any> = {};
  const dispatchRecoveryBackoff: Record<string, number> = {};
  for (const [sliceId, s] of Object.entries(sys.slices)) {
    // A recovered (tombstoned) slice (#238) carries no live/archived facts and must
    // not block re-dispatch — skip it so the rebuild reconstructs nothing for it; a
    // fresh dispatch re-creates it clean.
    if (s.recovered) continue;
    const pr = s.pr as any;
    const prState = pr?.state;
    if (s.archived) {
      archivedSlices[sliceId] = {
        pr_number: pr?.number ?? null,
        pr_url: pr?.url ?? null,
        branch: s.branch ?? null,
        ...restoredActionKey(s),
        terminal_state: prState === "MERGED" || prState === "CLOSED" ? prState : s.stage === "merged" ? "MERGED" : null,
      };
      continue;
    }
    const slice: any = {
      kind: "smithy",
      worker_session_id: s.sessionId ?? null,
      branch: s.branch ?? null,
      worktree_path: s.worktreePath ?? null,
      stage: s.stage,
      pr: pr ?? null,
      ...restoredActionKey(s),
    };
    if (s.threadFixBudget) {
      slice.review_fix_pr = { ...s.threadFixBudget.pr };
      slice.review_fix_rounds = { ...s.threadFixBudget.counts };
    }
    const reviewCap = activeReviewCap(sys, s);
    if (reviewCap?.escalationSeq !== undefined) slice.review_cap_hold = reviewCap;
    if (s.handledFeedback?.inline) slice.review_fix_seen_comment_ids = [...s.handledFeedback.inline];
    if (s.handledFeedback?.conversation) slice.comment_fix_seen_comment_ids = [...s.handledFeedback.conversation];
    // Restore the dispatch context `mark()` sets so a worker that parked after a
    // fix dispatch still gets the bounded nudge/escalation after a restart (the
    // restored seen-set alone would suppress both a fresh dispatch and the nudge).
    if (s.lastFeedbackDispatch) {
      slice.last_processor_action = s.lastFeedbackDispatch.kind === "inline" ? "review-fix" : "comment-fix";
      slice.last_processor_action_key = s.lastFeedbackDispatch.key;
      slice.last_processor_action_at = s.lastFeedbackDispatch.at;
      // The steward-stuck check compares the live head against this baseline.
      if (s.lastFeedbackDispatch.kind === "conversation") {
        slice.comment_fix_head_sha = s.lastFeedbackDispatch.headSha ?? null;
      }
    }
    if (s.escalatedReason !== undefined) {
      slice.last_action_note = s.escalatedReason;
      // Restore the structured class too so bounded auto-recovery (#211) can tell a
      // recoverable escalation from a terminal one after a cold start.
      slice.escalated_reason = s.escalatedReason;
    }
    // The launch-failure class (step 2) is folded too, so a hold that needs a
    // change (unpushed work, a declined agent) is still a hold after a restart.
    if (s.escalationFailure && s.stage === "escalated") slice.launch_failure = s.escalationFailure;
    // The auto-retry backoff's next attempt is folded too, so a restart waits for
    // it instead of re-dispatching every backed-off escalation on its first tick.
    if (s.escalationRetryAt && s.stage === "escalated") {
      const until = Date.parse(s.escalationRetryAt);
      if (Number.isFinite(until)) dispatchRecoveryBackoff[sliceId] = until;
    }
    // A slice held for a failed Steward review already raised its request for
    // that review: restore the marker so a restart does not raise it again. A
    // newer, non-failed verdict leaves it unset, so babysit releases the hold.
    if (s.stage === "escalated" && s.escalatedReason === "steward_review_failed" &&
        s.stewardReview?.verdict === "failed") {
      slice.steward_review_escalated_for = s.stewardReview.at;
    }
    // When the slice entered `implementing`. The stranded-Steward watchdog counts
    // from it, and it is the only safety net for a Steward that never reports a
    // review verdict, so a restart must not reset it to "never started".
    if (s.stage === "implementing" && s.implementingAt) slice.implementing_started_at = s.implementingAt;
    // Carry the graduated-recovery ladder rung (#412) so the rung driver (PR2)
    // resumes the walk at the right rung after a cold-start rebuild rather than
    // restarting it from zero.
    if (s.recoveryRung !== undefined) slice.recovery_rung = s.recoveryRung;
    // Restore the Hatchery job id so a slice still in `hatchery-pending` after a
    // restart can be polled to completion (otherwise the completion poll skips it).
    if (s.jobId) slice.hatchery = {
      job_id: s.jobId, backend: "codex",
      ...(s.spawnId && { spawn_id: s.spawnId }),
      ...(s.attemptId && { attempt_id: s.attemptId, steward_deadline: s.stewardDeadline }),
    };
    if (s.integrationFailure) slice.integration_outcome = s.integrationFailure;
    slices[sliceId] = slice;
  }
  return {
    repo: { ...(meta.repo ?? {}) },
    slices,
    archived_slices: archivedSlices,
    transient_retry_counts: { ...sys.retries },
    ...(Object.keys(dispatchRecoveryBackoff).length > 0 && {
      [DISPATCH_RECOVERY_BACKOFF_FIELD]: dispatchRecoveryBackoff,
    }),
  };
}

/**
 * Stage 1 for the legate, Herald-backed (#176). The legate's working state is
 * the in-memory `raw` object threaded across ticks: the Stage-2 handlers mutate
 * it in place and it is never written to disk. On the first tick after process
 * start `prevRaw` is null, so the working state is rebuilt from the Herald fold
 * ({@link rebuildWorkingState}); thereafter the SAME object is reused and the
 * caller keeps it via the returned {@link LoopState.raw}.
 *
 * The observed world (sessions, workers, per-slice PR/output) always comes from
 * the folded inbox ({@link HeraldInbox.consume}); the smithy ready set is read
 * locally WITHOUT syncing (Herald owns the sync). The durable record of every
 * transition is the event log (the handlers' `emitTransition`), so the in-memory
 * `raw` can always be rebuilt after a restart.
 */
export async function senseFromHerald(deps: FoldDeps, herald: HeraldInbox, prevRaw: any): Promise<LoopState> {
  const ts = deps.now();

  // Drain + fold the Herald inbox: the observed world (sessions, workers,
  // per-slice PR/output) instead of polling gh/git/Castra directly.
  const sys = await herald.consume();

  const raw = prevRaw ?? rebuildWorkingState(sys, deps.meta);
  if (!raw.slices || typeof raw.slices !== "object") raw.slices = {};
  if (!raw.archived_slices || typeof raw.archived_slices !== "object") raw.archived_slices = {};
  const slices = raw.slices;
  const archived = raw.archived_slices;
  const repoPath = raw.repo?.path || deps.meta.repo?.path;

  // Fold this tick's `slice.steward.attached` deltas (#213/#265) into the running
  // working state. Hatchery/the admin endpoint — not the legate — authors them, so
  // without this the warm loop keeps acting on a stale (often empty)
  // `worker_session_id` until a restart. On cold start `rebuildWorkingState`
  // already mapped them from the full fold, so re-applying the post-cursor subset
  // is idempotent (same sessionId).
  applyStewardAttachments(slices, herald.takeStewardAttachments?.() ?? []);

  const sessions = Object.values(sys.sessions).map(adaptObservedSession);
  const sessionsById = new Map<string, any>();
  for (const s of sessions) {
    if (s?.id) sessionsById.set(String(s.id), s);
    if (s?.title) sessionsById.set(String(s.title), s);
    if (s?.name) sessionsById.set(String(s.name), s);
  }
  const workers = sys.workers ?? { error: "unavailable" };

  const perSlice: Record<string, SliceExternalState> = {};
  const requeueRequests: RequeueRequest[] = [];
  const mergeRequests: MergeRequest[] = [];
  const relaunchRequests: { sliceId: string; seq: number }[] = [];
  let rebuilt: ReturnType<typeof rebuildWorkingState> | undefined;
  for (const [sliceId, s] of Object.entries(sys.slices)) {
    // A lost Herald acknowledgement can leave a durable dispatch whose POST
    // was never sent. Recover its deadline in the warm loop as on cold start.
    if (s.attemptId && s.stage === "hatchery-pending" &&
        slices[sliceId]?.hatchery?.attempt_id !== s.attemptId) {
      rebuilt ??= rebuildWorkingState(sys, deps.meta);
      if (rebuilt.slices[sliceId]) slices[sliceId] = rebuilt.slices[sliceId];
    }
    // Operator requeue (#588/#593): read straight off the fold every tick — it is
    // durable until the legate's rung-3 tombstone or `slice.requeue.refused`
    // clears it, so warm ticks and a cold start see the same pending set.
    if (s.requeueRequested && !s.recovered) requeueRequests.push({ sliceId, ...s.requeueRequested });
    // Operator merge-now (#593): same durable read-every-tick shape.
    if (s.mergeRequested && !s.recovered) mergeRequests.push({ sliceId, ...s.mergeRequested });
    if (s.relaunchRequested && !s.recovered) relaunchRequests.push({ sliceId, seq: s.relaunchRequested.seq });
    const warm = slices[sliceId];
    // A pending reset is moot once Herald holds no spent budget for that PR,
    // unless an unrecorded delivery for that PR will recreate one on replay.
    const pendingReset = warm?.review_fix_reset_pending;
    if (pendingReset && (s.threadFixBudget
      ? !sameThreadFixPr(pendingReset, s.threadFixBudget.pr)
      : !(warm.review_fix_unrecorded ?? []).some((transition: any) =>
        transition?.handledFeedback?.threadFix && sameThreadFixPr(pendingReset, transition.handledFeedback.threadFix.pr)))) {
      delete warm.review_fix_reset_pending;
    }
    // A delivered round Herald has not accepted stays counted until it does.
    if (warm && !warm.review_fix_recording && !warm.review_fix_reset_pending && !warm.review_fix_unrecorded?.length &&
        (warm.review_fix_recorded_through ?? 0) <= sys.seq) {
      if (warm.review_fix_pr && (!s.threadFixBudget || !sameThreadFixPr(warm.review_fix_pr, s.threadFixBudget.pr))) {
        delete warm.review_fix_escalated_at;
      }
      if (s.threadFixBudget) {
        warm.review_fix_pr = { ...s.threadFixBudget.pr };
        warm.review_fix_rounds = { ...s.threadFixBudget.counts };
      } else {
        delete warm.review_fix_pr;
        delete warm.review_fix_rounds;
      }
    }
    const entry: SliceExternalState = {};
    const reviewCap = activeReviewCap(sys, s);
    if (reviewCap) entry.reviewCap = reviewCap;
    const workingSlice = Object.hasOwn(slices, sliceId) ? slices[sliceId] : undefined;
    if (workingSlice) {
      if (reviewCap?.escalationSeq !== undefined) workingSlice.review_cap_hold = reviewCap;
      else delete workingSlice.review_cap_hold;
    }
    // A steering verdict holds the pull request until Herald recorded that the
    // Steward applied the hold; from then on the label decides.
    if (s.pr !== undefined) entry.pr = steeringUnconfirmed(s) ? withUnconfirmedSteeringHold(s.pr) : s.pr;
    if (s.recentOutput !== undefined) entry.recentOutput = s.recentOutput;
    if (s.stewardReport !== undefined) entry.stewardReport = s.stewardReport;
    if (s.stewardReview !== undefined) entry.stewardReview = s.stewardReview;
    if (s.stewardPublished !== undefined) entry.stewardPublished = s.stewardPublished;
    if (Object.keys(entry).length > 0) perSlice[sliceId] = entry;
  }

  return {
    ts,
    statePresent: true,
    stateError: null,
    raw,
    slices,
    archived,
    repoPath,
    workerGroup: deps.meta.worker_group,
    sessions,
    sessionsById,
    workers,
    smithy: await senseSmithy(deps, raw, repoPath),
    checkout: sys.repoSync ?? null,
    perSlice,
    // Operator recovery requests drained this tick (#238) — the recovery handler
    // reconciles `raw` for these so the still-ready smithy work re-dispatches.
    recoveryRequests: herald.takeRecoveryRequests?.() ?? [],
    requeueRequests,
    mergeRequests,
    relaunchRequests,
    // Operator pause (#593): durable in the fold, so a restart stays paused.
    ...(sys.dispatchPaused ? { dispatchPaused: { ...sys.dispatchPaused } } : {}),
  };
}

/**
 * Reconcile a projection slice to a live Castra session, in priority order:
 *
 *   1. **Exact recorded id** — the slice's `sessionId` from a correlation event
 *      (#213 push, #214 metadata, or the handoff transition). When present this
 *      is authoritative; if no live session carries it the steward is gone, so we
 *      return null rather than mis-attaching by a looser heuristic.
 *   2. **Self-described metadata** (#214) — a session whose `metadata.sliceId`
 *      equals this slice. Exact, and survives a missed push.
 *   3. **Loose worktree/branch/title match** (#210 gate) — the last-resort
 *      fallback so a missing id degrades to match-by-worktree, not skip-discovery.
 */
export function resolveSliceSession(
  sessions: any[],
  sliceId: string,
  s: { sessionId?: string; branch?: string; worktreePath?: string },
): any | null {
  const recordedId = String(s.sessionId || "");
  if (recordedId) {
    // Authoritative: match the session id EXACTLY. The result's `id` is used as
    // the effective sessionId for PR/output reads, so matching `title`/`name`
    // here (as `sessionMatchesSlice` does) could attach the slice to the wrong
    // steward if another live session's title happened to equal the recorded id.
    return sessions.find((sx) => String(sx?.id ?? "") === recordedId) ?? null;
  }
  const byMeta = sessions.find((sx) => sx?.metadata?.sliceId === sliceId);
  if (byMeta) return byMeta;
  const loose = { sliceId, branch: s.branch, worktree_path: s.worktreePath };
  return sessions.find((sx) => looseSessionMatch(sx, loose)) ?? null;
}

/** Checks haven't reached a terminal verdict — `gh pr view`'s rollup is `NONE`
 *  before any check has registered and `PENDING` while they run. In BOTH states a
 *  later status-check create/complete can change `statusCheckRollup` WITHOUT
 *  advancing `pullRequest.updatedAt`, so a PR in either must be re-fetched every
 *  tick (it can't ride the cursor) — otherwise a PR first observed at `NONE` would
 *  be skipped forever and never surface its CI verdict to the babysit merge gate.
 *  (A repo with NO CI sits at `NONE` permanently and so isn't cursor-gated, but
 *  its review activity still bumps `updatedAt`, so nothing is missed — only a PR
 *  detail fetch per tick is spent, which is acceptable.) */
function prChecksUnsettled(pr: any): boolean {
  return pr?.checks === "NONE" || pr?.checks === "PENDING";
}

/** The PR has at least one unresolved review thread. Resolving a thread without
 *  a push may not bump `updatedAt`, so keep re-fetching while threads are open so
 *  the resolution (steward pushed + resolved) is never missed. */
function prHasUnresolvedThreads(pr: any): boolean {
  if (typeof pr?.thread_count === "number") return pr.thread_count > 0;
  return Array.isArray(pr?.unresolved_threads) && pr.unresolved_threads.length > 0;
}

/**
 * The cursor gate (the GraphQL-budget fix): given the last-stored PR snapshot and
 * this tick's cheap open-PR probe entry, decide whether the expensive
 * `queryPrForBabysit` detail fetch is worth running. Returns true (fetch) when
 * something may have moved; false (skip — keep the stored snapshot, emit nothing)
 * for an idle, fully-observed PR. See {@link SenseDeps.listOpenPrs}.
 */
export function shouldRefetchKnownPr(priorPr: any, live: OpenPrEntry | undefined): boolean {
  // Gone from the OPEN set → it merged/closed; fetch by number to record the
  // terminal transition (the by-number query still resolves after branch delete).
  if (!live) return true;
  // No cursor stored yet (first observe, or a snapshot from before this feature):
  // fetch so we capture `updated_at` to gate on next tick.
  if (priorPr?.updated_at === undefined) return true;
  // A latched transient error must clear: #288 keeps the number/state and ATTACHES
  // `error` to the stored snapshot, so without this a `gh pr view` blip would leave
  // the slice stuck on the errored snapshot until unrelated activity bumps
  // updatedAt. Re-fetch until a successful detail read drops the error.
  if (prSnapshotErrored(priorPr)) return true;
  // Incomplete review evidence (a failed or cut-short review page walk) fails the
  // merge gate closed, so re-read it rather than wait for unrelated activity.
  if (priorPr?.reviews_complete === false) return true;
  // Incomplete finding evidence (a failed or cut-short thread page walk) would
  // otherwise stay partial until unrelated activity, since resolving a thread
  // need not bump updatedAt.
  if (priorPr?.finding_evidence?.complete === false) return true;
  // Refresh stored snapshots from before Herald began recording reviewer verdicts.
  if (!Array.isArray(priorPr?.reviews) || typeof priorPr?.is_draft !== "boolean") return true;
  // Refresh stored snapshots from before Herald began recording the steering hold.
  if (typeof priorPr?.needs_steering !== "boolean") return true;
  // Refresh stored snapshots from before replayable review history.
  if (!Array.isArray(priorPr?.review_history)) return true;
  // Activity since we last looked (comment / review / commit all bump updatedAt).
  if (live.updatedAt !== priorPr.updated_at) return true;
  // Lifecycle states whose changes updatedAt can miss (see the helpers above).
  if (prChecksUnsettled(priorPr)) return true;
  if (prHasUnresolvedThreads(priorPr)) return true;
  return false;
}

/**
 * Pick the single PR to FORCE-refetch this tick despite the cursor gate, to catch
 * a default-branch-movement conflict that never bumped `updatedAt` (see {@link
 * StaleRecheckTracker}). Among the gate-SKIPPED known-PR slices (the idle, clean,
 * fully-observed ones — the only PRs that can silently go CONFLICTING), choose the
 * one whose last forced recheck is oldest (never-forced wins; ties break to the
 * lowest PR number) AND is past its {@link STALE_RECHECK_MS} cooldown. Returns the
 * PR number to force, or null when nothing is eligible. Pure given `nowMs`.
 *
 * Selection deliberately mirrors the gate decision only (not the full
 * session/terminal observe filter the main loop applies): the caller marks the
 * chosen PR forced unconditionally, so even a victim the loop ends up NOT
 * observing simply spends its rotation slot rather than starving the others.
 */
export function selectStaleRecheck(
  prev: SystemState,
  openPrs: OpenPrIndex | null,
  tracker: StaleRecheckTracker | undefined,
  nowMs: number,
): number | null {
  if (!tracker || !openPrs) return null;
  let best: { prNumber: number; lastMs: number } | null = null;
  for (const s of Object.values(prev.slices)) {
    if (s.archived) continue;
    const prNumber = prSnapshotNumber(s.pr);
    if (prNumber === null) continue;
    // The sweep exists to catch a CLEAN→CONFLICTING transition that didn't bump
    // `updatedAt`. A PR already stored as CONFLICTING is known and being handled by
    // babysit, so forcing it wastes the one slot and delays detecting a silent
    // conflict on some other clean PR — skip it.
    if ((s.pr as { mergeable?: unknown } | undefined)?.mergeable === "CONFLICTING") continue;
    // Only PRs the cursor gate would SKIP are at risk of a silent conflict — a PR
    // the gate already re-fetches is fresh, so forcing it buys nothing.
    if (shouldRefetchKnownPr(s.pr, openPrs.get(prNumber))) continue;
    const lastMs = tracker.lastForcedMs(prNumber);
    if (lastMs !== undefined && nowMs - lastMs < STALE_RECHECK_MS) continue; // still cooling down
    const effectiveLast = lastMs ?? -Infinity; // never-forced sorts oldest
    if (
      best === null ||
      effectiveLast < best.lastMs ||
      (effectiveLast === best.lastMs && prNumber < best.prNumber)
    ) {
      best = { prNumber, lastMs: effectiveLast };
    }
  }
  return best?.prNumber ?? null;
}

/**
 * Stage 1 for the Herald observation service (#176): assemble the observed
 * {@link LoopState} the diff folds into events, sourcing the slices-to-observe
 * from Herald's OWN projection (`prev`, fed by the legate's `slice.dispatched`
 * transition events) instead of reading the legate's `state.json`. For every
 * non-terminal slice with a live worker session it reads the PR/CI/review state
 * and recent session output — the per-slice surface the legate then drains from
 * the inbox. The world reads (sessions, workers, smithy) are pure reads here;
 * the default-branch git sync that keeps the local checkout fresh is owned by
 * Herald's observe path (`runObservation`, run for every active profile, #601) and
 * runs BEFORE this read, not inside it (#300).
 *
 * PR detail reads are gated by a single cheap open-PR probe (`deps.listOpenPrs`,
 * the change cursor) so a known, idle PR is NOT re-fetched every tick — that
 * per-tick `gh pr view` + review-thread GraphQL fan-out is what exhausts the
 * GraphQL budget. See {@link shouldRefetchKnownPr}.
 */
export async function senseObserved(deps: SenseDeps, prev: SystemState): Promise<LoopState> {
  const ts = deps.now();
  const repoPath = deps.meta.repo?.path;
  // Synthetic working-state shell carrying only the repo identity the gh/git
  // reads need (owner discovery, PR queries). There is no state.json to read.
  const state = { repo: { path: repoPath } };

  const sessionList = await deps.listSessions();
  const sessions = Array.isArray(sessionList) ? sessionList : [];
  const sessionsById = new Map<string, any>();
  for (const s of sessions) {
    if (s?.id) sessionsById.set(String(s.id), s);
    if (s?.title) sessionsById.set(String(s.title), s);
    if (s?.name) sessionsById.set(String(s.name), s);
  }
  const workers = summarizeWorkers(sessionList, deps.meta.worker_group);

  // One cheap GraphQL probe of the repo's open PRs (number + updatedAt) drives the
  // per-PR refetch gate below. Skipped entirely unless some slice actually has a
  // tracked PR number to gate — an all-implementing or idle profile spends nothing.
  // `null` when the probe is unwired (no listOpenPrs) or failed (`{error}`) — both
  // degrade to fetching every tracked PR this tick, so a probe outage never strands
  // a slice; it just forgoes the savings.
  const anyKnownPr = Object.values(prev.slices).some((s) => !s.archived && prSnapshotNumber(s.pr) !== null);
  const openProbe = anyKnownPr && deps.listOpenPrs ? await deps.listOpenPrs(state) : null;
  const openPrs: OpenPrIndex | null =
    openProbe && !(openProbe as { error?: unknown }).error ? (openProbe as OpenPrIndex) : null;

  // Rotating staleness sweep: force ONE gate-skipped PR's detail fetch this tick so
  // a default-branch-movement conflict (which never bumps `updatedAt`) is caught
  // eventually rather than never. Marked forced unconditionally below so a perpetual
  // never-observed victim can't starve the rotation. See {@link selectStaleRecheck}.
  const nowMs = Date.parse(ts);
  const forcedRecheckPr = Number.isFinite(nowMs) ? selectStaleRecheck(prev, openPrs, deps.staleRecheck, nowMs) : null;
  if (forcedRecheckPr !== null) deps.staleRecheck?.markForced(forcedRecheckPr, nowMs);

  // Per-slice external state for slices the projection knows are live and
  // non-terminal — the union of what cleanup (PR terminal?) and babysit (PR/CI/
  // output) need, mirroring the former state.json-sourced loop.
  const perSlice: Record<string, SliceExternalState> = {};
  for (const [sliceId, s] of Object.entries(prev.slices)) {
    if (s.archived) continue;
    // Resolve the steward session for this slice. A slice with a recorded
    // sessionId (#213 push / #214 metadata / handoff transition) matches by exact
    // id; a slice WITHOUT one degrades to Castra's self-described metadata (#214)
    // and then a worktree/branch/title match (#210 gate) instead of skipping
    // discovery entirely — which is what stranded stewards whose PRs were never
    // adopted (the #210 bug). If nothing resolves, there is no live session to
    // observe, so skip.
    const session = resolveSliceSession(sessions, sliceId, s);
    // #173: PR observation needs only the slice's branch, not a live steward. An
    // escalated slice whose original steward died (no session resolves) but whose
    // branch still has an open PR is the exact adopt case, so do NOT bail on
    // !session for it. Implementing/babysit observation still depends on a live
    // session (it reads session output), so a non-escalated slice with no session
    // is skipped as before.
    const observeEscalatedNoSession = !session && s.stage === "escalated" && !!s.branch && !s.recovered;
    if (!session && !observeEscalatedNoSession) continue;
    const sessionId = session ? String(session.id) : "";
    const sliceLike = {
      id: sliceId,
      pr: s.pr,
      branch: s.branch,
      worktree_path: s.worktreePath,
      worker_session_id: sessionId,
      stage: s.stage,
      // The PR the Steward reported opening: discovery reads it by number.
      steward_published: s.stewardPublished,
    };
    // #173: escalated slices are "terminal" for in-flight purposes (isTerminalSlice),
    // but Herald must still OBSERVE an open PR on an escalated slice's branch so the
    // legate can adopt it from the fold on the next branch-collision. So keep an
    // escalated slice that still has a branch (and isn't recovered/tombstoned) in
    // the observation set; every other terminal slice (merged / terminal PR) is
    // skipped as before.
    const observeEscalated = sliceLike.stage === "escalated" && !!sliceLike.branch && !s.recovered;
    if (isTerminalSlice(sliceLike) && !observeEscalated) continue;
    const entry: SliceExternalState = {};
    const knownNumber = prSnapshotNumber(s.pr);
    try {
      if (knownNumber !== null && openPrs) {
        // Known PR + a live open-PR probe: ride the cursor. Re-fetch the detail
        // (gh pr view + review-thread GraphQL) only when something may have moved;
        // otherwise leave `entry.pr` unset so the diff keeps the stored snapshot
        // and emits no event. This is the per-tick GraphQL fan-out the gate cuts.
        if (shouldRefetchKnownPr(s.pr, openPrs.get(knownNumber)) || knownNumber === forcedRecheckPr) {
          entry.pr = await deps.queryPr(sliceLike, state, repoPath);
        }
      } else {
        // No tracked PR number yet (discovery), or no probe to gate on (degrade to
        // the original always-observe path). queryPr skips when there's no number;
        // discovery then finds a freshly-opened PR by branch/output so the legate
        // sees it appear in its inbox uniformly. Observe for an implementing slice
        // (the original case) AND for an escalated slice with a known branch (#173):
        // an escalated/diverged slice may have an open PR from an EARLIER dispatch
        // that the legate must adopt on the next branch-collision — and it only
        // learns of it from this observation. Recovered (tombstoned, #238/#239)
        // slices are excluded; they are re-observed once the recovery's fresh
        // dispatch lands them back in hatchery-pending → implementing.
        let pr = await deps.queryPr(sliceLike, state, repoPath);
        const needsPrObservation =
          (!pr || pr.skipped) &&
          !(s.pr as any)?.number &&
          (s.stage === "implementing" || (s.stage === "escalated" && !!s.branch && !s.recovered));
        if (needsPrObservation && deps.discoverPr) {
          pr = (await deps.discoverPr(sliceLike, state, repoPath, sessionId)) ?? pr;
        }
        entry.pr = pr;
      }
    } catch (err: any) {
      if (err instanceof TesseraClientError) throw err;
      entry.pr = { error: err?.message || String(err) };
    }
    // Output observation needs a live session (Castra session output). Skip it
    // gracefully for an escalated slice with no session — there is no worker to
    // read from; the PR observation above is enough for the adopt path, and output
    // deltas resume once a fresh steward attaches.
    if (session) {
      try {
        entry.recentOutput = await deps.sessionOutput(sessionId);
      } catch (err: any) {
        entry.recentOutput = { output: "", error: err?.message || String(err) };
      }
    }
    perSlice[sliceId] = entry;
  }

  return {
    ts,
    statePresent: true,
    stateError: null,
    raw: state,
    slices: {},
    archived: {},
    repoPath,
    workerGroup: deps.meta.worker_group,
    sessions,
    sessionsById,
    workers,
    smithy: await senseSmithy(deps, state, repoPath),
    perSlice,
  };
}
