/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import {
  stewardAttemptSuperseded,
  emptyMultiProfileState,
  emptySystemState,
  entityRefOf,
  foldEvents,
  foldEventsMulti,
  reduce,
  reduceMulti,
  type HeraldEvent,
} from "./events.js";

let seq = 0;
function ev(body: any): HeraldEvent {
  seq += 1;
  return { seq, id: `e${seq}`, ts: `2026-05-20T00:00:0${seq % 10}Z`, source: "herald", profile: body.profile ?? "p", ...body };
}

describe("entityRefOf", () => {
  it("maps each event body to its indexed entity", () => {
    expect(entityRefOf({ type: "slice.pr.changed", sliceId: "s1", pr: {} })).toEqual({ kind: "slice", id: "s1" });
    expect(entityRefOf({ type: "session.changed", session: { id: "x", present: true } })).toEqual({ kind: "session", id: "x" });
    expect(entityRefOf({ type: "smithy.queue.changed", dispatchable: 0, blocked: 0, total: 0 })).toEqual({ kind: "smithy", id: "queue" });
    expect(entityRefOf({ type: "workers.changed", workers: {} as any })).toEqual({ kind: "workers", id: "all" });
    expect(entityRefOf({ type: "heartbeat" })).toEqual({ kind: "system", id: "all" });
  });
});

