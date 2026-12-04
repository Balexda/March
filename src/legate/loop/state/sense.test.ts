/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import {
  createStaleRecheckTracker,
  rebuildWorkingState,
  selectStaleRecheck,
  senseFromHerald,
  senseObserved,
  STALE_RECHECK_MS,
  type SenseDeps,
} from "./sense.js";
import type { LoopMeta } from "../meta.js";
import { emptySystemState, reduce, type EventBody, type HeraldEvent, type SliceState, type SystemState } from "../../../herald/events.js";
import { dispatchableReady, liveSpawnCount } from "../pure/slice.js";

const meta = { worker_group: "legate-workers", repo: { name: "march", path: "/repo" } } as unknown as LoopMeta;

function deps(over: Partial<SenseDeps> = {}): SenseDeps {
  return {
    meta,
    now: () => "2026-05-20T00:00:00Z",
    listSessions: async () => [],
    readSmithyStatus: async () => ({ records: [], graph: {} }),
    queryPr: async () => ({}),
    sessionOutput: async () => ({ output: "" }),
    ...over,
  };
}

function foldedState(over: Partial<SystemState> = {}): SystemState {
  return { ...emptySystemState(), ...over };
}

function slice(over: Partial<SliceState> & { sliceId: string }): SliceState {
  return { ...over };
}

