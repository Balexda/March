/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import { apply, assess, deriveUnescalateStage } from "./recovery.js";
import type { HandlerContext, LoopState } from "../state/types.js";
import { relaunchRetryKey } from "./relaunch.js";
import { MAX_RECOVER_ATTEMPTS } from "./castra-recover.js";

function loopState(over: Partial<LoopState> & { raw?: any } = {}): LoopState {
  const raw = {
    slices: {},
    archived_slices: {},
    transient_retry_counts: {},
    castra_recover_attempts: {},
    repo: { path: "/repo" },
    ...((over as any).raw || {}),
  };
  return {
    ts: "T",
    statePresent: true,
    stateError: null,
    raw,
    slices: raw.slices,
    archived: raw.archived_slices,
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

function ctx(over: Partial<HandlerContext> = {}): HandlerContext {
  return {
    meta: { profile: "march", processor_name: "loop", paired_legate: "legate" } as any,
    ts: "T",
    castra: { removeSession: vi.fn().mockResolvedValue({ removed: true }) } as any,
    broodTeardown: vi.fn(),
    emitTransition: vi.fn(),
    emit: vi.fn(),
    log: vi.fn(),
    ...over,
  } as any;
}

/** Register a session into the snapshot the handler reads (`sessionsById`). */
function withSession(state: LoopState, id: string, status: string): LoopState {
  state.sessionsById.set(id, { id, status });
  state.sessions.push({ id, status, group: state.workerGroup });
  return state;
}

const emitted = (c: HandlerContext): any[] => (c.emitTransition as any).mock.calls.map((a: any[]) => a[0]);

describe("deriveUnescalateStage", () => {
  it("returns pr-open when the slice carries a live PR, else implementing", () => {
    expect(deriveUnescalateStage({ pr: { number: 9 } })).toBe("pr-open");
    expect(deriveUnescalateStage({ pr: { number: 0 } })).toBe("implementing");
    expect(deriveUnescalateStage({})).toBe("implementing");
    expect(deriveUnescalateStage(undefined)).toBe("implementing");
  });
});

describe("recovery assess (candidate union)", () => {
  it("emits no decisions with no requests and no mid-walk slices", () => {
    expect(assess(loopState())).toEqual([]);
    expect(assess(loopState({ recoveryRequests: [] }))).toEqual([]);
  });

  it("unions drained requests with mid-walk slices, de-duped by id", () => {
    const state = loopState({
      recoveryRequests: ["a", "a", "b"],
      raw: {
        slices: {
          a: { stage: "escalated" }, // also requested → still one decision
          c: { stage: "pr-open", recovery_rung: 1 }, // mid-walk, not requested
        },
      },
    });
    const ids = assess(state).map((d) => d.sliceId).sort();
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("a mid-walk slice (carrying recovery_rung, NOT re-requested) continues descending", () => {
    // The slice is mid-walk via its recovery_rung — it must keep descending on its
    // accruing budget, not be in recoveryRequests (inner-rung events no longer
    // re-enter the request list).
    const state = loopState({
      raw: { slices: { s1: { stage: "pr-open", recovery_rung: 1, branch: "feature/a", worker_session_id: "gone", pr: { number: 7 } } } },
    });
    const [d] = assess(state);
    expect(d.action).toBe("prepare-relaunch");
  });

  it("an OPERATOR re-request restarts the ladder fresh even mid-walk (resets the budget)", () => {
    // The #387 case: an operator re-issues `march legate recover` after fixing the
    // blocker. The slice is mid-walk (rung 2) with its relaunch budget spent — a
    // re-request must restart from the gentle rung with a clean budget (relaunch),
    // NOT read the spent budget and descend to the nuke.
    const state = loopState({
      recoveryRequests: ["s1"],
      raw: {
        slices: { s1: { stage: "pr-open", recovery_rung: 2, branch: "feature/a", worker_session_id: "gone", pr: { number: 7 } } },
        transient_retry_counts: { [relaunchRetryKey("s1")]: 3 },
      },
    });
    const [d] = assess(state);
    expect(d.action).toBe("prepare-relaunch");
  });
});

describe("rung 0b — steward awaiting input (refuse)", () => {
  it("refuses and touches nothing", async () => {
    const state = withSession(
      loopState({
        recoveryRequests: ["s1"],
        raw: { slices: { s1: { stage: "escalated", escalated_reason: "steward_awaiting_input", worker_session_id: "sess1", branch: "feature/a" } } },
        perSlice: { s1: { stewardReport: { status: "awaiting_input", classified: true } } },
      }),
      "sess1",
      "running",
    );
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-awaiting-input" });
    // untouched
    expect(state.slices.s1.stage).toBe("escalated");
    expect(state.slices.s1.recovery_rung).toBeUndefined();
    expect(emitted(c)).toEqual([]);
  });

  it("awaiting_input wins even when the session is also errored", async () => {
    const state = withSession(
      loopState({
        recoveryRequests: ["s1"],
        raw: { slices: { s1: { stage: "escalated", worker_session_id: "sess1", branch: "feature/a" } }, castra_recover_attempts: {} },
        perSlice: { s1: { stewardReport: { status: "awaiting_input", classified: true } } },
      }),
      "sess1",
      "error",
    );
    const [d] = assess(state);
    expect(d.action).toBe("refuse-awaiting-input");
  });
});

describe("rung 0a — errored session (Castra-recover hold)", () => {
  it("un-escalates, sets rung 0, resets the Castra budget on a fresh request, emits stage.changed", async () => {
    const state = withSession(
      loopState({
        recoveryRequests: ["s1"],
        raw: {
          slices: { s1: { stage: "escalated", escalated_reason: "worker_error", worker_session_id: "sess1", branch: "feature/a", pr: { number: 9 } } },
          castra_recover_attempts: { sess1: 3 }, // already spent — fresh request must reset it
        },
      }),
      "sess1",
      "error",
    );
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-hold" });
    expect(state.slices.s1).toMatchObject({ stage: "pr-open", recovery_rung: 0, escalated_reason: undefined });
    expect(state.raw.castra_recover_attempts.sess1).toBeUndefined();
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.stage.changed", stage: "pr-open" }));
  });

  it("holds (does not descend) while the Castra budget remains on a mid-walk slice", async () => {
    const state = withSession(
      loopState({
        raw: {
          slices: { s1: { stage: "pr-open", recovery_rung: 0, worker_session_id: "sess1", branch: "feature/a", pr: { number: 9 } } },
          castra_recover_attempts: { sess1: 1 },
        },
      }),
      "sess1",
      "error",
    );
    const [d] = assess(state);
    expect(d.action).toBe("hold-castra");
  });
});

describe("rung 0a→1 — Castra budget spent, drop the wedged session", () => {
  it("removes the errored session (worktree preserved), un-escalates to rung 1, records the rung durably", async () => {
    const state = withSession(
      loopState({
        raw: {
          slices: { s1: { stage: "pr-open", recovery_rung: 0, worker_session_id: "sess1", branch: "feature/a", pr: { number: 9 } } },
          castra_recover_attempts: { sess1: 3 },
        },
      }),
      "sess1",
      "error",
    );
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(c.castra.removeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess1", pruneWorktree: false }),
    );
    expect(res.actions[0]).toMatchObject({ action: "recovery-descend" });
    expect(state.slices.s1).toMatchObject({ stage: "pr-open", recovery_rung: 1 });
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 1 }));
  });
});

describe("rung 1 — relaunch prep (vanished session)", () => {
  it("un-escalates a vanished-session slice with an open PR to pr-open and records rung 1 once", async () => {
    const state = loopState({
      recoveryRequests: ["s1"],
      raw: { slices: { s1: { stage: "escalated", escalated_reason: "worker_error", worker_session_id: "gone", branch: "feature/a", worktree_path: "/wt/a", pr: { number: 9 } } } },
    });
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-relaunch" });
    expect(state.slices.s1).toMatchObject({ stage: "pr-open", recovery_rung: 1, escalated_reason: undefined });
    // worktree preserved for relaunch
    expect(state.slices.s1.worktree_path).toBe("/wt/a");
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 1 }));
  });

  it("nukes a PR-less vanished slice (no PR to relaunch onto → fresh re-dispatch)", async () => {
    // A spawn that died before opening a PR: relaunch is structurally inapplicable
    // (it requires pr.number), so the ladder degrades straight to the nuke instead
    // of un-escalating to a stage that would strand it (no relaunch, dispatch skips
    // it as in-flight).
    const state = loopState({
      recoveryRequests: ["s1"],
      raw: { slices: { s1: { stage: "escalated", escalated_reason: "hatchery_dispatch_failed", worker_session_id: "gone", branch: "feature/a" } } },
    });
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-nuke" });
    expect(state.slices.s1).toBeUndefined();
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 3 }));
  });

  it("a FRESH request on a stranded slice (relaunch budget already spent) relaunches, not nukes — clears the warm budget", async () => {
    // The live #387 case: pr-open, vanished session, relaunch-steward budget = 3
    // (the loop gave up). A fresh operator recover must mirror the begin-graduated
    // fold reset into the warm raw so the ladder gets a clean relaunch attempt
    // instead of reading the spent budget and descending straight to the nuke.
    const state = loopState({
      recoveryRequests: ["s1"],
      raw: {
        slices: { s1: { stage: "pr-open", escalated_reason: "hatchery_dispatch_failed", worker_session_id: "gone", branch: "feature/a", worktree_path: "/wt/a", pr: { number: 387 } } },
        transient_retry_counts: { [relaunchRetryKey("s1")]: 3, ["dispatch-recovery:s1"]: 2 },
      },
    });
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-relaunch" });
    expect(state.slices.s1).toMatchObject({ stage: "pr-open", recovery_rung: 1 });
    // The spent budgets were cleared so relaunch fires fresh next tick.
    expect(state.raw.transient_retry_counts[relaunchRetryKey("s1")]).toBeUndefined();
    expect(state.raw.transient_retry_counts["dispatch-recovery:s1"]).toBeUndefined();
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 1 }));
  });

  it("does NOT re-emit the rung event on a maintain tick (already rung 1)", async () => {
    const state = loopState({
      raw: { slices: { s1: { stage: "pr-open", recovery_rung: 1, worker_session_id: "gone", branch: "feature/a", pr: { number: 9 } } } },
    });
    const c = ctx();
    await apply(assess(state), c, state);
    expect(emitted(c).filter((e) => e.type === "slice.recovery.requested")).toEqual([]);
  });
});