describe("reduce / fold", () => {
  it("folds observation events into a projection", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "smithy.queue.changed", dispatchable: 2, blocked: 1, total: 5 }),
      ev({ type: "workers.changed", workers: { waiting: 0, running: 2, idle: 1, error: 0, stopped: 0, other: 0 } }),
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
      ev({ type: "slice.output.changed", sliceId: "s1", recentOutput: { output: "hi" } }),
    ]);
    expect(state.smithy).toEqual({ dispatchable: 2, blocked: 1, total: 5 });
    expect(state.workers).toMatchObject({ running: 2 });
    expect(state.slices.s1.pr).toEqual({ number: 7, state: "OPEN" });
    expect(state.slices.s1.recentOutput).toEqual({ output: "hi" });
    expect(state.statePresent).toBe(true);
    expect(state.seq).toBe(4);
  });

  it("carries the steering hold on the folded PR snapshot, and drops it when the label is removed", () => {
    seq = 0;
    const held = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 620, state: "OPEN", needs_steering: true } }),
    ]);
    expect(held.slices.s1.pr).toMatchObject({ number: 620, needs_steering: true });
    const released = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 620, state: "OPEN", needs_steering: false } })],
      held,
    );
    expect(released.slices.s1.pr).toMatchObject({ number: 620, needs_steering: false });
  });

  it("tracks session presence (appear then disappear)", () => {
    seq = 0;
    const appeared = foldEvents([
      ev({ type: "session.changed", session: { id: "a", present: true, status: "running" } }),
    ]);
    expect(appeared.sessions.a).toMatchObject({ status: "running" });
    const gone = foldEvents([ev({ type: "session.changed", session: { id: "a", present: false } })], appeared);
    expect(gone.sessions.a).toBeUndefined();
  });

  it("folds transition events into slice stage + archive", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/a", sessionId: "sess1" }),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "pr-open" }),
      ev({ type: "retry.counted", key: "spawn-error:s1", count: 2 }),
    ]);
    expect(state.slices.s1).toMatchObject({ branch: "feature/a", worktreePath: "/wt/a", sessionId: "sess1", stage: "pr-open", archived: false });
    expect(state.retries["spawn-error:s1"]).toBe(2);

    const archived = foldEvents([ev({ type: "slice.archived", sliceId: "s1" })], state);
    expect(archived.slices.s1.archived).toBe(true);
  });

  it("folds a steward self-report onto the slice (the legate acts on it off the fold)", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "slice.steward.report", sliceId: "s1", status: "awaiting_input", summary: "How should I resolve …?", classified: true }),
    ]);
    expect(state.slices.s1.stewardReport).toEqual({ status: "awaiting_input", summary: "How should I resolve …?", classified: true });
    // A later report supersedes (e.g. it resumed).
    const next = foldEvents([ev({ type: "slice.steward.report", sliceId: "s1", status: "working", classified: true })], state);
    expect(next.slices.s1.stewardReport).toEqual({ status: "working", summary: undefined, classified: true });
  });

  it("folds a Steward's typed review verdict and published pull request onto a known slice", () => {
    seq = 0;
    const published = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1", baseBranch: "main", draft: true,
    };
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "smithy/forge/s1", jobId: "job-1" }),
      ev({ type: "slice.steward.review", sliceId: "s1", verdict: "steering", summary: "Gated on SD-001.", questions: ["A or B?"] }),
      ev(published),
    ]);
    expect(state.slices.s1.stewardReview).toEqual({
      verdict: "steering", summary: "Gated on SD-001.", questions: ["A or B?"], at: "2026-05-20T00:00:02Z",
    });
    expect(state.slices.s1.stewardPublished).toEqual({
      prNumber: 12, url: published.url, headSha: published.headSha, headBranch: "smithy/forge/s1",
      baseBranch: "main", draft: true, at: "2026-05-20T00:00:03Z",
    });
    expect(entityRefOf({ type: "slice.steward.review", sliceId: "s1", verdict: "passed" })).toEqual({ kind: "slice", id: "s1" });
    expect(entityRefOf(published as any)).toEqual({ kind: "slice", id: "s1" });

    // A later verdict replaces the earlier one whole: no question survives it.
    const again = foldEvents([ev({ type: "slice.steward.review", sliceId: "s1", verdict: "passed" })], structuredClone(state));
    expect(again.slices.s1.stewardReview).toEqual({ verdict: "passed", at: "2026-05-20T00:00:04Z" });

    // The work outlives the session: a relaunch keeps both results.
    const relaunched = foldEvents([ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh" })], structuredClone(state));
    expect(relaunched.slices.s1.stewardReview?.verdict).toBe("steering");
    expect(relaunched.slices.s1.stewardPublished?.prNumber).toBe(12);

    // A dispatch starts new work, so neither result describes it.
    for (const type of ["slice.dispatched", "slice.recovery.dispatched"]) {
      // Recovery only follows an escalation (#774).
      const lead = type === "slice.recovery.dispatched" ? [ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" })] : [];
      const fresh = foldEvents([...lead, ev({ type, sliceId: "s1", branch: "smithy/forge/s1" })], structuredClone(state));
      expect(fresh.slices.s1.stewardReview).toBeUndefined();
      expect(fresh.slices.s1.stewardPublished).toBeUndefined();
    }
  });

  it("records a steering hold only when the published event carries it", () => {
    seq = 0;
    const published = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1", draft: true,
    };
    const dispatched = ev({ type: "slice.dispatched", sliceId: "s1", jobId: "job-1" });
    const held = foldEvents([dispatched, ev({ ...published, steeringHeld: true })]);
    expect(held.slices.s1.stewardPublished?.steeringHeld).toBe(true);
    // A later report replaces the record whole: the hold is in the event or it is gone.
    expect(foldEvents([ev(published)], structuredClone(held)).slices.s1.stewardPublished).not.toHaveProperty("steeringHeld");
    expect(foldEvents([ev({ ...published, steeringHeld: false })], structuredClone(held)).slices.s1.stewardPublished)
      .not.toHaveProperty("steeringHeld");
  });

  it("a new review verdict drops a steering hold confirmed for an earlier one", () => {
    seq = 0;
    const steering = { type: "slice.steward.review", sliceId: "s1", verdict: "steering", questions: ["A or B?"] };
    const published = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1", draft: true, steeringHeld: true,
    };
    const held = foldEvents([ev({ type: "slice.dispatched", sliceId: "s1", jobId: "job-1" }), ev(steering), ev(published)]);
    expect(held.slices.s1.stewardPublished?.steeringHeld).toBe(true);

    // The human answered and the label came off. A second steering verdict is
    // a new decision: the earlier confirmation must not cover it.
    const again = foldEvents([ev({ ...steering, questions: ["C or D?"] })], structuredClone(held));
    expect(again.slices.s1.stewardReview).toMatchObject({ verdict: "steering", questions: ["C or D?"] });
    expect(again.slices.s1.stewardPublished).toMatchObject({ prNumber: 12, draft: true });
    expect(again.slices.s1.stewardPublished).not.toHaveProperty("steeringHeld");
    // Any verdict does it, and a slice with no published result is untouched.
    const passed = foldEvents([ev({ type: "slice.steward.review", sliceId: "s1", verdict: "passed" })], structuredClone(held));
    expect(passed.slices.s1.stewardPublished).not.toHaveProperty("steeringHeld");
    expect(foldEvents([ev({ type: "slice.dispatched", sliceId: "s2", jobId: "job-2" }), ev({ ...steering, sliceId: "s2" })])
      .slices.s2.stewardPublished).toBeUndefined();
  });

  it("accepts no typed Steward result between a recovery dispatch and the dispatch that follows it", () => {
    seq = 0;
    const deadline = "2026-05-20T01:00:00.000Z";
    const review = { type: "slice.steward.review", sliceId: "s1", verdict: "passed" };
    const published = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1",
    };
    const first = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a1", attemptId: "a1", stewardDeadline: deadline }),
      ev({ ...review, attemptId: "a1" }),
    ]);

    // Recovery clears the results but the old attempt id is still the slice's:
    // a late report that names it, or names none, must not put them back.
    // Recovery only re-dispatches an escalated slice.
    const gap = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.recovery.dispatched", sliceId: "s1" }),
      ev({ ...review, attemptId: "a1" }),
      ev({ ...published, attemptId: "a1" }),
      ev({ ...review }),
    ], structuredClone(first));
    expect(gap.slices.s1).toMatchObject({ attemptId: "a1", awaitingDispatch: true });
    expect(gap.slices.s1.stewardReview).toBeUndefined();
    expect(gap.slices.s1.stewardPublished).toBeUndefined();

    // The new dispatch is recorded: its Steward reports, the old one is still refused.
    const next = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a2", attemptId: "a2", stewardDeadline: deadline }),
      ev({ ...review, verdict: "failed", summary: "late", attemptId: "a1" }),
      ev({ ...review, attemptId: "a2" }),
    ], structuredClone(gap));
    expect(next.slices.s1).not.toHaveProperty("awaitingDispatch");
    expect(next.slices.s1.stewardReview?.verdict).toBe("passed");

    // A Steward attached without a new dispatch (an adoption) also ends the gap.
    const adopted = foldEvents([
      ev({ type: "slice.steward.attached", sliceId: "s1", sessionId: "sess-2" }),
      ev({ ...review, attemptId: "a1" }),
    ], structuredClone(gap));
    expect(adopted.slices.s1).not.toHaveProperty("awaitingDispatch");
    expect(adopted.slices.s1.stewardReview?.verdict).toBe("passed");
  });

  it("ignores a slice.recovery.dispatched sequenced after the dispatch it announced (#774)", () => {
    seq = 0;
    const deadline = "2026-05-20T01:00:00.000Z";
    const review = { type: "slice.steward.review", sliceId: "s1", verdict: "passed" };
    // The live order: escalated, then the re-dispatch's slice.dispatched, then the
    // recovery event the loop sent first.
    const folded = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a1", attemptId: "a1", stewardDeadline: deadline }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a2", attemptId: "a2", stewardDeadline: deadline }),
      ev({ type: "retry.counted", key: "dispatch-recovery:s1", count: 17 }),
      ev({ type: "slice.recovery.dispatched", sliceId: "s1" }),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "a2" }),
      ev({ ...review, attemptId: "a2" }),
    ]);
    expect(folded.slices.s1).not.toHaveProperty("awaitingDispatch");
    expect(folded.slices.s1).toMatchObject({ attemptId: "a2", stage: "implementing" });
    expect(stewardAttemptSuperseded(folded.slices.s1, "a2")).toBe(false);
    expect(folded.slices.s1.stewardReview?.verdict).toBe("passed");

    // Even after the Steward reported, a late twin drops nothing.
    const late = foldEvents([
      ev({ type: "slice.recovery.dispatched", sliceId: "s1" }),
    ], structuredClone(folded));
    expect(late.slices.s1.stewardReview?.verdict).toBe("passed");
    expect(late.slices.s1).not.toHaveProperty("awaitingDispatch");
  });

  it("ignores a typed Steward result from a superseded dispatch attempt", () => {
    seq = 0;
    const deadline = "2026-05-20T01:00:00.000Z";
    const review = { type: "slice.steward.review", sliceId: "s1", verdict: "passed" };
    const published = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1",
    };
    const first = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a1", attemptId: "a1", stewardDeadline: deadline }),
      ev({ ...review, attemptId: "a1" }),
    ]);
    expect(first.slices.s1.stewardReview?.verdict).toBe("passed");

    // The slice is dispatched again. The first Steward is still alive and reports late.
    const second = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "a2", attemptId: "a2", stewardDeadline: deadline }),
      ev({ ...review, attemptId: "a1" }),
      ev({ ...published, attemptId: "a1" }),
    ], structuredClone(first));
    expect(second.slices.s1.attemptId).toBe("a2");
    expect(second.slices.s1.stewardReview).toBeUndefined();
    expect(second.slices.s1.stewardPublished).toBeUndefined();

    // The current attempt's results fold, and so does one that names no attempt.
    const current = foldEvents([ev({ ...review, verdict: "failed", summary: "x", attemptId: "a2" }), ev({ ...published, attemptId: "a2" })],
      structuredClone(second));
    expect(current.slices.s1.stewardReview?.verdict).toBe("failed");
    expect(current.slices.s1.stewardPublished?.prNumber).toBe(12);
    expect(foldEvents([ev(review)], structuredClone(second)).slices.s1.stewardReview?.verdict).toBe("passed");

    // A slice dispatched without an attempt has nothing to compare against.
    const untracked = foldEvents([ev({ type: "slice.dispatched", sliceId: "s2", jobId: "job-2" }), ev({ ...review, sliceId: "s2", attemptId: "a9" })]);
    expect(untracked.slices.s2.stewardReview?.verdict).toBe("passed");
  });

  it("keeps the Steward's results when the same attempt is dispatched again", () => {
    seq = 0;
    const deadline = "2026-05-20T01:00:00.000Z";
    const dispatch = { type: "slice.dispatched", sliceId: "s1", jobId: "a1", attemptId: "a1", stewardDeadline: deadline };
    const state = foldEvents([
      ev(dispatch),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "a1" }),
      ev({ type: "slice.steward.review", sliceId: "s1", verdict: "passed", attemptId: "a1" }),
      ev({
        type: "slice.steward.published", sliceId: "s1", attemptId: "a1", prNumber: 12,
        url: "https://github.com/acme/widgets/pull/12", headSha: "a".repeat(40), headBranch: "smithy/forge/s1",
      }),
    ]);
    const repeated = foldEvents([ev(dispatch)], structuredClone(state));
    expect(repeated.slices.s1.stewardReview?.verdict).toBe("passed");
    expect(repeated.slices.s1.stewardPublished?.prNumber).toBe(12);
    expect(repeated.slices.s1.implementingAt).toBe("2026-05-20T00:00:02Z");

    // A new attempt, a dispatch with no attempt, and a recovery dispatch all start new work.
    for (const next of [
      { ...dispatch, jobId: "a2", attemptId: "a2" },
      { type: "slice.dispatched", sliceId: "s1", jobId: "job-9" },
      { type: "slice.recovery.dispatched", sliceId: "s1" },
    ]) {
      const lead = next.type === "slice.recovery.dispatched" ? [ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" })] : [];
      const fresh = foldEvents([...lead, ev(next)], structuredClone(state));
      expect(fresh.slices.s1.stewardReview).toBeUndefined();
      expect(fresh.slices.s1.stewardPublished).toBeUndefined();
      expect(fresh.slices.s1.implementingAt).toBeUndefined();
    }
  });

  it("records when a slice last entered implementing, until a fresh dispatch", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "job-1", attemptId: "a1", stewardDeadline: "2026-05-20T01:00:00.000Z" }),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "a1" }),
    ]);
    expect(state.slices.s1.implementingAt).toBe("2026-05-20T00:00:02Z");

    // Another stage leaves the time alone; re-entering implementing restarts it.
    const escalated = foldEvents([ev({ type: "slice.stage.changed", sliceId: "s1", stage: "escalated" })], structuredClone(state));
    expect(escalated.slices.s1.implementingAt).toBe("2026-05-20T00:00:02Z");
    const again = foldEvents([ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing" })], escalated);
    expect(again.slices.s1.implementingAt).toBe("2026-05-20T00:00:04Z");

    // A handoff for a superseded attempt is not applied, so it sets nothing.
    const stale = foldEvents(
      [ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "old" })], structuredClone(again));
    expect(stale.slices.s1.implementingAt).toBe("2026-05-20T00:00:04Z");

    for (const type of ["slice.dispatched", "slice.recovery.dispatched"]) {
      const lead = type === "slice.recovery.dispatched" ? [ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" })] : [];
      const fresh = foldEvents([...lead, ev({ type, sliceId: "s1", branch: "smithy/forge/s1" })], structuredClone(again));
      expect(fresh.slices.s1.implementingAt).toBeUndefined();
    }
  });

  it("a typed Steward result never creates a slice or revives a recovered one", () => {
    seq = 0;
    const review = { type: "slice.steward.review", sliceId: "ghost", verdict: "passed" };
    const published = {
      type: "slice.steward.published", sliceId: "ghost", prNumber: 3, url: "https://github.com/acme/widgets/pull/3",
      headSha: "b".repeat(40), headBranch: "smithy/forge/ghost",
    };
    const unknown = foldEvents([ev(review), ev(published), ev({ ...review, sliceId: "__proto__" })]);
    expect(Object.keys(unknown.slices)).toEqual([]);
    expect(({} as any).stewardReview).toBeUndefined();

    const recovered = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "ghost", jobId: "job-1" }),
      ev({ type: "slice.recovery.requested", sliceId: "ghost", rung: 3 }),
      ev(review),
      ev(published),
    ]);
    expect(recovered.slices.ghost?.stewardReview).toBeUndefined();
    expect(recovered.slices.ghost?.stewardPublished).toBeUndefined();
  });

  it("slice.dispatched / slice.recovery.dispatched store the slice action key (#653)", () => {
    seq = 0;
    const key = { command: "smithy.forge", arguments: ["docs/a/us1.tasks.md", "1"], artifactPath: "docs/a/us1.tasks.md" };
    for (const type of ["slice.dispatched", "slice.recovery.dispatched"]) {
      const state = foldEvents([ev({ type, sliceId: "s1", branch: "feature/a", ...key })]);
      expect(state.slices.s1).toMatchObject(key);
    }
    // A later event without the key (a pre-#653 legate) keeps the known one…
    const kept = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "job-1", ...key }),
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "job-2" }),
    ]);
    expect(kept.slices.s1).toMatchObject(key);
    // …a fresh dispatch carrying a different key overwrites it…
    const other = { command: "smithy.forge", arguments: ["docs/a/us2.tasks.md", "1"], artifactPath: "docs/a/us2.tasks.md" };
    const overwritten = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", ...key }),
      ev({ type: "slice.dispatched", sliceId: "s1", ...other }),
    ]);
    expect(overwritten.slices.s1).toMatchObject(other);
    // …and the rung-3 tombstone drops it.
    const tombstoned = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", ...key }),
      ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 }),
    ]);
    expect(tombstoned.slices.s1?.command).toBeUndefined();
  });

  it("slice.dispatched sets stage to hatchery-pending and clears any escalation (#255)", () => {
    seq = 0;
    // The job-bearing dispatch event itself means the slice is hatchery-pending, so a
    // cold-start fold reproduces the warm-tick stage instead of a stage-less slice the
    // completion poll skips.
    const dispatched = foldEvents([ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" })]);
    expect(dispatched.slices.s1.stage).toBe("hatchery-pending");
    // Re-dispatching a previously escalated slice clears the stale escalation reason,
    // so the fold never holds the impossible "pending-but-escalated" state.
    const redispatched = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-2" }),
    ]);
    expect(redispatched.slices.s1.stage).toBe("hatchery-pending");
    expect(redispatched.slices.s1.escalatedReason).toBeUndefined();
  });

  it("slice.recovery.dispatched does NOT mark the slice pending until the job-bearing dispatch (#255)", () => {
    seq = 0;
    // recoverDispatch emits slice.recovery.dispatched BEFORE launchDispatch queues the
    // new Hatchery job (and its slice.dispatched with the jobId). If recovery.dispatched
    // marked the slice hatchery-pending, a restart in that gap would rebuild a job-less
    // pending slice the completion poll skips forever — and bounded auto-recovery would
    // no longer see it as escalated. So recovery.dispatched must NOT set stage.
    const midRecovery = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.recovery.dispatched", sliceId: "s1", branch: "feature/a" }),
    ]);
    expect(midRecovery.slices.s1.stage).toBe("escalated");
    expect(midRecovery.slices.s1.escalatedReason).toBe("hatchery_dispatch_failed");
    expect(midRecovery.slices.s1.jobId).toBeUndefined();

    // Once the inner slice.dispatched lands (with the new jobId), the slice is pending
    // and pollable, and the stale escalation is cleared.
    const recovered = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-2" }),
    ], midRecovery);
    expect(recovered.slices.s1.stage).toBe("hatchery-pending");
    expect(recovered.slices.s1.jobId).toBe("job-2");
    expect(recovered.slices.s1.escalatedReason).toBeUndefined();
  });

  it("ignores superseded integration handoffs and restores the current checkout", () => {
    const stewardDeadline = "2026-05-20T00:01:00.000Z";
    const pending = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "new", attemptId: "new", stewardDeadline }),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "old", branch: "old" }),
    ]);
    expect(pending.slices.s1).toMatchObject({ stage: "hatchery-pending", attemptId: "new" });
    const working = foldEvents([ev({
      type: "slice.stage.changed", sliceId: "s1", stage: "implementing", attemptId: "new",
      branch: "actual", spawnId: "spawn", worktreePath: "/worktree", sessionId: "steward",
    })], pending);
    expect(working.slices.s1).toMatchObject({
      stage: "implementing", branch: "actual", spawnId: "spawn", worktreePath: "/worktree", sessionId: "steward",
    });
  });

  it("folds slice.pr.changed onto an escalated (not recovered) slice — the #173 adopt-from-fold path", () => {
    seq = 0;
    // An escalated slice whose branch Herald observed an open PR on. The reducer
    // must accept the observation (only recovered/tombstoned slices are skipped, see
    // the #238 test below) so the legate can adopt it from the fold on the next
    // branch-collision.
    const escalated = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
    ]);
    expect(escalated.slices.s1).toMatchObject({ stage: "escalated", escalatedReason: "hatchery_dispatch_failed" });

    const observed = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 240, state: "OPEN" } })],
      escalated,
    );
    expect(observed.slices.s1.pr).toEqual({ number: 240, state: "OPEN" });
    expect(observed.slices.s1.stage).toBe("escalated");
  });

  it("keeps a known PR number when a branch-deleted None observation arrives (#288)", () => {
    seq = 0;
    // The slice tracked an open PR by number for many ticks; then the PR merged,
    // its branch was deleted, and Herald's branch-rediscovery fallback came back
    // empty — a numberless `{skipped}` observation. Folding it would null the PR
    // and strand the slice forever (it then re-discovers by a branch that no
    // longer exists). The reducer must keep the known number instead.
    const tracked = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 276, state: "OPEN" } }),
    ]);
    const blipped = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { skipped: true, reason: "missing_pr_number" } })],
      tracked,
    );
    expect(blipped.slices.s1.pr).toEqual({ number: 276, state: "OPEN" });

    // The very next by-number query observes the merge — that terminal fact is
    // concrete (carries a number + MERGED), so it DOES fold through.
    const merged = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 276, state: "MERGED" } })],
      blipped,
    );
    expect(merged.slices.s1.pr).toEqual({ number: 276, state: "MERGED" });
  });

  it("never regresses a terminal PR back to a non-terminal blip (#288)", () => {
    seq = 0;
    const merged = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 9, state: "MERGED" } }),
    ]);
    // A numberless error/None snapshot must not un-merge the slice and un-archive it
    // — and an error against an ALREADY-terminal PR is dropped clean (no point
    // surfacing query-failed on a merged PR), not attached.
    const afterError = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { error: "gh timed out" } })],
      merged,
    );
    expect(afterError.slices.s1.pr).toEqual({ number: 9, state: "MERGED" });
  });

  it("surfaces a transient query error on a known OPEN PR without losing the number (#292 review)", () => {
    seq = 0;
    const tracked = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 276, state: "OPEN" } }),
    ]);
    // A `gh pr view` failure (auth/rate/network) against a tracked PR must NOT be
    // swallowed: the number/state are kept (so it stays queryable next tick, #288)
    // AND the error is attached (so the legate's babysit emits its `query-failed`
    // action instead of acting on a silently-stale OPEN snapshot).
    const errored = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { error: "gh: rate limited" } })],
      tracked,
    );
    expect(errored.slices.s1.pr).toEqual({ number: 276, state: "OPEN", error: "gh: rate limited" });
    // A later successful query is concrete, so it wins and clears the error.
    const recovered = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 276, state: "MERGED" } })],
      errored,
    );
    expect(recovered.slices.s1.pr).toEqual({ number: 276, state: "MERGED" });
  });

  it("treats a PR number of '0' as no number, not a concrete observation (#292 review)", () => {
    seq = 0;
    // An observation carrying the invalid number "0" must not count as concrete —
    // it would otherwise defeat the regression guard and overwrite a real tracked PR.
    const tracked = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
    ]);
    const bogus = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: "0", state: "OPEN" } })],
      tracked,
    );
    expect(bogus.slices.s1.pr).toEqual({ number: 7, state: "OPEN" });
  });

  it("still records the FIRST PR observation when none was known yet (#288 guard is regression-only)", () => {
    seq = 0;
    // No prior PR → even a numberless `{skipped}` snapshot is recorded (the guard
    // only blocks REGRESSIONS of an already-known PR, so "no PR yet" still folds).
    const first = foldEvents([
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { skipped: true, reason: "missing_pr_number" } }),
    ]);
    expect(first.slices.s1.pr).toEqual({ skipped: true, reason: "missing_pr_number" });
    // …and a real discovered PR replaces it normally.
    const discovered = foldEvents(
      [ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 5, state: "OPEN" } })],
      first,
    );
    expect(discovered.slices.s1.pr).toEqual({ number: 5, state: "OPEN" });
  });

  it("folds slice.steward.attached into sessionId/spawnId/branch/worktree (#213)", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({
        type: "slice.steward.attached",
        sliceId: "s1",
        sessionId: "sess-9",
        spawnId: "sp-1",
        branch: "march/spawn/sp-1",
        worktreePath: "/wt/sp-1",
      }),
    ]);
    expect(state.slices.s1).toMatchObject({
      sessionId: "sess-9",
      spawnId: "sp-1",
      branch: "march/spawn/sp-1",
      worktreePath: "/wt/sp-1",
      jobId: "job-1",
      archived: false,
    });
  });

  it("slice.stage.changed carries the steward sessionId into the fold (#210)", () => {
    seq = 0;
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: "sess-9" }),
    ]);
    expect(state.slices.s1).toMatchObject({ stage: "implementing", sessionId: "sess-9" });

    // A later stage change without a sessionId must not clobber the known link.
    const next = foldEvents([ev({ type: "slice.stage.changed", sliceId: "s1", stage: "pr-open" })], state);
    expect(next.slices.s1).toMatchObject({ stage: "pr-open", sessionId: "sess-9" });
  });

  it("entityRefOf maps slice.steward.attached to its slice", () => {
    expect(
      entityRefOf({ type: "slice.steward.attached", sliceId: "s1", sessionId: "x" }),
    ).toEqual({ kind: "slice", id: "s1" });
  });

  it("slice.recovery.requested {rung:3} tombstones the escalated slice + clears its budget (#238 regression-lock)", () => {
    seq = 0;
    // An escalated slice with an exhausted recovery budget — no internal re-dispatch path.
    const escalated = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "retry.counted", key: "dispatch-recovery:s1", count: 2 }),
    ]);
    expect(escalated.slices.s1).toMatchObject({ stage: "escalated", escalatedReason: "hatchery_dispatch_failed" });
    expect(escalated.retries["dispatch-recovery:s1"]).toBe(2);

    // The last-resort nuke (rung 3) keeps today's #238 behavior exactly: the slice
    // is replaced by a bare tombstone carrying no blocking facts, and its
    // bounded-recovery budget is cleared. rebuildWorkingState skips tombstones, so a
    // cold-start rebuild reconstructs nothing blocking.
    const recovered = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 })], escalated);
    expect(recovered.slices.s1).toEqual({ sliceId: "s1", recovered: true });
    expect(recovered.retries["dispatch-recovery:s1"]).toBeUndefined();
  });

  it("slice.requeue.requested records a pending requeue (#588); refusal or the rung-3 tombstone clears it", () => {
    seq = 0;
    const base = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "smithy/cut/s1", jobId: "job-1" }),
      ev({ type: "slice.steward.report", sliceId: "s1", status: "awaiting_input", classified: true }),
      ev({ type: "slice.escalated", sliceId: "s1" }),
    ]);
    const requested = foldEvents(
      [ev({ type: "slice.requeue.requested", sliceId: "s1", closePr: true, operator: "jb", reason: "died" })],
      base,
    );
    expect(requested.slices.s1!.requeueRequested).toEqual({ seq: 4, closePr: true, operator: "jb", reason: "died" });
    expect(entityRefOf({ type: "slice.requeue.requested", sliceId: "s1" })).toEqual({ kind: "slice", id: "s1" });
    // Step 3: the confirmed discard set rides on the pending request.
    const confirmed = foldEvents(
      [ev({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: { branch: "feature/b", headSha: null } })],
      structuredClone(base),
    );
    expect(confirmed.slices.s1!.requeueRequested).toMatchObject({ closePr: false, expectDiscard: { branch: "feature/b", headSha: null } });

    const refused = foldEvents([ev({ type: "slice.requeue.refused", sliceId: "s1", reason: "open PR" })], structuredClone(requested));
    expect(refused.slices.s1!.requeueRequested).toBeUndefined();
    expect(refused.slices.s1!.stage).toBe("escalated");

    // Success path: the legate's rung-3 tombstone drops the request AND the stale
    // awaiting_input report, freeing the item for a fresh dispatch.
    const done = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 })], structuredClone(requested));
    expect(done.slices.s1).toEqual({ sliceId: "s1", recovered: true });
  });

  it("slice.requeue.requested for an unknown or tombstoned slice is a no-op", () => {
    seq = 0;
    expect(foldEvents([ev({ type: "slice.requeue.requested", sliceId: "nope" })]).slices.nope).toBeUndefined();
    const tomb = foldEvents([
      ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 }),
      ev({ type: "slice.requeue.requested", sliceId: "s1" }),
    ]);
    expect(tomb.slices.s1).toEqual({ sliceId: "s1", recovered: true });
  });

  it("slice.recovery.requested {rung:3} tombstones even an unknown slice (guards in-flight stale deltas)", () => {
    seq = 0;
    const state = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "ghost", rung: 3 })]);
    expect(state.slices.ghost).toEqual({ sliceId: "ghost", recovered: true });
    expect(state.seq).toBe(1);
  });

  it("begin-graduated slice.recovery.requested PRESERVES durable facts, resets only execution state (#412)", () => {
    seq = 0;
    // An escalated slice that still carries its branch/worktree/PR — the gentle
    // rungs need those to re-attach in place.
    const escalated = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/a", jobId: "job-1" }),
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "retry.counted", key: "relaunch-steward:s1", count: 2 }),
    ]);
    expect(escalated.slices.s1).toMatchObject({ branch: "feature/a", worktreePath: "/wt/a", escalatedReason: "steward_stuck" });

    // No `rung` (the operator CLI append) → begin-graduated: keep branch/worktreePath/pr,
    // mark the start of the ladder, clear the escalation reason and the retry budget.
    const recovered = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "s1" })], escalated);
    expect(recovered.slices.s1).toMatchObject({
      sliceId: "s1",
      branch: "feature/a",
      worktreePath: "/wt/a",
      pr: { number: 7, state: "OPEN" },
      recoveryRung: 0,
    });
    expect(recovered.slices.s1.recovered).toBeUndefined();
    expect(recovered.slices.s1.escalatedReason).toBeUndefined();
    expect(recovered.retries["relaunch-steward:s1"]).toBeUndefined();
  });

  it("an inner-rung slice.recovery.requested persists the rung durably (#412 review)", () => {
    seq = 0;
    // The driver advances the ladder by appending an inner-rung event; the reducer
    // must record THAT rung (not reset to 0) so a cold-start rebuild resumes the
    // walk at the right rung rather than restarting from the bottom.
    const atRung2 = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/a", jobId: "job-1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 2 }),
    ]);
    expect(atRung2.slices.s1).toMatchObject({ branch: "feature/a", worktreePath: "/wt/a", recoveryRung: 2 });
    expect(atRung2.slices.s1.recovered).toBeUndefined();
    expect(atRung2.slices.s1.escalatedReason).toBeUndefined();
    // rung:1 likewise.
    const atRung1 = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "s2", rung: 1 })]);
    expect(atRung1.slices.s2.recoveryRung).toBe(1);
    // An omitted rung (the operator CLI append) still begins at rung 0.
    const atRung0 = foldEvents([ev({ type: "slice.recovery.requested", sliceId: "s3" })]);
    expect(atRung0.slices.s3.recoveryRung).toBe(0);
  });

  it("begin-graduated recovery keeps the slice live, so observations keep folding (#412)", () => {
    seq = 0;
    // Unlike the rung-3 tombstone, a begin-graduated recovery leaves the live slice
    // in place — a subsequent observation delta updates it normally (no resurrection
    // guard, because there is no ghost to resurrect).
    const recovered = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1" }),
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
    ]);
    expect(recovered.slices.s1).toMatchObject({ branch: "feature/a", recoveryRung: 0, pr: { number: 7, state: "OPEN" } });
    expect(recovered.slices.s1.recovered).toBeUndefined();
  });

  it("ignores a stale observation delta for a {rung:3} recovered slice — no resurrection (#238)", () => {
    seq = 0;
    // A stale pr/output delta sequenced AFTER a rung-3 recovery (observe tick
    // snapshotted the slice before it was recovered) must not rebuild a ghost
    // in-flight slice. The recovered guard is set ONLY on the rung-3 branch.
    const recovered = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 }),
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
      ev({ type: "slice.output.changed", sliceId: "s1", recentOutput: { output: "stale" } }),
    ]);
    // Still a bare tombstone — the stale pr/output were dropped.
    expect(recovered.slices.s1).toEqual({ sliceId: "s1", recovered: true });
  });

  it("a fresh dispatch after a {rung:3} recovery clears the tombstone and re-creates the slice clean", () => {
    seq = 0;
    const recovered = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1", rung: 3 }),
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-2" }),
    ]);
    expect(recovered.slices.s1).toMatchObject({ branch: "feature/a", jobId: "job-2", archived: false });
    expect(recovered.slices.s1.recovered).toBeUndefined();
    // The fresh dispatch re-creates the slice in hatchery-pending (#255).
    expect(recovered.slices.s1.stage).toBe("hatchery-pending");
    expect(recovered.slices.s1.escalatedReason).toBeUndefined();
    // A post-redispatch observation delta now updates normally (tombstone cleared).
    const observed = foldEvents([ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 8, state: "OPEN" } })], recovered);
    expect(observed.slices.s1.pr).toEqual({ number: 8, state: "OPEN" });
  });

  it("entityRefOf maps slice.recovery.requested to its slice", () => {
    expect(entityRefOf({ type: "slice.recovery.requested", sliceId: "s1" })).toEqual({ kind: "slice", id: "s1" });
  });

  it("steward.relaunched folds the LIVE worktreePath onto the slice (#410/#412)", () => {
    seq = 0;
    // A relaunch mints a new session and may land on a fresh agent-deck-hashed
    // worktree; the event now carries it so the fold records the real path.
    const relaunched = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/guess", jobId: "job-1" }),
      ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh", worktreePath: "/wt/feature-a-newhash" }),
    ]);
    expect(relaunched.slices.s1).toMatchObject({ sessionId: "fresh", worktreePath: "/wt/feature-a-newhash" });
  });

  it("steward.relaunched without worktreePath never clobbers a known path with absent", () => {
    seq = 0;
    const relaunched = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/known", jobId: "job-1" }),
      ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh" }),
    ]);
    expect(relaunched.slices.s1).toMatchObject({ sessionId: "fresh", worktreePath: "/wt/known" });
  });

  it("steward.relaunched voids the prior steward's stale self-report (stops re-escalation bounce)", () => {
    seq = 0;
    // The prior steward parked `awaiting_input`; its session then died and the
    // slice was auto-relaunched. The fresh steward has not reported yet, so the
    // stale report must be cleared — otherwise babysit re-escalates off it once
    // the new session goes live and walls the self-healed slice back off.
    const relaunched = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-1" }),
      ev({ type: "slice.steward.report", sliceId: "s1", status: "awaiting_input", summary: "PR opened. Done.", classified: true }),
      ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh", worktreePath: "/wt/a" }),
    ]);
    expect(relaunched.slices.s1.stewardReport).toBeUndefined();
    // A fresh self-report after the relaunch is recorded normally.
    const reported = foldEvents(
      [ev({ type: "slice.steward.report", sliceId: "s1", status: "working", classified: true })],
      relaunched,
    );
    expect(reported.slices.s1.stewardReport).toEqual({ status: "working", summary: undefined, classified: true });
  });

  it("recoveryRung is cleared on a clean slice.dispatched (#412)", () => {
    seq = 0;
    const cleared = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1" }),
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", jobId: "job-2" }),
    ]);
    expect(cleared.slices.s1.recoveryRung).toBeUndefined();
    expect(cleared.slices.s1.stage).toBe("hatchery-pending");
  });

  it("recoveryRung is cleared on slice.steward.attached (#412)", () => {
    seq = 0;
    const cleared = foldEvents([
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1" }),
      ev({ type: "slice.steward.attached", sliceId: "s1", sessionId: "fresh", worktreePath: "/wt/a" }),
    ]);
    expect(cleared.slices.s1.recoveryRung).toBeUndefined();
    expect(cleared.slices.s1.sessionId).toBe("fresh");
  });

  it("folding the same recovery log twice is deterministic (double-fold) (#412)", () => {
    seq = 0;
    const log: HeraldEvent[] = [
      ev({ type: "slice.dispatched", sliceId: "s1", branch: "feature/a", worktreePath: "/wt/a", jobId: "job-1" }),
      ev({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7, state: "OPEN" } }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" }),
      ev({ type: "slice.recovery.requested", sliceId: "s1" }),
      ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh", worktreePath: "/wt/a-newhash" }),
    ];
    const first = foldEvents(log);
    const second = foldEvents(log);
    expect(second.slices).toEqual(first.slices);
    expect(second.retries).toEqual(first.retries);
    // And the preserved/recorded facts are exactly what the ladder needs.
    expect(first.slices.s1).toMatchObject({
      branch: "feature/a",
      worktreePath: "/wt/a-newhash",
      pr: { number: 7, state: "OPEN" },
      sessionId: "fresh",
      recoveryRung: 0,
    });
  });

  it("state.error sets the error and clears statePresent", () => {
    seq = 0;
    const state = foldEvents([ev({ type: "state.error", message: "boom" })]);
    expect(state.stateError).toBe("boom");
    expect(state.statePresent).toBe(false);
  });

  it("foldEvents does not mutate the base projection (state-at-a-point is isolated)", () => {
    seq = 0;
    const base = foldEvents([ev({ type: "smithy.queue.changed", dispatchable: 1, blocked: 0, total: 1 })]);
    const baseSeq = base.seq;
    const next = foldEvents([ev({ type: "smithy.queue.changed", dispatchable: 9, blocked: 0, total: 9 })], base);
    expect(base.seq).toBe(baseSeq);
    expect(base.smithy.dispatchable).toBe(1);
    expect(next.smithy.dispatchable).toBe(9);
  });

  it("#592: repo.sync.changed replaces the fold's checkout sync status", () => {
    seq = 0;
    const at = "2026-11-19T00:00:00.000Z";
    const state = foldEvents([
      ev({ type: "repo.sync.changed", sync: { ok: true, defaultBranch: "main", head: "a", originHead: "a", behind: 0, ahead: 0, at } }),
      ev({ type: "repo.sync.changed", sync: { ok: false, defaultBranch: "main", head: "a", originHead: "b", behind: 2, ahead: 0, error: "offline", at } }),
    ]);
    expect(state.repoSync).toEqual({ ok: false, defaultBranch: "main", head: "a", originHead: "b", behind: 2, ahead: 0, error: "offline", at });
    expect(entityRefOf({ type: "repo.sync.changed", sync: state.repoSync! })).toEqual({ kind: "repo", id: "sync" });
  });

  it("reduce advances seq/ts to the last event", () => {
    const state = emptySystemState();
    reduce(state, { seq: 42, id: "e", ts: "2026-05-20T12:00:00Z", source: "herald", profile: "p", type: "heartbeat" });
    expect(state.seq).toBe(42);
    expect(state.ts).toBe("2026-05-20T12:00:00Z");
  });
});