describe("senseFromHerald (Stage 1, Herald-backed)", () => {
  const prevRaw = () => ({ repo: { path: "/repo" }, slices: {}, archived_slices: {} });

  it("restores a durably recorded dispatch missing from warm state after a lost acknowledgement", async () => {
    const deadline = "2026-05-20T00:01:00.000Z";
    const sys = foldedState({ slices: { s1: slice({
      sliceId: "s1", branch: "work", stage: "hatchery-pending", jobId: "attempt",
      attemptId: "attempt", stewardDeadline: deadline,
    }) } });
    const state = await senseFromHerald(deps(), { consume: async () => sys }, prevRaw());
    expect(state.slices.s1).toMatchObject({
      stage: "hatchery-pending",
      hatchery: { attempt_id: "attempt", job_id: "attempt", steward_deadline: deadline },
    });
  });

  it("uses the projected budget once Herald has caught up to the warm append", async () => {
    const pr = { number: 7, review_repository: "acme/widgets" };
    const identity = { repository: "acme/widgets", number: 7 };
    const sys = foldedState({ slices: { s: slice({ sliceId: "s", pr }) } });
    const envelope = { source: "legate", profile: "p", id: "e", ts: "2026-05-20T00:00:00Z" } as const;
    const warm = { review_fix_pr: identity, review_fix_rounds: { t: 1 }, review_fix_recorded_through: 1 };
    const raw = { ...prevRaw(), slices: { s: warm } };
    const sense = () => senseFromHerald(deps(), { consume: async () => sys }, raw);
    expect((await sense()).slices.s.review_fix_rounds).toEqual({ t: 1 });
    reduce(sys, {
      ...envelope, seq: 1, type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
      handledFeedback: {
        kind: "inline", commentIds: ["c"], threadFix: {
          pr: identity, deliveryId: "d", origin: "ordinary-review-response", threads: [{ threadId: "t", ordinal: 1 }],
        },
      },
    });
    expect((await sense()).slices.s.review_fix_rounds).toEqual({ t: 1 });
    reduce(sys, { ...envelope, seq: 2, type: "slice.stage.changed", sliceId: "s", stage: "pr-open", threadFixReset: identity });
    expect((await sense()).slices.s.review_fix_rounds).toBeUndefined();
  });

  it("keeps a pending all-clear reset's cleared budget until Herald holds no spent budget", async () => {
    const pr = { number: 7, review_repository: "acme/widgets" };
    const identity = { repository: "acme/widgets", number: 7 };
    const sys = foldedState({ slices: { s: slice({ sliceId: "s", pr }) } });
    const envelope = { source: "legate", profile: "p", id: "e", ts: "2026-05-20T00:00:00Z" } as const;
    for (const [i, comment] of ["c1", "c2", "c3"].entries()) {
      reduce(sys, {
        ...envelope, seq: i + 1, type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
        handledFeedback: {
          kind: "inline", commentIds: [comment], threadFix: {
            pr: identity, deliveryId: `d${i}`, origin: "ordinary-review-response", threads: [{ threadId: "t", ordinal: i + 1 }],
          },
        },
      });
    }
    expect(sys.slices.s?.threadFixBudget?.counts).toEqual({ t: 3 });
    const warm: any = { stage: "pr-open", review_fix_reset_pending: identity };
    const raw = { ...prevRaw(), slices: { s: warm } };
    const sense = () => senseFromHerald(deps(), { consume: async () => sys }, raw);
    await sense();
    expect(warm.review_fix_rounds).toBeUndefined();
    expect(warm.review_fix_reset_pending).toEqual(identity);
    // Herald folds the reset: nothing is left to reset.
    reduce(sys, { ...envelope, seq: 4, type: "slice.stage.changed", sliceId: "s", stage: "pr-open", threadFixReset: identity });
    await sense();
    expect(warm.review_fix_reset_pending).toBeUndefined();
    expect(warm.review_fix_rounds).toBeUndefined();
  });

  it("keeps a delivered round counted while Herald has not accepted its record", async () => {
    const pr = { number: 7, review_repository: "acme/widgets" };
    const identity = { repository: "acme/widgets", number: 7 };
    const sys = foldedState({ slices: { s: slice({ sliceId: "s", pr }) } });
    const envelope = { source: "legate", profile: "p", id: "e", ts: "2026-05-20T00:00:00Z" } as const;
    const delivery = (ordinal: number): EventBody => ({
      type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
      handledFeedback: {
        kind: "inline", commentIds: [`c${ordinal}`], threadFix: {
          pr: identity, deliveryId: `d${ordinal}`, origin: "ordinary-review-response", threads: [{ threadId: "t", ordinal }],
        },
      },
    });
    reduce(sys, { ...envelope, seq: 1, ...delivery(1) } as HeraldEvent);
    const warm: any = { stage: "pr-in-fix", review_fix_pr: identity, review_fix_rounds: { t: 2 }, review_fix_unrecorded: [delivery(2)] };
    const raw = { ...prevRaw(), slices: { s: warm } };
    const sense = () => senseFromHerald(deps(), { consume: async () => sys }, raw);
    await sense();
    expect(warm.review_fix_rounds).toEqual({ t: 2 });
    // Herald accepts the retried record; the folded count now matches.
    reduce(sys, { ...envelope, seq: 2, ...delivery(2) } as HeraldEvent);
    delete warm.review_fix_unrecorded;
    await sense();
    expect(warm.review_fix_rounds).toEqual({ t: 2 });
  });

  it("maps the folded projection (sessions/workers/perSlice) into the LoopState", async () => {
    const sys = foldedState({
      sessions: {
        s1: { id: "s1", present: true, status: "running", group: "legate-workers", worktreePath: "/wt/s1", title: "steward-1" },
      },
      workers: { waiting: 0, running: 1, idle: 0, error: 0, stopped: 0, other: 0 },
      slices: {
        active: { sliceId: "active", stage: "pr-open", pr: { number: 7, state: "OPEN" }, recentOutput: { output: "log" } },
        bare: { sliceId: "bare" },
      },
    });
    const herald = { consume: vi.fn(async () => sys) };
    const state = await senseFromHerald(deps(), herald, prevRaw());

    // sessions are re-shaped to the agent-deck snake_case form the handlers read.
    expect(state.sessions).toEqual([
      { id: "s1", title: "steward-1", name: "steward-1", status: "running", group: "legate-workers", worktree_path: "/wt/s1", branch: undefined, created_at: undefined },
    ]);
    expect(state.sessionsById.get("s1")).toBeTruthy();
    expect(state.sessionsById.get("steward-1")).toBeTruthy();
    expect(state.workers).toMatchObject({ running: 1 });
    // perSlice only carries slices that actually have observed pr/output.
    expect(Object.keys(state.perSlice)).toEqual(["active"]);
    expect(state.perSlice.active!.pr).toMatchObject({ number: 7 });
    expect(state.perSlice.active!.recentOutput).toEqual({ output: "log" });
  });

  it("reads pending operator requeues off the fold every tick, warm or cold (#588)", async () => {
    const sys = foldedState({
      slices: {
        s1: { sliceId: "s1", stage: "escalated", requeueRequested: { seq: 9, closePr: false, operator: "jb" } },
        gone: { sliceId: "gone", recovered: true, requeueRequested: { seq: 3, closePr: false } },
        other: { sliceId: "other", stage: "pr-open" },
      },
    });
    const herald = { consume: vi.fn(async () => sys) };
    for (const raw of [prevRaw(), null]) {
      const state = await senseFromHerald(deps(), herald, raw as any);
      expect(state.requeueRequests).toEqual([{ sliceId: "s1", seq: 9, closePr: false, operator: "jb" }]);
    }
  });

  it("threads the in-memory working state across ticks (no state.json)", async () => {
    const raw = { repo: { path: "/repo" }, slices: { s: { worker_session_id: "x", stage: "implementing" } }, archived_slices: { old: {} } };
    const herald = { consume: vi.fn(async () => emptySystemState()) };
    const state = await senseFromHerald(deps(), herald, raw);
    expect(state.statePresent).toBe(true);
    expect(state.raw).toBe(raw); // same object reused, not re-read from disk
    expect(state.slices).toBe(raw.slices);
    expect(state.slices).toHaveProperty("s");
    expect(state.archived).toHaveProperty("old");
    expect(herald.consume).toHaveBeenCalledOnce();
  });

  it("rebuilds the working state from the fold on cold start (prevRaw null)", async () => {
    const sys = foldedState({
      slices: {
        live: { sliceId: "live", stage: "implementing", branch: "smithy/forge/x", worktreePath: "/wt/x", sessionId: "sess-1", pr: { number: 9, state: "OPEN" } },
        done: { sliceId: "done", stage: "merged", branch: "smithy/forge/y", archived: true, pr: { number: 4, state: "MERGED", url: "u" } },
      },
      retries: { "spawn-error:live": 2 },
    });
    const herald = { consume: vi.fn(async () => sys) };
    const state = await senseFromHerald(deps(), herald, null);

    expect(state.raw.slices.live).toMatchObject({
      worker_session_id: "sess-1",
      branch: "smithy/forge/x",
      worktree_path: "/wt/x",
      stage: "implementing",
      pr: { number: 9, state: "OPEN" },
    });
    // archived slices land in archived_slices, not the live set.
    expect(state.raw.slices).not.toHaveProperty("done");
    expect(state.raw.archived_slices.done).toMatchObject({ pr_number: 4, pr_url: "u", branch: "smithy/forge/y", terminal_state: "MERGED" });
    expect(state.raw.transient_retry_counts).toEqual({ "spawn-error:live": 2 });
    expect(state.raw.repo).toMatchObject({ path: "/repo" });
  });

  it("reads smithy ready records as a pure read (Herald owns the sync, #300)", async () => {
    // SenseDeps no longer carries a syncDefaultBranch — the legate never fetches
    // (Herald owns the default-branch sync). The smithy read is pure and still
    // surfaces the ready set from whatever the local checkout reports.
    const readSmithyStatus = vi.fn(async () => ({ records: [{ path: "a", next_action: { command: "smithy.forge" } }], graph: {} }));
    const sense = deps({ readSmithyStatus });
    expect(sense).not.toHaveProperty("syncDefaultBranch");
    const herald = { consume: vi.fn(async () => emptySystemState()) };
    const state = await senseFromHerald(sense, herald, prevRaw());
    expect(readSmithyStatus).toHaveBeenCalledWith("/repo");
    expect(state.smithy.ok).toBe(true);
    expect(state.smithy.queue.dispatchable).toBe(1);
  });

  it("dispatchable excludes ready items already in-flight/escalated (#219, graph-less fallback)", async () => {
    // One ready item ("a"); the working state already has it implementing and an
    // escalated slice ("b"). Raw ready=2 but neither dispatches → dispatchable 0.
    // Without a dependency graph the node-level depth metric has nothing to
    // classify, so blocked/total are 0 (the frontier falls back to records).
    const raw = {
      repo: { path: "/repo" },
      slices: {
        a: { stage: "implementing", command: "smithy.forge", artifact_path: "a" },
        b: { stage: "escalated", command: "smithy.forge", artifact_path: "b" },
      },
      archived_slices: {},
    };
    const herald = { consume: vi.fn(async () => emptySystemState()) };
    const state = await senseFromHerald(
      deps({
        readSmithyStatus: async () => ({
          records: [
            { path: "a", next_action: { command: "smithy.forge" } },
            { path: "b", next_action: { command: "smithy.forge" } },
          ],
          graph: {},
        }),
      }),
      herald,
      raw,
    );
    expect(state.smithy.ready).toHaveLength(2);
    expect(state.smithy.queue).toEqual({ dispatchable: 0, blocked: 0, total: 0 });
  });

  it("measures the queue at the graph-node level: L0 frontier dispatchable, L1 blocked, L2+ total (#289)", async () => {
    // A brand-new orphaned spec with three independent layer-0 user stories
    // (US3/US5/US6) — the record surfaces only `cut US3`, but all three are
    // dispatchable frontier work. US1 is layer 1 (blocked, one dep away); a deep
    // feature sits at layer 2 (backlog). The old record-level count collapsed the
    // frontier to 1 and reported a `total − ready` residual as blocked.
    const status = {
      graph: {
        nodes: {
          "specs/statio/statio.spec.md#US3": { record_path: "specs/statio/statio.spec.md", row: { id: "US3", depends_on: [] }, status: "not-started" },
          "specs/statio/statio.spec.md#US5": { record_path: "specs/statio/statio.spec.md", row: { id: "US5", depends_on: [] }, status: "not-started" },
          "specs/statio/statio.spec.md#US6": { record_path: "specs/statio/statio.spec.md", row: { id: "US6", depends_on: [] }, status: "not-started" },
          "specs/statio/statio.spec.md#US1": { record_path: "specs/statio/statio.spec.md", row: { id: "US1", depends_on: ["US3"] }, status: "not-started" },
          "rfc/01.features.md#F9": { record_path: "rfc/01.features.md", row: { id: "F9", depends_on: ["F1"] }, status: "not-started" },
        },
        layers: [
          { layer: 0, node_ids: ["specs/statio/statio.spec.md#US3", "specs/statio/statio.spec.md#US5", "specs/statio/statio.spec.md#US6"] },
          { layer: 1, node_ids: ["specs/statio/statio.spec.md#US1"] },
          { layer: 2, node_ids: ["rfc/01.features.md#F9"] },
        ],
      },
      records: [
        { path: "specs/statio/statio.spec.md", dependency_order: { id_prefix: "US" }, next_action: { command: "smithy.cut", arguments: ["specs/statio", "3"] } },
      ],
    };
    const herald = { consume: vi.fn(async () => emptySystemState()) };
    const state = await senseFromHerald(
      deps({ readSmithyStatus: async () => status }),
      herald,
      { repo: { path: "/repo" }, slices: {}, archived_slices: {} },
    );
    // `ready` is now the NODE-level frontier (#504): all THREE independent layer-0
    // user stories dispatch in parallel — one `smithy.cut` per story — not the
    // record's single collapsed `cut US3`. Their target rows are US3/US5/US6.
    expect(state.smithy.ready.map((r: any) => r.next_action.arguments[1])).toEqual(["3", "5", "6"]);
    expect(state.smithy.ready.every((r: any) => r.path === "specs/statio/statio.spec.md")).toBe(true);
    // Frontier = 3 user stories, blocked = the 1 layer-1 story, backlog = the 1 layer-2 node.
    expect(state.smithy.queue).toEqual({ dispatchable: 3, blocked: 1, total: 1 });
  });

  it("reports unavailable workers when the fold has none", async () => {
    const herald = { consume: vi.fn(async () => emptySystemState()) };
    const state = await senseFromHerald(deps(), herald, prevRaw());
    expect(state.workers).toEqual({ error: "unavailable" });
  });

  it("folds a drained slice.steward.attached into the running working state without a restart (#265)", async () => {
    // A slice the legate already dispatched but whose worker_session_id is still
    // empty (the #230/#240 case). The attach arrives mid-run via the inbox.
    const raw = {
      repo: { path: "/repo" },
      slices: { X: { kind: "smithy", worker_session_id: null, stage: "pr-open", branch: null, worktree_path: null } },
      archived_slices: {},
    };
    const herald = {
      consume: vi.fn(async () => emptySystemState()),
      takeStewardAttachments: vi.fn(() => [
        { sliceId: "X", sessionId: "sess-9", branch: "smithy/cut/x", worktreePath: "/wt/x" },
      ]),
    };
    const state = await senseFromHerald(deps(), herald, raw);
    expect(state.raw.slices.X).toMatchObject({
      worker_session_id: "sess-9",
      branch: "smithy/cut/x",
      worktree_path: "/wt/x",
      stage: "pr-open", // untouched — stage flows from its own events
    });
  });

  it("clears a recovery tombstone when a steward attaches mid-run (#265, mirrors the reducer)", async () => {
    const raw = {
      repo: { path: "/repo" },
      slices: { X: { kind: "smithy", worker_session_id: null, recovered: true } },
      archived_slices: {},
    };
    const herald = {
      consume: vi.fn(async () => emptySystemState()),
      takeStewardAttachments: vi.fn(() => [{ sliceId: "X", sessionId: "sess-9" }]),
    };
    const state = await senseFromHerald(deps(), herald, raw);
    expect(state.raw.slices.X.worker_session_id).toBe("sess-9");
    expect(state.raw.slices.X).not.toHaveProperty("recovered");
  });

  it("ignores an attachment for a slice absent from the working state (cold rebuild covers it)", async () => {
    const raw = { repo: { path: "/repo" }, slices: {}, archived_slices: {} };
    const herald = {
      consume: vi.fn(async () => emptySystemState()),
      takeStewardAttachments: vi.fn(() => [{ sliceId: "ghost", sessionId: "sess-9" }]),
    };
    const state = await senseFromHerald(deps(), herald, raw);
    expect(state.raw.slices).not.toHaveProperty("ghost");
  });

  it("warm fold of slice.steward.attached converges with a cold-start rebuild of the same fold (#265)", async () => {
    // The complete fold once the attach has landed: dispatched + steward attached.
    const fullFold = foldedState({
      slices: {
        X: { sliceId: "X", stage: "implementing", branch: "b", worktreePath: "/wt", sessionId: "sess-9" },
      },
    });
    // Cold start: rebuild the whole working state from the full fold.
    const cold = await senseFromHerald(deps(), { consume: vi.fn(async () => fullFold) }, null);

    // Warm: prevRaw was built from the fold BEFORE the attach (no session/branch/
    // worktree), then this tick drains the attach and folds it in.
    const preFold = foldedState({ slices: { X: { sliceId: "X", stage: "implementing" } } });
    const warmRaw = rebuildWorkingState(preFold, meta);
    const warm = await senseFromHerald(
      deps(),
      {
        consume: vi.fn(async () => fullFold),
        takeStewardAttachments: vi.fn(() => [
          { sliceId: "X", sessionId: "sess-9", branch: "b", worktreePath: "/wt" },
        ]),
      },
      warmRaw,
    );

    // The warm-reconciled slice equals the cold-start one — the two paths agree.
    expect(warm.raw.slices.X).toEqual(cold.raw.slices.X);
  });
});

