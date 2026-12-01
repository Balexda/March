/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { foldEvents, reduce, emptySystemState, type HeraldEvent, type SystemState } from "./events.js";
import { getPrReviewRoundCounts, validReviewHistorySnapshot, type ReviewHistoryEntry } from "./review-rounds.js";
import { validateEvent } from "./service/routes.js";

const REPO = "acme/widgets";
let seq = 0;
let reviewId = 0;

function review(over: Partial<ReviewHistoryEntry>): ReviewHistoryEntry {
  reviewId += 1;
  return {
    login: "alice",
    author_kind: "human",
    commit_sha: "aaaa",
    state: "CHANGES_REQUESTED",
    submitted_at: `2026-11-30T00:00:${String(reviewId).padStart(2, "0")}Z`,
    review_id: reviewId,
    ...over,
  };
}

function prEvent(pr: Record<string, unknown>, sliceId = "s1"): HeraldEvent {
  seq += 1;
  return {
    seq, id: `e${seq}`, ts: "2026-11-30T00:00:00Z", source: "herald", profile: "p",
    type: "slice.pr.changed", sliceId, pr,
  } as HeraldEvent;
}

function observed(history: ReviewHistoryEntry[], over: Record<string, unknown> = {}, sliceId = "s1"): HeraldEvent {
  return prEvent({
    number: 7, state: "OPEN", reviews_complete: true,
    review_history: history, review_repository: REPO, review_bot_approvers: [], ...over,
  }, sliceId);
}

/** Live, cold-replay and resumed-replay folds must agree (SC-001). */
function foldAllWays(events: HeraldEvent[]): SystemState {
  const live = emptySystemState();
  for (const event of events) reduce(live, event);
  const cold = foldEvents(events);
  const results = [cold];
  for (let cut = 1; cut < events.length; cut++) {
    const saved = JSON.parse(JSON.stringify(foldEvents(events.slice(0, cut)))) as SystemState;
    results.push(foldEvents(events.slice(cut), saved));
  }
  for (const result of results) expect(result.prReviewRounds).toEqual(live.prReviewRounds);
  return live;
}

const counts = (state: SystemState, number = 7, repo = REPO) =>
  getPrReviewRoundCounts(state.prReviewRounds, repo, number);

