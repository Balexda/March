/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import { apply, assess } from "./ghost-cleanup.js";
import type { HandlerContext, LoopState } from "../state/types.js";
import type { BroodTeardownResult } from "../clients/brood.js";

const NOW = "2026-05-20T01:00:00Z";
const OLD = "2026-05-20T00:00:00Z"; // 1h before NOW → past the 5min grace
const FRESH = "2026-05-20T00:59:00Z"; // 1m before NOW → within grace

function loopState(over: Partial<LoopState> = {}): LoopState {
  return {
    ts: NOW,
    statePresent: true,
    stateError: null,
    raw: { slices: {} },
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

function ctx(teardown: () => BroodTeardownResult): HandlerContext {
  return {
    meta: {} as any,
    ts: NOW,
    castra: {} as any,
    broodTeardown: vi.fn(async () => teardown()),
    emit: vi.fn(),
    emitTransition: vi.fn(),
    log: vi.fn(),
  };
}

describe("ghost-cleanup handler", () => {
  it("assess flags old orphan workers, not active/young/non-worker ones", async () => {
    const state = loopState({
      slices: { live: { branch: "keep", worker_session_id: "active" } },
      sessions: [
        { id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD },
        { id: "active", group: "legate-workers", worktree_path: "/wt/feature-keep", created_at: OLD }, // tracked by live slice's session
        { id: "tracked-dir", group: "legate-workers", worktree_path: "/wt/feature-keep", created_at: OLD }, // dir tracked
        { id: "young", group: "legate-workers", worktree_path: "/wt/feature-new", created_at: FRESH }, // within grace
        { id: "other", group: "elsewhere", worktree_path: "/wt/feature-x", created_at: OLD }, // wrong group
      ],
    });
    expect(assess(state).map((d) => d.sessionId)).toEqual(["ghost"]);
  });

  it("keeps the Steward of a slice held on a Steward escalation before its pull request exists", () => {
    const session = (id: string, dir: string) => ({ id, group: "legate-workers", worktree_path: "/wt/" + dir, created_at: OLD });
    const state = loopState({
      slices: {
        // The checkout holds the only copy of the applied change: the hold is released from this session.
        failed: { stage: "escalated", escalated_reason: "steward_review_failed", branch: "feature/failed", worker_session_id: "s-failed", pr: null },
        asking: { stage: "escalated", escalated_reason: "steward_awaiting_input", branch: "feature/asking", worker_session_id: "s-asking", pr: null },
        // Not a Steward hold: the launch failed, and recovery needs the worktree cleared.
        launch: { stage: "escalated", escalated_reason: "hatchery_dispatch_failed", branch: "feature/launch", worker_session_id: "s-launch", pr: null },
        // With a pull request the work is on the remote; this path is unchanged.
        opened: { stage: "escalated", escalated_reason: "steward_awaiting_input", branch: "feature/opened", worker_session_id: "s-opened", pr: { number: 7, state: "OPEN" } },
      },
      sessions: [
        session("s-failed", "feature-failed"),
        session("s-asking", "feature-asking"),
        session("s-launch", "feature-launch"),
        session("s-opened", "feature-opened"),
        session("s-twin", "feature-failed"), // a second session in the held slice's worktree
      ],
    });
    expect(assess(state).map((d) => d.sessionId)).toEqual(["s-launch", "s-opened"]);
  });

  it("keeps a second session that sits in a held slice's recorded hashed worktree", () => {
    const session = (id: string, dir: string) => ({ id, group: "legate-workers", worktree_path: "/wt/" + dir, created_at: OLD });
    const state = loopState({
      slices: {
        // The checkout's directory is not the branch-derived name.
        failed: {
          stage: "escalated", escalated_reason: "steward_review_failed", branch: "feature/failed",
          worktree_path: "/wt/feature-failed-3f9a1c/", worker_session_id: "s-failed", pr: null,
        },
        // A terminal slice's recorded checkout protects nothing.
        launch: {
          stage: "escalated", escalated_reason: "hatchery_dispatch_failed", branch: "feature/launch",
          worktree_path: "/wt/feature-launch-77aa10", worker_session_id: "s-launch", pr: null,
        },
      },
      sessions: [
        session("s-failed", "feature-failed-3f9a1c"),
        session("s-twin", "feature-failed-3f9a1c"), // a second session in the recorded checkout
        session("s-fallback", "feature-failed"), // the branch-derived name still counts
        session("s-launch", "feature-launch-77aa10"),
        session("s-other", "feature-failed-000000"), // a different hash is a different checkout
      ],
    });
    expect(assess(state).map((d) => d.sessionId)).toEqual(["s-launch", "s-other"]);
  });

  it("apply tears down ghosts via Brood and drops them from the snapshot", async () => {
    const state = loopState({
      sessions: [{ id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD }],
      sessionsById: new Map([["ghost", {}]]),
    });
    const c = ctx(() => ({ ok: true, notTracked: false, detail: "" }));
    const res = await apply(assess(state), c, state);
    expect(c.broodTeardown).toHaveBeenCalledWith("ghost", { force: true, reason: "ghost-steward", traceKey: "ghost" });
    expect(res.actions[0]).toMatchObject({ action: "ghost-cleanup", sessionId: "ghost" });
    expect(state.sessionsById.has("ghost")).toBe(false);
  });

  it("does not retry a pending ghost whose worktree a live slice now owns", () => {
    const pendingKey = "pending-teardown:ghost-cleanup:ghost:ghost";
    const session = { id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-adopted", created_at: OLD };
    const state = loopState({
      raw: { slices: {}, transient_retry_counts: { [pendingKey]: 1 } },
      sessions: [session],
      sessionsById: new Map([["ghost", session]]),
    });
    expect(assess(state).map((d) => d.sessionId)).toEqual(["ghost"]);
    state.slices = { s: { branch: "adopted", worker_session_id: "other" } };
    expect(assess(state)).toEqual([]);
    state.slices = { s: { branch: "x", worker_session_id: "ghost" } };
    expect(assess(state)).toEqual([]);
  });

  it("an authoritative 404 after a confirmed deferral retires the pending entry and tombstones", async () => {
    const state = loopState({
      sessions: [{ id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD }],
    });
    let notTracked = false;
    const c = ctx(() => notTracked
      ? { ok: false, notTracked: true, detail: "not tracked" }
      : { ok: false, notTracked: false, deferred: true, detail: "tearing-down" });

    await apply(assess(state), c, state);
    notTracked = true;
    state.sessions = [];
    await apply(assess(state), c, state);
    expect(c.broodTeardown).toHaveBeenCalledTimes(2);
    expect(assess(state)).toEqual([]);
    expect(state.raw.transient_retry_counts["ghost-cleanup:ghost"]).toBe(1);
  });

  it("retries a deferred ghost after the observation disappears", async () => {
    const state = loopState({
      sessions: [{ id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD }],
    });
    let ok = false;
    const c = ctx(() => ok
      ? { ok: true, notTracked: false, detail: "" }
      : { ok: false, notTracked: false, deferred: true, detail: "tearing-down" });

    await apply(assess(state), c, state);
    expect(state.sessions.map((session) => session.id)).toEqual(["ghost"]);
    state.sessions = [];
    ok = true;
    await apply(assess(state), c, state);
    expect(c.broodTeardown).toHaveBeenCalledTimes(2);
    expect(assess(state)).toEqual([]);
  });

  it("defers (no drop) and tombstones when Brood does not track the session (404)", async () => {
    const state = loopState({
      sessions: [{ id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD }],
      sessionsById: new Map([["ghost", {}]]),
    });
    const c = ctx(() => ({ ok: false, notTracked: true, detail: "not tracked by Brood" }));
    const res = await apply(assess(state), c, state);
    // notTracked is a Brood reconciliation gap, not a failure: deferred, not failed.
    expect(res.actions[0]).toMatchObject({ action: "ghost-cleanup-deferred", sessionId: "ghost" });
    expect(state.sessionsById.has("ghost")).toBe(true); // live session NOT dropped
    // Tombstone persisted (durable via retry.counted) so the next tick skips it.
    expect(state.raw.transient_retry_counts).toMatchObject({ "ghost-cleanup:ghost": 1 });
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "ghost-cleanup:ghost", count: 1 });
    // assess no longer re-selects the tombstoned session → no 404 storm.
    expect(assess(state)).toEqual([]);
  });

  it("records a failure and retries (no tombstone) on a transient Brood error", async () => {
    const state = loopState({
      sessions: [{ id: "ghost", group: "legate-workers", worktree_path: "/wt/feature-orphan", created_at: OLD }],
      sessionsById: new Map([["ghost", {}]]),
    });
    const c = ctx(() => ({ ok: false, notTracked: false, detail: "Brood unreachable" }));
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "ghost-cleanup-failed" });
    expect(state.sessionsById.has("ghost")).toBe(true);
    // No tombstone — a transient failure must be retried next tick.
    expect(state.raw.transient_retry_counts?.["ghost-cleanup:ghost"]).toBeUndefined();
    expect(assess(state).map((d) => d.sessionId)).toEqual(["ghost"]);
  });
});
