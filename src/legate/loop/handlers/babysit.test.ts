/**
 * @l0 @deterministic @ci
 */
import { readFileSync } from "node:fs";
import { emptyMultiProfileState, foldEventsMulti, reduceMulti, type EventBody, type HeraldEvent } from "../../../herald/events.js";
import { validateEvent } from "../../../herald/service/routes.js";
import { rebuildWorkingState, senseFromHerald, type FoldDeps } from "../state/sense.js";
import { describe, expect, it, vi } from "vitest";
import {
  apply, assess, publishMessage, STRANDED_REVIEW_MESSAGE, strandedPublishMessage,
  type BabysitDeps, type BabysitDecision,
} from "./babysit.js";
import type { HandlerContext, LoopState } from "../state/types.js";

const NOW = "2026-05-20T01:00:00Z";
const T_30M_AGO = "2026-05-20T00:30:00Z"; // 30min before NOW

function loopState(over: Partial<LoopState> = {}): LoopState {
  return {
    ts: NOW,
    statePresent: true,
    stateError: null,
    raw: { slices: {}, repo: { default_branch: "main" } },
    slices: {},
    archived: {},
    repoPath: "/repo",
    workerGroup: "legate-workers",
    sessions: [],
    sessionsById: new Map(),
    workers: { waiting: 0, running: 0, idle: 0, error: 0, stopped: 0, other: 0 },
    smithy: { ok: true, ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } },
    perSlice: {},
    ...over,
  };
}

function ctx(): HandlerContext {
  return {
    meta: { processor_name: "loop", paired_legate: "legate", profile: "p" } as any,
    ts: NOW,
    castra: {} as any,
    broodTeardown: vi.fn(),
    emit: vi.fn(),
    emitTransition: vi.fn(),
    log: vi.fn(),
  };
}

function deps(over: Partial<BabysitDeps> = {}): BabysitDeps {
  return {
    sendMessage: vi.fn(async () => {}),
    requestJudgement: vi.fn(async (input) => ({ kind: "processor_request", ...input })),
    ...over,
  };
}

const session = (id: string, status: string) => ({ id, group: "legate-workers", status });
const kindsOf = (ds: BabysitDecision[]) => ds.map((d) => d.kind);

describe("babysit assess", () => {
  it("flags a login block from recent output", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "implementing" } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "API Error: 401 Invalid authentication credentials" } } },
    });
    expect(kindsOf(assess(state))).toEqual(["login-block"]);
  });

  it("escalates a worker in error state", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 1 } } },
      sessions: [session("w", "error")],
      perSlice: { s: { recentOutput: { output: "boom" } } },
    });
    expect(kindsOf(assess(state))).toEqual(["worker-error"]);
  });

  it("defers worker-error escalation while the worker is being auto-recovered (#316 review)", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 1 } } },
      // castra-recover (runs before babysit) marked this still-errored worker as
      // recovery_pending because its restart budget isn't exhausted yet.
      sessions: [{ id: "w", group: "legate-workers", status: "error", recovery_pending: true }],
      perSlice: { s: { recentOutput: { output: "boom" } } },
    });
    expect(kindsOf(assess(state))).toEqual([]);
  });

  it("skips running workers and clears stale worker-error markers", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 1 }, worker_error_last_seen_at: "x" } },
      sessions: [session("w", "running")],
      perSlice: { s: { recentOutput: { output: "" } } },
    });
    expect(kindsOf(assess(state))).toEqual(["clear-worker-error"]);
  });

  it("nudges a stranded steward stuck implementing with no PR", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "implementing", implementing_started_at: T_30M_AGO } },
      sessions: [session("w", "waiting")],
      perSlice: { s: { recentOutput: { output: "" } } },
    });
    // First nudge fires immediately at the threshold; the operator alert only
    // fires on a later re-nudge once steward_nudge_sent_at is set.
    const ds = assess(state);
    expect(ds[0]).toMatchObject({ kind: "steward-nudge", nudge: true, alert: false, nextCount: 1 });

    // Re-nudge past the 25-min alert budget → alert fires alongside the nudge.
    (state.slices.s as any).steward_nudge_sent_at = "2026-05-20T00:50:00Z"; // 10min ago > repeat interval
    (state.slices.s as any).steward_nudge_count = 1;
    expect(assess(state)[0]).toMatchObject({ kind: "steward-nudge", nudge: true, alert: true, nextCount: 2 });
  });

  it("snapshots then sends conflict-fix for a CONFLICTING PR", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "CONFLICTING", checks: "PASS" } } },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "conflict-fix"]);
  });

  it("sends review-fix when threads need response", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: T_30M_AGO } },
      sessions: [session("w", "idle")],
      perSlice: {
        s: {
          recentOutput: { output: "" },
          pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "PASS", unresolved_threads: [{ id: "t1", needs_response: true }] },
        },
      },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "review-fix"]);
  });

  it("sends comment-fix for an unacknowledged conversation (non-thread) comment", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: T_30M_AGO } },
      sessions: [session("w", "idle")],
      perSlice: {
        s: {
          recentOutput: { output: "" },
          pr: {
            number: 5,
            state: "OPEN",
            mergeable: "MERGEABLE",
            checks: "PASS",
            unresolved_threads: [],
            needs_response_count: 0,
            conversation_comments: [{ id: 11, author: "rev", body_preview: "please reconsider the spec", reacted_eyes: false }],
          },
        },
      },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "comment-fix"]);
  });

  it("does NOT send comment-fix for March's own [march-bot] conversation reply (#374)", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: T_30M_AGO } },
      sessions: [session("w", "idle")],
      perSlice: {
        s: {
          recentOutput: { output: "" },
          pr: {
            number: 5,
            state: "OPEN",
            mergeable: "MERGEABLE",
            checks: "PASS",
            unresolved_threads: [],
            needs_response_count: 0,
            // The steward posts under the same token as the reviewer, so only the
            // [march-bot] marker tells its own reply apart — no re-dispatch.
            conversation_comments: [
              { id: 12, author: "rev", body_preview: "[march-bot] Fixed in abc123: addressed the spec concern", reacted_eyes: false },
            ],
          },
        },
      },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("escalates a steward whose SELF-REPORT says awaiting_input (from the fold, not a scrape)", () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 346 } } },
      sessions: [session("w", "waiting")],
      perSlice: { s: { stewardReport: { status: "awaiting_input", summary: "How should I resolve the reviewer's concern?", classified: true }, pr: { number: 346, state: "OPEN", checks: "PASS" } } },
    });
    // Detection short-circuits before PR logic → no pr-snapshot, just the escalation.
    expect(kindsOf(assess(state))).toEqual(["steward-awaiting-input"]);
  });

  it("does NOT raise awaiting-input for a running steward: its report is the previous turn's", () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 346 } } },
      sessions: [session("w", "running")],
      perSlice: { s: { stewardReport: { status: "awaiting_input", summary: "How should I resolve the reviewer's concern?", classified: true }, pr: { number: 346, state: "OPEN", checks: "PASS" } } },
    });
    expect(assess(state)).toEqual([]);
  });

  it("does NOT escalate a steward whose self-report is a non-awaiting state (working)", () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 346 }, pr_open_at: T_30M_AGO } },
      sessions: [session("w", "waiting")],
      perSlice: { s: { stewardReport: { status: "working", classified: true }, pr: { number: 346, state: "OPEN", checks: "PASS", needs_response_count: 0 } } },
    });
    expect(kindsOf(assess(state))).not.toContain("steward-awaiting-input");
  });

  it("clears the awaiting-input escalation when the steward reports a non-awaiting state", () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "escalated", escalated_reason: "steward_awaiting_input", steward_awaiting_input_at: T_30M_AGO, pre_awaiting_stage: "pr-open", pr: { number: 346 } } },
      sessions: [session("w", "waiting")],
      perSlice: { s: { stewardReport: { status: "working", classified: true }, pr: { number: 346, state: "OPEN", checks: "PASS" } } },
    });
    expect(kindsOf(assess(state))).toContain("steward-awaiting-clear");
  });

  it("escalates a parked steward that ignored a comment-fix as steward-stuck", () => {
    const state = loopState({
      slices: {
        s: {
          worker_session_id: "w",
          stage: "pr-in-fix",
          pr: { number: 5 },
          pr_open_at: T_30M_AGO,
          last_processor_action: "comment-fix",
          last_processor_action_at: T_30M_AGO, // 30min ago > grace
          comment_fix_head_sha: "abc",
        },
      },
      sessions: [session("w", "waiting")], // parked
      perSlice: {
        s: {
          recentOutput: { output: "" },
          // :eyes:'d comment + head unchanged since dispatch → steward did nothing.
          pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "PASS", needs_response_count: 0, head_sha: "abc", conversation_comments: [{ id: 11, reacted_eyes: true }] },
        },
      },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "steward-stuck"]);
  });

  it("holds a steward-stuck slice (no further action) until a push, then unsticks", () => {
    const base = (head: string) =>
      loopState({
        slices: { s: { worker_session_id: "w", stage: "escalated", steward_stuck_at: T_30M_AGO, steward_stuck_head_sha: "abc", pr: { number: 5 } } },
        sessions: [session("w", "waiting")],
        perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", checks: "PASS", needs_response_count: 0, head_sha: head } } },
      });
    // Head unchanged → latched, no decisions (besides the snapshot).
    expect(kindsOf(assess(base("abc")))).toEqual(["pr-snapshot"]);
    // Head advanced (steward pushed) → unstick.
    expect(kindsOf(assess(base("def")))).toContain("steward-unstuck");
  });

  it("does NOT re-dispatch a conversation comment already acknowledged (:eyes:) or already dispatched (seen-set)", async () => {
    const mkState = (over: any) =>
      loopState({
        slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: T_30M_AGO, ...over } },
        sessions: [session("w", "idle")],
        perSlice: {
          s: {
            recentOutput: { output: "" },
            pr: {
              number: 5,
              state: "OPEN",
              mergeable: "MERGEABLE",
              checks: "PASS",
              needs_response_count: 0,
              conversation_comments: [{ id: 11, author: "rev", body_preview: "x", reacted_eyes: over.reacted_eyes ?? false }],
            },
          },
        },
      });
    // :eyes: already on the comment → filtered out by commentsNeedingResponse.
    expect(kindsOf(assess(mkState({ reacted_eyes: true })))).toEqual(["pr-snapshot"]);
    // Not :eyes:'d but already in the dispatched seen-set → no fresh dispatch.
    expect(kindsOf(assess(mkState({ comment_fix_seen_comment_ids: ["11"] })))).toEqual(["pr-snapshot"]);
  });

  it("dispatches a steward ci-fix on the first failing CI, before any legate judgement (#303)", async () => {
    const state = loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "FAIL", needs_response_count: 0, head_sha: "sha1" } } },
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "ci-fix"]);
    expect(assess(state).find((d) => d.kind === "ci-fix")).toMatchObject({ attempt: 1, notify: false });
  });

  it("holds (no re-dispatch) while inside the ci-recovery backoff window (#506)", () => {
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "ci-recovery:s": 1 },
        ci_recovery_backoff_until: { s: Date.parse(NOW) + 60_000 }, // 1min out
      },
      slices: { s: { worker_session_id: "w", stage: "pr-in-rerun", pr: { number: 5 }, ci_recovery_head_sha: "sha1" } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "FAIL", needs_response_count: 0, head_sha: "sha1" } } },
    });
    // A pr-snapshot still records state, but the ci-fix is held while cooling down.
    expect(assess(state).filter((d) => d.kind === "ci-fix")).toEqual([]);
  });

  it("re-dispatches ci-fix on a NEW failing head SHA once the window elapses, bumping the attempt (#506)", () => {
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "ci-recovery:s": 1 },
        ci_recovery_backoff_until: { s: Date.parse(NOW) - 1000 }, // eligible
      },
      slices: { s: { worker_session_id: "w", stage: "pr-in-rerun", pr: { number: 5 }, ci_recovery_head_sha: "shaPREV" } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "FAIL", needs_response_count: 0, head_sha: "shaNEW" } } },
    });
    expect(assess(state).find((d) => d.kind === "ci-fix")).toMatchObject({ attempt: 2, notify: false });
  });

  it("re-pokes the SAME failing head SHA past the window WITHOUT burning a fresh attempt (#506)", () => {
    // CI re-ran the same commit and it's still red. Past the window we re-poke the
    // (likely parked) steward, but the attempt count stays put — a re-run must not
    // march the count toward the notify threshold.
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "ci-recovery:s": 2 },
        ci_recovery_backoff_until: { s: Date.parse(NOW) - 1000 }, // eligible
      },
      slices: { s: { worker_session_id: "w", stage: "pr-in-rerun", pr: { number: 5 }, ci_recovery_head_sha: "sha1" } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "MERGEABLE", checks: "FAIL", needs_response_count: 0, head_sha: "sha1" } } },
    });
    expect(assess(state).find((d) => d.kind === "ci-fix")).toMatchObject({ attempt: 2, notify: false });
  });

  it("holds (no re-dispatch) while inside the conflict-recovery backoff window (#504)", () => {
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "conflict-recovery:s": 1 },
        conflict_recovery_backoff_until: { s: Date.parse(NOW) + 60_000 }, // 1min out
      },
      slices: { s: { worker_session_id: "w", stage: "pr-resolving-conflicts", pr: { number: 5 } } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "CONFLICTING", checks: "PASS" } } },
    });
    // A pr-snapshot still records state, but the conflict-fix is held while cooling down.
    expect(assess(state).filter((d) => d.kind === "conflict-fix")).toEqual([]);
  });

  it("re-dispatches conflict-fix once the backoff window elapses, bumping the attempt (#504)", () => {
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "conflict-recovery:s": 1 },
        conflict_recovery_backoff_until: { s: Date.parse(NOW) - 1000 }, // eligible
      },
      slices: { s: { worker_session_id: "w", stage: "pr-resolving-conflicts", pr: { number: 5 } } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "CONFLICTING", checks: "PASS" } } },
    });
    expect(assess(state).find((d) => d.kind === "conflict-fix")).toMatchObject({ attempt: 2, notify: false });
  });

  it("ignores a stale backoff window on a RE-CREATED conflict when the last snapshot had cleared (#504, Codex)", () => {
    // Prior episode resolved into a NON-conflict (MERGEABLE) but the PR then sat on
    // another blocker, so the all-clear reset never ran and a 6h-plateau backoff
    // window + high attempt count linger. A new conflict (base moved) must re-probe
    // immediately as attempt 1, not honor the stale window.
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "conflict-recovery:s": 8 },
        conflict_recovery_backoff_until: { s: Date.parse(NOW) + 6 * 3_600_000 }, // 6h out
      },
      slices: { s: { worker_session_id: "w", stage: "pr-resolving-conflicts", pr: { number: 5, mergeable: "MERGEABLE" } } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: { number: 5, state: "OPEN", mergeable: "CONFLICTING", checks: "PASS" } } },
    });
    expect(assess(state).find((d) => d.kind === "conflict-fix")).toMatchObject({ attempt: 1, notify: false });
  });
});

