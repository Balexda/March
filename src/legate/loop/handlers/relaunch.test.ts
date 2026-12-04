/**
 * @l0 @deterministic @ci
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MAX_RECOVER_ATTEMPTS } from "./castra-recover.js";
import { apply, assess, relaunchBackoffMs, RELAUNCH_BACKOFF_MAX_MS, type RelaunchDeps } from "./relaunch.js";
import type { HandlerContext, LoopState } from "../state/types.js";
import { relaunchGeneration, resendStillCurrent } from "../http.js";
import { resendWithDeps } from "../operator-resend.js";

function loopState(over: Partial<LoopState> = {}): LoopState {
  return {
    ts: "T",
    statePresent: true,
    stateError: null,
    raw: { slices: {} },
    slices: {},
    archived: {},
    repoPath: "/home/u/Development/March",
    workerGroup: "legate-workers",
    sessions: [],
    sessionsById: new Map(),
    workers: { waiting: 0, running: 0, idle: 0, error: 0, stopped: 0, other: 0 },
    smithy: { ok: true, ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } },
    perSlice: {},
    ...over,
  };
}

function ctx(
  launch: () => { sessionId: string | null; worktreePath?: string },
  over: {
    register?: (input: any) => any;
    teardown?: (id: string, opts?: any) => any;
    retire?: (id: string) => any;
    withRegister?: boolean;
  } = {},
): HandlerContext & { castra: any } {
  const withRegister = over.withRegister ?? true;
  return {
    meta: { profile: "p", worker_group: "legate-workers" } as any,
    ts: "T",
    castra: { launchSession: vi.fn(launch), sendPrompt: vi.fn() } as any,
    broodTeardown: vi.fn(async (id: string, opts?: any) =>
      over.teardown ? over.teardown(id, opts) : { ok: true, notTracked: false, detail: "teardown " + id },
    ),
    broodRegister: withRegister
      ? vi.fn(async (input: any) => (over.register ? over.register(input) : { ok: true, detail: "registered " + input.id }))
      : undefined,
    broodRetire: vi.fn(async (id: string) =>
      over.retire ? over.retire(id) : { ok: true, notTracked: false, detail: "retired " + id },
    ),
    emit: vi.fn(),
    emitTransition: vi.fn(),
    log: vi.fn(),
  };
}

const eligibleSlice = (over: Record<string, any> = {}) => ({
  stage: "pr-open",
  branch: "feat-a",
  pr: { number: 7, url: "http://pr/7" },
  worker_session_id: "dead",
  ...over,
});

describe("relaunch handler", () => {
  it("assess flags eligible slices whose session is gone, respecting filters", async () => {
    const state = loopState({
      slices: {
        gone: eligibleSlice(),
        alive: eligibleSlice({ worker_session_id: "live" }),
        notEligible: eligibleSlice({ stage: "queued" }),
        noPr: eligibleSlice({ pr: {} }),
        noBranch: eligibleSlice({ branch: "" }),
      },
      sessions: [{ id: "live", group: "legate-workers" }],
    });
    const ids = assess(state).map((d) => d.sliceId);
    expect(ids).toEqual(["gone"]);
    const d = assess(state)[0];
    expect(d).toMatchObject({ bareBranch: "feat-a", featureBranch: "feature/feat-a", attempt: 1, limit: 3 });
    expect(d.worktreePath).toBe("/home/u/Development/WorkTrees/March/feature-feat-a");
  });

  it("no longer hard-stops at a retry count — it keeps retrying (backs off instead)", async () => {
    // With the old hard cap a slice at count 3 was parked forever. Now it stays
    // selectable (the backoff timer, not a fixed limit, paces it). ts is not a
    // real date here so the backoff gate can't fire → eligible, attempt 4.
    const state = loopState({
      slices: { gone: eligibleSlice() },
      raw: { slices: {}, transient_retry_counts: { "relaunch-steward:gone": 3 } },
    });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ sliceId: "gone", mode: "auto", attempt: 4 });
  });

  it("apply recreates a missing worktree, launches, sends resume, and rebinds the slice", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh" }));
    const deps: RelaunchDeps = { worktreeExists: vi.fn(() => false), ensureWorktree: vi.fn(async () => {}) };
    const res = await apply(assess(state), c, state, deps);

    expect(deps.ensureWorktree).toHaveBeenCalledWith(
      "/home/u/Development/WorkTrees/March/feature-feat-a",
      "feature/feat-a",
      "/home/u/Development/March",
    );
    expect(c.castra.launchSession).toHaveBeenCalledWith(expect.objectContaining({ createBranch: false, branch: "feat-a", model: "opus" }));
    expect(c.castra.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "fresh" }));
    expect(slice.worker_session_id).toBe("fresh");
    expect(state.raw.transient_retry_counts["relaunch-steward:gone"]).toBe(1);
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", sessionId: "fresh" });
    // #175: Herald steward.relaunched + retry.counted transition events. The
    // relaunch now records the LIVE worktree (#410/#412) — here the launch reported
    // none, so it falls back to the decision's worktree path.
    expect(c.emitTransition).toHaveBeenCalledWith({
      type: "steward.relaunched",
      sliceId: "gone",
      sessionId: "fresh",
      worktreePath: "/home/u/Development/WorkTrees/March/feature-feat-a",
    });
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "relaunch-steward:gone", count: 1 });
  });

  it("#308: registers the live steward with Brood under the launch-reported worktree", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/feature-feat-a-newhash" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(assess(state), c, state, deps);

    expect(c.broodRegister).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "fresh",
        kind: "steward",
        status: "running",
        agentDeckSessionId: "fresh",
        profile: "p",
        group: "legate-workers",
        branch: "feature/feat-a",
        worktreePath: "/wt/feature-feat-a-newhash",
      }),
    );
    // The slice tracks the LIVE worktree from the launch response, not the guess.
    expect((slice as any).worktree_path).toBe("/wt/feature-feat-a-newhash");
    // …and the steward.relaunched event records that SAME live worktree so a
    // cold-start rebuild keeps it (#410/#412), not the assess-time guess.
    expect(c.emitTransition).toHaveBeenCalledWith({
      type: "steward.relaunched",
      sliceId: "gone",
      sessionId: "fresh",
      worktreePath: "/wt/feature-feat-a-newhash",
    });
  });

  it("#308: reaps the prior steward when it sits on a DISTINCT worktree", async () => {
    const slice = eligibleSlice({ worker_session_id: "old", worktree_path: "/wt/feature-feat-a-oldhash" });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "new", worktreePath: "/wt/feature-feat-a-newhash" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    const res = await apply(assess(state), c, state, deps);

    expect(c.broodTeardown).toHaveBeenCalledWith("old", {
      force: true,
      reason: "steward-relaunch",
      traceKey: "gone",
    });
    expect(res.actions[0].detail).toContain("reaped prior steward old");
    expect(slice.worker_session_id).toBe("new");
  });

  it("does not relaunch a slice whose cleanup teardown is still pending", async () => {
    const slice = eligibleSlice();
    const state = loopState({
      slices: { gone: slice },
      raw: { slices: { gone: slice }, transient_retry_counts: { "pending-teardown:cleanup:old:gone": 1 } },
    });
    expect(assess(state)).toEqual([]);
    state.raw.transient_retry_counts["pending-teardown:cleanup:old:gone"] = 0;
    expect(assess(state).map((d) => d.sliceId)).toEqual(["gone"]);
  });

  it("retries deferred prior-steward teardown without relaunching again", async () => {
    const slice = eligibleSlice({ worker_session_id: "old", worktree_path: "/wt/feature-feat-a-oldhash" });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    let ok = false;
    const c = ctx(() => ({ sessionId: "new", worktreePath: "/wt/feature-feat-a-newhash" }), {
      teardown: () => ok
        ? { ok: true, notTracked: false, detail: "" }
        : { ok: false, notTracked: false, deferred: true, detail: "tearing-down" },
    });
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };

    await apply(assess(state), c, state, deps);
    expect(slice.worker_session_id).toBe("new");
    ok = true;
    await apply([], c, state, deps);
    await apply([], c, state, deps);
    expect(c.broodTeardown).toHaveBeenCalledTimes(2);
    expect(c.broodTeardown).toHaveBeenLastCalledWith("old", {
      force: true, reason: "steward-relaunch", traceKey: "gone",
    });
    expect(c.castra.launchSession).toHaveBeenCalledTimes(1);
  });

  it("#308: registers parentId from the slice's Hatchery spawn id (preserves the spawn group)", async () => {
    const slice = eligibleSlice({ hatchery: { spawn_id: "spawn-42", backend: "codex" } });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/feature-feat-a" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(assess(state), c, state, deps);

    expect(c.broodRegister).toHaveBeenCalledWith(expect.objectContaining({ id: "fresh", parentId: "spawn-42" }));
  });

  it("#308: omits parentId when the slice has no Hatchery spawn id", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/feature-feat-a" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(assess(state), c, state, deps);

    const reg = (c.broodRegister as any).mock.calls[0][0];
    expect(reg).not.toHaveProperty("parentId");
  });

  it("#308: same-worktree relaunch retires the prior row instead of tearing it down", async () => {
    const sharedWorktree = "/wt/feature-feat-a";
    const slice = eligibleSlice({ worker_session_id: "old", worktree_path: sharedWorktree });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "new", worktreePath: sharedWorktree }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    const res = await apply(assess(state), c, state, deps);

    // Never a worktree-pruning teardown on a shared worktree (#304 would reap the live one).
    expect(c.broodTeardown).not.toHaveBeenCalled();
    // New row registered + prior row retired → exactly one active row for the worktree.
    expect(c.broodRegister).toHaveBeenCalledWith(expect.objectContaining({ id: "new", worktreePath: sharedWorktree }));
    expect(c.broodRetire).toHaveBeenCalledWith("old");
    expect(res.actions[0].detail).toContain("retired prior steward old");
  });

  it("#308: relaunch still succeeds and rebinds when Brood register fails (best-effort)", async () => {
    const slice = eligibleSlice({ worker_session_id: "old", worktree_path: "/wt/feature-feat-a-oldhash" });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "new", worktreePath: "/wt/feature-feat-a-newhash" }), {
      register: () => ({ ok: false, detail: "brood down" }),
    });
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    const res = await apply(assess(state), c, state, deps);

    expect(slice.worker_session_id).toBe("new");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", sessionId: "new" });
    expect(res.actions[0].detail).toContain("Brood register failed");
    // A reap still runs (best-effort register failure does not block it).
    expect(c.broodTeardown).toHaveBeenCalledWith("old", expect.objectContaining({ reason: "steward-relaunch" }));
  });

  it("apply records relaunch-failed and skips launch when worktree recreation throws", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh" }));
    const deps: RelaunchDeps = {
      worktreeExists: () => false,
      ensureWorktree: async () => {
        throw new Error("git boom");
      },
    };
    const res = await apply(assess(state), c, state, deps);
    expect(c.castra.launchSession).not.toHaveBeenCalled();
    expect(res.actions[0]).toMatchObject({ action: "relaunch-failed" });
    expect(slice.worker_session_id).toBe("dead");
    // FIX 2: the FAILED attempt is counted against the budget (else it would
    // retry every tick forever) and durably recorded via retry.counted.
    expect(state.raw.transient_retry_counts["relaunch-steward:gone"]).toBe(1);
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "retry.counted", key: "relaunch-steward:gone", count: 1 });
  });

  it("a failing auto relaunch backs off, then becomes eligible again after the cooldown", async () => {
    const t0 = "2026-06-26T00:00:00.000Z";
    const slice = eligibleSlice();
    const state = loopState({ ts: t0, slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = { ...ctx(() => { throw new Error("castra down"); }), ts: t0 };
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };

    const res = await apply(assess(state), c, state, deps);
    expect(res.actions[0]).toMatchObject({ action: "relaunch-failed" });
    // A backoff window was scheduled in the future…
    const until = state.raw.relaunch_backoff_until.gone;
    expect(until).toBeGreaterThan(Date.parse(t0));
    // …so an immediate re-assess (same tick time) skips it — no churn.
    expect(assess(state)).toEqual([]);
    // Once the cooldown elapses it is selectable again (retries indefinitely).
    state.ts = "2026-06-26T01:00:00.000Z";
    const later = assess(state);
    expect(later).toHaveLength(1);
    expect(later[0]).toMatchObject({ sliceId: "gone", attempt: 2 });
  });

  it("auto path: AIMD caps attempts at the rate and increases it after a clean sweep", async () => {
    // Three stranded slices but rate 1 → only the longest-waiting is attempted,
    // flagged rate-limited; a clean success bumps the rate to 2.
    const mk = () => eligibleSlice();
    const slices = { a: mk(), b: mk(), c: mk() };
    const state = loopState({ slices, raw: { slices, recovery_rate: 1 } });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ mode: "auto", autoRateLimited: true });

    const c = ctx(() => ({ sessionId: "fresh" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(decisions, c, state, deps);
    expect(state.raw.recovery_rate).toBe(2); // additive increase
  });

  it("auto path: any failure halves the AIMD rate (multiplicative decrease)", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice }, recovery_rate: 4 } });
    const c = ctx(() => { throw new Error("castra down"); });
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(assess(state), c, state, deps);
    expect(state.raw.recovery_rate).toBe(2); // 4 → 2
  });

  it("auto path: covers an escalated-infra slice with a dead steward by un-escalating it", async () => {
    const slice = eligibleSlice({ stage: "escalated", escalated_reason: "hatchery_dispatch_failed" });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ mode: "auto", unescalateStage: "pr-open" });

    const c = ctx(() => ({ sessionId: "fresh" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(decisions, c, state, deps);
    expect(slice.stage).toBe("pr-open");
    expect((slice as any).escalated_reason).toBeUndefined();
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "slice.stage.changed", sliceId: "gone", stage: "pr-open" });
    expect(slice.worker_session_id).toBe("fresh");
  });

  it("auto path: recovers a human-hold (awaiting_input) slice once its steward session is GONE", async () => {
    // A dead session has no live prompt for the operator to answer, so the
    // human-hold reason no longer holds — the slice is un-escalated + relaunched
    // (non-destructive). Drains the false-positive backlog with no operator input.
    const slice = eligibleSlice({ stage: "escalated", escalated_reason: "steward_awaiting_input" });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ mode: "auto", unescalateStage: "pr-open" });

    const c = ctx(() => ({ sessionId: "fresh" }));
    const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };
    await apply(decisions, c, state, deps);
    expect(slice.stage).toBe("pr-open");
    expect((slice as any).escalated_reason).toBeUndefined();
    expect(slice.worker_session_id).toBe("fresh");
  });

  it("auto path: still HOLDS an awaiting_input slice whose steward session is LIVE (operator can answer)", async () => {
    const slice = eligibleSlice({
      stage: "escalated",
      escalated_reason: "steward_awaiting_input",
      worker_session_id: "live",
    });
    const state = loopState({
      slices: { hold: slice },
      raw: { slices: { hold: slice } },
      sessions: [{ id: "live", group: "legate-workers" }],
    });
    expect(assess(state)).toEqual([]);
  });

  it("ladder path: a recovery_rung slice keeps the bounded, backoff-free behavior", async () => {
    // Even with a future backoff timer, an operator-driven (ladder) slice is
    // selected every tick until RELAUNCH_LIMIT — the operator path stays prompt.
    const slice = eligibleSlice({ recovery_rung: 1 });
    const state = loopState({
      ts: "2026-06-26T00:00:00.000Z",
      slices: { gone: slice },
      raw: {
        slices: { gone: slice },
        relaunch_backoff_until: { gone: Date.parse("2030-01-01T00:00:00.000Z") },
      },
    });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ mode: "ladder", attempt: 1, limit: 3 });
  });

  it("relaunchBackoffMs grows exponentially and is deterministic per slice", async () => {
    const a1 = relaunchBackoffMs(1, "slice-x");
    const a2 = relaunchBackoffMs(2, "slice-x");
    const a3 = relaunchBackoffMs(3, "slice-x");
    expect(a2).toBeGreaterThan(a1);
    expect(a3).toBeGreaterThan(a2);
    // Deterministic: same inputs → same output (cold-start / test stable).
    expect(relaunchBackoffMs(1, "slice-x")).toBe(a1);
    // Plateaus at the cap (with up to +20% jitter).
    expect(relaunchBackoffMs(99, "slice-x")).toBeLessThanOrEqual(Math.round(RELAUNCH_BACKOFF_MAX_MS * 1.2));
  });
});

describe("operator relaunch (#593)", () => {
  // Snapshot produced by the real observer from the recorded GitHub pages for
  // PR #719 with its first CodeRabbit thread reopened (see
  // tests/fixtures/github-review-pages/README.md and the sense-io test that
  // produces it). Threads are identified by their recorded ids.
  const reopened = JSON.parse(readFileSync(
    new URL("../../../../tests/fixtures/github-review-pages/pr-719-reopened-thread-slice-pr-changed.json", import.meta.url), "utf8",
  )).pr;
  const thread = reopened.unresolved_threads[0];
  const T = String(thread.id);
  const C = thread.comment_ids.map(String);

  const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn(async () => {}) };
  const emitted = (c: HandlerContext): any[] => (c.emitTransition as any).mock.calls.map((a: any[]) => a[0]);

  it("replaces a LIVE steward: removes its session (keeping the worktree) then launches a fresh one", async () => {
    const raw = { slices: { s: eligibleSlice({ worker_session_id: "live", worktree_path: "/wt/s" }) } };
    const live = { id: "live", group: "legate-workers" };
    const state = loopState({
      raw,
      slices: raw.slices,
      sessions: [live],
      sessionsById: new Map([["live", live]]),
      relaunchRequests: [{ sliceId: "s", seq: 12 }],
    });
    const decisions = assess(state);
    expect(decisions).toEqual([expect.objectContaining({ sliceId: "s", mode: "operator", requestSeq: 12 })]);

    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/s" }));
    c.castra.removeSession = vi.fn(async () => ({ removed: true }));
    const res = await apply(decisions, c, state, deps);
    expect(c.castra.removeSession).toHaveBeenCalledWith({ profile: "p", sessionId: "live", pruneWorktree: false, traceKey: "s" });
    expect(c.castra.launchSession).toHaveBeenCalledTimes(1);
    expect(state.slices.s.worker_session_id).toBe("fresh");
    expect(emitted(c)).toContainEqual({ type: "steward.relaunched", sliceId: "s", sessionId: "fresh", worktreePath: "/wt/s", requestSeq: 12 });
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", detail: expect.stringContaining("operator request") });
    // No retry budget is spent, and the settled request is not re-read next tick.
    expect((state.raw as any).transient_retry_counts).toBeUndefined();
    expect(assess(state).filter((d) => d.mode === "operator")).toEqual([]);
  });

  it("marks the slice relaunching across its awaits, so an overlapping resend is not recorded", async () => {
    const raw = { slices: { s: eligibleSlice({ worker_session_id: "live", worktree_path: "/wt/s" }) } };
    const live = { id: "live", group: "legate-workers" };
    const state = loopState({
      raw,
      slices: raw.slices,
      sessions: [live],
      sessionsById: new Map([["live", live]]),
      relaunchRequests: [{ sliceId: "s", seq: 12 }],
    });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/s" }));
    c.castra.removeSession = vi.fn(async () => ({ removed: true }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const launch = c.castra.launchSession as any;
    c.castra.launchSession = vi.fn(async (...args: any[]) => {
      await gate;
      return launch(...args);
    }) as any;
    const slice = state.slices.s;
    const before = relaunchGeneration(slice); // what a resend captures before its send
    const running = apply(assess(state), c, state, deps);
    await vi.waitFor(() => expect(c.castra.launchSession).toHaveBeenCalled());
    // Mid-relaunch: the old session is still bound, but a resend that delivered
    // to it now must not record its comment ids as handled.
    expect(slice.worker_session_id).toBe("live");
    expect(slice.relaunch_in_progress).toBe(true);
    expect(resendStillCurrent(slice, slice, "live", before)).toBe(false);
    release();
    await running;
    expect(slice.worker_session_id).toBe("fresh");
    expect(slice.relaunch_in_progress).toBeUndefined();
    expect(resendStillCurrent(slice, slice, "fresh", relaunchGeneration(slice))).toBe(true);
  });

  it("removal succeeds, launch fails, then a pending resend returns: it is not recorded", async () => {
    const raw = { slices: { s: eligibleSlice({ worker_session_id: "live", worktree_path: "/wt/s" }) } };
    const live = { id: "live", group: "legate-workers" };
    const state = loopState({
      raw,
      slices: raw.slices,
      sessions: [live],
      sessionsById: new Map([["live", live]]),
      relaunchRequests: [{ sliceId: "s", seq: 3 }],
    });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/s" }));
    c.castra.removeSession = vi.fn(async () => ({ removed: true }));
    c.castra.launchSession = vi.fn(async () => {
      throw new Error("castra down");
    }) as any;
    const slice = state.slices.s;
    const before = relaunchGeneration(slice); // resend captured this, then awaited its send
    c.broodRetire = vi.fn(async () => ({ ok: true }) as any);
    await apply(assess(state), c, state, deps);
    expect(c.castra.removeSession).toHaveBeenCalled();
    // The removed steward's Brood row is retired even though no replacement launched.
    expect(c.broodRetire).toHaveBeenCalledWith("live");
    // The relaunch is over and the removed session is still bound, but the
    // generation moved, so the resend's late return refuses to record.
    expect(slice.relaunch_in_progress).toBeUndefined();
    expect(slice.worker_session_id).toBe("live");
    expect(resendStillCurrent(slice, slice, "live", before)).toBe(false);
  });

  it("resendReviewThreads: a send held across a removal-then-failed-launch relaunch returns 409 and records nothing", async () => {
    const raw = {
      slices: {
        s: eligibleSlice({ worker_session_id: "live", worktree_path: "/wt/s", stage: "pr-open", pr: reopened }),
      },
    };
    const live = { id: "live", group: "legate-workers" };
    const state = loopState({
      raw,
      slices: raw.slices,
      sessions: [live],
      sessionsById: new Map([["live", live]]),
      relaunchRequests: [{ sliceId: "s", seq: 3 }],
    });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/s" }));
    c.castra.removeSession = vi.fn(async () => ({ removed: true }));
    c.castra.launchSession = vi.fn(async () => {
      throw new Error("castra down");
    }) as any;
    const slice = state.slices.s;
    const observed = reopened;

    // Hold the steward send open until the relaunch has removed the session and
    // failed to launch a replacement.
    let delivered!: () => void;
    const sendHeld = new Promise<void>((r) => (delivered = r));
    const send = vi.fn(async () => sendHeld);
    const record = vi.fn(async () => null);
    const resend = resendWithDeps({ profile: "p", sliceId: "s", threadIds: [T] }, slice, observed, {
      send,
      currentSlice: () => state.raw.slices.s,
      record,
      now: () => "T",
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith("live", expect.any(String)));

    await apply(assess(state), c, state, deps);
    expect(c.castra.removeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "live" }));
    expect(slice.worker_session_id).toBe("live"); // the removed session is still bound
    expect(slice.relaunch_in_progress).toBeUndefined();

    delivered();
    const { result, attributes } = await resend;
    expect(result).toMatchObject({ ok: false, status: 409, delivered: true, threadIds: [T], commentIds: C });
    expect(attributes).toEqual({ "march.failure_stage": "incarnation" });
    // Nothing recorded: no handled ids on the warm slice and no feedback event.
    expect(record).not.toHaveBeenCalled();
    expect(slice.review_fix_seen_comment_ids).toBeUndefined();
    expect(slice.review_fix_rounds).toBeUndefined();
    expect(slice.stage).toBe("pr-open");
  });

  it("records each separately delivered resend, including seen comments and threads already at the cap", async () => {
    const pr = reopened;
    const slice: any = eligibleSlice({
      worker_session_id: "live", stage: "pr-open", pr, review_fix_rounds: { [T]: 3 }, review_fix_seen_comment_ids: C,
    });
    const send = vi.fn(async () => {});
    const record = vi.fn<Parameters<typeof resendWithDeps>[3]["record"]>(async () => null);
    for (let i = 0; i < 2; i++) {
      const { result } = await resendWithDeps(
        { profile: "p", sliceId: "s" }, slice, pr,
        { send, currentSlice: () => slice, record, now: () => "T" },
      );
      expect(result).toMatchObject({ ok: true, delivered: true, commentIds: C });
    }
    expect(send).toHaveBeenCalledTimes(2);
    const deliveries = record.mock.calls.map(([event]) => event.type === "slice.stage.changed" && event.handledFeedback?.threadFix);
    expect(deliveries).toMatchObject([
      { threads: [{ threadId: T, ordinal: 4 }] },
      { threads: [{ threadId: T, ordinal: 5 }] },
    ]);
    expect(deliveries[0] && deliveries[0].deliveryId).not.toBe(deliveries[1] && deliveries[1].deliveryId);
    expect(slice.review_fix_seen_comment_ids).toEqual(C);
    expect(slice.review_fix_rounds).toEqual({ [T]: 5 });
  });

  it("un-escalates an escalated slice and ignores the self-heal backoff", async () => {
    // An ACTIVE backoff window: a real tick time, a deadline after it, and a prior
    // attempt (coolingDown needs all three).
    const ts = "2026-11-21T00:00:00.000Z";
    const raw = {
      slices: { s: eligibleSlice({ stage: "escalated", escalated_reason: "needs_human_judgement" }) },
      relaunch_backoff_until: { s: Date.parse(ts) + 60 * 60_000 },
      transient_retry_counts: { "relaunch-steward:s": 1 },
    };
    // Without the request the auto path holds the slice while it cools down…
    expect(assess(loopState({ ts, raw, slices: raw.slices })).filter((x) => x.sliceId === "s")).toEqual([]);
    // …and the operator request bypasses that same backoff.
    const state = loopState({ ts, raw, slices: raw.slices, relaunchRequests: [{ sliceId: "s", seq: 3 }] });
    const [d] = assess(state);
    expect(d).toMatchObject({ mode: "operator", unescalateStage: "pr-open" });
    const c = ctx(() => ({ sessionId: "fresh" }));
    await apply([d], c, state, deps);
    expect(state.slices.s.stage).toBe("pr-open");
    expect(emitted(c)).toContainEqual({ type: "slice.stage.changed", sliceId: "s", stage: "pr-open" });
  });

  it("refuses a slice with nothing to re-attach to, and a launch failure, without spending retry budget", async () => {
    const raw = { slices: { noPr: eligibleSlice({ pr: {} }), boom: eligibleSlice() } };
    const state = loopState({
      raw,
      slices: raw.slices,
      relaunchRequests: [{ sliceId: "noPr", seq: 1 }, { sliceId: "boom", seq: 2 }, { sliceId: "ghost", seq: 3 }],
    });
    const decisions = assess(state);
    expect(decisions.map((d) => [d.sliceId, d.refusal ? "refuse" : "go"])).toEqual([
      ["noPr", "refuse"],
      ["boom", "go"],
      ["ghost", "refuse"],
    ]);
    const c = ctx(() => {
      throw new Error("castra down");
    });
    await apply(decisions, c, state, deps);
    const refusals = emitted(c).filter((e) => e.type === "slice.operator.refused");
    expect(refusals.map((e) => e.sliceId)).toEqual(["noPr", "boom", "ghost"]);
    expect(refusals.every((e) => e.action === "relaunch")).toBe(true);
    expect(refusals[1].reason).toContain("castra down");
    expect(emitted(c).some((e) => e.type === "retry.counted")).toBe(false);
    expect(assess(state).filter((d) => d.mode === "operator")).toEqual([]);
  });

  it("an operator-owned slice is not also picked up by the auto path", () => {
    const raw = { slices: { s: eligibleSlice() } };
    const state = loopState({ raw, slices: raw.slices, relaunchRequests: [{ sliceId: "s", seq: 1 }] });
    expect(assess(state).map((d) => d.mode)).toEqual(["operator"]);
  });
});

describe("relaunch stopped stewards (#587)", () => {
  const deps: RelaunchDeps = { worktreeExists: () => true, ensureWorktree: vi.fn() };

  it("leaves a stopped session alone while castra-recover still has budget (recovery_pending)", () => {
    const state = loopState({
      slices: { s: eligibleSlice({ worker_session_id: "w1" }) },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped", recovery_pending: true }],
    });
    expect(assess(state)).toEqual([]);
  });

  it("never replaces a stopped session whose restart budget isn't confirmed spent", () => {
    // e.g. a stale `stopped` observation of a session Castra already sees as live
    // (so the sweep returned no result for it and no recovery_pending was set).
    const state = loopState({
      slices: { s: eligibleSlice({ worker_session_id: "w1" }) },
      raw: { slices: {}, castra_recover_attempts: { w1: 1 } },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped" }],
    });
    expect(assess(state)).toEqual([]);
    const untouched = loopState({
      slices: { s: eligibleSlice({ worker_session_id: "w1" }) },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped" }],
    });
    expect(assess(untouched)).toEqual([]);
  });

  it("skips a budget-spent stopped session the sweep just touched (recovery_pending)", () => {
    const state = loopState({
      slices: { s: eligibleSlice({ worker_session_id: "w1" }) },
      raw: { slices: {}, castra_recover_attempts: { w1: MAX_RECOVER_ATTEMPTS } },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped", recovery_pending: true }],
    });
    expect(assess(state)).toEqual([]);
  });

  it("still treats errored and running listed sessions as present", () => {
    const state = loopState({
      slices: {
        e: eligibleSlice({ worker_session_id: "w-err" }),
        r: eligibleSlice({ worker_session_id: "w-run" }),
      },
      sessions: [
        { id: "w-err", group: "legate-workers", status: "error" },
        { id: "w-run", group: "legate-workers", status: "running" },
      ],
    });
    expect(assess(state)).toEqual([]);
  });

  it("relaunches a stopped steward whose restart budget is spent, dropping the stale session first", async () => {
    const slice = eligibleSlice({ worker_session_id: "w1", worktree_path: "/wt/feature-feat-a" });
    const state = loopState({
      slices: { s: slice },
      raw: { slices: { s: slice }, castra_recover_attempts: { w1: MAX_RECOVER_ATTEMPTS } },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped" }],
    });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ sliceId: "s", removeStaleSessionId: "w1" });

    const order: string[] = [];
    const c = ctx(() => {
      order.push("launch");
      return { sessionId: "fresh" };
    });
    c.castra.removeSession = vi.fn(async () => {
      order.push("remove");
    });
    const res = await apply(decisions, c, state, deps);

    expect(c.castra.removeSession).toHaveBeenCalledWith(
      expect.objectContaining({ profile: "p", sessionId: "w1", pruneWorktree: false, traceKey: "s" }),
    );
    expect(order).toEqual(["remove", "launch"]);
    expect(slice.worker_session_id).toBe("fresh");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", sessionId: "fresh" });
    expect(res.actions[0].detail).toContain("dropped stopped session w1");
  });

  it("still relaunches when dropping the stale stopped session fails", async () => {
    const slice = eligibleSlice({ worker_session_id: "w1" });
    const state = loopState({
      slices: { s: slice },
      raw: { slices: { s: slice }, castra_recover_attempts: { w1: MAX_RECOVER_ATTEMPTS } },
      sessions: [{ id: "w1", group: "legate-workers", status: "stopped" }],
    });
    const c = ctx(() => ({ sessionId: "fresh" }));
    c.castra.removeSession = vi.fn(async () => {
      throw new Error("castra down");
    });
    const res = await apply(assess(state), c, state, deps);
    expect(c.castra.launchSession).toHaveBeenCalled();
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", sessionId: "fresh" });
    expect(res.actions[0].detail).toContain("could not drop stopped session w1");
  });

  it("does not drop anything for a vanished session", async () => {
    const slice = eligibleSlice();
    const state = loopState({ slices: { s: slice }, raw: { slices: { s: slice } } });
    const decisions = assess(state);
    expect(decisions[0].removeStaleSessionId).toBeUndefined();
    const c = ctx(() => ({ sessionId: "fresh" }));
    c.castra.removeSession = vi.fn();
    await apply(decisions, c, state, deps);
    expect(c.castra.removeSession).not.toHaveBeenCalled();
  });
});

describe("relaunch with no pull request yet", () => {
  const WT = "/wt/feature-feat-a";
  const deps = (exists = true): RelaunchDeps => ({ worktreeExists: vi.fn(() => exists), ensureWorktree: vi.fn(async () => {}) });
  /** An `implementing` slice whose Steward died before a pull request existed. */
  const stranded = (over: Record<string, any> = {}) => ({
    stage: "implementing",
    branch: "feat-a",
    pr: null,
    worker_session_id: "dead",
    worktree_path: WT,
    command: "smithy.forge",
    arguments: ["specs/a/a.tasks.md", "1"],
    artifact_path: "specs/a/a.tasks.md",
    hatchery: { backend: "codex", spawn_id: "20261129-abc123" },
    implementing_started_at: "2026-11-29T00:00:00.000Z",
    steward_nudge_sent_at: "2026-11-29T00:10:00.000Z",
    steward_nudge_count: 2,
    steward_stranded_escalated_at: "2026-11-29T00:25:00.000Z",
    ...over,
  });
  const review = (verdict: string, over: Record<string, any> = {}) => ({ verdict, at: "2026-11-29T00:05:00.000Z", ...over }) as any;
  const world = (slice: any, perSlice: Record<string, any> = {}, over: Partial<LoopState> = {}) =>
    loopState({ slices: { s: slice }, raw: { slices: { s: slice } }, perSlice: { s: perSlice }, ...over });
  const prompt = (c: any): string => c.castra.sendPrompt.mock.calls[0][0].prompt;

  it("no verdict: relaunches into the existing checkout with the review prompt", async () => {
    const slice = stranded();
    const state = world(slice);
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ sliceId: "s", mode: "auto", phase: "review", worktreePath: WT, prNumber: 0 });

    const c = ctx(() => ({ sessionId: "fresh" }));
    const d = deps();
    const res = await apply(decisions, c, state, d);

    expect(d.ensureWorktree).not.toHaveBeenCalled();
    expect(c.castra.launchSession).toHaveBeenCalledWith(expect.objectContaining({ createBranch: false, branch: "feat-a" }));
    const text = prompt(c);
    expect(text).toContain("march-steward:steward-review");
    expect(text).toContain("march steward report review --verdict <passed|unavailable|failed|steering>");
    expect(text).toContain("'REVIEW: <verdict>' on the final line");
    expect(text).toContain("'NEED: <summary> -- <next action>'");
    expect(text).toContain("Do not push or open a pull request in this turn.");
    expect(text).toContain("Smithy command: /smithy.forge specs/a/a.tasks.md 1");
    expect(text).toContain("Artifact: specs/a/a.tasks.md");
    expect(text).toContain("Spawn: 20261129-abc123 (codex)");
    expect(text).toContain("Checkout: " + WT);
    expect(text).not.toContain("[STEWARD-PUBLISH]");

    expect(slice.worker_session_id).toBe("fresh");
    // The stranded watchdog and its nudge count start again from this relaunch.
    expect(slice.implementing_started_at).toBe("T");
    expect(slice).not.toHaveProperty("steward_nudge_sent_at");
    expect(slice).not.toHaveProperty("steward_nudge_count");
    expect(slice).not.toHaveProperty("steward_stranded_escalated_at");
    // No publish prompt went out, so babysit still owns sending one.
    expect(slice).not.toHaveProperty("steward_publish_review_at");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", sessionId: "fresh", phase: "review" });
    expect(res.actions[0].detail).toContain("the unreviewed change (no pull request yet)");
    expect(c.emitTransition).toHaveBeenCalledWith({ type: "steward.relaunched", sliceId: "s", sessionId: "fresh", worktreePath: WT });
  });

  it("the review prompt names only what the slice record carries", async () => {
    const slice = stranded({ command: undefined, arguments: undefined, artifact_path: null, hatchery: { backend: "codex" } });
    const state = world(slice);
    const c = ctx(() => ({ sessionId: "fresh" }));
    await apply(assess(state), c, state, deps());
    const text = prompt(c);
    expect(text).toContain("Slice: s");
    expect(text).not.toContain("Smithy command:");
    expect(text).not.toContain("Artifact:");
    expect(text).not.toContain("Spawn:");
  });

  it("an approving verdict: relaunches with the publish prompt and records it as sent", async () => {
    const slice = stranded();
    const state = world(slice, { stewardReview: review("passed", { summary: "Checked the diff; fixed a typo; tests pass." }) });
    const decisions = assess(state);
    expect(decisions[0]).toMatchObject({ phase: "publish", review: { verdict: "passed", at: "2026-11-29T00:05:00.000Z" } });

    const c = ctx(() => ({ sessionId: "fresh" }));
    const res = await apply(decisions, c, state, deps());
    const text = prompt(c);
    expect(text).toContain("recorded the verdict 'passed'");
    expect(text).toContain("Its review summary: Checked the diff; fixed a typo; tests pass.");
    expect(text).toContain("[STEWARD-PUBLISH] Your review verdict (passed) is recorded.");
    expect(text).toContain("march steward report published");
    expect(text).not.toContain("march steward report review");

    // The markers babysit's own publish prompt sets: one prompt per review, and
    // the publish-phase stranded window runs from this relaunch.
    expect(slice).toMatchObject({
      steward_publish_review_at: "2026-11-29T00:05:00.000Z",
      steward_publish_sent_at: "T",
      last_processor_action: "steward-publish",
      last_processor_action_key: "steward-publish:2026-11-29T00:05:00.000Z",
      last_processor_action_at: "T",
      implementing_started_at: "T",
    });
    expect(slice).not.toHaveProperty("steward_nudge_count");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "publish" });
    expect(res.actions[0].detail).toContain("the reviewed change (passed, no pull request yet)");
  });

  it("a steering verdict: the publish prompt carries the recorded questions", async () => {
    const slice = stranded();
    const state = world(slice, { stewardReview: review("steering", { questions: ["SD-001: A or B? Blocks slice 2."] }) });
    const c = ctx(() => ({ sessionId: "fresh" }));
    await apply(assess(state), c, state, deps());
    const text = prompt(c);
    expect(text).toContain("Its steering questions:");
    expect(text).toContain("  - SD-001: A or B? Blocks slice 2.");
    expect(text).toContain("march:needs-steering");
  });

  it("an undelivered publish prompt leaves the markers unset, so babysit sends it", async () => {
    const slice = stranded();
    const state = world(slice, { stewardReview: review("unavailable") });
    const c = ctx(() => ({ sessionId: "fresh" }));
    c.castra.sendPrompt = vi.fn(async () => { throw new Error("pane busy"); });
    const res = await apply(assess(state), c, state, deps());
    expect(slice.worker_session_id).toBe("fresh");
    expect(slice).not.toHaveProperty("steward_publish_review_at");
    expect(slice).not.toHaveProperty("steward_publish_sent_at");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "publish" });
    expect(res.actions[0].detail).toContain("resume prompt not delivered");
  });

  it("a failed verdict is babysit's hold: not relaunched", () => {
    expect(assess(world(stranded(), { stewardReview: review("failed", { summary: "wrong spec" }) }))).toEqual([]);
  });

  it("a pull request the Steward reported, or Herald observed, gets the stand-by prompt", async () => {
    const published = { prNumber: 12, url: "https://github.com/acme/w/pull/12", headSha: "d".repeat(40), headBranch: "feature/feat-a", at: "x" };
    const reported = assess(world(stranded(), { stewardReview: review("passed"), stewardPublished: published }));
    expect(reported[0]).toMatchObject({ phase: "adopt", prNumber: 12, prUrl: "https://github.com/acme/w/pull/12" });
    expect(reported[0]).not.toHaveProperty("review");

    const slice = stranded();
    const state = world(slice, { pr: { number: 9, url: "http://pr/9", state: "OPEN" } });
    const decisions = assess(state);
    expect(decisions[0]).toMatchObject({ phase: "adopt", prNumber: 9 });
    const c = ctx(() => ({ sessionId: "fresh" }));
    // The branch is pushed, so a missing worktree is recreated as for an adopted PR.
    const d = deps(false);
    const res = await apply(decisions, c, state, d);
    expect(d.ensureWorktree).toHaveBeenCalled();
    expect(prompt(c)).toContain("re-launched March Hatchery management session for PR #9");
    expect(slice).not.toHaveProperty("steward_publish_review_at");
    expect(slice.implementing_started_at).toBe("2026-11-29T00:00:00.000Z");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "adopt" });

    // An observation that was skipped or failed is not a pull request.
    expect(assess(world(stranded(), { pr: { skipped: true } }))[0]).toMatchObject({ phase: "review" });
    expect(assess(world(stranded(), { pr: { error: "gh down", number: 9 } }))[0]).toMatchObject({ phase: "review" });
  });

  it.each([
    ["its Steward session is live", {}, { sessions: [{ id: "dead", group: "legate-workers" }] }],
    ["a live worker sits on its checkout under another id", { worker_session_id: null }, { sessions: [{ id: "other", group: "legate-workers", path: "/wt/feature-feat-a" }] }],
    ["a Hatchery job still owns it", { stage: "hatchery-pending", hatchery: { attempt_id: "a1" } }, {}],
    ["its integration failed", { hatchery: { attempt_id: "a1" }, integration_outcome: { status: "failed" } }, {}],
    ["a resume is pending", { resume_pending: "selected" }, {}],
    ["the operator ladder is walking it", { recovery_rung: 1 }, {}],
    ["a recovery was requested this tick", {}, { recoveryRequests: ["s"] }],
    ["its cleanup teardown is pending", {}, { raw: { slices: {}, transient_retry_counts: { "pending-teardown:cleanup:old:s": 1 } } }],
    ["no worktree is recorded", { worktree_path: null }, {}],
    ["it has no branch", { branch: "" }, {}],
    ["it is escalated", { stage: "escalated", escalated_reason: "steward_review_failed" }, {}],
    ["it is past implementing", { stage: "pr-open" }, {}],
  ])("leaves the slice alone when %s", (_name, sliceOver, stateOver) => {
    const state = world(stranded(sliceOver), {}, stateOver as Partial<LoopState>);
    expect(assess(state)).toEqual([]);
  });

  it("a lost checkout is never recreated: the attempt fails, backs off, and the operator hears once", async () => {
    const t0 = "2026-11-29T01:00:00.000Z";
    const slice = stranded();
    const state = world(slice, {}, { ts: t0 });
    const requestJudgement = vi.fn(async (input: any) => ({ kind: "processor_request", reason: input.reason, slice_id: input.sliceId }));
    const c = { ...ctx(() => ({ sessionId: "fresh" })), ts: t0, requestJudgement };
    const d = deps(false);

    const res = await apply(assess(state), c, state, d);
    expect(d.ensureWorktree).not.toHaveBeenCalled();
    expect(c.castra.launchSession).not.toHaveBeenCalled();
    expect(slice.worker_session_id).toBe("dead");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-failed", phase: "review" });
    expect(res.actions[0].detail).toContain("requeue the slice");
    expect(requestJudgement).toHaveBeenCalledTimes(1);
    expect(requestJudgement.mock.calls[0][0]).toMatchObject({
      requestKey: "relaunch-change-lost:s", sliceId: "s", sessionId: "dead", reason: "steward-change-lost",
    });
    expect(requestJudgement.mock.calls[0][0].detail).toContain("march legate requeue s");
    expect(res.requests).toHaveLength(1);
    // Counted and backed off like any failed relaunch.
    expect(state.raw.transient_retry_counts["relaunch-steward:s"]).toBe(1);
    expect(state.raw.relaunch_backoff_until.s).toBeGreaterThan(Date.parse(t0));
    expect(assess(state)).toEqual([]);

    // The next probe after the cooldown fails the same way and stays quiet.
    state.ts = "2026-11-29T03:00:00.000Z";
    const again = await apply(assess(state), { ...c, ts: state.ts }, state, d);
    expect(again.actions[0]).toMatchObject({ action: "relaunch-failed", phase: "review" });
    expect(requestJudgement).toHaveBeenCalledTimes(1);
    expect(again.requests).toEqual([]);

    // The checkout is back: the relaunch goes through and the marker clears.
    state.ts = "2026-11-29T09:00:00.000Z";
    const healed = await apply(assess(state), { ...c, ts: state.ts }, state, deps(true));
    expect(healed.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "review" });
    expect(slice).not.toHaveProperty("relaunch_change_lost_at");
  });

  it.each(["review", "publish"] as const)(
    "%s phase: a launch that lands on another checkout fails before the slice is rebound",
    async (phase) => {
      const t0 = "2026-11-29T01:00:00.000Z";
      const slice = stranded({ hatchery: { backend: "codex", spawn_id: "20261129-abc123", attempt_id: "a1" } });
      const state = world(slice, phase === "publish" ? { stewardReview: review("passed") } : {}, { ts: t0 });
      const c = { ...ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/feature-feat-a-newhash" })), ts: t0 };
      c.castra.removeSession = vi.fn(async () => ({ removed: true }));
      const res = await apply(assess(state), c, state, deps());

      // The slice keeps its recorded checkout, its session pointer and its Brood row.
      expect(slice.worker_session_id).toBe("dead");
      expect(slice.worktree_path).toBe(WT);
      expect(slice).not.toHaveProperty("steward_publish_review_at");
      expect(c.broodRegister).not.toHaveBeenCalled();
      expect(c.broodRetire).not.toHaveBeenCalled();
      expect(c.broodTeardown).not.toHaveBeenCalled();
      expect(c.castra.sendPrompt).not.toHaveBeenCalled();
      expect(c.emitTransition).not.toHaveBeenCalledWith(expect.objectContaining({ type: "steward.relaunched" }));
      // The session that was just launched does not stay behind, and its checkout
      // is not pruned: the reported path may be the recorded one under another name.
      expect(c.castra.removeSession).toHaveBeenCalledWith({ profile: "p", sessionId: "fresh", pruneWorktree: false, traceKey: "s" });
      expect(res.actions[0]).toMatchObject({ action: "relaunch-failed", sessionId: null, phase });
      expect(res.actions[0].detail).toContain("launch landed in /wt/feature-feat-a-newhash");
      expect(res.actions[0].detail).toContain("is in " + WT);
      expect(res.actions[0].detail).toContain("removed the new session fresh");
      // Counted and backed off like any failed relaunch.
      expect(state.raw.transient_retry_counts["relaunch-steward:s"]).toBe(1);
      expect(state.raw.relaunch_backoff_until.s).toBeGreaterThan(Date.parse(t0));
      expect(assess(state)).toEqual([]);
    },
  );

  it("a checkout mismatch whose new session cannot be removed says so, and still does not rebind", async () => {
    const slice = stranded();
    const state = world(slice);
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/elsewhere/feature-feat-a" }));
    c.castra.removeSession = vi.fn(async () => { throw new Error("castra down"); });
    const res = await apply(assess(state), c, state, deps());
    expect(slice.worker_session_id).toBe("dead");
    expect(res.actions[0]).toMatchObject({ action: "relaunch-failed", phase: "review" });
    expect(res.actions[0].detail).toContain("could not remove the new session fresh (castra down); it is not bound to the slice");
  });

  it("the same checkout under a trailing slash is not a mismatch", async () => {
    const slice = stranded();
    const state = world(slice);
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: WT + "/" }));
    const res = await apply(assess(state), c, state, deps());
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "review" });
    expect(slice.worker_session_id).toBe("fresh");
    // A teardown would delete the only copy of the applied change.
    expect(c.broodTeardown).not.toHaveBeenCalled();
    expect(c.broodRetire).toHaveBeenCalledWith("dead");
  });

  it("a pull-request relaunch still follows the launch to another checkout", async () => {
    const slice: any = eligibleSlice({ worktree_path: WT });
    const state = loopState({ slices: { gone: slice }, raw: { slices: { gone: slice } } });
    const c = ctx(() => ({ sessionId: "fresh", worktreePath: "/wt/feature-feat-a-newhash" }));
    const res = await apply(assess(state), c, state, deps());
    expect(res.actions[0]).toMatchObject({ action: "relaunch-steward", phase: "pr" });
    expect(slice.worktree_path).toBe("/wt/feature-feat-a-newhash");
  });

  it("clears the previous session's publish markers, so an undelivered prompt is babysit's to send", async () => {
    const earlier = {
      steward_publish_review_at: "2026-11-29T00:05:00.000Z",
      steward_publish_sent_at: "2026-11-29T00:06:00.000Z",
      last_processor_action: "steward-publish",
      last_processor_action_key: "steward-publish:2026-11-29T00:05:00.000Z",
      last_processor_action_at: "2026-11-29T00:06:00.000Z",
    };
    // The previous Steward was sent the publish prompt, then died.
    const undelivered = stranded(earlier);
    const state = world(undelivered, { stewardReview: review("passed") });
    const c = ctx(() => ({ sessionId: "fresh" }));
    c.castra.sendPrompt = vi.fn(async () => { throw new Error("pane busy"); });
    await apply(assess(state), c, state, deps());
    expect(undelivered.worker_session_id).toBe("fresh");
    for (const marker of Object.keys(earlier)) expect(undelivered).not.toHaveProperty(marker);

    // Delivered: the markers describe the prompt this session received.
    const delivered = stranded(earlier);
    const next = world(delivered, { stewardReview: review("passed") });
    await apply(assess(next), ctx(() => ({ sessionId: "fresh" })), next, deps());
    expect(delivered).toMatchObject({
      steward_publish_review_at: "2026-11-29T00:05:00.000Z",
      steward_publish_sent_at: "T",
      last_processor_action: "steward-publish",
      last_processor_action_at: "T",
    });

    // A marker for some other action is not this prompt's to clear.
    const other = stranded({ last_processor_action: "steward-nudge", last_processor_action_key: "k", last_processor_action_at: "x" });
    const third = world(other, { stewardReview: review("passed") });
    const failing = ctx(() => ({ sessionId: "fresh" }));
    failing.castra.sendPrompt = vi.fn(async () => { throw new Error("pane busy"); });
    await apply(assess(third), failing, third, deps());
    expect(other).toMatchObject({ last_processor_action: "steward-nudge", last_processor_action_key: "k" });
  });

  it("a change-lost request that could not be recorded is raised again on the next attempt", async () => {
    const t0 = "2026-11-29T01:00:00.000Z";
    const slice: any = stranded();
    const state = world(slice, {}, { ts: t0 });
    const requestJudgement = vi.fn(async (input: any): Promise<any> => ({ kind: "processor_request", reason: input.reason }));
    requestJudgement.mockRejectedValueOnce(new Error("herald append failed"));
    const c = { ...ctx(() => ({ sessionId: "fresh" })), ts: t0, requestJudgement };

    const first = await apply(assess(state), c, state, deps(false));
    expect(first.actions[0]).toMatchObject({ action: "relaunch-failed", phase: "review" });
    expect(first.requests).toEqual([]);
    expect(slice).not.toHaveProperty("relaunch_change_lost_at");

    state.ts = "2026-11-29T03:00:00.000Z";
    const second = await apply(assess(state), { ...c, ts: state.ts }, state, deps(false));
    expect(requestJudgement).toHaveBeenCalledTimes(2);
    expect(second.requests).toHaveLength(1);
    expect(slice.relaunch_change_lost_at).toBe("2026-11-29T03:00:00.000Z");
  });

  it("launches the replacement with the slice id and its dispatch attempt, so its reports are accepted", async () => {
    const slice = stranded({ hatchery: { backend: "codex", spawn_id: "20261129-abc123", attempt_id: "attempt-7" } });
    const state = world(slice);
    const c = ctx(() => ({ sessionId: "fresh" }));
    await apply(assess(state), c, state, deps());
    expect(c.castra.launchSession).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { sliceId: "s", attemptId: "attempt-7" },
    }));

    // A slice with no tracked attempt (adopted, or dispatched before tracking) names only itself.
    const untracked = eligibleSlice();
    const other = loopState({ slices: { gone: untracked }, raw: { slices: { gone: untracked } } });
    const c2 = ctx(() => ({ sessionId: "fresh" }));
    await apply(assess(other), c2, other, deps());
    expect(c2.castra.launchSession).toHaveBeenCalledWith(expect.objectContaining({ metadata: { sliceId: "gone" } }));
  });

  it("is paced by the same backoff and AIMD rate as a slice with a pull request", async () => {
    const slices = { a: stranded(), b: eligibleSlice(), c: stranded({ worktree_path: "/wt/c" }) };
    const state = loopState({ slices, raw: { slices, recovery_rate: 1 } });
    const decisions = assess(state);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ mode: "auto", autoRateLimited: true });
  });
});