describe("Steward results from the fold", () => {
  const prevRaw = () => ({ repo: { path: "/repo" }, slices: {}, archived_slices: {} });
  const review: NonNullable<SliceState["stewardReview"]> = {
    verdict: "steering", summary: "gates on a choice", questions: ["Which store?"], at: "2026-05-20T00:00:10Z",
  };
  const published = {
    prNumber: 77, url: "https://github.com/octo/march/pull/77", headSha: "a".repeat(40),
    headBranch: "feature/b-impl", at: "2026-05-20T00:00:20Z",
  };

  it("senseFromHerald carries the review verdict and the reported pull request per slice", async () => {
    const sys = foldedState({ slices: {
      reviewed: slice({ sliceId: "reviewed", stage: "implementing", stewardReview: review }),
      opened: slice({ sliceId: "opened", stage: "implementing", stewardReview: review, stewardPublished: published }),
      bare: slice({ sliceId: "bare", stage: "implementing" }),
    } });
    const state = await senseFromHerald(deps(), { consume: async () => sys }, prevRaw());
    expect(state.perSlice.reviewed).toEqual({ stewardReview: review });
    expect(state.perSlice.opened).toEqual({ stewardReview: review, stewardPublished: published });
    expect(state.perSlice.bare).toBeUndefined();
  });

  it("senseObserved hands discovery the reported pull request", async () => {
    const discoverPr = vi.fn(async () => ({ number: 77, state: "OPEN" }));
    const prev = foldedState({ slices: {
      impl: slice({ sliceId: "impl", stage: "implementing", sessionId: "s1", branch: "b-impl", stewardPublished: published }),
      plain: slice({ sliceId: "plain", stage: "implementing", sessionId: "s2", branch: "b-plain" }),
    } });
    const state = await senseObserved(
      deps({
        listSessions: async () => [
          { id: "s1", group: "legate-workers", status: "idle" },
          { id: "s2", group: "legate-workers", status: "idle" },
        ],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
      }),
      prev,
    );
    expect(discoverPr).toHaveBeenCalledWith(
      expect.objectContaining({ id: "impl", branch: "b-impl", steward_published: published }), expect.anything(), "/repo", "s1",
    );
    expect(discoverPr).toHaveBeenCalledWith(
      expect.objectContaining({ id: "plain", steward_published: undefined }), expect.anything(), "/repo", "s2",
    );
    expect(state.perSlice.impl!.pr).toMatchObject({ number: 77 });
  });

  it("holds an observed pull request on a steering verdict until the hold is confirmed", async () => {
    const pr = { number: 77, state: "OPEN", needs_steering: false };
    const sensed = async (over: Partial<SliceState>) => {
      const sys = foldedState({ slices: { s: slice({ sliceId: "s", stage: "pr-open", pr, ...over }) } });
      return (await senseFromHerald(deps(), { consume: async () => sys }, prevRaw())).perSlice.s!.pr;
    };
    // Steering verdict, no published result: the verdict holds it.
    expect(await sensed({ stewardReview: review })).toEqual({ ...pr, needs_steering: true, steering_unconfirmed: true });
    // Reported, but not as a labelled draft: still the verdict.
    expect(await sensed({ stewardReview: review, stewardPublished: published })).toMatchObject({ needs_steering: true, steering_unconfirmed: true });
    // Herald recorded the hold as applied: from here the label decides, so removing it releases the merge.
    expect(await sensed({ stewardReview: review, stewardPublished: { ...published, steeringHeld: true } })).toEqual(pr);
    // A newer verdict that is not steering ends the hold too.
    expect(await sensed({ stewardReview: { verdict: "passed", at: "2026-05-20T00:09:00Z" } })).toEqual(pr);
    // The label already holds it: nothing to add.
    const labelled = { ...pr, needs_steering: true };
    const sys = foldedState({ slices: { s: slice({ sliceId: "s", stage: "pr-open", pr: labelled, stewardReview: review }) } });
    expect((await senseFromHerald(deps(), { consume: async () => sys }, prevRaw())).perSlice.s!.pr).toEqual(labelled);
  });

  it("a cold start restores when the slice entered implementing, for the stranded watchdog", () => {
    const rebuilt = (over: Partial<SliceState>) => rebuildWorkingState(foldedState({ slices: {
      s: slice({ sliceId: "s", sessionId: "w", ...over }),
    } }), meta).slices.s;
    expect(rebuilt({ stage: "implementing", implementingAt: "2026-05-20T00:00:05Z" }).implementing_started_at).toBe("2026-05-20T00:00:05Z");
    // Only while the slice is still implementing.
    expect(rebuilt({ stage: "pr-open", implementingAt: "2026-05-20T00:00:05Z" }).implementing_started_at).toBeUndefined();
    expect(rebuilt({ stage: "implementing" }).implementing_started_at).toBeUndefined();
  });

  it("a cold start keeps a failed-review hold from raising its request again", () => {
    const failed = { verdict: "failed", summary: "tests fail", at: "2026-05-20T00:00:10Z" } as const;
    const held = (stewardReview: SliceState["stewardReview"]) => rebuildWorkingState(foldedState({ slices: {
      s: slice({ sliceId: "s", stage: "escalated", escalatedReason: "steward_review_failed", sessionId: "w", stewardReview }),
    } }), meta).slices.s;

    expect(held(failed)).toMatchObject({
      stage: "escalated", escalated_reason: "steward_review_failed", steward_review_escalated_for: failed.at,
    });
    // A newer verdict that is not `failed` leaves the marker unset, so babysit releases the hold.
    expect(held({ verdict: "passed", at: "2026-05-20T00:05:00Z" }).steward_review_escalated_for).toBeUndefined();
    // Another escalation reason never gets the marker.
    const other = rebuildWorkingState(foldedState({ slices: {
      s: slice({ sliceId: "s", stage: "escalated", escalatedReason: "steward_stuck", stewardReview: failed }),
    } }), meta).slices.s;
    expect(other.steward_review_escalated_for).toBeUndefined();
  });
});

