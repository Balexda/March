import type { CoordinatorOutput } from "./coordinator.js";
import { formatBabysitActionLine, formatCleanupFailureLine, formatCleanupLine } from "./pure/format.js";

/**
 * The per-tick driver's output stage. The coordinator does the work and returns
 * counts + per-handler results; the heartbeat turns that into the durable
 * record: it builds the heartbeat NDJSON record (the surface /status reads),
 * appends every handler's action/failure events to the processor event + log
 * streams, snapshots the record for the HTTP server, and folds the metrics.
 *
 * All I/O is injected via {@link HeartbeatDeps} so the assembly is unit-testable;
 * the format helpers are the same pure functions the monolith used.
 */

export interface HeartbeatDeps {
  meta: { processor_name: string; paired_legate: string; processor_events_path: string; processor_log_path: string };
  heartbeatEventsPath: string;
  heartbeatLogPath: string;
  append: (path: string, event: any) => void;
  appendText: (path: string, line: string) => void;
  appendTextSilent: (path: string, line: string) => void;
  /** Snapshot the record for the HTTP /status endpoint. */
  setLastHeartbeat?: (record: any) => void;
  /** Fold the record into the OTel heartbeat metrics. */
  recordMetrics?: (record: any) => void;
}

/** Pure: the heartbeat NDJSON record (same field set as the pre-refactor loop). */
export function buildHeartbeatRecord(out: CoordinatorOutput, meta: { processor_name: string; paired_legate: string }): any {
  const t = out.tick;
  return {
    schema_version: 1,
    ts: t.ts,
    processor: meta.processor_name,
    paired_legate: meta.paired_legate,
    kind: "heartbeat",
    mode: "terminal-pr-maintenance",
    state_present: t.statePresent,
    state_error: t.stateError,
    slice_count: t.sliceCount,
    archived_slice_count: t.archivedSliceCount,
    workers: t.workers,
    cleanup_count: t.cleanupCount,
    cleanup_failure_count: t.cleanupFailureCount,
    ghost_cleanup_count: t.ghostCleanupCount,
    ghost_cleanup_failure_count: t.ghostCleanupFailureCount,
    ghost_cleanup_deferred_count: t.ghostCleanupDeferredCount,
    relaunch_count: t.relaunchCount,
    relaunch_failure_count: t.relaunchFailureCount,
    recovery_rate: t.recoveryRate,
    babysit_action_count: t.babysitActionCount,
    steward_nudge_count: t.stewardNudgeCount,
    steward_stranded_count: t.stewardStrandedCount,
    processor_request_count: t.processorRequestCount,
    dispatch_action_count: t.dispatchActionCount,
    dispatch_failure_count: t.dispatchFailureCount,
    dispatchable_count: t.queue.dispatchable,
    dispatchable_ready_count: t.dispatchableReadyCount,
    blocked_count: t.queue.blocked,
    pending_total: t.queue.total,
    slices_by_stage: t.slicesByStage,
    ready_to_merge_count: t.readyToMergeCount,
    waiting_on_approval_count: t.waitingOnApprovalCount,
    blocked_on_merge_state_count: t.blockedOnMergeStateCount,
    stranded_count: t.strandedCount,
    escalated_by_reason: t.escalatedByReason,
    pr_blocker_counts: t.prBlockerCounts,
    babysit_actions_by_kind: t.babysitActionsByKind,
    // Operator pause (#593): /status + the dispatch-paused gauge read these.
    dispatch_paused: out.state?.dispatchPaused ? true : false,
    ...(out.state?.dispatchPaused
      ? {
          dispatch_paused_since: out.state.dispatchPaused.ts,
          ...(out.state.dispatchPaused.reason ? { dispatch_paused_reason: out.state.dispatchPaused.reason } : {}),
        }
      : {}),
    ...(t.dispatchDecisionCounts ? { dispatch_decision_counts: t.dispatchDecisionCounts } : {}),
  };
}

