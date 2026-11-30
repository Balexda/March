import type { HandlerContext, HandlerResult, LoopState } from "../state/types.js";
import { emptyHandlerResult } from "../state/types.js";
import { dispatchSliceId } from "../pure/dispatch-id.js";
import {
  classifyReady,
  declinedArtifactPaths,
  declinedInputChanged,
  dispatchableReady,
  launchRetryPolicy,
  recoverableEscalations,
  recoveryTargetId,
} from "../pure/slice.js";
import { emitLoopSpan } from "../../../observability/loop-spans.js";
import { parseMs } from "../pure/self-heal.js";
import { buildQueueFrontier } from "../pure/waits-on.js";
import { isHardDownReason, parseAgentFailureReason } from "../spawn-breaker.js";

/**
 * Dispatch: turn smithy's layer-0 ready items into Hatchery codex spawns.
 *
 * Two-stage: assess() is PURE selection over the smithy-ready set that Stage 1
 * already computed (`state.smithy.ready`) plus the live-slice/archive dedup
 * matchers — it decides which items dispatch fresh, emitting nothing for items
 * already in-flight or archived (a prior MERGED archive that collides counts as
 * archived, so it is skipped, not auto-recovered: the partial-merge recovery
 * dispatch was deleted in #144 along with the rest of the loop's recovery
 * surgery). It ALSO selects bounded auto-recovery (#211): a still-ready item
 * whose deterministic slice is escalated for a recoverable class
 * (`hatchery_dispatch_failed`) and within the retry budget becomes a `recover`
 * decision instead of staying operator-only forever (the two sets are disjoint —
 * an escalated slice reads as in-flight, so it never appears as a fresh dispatch).
 * apply() first drains completed Hatchery jobs, then launches the selected spawns
 * (fresh and recovery). The spawn/completion I/O stays behind injected seams
 * ({@link DispatchDeps}) so the selection logic is unit-testable and the
 * orchestration is wired to the Hatchery client at the seam.
 */

export type DispatchDecision =
  | { kind: "dispatch"; sliceId: string; item: any }
  | { kind: "recover"; sliceId: string; item: any; attempt: number };

/** Result of draining the pending Hatchery dispatches (run inside apply). */
export interface CompletionResult {
  actions: any[];
  failures: any[];
  mutated: boolean;
  notifications?: { slice: any; sliceId: string; requestKey: string; reason: string; detail: string }[];
}

export interface LaunchResult {
  actions: any[];
  failures: any[];
  mutated: boolean;
  notifications?: { slice: any; sliceId: string; requestKey: string; reason: string; detail: string }[];
}

/** I/O seams — wired to the Hatchery client + git/events at the coordinator. */
export interface DispatchDeps {
  /** Drain pending Hatchery result files: complete / recover / escalate. */
  completePending: (state: any, ts: string) => Promise<CompletionResult>;
  /** Launch a fresh Hatchery codex spawn for a ready item; creates the slice. */
  launchDispatch: (state: any, ts: string, item: any, sliceId: string) => Promise<LaunchResult>;
  /** Bounded auto-recovery (#211): re-dispatch a recoverably-escalated slice,
   *  bumping its durable retry counter. Reuses the fresh-launch path. */
  recoverDispatch: (state: any, ts: string, item: any, sliceId: string, attempt: number) => Promise<LaunchResult>;
  /** Fire a legate-judgement request (idempotent by requestKey). */
  requestJudgement: (input: { ts: string; slice: any; sliceId: string; requestKey: string; reason: string; detail: string }) => Promise<any | null>;
  /**
   * Blob ids of repo-relative plan artifacts on the plan checkout's default
   * branch (Herald keeps it synced), in ONE read; `null` per path that does not
   * exist. Called only while an `agent_declined` hold is waiting, once per tick
   * for all of them, so the git call count stays flat. Absent → holds never
   * re-arm on their own (an operator requeue still does).
   */
  artifactRevisions?: (paths: readonly string[]) => Promise<Record<string, string | null> | null>;
}

/**
 * Pure: which ready items to dispatch. Live-slice dedup first, then the archive
 * skip (which subsumes the former partial-merge recovery case — a colliding
 * MERGED archive matches `alreadyArchivedSlice`, so it is skipped rather than
 * re-dispatched); everything else dispatches fresh. The selection is the shared
 * {@link dispatchableReady} (`pure/slice.ts`) so the "dispatchable now" metric
 * (#219) reports the same set this handler launches.
 */
export function assess(state: LoopState, rearmed: ReadonlySet<string> = new Set()): DispatchDecision[] {
  if (!state.smithy.ok) return [];
  const decisions: DispatchDecision[] = dispatchableReady(state.raw, state.smithy.ready).map((item) => ({
    kind: "dispatch" as const,
    sliceId: dispatchSliceId(item),
    item,
  }));
  // #211/#460: items wedged behind a recoverable escalation. No hard cap — paced
  // by exponential backoff + the AIMD rate inside recoverableEscalations, gated on
  // this tick's clock so a cooling-down slice is held back.
  for (const r of recoverableEscalations(state.raw, state.smithy.ready, parseMs(state.ts), rearmed)) {
    decisions.push({ kind: "recover", sliceId: r.sliceId, item: r.item, attempt: r.attempt });
  }
  return decisions;
}