describe("rebuildWorkingState", () => {
  it("restores the comment-fix head baseline so steward-stuck escalation still fires after a restart", () => {
    const sys = reduce(emptySystemState(), {
      source: "legate", profile: "p", id: "e", seq: 1, ts: "2026-05-20T00:00:00Z",
      type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
      handledFeedback: { kind: "conversation", commentIds: ["7"], dispatchKey: "comment-fix:1", headSha: "abc123" },
    } as HeraldEvent);
    expect(rebuildWorkingState(sys, meta).slices.s).toMatchObject({
      last_processor_action: "comment-fix",
      last_processor_action_at: "2026-05-20T00:00:00Z",
      comment_fix_head_sha: "abc123",
    });
  });

  it("restores handled feedback and the latest fix dispatch context so a parked worker is still nudged", () => {
    const envelope = { source: "legate", profile: "p", id: "e", seq: 0 } as const;
    const events = [
      { ...envelope, seq: 1, ts: "2026-05-20T00:00:00Z", type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
        handledFeedback: { kind: "conversation", commentIds: ["7"], dispatchKey: "comment-fix:1" } },
      { ...envelope, seq: 2, ts: "2026-05-20T00:01:00Z", type: "slice.stage.changed", sliceId: "s", stage: "pr-in-fix",
        handledFeedback: { kind: "inline", commentIds: ["45"], dispatchKey: "review-fix:1:45" } },
      // A transition without a dispatch key keeps the restored context.
      { ...envelope, seq: 3, ts: "2026-05-20T00:02:00Z", type: "slice.stage.changed", sliceId: "s", stage: "pr-open" },
    ] as HeraldEvent[];
    const sys = events.reduce(reduce, emptySystemState());
    const raw = rebuildWorkingState(sys, meta);
    expect(raw.slices.s).toMatchObject({
      review_fix_seen_comment_ids: ["45"],
      comment_fix_seen_comment_ids: ["7"],
      last_processor_action: "review-fix",
      last_processor_action_key: "review-fix:1:45",
      last_processor_action_at: "2026-05-20T00:01:00Z",
    });
  });

  it("a dispatched-only slice rebuilds into hatchery-pending with its job id (#255)", () => {
    // After a dispatch the fold carries the slice as hatchery-pending + its job id
    // (see the reducer test in events.test.ts). A cold-start rebuild must reproduce
    // that warm-tick shape — stage + hatchery.job_id — or the completion poll
    // (stage !== "hatchery-pending") skips it and the slice is stranded.
    const sys = foldedState({
      slices: { s1: slice({ sliceId: "s1", stage: "hatchery-pending", branch: "feat/s1", jobId: "job-1" }) },
    });
    const raw = rebuildWorkingState(sys, meta);
    expect(raw.slices.s1.stage).toBe("hatchery-pending");
    expect(raw.slices.s1.hatchery).toEqual({ job_id: "job-1", backend: "codex" });
  });

  it("restores the slice set + retry counters from the fold", () => {
    const sys = foldedState({
      slices: {
        a: { sliceId: "a", stage: "pr-open", branch: "b-a", worktreePath: "/wt/a", sessionId: "s-a", pr: { number: 1, state: "OPEN" } },
        gone: { sliceId: "gone", stage: "merged", archived: true, branch: "b-gone", pr: { number: 2, state: "MERGED", url: "uu" } },
        closed: { sliceId: "closed", archived: true, branch: "b-c", pr: { number: 3, state: "CLOSED" } },
      },
      retries: { k: 5 },
    });
    const raw = rebuildWorkingState(sys, meta);
    expect(Object.keys(raw.slices)).toEqual(["a"]);
    expect(raw.slices.a).toMatchObject({ kind: "smithy", worker_session_id: "s-a", branch: "b-a", worktree_path: "/wt/a", stage: "pr-open" });
    expect(raw.archived_slices.gone).toMatchObject({ terminal_state: "MERGED", pr_number: 2, pr_url: "uu", branch: "b-gone" });
    expect(raw.archived_slices.closed).toMatchObject({ terminal_state: "CLOSED", pr_number: 3 });
    expect(raw.transient_retry_counts).toEqual({ k: 5 });
    expect(raw.repo).toMatchObject({ name: "march", path: "/repo" });
  });

  it("carries an escalation reason onto the rebuilt slice note + structured class (#211)", () => {
    const sys = foldedState({ slices: { e: { sliceId: "e", stage: "escalated", escalatedReason: "hatchery_dispatch_failed" } } });
    const raw = rebuildWorkingState(sys, meta);
    // The structured field lets bounded auto-recovery (#211) tell a recoverable
    // escalation from a terminal one after a cold start, not just the human note.
    expect(raw.slices.e).toMatchObject({ stage: "escalated", last_action_note: "hatchery_dispatch_failed", escalated_reason: "hatchery_dispatch_failed" });
  });

  it("skips recovered (tombstoned) slices so they don't block re-dispatch (#238)", () => {
    const sys = foldedState({
      slices: {
        live: { sliceId: "live", stage: "pr-open", branch: "b-live", pr: { number: 1, state: "OPEN" } },
        tomb: { sliceId: "tomb", recovered: true },
      },
    });
    const raw = rebuildWorkingState(sys, meta);
    // The tombstone is reconstructed into neither the live nor the archived set.
    expect(Object.keys(raw.slices)).toEqual(["live"]);
    expect(raw.archived_slices.tomb).toBeUndefined();
  });

  it("carries the graduated-recovery rung onto the rebuilt slice (#412)", () => {
    // A begin-graduated recovery preserves the live slice and marks recoveryRung; a
    // cold-start rebuild must restore it as recovery_rung so the rung driver (PR2)
    // resumes the walk at the right rung instead of restarting from zero.
    const sys = foldedState({
      slices: {
        r: { sliceId: "r", stage: "escalated", branch: "b-r", worktreePath: "/wt/r", pr: { number: 9, state: "OPEN" }, recoveryRung: 1 },
        none: { sliceId: "none", stage: "pr-open", branch: "b-n", pr: { number: 8, state: "OPEN" } },
      },
    });
    const raw = rebuildWorkingState(sys, meta);
    expect(raw.slices.r).toMatchObject({ stage: "escalated", branch: "b-r", worktree_path: "/wt/r", recovery_rung: 1 });
    // A slice with no rung carries no recovery_rung key.
    expect(raw.slices.none.recovery_rung).toBeUndefined();
  });

  it("a cold-start rebuild counts live spawns from the fold, not 0 (#313/#314 review P1)", () => {
    // The global spawn-cap budget is seeded from each profile's live-slice count at
    // tick start. On a restart `workingState` is null, so the count MUST come from
    // the fold rebuild — otherwise live reads as 0 and the loop launches a full extra
    // cap on top of the workers already running, exceeding the global limit. Three
    // non-terminal slices + one merged/archived + one escalated (terminal) → 3 live.
    const sys = foldedState({
      slices: {
        pending: { sliceId: "pending", stage: "hatchery-pending", branch: "b-p", jobId: "j" },
        implementing: { sliceId: "implementing", stage: "implementing", branch: "b-i", sessionId: "s-i" },
        prOpen: { sliceId: "prOpen", stage: "pr-open", branch: "b-o", pr: { number: 1, state: "OPEN" } },
        merged: { sliceId: "merged", stage: "merged", archived: true, branch: "b-m", pr: { number: 2, state: "MERGED" } },
        escalated: { sliceId: "escalated", stage: "escalated", branch: "b-e", escalatedReason: "needs_human_judgement" },
      },
    });
    const raw = rebuildWorkingState(sys, meta);
    // Same primitive the tick uses to seed the budget — the archived + escalated
    // (terminal) slices don't hold a live spawn slot; the three in-flight ones do.
    expect(liveSpawnCount(raw)).toBe(3);
  });

  it("restores the slice action key on live and archived slices (#653)", () => {
    const key = { command: "smithy.forge", arguments: ["docs/a/us1.tasks.md", "1"], artifactPath: "docs/a/us1.tasks.md" };
    const sys = foldedState({
      slices: {
        live: { sliceId: "live", stage: "implementing", branch: "b-l", ...key },
        done: { sliceId: "done", stage: "merged", archived: true, branch: "b-d", pr: { number: 2, state: "MERGED" }, ...key },
        // Dispatched before #653: no key in the fold, rebuilt as before.
        old: { sliceId: "old", stage: "implementing", branch: "b-o" },
      },
    });
    const raw = rebuildWorkingState(sys, meta);
    const restored = { command: "smithy.forge", arguments: ["docs/a/us1.tasks.md", "1"], artifact_path: "docs/a/us1.tasks.md" };
    expect(raw.slices.live).toMatchObject(restored);
    expect(raw.archived_slices.done).toMatchObject({ ...restored, terminal_state: "MERGED" });
    expect(raw.slices.old).not.toHaveProperty("command");
    expect(raw.slices.old).not.toHaveProperty("artifact_path");
  });
});