describe("reduceMulti / foldEventsMulti", () => {
  it("folds events into disjoint per-profile buckets — colliding sliceIds never clash", () => {
    seq = 0;
    const multi = foldEventsMulti([
      ev({ profile: "a", type: "slice.dispatched", sliceId: "s1", branch: "a/s1" }),
      ev({ profile: "b", type: "slice.dispatched", sliceId: "s1", branch: "b/s1" }),
      ev({ profile: "a", type: "slice.stage.changed", sliceId: "s1", stage: "pr-open" }),
    ]);
    // Same sliceId "s1" in both profiles, but isolated state: profile A advanced
    // to pr-open while B holds its own dispatch stage (hatchery-pending, #255) —
    // A's stage.changed never leaked into B's bucket.
    expect(multi.byProfile.a.slices.s1.branch).toBe("a/s1");
    expect(multi.byProfile.a.slices.s1.stage).toBe("pr-open");
    expect(multi.byProfile.b.slices.s1.branch).toBe("b/s1");
    expect(multi.byProfile.b.slices.s1.stage).toBe("hatchery-pending");
  });

  it("tracks the global seq/ts across profiles", () => {
    seq = 0;
    const multi = foldEventsMulti([
      ev({ profile: "a", type: "heartbeat" }),
      ev({ profile: "b", type: "heartbeat" }),
    ]);
    expect(multi.seq).toBe(2);
    expect(Object.keys(multi.byProfile).sort()).toEqual(["a", "b"]);
  });

  it("reduceMulti mutates and returns the same multi-state", () => {
    const multi = emptyMultiProfileState();
    const out = reduceMulti(multi, ev({ profile: "z", type: "heartbeat" }));
    expect(out).toBe(multi);
    expect(multi.byProfile.z).toBeDefined();
  });

  it("foldEventsMulti does not mutate the base", () => {
    seq = 0;
    const base = foldEventsMulti([ev({ profile: "a", type: "heartbeat" })]);
    const baseSeq = base.seq;
    const next = foldEventsMulti([ev({ profile: "b", type: "heartbeat" })], base);
    expect(base.seq).toBe(baseSeq);
    expect(Object.keys(base.byProfile)).toEqual(["a"]);
    expect(Object.keys(next.byProfile).sort()).toEqual(["a", "b"]);
  });
});