export async function apply(_decisions: DispatchDecision[], ctx: HandlerContext, state: LoopState, deps: DispatchDeps): Promise<HandlerResult> {
  const res = emptyHandlerResult();
  if (!state.raw) return res;
  if (!state.raw.slices || typeof state.raw.slices !== "object") state.raw.slices = {};
  const ts = ctx.ts;

  // The default-branch sync is owned by Herald (#300, always on since #601); the
  // legate never fetches, so dispatch reads the local checkout as-is.

  // 1. Drain pending Hatchery dispatches (complete / recover / escalate).
  const completed = await deps.completePending(state.raw, ts);
  res.actions.push(...completed.actions);
  res.failures.push(...completed.failures);
  if (completed.mutated) res.mutated = true;
  await fireNotifications(deps, ts, completed.notifications, res);

  // Operator pause (#593): finish draining spawns already in flight (above), but
  // launch nothing new — neither a fresh dispatch nor a recovery re-dispatch —
  // until the operator resumes. Every other handler keeps running. The pause
  // guards only the launch loop, so a drained hard-down failure still feeds the
  // agent-health breaker below.

  // 2. Re-derive selection AFTER completion so a slice freed this tick isn't
  //    blocked by its own stale in-flight entry. Fresh dispatches launch a new
  //    slice; recovery re-dispatches a recoverably-escalated one (#211).
  //
  //    The GLOBAL concurrent-spawn cap (#313) throttles only FRESH dispatches: the
  //    shared budget is threaded across every profile in this tick, so the combined
  //    number of new spawns can't exceed the cap. Once the budget is exhausted the
  //    remaining dispatchable items are SKIPPED — no slice is created, so they stay
  //    dispatchable and launch a later tick as slots free (PRs merge/close).
  //    Recovery (#211) is a bounded, exceptional re-dispatch of an already-escalated
  //    slice and is deliberately NOT capped here, so a wedged slice's recovery is
  //    never starved by fresh-frontier pressure. The cap never alters the #289/#290
  //    dispatchable METRIC — `assess` still reports the true frontier.
  const budget = ctx.spawnBudget;
  // Step 2: an `agent_declined` hold re-arms once its plan changed on the default
  // branch. One read for every waiting hold, only while one is waiting.
  const rearmed = state.smithy.ok ? await rearmDeclinedHolds(state, ctx, deps) : new Set<string>();
  // #592: publish WHY each ready item did or didn't dispatch, classified with the
  // same matchers assess() uses at the same moment (after completion).
  const rows = state.smithy.ok ? classifyReady(state.raw, state.smithy.ready, parseMs(state.ts), rearmed) : null;
  // Paused (#593): nothing launches or re-dispatches, so report those rows as
  // paused. Archive, in-flight and backoff reasons still hold and are kept.
  if (rows && state.dispatchPaused) {
    for (const row of rows) if (row.decision === "dispatch" || row.decision === "recovery_due") row.decision = "paused";
  }
  for (const decision of state.dispatchPaused ? [] : assess(state, rearmed)) {
    let reserved = false;
    if (decision.kind === "dispatch" && budget) {
      if (budget.remaining <= 0) {
        budget.deferred += 1;
        const row = rows?.find((r) => r.sliceId === decision.sliceId && r.decision === "dispatch");
        if (row) row.decision = "spawn_cap";
        continue; // cap reached — defer (still dispatchable next tick)
      }
      budget.remaining -= 1; // optimistically reserve a slot for this fresh launch
      reserved = true;
    }
    const out =
      decision.kind === "recover"
        ? await deps.recoverDispatch(state.raw, ts, decision.item, decision.sliceId, decision.attempt)
        : await deps.launchDispatch(state.raw, ts, decision.item, decision.sliceId);
    // Refund the reservation if the launch did NOT actually queue a fresh spawn —
    // `launchDispatch` may instead escalate (dispatch threw) or adopt an existing
    // open PR on a branch collision (`adopt-pr`), neither of which creates a new
    // live spawn. Only the `dispatch` action consumes a global slot, so a failed/
    // adopted launch must not starve later profiles below the configured cap.
    if (reserved && budget && !out.actions.some((a: any) => a?.action === "dispatch")) {
      budget.remaining += 1;
    }
    res.actions.push(...out.actions);
    res.failures.push(...out.failures);
    if (out.mutated) res.mutated = true;
    await fireNotifications(deps, ts, out.notifications, res);
  }

  // `/queue` frontier (#queue-waits-on): annotate the final rows (after
  // spawn_cap / paused), add the layer-0 nodes dispatch skips, and say what each
  // layer-1 row waits on. Pure, from the graph already read this tick.
  if (rows) {
    const frontier = buildQueueFrontier(state.raw, state.smithy.status, state.smithy.ready, rows, ctx.meta?.profile || "<profile>");
    res.dispatchDecisions = frontier.items;
    res.queueBlocked = frontier.blocked;
  }

  // Feed the agent-health circuit-breaker from the un-gated failure list (see
  // tallyHardDownFailures): a hard-down `[agent_failure_reason]` marker means
  // the agent — not one slice — is the problem.
  const hardDown = tallyHardDownFailures(res.failures);
  if (hardDown > 0) res.hardDownFailures = hardDown;

  return res;
}