// #653: a pre-#599 cut id shared by sibling rows is only ambiguous after a restart
// when the fold lost the action key. With the key on the dispatch event, a rebuilt
// old-id entry blocks only the row it ran for.
describe("cold-start dedup of pre-#599 cut ids with the action key in the fold (#653)", () => {
  const SLUG = "structured-review-feedback-with-automatic-retry-handling";
  const SPEC = `docs/specs/${SLUG}/${SLUG}.spec.md`;
  const OLD_CUT_ID = `${SLUG}-forge`;
  const row = (rowId: string, slice: string) => {
    const tasks = `docs/specs/${SLUG}/${rowId.toLowerCase()}.tasks.md`;
    return {
      path: tasks, parent_path: SPEC, parent_row_id: rowId,
      next_action: { command: "smithy.forge", arguments: [tasks, slice] },
    };
  };
  const ran = row("US1", "1");
  const all = [ran, row("US1", "2"), row("US2", "1"), row("US3", "4")];
  const envelope = { source: "legate", profile: "p", id: "e" } as const;
  const dispatched = {
    ...envelope, seq: 1, ts: "2026-11-21T00:00:00Z", type: "slice.dispatched", sliceId: OLD_CUT_ID,
    branch: `smithy/forge/${SLUG}`, jobId: "job-1",
    command: ran.next_action.command, arguments: ran.next_action.arguments, artifactPath: ran.path,
  } as HeraldEvent;
  const fold = (events: HeraldEvent[]) => rebuildWorkingState(events.reduce(reduce, emptySystemState()), meta);

  it("a live rebuilt old-id slice holds only the row it ran", () => {
    expect(dispatchableReady(fold([dispatched]), all)).toEqual(all.slice(1));
  });

  it("an escalated rebuilt old-id archive holds only the row it ran", () => {
    const raw = fold([
      dispatched,
      { ...envelope, seq: 2, ts: "2026-11-21T00:01:00Z", type: "slice.escalated", sliceId: OLD_CUT_ID, reason: "needs_human_judgement" } as HeraldEvent,
      { ...envelope, seq: 3, ts: "2026-11-21T00:02:00Z", type: "slice.archived", sliceId: OLD_CUT_ID } as HeraldEvent,
    ]);
    expect(raw.archived_slices[OLD_CUT_ID]).toBeDefined();
    expect(dispatchableReady(raw, all)).toEqual(all.slice(1));
  });

  it("without the key (dispatched before #653) the old id still blocks every sibling", () => {
    const { command: _c, arguments: _a, artifactPath: _p, ...keyless } = dispatched as any;
    expect(dispatchableReady(fold([keyless as HeraldEvent]), all)).toEqual([]);
  });
});

