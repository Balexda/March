/**
 * @l1 @deterministic @ci
 */
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { foldEvents, outstandingReviewCapHolds, REVIEW_ROUNDS_EXHAUSTED } from "../../herald/events.js";
import { reviewRoundKey } from "../../herald/review-rounds.js";
import type { ReviewHistoryEntry } from "../../herald/review-rounds.js";
import { ProfileClient } from "../../herald/profiles/client.js";
import { registerRoutes } from "../../herald/service/routes.js";
import { sqliteAvailable } from "../../herald/service/sqlite.js";
import { EventStore } from "../../herald/service/store.js";
import { emitLoopSpan } from "../../observability/loop-spans.js";
import { apply, assess, blockedReviewCapKeys } from "./handlers/babysit.js";
import { apply as applyDependencyMerge } from "./handlers/dependency-merge.js";
import { buildLoopServer } from "./http.js";
import { acknowledgeReviewCap, configureLoopRuntime } from "./runtime.js";
import { senseFromHerald } from "./state/sense.js";
import type { HandlerContext, LoopState } from "./state/types.js";
import type { LoopMeta } from "./meta.js";

vi.mock("../../observability/loop-spans.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../observability/loop-spans.js")>();
  return { ...actual, emitLoopSpan: vi.fn(actual.emitLoopSpan) };
});

// Produced by Herald's observer from recorded GitHub pages. See the fixture README.
const observation = JSON.parse(readFileSync(new URL(
  "../../../tests/fixtures/github-review-pages/pr-719-slice-pr-changed.json", import.meta.url,
), "utf8"));
const pr = observation.pr;
// `listDependabotPrs`'s `gh pr list` response, recorded. See the fixture README.
const dependabotPrs = JSON.parse(readFileSync(new URL(
  "../../../tests/fixtures/dependabot-pr-list/merged-prs.json", import.meta.url,
), "utf8"));
const sliceId = observation.sliceId as string;
const [changes, approval] = pr.review_history as [ReviewHistoryEntry, ReviewHistoryEntry];
const profile = "replay";
const target = { repository: pr.review_repository as string, prNumber: pr.number as number };
const row = { approval: false, changesRequested: false };
const capped = { byTaskType: { forge: { ...row, maxChangeRequestRounds: 1 } }, dependencyUpdates: { autoMerge: true } };
const uncapped = { byTaskType: { forge: row } };
const uncappedDependencies = { ...uncapped, dependencyUpdates: { autoMerge: true } };
const meta = { worker_group: "workers", repo: { path: "/repo" } } as LoopMeta;
const token = "test-token";
const headers = { authorization: "Bearer " + token };