/**
 * Which `agent_declined` holds re-arm this tick: the ready items whose own slice
 * is held `until_input_changes` and whose task file or parent spec now has a
 * different blob on the default branch than the one it was declined at. A hold
 * that recorded no blobs (Hatchery could not read them) takes the current blobs
 * as its baseline — durably, via an updated `slice.escalated` — and re-arms on
 * the next change. A failed read re-arms nothing (the hold stays).
 */
export async function rearmDeclinedHolds(state: LoopState, ctx: HandlerContext, deps: DispatchDeps): Promise<Set<string>> {
  const rearmed = new Set<string>();
  const slices = state.raw?.slices && typeof state.raw.slices === "object" ? state.raw.slices : {};
  const held: { sliceId: string; slice: any; paths: string[] }[] = [];
  const ready = state.smithy.ready ?? [];
  for (const item of ready) {
    // The same target recovery uses: the item's id, or its pre-#599 id it owns.
    const sliceId = recoveryTargetId(slices, item, ready);
    if (!sliceId) continue;
    const slice = slices[sliceId];
    if (!slice || slice.stage !== "escalated" || slice.escalated_reason !== "hatchery_dispatch_failed") continue;
    if (launchRetryPolicy(slice) !== "until_input_changes") continue;
    // Operator RETRY NOW (step 3, via the recovery ladder): re-armed once without
    // a plan change. The flag lives on this incarnation's record, so the fresh
    // record the re-dispatch writes drops it and a second decline holds again.
    if (slice.operator_rearm === true) {
      rearmed.add(sliceId);
      emitLoopSpan({
        name: "legate.dispatch.rearm", traceKey: sliceId, root: false,
        attributes: { "march.failure_class": "agent_declined", "march.retry_policy": "until_input_changes", "march.rearm": "operator" },
      });
      continue;
    }
    const paths = declinedArtifactPaths(slice, item);
    if (paths.length) held.push({ sliceId, slice, paths });
  }
  if (held.length === 0 || !deps.artifactRevisions) return rearmed;
  let revisions: Record<string, string | null> | null = null;
  try {
    revisions = await deps.artifactRevisions([...new Set(held.flatMap((h) => h.paths))]);
  } catch {
    revisions = null;
  }
  if (!revisions) return rearmed;
  for (const { sliceId, slice, paths } of held) {
    const failure = slice.launch_failure;
    const recorded = failure?.evidence?.artifacts;
    if (!Array.isArray(recorded) || recorded.length === 0) {
      const artifacts = paths.map((path) => ({ path, blob: revisions[path] ?? null }));
      slice.launch_failure = { ...failure, evidence: { ...(failure?.evidence ?? {}), artifacts } };
      ctx.emitTransition?.({ type: "slice.escalated", sliceId, reason: "hatchery_dispatch_failed", failure: slice.launch_failure });
      continue;
    }
    if (declinedInputChanged(slice, revisions)) {
      rearmed.add(sliceId);
      ctx.log("[" + ctx.ts + "] dispatch " + sliceId + ": plan changed since the agent declined; re-dispatching once");
      emitLoopSpan({
        name: "legate.dispatch.rearm", traceKey: sliceId, root: false,
        attributes: { "march.failure_class": "agent_declined", "march.retry_policy": "until_input_changes" },
      });
    }
  }
  return rearmed;
}

async function fireNotifications(
  deps: DispatchDeps,
  ts: string,
  notifications: { slice: any; sliceId: string; requestKey: string; reason: string; detail: string }[] | undefined,
  res: HandlerResult,
): Promise<void> {
  for (const n of notifications || []) {
    const event = await deps.requestJudgement({ ts, slice: n.slice, sliceId: n.sliceId, requestKey: n.requestKey, reason: n.reason, detail: n.detail });
    if (event) {
      res.requests.push(event);
      res.mutated = true;
    }
  }
}

/**
 * Tally this tick's hard-down spawn failures for the circuit-breaker, reading the
 * `[agent_failure_reason]` marker off each recorded failure's `error`. Counts
 * from `res.failures` — the UN-gated source pushed on every dispatch failure —
 * rather than from notifications, which dispatch-ops suppresses while the #211
 * auto-recovery budget is still available. Counting off notifications would make
 * the agent invisible to the breaker for the first ~3 attempts of every slice at
 * outage onset (exactly when backpressure matters most).
 */
function tallyHardDownFailures(failures: any[]): number {
  let n = 0;
  for (const f of failures) {
    const reason = f?.agent_failure_reason ?? parseAgentFailureReason(String(f?.error ?? ""));
    if (reason && isHardDownReason(reason)) n += 1;
  }
  return n;
}