describe("operator profile levers (#593)", () => {
  it("dispatch.paused sets a durable per-profile flag that dispatch.resumed clears; tick + policy events are history only", () => {
    seq = 0;
    const multi = foldEventsMulti([
      ev({ type: "dispatch.paused", profile: "march", reason: "deploy" }),
      ev({ type: "legate.tick.requested", profile: "march" }),
      ev({ type: "profile.merge_policy.changed", profile: "smithy", mergePolicy: { defaults: { approval: false } }, previous: null }),
    ]);
    expect(multi.byProfile.march!.dispatchPaused).toEqual({ seq: 1, ts: "2026-05-20T00:00:01Z", reason: "deploy" });
    // Pausing one profile never pauses another.
    expect(multi.byProfile.smithy!.dispatchPaused).toBeUndefined();
    expect(multi.byProfile.smithy!.slices).toEqual({});

    const resumed = foldEventsMulti([ev({ type: "dispatch.resumed", profile: "march" })], structuredClone(multi));
    expect(resumed.byProfile.march!.dispatchPaused).toBeUndefined();
    expect(entityRefOf({ type: "dispatch.paused" })).toEqual({ kind: "system", id: "all" });
  });
});

describe("operator merge-now fold (#593)", () => {
  it("a merge/relaunch request for __proto__ or constructor never writes onto Object.prototype", () => {
    seq = 0;
    const base = foldEvents([ev({ type: "slice.dispatched", sliceId: "s1", branch: "smithy/forge/s1" })]);
    const out = foldEvents(
      [
        ev({ type: "slice.merge.requested", sliceId: "__proto__", prNumber: 1 }),
        ev({ type: "slice.relaunch.requested", sliceId: "constructor" }),
      ],
      base,
    );
    expect(({} as any).mergeRequested).toBeUndefined();
    expect((Object as any).relaunchRequested).toBeUndefined();
    expect(out.slices.s1!.mergeRequested).toBeUndefined();
    expect(out.slices.s1!.relaunchRequested).toBeUndefined();
  });

  it("slice.merge.requested records a pending merge; the merged stage or a refusal clears it", () => {
    seq = 0;
    const base = foldEvents([ev({ type: "slice.dispatched", sliceId: "s1", branch: "smithy/forge/s1" })]);
    const requested = foldEvents([ev({ type: "slice.merge.requested", sliceId: "s1", prNumber: 42 })], base);
    expect(requested.slices.s1!.mergeRequested).toEqual({ seq: 2, prNumber: 42 });
    expect(entityRefOf({ type: "slice.merge.requested", sliceId: "s1", prNumber: 42 })).toEqual({ kind: "slice", id: "s1" });

    const merged = foldEvents([ev({ type: "slice.stage.changed", sliceId: "s1", stage: "merged" })], structuredClone(requested));
    expect(merged.slices.s1!.mergeRequested).toBeUndefined();

    const refused = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "merge", reason: "conflicts" })], structuredClone(requested));
    expect(refused.slices.s1!.mergeRequested).toBeUndefined();
    // A refusal for a different lever leaves the merge request alone.
    const other = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "relaunch", reason: "x" })], structuredClone(requested));
    expect(other.slices.s1!.mergeRequested).toEqual({ seq: 2, prNumber: 42 });
    // A refusal settles only the request it names: one appended during the
    // refused attempt (seq 5 > requestSeq 2) stays pending.
    const later = structuredClone(requested);
    later.slices.s1!.mergeRequested = { seq: 5, prNumber: 42 };
    const stale = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "merge", reason: "x", requestSeq: 2 })], later);
    expect(stale.slices.s1!.mergeRequested).toEqual({ seq: 5, prNumber: 42 });
    const exact = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "merge", reason: "x", requestSeq: 2 })], structuredClone(requested));
    expect(exact.slices.s1!.mergeRequested).toBeUndefined();
    // Unknown slice: no-op.
    expect(foldEvents([ev({ type: "slice.merge.requested", sliceId: "nope", prNumber: 1 })]).slices.nope).toBeUndefined();
  });
});