describe("babysit auto-merge gate", () => {
  const clearPr = (over: Record<string, unknown> = {}) => ({
    number: 5,
    url: "u",
    state: "OPEN",
    mergeable: "MERGEABLE",
    checks: "PASS",
    needs_response_count: 0,
    head_sha: "abc123",
    merge_state_status: "clean",
    human_approval_count: 0,
    changes_requested_count: 0,
    ...over,
  });
  const allClearState = (over: Record<string, unknown> = {}, sliceOver: Record<string, unknown> = {}) =>
    loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, command: "smithy.forge", ...sliceOver } },
      sessions: [session("w", "idle")],
      perSlice: { s: { recentOutput: { output: "" }, pr: clearPr(over) } },
    });

  it("cold start (#600): an answered-but-unresolved thread and no pr_open_at still auto-merges, no review-fix", () => {
    const answered = {
      id: "t1",
      needs_response: false,
      last_comment_at: "2026-05-20T00:50:00Z",
      comments: [{ id: "c1" }, { id: "c2" }],
    };
    const state = allClearState({ human_approval_count: 1, unresolved_threads: [answered] });
    state.sessions = [session("w", "stopped")];
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("auto-merges an all-clear PR that has a human approval (default policy)", () => {
    const state = allClearState({ human_approval_count: 1 });
    const ds = assess(state);
    expect(kindsOf(ds)).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("does NOT auto-merge an all-clear PR with zero approvals (default requires approval)", () => {
    const state = allClearState({ human_approval_count: 0 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("does NOT auto-merge on an aggregate bot count alone", () => {
    const state = allClearState({ human_approval_count: 0, bot_approval_count: 1 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  const codeRabbitApproval = {
    login: "coderabbitai",
    author_kind: "bot",
    state: "APPROVED",
    commit_sha: "abc123",
    submitted_at: NOW,
  };
  it.each([
    ["forge", [codeRabbitApproval], true],
    ["forge", [{ ...codeRabbitApproval, commit_sha: "old" }], false],
    ["forge", [{ ...codeRabbitApproval, login: "another-bot" }], false],
    ["mark", [codeRabbitApproval], false],
    ["render", [codeRabbitApproval], false],
    ["spark", [codeRabbitApproval], false],
    ["ignite", [codeRabbitApproval], false],
    ["fix", [codeRabbitApproval], false],
    ["strike", [codeRabbitApproval], false],
    ["unknown", [codeRabbitApproval], false],
    ["cut", [], true],
  ] as const)("applies the %s merge gate to observed reviews (%j, merge=%s)", async (verb, reviews, merges) => {
    const state = allClearState({ reviews, reviews_complete: true }, { command: "smithy." + verb });
    const mergePr = vi.fn(async () => ({ merged: true, mergeSha: "deadbeef" }));
    await apply(assess(state), ctx(), state, deps({ mergePr }));
    if (merges) {
      expect(mergePr).toHaveBeenCalledWith({ prNumber: 5, headSha: "abc123", repoPath: "/repo", sliceId: "s" });
      expect(state.slices.s.stage).toBe("merged");
    } else {
      expect(mergePr).not.toHaveBeenCalled();
      expect(state.slices.s.stage).toBe("pr-open");
    }
  });

  it("accepting bot approvals still needs one: zero approvals does NOT auto-merge", () => {
    const state = allClearState({ human_approval_count: 0, bot_approval_count: 0 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("a human changes-requested still blocks a bot-approved PR", () => {
    const state = allClearState({
      reviews: [
        codeRabbitApproval,
        { login: "alice", author_kind: "human", state: "CHANGES_REQUESTED", commit_sha: "old", submitted_at: NOW },
      ],
    });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("does NOT auto-merge when an approval exists but a change is requested (default)", () => {
    const state = allClearState({ human_approval_count: 1, changes_requested_count: 1 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("auto-merges a cut PR with zero approvals under the built-in policy", () => {
    const state = allClearState(
      { human_approval_count: 0 },
      { command: "smithy.cut" },
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("only bypasses changes-requested with an explicit verb override", () => {
    const state = allClearState({ changes_requested_count: 1 }, { command: "smithy.cut" });
    state.mergePolicy = { defaults: { changesRequested: false } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
    state.mergePolicy = { byTaskType: { cut: { changesRequested: false } } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("derives the cut verb from the branch when command is absent (cold-start fold)", () => {
    // The Herald fold is thin and drops `command`; the gate must still relax via
    // the fold-durable branch `smithy/cut/…`.
    const state = allClearState(
      { human_approval_count: 0 },
      { command: undefined, branch: "smithy/cut/01-spawn-f3-s6" },
    );
    state.mergePolicy = { byTaskType: { cut: { approval: false } } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("derives the cut verb from the sliceId suffix when command and branch are absent", () => {
    const state = loopState({
      slices: { "01-spawn-f3-s6-cut": { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } } },
      sessions: [session("w", "idle")],
      perSlice: { "01-spawn-f3-s6-cut": { recentOutput: { output: "" }, pr: clearPr({ human_approval_count: 0 }) } },
    });
    state.mergePolicy = { byTaskType: { cut: { approval: false } } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("does NOT relax a non-cut PR under a cut-only policy", () => {
    const state = allClearState({ human_approval_count: 0 }, { command: "smithy.forge" });
    state.mergePolicy = { byTaskType: { cut: { approval: false } } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("does NOT auto-merge without a head_sha to pin", () => {
    const state = allClearState({ human_approval_count: 1, head_sha: null });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("does NOT auto-merge unless GitHub's merge state is clean", () => {
    for (const mss of ["blocked", "behind", "draft", "unstable", "unknown", null]) {
      const state = allClearState({ human_approval_count: 1, merge_state_status: mss });
      expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
    }
  });

  it("auto-merges a PR with NO checks (checks=NONE) when otherwise all-clear", () => {
    // A docs-only PR that triggers no CI sits at checks=NONE permanently; the old
    // `=== "PASS"` gate stranded it forever despite being MERGEABLE/CLEAN with no
    // open threads. NONE is now accepted as the all-clear CI precondition.
    const state = allClearState({ checks: "NONE", human_approval_count: 1 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("auto-merges a no-checks cut PR with zero approvals under the cut policy (the live #387 case)", () => {
    const state = allClearState(
      { checks: "NONE", human_approval_count: 0 },
      { command: "smithy.cut" },
    );
    state.mergePolicy = { byTaskType: { cut: { approval: false } } };
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "pr-auto-merge"]);
  });

  it("does NOT auto-merge a no-checks PR when GitHub's merge state is not clean (guards transient NONE)", () => {
    // NONE also briefly means "checks not registered yet" for a PR that will run
    // CI; GitHub keeps merge_state_status non-clean while required checks are
    // pending/blocked, so the merge stays gated.
    const state = allClearState({ checks: "NONE", human_approval_count: 1, merge_state_status: "blocked" });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("still does NOT auto-merge while checks are PENDING (not yet a verdict)", () => {
    const state = allClearState({ checks: "PENDING", human_approval_count: 1 });
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("apply pr-auto-merge calls mergePr with the pinned head SHA and marks the slice merged", async () => {
    const slice = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, command: "smithy.cut" };
    const state = loopState({ slices: { s: slice } });
    const mergePr = vi.fn(async () => ({ merged: true, mergeSha: "deadbeef" }));
    const d: BabysitDecision = { kind: "pr-auto-merge", sliceId: "s", sessionId: "w", pr: { number: 5, url: "u", head_sha: "abc123" }, key: "k" };
    const res = await apply([d], ctx(), state, deps({ mergePr }));
    expect(mergePr).toHaveBeenCalledWith({ prNumber: 5, headSha: "abc123", repoPath: "/repo", sliceId: "s" });
    expect((state.slices.s as any).stage).toBe("merged");
    expect((state.slices.s as any).pr.state).toBe("MERGED");
    expect(res.actions.map((a) => a.action)).toContain("pr-auto-merge");
  });

  it("apply pr-auto-merge escalates and does not advance stage when the merge fails", async () => {
    const slice = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, command: "smithy.cut" };
    const state = loopState({ slices: { s: slice } });
    const mergePr = vi.fn(async () => ({ merged: false, error: "head sha mismatch" }));
    const requestJudgement = vi.fn(async (input) => ({ kind: "processor_request", ...input }));
    const d: BabysitDecision = { kind: "pr-auto-merge", sliceId: "s", sessionId: "w", pr: { number: 5, url: "u", head_sha: "abc123" }, key: "k" };
    await apply([d], ctx(), state, deps({ mergePr, requestJudgement }));
    expect((state.slices.s as any).stage).toBe("pr-open");
    expect(requestJudgement).toHaveBeenCalledWith(expect.objectContaining({ reason: "auto_merge_failed" }));
  });

  it("apply pr-auto-merge escalates when no merge seam is configured", async () => {
    const slice = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const requestJudgement = vi.fn(async (input) => ({ kind: "processor_request", ...input }));
    const d: BabysitDecision = { kind: "pr-auto-merge", sliceId: "s", sessionId: "w", pr: { number: 5, url: "u", head_sha: "abc123" }, key: "k" };
    await apply([d], ctx(), state, deps({ mergePr: undefined, requestJudgement }));
    expect(requestJudgement).toHaveBeenCalledWith(expect.objectContaining({ reason: "auto_merge_unconfigured" }));
  });
});

describe("babysit apply", () => {
  it("conflict-fix sends the prompt, advances stage, records the action", async () => {
    const slice = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const c = ctx();
    const d = deps();
    const res = await apply([{ kind: "conflict-fix", sliceId: "s", sessionId: "w", pr: { number: 5 }, key: "k", message: "MSG", attempt: 1, notify: false }], c, state, d);
    expect(d.sendMessage).toHaveBeenCalledWith("w", "MSG", "s");
    expect(slice.stage).toBe("pr-resolving-conflicts");
    expect((slice as any).last_processor_action_key).toBe("k");
    expect(res.actions[0]).toMatchObject({ action: "conflict-fix" });
    // #175: a Herald slice.stage.changed transition event accompanies the move.
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "s", stage: "pr-resolving-conflicts" });
    // #504 self-heal: the attempt is recorded durably and a backoff window scheduled.
    expect(state.raw.transient_retry_counts["conflict-recovery:s"]).toBe(1);
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "conflict-recovery:s", count: 1 });
    expect(state.raw.conflict_recovery_backoff_until.s).toBeGreaterThan(Date.parse(NOW));
  });

  it("ci-fix sends the prompt, advances stage, and records the self-heal attempt (#506)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const c = ctx();
    const d = deps();
    const res = await apply([{ kind: "ci-fix", sliceId: "s", sessionId: "w", pr: { number: 5, head_sha: "sha1" }, key: "k", message: "MSG", detail: "x", attempt: 1, notify: false }], c, state, d);
    expect(d.sendMessage).toHaveBeenCalledWith("w", "MSG", "s");
    expect(slice.stage).toBe("pr-in-rerun");
    expect(slice.last_processor_action_key).toBe("k");
    expect(res.actions[0]).toMatchObject({ action: "ci-fix" });
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "s", stage: "pr-in-rerun" });
    // #506 self-heal: the attempt is recorded durably, the SHA it reflects is
    // stamped, and a backoff window is scheduled.
    expect(state.raw.transient_retry_counts["ci-recovery:s"]).toBe(1);
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "ci-recovery:s", count: 1 });
    expect(slice.ci_recovery_head_sha).toBe("sha1");
    expect(state.raw.ci_recovery_backoff_until.s).toBeGreaterThan(Date.parse(NOW));
  });

  it("ci-fix that fails to send escalates instead of advancing stage or recording an attempt (#506)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const d = deps({
      sendMessage: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const res = await apply([{ kind: "ci-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", attempt: 1, notify: false }], ctx(), state, d);
    expect(slice.stage).toBe("pr-open"); // not advanced
    expect(state.raw.transient_retry_counts?.["ci-recovery:s"]).toBeUndefined(); // attempt not counted
    expect(res.requests).toHaveLength(1);
    expect(res.actions).toHaveLength(0);
  });

  it("ci-fix at the notify threshold fires a one-time operator request but keeps retrying (#506)", async () => {
    const state = loopState({ slices: { s: { worker_session_id: "w", stage: "pr-in-rerun", pr: { number: 5 } } } });
    const d = deps();
    const res = await apply([{ kind: "ci-fix", sliceId: "s", sessionId: "w", pr: { number: 5, head_sha: "sha3" }, key: "k3", message: "MSG", detail: "x", attempt: 3, notify: true }], ctx(), state, d);
    expect(d.sendMessage).toHaveBeenCalled(); // still re-dispatched (not a give-up)
    const notify = res.requests.find((r: any) => r.reason === "CI still failing after repeated auto-fix attempts");
    expect(notify).toBeTruthy();
    // Keyed by the failing head SHA so a re-created failure after an all-clear
    // reset (which doesn't clear last_processor_request_key) notifies again.
    expect(notify.requestKey).toContain("sha3");
    expect(state.raw.transient_retry_counts["ci-recovery:s"]).toBe(3);
  });

  it("comment-fix sends the prompt, marks the comment seen, posts the :eyes: ack, and advances stage", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const c = ctx();
    const reactToComment = vi.fn(async () => {});
    const d = deps({ reactToComment });
    const res = await apply(
      [{ kind: "comment-fix", sliceId: "s", sessionId: "w", pr: { number: 5 }, key: "k", message: "MSG", detail: "x", commentIds: ["11"] }],
      c,
      state,
      d,
    );
    expect(d.sendMessage).toHaveBeenCalledWith("w", "MSG", "s");
    expect(slice.stage).toBe("pr-in-fix");
    expect(slice.comment_fix_seen_comment_ids).toEqual(["11"]);
    expect(reactToComment).toHaveBeenCalledWith({ commentId: "11", content: "eyes", repoPath: "/repo", sliceId: "s" });
    expect(res.actions[0]).toMatchObject({ action: "comment-fix" });
    expect(c.emitTransition).toHaveBeenCalledWith({
      type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
      handledFeedback: expect.objectContaining({ kind: "conversation", commentIds: ["11"], dispatchKey: expect.any(String) }),
    });
  });

  it("comment-fix that fails to send escalates and does NOT mark the comment seen (retries next tick)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const reactToComment = vi.fn(async () => {});
    const d = deps({
      sendMessage: vi.fn(async () => {
        throw new Error("down");
      }),
      reactToComment,
    });
    const res = await apply(
      [{ kind: "comment-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", commentIds: ["11"] }],
      ctx(),
      state,
      d,
    );
    expect(slice.stage).toBe("pr-open"); // not advanced
    expect(slice.comment_fix_seen_comment_ids).toBeUndefined(); // not recorded → retried
    expect(reactToComment).not.toHaveBeenCalled(); // no ack on a failed send
    expect(res.requests).toHaveLength(1);
    expect(res.actions).toHaveLength(0);
  });

  it("comment-fix tolerates a missing reactToComment seam (best-effort ack)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const d = deps({ reactToComment: undefined });
    const res = await apply(
      [{ kind: "comment-fix", sliceId: "s", sessionId: "w", pr: { number: 5 }, key: "k", message: "MSG", detail: "x", commentIds: ["11"] }],
      ctx(),
      state,
      d,
    );
    expect(slice.stage).toBe("pr-in-fix");
    expect(slice.comment_fix_seen_comment_ids).toEqual(["11"]);
    expect(res.actions[0]).toMatchObject({ action: "comment-fix" });
  });

  it("steward-stuck apply escalates the slice (visible) AND fires a judgement request", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-in-fix", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const c = ctx();
    const res = await apply(
      [{ kind: "steward-stuck", sliceId: "s", sessionId: "w", pr: { number: 5, head_sha: "abc" }, requestKey: "rk", reason: "steward_unresponsive_after_comment_fix", detail: "parked, no push" }],
      c,
      state,
      deps(),
    );
    expect(slice.stage).toBe("escalated");
    expect(slice.escalated_reason).toBe("steward_stuck");
    expect(slice.steward_stuck_at).toBe(NOW);
    expect(slice.steward_stuck_head_sha).toBe("abc");
    expect(res.requests).toHaveLength(1); // judgement request still fired (for the future legate-agent)
    expect(res.actions[0]).toMatchObject({ action: "steward-stuck" });
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.escalated", sliceId: "s", reason: "steward_stuck" });
  });

  it("steward-unstuck apply clears the escalation back to pr-open", async () => {
    const slice: any = { worker_session_id: "w", stage: "escalated", escalated_reason: "steward_stuck", steward_stuck_at: NOW, steward_stuck_head_sha: "abc", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const res = await apply([{ kind: "steward-unstuck", sliceId: "s", sessionId: "w", pr: { number: 5 } }], ctx(), state, deps());
    expect(slice.stage).toBe("pr-open");
    expect(slice.steward_stuck_at).toBeUndefined();
    expect(slice.escalated_reason).toBeUndefined();
    expect(res.actions[0]).toMatchObject({ action: "steward-unstuck" });
  });

  it("steward-awaiting-input apply escalates the slice (visible) + saves prior stage", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 346 } };
    const state = loopState({ slices: { s: slice } });
    const c = ctx();
    const res = await apply([{ kind: "steward-awaiting-input", sliceId: "s", sessionId: "w", detail: 'awaiting: "How should I resolve…?"' }], c, state, deps());
    expect(slice.stage).toBe("escalated");
    expect(slice.escalated_reason).toBe("steward_awaiting_input");
    expect(slice.steward_awaiting_input_at).toBe(NOW);
    expect(slice.pre_awaiting_stage).toBe("pr-open");
    expect(res.actions[0]).toMatchObject({ action: "steward-awaiting-input" });
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.escalated", sliceId: "s", reason: "steward_awaiting_input" });
  });

  it("steward-awaiting-clear apply restores the prior stage", async () => {
    const slice: any = { worker_session_id: "w", stage: "escalated", escalated_reason: "steward_awaiting_input", steward_awaiting_input_at: NOW, pre_awaiting_stage: "pr-open" };
    const state = loopState({ slices: { s: slice } });
    await apply([{ kind: "steward-awaiting-clear", sliceId: "s", sessionId: "w" }], ctx(), state, deps());
    expect(slice.stage).toBe("pr-open");
    expect(slice.steward_awaiting_input_at).toBeUndefined();
    expect(slice.escalated_reason).toBeUndefined();
  });

  it("review-fix that fails to send escalates instead of advancing stage", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", pr: { number: 5 } };
    const state = loopState({ slices: { s: slice } });
    const d = deps({
      sendMessage: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const res = await apply([{ kind: "review-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", threadIds: ["t1"], commentIds: ["c1"] }], ctx(), state, d);
    expect(slice.stage).toBe("pr-open"); // not advanced
    expect(res.requests).toHaveLength(1);
    expect(res.actions).toHaveLength(0);
  });

  it("worker-error sets markers and fires a deduped judgement request", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open" };
    const state = loopState({ slices: { s: slice } });
    const d = deps();
    const res = await apply([{ kind: "worker-error", sliceId: "s", sessionId: "w", requestKey: "rk", detail: "d" }], ctx(), state, d);
    expect(slice.worker_error_detected_at).toBe(NOW);
    expect(d.requestJudgement).toHaveBeenCalled();
    expect(res.requests).toHaveLength(1);
  });

  it("steward-nudge (no alert) sends the prod and records only a steward-nudge action", async () => {
    const slice: any = { worker_session_id: "w", stage: "implementing" };
    const state = loopState({ slices: { s: slice } });
    const d = deps();
    const res = await apply(
      [{ kind: "steward-nudge", sliceId: "s", sessionId: "w", nudge: true, alert: false, nextCount: 1, detail: "n", alertRequestKey: "ak", alertDetail: "ad", message: "nudge text" }],
      ctx(),
      state,
      d,
    );
    expect(d.sendMessage).toHaveBeenCalledWith("w", "nudge text", "s");
    expect(slice.steward_nudge_count).toBe(1);
    expect(res.actions.map((a) => a.action)).toEqual(["steward-nudge"]);
    expect(res.requests).toHaveLength(0);
  });

  it("steward-nudge does NOT record an action when the send fails (no phantom nudges)", async () => {
    const slice: any = { worker_session_id: "w", stage: "implementing" };
    const state = loopState({ slices: { s: slice } });
    const d = deps({
      sendMessage: vi.fn(async () => {
        throw new Error("castra down");
      }),
    });
    const res = await apply(
      [{ kind: "steward-nudge", sliceId: "s", sessionId: "w", nudge: true, alert: false, nextCount: 1, detail: "n", alertRequestKey: "ak", alertDetail: "ad", message: "nudge text" }],
      ctx(),
      state,
      d,
    );
    // Send threw → no nudge counted, counters untouched; the next tick retries.
    expect(res.actions).toHaveLength(0);
    expect(slice.steward_nudge_count).toBeUndefined();
    expect(slice.steward_nudge_sent_at).toBeUndefined();
  });

  it("steward-nudge with alert records nudge + a distinct steward-stranded escalation", async () => {
    const slice: any = { worker_session_id: "w", stage: "implementing" };
    const state = loopState({ slices: { s: slice } });
    const d = deps();
    const res = await apply(
      [{ kind: "steward-nudge", sliceId: "s", sessionId: "w", nudge: true, alert: true, nextCount: 2, detail: "n", alertRequestKey: "ak", alertDetail: "ad", message: "nudge text" }],
      ctx(),
      state,
      d,
    );
    expect(slice.steward_stranded_escalated_at).toBe(NOW);
    expect(res.actions.map((a) => a.action)).toEqual(["steward-nudge", "steward-stranded"]);
    // The escalation fires a deduped judgement request for the operator.
    expect(d.requestJudgement).toHaveBeenCalled();
    expect(res.requests).toHaveLength(1);
  });
});

// #224: review-fix must dedup by review-comment id, not last_comment_at, so a
// steward addressing a thread (push + reply) cannot re-arm /smithy.fix forever.
describe("babysit review-fix comment-id dedup (#224)", () => {
  const prWith = (over: Record<string, any>) => ({
    number: 5,
    state: "OPEN",
    mergeable: "MERGEABLE",
    checks: "PASS",
    ...over,
  });
  const reviewState = (sliceOver: Record<string, any>, threads: any[], status = "idle") =>
    loopState({
      slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: T_30M_AGO, ...sliceOver } },
      sessions: [session("w", status)],
      perSlice: { s: { recentOutput: { output: "" }, pr: prWith({ unresolved_threads: threads }) } },
    });

  it("does not re-fire when every needed-thread comment id is already seen", () => {
    // The thread is still unresolved + needs_response, but its only comment was
    // already dispatched for (the steward fixed/declined + replied, no new id).
    const state = reviewState(
      { review_fix_seen_comment_ids: ["c1"] },
      [{ id: "t1", needs_response: true, comment_ids: ["c1"] }],
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("treats the steward's own reply (a seen id) as no new work", () => {
    // c2 is the steward's reply; both ids are already in the seen set, so the
    // reply does not re-arm the dispatch for the thread.
    const state = reviewState(
      { review_fix_seen_comment_ids: ["c1", "c2"] },
      [{ id: "t1", needs_response: true, comment_ids: ["c1", "c2"] }],
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("re-fires only for a genuinely new (unseen) comment id", () => {
    const state = reviewState(
      { review_fix_seen_comment_ids: ["c1"] },
      [{ id: "t1", needs_response: true, comment_ids: ["c1", "c2"] }],
    );
    const ds = assess(state);
    expect(kindsOf(ds)).toEqual(["pr-snapshot", "review-fix"]);
    expect(ds.find((d) => d.kind === "review-fix")).toMatchObject({ threadIds: ["t1"] });
  });

  it("falls back to the thread id as the comment id when comment_ids is absent", () => {
    // First dispatch (nothing seen) still fires for a legacy thread shape.
    const state = reviewState({}, [{ id: "t1", needs_response: true }]);
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "review-fix"]);
  });

  it("pr-snapshot does NOT mark comments seen (only a successful dispatch does)", async () => {
    // Regression for the P1 (#227 review): seen must not be set speculatively in
    // snapshot() before the review-fix send, or a transient send failure drops work.
    const slice: any = { worker_session_id: "w", stage: "pr-open" };
    const state = loopState({ slices: { s: slice } });
    await apply(
      [{ kind: "pr-snapshot", sliceId: "s", pr: { number: 5, unresolved_threads: [{ id: "t1", comment_ids: ["c1", "c2"] }] } }],
      ctx(),
      state,
      deps(),
    );
    expect(slice.review_fix_seen_comment_ids).toBeUndefined();
  });

  it("review-fix folds dispatched comment ids into the seen set on a successful send", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", review_fix_seen_comment_ids: ["c0"] };
    const state = loopState({ slices: { s: slice } });
    await apply(
      [{ kind: "review-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", threadIds: ["t1"], commentIds: ["c1", "c2"] }],
      ctx(),
      state,
      deps(),
    );
    expect(slice.review_fix_seen_comment_ids).toEqual(["c0", "c1", "c2"]);
  });

  it("review-fix does NOT mark comments seen when the send fails (retries next tick)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open" };
    const state = loopState({ slices: { s: slice } });
    const d = deps({
      sendMessage: vi.fn(async () => {
        throw new Error("castra down");
      }),
    });
    const res = await apply(
      [{ kind: "review-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", threadIds: ["t1"], commentIds: ["c1", "c2"] }],
      ctx(),
      state,
      d,
    );
    // Send threw → comments are not "seen", the round is not counted, and the
    // failure is escalated; the next tick can re-dispatch the same comments.
    expect(slice.review_fix_seen_comment_ids).toBeUndefined();
    expect(slice.review_fix_rounds).toBeUndefined();
    expect(res.requests).toHaveLength(1);
  });

  it("review-fix apply counts a distinct round per dispatched thread", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-open", review_fix_rounds: { t1: 1 } };
    const state = loopState({ slices: { s: slice } });
    await apply(
      [{ kind: "review-fix", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" }, key: "k", message: "M", detail: "x", threadIds: ["t1", "t2"], commentIds: ["c1", "c2"] }],
      ctx(),
      state,
      deps(),
    );
    expect(slice.review_fix_rounds).toEqual({ t1: 2, t2: 1 });
  });

  it("escalates instead of re-dispatching once a thread hits the round cap", () => {
    // c2 is new, but t1 already had 3 rounds → escalate to operator, no dispatch.
    const state = reviewState(
      { review_fix_seen_comment_ids: ["c1"], review_fix_rounds: { t1: 3 } },
      [{ id: "t1", needs_response: true, comment_ids: ["c1", "c2"] }],
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot", "review-fix-exhausted"]);
  });

  it("review-fix-exhausted fires a judgement request and latches the escalation", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-in-fix" };
    const state = loopState({ slices: { s: slice } });
    const d = deps();
    const res = await apply(
      [{ kind: "review-fix-exhausted", sliceId: "s", sessionId: "w", pr: { number: 5 }, requestKey: "rk", reason: "review_fix_rounds_exhausted", detail: "x", commentIds: ["c1"] }],
      ctx(),
      state,
      d,
    );
    expect(slice.review_fix_escalated_at).toBe(NOW);
    expect(d.requestJudgement).toHaveBeenCalled();
    expect(res.requests).toHaveLength(1);
  });

  it("re-nudges a parked worker after a real review-fix dispatch with no new comments", () => {
    const state = reviewState(
      { stage: "pr-in-fix", review_fix_seen_comment_ids: ["c1"], last_processor_action: "review-fix", last_processor_action_key: "rk", last_processor_action_at: T_30M_AGO },
      [{ id: "t1", needs_response: true, comment_ids: ["c1"] }],
    );
    expect(assess(state).find((d) => d.kind === "post-dispatch-nudge")).toMatchObject({ count: 1 });
  });

  it("does NOT re-nudge when the last action was not a review-fix (fixed+replied steady state)", () => {
    // Worker idle, threads seen, but the loop never dispatched a review-fix for
    // this set — so it must not start poking /smithy.fix.
    const state = reviewState(
      { review_fix_seen_comment_ids: ["c1"], last_processor_action: "pr-open", last_processor_action_at: T_30M_AGO },
      [{ id: "t1", needs_response: true, comment_ids: ["c1"] }],
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("does not babysit review threads on a MERGED PR", () => {
    const state = reviewState(
      {},
      [{ id: "t1", needs_response: true, comment_ids: ["c1"] }],
    );
    (state.perSlice.s.pr as any).state = "MERGED";
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  it("pr-open-clear resets the per-thread round budget and clears the escalation latch", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-in-fix", review_fix_rounds: { t1: 3 }, review_fix_escalated_at: T_30M_AGO };
    const state = loopState({ slices: { s: slice } });
    await apply([{ kind: "pr-open-clear", sliceId: "s", sessionId: "w", pr: { number: 5, review_repository: "acme/widgets" } }], ctx(), state, deps());
    expect(slice.review_fix_rounds).toBeUndefined();
    expect(slice.review_fix_escalated_at).toBeUndefined();
  });

  it("conflict-fix at the notify threshold fires a one-time operator judgement request but keeps retrying (#504)", async () => {
    const state = loopState({ slices: { s: { worker_session_id: "w", stage: "pr-resolving-conflicts", pr: { number: 5 } } } });
    const d = deps();
    const res = await apply([{ kind: "conflict-fix", sliceId: "s", sessionId: "w", pr: { number: 5 }, key: "k3", message: "MSG", attempt: 3, notify: true }], ctx(), state, d);
    expect(d.sendMessage).toHaveBeenCalled(); // still re-dispatched (not a give-up)
    expect(res.requests.some((r: any) => r.reason === "merge conflict persists after repeated auto-resolution attempts")).toBe(true);
    expect(state.raw.transient_retry_counts["conflict-recovery:s"]).toBe(3);
  });

  it("pr-open-clear resets the CI self-heal budget so a re-created failure re-probes promptly (#506)", async () => {
    const slice: any = { worker_session_id: "w", stage: "pr-in-rerun", pr: { number: 5 }, ci_recovery_head_sha: "sha1" };
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "ci-recovery:s": 4 },
        ci_recovery_backoff_until: { s: Date.parse(NOW) + 3_600_000 },
      },
      slices: { s: slice },
    });
    const c = ctx();
    await apply([{ kind: "pr-open-clear", sliceId: "s", sessionId: "w", pr: { number: 5 } }], c, state, deps());
    expect(state.raw.transient_retry_counts["ci-recovery:s"]).toBe(0);
    expect(state.raw.ci_recovery_backoff_until.s).toBeUndefined();
    expect(slice.ci_recovery_head_sha).toBeUndefined();
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "ci-recovery:s", count: 0 });
  });

  it("pr-open-clear resets the conflict self-heal budget so a re-created conflict re-probes promptly (#504)", async () => {
    const state = loopState({
      raw: {
        slices: {},
        repo: { default_branch: "main" },
        transient_retry_counts: { "conflict-recovery:s": 4 },
        conflict_recovery_backoff_until: { s: Date.parse(NOW) + 3_600_000 },
      },
      slices: { s: { worker_session_id: "w", stage: "pr-resolving-conflicts", pr: { number: 5 } } },
    });
    const c = ctx();
    await apply([{ kind: "pr-open-clear", sliceId: "s", sessionId: "w", pr: { number: 5 } }], c, state, deps());
    expect(state.raw.transient_retry_counts["conflict-recovery:s"]).toBe(0);
    expect(state.raw.conflict_recovery_backoff_until.s).toBeUndefined();
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "conflict-recovery:s", count: 0 });
  });
});

describe("Steward publication (review verdict → publish prompt → reported PR)", () => {
  const REVIEW_AT = "2026-05-20T00:58:00Z";
  const review = (verdict: "passed" | "unavailable" | "failed" | "steering", over: Record<string, unknown> = {}) =>
    ({ verdict, at: REVIEW_AT, ...over }) as any;
  const published = (over: Record<string, unknown> = {}) => ({
    prNumber: 77, url: "https://github.com/octo/march/pull/77", headSha: "a".repeat(40),
    headBranch: "feature/smithy/forge/x", at: "2026-05-20T00:59:00Z", ...over,
  }) as any;
  /** One implementing slice with a parked Steward and the given folded facts. */
  function parked(slice: Record<string, unknown> = {}, ext: Record<string, unknown> = {}, status = "waiting"): LoopState {
    return loopState({
      slices: { s: { worker_session_id: "w", stage: "implementing", implementing_started_at: NOW, ...slice } },
      sessions: [session("w", status)],
      perSlice: { s: { recentOutput: { output: "" }, ...ext } },
    });
  }
  /** assess → apply, as one tick does. */
  async function tick(state: LoopState, d: BabysitDeps, c = ctx()) {
    const decisions = assess(state);
    return { decisions, res: await apply(decisions, c, state, d), c };
  }

  it.each(["passed", "unavailable"] as const)("sends the publish prompt once for a %s verdict", async (verdict) => {
    const state = parked({}, { stewardReview: review(verdict) });
    const d = deps();
    const { decisions, res } = await tick(state, d);

    expect(decisions).toEqual([{
      kind: "steward-publish", sliceId: "s", sessionId: "w", verdict, reviewAt: REVIEW_AT,
      key: "steward-publish:" + REVIEW_AT, message: publishMessage(verdict),
    }]);
    expect(d.sendMessage).toHaveBeenCalledWith("w", publishMessage(verdict), "s");
    expect(res.actions).toEqual([expect.objectContaining({ action: "steward-publish", sliceId: "s", sessionId: "w", verdict })]);
    expect(state.slices.s).toMatchObject({
      stage: "implementing", steward_publish_review_at: REVIEW_AT, steward_publish_sent_at: NOW,
      last_processor_action: "steward-publish", last_processor_action_key: "steward-publish:" + REVIEW_AT,
    });

    // The same review on later ticks sends nothing more.
    expect(assess(state)).toEqual([]);
    expect(d.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("states the whole contract in the prompt, so it works without the skill", () => {
    const text = publishMessage("passed");
    expect(text).toContain("march-steward:steward-pr");
    expect(text).toContain("Commit the reviewed change on this branch and push the branch.");
    expect(text).toContain("'<verb>: <goal>'");
    expect(text).toContain("march steward report published");
    expect(text).not.toContain("march:needs-steering");
  });

  it("tells a steering verdict to open a labelled draft with its questions", async () => {
    const state = parked({}, { stewardReview: review("steering", { questions: ["Which store?"] }) });
    const d = deps();
    await tick(state, d);
    const sent = (d.sendMessage as any).mock.calls[0][1] as string;
    expect(sent).toContain("as a draft");
    expect(sent).toContain("march:needs-steering");
    expect(sent).toContain("## Steering required");
  });

  it("keeps the prompt deduplicated after another action overwrites the last action key", async () => {
    const state = parked({}, { stewardReview: review("passed") });
    await tick(state, deps());
    (state.slices.s as any).last_processor_action_key = "login-resume:w";
    expect(assess(state)).toEqual([]);
  });

  it("sends a fresh prompt when the Steward reports a new review", async () => {
    const state = parked({}, { stewardReview: review("passed") });
    const d = deps();
    await tick(state, d);
    state.perSlice.s!.stewardReview = review("passed", { at: "2026-05-20T00:59:30Z" });
    expect(kindsOf(assess(state))).toEqual(["steward-publish"]);
  });

  it("raises the send-failure request again when recording it failed", async () => {
    const state = parked({}, { stewardReview: review("passed") });
    const d = deps({ sendMessage: vi.fn(async () => { throw new Error("castra down"); }) });
    vi.mocked(d.requestJudgement).mockRejectedValueOnce(new Error("append failed"));
    await expect(tick(state, d)).rejects.toThrow("append failed");
    expect(state.slices.s.steward_publish_send_failed_for).toBeUndefined();

    // The next failed send raises the request, and only then is it marked.
    const next = await tick(state, d);
    expect(next.res.actions).toEqual([expect.objectContaining({ action: "steward-publish-failed" })]);
    expect(next.res.requests).toHaveLength(1);
    expect(state.slices.s.steward_publish_send_failed_for).toBe(REVIEW_AT);
    await tick(state, d);
    expect(d.requestJudgement).toHaveBeenCalledTimes(2);
  });

  it("retries a failed send next tick and records the failure once", async () => {
    const state = parked({}, { stewardReview: review("passed") });
    let down = true;
    const send = vi.fn(async () => {
      if (down) throw new Error("castra down");
    });
    const d = deps({ sendMessage: send });

    const first = await tick(state, d);
    expect(first.res.actions).toEqual([expect.objectContaining({ action: "steward-publish-failed", verdict: "passed" })]);
    expect(first.res.requests).toHaveLength(1);
    expect(state.slices.s.steward_publish_review_at).toBeUndefined();
    expect(state.slices.s.last_processor_action).toBeUndefined();

    // Still down: the prompt is retried, the failure is not recorded again.
    const second = await tick(state, d);
    expect(kindsOf(second.decisions)).toEqual(["steward-publish"]);
    expect(second.res.actions).toEqual([]);
    expect(d.requestJudgement).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);

    // Back up: the prompt is delivered and recorded.
    down = false;
    const third = await tick(state, d);
    expect(third.res.actions.map((a) => a.action)).toEqual(["steward-publish"]);
    expect(state.slices.s.steward_publish_send_failed_for).toBeUndefined();
    expect(assess(state)).toEqual([]);
  });

  it("holds a failed verdict for a human, once per review", async () => {
    const state = parked({ worktree_path: "/wt/x" }, { stewardReview: review("failed", { summary: "tests fail in store.ts" }) });
    const d = deps();
    const { decisions, res, c } = await tick(state, d);

    expect(kindsOf(decisions)).toEqual(["steward-review-failed"]);
    expect(d.sendMessage).not.toHaveBeenCalled();
    expect(state.slices.s).toMatchObject({
      stage: "escalated", escalated_reason: "steward_review_failed", steward_review_escalated_for: REVIEW_AT,
    });
    expect(state.slices.s.last_action_note).toContain("tests fail in store.ts");
    expect(state.slices.s.last_action_note).toContain("/wt/x");
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.escalated", sliceId: "s", reason: "steward_review_failed" });
    expect(d.requestJudgement).toHaveBeenCalledWith(expect.objectContaining({
      reason: "steward_review_failed", requestKey: "steward-review-failed:s:" + REVIEW_AT,
    }));
    expect(res.actions).toEqual([expect.objectContaining({ action: "steward-review-failed", verdict: "failed" })]);

    // Held: no prompt, no nudge, no second request while the verdict stands.
    expect(assess(state)).toEqual([]);
  });

  it("raises a second failed review without escalating the held slice again", async () => {
    const state = parked({}, { stewardReview: review("failed") });
    const d = deps();
    await tick(state, d);
    state.perSlice.s!.stewardReview = review("failed", { at: "2026-05-20T00:59:30Z", summary: "still failing" });
    const { res, c } = await tick(state, d);
    expect(res.actions.map((a) => a.action)).toEqual(["steward-review-failed"]);
    expect(c.emitTransition).not.toHaveBeenCalled();
    expect(d.requestJudgement).toHaveBeenCalledTimes(2);
    expect(state.slices.s.steward_review_escalated_for).toBe("2026-05-20T00:59:30Z");
  });

  it("releases the hold on the Steward's next verdict, then sends the publish prompt", async () => {
    const state = parked({}, { stewardReview: review("failed") });
    const d = deps();
    await tick(state, d);
    state.perSlice.s!.stewardReview = review("passed", { at: "2026-05-20T00:59:30Z" });

    const cleared = await tick(state, d);
    expect(cleared.decisions).toEqual([{ kind: "steward-review-cleared", sliceId: "s", sessionId: "w", verdict: "passed" }]);
    expect(state.slices.s).toMatchObject({ stage: "implementing", implementing_started_at: NOW });
    expect(state.slices.s.escalated_reason).toBeUndefined();
    expect(state.slices.s.steward_review_escalated_for).toBeUndefined();
    expect(cleared.c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "s", stage: "implementing" });

    const next = await tick(state, d);
    expect(kindsOf(next.decisions)).toEqual(["steward-publish"]);
    expect(d.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("holds a failed review even when the Steward that reported it is gone", async () => {
    const state = parked({ worktree_path: "/wt/x" }, { stewardReview: review("failed", { summary: "tests fail in store.ts" }) });
    state.sessions = []; // the session died before this tick
    const d = deps();
    const first = await tick(state, d);
    expect(kindsOf(first.decisions)).toEqual(["steward-review-failed"]);
    expect(state.slices.s).toMatchObject({ stage: "escalated", escalated_reason: "steward_review_failed" });
    expect(d.requestJudgement).toHaveBeenCalledTimes(1);
    expect(assess(state)).toEqual([]);
    // Any other verdict with no session is relaunch's to handle, not babysit's.
    const approved = parked({}, { stewardReview: review("passed") });
    approved.sessions = [];
    expect(assess(approved)).toEqual([]);
  });

  it("releases a failed-review hold on a newer verdict even when the Steward is gone", async () => {
    const state = parked({ worktree_path: "/wt/x" }, { stewardReview: review("failed") });
    const d = deps();
    await tick(state, d);
    state.sessions = []; // the session died while the slice was held
    // A second failed review still reaches the operator.
    state.perSlice.s!.stewardReview = review("failed", { at: "2026-05-20T00:59:20Z", summary: "still failing" });
    const again = await tick(state, d);
    expect(kindsOf(again.decisions)).toEqual(["steward-review-failed"]);
    expect(d.requestJudgement).toHaveBeenCalledTimes(2);
    // The operator corrects the preserved checkout and reports a new verdict.
    state.perSlice.s!.stewardReview = review("passed", { at: "2026-05-20T00:59:30Z" });
    const cleared = await tick(state, d);
    expect(cleared.decisions).toEqual([{ kind: "steward-review-cleared", sliceId: "s", sessionId: "w", verdict: "passed" }]);
    expect(state.slices.s).toMatchObject({ stage: "implementing", implementing_started_at: NOW });
    expect(state.slices.s.escalated_reason).toBeUndefined();
    expect(cleared.c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "s", stage: "implementing" });
    // Released: the slice is relaunch's now, and babysit sends nothing to a missing session.
    expect(assess(state)).toEqual([]);
    expect(d.sendMessage).not.toHaveBeenCalled();
  });

  it("releases an awaiting-input latch for a pending verdict even when the Steward is gone", async () => {
    const latched = { stage: "escalated", escalated_reason: "steward_awaiting_input", steward_awaiting_input_at: NOW, pre_awaiting_stage: "implementing", worktree_path: "/wt/x" };
    const state = parked(latched, { stewardReview: review("passed"), stewardReport: { status: "awaiting_input", summary: "waiting for the next step" } });
    state.sessions = []; // the session died after it reported the verdict
    const d = deps();
    const cleared = await tick(state, d);
    expect(cleared.decisions).toEqual([{ kind: "steward-awaiting-clear", sliceId: "s", sessionId: "w", cause: "verdict" }]);
    expect(state.slices.s).toMatchObject({ stage: "implementing", implementing_started_at: NOW });
    expect(state.slices.s.steward_awaiting_input_at).toBeUndefined();
    // Released: relaunch re-attaches a Steward to publish, and babysit sends nothing to a missing session.
    expect(assess(state)).toEqual([]);
    expect(d.sendMessage).not.toHaveBeenCalled();

    // A failed verdict under the latch becomes the failed-review hold, with its own request.
    const failed = parked(latched, { stewardReview: review("failed", { summary: "tests fail" }), stewardReport: { status: "awaiting_input" } });
    failed.sessions = [];
    await tick(failed, d);
    expect(kindsOf((await tick(failed, d)).decisions)).toEqual(["steward-review-failed"]);
    expect(failed.slices.s).toMatchObject({ stage: "escalated", escalated_reason: "steward_review_failed" });

    // No verdict: the latch is a real wait for a human and stays.
    const waiting = parked(latched, { stewardReport: { status: "awaiting_input" } });
    waiting.sessions = [];
    expect(assess(waiting)).toEqual([]);
  });

  it("raises the failed-review request again when recording it failed", async () => {
    const state = parked({}, { stewardReview: review("failed", { summary: "tests fail" }) });
    const d = deps();
    vi.mocked(d.requestJudgement).mockRejectedValueOnce(new Error("append failed"));
    await expect(tick(state, d)).rejects.toThrow("append failed");
    // The hold stands, and the request is not marked as raised.
    expect(state.slices.s).toMatchObject({ stage: "escalated", escalated_reason: "steward_review_failed" });
    expect(state.slices.s.steward_review_escalated_for).toBeUndefined();

    const { decisions, c } = await tick(state, d);
    expect(kindsOf(decisions)).toEqual(["steward-review-failed"]);
    expect(c.emitTransition).not.toHaveBeenCalled(); // already escalated: no second transition
    expect(d.requestJudgement).toHaveBeenCalledTimes(2);
    expect(state.slices.s.steward_review_escalated_for).toBe(REVIEW_AT);
    expect(assess(state)).toEqual([]);
  });

  it("acts on nothing while the Steward is still running", () => {
    expect(assess(parked({}, { stewardReview: review("passed") }, "running"))).toEqual([]);
    expect(assess(parked({}, { stewardReview: review("failed") }, "running"))).toEqual([]);
  });

  it("sends nothing once the Steward reported its pull request, and adopts the observed one", () => {
    // Reported, not yet observed: no prompt and no nudge, even long after handoff.
    const waiting = parked(
      { implementing_started_at: T_30M_AGO },
      { stewardReview: review("passed"), stewardPublished: published() },
    );
    expect(assess(waiting)).toEqual([]);

    // Observed: adopted like any discovered PR.
    const observed = parked({}, {
      stewardReview: review("passed"), stewardPublished: published(),
      pr: { number: 77, state: "OPEN", checks: "PENDING", mergeable: "MERGEABLE" },
    });
    expect(kindsOf(assess(observed))[0]).toBe("discover-pr");
  });

  it("alerts once when a reported pull request is never observed", async () => {
    const state = parked({}, { stewardReview: review("passed"), stewardPublished: published({ at: T_30M_AGO }) });
    const d = deps();
    const { decisions, res } = await tick(state, d);
    expect(decisions).toEqual([expect.objectContaining({ kind: "steward-nudge", nudge: false, alert: true })]);
    expect((decisions[0] as any).alertDetail).toContain("PR #77");
    expect(d.sendMessage).not.toHaveBeenCalled();
    expect(res.actions.map((a) => a.action)).toEqual(["steward-stranded"]);
    expect(assess(state)).toEqual([]);
  });

  it("ignores a verdict on a slice that already has a pull request", () => {
    const state = parked(
      { stage: "pr-open", pr: { number: 5 } },
      { stewardReview: review("failed"), pr: { number: 5, state: "OPEN", checks: "PENDING", mergeable: "MERGEABLE" } },
    );
    expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
  });

  describe("a recorded verdict outranks how the reply was worded", () => {
    const awaiting = { status: "awaiting_input", summary: "Review complete, waiting for the publish request.", classified: true };

    it("sends the publish prompt although the hook read the review reply as awaiting input", async () => {
      const state = parked({}, { stewardReview: review("passed"), stewardReport: awaiting });
      const d = deps();
      const first = await tick(state, d);
      expect(kindsOf(first.decisions)).toEqual(["steward-publish"]);
      expect(state.slices.s.stage).toBe("implementing");
      expect(d.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("honors awaiting input again once the publish prompt for that review is out", async () => {
      const state = parked({}, { stewardReview: review("passed"), stewardReport: awaiting });
      await tick(state, deps());
      // Same report after the publish turn: the Steward could not publish.
      const next = await tick(state, deps());
      expect(kindsOf(next.decisions)).toEqual(["steward-awaiting-input"]);
      expect(state.slices.s).toMatchObject({ stage: "escalated", escalated_reason: "steward_awaiting_input", pre_awaiting_stage: "implementing" });
    });

    it("does not escalate a Steward that is running the publish turn from the review turn's report", async () => {
      const state = parked({}, { stewardReview: review("passed"), stewardReport: awaiting });
      const d = deps();
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-publish"]);
      // The Steward took the prompt and is working. The hook has not reported
      // again, so the fold still holds the report from before the prompt.
      state.sessions = [session("w", "running")];
      for (let i = 0; i < 3; i++) {
        const { decisions, c } = await tick(state, d);
        expect(decisions).toEqual([]);
        expect(c.emitTransition).not.toHaveBeenCalled();
      }
      expect(state.slices.s.stage).toBe("implementing");
      // It parks with that same report: now it is the failure signal.
      state.sessions = [session("w", "waiting")];
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-awaiting-input"]);
    });

    it("releases a slice that was latched as awaiting input before the verdict arrived", async () => {
      const state = parked(
        { stage: "escalated", escalated_reason: "steward_awaiting_input", steward_awaiting_input_at: NOW, pre_awaiting_stage: "implementing" },
        { stewardReview: review("passed"), stewardReport: awaiting },
      );
      const d = deps();
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-awaiting-clear"]);
      expect(state.slices.s.stage).toBe("implementing");
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-publish"]);
    });

    it("holds a failed review as a failed review, and never latches awaiting input over that hold", async () => {
      const state = parked({}, { stewardReview: review("failed", { summary: "tests fail" }), stewardReport: awaiting });
      const d = deps();
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-review-failed"]);
      expect(state.slices.s).toMatchObject({ stage: "escalated", escalated_reason: "steward_review_failed" });
      // The operator talks to the Steward and a reply ends in a question.
      state.perSlice.s!.stewardReport = { status: "awaiting_input", summary: "Should I drop the migration?", classified: true } as any;
      expect(assess(state)).toEqual([]);
      expect(state.slices.s.escalated_reason).toBe("steward_review_failed");
      // A new verdict still releases it, and the publish prompt follows.
      state.perSlice.s!.stewardReview = review("passed", { at: "2026-05-20T00:59:30Z" });
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-review-cleared"]);
      expect(kindsOf((await tick(state, d)).decisions)).toEqual(["steward-publish"]);
    });

    it("still escalates awaiting input when there is no verdict", () => {
      expect(kindsOf(assess(parked({}, { stewardReport: awaiting })))).toEqual(["steward-awaiting-input"]);
    });
  });

  it.each(["stopped", "starting", "other"])("does not send the publish prompt to a %s session", (status) => {
    const state = parked({}, { stewardReview: review("passed") }, status);
    expect(assess(state)).toEqual([]);
    // The verdict is still acted on once the session is parked and able to take it.
    state.sessions = [session("w", "waiting")];
    expect(kindsOf(assess(state))).toEqual(["steward-publish"]);
  });

  describe("clearing an awaiting-input latch", () => {
    const latched = (slice: Record<string, unknown>, ext: Record<string, unknown> = {}) => parked(
      { stage: "escalated", escalated_reason: "steward_awaiting_input", steward_awaiting_input_at: "2026-05-20T00:10:00Z", ...slice },
      { stewardReport: { status: "working", summary: "resumed", classified: true }, ...ext },
    );

    it("restores implementing, not pr-open, for a slice with no pull request and no remembered stage", async () => {
      const state = latched({ implementing_started_at: "2026-05-20T00:00:00Z" });
      const { decisions, c } = await tick(state, deps());
      expect(kindsOf(decisions)).toContain("steward-awaiting-clear");
      expect(state.slices.s.stage).toBe("implementing");
      // Time held for a human does not count toward the stranded watchdog.
      expect(state.slices.s.implementing_started_at).toBe(NOW);
      expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "s", stage: "implementing" });
    });

    it("still restores pr-open for a slice that has a pull request", async () => {
      const state = latched({ pr: { number: 5 } }, { pr: { number: 5, state: "OPEN", checks: "PENDING", mergeable: "MERGEABLE" } });
      await tick(state, deps());
      expect(state.slices.s.stage).toBe("pr-open");
    });
  });

  describe("a steering verdict the pull request does not confirm", () => {
    const clearPr = (over: Record<string, unknown> = {}) => ({
      number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", checks: "PASS", needs_response_count: 0,
      head_sha: "abc123", merge_state_status: "clean", human_approval_count: 1, changes_requested_count: 0, ...over,
    });
    const open = (pr: Record<string, unknown>) => parked({ stage: "pr-open", pr: { number: 5 }, command: "smithy.cut" }, { pr });

    it("holds the merge on the verdict and tells the operator once", async () => {
      // What the fold reader hands babysit when the verdict is steering and Herald
      // has no published result confirming a labelled draft.
      const state = open(clearPr({ needs_steering: true, steering_unconfirmed: true }));
      const d = deps();
      const first = await tick(state, d);
      expect(kindsOf(first.decisions)).toEqual(["pr-snapshot", "pr-steering-hold"]);
      expect(first.res.actions.find((a) => a.action === "pr-steering-hold")?.detail).toContain("not confirmed");
      expect(d.requestJudgement).toHaveBeenCalledTimes(1);
      expect((d.requestJudgement as any).mock.calls[0][0]).toMatchObject({ reason: "steering_hold_unconfirmed", requestKey: "steering-hold-unconfirmed:s:5" });
      expect((d.requestJudgement as any).mock.calls[0][0].detail).toContain("march steward report published");
      // Held, and not repeated, on the next tick.
      expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
    });

    it("raises the unconfirmed-hold request again when recording it failed", async () => {
      const state = open(clearPr({ needs_steering: true, steering_unconfirmed: true }));
      const d = deps();
      vi.mocked(d.requestJudgement).mockRejectedValueOnce(new Error("append failed"));
      await expect(tick(state, d)).rejects.toThrow("append failed");
      // The hold key is not recorded, so the decision comes back; the merge is held either way.
      expect(state.slices.s.last_processor_action).not.toBe("pr-steering-hold");

      const next = await tick(state, d);
      expect(kindsOf(next.decisions)).toEqual(["pr-snapshot", "pr-steering-hold"]);
      expect(d.requestJudgement).toHaveBeenCalledTimes(2);
      expect(next.res.requests).toHaveLength(1);
      // Recorded: held, and not raised a third time.
      expect(kindsOf(assess(state))).toEqual(["pr-snapshot"]);
    });

    it("records the confirmed hold separately and raises no request for it", async () => {
      const state = open(clearPr({ needs_steering: true, steering_unconfirmed: true }));
      const d = deps();
      await tick(state, d);
      state.perSlice.s!.pr = clearPr({ needs_steering: true });
      const next = await tick(state, d);
      expect(kindsOf(next.decisions)).toEqual(["pr-snapshot", "pr-steering-hold"]);
      expect(d.requestJudgement).toHaveBeenCalledTimes(1);
    });

    it("merges once neither the verdict nor the label holds it", () => {
      expect(kindsOf(assess(open(clearPr({ needs_steering: false }))))).toEqual(["pr-snapshot", "pr-auto-merge"]);
    });
  });

  describe("stranded nudge by phase", () => {
    it("asks for the review verdict when none is recorded", () => {
      const [d] = assess(parked({ implementing_started_at: T_30M_AGO })) as any[];
      expect(d).toMatchObject({ kind: "steward-nudge", nudge: true, message: STRANDED_REVIEW_MESSAGE });
      expect(d.message).toContain("march-steward:steward-review");
      expect(d.message).toContain("march steward report review --verdict <passed|unavailable|failed|steering>");
      expect(d.message).not.toContain("PR: <url>");
      expect(d.detail).toContain("with no review verdict");
    });

    it("gives the publish phase its own window, then asks for the pull request", async () => {
      // The review took 30 minutes; the publish prompt goes out now.
      const state = parked({ implementing_started_at: T_30M_AGO, steward_nudge_sent_at: "2026-05-20T00:45:00Z", steward_nudge_count: 3 },
        { stewardReview: review("steering") });
      await tick(state, deps());
      expect(state.slices.s.steward_nudge_count).toBeUndefined();
      expect(assess(state)).toEqual([]);

      // Ten minutes after the prompt with no PR: the publish nudge, counted from 1.
      state.ts = "2026-05-20T01:10:00Z";
      const [d] = assess(state) as any[];
      expect(d).toMatchObject({ kind: "steward-nudge", nudge: true, alert: false, nextCount: 1, message: strandedPublishMessage("steering") });
      expect(d.message).toContain("march-steward:steward-pr");
      expect(d.message).toContain("march steward report published");
      expect(d.message).toContain("march:needs-steering");
      expect(d.message).toContain("no tracking issue");
      expect(d.detail).toContain("asked to open the PR 10min ago");
      expect(strandedPublishMessage("passed")).not.toContain("march:needs-steering");
    });

    it("raises the publish phase's own operator alert after the review phase raised one", async () => {
      const state = parked({ implementing_started_at: T_30M_AGO, steward_stranded_escalated_at: "2026-05-20T00:56:00Z" },
        { stewardReview: review("passed") });
      await tick(state, deps());
      (state.slices.s as any).steward_nudge_sent_at = "2026-05-20T01:20:00Z";
      (state.slices.s as any).steward_nudge_count = 2;
      state.ts = "2026-05-20T01:26:00Z";
      const [d] = assess(state) as any[];
      expect(d).toMatchObject({ kind: "steward-nudge", nudge: true, alert: true });
      expect(d.alertRequestKey).toContain("alert-publish");
      expect(d.alertDetail).toContain("asked to open the pull request");
    });
  });
});

describe("restart-safe thread fix budgets", () => {
  // Replay samples produced by the real observer from the recorded GitHub pages
  // for PR #719 (tests/fixtures/github-review-pages/README.md): the all-clear
  // snapshot, and the same pages with the first recorded CodeRabbit thread
  // reopened, which keeps its recorded link to the change request on head A.
  // Derived edits: a landing-ready state, and on each round one new reviewer
  // comment on that thread, so it needs a response again.
  const produced = (name: string) => JSON.parse(readFileSync(
    new URL(`../../../../tests/fixtures/github-review-pages/${name}`, import.meta.url), "utf8",
  )).pr;
  const landing = { state: "OPEN", mergeable: "MERGEABLE", merge_state_status: "clean" };
  const pr = { ...produced("pr-719-slice-pr-changed.json"), ...landing };
  const reopened = { ...produced("pr-719-reopened-thread-slice-pr-changed.json"), ...landing };
  const thread = reopened.unresolved_threads[0];
  const T = String(thread.id);
  const source = reopened.review_history.find((review: any) => review.review_id === thread.source_review_id);
  const observe = (round: number) => round === 0 ? pr : {
    ...reopened,
    unresolved_threads: [{ ...thread, needs_response: true, comment_ids: [...thread.comment_ids, `${T}-round-${round}`] }],
    needs_response_count: 1,
  };
  const world = (slice: any, observed: any) => loopState({
    raw: { slices: { s: slice } },
    slices: { s: slice },
    sessions: [session("w", "idle")],
    perSlice: { s: { pr: observed } },
    mergePolicy: { byTaskType: { forge: { botApprovers: ["coderabbitai"] } } },
  });
  const cold = (events: HeraldEvent[]) => rebuildWorkingState(foldEventsMulti(events).byProfile.p!, ctx().meta).slices.s;

  it.each([
    { history: "post-change", delivered: 3, legacy: 0, restored: 3 },
    { history: "mixed", delivered: 3, legacy: 2, restored: 1 },
    { history: "legacy-only", delivered: 3, legacy: 3, restored: 0 },
    { history: "unaffected", delivered: 0, legacy: 0, restored: 0 },
  ])("compares uncapped-profile decisions for $history history", async ({ delivered, legacy, restored }) => {
    const log: HeraldEvent[] = [];
    const live = emptyMultiProfileState();
    function append(body: EventBody, profile = "p") {
      const seq = log.length + 1;
      const event: HeraldEvent = { ...body, seq, ts: NOW, profile, source: "legate", id: String(seq) };
      log.push(event);
      reduceMulti(live, event);
      return event;
    }
    append({ type: "slice.pr.changed", sliceId: "s", pr });
    append({ type: "slice.stage.changed", sliceId: "s", stage: "pr-open", sessionId: "w", branch: "feature/smithy/forge/review-fixes" });
    const warm = cold(log);
    const outputs: HeraldEvent[] = [];
    let oldWarmRounds = 0;
    const fix = async (slice: any, round: number, oldFormat = false) => {
      const state = world(slice, observe(round));
      const io = deps();
      await apply(assess(state), {
        ...ctx(),
        recordTransition: async (event) => {
          expect(validateEvent(event).ok).toBe(true);
          if (event.type !== "slice.stage.changed" || !event.handledFeedback) throw new Error("expected a fix record");
          const { threadFix, ...legacyFeedback } = event.handledFeedback;
          expect(threadFix).toMatchObject({
            origin: "ordinary-review-response",
            threads: [{ threadId: T, reviewRound: { reviewer: source.login, reviewedHead: source.commit_sha } }],
          });
          outputs.push(append(oldFormat ? { ...event, handledFeedback: legacyFeedback } : event));
        },
      }, state, io);
      expect(io.sendMessage).toHaveBeenCalledTimes(1);
    };
    for (let i = 1; i <= delivered; i++) {
      await fix(warm, i, i <= legacy);
      oldWarmRounds++;
    }

    const resumed = cold(log);
    expect(resumed.review_fix_rounds?.[T] ?? 0).toBe(restored);
    expect(resumed.review_fix_seen_comment_ids ?? []).toEqual(warm.review_fix_seen_comment_ids ?? []);
    expect(resumed.last_processor_action_key).toBe(warm.last_processor_action_key);

    const decisions = (slice: any, observed: any) => kindsOf(assess(world(slice, observed)))
      .filter((kind) => kind === "review-fix" || kind === "review-fix-exhausted" || kind === "pr-auto-merge");
    const next = observe(delivered + 1);
    // The previous loop's warm counter counted every successful delivery and
    // its cold rebuild supplied no counter. All other decision inputs match.
    const oldWarm = { ...resumed, review_fix_rounds: { [T]: oldWarmRounds } };
    const oldCold = { ...resumed, review_fix_rounds: undefined };
    const expected = (rounds: number) => [rounds >= 3 ? "review-fix-exhausted" : "review-fix"];
    expect(decisions(oldWarm, next)).toEqual(expected(oldWarmRounds));
    expect(decisions(warm, next)).toEqual(decisions(oldWarm, next));
    expect(decisions(oldCold, next)).toEqual(["review-fix"]);
    expect(decisions(resumed, next)).toEqual(expected(restored));
    for (const slice of [oldWarm, oldCold, warm, resumed]) {
      expect(decisions(slice, observe(0))).toEqual(["pr-auto-merge"]);
    }

    if (legacy === 2) {
      // The mixed history can deliver exactly two additional automatic fixes.
      await fix(resumed, delivered + 1);
      await fix(resumed, delivered + 2);
      expect(decisions(cold(log), observe(delivered + 3))).toEqual(["review-fix-exhausted"]);
    }
    if (legacy === 0 && delivered > 0) {
      // A plain stage change is not a reset. A different slice, repository, or
      // profile cannot contribute a round, even with the same PR and thread ID.
      append({ type: "slice.stage.changed", sliceId: "s", stage: "pr-open" });
      expect(cold(log).review_fix_rounds).toEqual({ [T]: 3 });
      const first = outputs[0]!;
      if (first.type !== "slice.stage.changed" || !first.handledFeedback?.threadFix) throw new Error("missing fix");
      append({ ...first, sliceId: "other" });
      append({ type: "slice.pr.changed", sliceId: "s", pr }, "other-profile");
      append(first, "other-profile");
      expect(live.byProfile["other-profile"]?.slices.s?.threadFixBudget?.counts).toEqual({ [T]: 1 });
      append({ ...first, handledFeedback: {
        ...first.handledFeedback, threadFix: { ...first.handledFeedback.threadFix, pr: { repository: "other/repo", number: pr.number } },
      } });
      expect(cold(log).review_fix_rounds).toEqual({ [T]: 3 });

      const clear = observe(0);
      const clearState = world(resumed, clear);
      const savedAt = log.length;
      const actions = assess(clearState).filter((decision) => decision.kind === "pr-open-clear");
      expect(actions).toHaveLength(1);
      await apply(actions, { ...ctx(), recordTransition: async (event) => { append(event); } }, clearState, deps());
      append(first); // Even an append retry after all-clear leaves the budget empty.
      expect(cold(log).review_fix_rounds).toBeUndefined();
      expect(cold(log).stage).toBe("pr-open");
      await fix(cold(log), 4);
      expect(cold(log).review_fix_rounds).toEqual({ [T]: 1 });
      append({ type: "slice.pr.changed", sliceId: "s", pr: { ...pr, number: pr.number + 1 } });
      append(first);
      expect(cold(log).review_fix_rounds).toBeUndefined();
      const saved = JSON.parse(JSON.stringify(foldEventsMulti(log.slice(0, savedAt))));
      expect(foldEventsMulti(log.slice(savedAt), saved)).toEqual(live);
    }
    expect(foldEventsMulti(log)).toEqual(live);
  });

  it("surfaces a rejected append after one successful send and retains seen IDs", async () => {
    const state = world({ stage: "pr-open", worker_session_id: "w", pr }, observe(1));
    const io = deps();
    const recordTransition = vi.fn(async () => { throw new Error("Herald unavailable"); });
    const result = await apply(assess(state), { ...ctx(), recordTransition }, state, io);
    expect(result.failures).toEqual([expect.objectContaining({ failure_stage: "record" })]);
    expect(result.requests).toHaveLength(1);
    expect(recordTransition).toHaveBeenCalledTimes(1);
    await apply(assess(state), { ...ctx(), recordTransition }, state, io);
    expect(io.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps a rejected all-clear reset pending and retries it before the next thread fix", async () => {
    const log: HeraldEvent[] = [];
    const append = (body: EventBody) => {
      log.push({ ...body, seq: log.length + 1, ts: NOW, profile: "p", source: "legate", id: String(log.length + 1) });
    };
    const record = async (event: EventBody) => { expect(validateEvent({ ...event }).ok).toBe(true); append(event); };
    const reject = async () => { throw new Error("Herald unavailable"); };
    append({ type: "slice.pr.changed", sliceId: "s", pr });
    append({ type: "slice.stage.changed", sliceId: "s", stage: "pr-open", sessionId: "w", branch: "feature/smithy/forge/review-fixes" });
    const warm = cold(log);
    for (let round = 1; round <= 3; round++) {
      const state = world(warm, observe(round));
      await apply(assess(state), { ...ctx(), recordTransition: record }, state, deps());
    }
    expect(cold(log).review_fix_rounds).toEqual({ [T]: 3 });

    // The all-clear reset is rejected: the warm budget stays clear, the reset pending.
    const clear = world(warm, observe(0));
    const cleared = await apply(assess(clear).filter((d) => d.kind === "pr-open-clear"), { ...ctx(), recordTransition: reject }, clear, deps());
    expect(cleared.failures).toEqual([expect.objectContaining({ action: "pr-open", failure_stage: "record" })]);
    expect(warm.review_fix_reset_pending).toEqual({ repository: "balexda/march", number: pr.number });
    expect(warm.review_fix_rounds).toBeUndefined();

    // New feedback arrives while Herald still rejects: no fix goes out.
    const next = world(warm, observe(4));
    expect(kindsOf(assess(next))).toEqual(expect.arrayContaining(["review-record-retry", "review-fix"]));
    const held = deps();
    await apply(assess(next), { ...ctx(), recordTransition: reject }, next, held);
    expect(held.sendMessage).not.toHaveBeenCalled();
    expect(warm.review_fix_reset_pending).toBeDefined();

    // Herald accepts the retried reset, then the fix counts from an empty budget.
    const delivered = deps();
    await apply(assess(next), { ...ctx(), recordTransition: record }, next, delivered);
    expect(delivered.sendMessage).toHaveBeenCalledTimes(1);
    expect(warm.review_fix_reset_pending).toBeUndefined();
    expect(log.at(-2)).toMatchObject({ stage: "pr-open", threadFixReset: { number: pr.number } });
    expect(cold(log).review_fix_rounds).toEqual({ [T]: 1 });
  });

  describe("pending thread-fix records", () => {
    const setup = () => {
      const log: HeraldEvent[] = [];
      const append = (body: EventBody) => {
        log.push({ ...body, seq: log.length + 1, ts: NOW, profile: "p", source: "legate", id: String(log.length + 1) });
      };
      const record = async (event: EventBody) => { expect(validateEvent({ ...event }).ok).toBe(true); append(event); };
      const reject = async () => { throw new Error("Herald unavailable"); };
      append({ type: "slice.pr.changed", sliceId: "s", pr });
      append({ type: "slice.stage.changed", sliceId: "s", stage: "pr-open", sessionId: "w", branch: "feature/smithy/forge/review-fixes" });
      const warm = cold(log);
      // The warm tick folds the same log, so restores use the produced events.
      const sense = () => senseFromHerald(
        { meta: ctx().meta, now: () => NOW, readSmithyStatus: async () => ({ records: [], graph: {} }) } as FoldDeps,
        { consume: async () => foldEventsMulti(log).byProfile.p! },
        { repo: { path: "/repo" }, slices: { s: warm }, archived_slices: {} },
      );
      return { log, record, reject, warm, sense };
    };

    it("keeps a rejected delivery record counted and pending, and replays it before the next fix", async () => {
      const { log, record, reject, warm, sense } = setup();
      const first = world(warm, observe(1));
      const rejected = await apply(assess(first), { ...ctx(), recordTransition: reject }, first, deps());
      expect(rejected.failures).toEqual([expect.objectContaining({ action: "review-fix", failure_stage: "record" })]);
      expect(warm.review_fix_rounds).toEqual({ [T]: 1 });
      expect(warm.review_fix_unrecorded).toHaveLength(1);
      // Herald holds no budget yet; the warm tick keeps the delivered round.
      await sense();
      expect(warm.review_fix_rounds).toEqual({ [T]: 1 });

      // While Herald still rejects, the next comment waits: no extra round goes out.
      const next = world(warm, observe(2));
      expect(kindsOf(assess(next))).toEqual(expect.arrayContaining(["review-record-retry", "review-fix"]));
      const held = deps();
      await apply(assess(next), { ...ctx(), recordTransition: reject }, next, held);
      expect(held.sendMessage).not.toHaveBeenCalled();
      expect(warm.review_fix_rounds).toEqual({ [T]: 1 });

      // Herald accepts the replay; the next round counts from it.
      const delivered = deps();
      await apply(assess(next), { ...ctx(), recordTransition: record }, next, delivered);
      expect(delivered.sendMessage).toHaveBeenCalledTimes(1);
      expect(warm.review_fix_unrecorded).toBeUndefined();
      expect(warm.review_fix_rounds).toEqual({ [T]: 2 });
      expect(cold(log).review_fix_rounds).toEqual({ [T]: 2 });
      await sense();
      expect(warm.review_fix_rounds).toEqual({ [T]: 2 });
    });

    it("keeps a pending reset while an unrecorded delivery would recreate the budget", async () => {
      const { log, record, reject, warm, sense } = setup();
      const first = world(warm, observe(1));
      await apply(assess(first), { ...ctx(), recordTransition: reject }, first, deps());
      const clear = world(warm, observe(0));
      await apply(assess(clear).filter((d) => d.kind === "pr-open-clear"), { ...ctx(), recordTransition: reject }, clear, deps());
      expect(warm.review_fix_reset_pending).toBeDefined();
      expect(foldEventsMulti(log).byProfile.p!.slices.s?.threadFixBudget).toBeUndefined();
      await sense();
      expect(warm.review_fix_reset_pending).toBeDefined();

      // Recording recovers: the delivery replays first, then the reset.
      const retry = world(warm, observe(0));
      const decisions = assess(retry);
      expect(kindsOf(decisions)).toContain("review-record-retry");
      const result = await apply(decisions, { ...ctx(), recordTransition: record }, retry, deps());
      expect(result.failures).toEqual([]);
      expect(warm.review_fix_unrecorded).toBeUndefined();
      expect(warm.review_fix_reset_pending).toBeUndefined();
      expect(cold(log).review_fix_rounds).toBeUndefined();
      await sense();
      expect(warm.review_fix_rounds).toBeUndefined();
    });

    it("records a pending reset once when the same tick observes the all-clear", async () => {
      const { log, record, reject, warm } = setup();
      for (let round = 1; round <= 2; round++) {
        const state = world(warm, observe(round));
        await apply(assess(state), { ...ctx(), recordTransition: record }, state, deps());
      }
      const clear = world(warm, observe(0));
      await apply(assess(clear).filter((d) => d.kind === "pr-open-clear"), { ...ctx(), recordTransition: reject }, clear, deps());
      expect(warm.review_fix_reset_pending).toBeDefined();
      warm.stage = "pr-in-rerun";
      const again = world(warm, observe(0));
      const decisions = assess(again);
      expect(kindsOf(decisions)).toEqual(expect.arrayContaining(["review-record-retry", "pr-open-clear"]));
      const result = await apply(decisions, { ...ctx(), recordTransition: record }, again, deps());
      expect(result.failures).toEqual([]);
      expect(log.filter((event) => event.type === "slice.stage.changed" && event.threadFixReset)).toHaveLength(1);
      expect(warm.review_fix_reset_pending).toBeUndefined();
      expect(cold(log).review_fix_rounds).toBeUndefined();
    });

    it("returns the record failure when the judgement request for it also fails", async () => {
      const { reject, warm } = setup();
      const state = world(warm, observe(1));
      const io = deps({ requestJudgement: vi.fn(async () => { throw new Error("judgement unavailable"); }) });
      const result = await apply(assess(state), { ...ctx(), recordTransition: reject }, state, io);
      expect(io.sendMessage).toHaveBeenCalledTimes(1);
      expect(result.failures).toEqual([
        expect.objectContaining({ action: "review-fix", failure_stage: "record", error: expect.stringContaining("Herald unavailable") }),
        expect.objectContaining({ action: "review-fix", failure_stage: "request", error: expect.stringContaining("judgement unavailable") }),
      ]);
      expect(warm.review_fix_unrecorded).toHaveLength(1);
      expect(warm.review_fix_seen_comment_ids).toEqual(observe(1).unresolved_threads[0].comment_ids.map(String));
    });
  });
});
