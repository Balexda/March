/**
 * @l1 @deterministic @ci
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { IntegrationAttemptState } from "../../brood/service/types.js";
import { OPERATOR_REQUEST_TYPES, registerRoutes, validateEvent, type ObserveStatus, type RoutesOptions } from "./routes.js";
import { sqliteAvailable } from "./sqlite.js";
import { EventStore } from "./store.js";
import { startHeraldSpan } from "../../observability/herald-trace.js";

// Pass-through spy: the routes keep the real (no-op when telemetry is off)
// span helper, and a test can read which spans a request asked for.
vi.mock("../../observability/herald-trace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../observability/herald-trace.js")>();
  return { ...actual, startHeraldSpan: vi.fn(actual.startHeraldSpan) };
});

const stewardDeadline = "2026-11-27T12:00:00.000Z";
const integrationFailure = {
  type: "slice.integration.failed", sliceId: "s1", attemptId: "attempt-1",
  outcome: {
    status: "failed", failureReason: "timeout", diagnostic: "Steward deadline elapsed",
    completedAt: stewardDeadline, spawnId: "spawn-1",
  },
} as const;

async function buildApp(
  getObserveStatus?: () => ObserveStatus,
  env?: NodeJS.ProcessEnv,
  brood?: RoutesOptions["brood"],
  profileRepository?: RoutesOptions["profileRepository"],
): Promise<{ app: FastifyInstance; store: EventStore }> {
  const store = new EventStore({ dbPath: ":memory:" });
  const app = Fastify();
  await registerRoutes(app, { store, getObserveStatus, env, brood, profileRepository });
  return { app, store };
}

describe("validateEvent", () => {
  it("holds the typed Steward results to the report routes' rules and stores them normalized", () => {
    const review = validateEvent({
      type: "slice.steward.review", sliceId: "s1", verdict: "steering", summary: "  Gated.  ", questions: [" A or B? "],
    });
    expect(review.ok && review.input).toMatchObject({
      type: "slice.steward.review", source: "legate", verdict: "steering", summary: "Gated.", questions: ["A or B?"],
    });
    const blank = validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "passed", summary: "   " });
    expect(blank.ok && blank.input).not.toHaveProperty("summary");
    expect(validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "approved" })).toMatchObject({
      ok: false, error: expect.stringContaining('event "slice.steward.review": A review result requires verdict'),
    });
    expect(validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "steering" }).ok).toBe(false);
    expect(validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "failed" }).ok).toBe(false);
    expect(validateEvent({ type: "slice.steward.review", verdict: "passed" }).ok).toBe(false);

    const pull = {
      type: "slice.steward.published", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "C".repeat(40), headBranch: "smithy/forge/s1",
    };
    const published = validateEvent({ ...pull, draft: true, steeringHeld: true });
    expect(published.ok && published.input).toMatchObject({ headSha: "c".repeat(40), draft: true, steeringHeld: true });
    expect(validateEvent({ ...pull, prNumber: 13 }).ok).toBe(false);
    expect(validateEvent({ ...pull, headSha: "abc" }).ok).toBe(false);
    expect(validateEvent({ ...pull, headBranch: "two words" }).ok).toBe(false);
    expect(validateEvent({ ...pull, steeringHeld: "yes" })).toMatchObject({
      ok: false, error: 'event "slice.steward.published": steeringHeld must be a boolean.',
    });

    // The dispatch attempt rides on both, and a malformed one is not stored.
    const bound = validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "passed", attemptId: "attempt-1" });
    expect(bound.ok && bound.input).toMatchObject({ attemptId: "attempt-1" });
    const boundPull = validateEvent({ ...pull, attemptId: "attempt-1" });
    expect(boundPull.ok && boundPull.input).toMatchObject({ attemptId: "attempt-1" });
    expect(review.ok && review.input).not.toHaveProperty("attemptId");
    for (const attemptId of ["", "two words", "a".repeat(129), 7, null]) {
      expect(validateEvent({ type: "slice.steward.review", sliceId: "s1", verdict: "passed", attemptId })).toMatchObject({
        ok: false, error: 'event "slice.steward.review": attemptId must be 1 to 128 letters, digits, underscores or hyphens.',
      });
      expect(validateEvent({ ...pull, attemptId }).ok).toBe(false);
    }
  });

  it("accepts a slice.escalated launch-failure class and stores only its bounded copy (step 2)", () => {
    const body = {
      type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed",
      failure: { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined", evidence: { stderr: "x", agentMessage: "Blocked." } },
    };
    const res = validateEvent(body);
    expect(res.ok).toBe(true);
    expect(res.ok && (res.input as any).failure).toEqual({
      class: "agent_declined", retry: "until_input_changes", reason: "agent_declined", evidence: { agentMessage: "Blocked." },
    });
    expect(validateEvent({ ...body, failure: { class: "nope", retry: "auto" } }).ok).toBe(false);
    expect(validateEvent({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed" }).ok).toBe(true);
  });

  it("accepts a slice.escalated retryAt timestamp and rejects anything else", () => {
    const body = { type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed", retryAt: "2026-11-29T12:18:10.383Z" };
    const res = validateEvent(body);
    expect(res.ok).toBe(true);
    expect(res.ok && (res.input as any).retryAt).toBe("2026-11-29T12:18:10.383Z");
    expect(validateEvent({ ...body, retryAt: "soon" }).ok).toBe(false);
    expect(validateEvent({ ...body, retryAt: 1795738653815 }).ok).toBe(false);
  });

  it("accepts the missing worker result class on escalation", () => {
    const failure = { class: "result_missing", retry: "auto", reason: "result_absent" };
    const res = validateEvent({ type: "slice.escalated", sliceId: "s1", reason: "hatchery_dispatch_failed", failure });
    expect(res.ok && res.input).toMatchObject({ failure });
  });

  it("validates integration attempt identity, deadline and terminal failure", () => {
    const launch = { type: "slice.dispatched", sliceId: "s1", attemptId: "attempt-1" };
    expect(validateEvent(launch).ok).toBe(false);
    expect(validateEvent({ ...launch, stewardDeadline }).ok).toBe(true);
    expect(validateEvent({ ...launch, stewardDeadline: "tomorrow" }).ok).toBe(false);
    expect(validateEvent({ ...integrationFailure, attemptId: "" }).ok).toBe(false);
    expect(validateEvent({ ...integrationFailure, outcome: { status: "succeeded" } }).ok).toBe(false);
    expect(validateEvent({
      ...integrationFailure,
      outcome: { ...integrationFailure.outcome, diagnostic: "token=private" },
    })).toMatchObject({ ok: true, input: { outcome: { diagnostic: "[redacted]" } } });
  });
  it("rejects an unknown type", () => {
    expect(validateEvent({ type: "nope" })).toMatchObject({ ok: false });
  });
  it("requires sliceId for slice events", () => {
    expect(validateEvent({ type: "slice.stage.changed", stage: "x" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "x" })).toMatchObject({ ok: true });
    const stage = { type: "slice.stage.changed", sliceId: "s1", stage: "pr-in-fix" };
    expect(validateEvent({ ...stage, handledFeedback: { kind: "inline", commentIds: ["1"], dispatchKey: "k" } })).toMatchObject({ ok: true });
    expect(validateEvent({ ...stage, handledFeedback: { kind: "inline", commentIds: ["1"], dispatchKey: 3 } })).toMatchObject({ ok: false });
    expect(validateEvent({ ...stage, handledFeedback: { kind: "conversation", commentIds: ["1"], headSha: "abc" } })).toMatchObject({ ok: true });
    expect(validateEvent({ ...stage, handledFeedback: { kind: "conversation", commentIds: ["1"], headSha: 1 } })).toMatchObject({ ok: false });
    expect(validateEvent({ ...stage, handledFeedback: { kind: "other", commentIds: ["1"] } })).toMatchObject({ ok: false });
  });
  it("validates thread fix attribution and all-clear resets", () => {
    const stage = { type: "slice.stage.changed", sliceId: "s1", stage: "pr-in-fix" };
    const pr = { repository: "acme/widgets", number: 7 };
    const thread = { threadId: "t1", ordinal: 1, reviewRound: { reviewer: "reviewer", reviewedHead: "abc" } };
    const threadFix = { pr, deliveryId: "delivered-1", origin: "ordinary-review-response", threads: [thread] };
    const inline = (fix: unknown) => validateEvent({ ...stage, handledFeedback: { kind: "inline", commentIds: ["1"], threadFix: fix } });
    expect(inline(threadFix).ok).toBe(true);
    for (const malformed of [
      null, { ...threadFix, origin: "other" }, { ...threadFix, deliveryId: " " },
      { ...threadFix, pr: { ...pr, number: 0 } }, { ...threadFix, threads: [] },
      { ...threadFix, threads: [thread, thread] },
      { ...threadFix, threads: [{ ...thread, ordinal: 0 }] },
      { ...threadFix, threads: [{ ...thread, reviewRound: { reviewer: "reviewer" } }] },
    ]) expect(inline(malformed).ok).toBe(false);
    expect(validateEvent({ ...stage, handledFeedback: { kind: "conversation", commentIds: ["1"], threadFix } }).ok).toBe(false);
    expect(validateEvent({ ...stage, stage: "pr-open", threadFixReset: pr }).ok).toBe(true);
    // A retried reset rides the slice's current stage.
    expect(validateEvent({ ...stage, threadFixReset: pr }).ok).toBe(true);
    expect(validateEvent({ ...stage, threadFixReset: pr, handledFeedback: { kind: "inline", commentIds: ["1"] } }).ok).toBe(false);
    expect(validateEvent({ ...stage, stage: "pr-open", threadFixReset: { ...pr, repository: "invalid" } }).ok).toBe(false);
  });
  it("requires session.id for session.changed", () => {
    expect(validateEvent({ type: "session.changed", session: {} })).toMatchObject({ ok: false });
  });
  it("accepts an optional sessionId on slice.stage.changed, rejecting empty/whitespace/non-string (#210)", () => {
    const ok = validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: "sess-9" });
    expect(ok).toMatchObject({ ok: true });
    expect(ok.ok && (ok.input as { sessionId?: string }).sessionId).toBe("sess-9");
    expect(validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: "" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: "   " })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: 42 as unknown as string })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.stage.changed", sliceId: "s1", stage: "implementing", sessionId: {} as unknown as string })).toMatchObject({ ok: false });
  });
  it("validates sessionId consistently across every transition type that carries it (#210)", () => {
    // The check is centralized, so slice.dispatched / steward.relaunched are guarded too.
    expect(validateEvent({ type: "slice.dispatched", sliceId: "s1", sessionId: "" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "steward.relaunched", sliceId: "s1", sessionId: 7 as unknown as string })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.dispatched", sliceId: "s1", sessionId: "sess-9" })).toMatchObject({ ok: true });
    // Absent sessionId is still fine (it is optional on these events).
    expect(validateEvent({ type: "slice.dispatched", sliceId: "s1" })).toMatchObject({ ok: true });
  });
  it("types the optional slice action key on the dispatch transitions (#653)", () => {
    for (const type of ["slice.dispatched", "slice.recovery.dispatched"]) {
      const key = { command: "smithy.forge", arguments: ["docs/a.tasks.md", "1"], artifactPath: "docs/a.tasks.md" };
      expect(validateEvent({ type, sliceId: "s1", ...key })).toMatchObject({ ok: true });
      expect(validateEvent({ type, sliceId: "s1", arguments: [] })).toMatchObject({ ok: true });
      expect(validateEvent({ type, sliceId: "s1", command: "" })).toMatchObject({ ok: false });
      expect(validateEvent({ type, sliceId: "s1", command: 7 })).toMatchObject({ ok: false });
      expect(validateEvent({ type, sliceId: "s1", arguments: "docs/a.tasks.md" })).toMatchObject({ ok: false });
      expect(validateEvent({ type, sliceId: "s1", arguments: ["ok", 1] })).toMatchObject({ ok: false });
      expect(validateEvent({ type, sliceId: "s1", artifactPath: "  " })).toMatchObject({ ok: false });
    }
  });
  it("requires sliceId + sessionId for slice.steward.attached (#213)", () => {
    expect(validateEvent({ type: "slice.steward.attached", sessionId: "x" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.steward.attached", sliceId: "s1" })).toMatchObject({ ok: false });
    expect(
      validateEvent({ type: "slice.steward.attached", sliceId: "s1", sessionId: "x", spawnId: "sp" }),
    ).toMatchObject({ ok: true });
  });
  it("accepts slice.recovery.requested with a sliceId, rejects it without (#238)", () => {
    expect(validateEvent({ type: "slice.recovery.requested" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1" })).toMatchObject({ ok: true });
  });
  it("accepts the operator requeue events and type-checks their optional fields (#588)", () => {
    expect(validateEvent({ type: "slice.requeue.requested" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1" })).toMatchObject({ ok: true });
    expect(
      validateEvent({ type: "slice.requeue.requested", sliceId: "s1", closePr: true, operator: "jb", reason: "died" }),
    ).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", closePr: "yes" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", operator: 7 })).toMatchObject({ ok: false });
    // The confirmed discard set (step 3).
    const sha = "ada24ade" + "0".repeat(32);
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: { branch: "feature/b", headSha: sha } })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: { branch: "feature/b", headSha: null } })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: { branch: "feature/b", headSha: sha, commitCount: 2 } })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: { branch: "feature/b", headSha: sha, commitCount: -1 } })).toMatchObject({ ok: false });
    for (const bad of [{ branch: "", headSha: null }, { branch: "b", headSha: "not-a-sha" }, { branch: "b" }, { branch: "b", headSha: null, x: 1 }, "b"]) {
      expect(validateEvent({ type: "slice.requeue.requested", sliceId: "s1", expectDiscard: bad })).toMatchObject({ ok: false });
    }
    expect(validateEvent({ type: "slice.requeue.refused", sliceId: "s1", reason: "open PR" })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.requeue.refused", sliceId: "s1", reason: 1 })).toMatchObject({ ok: false });
  });
  it("guards the optional recovery `rung` to an integer in {0,1,2,3} (#412)", () => {
    for (const rung of [0, 1, 2, 3]) {
      expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1", rung })).toMatchObject({ ok: true });
    }
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1", rung: 4 })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1", rung: -1 })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1", rung: 1.5 })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.recovery.requested", sliceId: "s1", rung: "3" as unknown as number })).toMatchObject({ ok: false });
  });
  it("guards an optional worktreePath to a non-empty string when present (#412)", () => {
    expect(validateEvent({ type: "steward.relaunched", sliceId: "s1", sessionId: "x", worktreePath: "/wt/a" })).toMatchObject({ ok: true });
    // Omitted is fine.
    expect(validateEvent({ type: "steward.relaunched", sliceId: "s1", sessionId: "x" })).toMatchObject({ ok: true });
    // Present-but-bad is rejected, across every type that carries it.
    expect(validateEvent({ type: "steward.relaunched", sliceId: "s1", sessionId: "x", worktreePath: "" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "steward.relaunched", sliceId: "s1", sessionId: "x", worktreePath: "   " })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.dispatched", sliceId: "s1", worktreePath: 7 as unknown as string })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.steward.attached", sliceId: "s1", sessionId: "x", worktreePath: "" })).toMatchObject({ ok: false });
  });
  it("forces source to legate (cannot spoof a herald observation event)", () => {
    const v = validateEvent({ type: "heartbeat" });
    expect(v.ok && v.input.source).toBe("legate");
    const spoof = validateEvent({ type: "slice.pr.changed", sliceId: "s1", pr: {}, source: "herald" });
    expect(spoof.ok && spoof.input.source).toBe("legate");
  });
  it("strips a nested attribution off the payload and returns it separately (#593)", () => {
    const v = validateEvent({ type: "slice.recovery.requested", sliceId: "s1", attribution: { operator: " ana ", note: "stuck" } });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.attribution).toEqual({ operator: "ana", note: "stuck" });
    expect((v.input as Record<string, unknown>).attribution).toBeUndefined();
    // Empty attribution collapses to none; body-level requeue `operator` is untouched.
    const empty = validateEvent({ type: "slice.requeue.requested", sliceId: "s1", operator: "bob", attribution: { operator: "  " } });
    expect(empty.ok && empty.attribution).toBeUndefined();
    expect(empty.ok && (empty.input as Record<string, unknown>).operator).toBe("bob");
  });
  it("type-checks the operator merge/refusal events (#593)", () => {
    expect(validateEvent({ type: "slice.merge.requested", sliceId: "s1", prNumber: 42 })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.merge.requested", sliceId: "s1" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.merge.requested", sliceId: "s1", prNumber: 0 })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "slice.operator.refused", sliceId: "s1", action: "merge", reason: "x" })).toMatchObject({ ok: true });
    expect(validateEvent({ type: "slice.operator.refused", sliceId: "s1", action: "nuke", reason: "x" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "dispatch.paused", reason: 3 })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "dispatch.paused" })).toMatchObject({ ok: true });
  });
  it("rejects a malformed attribution (#593)", () => {
    expect(validateEvent({ type: "heartbeat", attribution: "ana" })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "heartbeat", attribution: { operator: 7 } })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "heartbeat", attribution: { operator: "x".repeat(129) } })).toMatchObject({ ok: false });
    expect(validateEvent({ type: "heartbeat", attribution: { note: "x".repeat(1001) } })).toMatchObject({ ok: false });
  });
});

describe.skipIf(!sqliteAvailable)("herald routes", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (close) await close();
    close = undefined;
  });

  it("GET /events validates after/limit and returns events + lastSeq", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    store.append({ source: "herald", type: "heartbeat" });
    store.append({ source: "herald", type: "heartbeat" });

    const ok = await app.inject({ method: "GET", url: "/events?after=0&limit=10" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().lastSeq).toBe(2);
    expect(ok.json().events).toHaveLength(2);

    expect((await app.inject({ method: "GET", url: "/events?after=-1" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/events?limit=0" })).statusCode).toBe(400);
  });

  it("POST /events appends and returns 201 with an assigned seq", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({
      method: "POST",
      url: "/events",
      payload: { source: "legate", type: "slice.dispatched", sliceId: "s1", branch: "feature/a" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().seq).toBe(1);

    const bad = await app.inject({ method: "POST", url: "/events", payload: { type: "bogus" } });
    expect(bad.statusCode).toBe(400);
  });

  it("POST /events stamps an operator attribution on the envelope, not the payload (#593)", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({
      method: "POST",
      url: "/events",
      payload: { type: "slice.recovery.requested", sliceId: "s1", attribution: { operator: "ana", note: "wedged" } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ operator: "ana", note: "wedged", source: "legate" });
    expect(res.json().admin).toBeUndefined();
    const [read] = store.readAfter(0, 10);
    expect(read).toMatchObject({ operator: "ana", note: "wedged" });
    expect(read.admin).toBeUndefined();
    expect((read as unknown as Record<string, unknown>).attribution).toBeUndefined();
    // A loop event without attribution carries none.
    await app.inject({ method: "POST", url: "/events", payload: { type: "slice.recovery.requested", sliceId: "s2" } });
    expect(store.readAfter(1, 10)[0].operator).toBeUndefined();
  });

  it("persists account-wide back-off and retries a duplicate update idempotently", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const until = "2026-11-16T23:30:00.000Z";
    const hit = {
      type: "review.backoff", profile: "a", id: "hit", reviewer: "coderabbit",
      until, attempts: 1, cause: "rate_limited_comment", noticeId: "coderabbit:123",
    };
    for (const payload of [
      hit, { ...hit, profile: "b", id: "reset", attempts: 0, cause: "reset", noticeId: undefined }, hit,
    ]) {
      expect((await app.inject({ method: "POST", url: "/events", payload })).statusCode).toBe(201);
    }
    const replay = await app.inject({ method: "GET", url: "/state?all=1&at=2" });
    expect(replay.json()).toMatchObject({
      seq: 2,
      reviewBackoffs: { coderabbit: { cause: "reset", attempts: 0, seq: 2 } },
      reviewNoticeIds: { "coderabbit:123": true },
    });
    expect(store.multiProjection().seq).toBe(2);
  });

  it("POST /steward-report records a steward self-report event", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({
      method: "POST",
      url: "/steward-report",
      payload: { profile: "march", sliceId: "s1", classified: true, status: "awaiting_input", summary: "How should I resolve …?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ type: "slice.steward.report", sliceId: "s1", status: "awaiting_input", classified: true });
    // It lands in the event stream the legate drains.
    expect(store.readAfter(0, 10).some((e) => e.type === "slice.steward.report")).toBe(true);
  });

  it("POST /steward-report rejects missing fields and a bad status", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const noSlice = await app.inject({ method: "POST", url: "/steward-report", payload: { profile: "march", classified: true } });
    expect(noSlice.statusCode).toBe(400);
    const noClass = await app.inject({ method: "POST", url: "/steward-report", payload: { profile: "march", sliceId: "s1" } });
    expect(noClass.statusCode).toBe(400);
    const badStatus = await app.inject({ method: "POST", url: "/steward-report", payload: { profile: "march", sliceId: "s1", classified: true, status: "bogus" } });
    expect(badStatus.statusCode).toBe(400);
  });

  describe("typed steward results", () => {
    const head = "c".repeat(40);
    const published = {
      profile: "march", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: head.toUpperCase(), headBranch: "smithy/forge/s1", baseBranch: "main", draft: false,
    };

    async function appWithSlice(profileRepository?: RoutesOptions["profileRepository"]) {
      const built = await buildApp(undefined, undefined, undefined, profileRepository);
      close = async () => { await built.app.close(); built.store.close(); };
      built.store.append({ type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "job-1" } as any);
      const post = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, payload: payload as any });
      return { ...built, post };
    }

    it("POST /steward-report/review records the verdict on the slice", async () => {
      const { post, store } = await appWithSlice();
      const res = await post("/steward-report/review", {
        profile: "march", sliceId: "s1", verdict: "steering", summary: "  Gated on SD-001.  ", questions: [" A or B? "],
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        type: "slice.steward.review", profile: "march", sliceId: "s1", verdict: "steering",
        summary: "Gated on SD-001.", questions: ["A or B?"],
      });
      expect(store.projectionFor("march").slices.s1.stewardReview).toMatchObject({ verdict: "steering", questions: ["A or B?"] });
    });

    it("POST /steward-report/published records the pull request on the slice", async () => {
      const { post, store } = await appWithSlice();
      const res = await post("/steward-report/published", published);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ type: "slice.steward.published", prNumber: 12, headSha: head, draft: false });
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({
        prNumber: 12, url: published.url, headSha: head, headBranch: "smithy/forge/s1", baseBranch: "main",
      });
    });

    it("refuses a result it cannot place, and records nothing", async () => {
      const { post, store } = await appWithSlice();
      const before = store.lastSeq();
      const review = { profile: "march", sliceId: "s1", verdict: "passed" };
      expect((await post("/steward-report/review", { ...review, sliceId: "" })).statusCode).toBe(400);
      expect((await post("/steward-report/review", { ...review, sliceId: "nope" })).statusCode).toBe(404);
      expect((await post("/steward-report/review", { ...review, profile: "other" })).statusCode).toBe(404);
      expect((await post("/steward-report/review", { ...review, sliceId: "constructor" })).statusCode).toBe(404);
      expect((await post("/steward-report/published", { ...published, sliceId: "nope" })).statusCode).toBe(404);
      expect(store.lastSeq()).toBe(before);

      store.append({ type: "slice.recovery.requested", source: "legate", profile: "march", sliceId: "s1", rung: 3 } as any);
      vi.mocked(startHeraldSpan).mockClear();
      expect((await post("/steward-report/review", review)).statusCode).toBe(409);
      expect((await post("/steward-report/published", published)).statusCode).toBe(409);
      // Each refusal is a leg of the slice's trace, with a bounded reason.
      const refusals = vi.mocked(startHeraldSpan).mock.calls.map(([span]) => span).filter((span) => span.name.startsWith("herald.steward."));
      expect(refusals).toEqual([
        { name: "herald.steward.review", dispatchKey: "s1", attributes: { "march.steward.refusal": "recovered_slice" } },
        { name: "herald.steward.published", dispatchKey: "s1", attributes: { "march.steward.refusal": "recovered_slice" } },
      ]);
    });

    it.each([
      ["an unknown verdict", { verdict: "approved" }],
      ["a steering verdict without a question", { verdict: "steering" }],
      ["a failed verdict without a summary", { verdict: "failed", summary: "   " }],
      ["a summary over the limit", { verdict: "passed", summary: "x".repeat(2001) }],
      ["a question that is not text", { verdict: "steering", questions: [7] }],
      ["an empty question", { verdict: "steering", questions: [" "] }],
      ["too many questions", { verdict: "steering", questions: Array.from({ length: 11 }, (_, i) => `q${i}`) }],
      ["a question over the limit", { verdict: "steering", questions: ["q".repeat(601)] }],
    ])("POST /steward-report/review rejects %s", async (_name, fields) => {
      const { post, store } = await appWithSlice();
      const before = store.lastSeq();
      const res = await post("/steward-report/review", { profile: "march", sliceId: "s1", ...fields });
      expect(res.statusCode).toBe(400);
      expect(store.lastSeq()).toBe(before);
    });

    it.each([
      ["a missing number", { prNumber: undefined }],
      ["a number the address does not carry", { prNumber: 13 }],
      ["an address that is not a pull request", { url: "https://github.com/acme/widgets/issues/12" }],
      ["an address on another host", { url: "https://example.com/acme/widgets/pull/12" }],
      ["a short head commit", { headSha: "abc123" }],
      ["a head branch with a space", { headBranch: "smithy forge" }],
      ["an empty base branch", { baseBranch: "" }],
      ["a draft flag that is not a boolean", { draft: "yes" }],
      ["a steering-label flag that is not a boolean", { needsSteering: "yes" }],
    ])("POST /steward-report/published rejects %s", async (_name, fields) => {
      const { post, store } = await appWithSlice();
      const before = store.lastSeq();
      const res = await post("/steward-report/published", { ...published, ...fields });
      expect(res.statusCode).toBe(400);
      expect(store.lastSeq()).toBe(before);
    });

    const steering = { profile: "march", sliceId: "s1", verdict: "steering", questions: ["A or B?"] };

    it.each([
      ["not a draft", { draft: false, needsSteering: true }],
      ["a draft without the label", { draft: true, needsSteering: false }],
      ["a draft whose label state was not sent", { draft: true }],
      ["neither a draft nor labelled", {}],
    ])("refuses a steering verdict's pull request that is %s", async (_name, fields) => {
      const { post, store } = await appWithSlice();
      expect((await post("/steward-report/review", steering)).statusCode).toBe(201);
      const before = store.lastSeq();
      const res = await post("/steward-report/published", { ...published, ...fields });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(
        "The review verdict for this slice is steering, so pull request #12 must be a draft that carries the " +
        "march:needs-steering label before it is reported. Convert it with `gh pr ready 12 --undo`, add the label with " +
        "`gh pr edit 12 --add-label march:needs-steering`, then run `march steward report published` again.",
      );
      expect(store.lastSeq()).toBe(before);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toBeUndefined();
    });

    it("records the hold for a labelled draft, then lets the label alone decide", async () => {
      const { post, store } = await appWithSlice();
      await post("/steward-report/review", steering);
      const held = await post("/steward-report/published", { ...published, draft: true, needsSteering: true, steeringHeld: false });
      expect(held.statusCode).toBe(201);
      expect(held.json()).toMatchObject({ type: "slice.steward.published", draft: true, steeringHeld: true });
      expect(held.json()).not.toHaveProperty("needsSteering");
      expect(store.projectionFor("march").slices.s1.stewardPublished?.steeringHeld).toBe(true);

      // The human answered: the label is off and the pull request is ready.
      const released = await post("/steward-report/published", { ...published, draft: false, needsSteering: false });
      expect(released.statusCode).toBe(201);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({ draft: false, steeringHeld: true });
    });

    it("records no hold for any other verdict, whatever the pull request carries", async () => {
      const { post, store } = await appWithSlice();
      const labelled = { ...published, draft: true, needsSteering: true, steeringHeld: true };
      const unreviewed = await post("/steward-report/published", labelled);
      expect(unreviewed.statusCode).toBe(201);
      expect(unreviewed.json()).not.toHaveProperty("steeringHeld");
      await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed" });
      expect((await post("/steward-report/published", published)).statusCode).toBe(201);
      expect(store.projectionFor("march").slices.s1.stewardPublished).not.toHaveProperty("steeringHeld");
    });

    it("POST /events refuses both results and names the paths that take them", async () => {
      const { post, store } = await appWithSlice();
      await post("/steward-report/review", steering);
      const before = store.lastSeq();
      const review = await post("/events", { type: "slice.steward.review", profile: "march", sliceId: "s1", verdict: "passed", summary: " ok " });
      expect(review.statusCode).toBe(403);
      expect(review.json().error).toBe(
        'event "slice.steward.review" is not accepted on POST /events. A Steward reports it with POST /steward-report/review; ' +
        "an operator correction goes through POST /admin/events.",
      );
      // The generic path would otherwise confirm a steering hold no pull request carries.
      const pull = await post("/events", { type: "slice.steward.published", ...published, steeringHeld: true });
      expect(pull.statusCode).toBe(403);
      expect(pull.json().error).toContain("POST /steward-report/published");
      // Refused whatever else the body holds, valid or not.
      expect((await post("/events", { type: "slice.steward.review", profile: "march", verdict: "approved" })).statusCode).toBe(403);
      expect(store.lastSeq()).toBe(before);
      expect(store.projectionFor("march").slices.s1.stewardReview?.verdict).toBe("steering");
      expect(store.projectionFor("march").slices.s1.stewardPublished).toBeUndefined();
    });

    it("POST /events refuses a PR observation, so no caller can forge review rounds", async () => {
      const { post, store } = await appWithSlice();
      const before = store.lastSeq();
      const forged = await post("/events", {
        type: "slice.pr.changed", profile: "march", sliceId: "s1",
        pr: {
          number: 7, state: "OPEN", reviews_complete: true, review_repository: "acme/widgets",
          review_bot_approvers: ["march-bot"], review_excluded_logins: [],
          review_history: [{ login: "march-bot", author_kind: "bot", commit_sha: "aaaa", state: "CHANGES_REQUESTED", submitted_at: "2026-11-30T00:00:00Z", review_id: 1 }],
        },
      });
      expect(forged.statusCode).toBe(403);
      expect(forged.json().error).toContain("POST /admin/events");
      expect(store.lastSeq()).toBe(before);
      expect(store.projectionFor("march").prReviewRounds).toBeUndefined();
    });

    describe("bound to the dispatch attempt", () => {
      async function appWithAttempt(attemptId = "attempt-2") {
        const built = await appWithSlice();
        built.store.append({
          type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: attemptId, attemptId, stewardDeadline,
        } as any);
        return built;
      }
      const superseded =
        'This Steward\'s dispatch was superseded: slice "s1" is on a newer dispatch with its own Steward. Nothing was recorded. ' +
        "Stop work in this checkout and end your reply with a plain statement that the dispatch was superseded, not with a NEED: line.";

      it("records a result for the current attempt and keeps the attempt on the event", async () => {
        const { post, store } = await appWithAttempt();
        const review = await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-2" });
        expect(review.statusCode).toBe(201);
        expect(review.json()).toMatchObject({ type: "slice.steward.review", attemptId: "attempt-2" });
        const pull = await post("/steward-report/published", { ...published, attemptId: "attempt-2" });
        expect(pull.statusCode).toBe(201);
        expect(pull.json()).toMatchObject({ type: "slice.steward.published", attemptId: "attempt-2" });
        expect(store.projectionFor("march").slices.s1).toMatchObject({
          stewardReview: { verdict: "passed" }, stewardPublished: { prNumber: 12 },
        });
      });

      it("refuses every result between a recovery dispatch and the dispatch that follows it", async () => {
        const { post, store } = await appWithAttempt("attempt-1");
        expect((await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-1" })).statusCode).toBe(201);
        // Recovery replaces the dispatch. Its new attempt is not recorded yet,
        // so the old Steward's id still matches the slice's. Recovery follows an escalation.
        store.append({ type: "slice.escalated", source: "legate", profile: "march", sliceId: "s1", reason: "hatchery_dispatch_failed" } as any);
        store.append({ type: "slice.recovery.dispatched", source: "legate", profile: "march", sliceId: "s1" } as any);
        expect(store.projectionFor("march").slices.s1.stewardReview).toBeUndefined();
        const before = store.lastSeq();
        for (const attemptId of ["attempt-1", undefined]) {
          const review = await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId });
          expect(review.statusCode).toBe(409);
          expect(review.json().error).toBe(superseded);
          expect((await post("/steward-report/published", { ...published, attemptId })).statusCode).toBe(409);
        }
        expect(store.lastSeq()).toBe(before);
        expect(store.projectionFor("march").slices.s1.stewardReview).toBeUndefined();

        // The new dispatch is recorded: its Steward reports, the old one is still refused.
        store.append({
          type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "attempt-2", attemptId: "attempt-2", stewardDeadline,
        } as any);
        expect((await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-1" })).statusCode).toBe(409);
        expect((await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-2" })).statusCode).toBe(201);
      });

      it("refuses a result from a superseded attempt, and records nothing", async () => {
        const { post, store } = await appWithAttempt();
        const before = store.lastSeq();
        const review = await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-1" });
        expect(review.statusCode).toBe(409);
        expect(review.json().error).toBe(superseded);
        const pull = await post("/steward-report/published", { ...published, attemptId: "attempt-1" });
        expect(pull.statusCode).toBe(409);
        expect(pull.json().error).toBe(superseded);
        expect(store.lastSeq()).toBe(before);
        expect(store.projectionFor("march").slices.s1.stewardReview).toBeUndefined();
        expect(store.projectionFor("march").slices.s1.stewardPublished).toBeUndefined();
      });

      it("accepts a result that names no attempt, and any attempt for a slice dispatched without one", async () => {
        const tracked = await appWithAttempt();
        expect((await tracked.post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed" })).statusCode).toBe(201);
        expect((await tracked.post("/steward-report/published", published)).statusCode).toBe(201);
        await close?.();
        const untracked = await appWithSlice();
        const review = { profile: "march", sliceId: "s1", verdict: "passed", attemptId: "attempt-9" };
        expect((await untracked.post("/steward-report/review", review)).statusCode).toBe(201);
        expect((await untracked.post("/steward-report/published", { ...published, attemptId: "attempt-9" })).statusCode).toBe(201);
      });

      it.each([["an empty one", ""], ["one with a space", "two words"], ["one that is not text", 7]])(
        "rejects a malformed attempt id: %s", async (_name, attemptId) => {
          const { post, store } = await appWithAttempt();
          const before = store.lastSeq();
          expect((await post("/steward-report/review", { profile: "march", sliceId: "s1", verdict: "passed", attemptId })).statusCode).toBe(400);
          expect((await post("/steward-report/published", { ...published, attemptId })).statusCode).toBe(400);
          expect(store.lastSeq()).toBe(before);
        });
    });

    it("exempts only the pull request whose hold was recorded, not a second one", async () => {
      const { post, store } = await appWithSlice();
      await post("/steward-report/review", steering);
      expect((await post("/steward-report/published", { ...published, draft: true, needsSteering: true })).statusCode).toBe(201);

      // A different pull request for the same slice, ready and unlabelled.
      const other = { ...published, prNumber: 13, url: "https://github.com/acme/widgets/pull/13" };
      const before = store.lastSeq();
      const refused = await post("/steward-report/published", other);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("pull request #13 must be a draft that carries the march:needs-steering label");
      expect(store.lastSeq()).toBe(before);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({ prNumber: 12, steeringHeld: true });

      // The original one is still exempt after its label came off.
      expect((await post("/steward-report/published", { ...published, draft: false, needsSteering: false })).statusCode).toBe(201);
      // The second one is accepted once it shows the hold itself.
      const held = await post("/steward-report/published", { ...other, draft: true, needsSteering: true });
      expect(held.statusCode).toBe(201);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({ prNumber: 13, steeringHeld: true });
    });

    it("does not lend a recorded hold to the same number in another repository", async () => {
      const { post, store } = await appWithSlice();
      await post("/steward-report/review", steering);
      expect((await post("/steward-report/published", { ...published, draft: true, needsSteering: true })).statusCode).toBe(201);

      // Same number, same head branch, another repository: not the held pull request.
      const elsewhere = { ...published, url: "https://github.com/other/widgets/pull/12" };
      const before = store.lastSeq();
      const refused = await post("/steward-report/published", elsewhere);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("must be a draft that carries the march:needs-steering label");
      expect(store.lastSeq()).toBe(before);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({ url: published.url, steeringHeld: true });

      // The held one is still exempt after its label came off; GitHub addresses ignore case.
      const released = await post("/steward-report/published", {
        ...published, url: "https://github.com/Acme/Widgets/pull/12", draft: false, needsSteering: false,
      });
      expect(released.statusCode).toBe(201);
    });

    it("refuses a pull request outside the profile's repository", async () => {
      const repositories: Record<string, string | null> = { march: "Acme/Widgets" };
      const { post, store } = await appWithSlice(async (profile) => repositories[profile] ?? null);
      const before = store.lastSeq();
      const res = await post("/steward-report/published", { ...published, url: "https://github.com/other/widgets/pull/12" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(
        'Pull request https://github.com/other/widgets/pull/12 is not in Acme/Widgets, the repository profile "march" works in. ' +
        "Nothing was recorded. Report the pull request opened in this checkout's origin repository.",
      );
      expect(store.lastSeq()).toBe(before);
      // The profile's own repository is accepted whatever its case.
      expect((await post("/steward-report/published", published)).statusCode).toBe(201);
      // A profile whose repository cannot be resolved is not checked.
      repositories.march = null;
      expect((await post("/steward-report/published", { ...published, url: "https://github.com/other/widgets/pull/12" })).statusCode).toBe(201);
    });

    it("checks the slice as it is after the repository lookup, not as it was before", async () => {
      // A recovery replaces the dispatch while the lookup is pending.
      let during: (() => void) | undefined;
      const { post, store } = await appWithSlice(async () => { during?.(); return "acme/widgets"; });
      during = () => {
        store.append({ type: "slice.escalated", source: "legate", profile: "march", sliceId: "s1", reason: "hatchery_dispatch_failed" } as any);
        store.append({ type: "slice.recovery.dispatched", source: "legate", profile: "march", sliceId: "s1" } as any);
      };
      const res = await post("/steward-report/published", published);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain("This Steward's dispatch was superseded");
      expect(store.readAfter(0, 50).some((e) => e.type === "slice.steward.published")).toBe(false);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toBeUndefined();

      // The slice recovered by an operator during the lookup is refused the same way.
      during = () => store.append({ type: "slice.recovery.requested", source: "legate", profile: "march", sliceId: "s1", rung: 3 } as any);
      const recovered = await post("/steward-report/published", published);
      expect(recovered.statusCode).toBe(409);
      expect(recovered.json().error).toBe("The slice was recovered. This result no longer applies to it.");
    });

    it("asks for the hold again after a second steering verdict", async () => {
      const { post, store } = await appWithSlice();
      await post("/steward-report/review", steering);
      await post("/steward-report/published", { ...published, draft: true, needsSteering: true });
      // The human answered, the label came off, and the Steward found a new question.
      await post("/steward-report/review", { ...steering, questions: ["C or D?"] });
      expect(store.projectionFor("march").slices.s1.stewardPublished).not.toHaveProperty("steeringHeld");
      expect((await post("/steward-report/published", { ...published, draft: false, needsSteering: false })).statusCode).toBe(409);
      expect((await post("/steward-report/published", { ...published, draft: true, needsSteering: true })).statusCode).toBe(201);
      expect(store.projectionFor("march").slices.s1.stewardPublished?.steeringHeld).toBe(true);
    });

    it("refuses a pull request from a branch that is not the slice's own", async () => {
      const { post, store } = await appWithSlice();
      store.append({ type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "job-2", branch: "smithy/forge/s1" } as any);
      const before = store.lastSeq();
      const res = await post("/steward-report/published", { ...published, headBranch: "smithy/forge/other" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(
        'Pull request #12 is from branch "smithy/forge/other", but slice "s1" was dispatched on "smithy/forge/s1". ' +
        "Nothing was recorded. Report the pull request opened from this checkout's branch.",
      );
      expect(store.lastSeq()).toBe(before);

      // The branch itself and its feature/ twin are the slice's own.
      expect((await post("/steward-report/published", published)).statusCode).toBe(201);
      expect((await post("/steward-report/published", { ...published, headBranch: "feature/smithy/forge/s1" })).statusCode).toBe(201);
    });
  });

  it("GET /state returns the projection and honors ?at=", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    store.append({ source: "herald", type: "smithy.queue.changed", dispatchable: 1, blocked: 0, total: 1 });
    store.append({ source: "herald", type: "smithy.queue.changed", dispatchable: 9, blocked: 0, total: 9 });

    expect((await app.inject({ method: "GET", url: "/state" })).json().smithy.dispatchable).toBe(9);
    expect((await app.inject({ method: "GET", url: "/state?at=1" })).json().smithy.dispatchable).toBe(1);
    expect((await app.inject({ method: "GET", url: "/state?at=-1" })).statusCode).toBe(400);
  });

  it("reads the current attempt from Brood before consulting the durable fallback", async () => {
    const readIntegrationAttempt = vi.fn<(attemptId: string) => Promise<IntegrationAttemptState>>()
      .mockImplementation(async (attemptId) => ({
        attemptId, spawnId: "spawn-1", stewardDeadline, fenced: true, outcome: null,
      }));
    const { app, store } = await buildApp(undefined, {}, { readIntegrationAttempt });
    close = async () => { await app.close(); store.close(); };
    const launch = {
      type: "slice.dispatched", sliceId: "s1", profile: "other", attemptId: "attempt-1", stewardDeadline,
    };
    const post = (payload: object) => app.inject({ method: "POST", url: "/events", payload });
    const read = () => app.inject({ method: "GET", url: "/state/integration/s1?profile=other" });
    expect((await post(launch)).statusCode).toBe(201);
    expect((await read()).json()).toEqual({ outcome: null });
    expect(readIntegrationAttempt).toHaveBeenLastCalledWith("attempt-1");
    expect((await post({ ...integrationFailure, profile: "other" })).statusCode).toBe(201);
    store.writeSnapshot();
    expect(store.stateAtFor("other", store.lastSeq()).slices.s1).toMatchObject({
      attemptId: "attempt-1", stewardDeadline, integrationFailure: integrationFailure.outcome,
      stage: "escalated", escalatedReason: "hatchery_dispatch_failed",
    });
    expect((await read()).json()).toEqual({ outcome: integrationFailure.outcome });

    const durable = {
      status: "succeeded", spawnId: "spawn-1", completedAt: stewardDeadline,
      application: { status: "applied", spawnId: "spawn-1", touchedPaths: ["README.md"], appliedAt: stewardDeadline },
      commit: { spawnId: "spawn-1", branch: "test", commitSha: "a".repeat(40), patchSha256: "b".repeat(64), committedAt: stewardDeadline },
      pullRequest: {
        provider: "github", repository: "org/repo", state: "open", number: 1,
        url: "https://github.com/org/repo/pull/1", headBranch: "test", baseBranch: "main", observedAt: stewardDeadline,
      },
    } satisfies NonNullable<IntegrationAttemptState["outcome"]>;
    readIntegrationAttempt.mockResolvedValueOnce({
      attemptId: "attempt-1", spawnId: "spawn-1", stewardDeadline, fenced: false, outcome: durable,
    });
    expect((await read()).json()).toEqual({ outcome: durable });
    readIntegrationAttempt.mockRejectedValueOnce(new Error("offline"));
    expect((await read()).statusCode).toBe(503);

    expect((await post({ ...launch, attemptId: "attempt-2" })).statusCode).toBe(201);
    expect((await post({ ...integrationFailure, profile: "other" })).statusCode).toBe(201);
    expect(store.projectionFor("other").slices.s1.stage).toBe("hatchery-pending");
    expect((await read()).json()).toEqual({ outcome: null });
    expect(readIntegrationAttempt).toHaveBeenLastCalledWith("attempt-2");
    expect((await app.inject({ method: "GET", url: "/state/integration/s1" })).json()).toEqual({ outcome: null });
    expect(readIntegrationAttempt).toHaveBeenLastCalledWith("attempt-2");
  });

  it("GET /state/delta returns (from,to] events and 400 on from>to", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    for (let i = 0; i < 3; i++) store.append({ source: "herald", type: "heartbeat" });
    const delta = await app.inject({ method: "GET", url: "/state/delta?from=1&to=3" });
    expect(delta.json().events.map((e: any) => e.seq)).toEqual([2, 3]);
    expect((await app.inject({ method: "GET", url: "/state/delta?from=5&to=1" })).statusCode).toBe(400);
  });

  it("GET /status summarizes the projection + observe snapshot", async () => {
    const { app, store } = await buildApp(() => ({ lastObserveAtMs: Date.now(), lastObserveDurationMs: 42 }));
    close = async () => { await app.close(); store.close(); };
    store.append({ source: "herald", type: "slice.pr.changed", sliceId: "s1", pr: { state: "OPEN" } });
    const status = (await app.inject({ method: "GET", url: "/status" })).json();
    expect(status.ok).toBe(true);
    expect(status.event_count).toBe(1);
    expect(status.last_seq).toBe(1);
    expect(status.slices_observed).toBe(1);
    expect(status.last_observe_duration_ms).toBe(42);
    expect(status.build.service).toBe("herald");
  });

  it("#592: repo.sync.changed is validated, folded, and served per profile on /status", async () => {
    const at = "2026-11-19T00:00:00.000Z";
    const { app, store } = await buildApp(() => ({
      lastObserveAtMs: Date.now(),
      lastObserveDurationMs: 1,
      syncByProfile: { p: { lastFetchAt: at, lastSuccessAt: at } },
    }));
    close = async () => { await app.close(); store.close(); };
    const sync = { ok: true, defaultBranch: "main", head: "aaa", originHead: "aaa", behind: 0, ahead: 0, at };
    const ok = await app.inject({ method: "POST", url: "/events", payload: { source: "herald", profile: "p", type: "repo.sync.changed", sync } });
    expect(ok.statusCode).toBe(201);
    const bad = await app.inject({
      method: "POST", url: "/events", payload: { source: "herald", profile: "p", type: "repo.sync.changed", sync: { ...sync, behind: -1 } },
    });
    expect(bad.statusCode).toBe(400);
    const status = (await app.inject({ method: "GET", url: "/status" })).json();
    expect(status.by_profile.p.sync).toMatchObject({ ok: true, head: "aaa", behind: 0, last_fetch_at: at, last_success_at: at });
  });

  it("GET /readyz reports tool availability", async () => {
    const { app, store } = await buildApp();
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect([200, 503]).toContain(res.statusCode);
    expect(res.json()).toHaveProperty("git");
    expect(res.json()).toHaveProperty("smithy");
  });
});

describe.skipIf(!sqliteAvailable)("POST /admin/events (#265)", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (close) await close();
    close = undefined;
  });

  const stewardEvent = {
    type: "slice.steward.attached",
    sliceId: "01-spawn-f5-s2-cut",
    sessionId: "e3bde73d-1779515948",
    worktreePath: "/home/op/wt/feature-x",
    branch: "smithy/cut/01-spawn-f5-s2",
  };
  const adminBody = (event: Record<string, unknown> = stewardEvent) => ({
    profile: "march",
    event,
    operator: "jmbattista",
    note: "legacy slice pre-#213; unstick PR #240",
  });

  it("requires the operator bearer for operator-request events when MARCH_LEGATE_OPERATOR_TOKEN is set (#593)", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_LEGATE_OPERATOR_TOKEN: "op-tok" });
    // One valid body per gated type, so the valid-bearer case reaches the append.
    const gated: Record<string, unknown>[] = [
      { type: "slice.merge.requested", profile: "march", sliceId: "s1", prNumber: 7 },
      { type: "slice.relaunch.requested", profile: "march", sliceId: "s1" },
      { type: "slice.requeue.requested", profile: "march", sliceId: "s1", closePr: false },
      { type: "slice.recovery.requested", profile: "march", sliceId: "s1" },
      { ...integrationFailure, profile: "march" },
      { type: "dispatch.paused", profile: "march" },
      { type: "dispatch.resumed", profile: "march" },
      { type: "legate.tick.requested", profile: "march" },
    ];
    const capAck = {
      type: "slice.review-cap.acknowledged", profile: "march", sliceId: "s1", repository: "acme/widgets",
      prNumber: 7, escalationSeq: 1, attribution: { operator: "tester" },
    };
    expect([...gated, capAck].map((e) => e.type).sort()).toEqual([...OPERATOR_REQUEST_TYPES].sort());
    try {
      for (const payload of [...gated, capAck]) {
        expect((await app.inject({ method: "POST", url: "/events", payload })).statusCode, `${payload.type} missing`).toBe(401);
        expect(
          (await app.inject({ method: "POST", url: "/events", payload, headers: { authorization: "Bearer wrong" } })).statusCode,
          `${payload.type} wrong`,
        ).toBe(401);
      }
      expect(store.count()).toBe(0);
      for (const payload of gated) {
        expect(
          (await app.inject({ method: "POST", url: "/events", payload, headers: { authorization: "Bearer op-tok" } })).statusCode,
          `${payload.type} valid`,
        ).toBe(201);
      }
      expect((await app.inject({ method: "POST", url: "/events", payload: capAck, headers: { authorization: "Bearer op-tok" } })).statusCode).toBe(409);
      expect(store.count()).toBe(gated.length);
      // Observation/transition events that don't ask the legate to act stay open.
      expect((await app.inject({ method: "POST", url: "/events", payload: { type: "slice.stage.changed", profile: "march", sliceId: "s1", stage: "pr-open" } })).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it("leaves operator-request events open when MARCH_LEGATE_OPERATOR_TOKEN is unset (#593)", async () => {
    const { app } = await buildApp(undefined, {});
    try {
      const res = await app.inject({ method: "POST", url: "/events", payload: { type: "slice.merge.requested", profile: "march", sliceId: "s1", prNumber: 7 } });
      expect(res.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it("lets an operator append a corrective review verdict, and rejects a malformed one", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    close = async () => { await app.close(); store.close(); };
    store.append({ type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "job-1" } as any);
    store.append({ type: "slice.steward.review", source: "legate", profile: "march", sliceId: "s1", verdict: "failed", summary: "Tests fail." } as any);
    const send = (event: Record<string, unknown>) => app.inject({
      method: "POST", url: "/admin/events", headers: { authorization: "Bearer s3cret" }, payload: adminBody(event),
    });
    const before = store.lastSeq();
    expect((await send({ type: "slice.steward.review", sliceId: "s1", verdict: "failed" })).statusCode).toBe(422);
    expect(store.lastSeq()).toBe(before);
    const res = await send({ type: "slice.steward.review", sliceId: "s1", verdict: "passed", summary: "Corrected by the operator." });
    expect(res.statusCode).toBe(200);
    expect(store.projectionFor("march").slices.s1.stewardReview).toMatchObject({
      verdict: "passed", summary: "Corrected by the operator.",
    });
  });

  it("404s (invisible) when MARCH_HERALD_ADMIN_TOKEN is unset — not 401", async () => {
    const { app, store } = await buildApp(undefined, {});
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer anything" },
      payload: adminBody(),
    });
    expect(res.statusCode).toBe(404);
    expect(store.count()).toBe(0);
  });

  it("401s when the token is set but the Bearer is missing or wrong", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    close = async () => { await app.close(); store.close(); };
    const missing = await app.inject({ method: "POST", url: "/admin/events", payload: adminBody() });
    expect(missing.statusCode).toBe(401);
    const wrong = await app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer nope" },
      payload: adminBody(),
    });
    expect(wrong.statusCode).toBe(401);
    expect(store.count()).toBe(0);
  });

  it("200s on a valid event: appends with audit columns + a paired audit row", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    close = async () => { await app.close(); store.close(); };
    const res = await app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer s3cret" },
      payload: adminBody(),
    });
    expect(res.statusCode).toBe(200);
    const { seq, auditSeq } = res.json();
    expect(seq).toBe(1);
    expect(auditSeq).toBe(2);

    // Two rows: the corrective event + its paired audit row.
    expect(store.count()).toBe(2);
    const events = store.readAfter(0, 10);
    const corrective = events.find((e) => e.seq === seq)!;
    expect(corrective.type).toBe("slice.steward.attached");
    // Audit columns are surfaced on the corrective row.
    expect(corrective.admin).toBe(true);
    expect(corrective.operator).toBe("jmbattista");
    expect(corrective.note).toContain("unstick PR #240");
    // It folds: worker session is now populated in the projection.
    expect(store.projectionFor("march").slices["01-spawn-f5-s2-cut"].sessionId).toBe(
      "e3bde73d-1779515948",
    );

    // The paired audit row references the appended seq and is reducer-inert.
    const audit = events.find((e) => e.seq === auditSeq)! as unknown as {
      type: string;
      appendedSeq: number;
      operator: string;
      note: string;
    };
    expect(audit.type).toBe("admin.event.appended");
    expect(audit.appendedSeq).toBe(seq);
    expect(audit.operator).toBe("jmbattista");
  });

  it("422s on a malformed event with the validator message", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    close = async () => { await app.close(); store.close(); };
    // slice.steward.attached requires a non-empty sessionId.
    const res = await app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer s3cret" },
      payload: adminBody({ type: "slice.steward.attached", sliceId: "s1" }),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatch(/sessionId/);
    // An out-of-taxonomy type is rejected too (the audit type can't be authored).
    const audit = await app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer s3cret" },
      payload: adminBody({ type: "admin.event.appended", appendedSeq: 1, operator: "x", note: "y" }),
    });
    expect(audit.statusCode).toBe(422);
    expect(store.count()).toBe(0);
  });

  it("folds identically to the same event posted via POST /events", async () => {
    // Via the admin break-glass endpoint.
    const admin = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    // Via the normal legate write path.
    const legate = await buildApp(undefined, {});
    close = async () => {
      await admin.app.close();
      admin.store.close();
      await legate.app.close();
      legate.store.close();
    };

    const adminRes = await admin.app.inject({
      method: "POST",
      url: "/admin/events",
      headers: { authorization: "Bearer s3cret" },
      payload: adminBody(),
    });
    expect(adminRes.statusCode).toBe(200);
    const legateRes = await legate.app.inject({
      method: "POST",
      url: "/events",
      payload: { source: "legate", profile: "march", ...stewardEvent },
    });
    expect(legateRes.statusCode).toBe(201);

    // The slice projection (envelope-independent) is identical — the corrective
    // event reduces by its own type, and the paired audit row is reducer-inert.
    const adminSlice = admin.store.projectionFor("march").slices["01-spawn-f5-s2-cut"];
    const legateSlice = legate.store.projectionFor("march").slices["01-spawn-f5-s2-cut"];
    expect(adminSlice).toEqual(legateSlice);
  });

  it("422s when profile/operator/note are missing", async () => {
    const { app, store } = await buildApp(undefined, { MARCH_HERALD_ADMIN_TOKEN: "s3cret" });
    close = async () => { await app.close(); store.close(); };
    for (const bad of [
      { event: stewardEvent, operator: "x", note: "y" }, // no profile
      { profile: "march", event: stewardEvent, note: "y" }, // no operator
      { profile: "march", event: stewardEvent, operator: "x" }, // no note
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/admin/events",
        headers: { authorization: "Bearer s3cret" },
        payload: bad,
      });
      expect(res.statusCode).toBe(422);
    }
    expect(store.count()).toBe(0);
  });
});