describe("operator relaunch fold (#593)", () => {
  it("slice.relaunch.requested is pending until steward.relaunched or a relaunch refusal", () => {
    seq = 0;
    const base = foldEvents([ev({ type: "slice.dispatched", sliceId: "s1", branch: "smithy/forge/s1" })]);
    const requested = foldEvents([ev({ type: "slice.relaunch.requested", sliceId: "s1" })], base);
    expect(requested.slices.s1!.relaunchRequested).toEqual({ seq: 2 });
    const done = foldEvents([ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh", requestSeq: 2 })], structuredClone(requested));
    expect(done.slices.s1!.relaunchRequested).toBeUndefined();
    // A relaunch settles only the request it carried out: a newer one stays, and
    // an automatic relaunch (no requestSeq) settles none.
    const newer = foldEvents([ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh", requestSeq: 1 })], structuredClone(requested));
    expect(newer.slices.s1!.relaunchRequested).toEqual({ seq: 2 });
    const auto = foldEvents([ev({ type: "steward.relaunched", sliceId: "s1", sessionId: "fresh" })], structuredClone(requested));
    expect(auto.slices.s1!.relaunchRequested).toEqual({ seq: 2 });
    const refused = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "relaunch", reason: "no PR" })], structuredClone(requested));
    expect(refused.slices.s1!.relaunchRequested).toBeUndefined();
    const kept = foldEvents([ev({ type: "slice.operator.refused", sliceId: "s1", action: "relaunch", reason: "x", requestSeq: 1 })], structuredClone(requested));
    expect(kept.slices.s1!.relaunchRequested).toEqual({ seq: 2 });
  });
});