describe("senseObserved (Herald observation Stage 1)", () => {
  it("observes PR + output for live, non-terminal slices from the projection", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    const sessionOutput = vi.fn(async () => ({ output: "log" }));
    const prev = foldedState({
      slices: {
        active: slice({ sliceId: "active", stage: "pr-open", sessionId: "s1", branch: "b-active" }),
        terminal: slice({ sliceId: "terminal", stage: "merged", sessionId: "s2" }), // skipped (terminal)
        noSession: slice({ sliceId: "noSession", stage: "implementing" }), // skipped (no session)
        archived: slice({ sliceId: "archived", sessionId: "s3", archived: true }), // skipped (archived)
        noLiveSession: slice({ sliceId: "noLiveSession", stage: "implementing", sessionId: "s9" }), // skipped (session absent)
      },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [
          { id: "s1", group: "legate-workers", status: "idle" },
          { id: "s2", group: "legate-workers", status: "idle" },
          { id: "s3", group: "legate-workers", status: "idle" },
        ],
        queryPr,
        sessionOutput,
      }),
      prev,
    );
    expect(Object.keys(state.perSlice)).toEqual(["active"]);
    expect(state.perSlice.active!.pr).toMatchObject({ number: 7 });
    expect(state.perSlice.active!.recentOutput).toEqual({ output: "log" });
    expect(queryPr).toHaveBeenCalledTimes(1);
    expect(sessionOutput).toHaveBeenCalledWith("s1");
    expect(state.statePresent).toBe(true);
  });

  it("discovers a PR for an implementing slice when queryPr skips", async () => {
    const discoverPr = vi.fn(async () => ({ number: 42, state: "OPEN" }));
    const prev = foldedState({
      slices: { impl: slice({ sliceId: "impl", stage: "implementing", sessionId: "s1", branch: "b-impl" }) },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [{ id: "s1", group: "legate-workers", status: "idle" }],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput: async () => ({ output: "" }),
      }),
      prev,
    );
    expect(discoverPr).toHaveBeenCalledWith(expect.anything(), expect.anything(), "/repo", "s1");
    expect(state.perSlice.impl!.pr).toMatchObject({ number: 42 });
  });

  it("discovers a PR for an ESCALATED slice with a branch (#173 adopt observation)", async () => {
    // Regression for #173: an escalated/diverged slice may have an open PR from an
    // earlier dispatch that the legate must adopt on the next collision. Without the
    // gate lift (stage === "implementing" only) Herald never re-checks the branch
    // and the PR stays invisible — discoverPr would not be called for this slice.
    const discoverPr = vi.fn(async () => ({ number: 240, state: "OPEN" }));
    const prev = foldedState({
      slices: { esc: slice({ sliceId: "esc", stage: "escalated", sessionId: "s1", branch: "feature/foo" }) },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [{ id: "s1", group: "legate-workers", status: "idle" }],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput: async () => ({ output: "" }),
      }),
      prev,
    );
    expect(discoverPr).toHaveBeenCalled();
    expect(state.perSlice.esc!.pr).toMatchObject({ number: 240 });
  });

  it("does NOT observe a PR for an escalated slice with no branch, or a recovered (tombstoned) one", async () => {
    const discoverPr = vi.fn(async () => ({ number: 240, state: "OPEN" }));
    const prev = foldedState({
      slices: {
        noBranch: slice({ sliceId: "noBranch", stage: "escalated", sessionId: "s1" }),
        recovered: slice({ sliceId: "recovered", stage: "escalated", sessionId: "s2", branch: "feature/bar", recovered: true }),
      },
    });
    await senseObserved(
      deps({
        listSessions: async () => [
          { id: "s1", group: "legate-workers", status: "idle" },
          { id: "s2", group: "legate-workers", status: "idle" },
        ],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput: async () => ({ output: "" }),
      }),
      prev,
    );
    expect(discoverPr).not.toHaveBeenCalled();
  });

  it("observes the PR for an escalated slice with a branch but NO live session (#173)", async () => {
    // The original steward died long ago; the slice is escalated with an open PR
    // still on origin. PR observation needs only the branch, so the upstream
    // !session guard must not skip it — otherwise the new escalated gate is dead
    // code and the legate's adopt-from-fold path never sees the PR.
    const discoverPr = vi.fn(async () => ({ number: 240, state: "OPEN" }));
    const sessionOutput = vi.fn(async () => ({ output: "x" }));
    const prev = foldedState({
      slices: { esc: slice({ sliceId: "esc", stage: "escalated", branch: "feature/foo" }) }, // no sessionId
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [], // no live sessions at all
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput,
      }),
      prev,
    );
    expect(discoverPr).toHaveBeenCalled();
    expect(state.perSlice.esc!.pr).toMatchObject({ number: 240 });
    // No session → output observation is skipped gracefully (not called, no entry).
    expect(sessionOutput).not.toHaveBeenCalled();
    expect(state.perSlice.esc!.recentOutput).toBeUndefined();
  });

  it("still skips a NON-escalated slice with no live session", async () => {
    const discoverPr = vi.fn(async () => ({ number: 1, state: "OPEN" }));
    const prev = foldedState({
      slices: { impl: slice({ sliceId: "impl", stage: "implementing", branch: "feature/bar" }) }, // no session
    });
    const state = await senseObserved(
      deps({ listSessions: async () => [], queryPr: async () => ({ skipped: true }), discoverPr }),
      prev,
    );
    expect(discoverPr).not.toHaveBeenCalled();
    expect(state.perSlice.impl).toBeUndefined();
  });

  it("matches a recorded sessionId only against session id, never title/name", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    const sessionOutput = vi.fn(async () => ({ output: "log" }));
    const prev = foldedState({
      slices: { impl: slice({ sliceId: "impl", stage: "implementing", sessionId: "s1" }) },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [
          // A decoy whose TITLE equals the recorded id but with a different real id.
          { id: "decoy", title: "s1", group: "legate-workers", status: "idle" },
          // The authoritative session.
          { id: "s1", group: "legate-workers", status: "idle" },
        ],
        queryPr,
        sessionOutput,
      }),
      prev,
    );
    // Discovery/output read against the real id, not the title-decoy.
    expect(sessionOutput).toHaveBeenCalledWith("s1");
    expect(state.perSlice.impl!.pr).toMatchObject({ number: 7 });
  });

  it("skips a slice whose recorded sessionId only matches a session title (no real id match)", async () => {
    const prev = foldedState({
      slices: { impl: slice({ sliceId: "impl", stage: "implementing", sessionId: "s1" }) },
    });
    const state = await senseObserved(
      deps({
        // Only a title-decoy is live; the real session id is gone.
        listSessions: async () => [{ id: "decoy", title: "s1", group: "legate-workers", status: "idle" }],
        queryPr: async () => ({ number: 7 }),
      }),
      prev,
    );
    expect(state.perSlice.impl).toBeUndefined();
  });

  it("reconciles a slice with no recorded sessionId by Castra session metadata (#214 pull)", async () => {
    const discoverPr = vi.fn(async () => ({ number: 99, state: "OPEN" }));
    const prev = foldedState({
      // The push (#213) was missed: the slice has no sessionId in the fold.
      slices: { impl: slice({ sliceId: "impl", stage: "implementing", branch: "b-impl" }) },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [
          // The session self-describes its slice via Castra metadata.
          { id: "ad-9", group: "legate-workers", status: "idle", metadata: { sliceId: "impl" } },
        ],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput: async () => ({ output: "" }),
      }),
      prev,
    );
    // Discovery runs against the metadata-resolved session id, not skipped.
    expect(discoverPr).toHaveBeenCalledWith(expect.anything(), expect.anything(), "/repo", "ad-9");
    expect(state.perSlice.impl!.pr).toMatchObject({ number: 99 });
  });

  it("degrades to a worktree/branch match when sessionId is absent (#210 gate)", async () => {
    const discoverPr = vi.fn(async () => ({ number: 203, state: "OPEN" }));
    const prev = foldedState({
      slices: {
        impl: slice({ sliceId: "impl", stage: "implementing", branch: "smithy/forge/x", worktreePath: "/wt/x" }),
      },
    });
    const state = await senseObserved(
      deps({
        listSessions: async () => [
          // No metadata and no matching id — only the worktree/branch line up,
          // exactly the stranded-steward case from #210.
          { id: "ad-7", group: "legate-workers", status: "idle", branch: "feature/smithy/forge/x", worktree_path: "/wt/x" },
        ],
        queryPr: async () => ({ skipped: true }),
        discoverPr,
        sessionOutput: async () => ({ output: "" }),
      }),
      prev,
    );
    expect(discoverPr).toHaveBeenCalledWith(expect.anything(), expect.anything(), "/repo", "ad-7");
    expect(state.perSlice.impl!.pr).toMatchObject({ number: 203 });
  });

  it("assembles workers + smithy queue from the live world", async () => {
    const state = await senseObserved(
      deps({
        listSessions: async () => [{ id: "s1", group: "legate-workers", status: "running" }],
        readSmithyStatus: async () => ({
          records: [
            { path: "a", next_action: { command: "smithy.forge" } },
            { path: "b", next_action: { command: "smithy.cut" } },
          ],
          graph: {},
        }),
      }),
      emptySystemState(),
    );
    expect(state.workers).toMatchObject({ running: 1 });
    expect(state.smithy.ok).toBe(true);
    // Graph-less status → frontier falls back to records (2 dispatchable); the
    // node-level depth buckets have nothing to classify, so blocked/total are 0.
    expect(state.smithy.queue).toEqual({ dispatchable: 2, blocked: 0, total: 0 });
  });

  it("surfaces a smithy read failure as smithy.ok=false (non-fatal)", async () => {
    const state = await senseObserved(
      deps({
        readSmithyStatus: async () => {
          throw new Error("smithy down");
        },
      }),
      emptySystemState(),
    );
    expect(state.smithy.ok).toBe(false);
    expect(state.smithy.error).toBe("smithy down");
  });
});