it.skipIf(!sqliteAvailable)("replays capped and uncapped landings through failed writes, acknowledgment and re-arm", async () => {
  const store = new EventStore({ dbPath: ":memory:" });
  const herald = Fastify();
  await registerRoutes(herald, { store, env: { MARCH_LEGATE_OPERATOR_TOKEN: token } });
  const baseUrl = await herald.listen({ port: 0, host: "127.0.0.1" });
  const env = { MARCH_HERALD_URL: baseUrl, MARCH_LEGATE_OPERATOR_TOKEN: token };
  configureLoopRuntime({ profileClient: new ProfileClient({ env }), intervalSeconds: 30, env });
  let working: LoopState | undefined;
  const legate = buildLoopServer({
    env, startedAtMs: 0, acknowledgeReviewCap,
    getSnapshot: () => ({
      profiles: [profile], byProfile: { [profile]: { workingState: working?.raw, lastHeartbeat: null } },
      lastTickAtMs: 0, lastTickDurationMs: 0, lastHeartbeat: null,
    }),
  });
  const post = (payload: Record<string, unknown>, authorized = true) =>
    herald.inject({ method: "POST", url: "/events", payload: { profile, ...payload }, headers: authorized ? headers : {} });
  const transition = () => post({
    type: "slice.escalated", sliceId, reason: REVIEW_ROUNDS_EXHAUSTED, reviewCapPr: target,
  });
  const observe = (history: ReviewHistoryEntry[], over: Record<string, unknown> = {}) => store.append({
    ...observation, source: "herald", profile,
    pr: { ...pr, state: "OPEN", mergeable: "MERGEABLE", merge_state_status: "clean", review_history: history, ...over },
  });
  const stage = (value: string) =>
    store.append({ type: "slice.stage.changed", sliceId, source: "legate", profile, stage: value });
  const read = (sys = store.projectionFor(profile), raw?: LoopState["raw"]) =>
    senseFromHerald({
      meta, now: () => "2026-12-02T00:00:00Z",
      readSmithyStatus: async () => ({ records: [], graph: {} }),
    }, { consume: async () => sys }, raw);
  const decisions = async (expected: readonly string[]) => {
    const seq = store.lastSeq();
    const sys = store.projectionFor(profile);
    const replay = foldEvents(store.range(0, seq));
    const resumed = store.stateAtFor(profile, seq);
    working = await read(sys, working?.raw);
    working.mergePolicy = capped;
    for (const state of [working, await read(replay), await read(resumed)]) {
      state.mergePolicy = capped;
      expect(assess(state).map(({ kind }) => kind)).toEqual(expected);
      expect(state.perSlice[sliceId]?.reviewCap).toEqual(working.perSlice[sliceId]?.reviewCap);
    }
    return working;
  };
  const deps = { sendMessage: vi.fn(), requestJudgement: vi.fn() };
  const ctx = { ts: "2026-12-02T00:00:00Z" } as HandlerContext;
  const sameHeadApproval = { ...approval, commit_sha: changes.commit_sha };
  const earlierChanges = { ...changes, login: "another-reviewer", author_kind: "human" as const };
  const extraChanges = { ...earlierChanges, login: "third-reviewer" };
  const atClear = [changes, sameHeadApproval, earlierChanges, extraChanges];
  try {
    stage("pr-open");
    observe([changes, sameHeadApproval], { number: pr.number + 2 });
    await decisions([]); // The first observation already contains the same-head approval.

    observe([changes], { checks: "FAIL" });
    const exhausted = await decisions(["review-cap-hold"]);
    const failed = await apply(assess(exhausted), ctx, exhausted, {
      ...deps, recordReviewCapHold: vi.fn().mockRejectedValue(new Error("unavailable")),
    });
    expect(failed.failures).toHaveLength(1);
    expect(emitLoopSpan).toHaveBeenLastCalledWith(expect.objectContaining({
      traceKey: sliceId, root: false, error: true,
      attributes: { "march.reason": REVIEW_ROUNDS_EXHAUSTED, "march.outcome": "failed" },
    }));

    observe([changes, sameHeadApproval]);
    const approved = await decisions(["review-cap-hold"]);
    const baseline = await read();
    baseline.mergePolicy = uncapped;
    baseline.slices[sliceId].worker_session_id = "steward";
    baseline.sessions = [{ id: "steward", status: "idle", group: "workers" }];
    const legacy = await read(foldEvents(store.range(0, store.lastSeq()).map((event) => event.type === "slice.pr.changed"
      ? { ...event, pr: { ...(event.pr as object), review_history: undefined } }
      : event)));
    legacy.mergePolicy = uncapped;
    legacy.slices[sliceId].worker_session_id = "steward";
    legacy.sessions = baseline.sessions;
    const landing = (state: LoopState) => assess(state).map((decision) =>
      decision.kind === "pr-auto-merge" ? [decision.kind, decision.key] : [decision.kind]);
    expect(landing(baseline)).toEqual(landing(legacy));
    expect(assess(baseline).map(({ kind }) => kind)).toContain("pr-auto-merge");

    const mergePr = vi.fn().mockResolvedValue({ merged: true });
    // Merged recordings report UNKNOWN merge state; stand them in as open, mergeable
    // bumps, one sharing the held PR's number. `url` stays recorded, so the gate
    // matches on the repository-qualified key.
    const open = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
    const [sameNumber, other] = dependabotPrs;
    await applyDependencyMerge(ctx, approved, {
      mergePr, listDependencyPrs: async () => [
        { ...sameNumber, ...open, number: pr.number },
        { ...other, ...open, number: pr.number + 1 },
      ],
    });
    expect(mergePr).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prNumber: pr.number + 1 }));

    await apply(assess(approved), ctx, approved, {
      ...deps, recordReviewCapHold: async () => {
        expect((await transition()).statusCode).toBe(201);
        throw new Error("response lost");
      },
    });
    expect((await transition()).statusCode).toBe(409);
    const held = await decisions([]);
    const escalationSeq = held.perSlice[sliceId].reviewCap?.escalationSeq;
    expect(escalationSeq).toBe(store.lastSeq());
    held.mergePolicy = uncapped;
    expect(assess(held)).toEqual([]);
    store.writeSnapshot();

    const url = "/slices/" + sliceId + "/acknowledge-review-cap";
    const acknowledgment = { ...target, escalationSeq };
    const payload = { profile, ...acknowledgment };
    const ack = (body = payload) => legate.inject({ method: "POST", url, payload: body, headers });
    const direct = { ...payload, sliceId, type: "slice.review-cap.acknowledged", attribution: { operator: "tester" } };
    expect((await post(direct, false)).statusCode).toBe(401);
    expect((await ack({ ...payload, escalationSeq: 0 })).statusCode).toBe(400);
    expect((await ack({ ...payload, escalationSeq: 1 })).statusCode).toBe(409);
    observe([], { number: pr.number + 1 });
    const replacement = await decisions([]);
    expect(replacement.slices[sliceId].review_cap_hold).toBeUndefined();
    expect((await ack()).statusCode).toBe(409);
    observe(atClear, { checks: "FAIL" }); // First PR, now with existing CR on another head.
    await decisions([]);
    expect((await legate.inject({ method: "GET", url: "/escalations?profile=" + profile })).json().escalations)
      .toContainEqual(expect.objectContaining({ review_cap: expect.objectContaining(acknowledgment) }));

    store.append({ type: "slice.recovery.requested", sliceId, profile, source: "legate" });
    await decisions([]);
    store.append({ type: "slice.escalated", reason: "steward_stuck", sliceId, profile, source: "legate" });
    held.slices[sliceId].stage = "escalated";
    held.slices[sliceId].escalated_reason = "steward_stuck";
    const append = vi.spyOn(store, "append").mockImplementationOnce(() => { throw new Error("write failed"); });
    expect((await ack()).statusCode).toBe(502);
    append.mockRestore();
    expect((await decisions([])).perSlice[sliceId].reviewCap?.escalationSeq).toBe(escalationSeq);
    expect((await ack()).statusCode).toBe(200);
    expect((await ack()).statusCode).toBe(409);
    const independent = await decisions([]);
    expect(independent.slices[sliceId]).toMatchObject({ stage: "escalated", escalated_reason: "steward_stuck" });
    expect(independent.slices[sliceId].review_cap_hold).toBeUndefined();
    stage("pr-open");
    // The warm stage belongs to the handler, which records this independent transition.
    independent.slices[sliceId].stage = "pr-open";
    await decisions(["pr-snapshot"]);
    observe(atClear);
    const clear = await decisions(["pr-snapshot", "pr-auto-merge"]);
    expect(clear.perSlice[sliceId].reviewCap?.acknowledgedPeak).toBe(2);
    // The hold skipped babysit's awaiting-input latch, so workerless landing
    // still honors a current awaiting-input report.
    const asking = { ...clear, perSlice: { ...clear.perSlice, [sliceId]: {
      ...clear.perSlice[sliceId], stewardReport: { status: "awaiting_input", summary: "Which option?" },
    } } } as LoopState;
    expect(assess(asking).map(({ kind }) => kind)).not.toContain("pr-auto-merge");

    const nextChanges = { ...changes, review_id: approval.review_id + 1, commit_sha: approval.commit_sha, submitted_at: "2026-12-02T00:00:00Z" };
    observe([...atClear, nextChanges]);
    const rearmed = await decisions(["review-cap-hold"]);
    await apply(assess(rearmed), ctx, rearmed, {
      ...deps, recordReviewCapHold: async () => { expect((await transition()).statusCode).toBe(201); },
    });
    expect(emitLoopSpan).toHaveBeenLastCalledWith(expect.objectContaining({ root: false, error: false }));
    expect((await ack()).statusCode).toBe(409);
    await decisions([]);

    // A rung-3 tombstone drops the PR snapshot, and a fresh dispatch clears the
    // tombstone before the PR is observed again. The outstanding hold keeps the PR
    // blocked through both, for every profile and for the dependency merger.
    const capKey = reviewRoundKey(target.repository, target.prNumber);
    const holdSeq = store.projectionFor(profile).slices[sliceId].reviewCaps?.[capKey]?.escalationSeq;
    expect(holdSeq).toBeGreaterThan(escalationSeq!);
    const attemptMerge = async (blocked = blockedReviewCapKeys(
      { [profile]: store.projectionFor(profile) }, [{ profile, mergePolicy: uncappedDependencies }],
    )) => {
      const state = await read();
      state.mergePolicy = uncappedDependencies; // No cap in force: only the hold can block.
      state.blockedReviewCapPrs = blocked;
      const merge = vi.fn().mockResolvedValue({ merged: true });
      await applyDependencyMerge(ctx, state, {
        mergePr: merge,
        listDependencyPrs: async () => [{ ...dependabotPrs[0], mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", number: pr.number }],
      });
      return merge;
    };
    store.append({ type: "slice.recovery.requested", sliceId, profile, source: "legate", rung: 3 });
    const tombstone = store.projectionFor(profile).slices[sliceId];
    expect(tombstone.pr).toBeUndefined();
    expect(outstandingReviewCapHolds(tombstone)).toEqual([capKey]);
    expect(await attemptMerge()).not.toHaveBeenCalled();
    store.append({ type: "slice.dispatched", sliceId, profile, source: "legate" });
    const redispatched = store.projectionFor(profile).slices[sliceId];
    expect(redispatched.recovered).toBeUndefined();
    expect(redispatched.pr).toBeUndefined();
    expect(await attemptMerge(new Set())).toHaveBeenCalledOnce(); // Control: the hold is what blocks.
    expect(await attemptMerge()).not.toHaveBeenCalled();
    stage("pr-open");
    observe([...atClear, nextChanges]);
    expect((await read()).perSlice[sliceId].reviewCap?.escalationSeq).toBe(holdSeq);
    expect(await attemptMerge()).not.toHaveBeenCalled();
  } finally {
    await legate.close();
    await herald.close();
    store.close();
  }
});