describe("slice.escalated launch-failure class (launch-failure recovery step 2)", () => {
  const failure = {
    class: "branch_collision", retry: "operator", reason: "branch_collision",
    evidence: { branch: "feature/x", commits: ["ada24ade" + "0".repeat(32)], commitCount: 1, touchedFileCount: 13 },
  };

  it("folds the class and evidence so a restart keeps the hold", () => {
    const state = foldEvents([
      ev({ type: "slice.dispatched", sliceId: "s1", jobId: "j1" }),
      ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed", failure }),
    ]);
    expect(state.slices.s1).toMatchObject({ stage: "escalated", escalatedReason: "hatchery_dispatch_failed", escalationFailure: failure });
  });

  it("keeps a failure supplied without a reason", () => {
    const state = foldEvents([ev({ type: "slice.escalated", sliceId: "s1", failure })]);
    expect(state.slices.s1!.escalationFailure).toEqual(failure);
  });

  it("keeps folding pre-change escalations that carry no failure", () => {
    const state = foldEvents([ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" })]);
    expect(state.slices.s1!.escalatedReason).toBe("hatchery_dispatch_failed");
    expect(state.slices.s1!.escalationFailure).toBeUndefined();
  });

  it("drops the class on a fresh dispatch, a recovery request, a new reason, or leaving escalated", () => {
    const held = () => [ev({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed", failure })];
    expect(foldEvents([...held(), ev({ type: "slice.dispatched", sliceId: "s1", jobId: "j2" })]).slices.s1!.escalationFailure).toBeUndefined();
    expect(foldEvents([...held(), ev({ type: "slice.recovery.requested", sliceId: "s1" })]).slices.s1!.escalationFailure).toBeUndefined();
    expect(foldEvents([...held(), ev({ type: "slice.escalated", sliceId: "s1", reason: "steward_stuck" })]).slices.s1!.escalationFailure).toBeUndefined();
    expect(foldEvents([...held(), ev({ type: "slice.stage.changed", sliceId: "s1", stage: "pr-open" })]).slices.s1!.escalationFailure).toBeUndefined();
  });
});