describe("senseObserved PR change-cursor (listOpenPrs gate)", () => {
  const live = [{ id: "s1", group: "legate-workers", status: "idle" }];
  // A tracked, open PR with a stored cursor and clean (idle) lifecycle state.
  const prevWithPr = (pr: Record<string, unknown>) =>
    foldedState({
      slices: { p: slice({ sliceId: "p", stage: "pr-open", sessionId: "s1", branch: "b", pr }) },
    });
  const index = (entries: Array<[number, { updatedAt: string; headRefName?: string }]>) =>
    new Map(entries.map(([n, e]) => [n, { updatedAt: e.updatedAt, headRefName: e.headRefName ?? "b" }]));

  it("SKIPS the detail fetch when updatedAt is unchanged and the PR is idle", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    const state = await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 }),
    );
    expect(queryPr).not.toHaveBeenCalled();
    // No detail observed → the diff keeps the stored snapshot (pr left unset).
    expect(state.perSlice.p?.pr).toBeUndefined();
  });

  it("RE-FETCHES when updatedAt advanced past the stored cursor", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN", updated_at: "T2" }));
    const state = await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T2" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
    expect(state.perSlice.p?.pr).toMatchObject({ number: 7 });
  });

  it("RE-FETCHES an idle-cursor PR whose checks are still PENDING (CI may not bump updatedAt)", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PENDING", thread_count: 0 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it("RE-FETCHES an idle-cursor PR whose checks are still NONE (observed pre-CI; create may not bump updatedAt)", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "NONE", thread_count: 0 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it("RE-FETCHES an idle-cursor PR carrying a latched error so a transient gh failure clears", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      // #288 keeps number/state and attaches `error` to the stored snapshot.
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0, error: "rate limited" }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it("RE-FETCHES an idle-cursor PR whose review evidence is incomplete", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0, reviews_complete: false }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])("re-fetches an idle-cursor PR only while finding evidence complete=%s is incomplete", async (complete, calls) => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({
        number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false,
        checks: "PASS", thread_count: 0, reviews_complete: true, finding_evidence: { complete, threads: [] },
      }),
    );
    expect(queryPr).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ["reviewer verdicts", {}],
    ["review history", { reviews: [], is_draft: false, needs_steering: false }],
  ])("refreshes a legacy snapshot that lacks %s at the same cursor", async (_label, fields) => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN", updated_at: "T1", reviews: [], review_history: [] }));
    const state = await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", checks: "PASS", thread_count: 0, reviews_complete: true, ...fields }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
    expect(state.perSlice.p?.pr).toMatchObject({ reviews: [], review_history: [] });
  });

  it("RE-FETCHES an idle-cursor PR with unresolved threads (catch resolve-without-push)", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 2 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it("RE-FETCHES (by number) when the tracked PR dropped out of the open set — merged/closed", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "MERGED" }));
    const state = await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([]), // PR 7 is no longer open
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
    expect(state.perSlice.p?.pr).toMatchObject({ state: "MERGED" });
  });

  it("RE-FETCHES when no cursor was stored yet (first observe / pre-feature snapshot)", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN", updated_at: "T1" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => index([[7, { updatedAt: "T1" }]]),
      }),
      prevWithPr({ number: 7, checks: "PASS", thread_count: 0 }), // no updated_at
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });

  it("DEGRADES to always-fetch when the probe fails (never strands a slice)", async () => {
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    await senseObserved(
      deps({
        listSessions: async () => live,
        queryPr,
        listOpenPrs: async () => ({ error: "rate limited" }),
      }),
      prevWithPr({ number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 }),
    );
    expect(queryPr).toHaveBeenCalledTimes(1);
  });
});