describe("rung 1→2→3 — descent on relaunch-budget exhaustion", () => {
  it("rung 1 with the relaunch budget spent + session gone holds one tick at rung 2", async () => {
    const state = loopState({
      raw: {
        slices: { s1: { stage: "pr-open", recovery_rung: 1, worker_session_id: "gone", branch: "feature/a", pr: { number: 9 } } },
        transient_retry_counts: { [relaunchRetryKey("s1")]: 3 },
      },
    });
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-descend" });
    expect(state.slices.s1.recovery_rung).toBe(2);
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 2 }));
  });

  it("rung 2 with the session still gone nukes (tombstone + fresh re-dispatch)", async () => {
    const state = loopState({
      raw: {
        slices: { s1: { stage: "pr-open", recovery_rung: 2, worker_session_id: "gone", branch: "feature/a", pr: { number: 9 } } },
        transient_retry_counts: { [relaunchRetryKey("s1")]: 3 },
      },
    });
    const c = ctx();
    const res = await apply(assess(state), c, state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-nuke" });
    expect(state.slices.s1).toBeUndefined();
    expect(emitted(c)).toContainEqual(expect.objectContaining({ type: "slice.recovery.requested", rung: 3 }));
  });

  it("rung 2 completes (not nukes) when the relaunch turned out to have succeeded", async () => {
    // The relaunched session surfaced healthy in the next sense → walk complete.
    const state = withSession(
      loopState({
        raw: {
          slices: { s1: { stage: "pr-open", recovery_rung: 2, worker_session_id: "new-sess", branch: "feature/a", pr: { number: 9 } } },
          transient_retry_counts: { [relaunchRetryKey("s1")]: 3 },
        },
      }),
      "new-sess",
      "running",
    );
    const res = await apply(assess(state), ctx(), state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-complete" });
    expect(state.slices.s1.recovery_rung).toBeUndefined();
  });
});