describe("review round fold", () => {
  it("AS 1.1: recovers cross-head rounds from one complete observation after a gap", () => {
    const state = foldAllWays([
      prEvent({ number: 7, state: "OPEN" }),
      observed([
        review({ commit_sha: "aaaa", state: "CHANGES_REQUESTED" }),
        review({ commit_sha: "bbbb", state: "APPROVED" }),
      ]),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 2, changeRequestRounds: 1, peakChangeRequestRounds: 1 });
  });

  it("AS 1.2: a repeated change request adds no round and a later approval clears it but keeps the peak", () => {
    const first = review({ state: "CHANGES_REQUESTED" });
    const repeat = review({ state: "CHANGES_REQUESTED" });
    const approve = review({ state: "APPROVED" });
    const state = foldAllWays([
      observed([first]),
      observed([first, repeat]),
      observed([first, repeat, approve]),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 0, peakChangeRequestRounds: 1 });
  });

  it("AS 1.3: a change request superseded before observation never raises the peak", () => {
    const state = foldAllWays([
      observed([review({ state: "CHANGES_REQUESTED" }), review({ state: "APPROVED" })]),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 0, peakChangeRequestRounds: 0 });
  });

  it("AS 1.4: counts each eligible reviewer and skips ineligible bots", () => {
    const state = foldAllWays([
      observed([
        review({ login: "alice", state: "CHANGES_REQUESTED" }),
        review({ login: "bob", state: "APPROVED" }),
        review({ login: "randombot", author_kind: "bot", state: "CHANGES_REQUESTED" }),
      ]),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 2, changeRequestRounds: 1, peakChangeRequestRounds: 1 });
  });

  it("AS 1.5: legacy, failed, skipped and incomplete observations preserve rounds; PRs stay isolated", () => {
    const cr = review({ state: "CHANGES_REQUESTED" });
    const state = foldAllWays([
      prEvent({ number: 7, state: "OPEN" }),
      observed([cr]),
      observed([cr]),
      prEvent({ number: 7, state: "OPEN", error: "boom" }),
      observed([], { reviews_complete: false }),
      observed([], { skipped: true }),
      prEvent({ number: 7, state: "OPEN", reviews_complete: true }),
      observed([review({ login: "carol", state: "APPROVED" })], { number: 8 }, "s2"),
      prEvent({ number: 9, state: "OPEN" }, "s3"),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 1, peakChangeRequestRounds: 1 });
    expect(counts(state, 8)).toEqual({ reviewRounds: 1, changeRequestRounds: 0, peakChangeRequestRounds: 0 });
    expect(counts(state, 9)).toEqual({ reviewRounds: 0, changeRequestRounds: 0, peakChangeRequestRounds: 0 });
  });

  it("keeps the newer verdict against a delayed older one and ignores a missing head", () => {
    const older = review({ state: "CHANGES_REQUESTED" });
    const newer = review({ state: "APPROVED" });
    const state = foldAllWays([
      observed([newer]),
      observed([older, review({ login: "dave", commit_sha: null })]),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 0, peakChangeRequestRounds: 0 });
  });

  it("breaks equal submission times by review id and lets a dismissal replace the same review", () => {
    const at = "2026-11-30T01:00:00Z";
    const low = review({ state: "APPROVED", submitted_at: at, review_id: 900 });
    const high = review({ state: "CHANGES_REQUESTED", submitted_at: at, review_id: 901 });
    const state = foldAllWays([observed([high]), observed([low, high])]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 1, peakChangeRequestRounds: 1 });

    const dismissed = foldAllWays([observed([high]), observed([{ ...high, state: "DISMISSED" }])]);
    expect(counts(dismissed)).toEqual({ reviewRounds: 1, changeRequestRounds: 0, peakChangeRequestRounds: 1 });
  });

  it("replays from the recorded allowlist, so a later profile edit changes only later observations", () => {
    const bot = review({ login: "coderabbitai[bot]", author_kind: "bot", state: "CHANGES_REQUESTED" });
    const events = [
      observed([bot], { review_bot_approvers: ["coderabbitai"] }),
      observed([bot], { review_bot_approvers: [] }),
    ];
    const state = foldAllWays(events);
    expect(counts(state)).toEqual({ reviewRounds: 0, changeRequestRounds: 0, peakChangeRequestRounds: 1 });
    expect(counts(foldEvents(events.slice(0, 1)))).toEqual({ reviewRounds: 1, changeRequestRounds: 1, peakChangeRequestRounds: 1 });
  });

  it("retains the projection when the PR merges", () => {
    const state = foldAllWays([
      observed([review({ state: "CHANGES_REQUESTED" })]),
      prEvent({ number: 7, state: "MERGED" }),
    ]);
    expect(counts(state)).toEqual({ reviewRounds: 1, changeRequestRounds: 1, peakChangeRequestRounds: 1 });
  });
});

describe("review history validation", () => {
  it("accepts legacy snapshots and rejects malformed history", () => {
    expect(validReviewHistorySnapshot({ number: 7 })).toBe(true);
    expect(validReviewHistorySnapshot({ review_history: [review({})], review_repository: REPO })).toBe(true);
    expect(validReviewHistorySnapshot({ review_history: [{ login: "x" }] })).toBe(false);
    expect(validReviewHistorySnapshot({ review_repository: "no-slash" })).toBe(false);
    expect(validReviewHistorySnapshot({ review_bot_approvers: [""] })).toBe(false);
  });

  it("POST /events validation rejects a malformed history", () => {
    expect(validateEvent({ type: "slice.pr.changed", sliceId: "s1", pr: { number: 7 } }).ok).toBe(true);
    expect(validateEvent({ type: "slice.pr.changed", sliceId: "s1", pr: { review_history: "nope" } }).ok).toBe(false);
  });
});