export function runHeartbeat(out: CoordinatorOutput, deps: HeartbeatDeps): any {
  const { meta } = deps;
  const ts = out.tick.ts;
  const base = { schema_version: 1, ts, processor: meta.processor_name, paired_legate: meta.paired_legate };
  const event = (path: string, e: any) => deps.append(path, e);
  const log = (line: string) => deps.appendText(meta.processor_log_path, line);

  const record = buildHeartbeatRecord(out, meta);
  deps.append(deps.heartbeatEventsPath, record);
  deps.setLastHeartbeat?.(record);

  // Operator requeue (#588/#593) runs first in the pipeline; its actions are full
  // event objects (kind "requeue"; a failed attempt is a `requeue-failed` action,
  // so its failures list is not logged twice).
  for (const a of out.results.requeue?.actions ?? []) {
    event(meta.processor_events_path, { paired_legate: meta.paired_legate, ...a });
    log("[" + ts + "] " + a.action + " " + a.slice_id + (a.operator ? " (by " + a.operator + ")" : "") + ": " + (a.detail || ""));
  }
  // Operator merge-now (#593): its actions are full event objects (kind
  // "operator-merge"; a refusal or failed merge is an `operator-merge-refused`
  // action, so its failures list is not logged twice).
  for (const a of out.results.mergeNow?.actions ?? []) {
    event(meta.processor_events_path, { paired_legate: meta.paired_legate, ...a });
    log("[" + ts + "] " + a.action + " " + a.slice_id + ": " + (a.detail || ""));
  }
  // cleanup actions are already full event objects.
  for (const cleanup of out.results.cleanup.actions) {
    event(meta.processor_events_path, cleanup);
    log(formatCleanupLine(cleanup));
  }
  for (const failure of out.results.cleanup.failures) {
    event(meta.processor_events_path, { ...base, kind: "cleanup_failure", ...failure });
    log(formatCleanupFailureLine({ ts, ...failure }));
  }
  for (const a of out.results.ghost.actions) {
    event(meta.processor_events_path, { ...base, kind: "ghost_cleanup", action: a.action, session_id: a.sessionId, title: a.title, detail: a.detail });
    log("[" + ts + "] " + a.action + " " + a.sessionId + " " + (a.title || "") + ": " + a.detail);
  }
  // castra-recover runs after ghost-cleanup and before relaunch; keep its
  // action-log ordering consistent with the handler order within the tick.
  for (const a of out.results.castraRecover.actions) {
    event(meta.processor_events_path, { ...base, kind: "castra_recover", action: a.action, session_id: a.sessionId, detail: a.detail });
    log("[" + ts + "] " + a.action + " " + (a.sessionId || "") + ": " + a.detail);
  }
  for (const failure of out.results.castraRecover.failures) {
    event(meta.processor_events_path, { ...base, kind: "castra_recover_failure", action: failure.action, session_id: failure.sessionId, detail: failure.detail });
    log("[" + ts + "] castra-recover failed " + (failure.sessionId || "") + ": " + failure.detail);
  }
  for (const a of out.results.relaunch.actions) {
    event(meta.processor_events_path, { ...base, kind: "steward_relaunch", action: a.action, slice_id: a.sliceId, session_id: a.sessionId, ...(a.phase ? { phase: a.phase } : {}), detail: a.detail });
    log("[" + ts + "] " + a.action + " " + a.sliceId + ": " + a.detail);
  }
  for (const a of out.results.babysit.actions) {
    const e = {
      ...base, kind: "babysit_action", action: a.action, slice_id: a.sliceId, session_id: a.sessionId, pr_number: a.pr?.number ?? null, pr_url: a.pr?.url ?? null, detail: a.detail,
      // The Steward's review verdict behind a publish prompt or a failed-review hold.
      ...(typeof a.verdict === "string" && { verdict: a.verdict }),
    };
    event(meta.processor_events_path, e);
    log(formatBabysitActionLine(e));
  }
  for (const failure of out.results.babysit.failures) {
    event(meta.processor_events_path, { ...base, kind: "babysit_failure", ...failure });
    log(`[${ts}] babysit failed ${failure.slice_id || "unknown"}: ${failure.error}`);
  }
  // recovery runs before dispatch in the pipeline; append its actions here so the
  // action-log ordering matches the handler order within the tick (#238).
  const reviews = out.results.coderabbitRereview;
  for (const decision of [...(reviews?.actions ?? []), ...(reviews?.failures ?? [])]) {
    event(meta.processor_events_path, {
      ...base, kind: "review_request", reviewer: decision.reviewer, task_type: decision.taskType,
      outcome: decision.outcome, reason: decision.reason, rate_limit_hit: decision.rateLimitHit,
      action: decision.action, slice_id: decision.sliceId,
      pr_number: decision.pr?.number ?? null, pr_url: decision.pr?.url ?? null, detail: decision.detail,
    });
    log("[" + ts + "] " + decision.action + " " + decision.sliceId + ": " + decision.detail);
  }
  for (const a of out.results.recovery.actions) {
    event(meta.processor_events_path, { ...base, kind: "slice_recovery", action: a.action, slice_id: a.sliceId, detail: a.detail });
    log("[" + ts + "] " + a.action + " " + a.sliceId + ": " + a.detail);
  }
  // #173 adopt-from-fold runs between recovery and dispatch; keep its action-log
  // ordering consistent with the handler order within the tick.
  for (const a of out.results.adoptFromFold.actions) {
    event(meta.processor_events_path, { ...base, kind: "adopt_from_fold", action: a.action, slice_id: a.sliceId, session_id: a.sessionId, detail: a.detail });
    log("[" + ts + "] " + a.action + " " + a.sliceId + ": " + a.detail);
  }
  for (const a of out.results.dispatch.actions) {
    const isRecovery = a.action === "recovery_dispatch" || a.action === "direct_dispatch";
    const prefix = a.action === "recovery_dispatch" ? "recovery-dispatch" : a.action === "direct_dispatch" ? "direct-dispatch" : "dispatch";
    event(meta.processor_events_path, { ...base, kind: isRecovery ? "recovery_dispatch" : "dispatch_action", action: a.action, slice_id: a.sliceId, session_id: a.sessionId, detail: a.detail });
    log("[" + ts + "] " + prefix + " " + a.sliceId + ": " + a.detail);
  }

  // dependency-merge runs last and is not slice-scoped (Dependabot PRs).
  for (const a of out.results.dependencyMerge?.actions ?? []) {
    event(meta.processor_events_path, { ...base, kind: "dependency_merge", action: a.action, pr_number: a.pr?.number ?? null, pr_url: a.pr?.url ?? null, detail: a.detail });
    log("[" + ts + "] " + a.action + ": " + a.detail);
  }
  for (const failure of out.results.dependencyMerge?.failures ?? []) {
    event(meta.processor_events_path, { ...base, kind: "dependency_merge_failure", action: failure.action, pr_number: failure.pr?.number ?? null, pr_url: failure.pr?.url ?? null, detail: failure.detail });
    log("[" + ts + "] " + failure.action + ": " + failure.detail);
  }

  // pr-labels runs after dependency-merge; owned-label reconciliation, keyed by PR
  // (slice-linked PRs carry slice_id).
  for (const a of out.results.prLabels?.actions ?? []) {
    event(meta.processor_events_path, { ...base, kind: "pr_label", action: a.action, slice_id: a.sliceId, pr_number: a.pr ?? null, detail: a.detail });
    log("[" + ts + "] " + a.action + " #" + a.pr + ": " + a.detail);
  }
  for (const failure of out.results.prLabels?.failures ?? []) {
    event(meta.processor_events_path, { ...base, kind: "pr_label_failure", action: failure.action, slice_id: failure.sliceId, pr_number: failure.pr ?? null, detail: failure.detail });
    log("[" + ts + "] " + failure.action + (failure.pr ? " #" + failure.pr : "") + ": " + failure.detail);
  }

  deps.appendTextSilent(
    deps.heartbeatLogPath,
    `[${ts}] heartbeat slice_count=${record.slice_count} archived=${record.archived_slice_count} cleanups=${record.cleanup_count} ghost_cleanups=${record.ghost_cleanup_count} relaunches=${record.relaunch_count} babysit_actions=${record.babysit_action_count} steward_nudges=${record.steward_nudge_count} steward_stranded=${record.steward_stranded_count} stranded=${record.stranded_count} dispatches=${record.dispatch_action_count} processor_requests=${record.processor_request_count} workers=${JSON.stringify(record.workers)}${record.state_error ? " state_error=" + record.state_error : ""}`,
  );

  deps.recordMetrics?.(record);
  return record;
}