describe("completion + edge cases", () => {
  it("a non-escalated slice with a live session completes the walk and clears the rung", async () => {
    const state = withSession(
      loopState({ raw: { slices: { s1: { stage: "pr-open", recovery_rung: 1, worker_session_id: "sess1" } } } }),
      "sess1",
      "running",
    );
    const res = await apply(assess(state), ctx(), state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-complete" });
    expect(state.slices.s1.recovery_rung).toBeUndefined();
  });

  it("an operator request on an unknown slice is a tolerant complete (no throw)", async () => {
    const state = loopState({ recoveryRequests: ["ghost"] });
    const res = await apply(assess(state), ctx(), state);
    expect(res.actions[0]).toMatchObject({ action: "recovery-complete", sliceId: "ghost" });
    expect(res.actions[0].detail).toContain("no tracked slice");
  });

  it("de-dups repeated requests for the same slice into one decision", () => {
    const state = loopState({
      recoveryRequests: ["s1", "s1", "s1"],
      raw: { slices: { s1: { stage: "escalated", worker_session_id: "gone", branch: "feature/a" } } },
    });
    expect(assess(state).filter((d) => d.sliceId === "s1")).toHaveLength(1);
  });

  it("does not write the action log directly (heartbeat owns ordering)", async () => {
    const state = loopState({
      recoveryRequests: ["s1"],
      raw: { slices: { s1: { stage: "escalated", worker_session_id: "gone", branch: "feature/a" } } },
    });
    const c = ctx();
    await apply(assess(state), c, state);
    expect(c.log).not.toHaveBeenCalled();
  });
});

describe("recovery: stopped steward sessions (#587)", () => {
  it("a requested pr-open slice behind a stopped session is not a no-op complete", () => {
    const state = withSession(
      loopState({
        recoveryRequests: ["s1"],
        raw: { slices: { s1: { stage: "pr-open", branch: "feature/a", worker_session_id: "w1", pr: { number: 7 } } } },
      }),
      "w1",
      "stopped",
    );
    const [d] = assess(state);
    expect(d.action).toBe("hold-castra");
  });

  it("an escalated slice behind a stopped session holds for an in-place Castra restart", () => {
    const state = withSession(
      loopState({
        recoveryRequests: ["s1"],
        raw: { slices: { s1: { stage: "escalated", branch: "feature/a", worker_session_id: "w1", pr: { number: 7 } } } },
      }),
      "w1",
      "stopped",
    );
    const [d] = assess(state);
    expect(d).toMatchObject({ action: "hold-castra", stage: "pr-open" });
  });

  it("drops the stopped session for relaunch once the restart budget is spent", () => {
    const state = withSession(
      loopState({
        raw: {
          slices: { s1: { stage: "pr-open", recovery_rung: 0, branch: "feature/a", worker_session_id: "w1", pr: { number: 7 } } },
          castra_recover_attempts: { w1: MAX_RECOVER_ATTEMPTS },
        },
      }),
      "w1",
      "stopped",
    );
    const [d] = assess(state);
    expect(d).toMatchObject({ action: "free-and-relaunch", removeSessionId: "w1", emitRung: 1 });
  });
});

describe("recovery: exhausted relaunch rung with a listed dead session (#587)", () => {
  it("descends to confirm-relaunch instead of re-preparing forever", () => {
    const state = withSession(
      loopState({
        raw: {
          slices: { s1: { stage: "pr-open", recovery_rung: 1, branch: "feature/a", worker_session_id: "w1", pr: { number: 7 } } },
          transient_retry_counts: { [relaunchRetryKey("s1")]: 3 },
        },
      }),
      "w1",
      "stopped",
    );
    const [d] = assess(state);
    expect(d).toMatchObject({ action: "confirm-relaunch", emitRung: 2 });
  });

  it("still completes for a live session", () => {
    const state = withSession(
      loopState({
        raw: { slices: { s1: { stage: "pr-open", recovery_rung: 1, worker_session_id: "w1", pr: { number: 7 } } } },
      }),
      "w1",
      "waiting",
    );
    const [d] = assess(state);
    expect(d.action).toBe("complete");
  });
});

describe("recovery rung 3 reclaims a no-PR workspace (launch-failure recovery step 3)", () => {
  const SHA = "ada24ade" + "0".repeat(32);
  const noPr = (over: Record<string, unknown> = {}) => loopState({
    raw: { transient_retry_counts: {}, slices: { s1: { stage: "escalated", escalated_reason: "needs_human", branch: "smithy/forge/x", worker_session_id: null, ...over } } },
    recoveryRequests: ["s1"],
  });
  const tearCtx = () => ctx({
    broodTeardown: vi.fn().mockResolvedValue({ ok: true, notTracked: false, detail: "ok" }),
    broodRegister: vi.fn().mockResolvedValue({ ok: true, detail: "ok" }),
  });
  const requeueDeps = (lostWork: any) => ({ closePr: vi.fn(), deleteRemoteBranch: vi.fn(), lostWork });

  it("tears the workspace down through Brood, then tombstones", async () => {
    const s = noPr();
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(() => ({ exists: true, commitCount: 0, commits: [] })));
    expect(c.broodRegister).toHaveBeenCalledWith(expect.objectContaining({ branch: "feature/smithy/forge/x" }));
    expect(c.broodTeardown).toHaveBeenCalled();
    expect(res.actions.map((a: any) => a.action)).toEqual(["recovery-reclaim", "recovery-nuke"]);
    expect(emitted(c)).toContainEqual({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 });
    // Brood re-checks "nothing unpushed" itself after stopping every writer.
    expect(c.broodTeardown).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      expectDiscard: { branch: "feature/smithy/forge/x", headSha: null },
    }));
  });

  it("refuses when Brood's re-check finds a commit ours missed: still escalated, commits recorded, no tombstone", async () => {
    const s = noPr();
    const c = ctx({
      broodTeardown: vi.fn().mockResolvedValue({
        ok: false, notTracked: false, deferred: true, detail: "teardown x: tearing-down",
        refusal: { reason: "discard_moved", branch: "feature/smithy/forge/x", commitCount: 1, detail: "discard refused: 1 unpushed commit" },
      }),
      broodRegister: vi.fn().mockResolvedValue({ ok: true, detail: "ok" }),
    });
    const lostWork = vi.fn()
      .mockReturnValueOnce({ exists: true, commitCount: 0, commits: [] })
      .mockReturnValueOnce({ exists: true, commitCount: 1, commits: [SHA] });
    const res = await apply(assess(s), c, s, requeueDeps(lostWork));
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unpushed_work" }));
    expect(emitted(c)).not.toContainEqual(expect.objectContaining({ type: "slice.recovery.requested" }));
    expect(s.raw.slices.s1).toMatchObject({ stage: "escalated", unpushed_work: { commits: [SHA], commitCount: 1 } });
    expect(s.raw.slices.s1.recovery_rung).toBeUndefined();
  });

  it("refuses as unverified when Brood cannot read git", async () => {
    const s = noPr();
    const c = ctx({
      broodTeardown: vi.fn().mockResolvedValue({
        ok: false, notTracked: false, deferred: true, detail: "teardown x: tearing-down",
        refusal: { reason: "unverified", branch: "feature/smithy/forge/x", detail: "discard refused: git timed out" },
      }),
      broodRegister: vi.fn().mockResolvedValue({ ok: true, detail: "ok" }),
    });
    const res = await apply(assess(s), c, s, requeueDeps(() => ({ exists: true, commitCount: 0, commits: [] })));
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unverified" }));
    expect(emitted(c)).not.toContainEqual(expect.objectContaining({ type: "slice.recovery.requested" }));
  });

  it("refuses over unpushed commits: nothing torn down, still escalated, commits recorded", async () => {
    const s = noPr();
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(() => ({ exists: true, commitCount: 1, commits: [SHA], touchedFileCount: 13 })));
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unpushed_work" }));
    expect(emitted(c)).not.toContainEqual(expect.objectContaining({ type: "slice.recovery.requested" }));
    expect(s.raw.slices.s1).toMatchObject({ stage: "escalated", unpushed_work: { commits: [SHA], commitCount: 1 } });
    expect(s.raw.slices.s1.recovery_rung).toBeUndefined();
  });

  it("refuses when git cannot say what would be lost", async () => {
    const s = noPr();
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(() => undefined));
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unverified" }));
  });

  it("a failed teardown keeps the walk at rung 3 and gives up after the budget", async () => {
    const s = noPr();
    const c = ctx({
      broodTeardown: vi.fn().mockResolvedValue({ ok: false, notTracked: false, detail: "brood down" }),
      broodRegister: vi.fn().mockResolvedValue({ ok: true, detail: "ok" }),
    });
    const d = requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] }));
    let res = await apply(assess(s), c, s, d);
    expect(res.actions[0]).toMatchObject({ action: "recovery-reclaim-failed" });
    expect(s.raw.slices.s1.recovery_rung).toBe(3);
    s.recoveryRequests = [];
    res = await apply(assess(s), c, s, d);
    res = await apply(assess(s), c, s, d);
    expect(res.actions[0]).toMatchObject({ action: "recovery-refused", refusal: "teardown_failed" });
    expect(s.raw.slices.s1.recovery_rung).toBeUndefined();
    expect(emitted(c)).not.toContainEqual(expect.objectContaining({ type: "slice.recovery.requested" }));
  });

  it("a PR-bearing slice keeps the plain tombstone (no workspace teardown)", async () => {
    const s = noPr({ pr: { number: 7 } });
    (s.raw.slices.s1 as any).recovery_rung = 2;
    s.raw.transient_retry_counts[relaunchRetryKey("s1")] = 99;
    s.recoveryRequests = [];
    const c = tearCtx();
    const lostWork = vi.fn();
    await apply(assess(s), c, s, requeueDeps(lostWork));
    expect(lostWork).not.toHaveBeenCalled();
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(emitted(c)).toContainEqual({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 });
  });

  it("a retained PR number whose PR has closed still reclaims the workspace", async () => {
    const s = noPr({ pr: { number: 7 }, recovery_rung: 2 });
    s.perSlice = { s1: { pr: { number: 7, state: "CLOSED" } } } as any;
    s.recoveryRequests = [];
    const c = tearCtx();
    const lostWork = vi.fn(() => ({ exists: true, commitCount: 0, commits: [] }));
    const res = await apply([{ sliceId: "s1", action: "nuke" } as any], c, s, requeueDeps(lostWork));
    expect(lostWork).toHaveBeenCalled();
    expect(res.actions.map((a: any) => a.action)).toEqual(["recovery-reclaim", "recovery-nuke"]);
  });

  it("an open observed PR keeps the plain tombstone even when the warm record lost it", async () => {
    const s = noPr({ recovery_rung: 2 });
    s.perSlice = { s1: { pr: { number: 7, state: "OPEN" } } } as any;
    s.recoveryRequests = [];
    const c = tearCtx();
    const lostWork = vi.fn();
    await apply([{ sliceId: "s1", action: "nuke" } as any], c, s, requeueDeps(lostWork));
    expect(lostWork).not.toHaveBeenCalled();
    expect(c.broodTeardown).not.toHaveBeenCalled();
  });

  it("agent_declined hold → retry-now re-arms once and tears nothing down", async () => {
    const s = noPr({
      escalated_reason: "hatchery_dispatch_failed",
      launch_failure: { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined" },
    });
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(vi.fn()));
    expect(res.actions[0]).toMatchObject({ action: "recovery-retry-now" });
    expect(s.raw.slices.s1.operator_rearm).toBe(true);
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(emitted(c)).toEqual([]);
  });

  it("open-PR collision hold → touches nothing", async () => {
    const s = noPr({
      escalated_reason: "hatchery_dispatch_failed",
      launch_failure: { class: "branch_collision", retry: "adopt", reason: "branch_collision" },
    });
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(vi.fn()));
    expect(res.actions[0]).toMatchObject({ action: "recovery-hold-adopt" });
    expect(s.raw.slices.s1.stage).toBe("escalated");
    expect(emitted(c)).toEqual([]);
  });

  it("defers while a spawn is in flight, then continues the walk once it lands", async () => {
    const s = noPr({ stage: "hatchery-pending" });
    const c = tearCtx();
    const res = await apply(assess(s), c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(res.actions[0]).toMatchObject({ action: "recovery-deferred" });
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(s.raw.slices.s1.recovery_rung).toBe(0);
    // The spawn failed: next tick the walk continues to rung 3.
    s.raw.slices.s1.stage = "escalated";
    s.recoveryRequests = [];
    const next = await apply(assess(s), c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(next.actions.map((a: any) => a.action)).toEqual(["recovery-reclaim", "recovery-nuke"]);
  });

  it("rung 3 refuses a recorded workspace with no branch to check: nothing deleted", async () => {
    const s = noPr({ branch: undefined, actual_branch: null, worktree_path: "/wt/orphan", recovery_rung: 3 });
    s.recoveryRequests = [];
    const c = tearCtx();
    const res = await apply([{ sliceId: "s1", action: "nuke" } as any], c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unverified" }));
    expect(c.broodTeardown).not.toHaveBeenCalled();
  });

  it("rung 3 refuses a branchless slice that still holds a session: Brood would tear it down unguarded", async () => {
    const s = noPr({ branch: undefined, actual_branch: null, worker_session_id: "w1", recovery_rung: 3 });
    s.recoveryRequests = [];
    const c = tearCtx();
    const res = await apply([{ sliceId: "s1", action: "nuke" } as any], c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unverified" }));
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(c.castra.removeSession).not.toHaveBeenCalled();
  });

  it("a Brood discard_moved that names no commit retries rather than refusing without evidence", async () => {
    const s = noPr();
    const c = ctx({
      broodTeardown: vi.fn().mockResolvedValue({
        ok: false, notTracked: false, deferred: true, detail: "teardown x: tearing-down",
        refusal: { reason: "discard_moved", branch: "feature/smithy/forge/x", detail: "discard refused" },
      }),
      broodRegister: vi.fn().mockResolvedValue({ ok: true, detail: "ok" }),
    });
    const lostWork = vi.fn().mockReturnValueOnce({ exists: true, commitCount: 0, commits: [] }).mockReturnValueOnce(undefined);
    const res = await apply(assess(s), c, s, requeueDeps(lostWork));
    expect(res.actions[0]).toMatchObject({ action: "recovery-reclaim-failed" });
    expect(s.raw.slices.s1.recovery_rung).toBe(3);
  });

  it("rung 3 stops a steward still on the workspace before its check, and refuses if that fails", async () => {
    const s = noPr({ worktree_path: "/wt/x" });
    s.sessions = [{ id: "lingering", worktree_path: "/wt/x", status: "error" }] as any;
    const c = tearCtx();
    c.castra = { removeSession: vi.fn().mockRejectedValue(new Error("castra down")) } as any;
    const lostWork = vi.fn(() => ({ exists: false, commitCount: 0, commits: [] }));
    const res = await apply([{ sliceId: "s1", action: "nuke" } as any], c, s, requeueDeps(lostWork));
    expect(lostWork).not.toHaveBeenCalled();
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unverified" }));
  });

  it("a request deferred under a spawn that then lands in a hold gets the hold's remedy, not the nuke", async () => {
    const s = noPr({ stage: "hatchery-pending" });
    const c = tearCtx();
    await apply(assess(s), c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(s.raw.slices.s1.recovery_rung).toBe(0);
    // The spawn landed as an agent_declined hold; the operator request was consumed.
    Object.assign(s.raw.slices.s1, {
      stage: "escalated",
      escalated_reason: "hatchery_dispatch_failed",
      launch_failure: { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined" },
    });
    s.recoveryRequests = [];
    const next = await apply(assess(s), c, s, requeueDeps(() => ({ exists: false, commitCount: 0, commits: [] })));
    expect(next.actions.map((a: any) => a.action)).toEqual(["recovery-retry-now"]);
    expect(s.raw.slices.s1.operator_rearm).toBe(true);
    expect(c.broodTeardown).not.toHaveBeenCalled();
  });
});