describe("selectStaleRecheck (rotating forced-recheck victim)", () => {
  const idleOpen = new Map([[7, { updatedAt: "T1", headRefName: "b" }]]);
  const skippablePrev = () =>
    foldedState({
      slices: { p: slice({ sliceId: "p", stage: "pr-open", branch: "b", pr: { number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 } }) },
    });
  const t0 = Date.parse("2026-05-20T00:00:00Z");

  it("picks a gate-skipped idle PR that has never been force-rechecked", () => {
    const tracker = createStaleRecheckTracker();
    expect(selectStaleRecheck(skippablePrev(), idleOpen, tracker, t0)).toBe(7);
  });

  it("returns null with no tracker or no open-PR probe (sweep disabled)", () => {
    expect(selectStaleRecheck(skippablePrev(), idleOpen, undefined, t0)).toBeNull();
    expect(selectStaleRecheck(skippablePrev(), null, createStaleRecheckTracker(), t0)).toBeNull();
  });

  it("does NOT pick a PR already known CONFLICTING (handled by babysit; wastes a sweep slot)", () => {
    const prev = foldedState({
      slices: { p: slice({ sliceId: "p", stage: "pr-open", branch: "b", pr: { number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0, mergeable: "CONFLICTING" } }) },
    });
    expect(selectStaleRecheck(prev, idleOpen, createStaleRecheckTracker(), t0)).toBeNull();
  });

  it("does NOT pick a PR the cursor gate already re-fetches (updatedAt advanced)", () => {
    // Stored cursor T1 but live probe shows T2 → gate refetches it, so forcing buys nothing.
    const advanced = new Map([[7, { updatedAt: "T2", headRefName: "b" }]]);
    expect(selectStaleRecheck(skippablePrev(), advanced, createStaleRecheckTracker(), t0)).toBeNull();
  });

  it("respects the cooldown — a just-forced PR is not eligible again until STALE_RECHECK_MS", () => {
    const tracker = createStaleRecheckTracker();
    tracker.markForced(7, t0);
    expect(selectStaleRecheck(skippablePrev(), idleOpen, tracker, t0 + STALE_RECHECK_MS - 1)).toBeNull();
    expect(selectStaleRecheck(skippablePrev(), idleOpen, tracker, t0 + STALE_RECHECK_MS)).toBe(7);
  });

  it("rotates oldest-first across multiple idle PRs (never-forced wins; ties break to lowest number)", () => {
    const prev = foldedState({
      slices: {
        a: slice({ sliceId: "a", stage: "pr-open", branch: "b", pr: { number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 } }),
        b: slice({ sliceId: "b", stage: "pr-open", branch: "b", pr: { number: 9, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 } }),
      },
    });
    const open = new Map([
      [7, { updatedAt: "T1", headRefName: "b" }],
      [9, { updatedAt: "T1", headRefName: "b" }],
    ]);
    const tracker = createStaleRecheckTracker();
    // Both never-forced → tie broken to the lowest number.
    expect(selectStaleRecheck(prev, open, tracker, t0)).toBe(7);
    // After 7 is forced, 9 (still never-forced) is the oldest.
    tracker.markForced(7, t0);
    expect(selectStaleRecheck(prev, open, tracker, t0)).toBe(9);
  });
});

describe("senseObserved forced staleness recheck", () => {
  const live = [{ id: "s1", group: "legate-workers", status: "idle" }];
  const prevIdle = () =>
    foldedState({
      slices: { p: slice({ sliceId: "p", stage: "pr-open", sessionId: "s1", branch: "b", pr: { number: 7, updated_at: "T1", reviews: [], review_history: [], is_draft: false, needs_steering: false, checks: "PASS", thread_count: 0 } }) },
    });
  const idleOpen = async () => new Map([[7, { updatedAt: "T1", headRefName: "b" }]]);

  it("force-refetches the gate-skipped PR when the tracker says it is due, and marks it forced", async () => {
    const tracker = createStaleRecheckTracker();
    const markForced = vi.spyOn(tracker, "markForced");
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN", mergeable: "CONFLICTING" }));
    const state = await senseObserved(
      deps({ listSessions: async () => live, queryPr, listOpenPrs: idleOpen, staleRecheck: tracker }),
      prevIdle(),
    );
    // Cursor gate alone would SKIP (idle, unchanged) — the sweep forces the fetch.
    expect(queryPr).toHaveBeenCalledTimes(1);
    expect(state.perSlice.p?.pr).toMatchObject({ mergeable: "CONFLICTING" });
    expect(markForced).toHaveBeenCalledWith(7, Date.parse("2026-05-20T00:00:00Z"));
  });

  it("does NOT force-refetch while the PR is on cooldown (no churn on a quiet PR)", async () => {
    const tracker = createStaleRecheckTracker();
    tracker.markForced(7, Date.parse("2026-05-20T00:00:00Z")); // forced this very tick already
    const queryPr = vi.fn(async () => ({ number: 7, state: "OPEN" }));
    const state = await senseObserved(
      deps({ listSessions: async () => live, queryPr, listOpenPrs: idleOpen, staleRecheck: tracker }),
      prevIdle(),
    );
    expect(queryPr).not.toHaveBeenCalled();
    expect(state.perSlice.p?.pr).toBeUndefined();
  });
});
