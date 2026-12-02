import { randomUUID } from "node:crypto";
import type { HandledFeedback } from "../../../herald/events.js";
import { eligibleReviewer, normalizeBotLogin } from "../../../herald/profiles/merge-policy.js";
import { completeReviewHistory } from "../../../herald/review-rounds.js";
import { countThreadFix, sameThreadFixPr, threadFixCount, threadFixPr } from "../../../herald/thread-fix-budget.js";

export function inlineFixFeedback(
  slice: any, pr: unknown, threads: readonly { id: string | number; source_review_id?: number }[],
  commentIds: string[], dispatchKey: string,
): HandledFeedback {
  const identity = threadFixPr(pr);
  if (!identity) throw new Error("observed PR is missing its repository identity");

  const prior = slice.review_fix_pr;
  const counts = prior && !sameThreadFixPr(prior, identity) ? undefined : slice.review_fix_rounds;
  const evidence = completeReviewHistory(pr);
  const excluded = new Set(evidence?.excludedLogins.map(normalizeBotLogin));
  const reviews = new Map(evidence?.history.map((review) => [review.review_id, review]));
  const distinctThreads = new Map(threads.map((thread) => [String(thread.id), thread]));
  const fix = {
    pr: identity,
    deliveryId: randomUUID(),
    origin: "ordinary-review-response" as const,
    threads: [...distinctThreads].map(([threadId, thread]) => {
      const review = thread.source_review_id === undefined ? undefined : reviews.get(thread.source_review_id);
      const reviewer = review && normalizeBotLogin(review.login);
      const reviewedHead = review?.commit_sha?.trim().toLowerCase();
      const reviewRound = evidence && review && reviewer && reviewedHead && review.state !== "DISMISSED" &&
        !excluded.has(reviewer) && eligibleReviewer(evidence, review, null)
        ? { reviewer, reviewedHead }
        : undefined;
      return { threadId, ordinal: threadFixCount(counts, threadId) + 1, ...(reviewRound && { reviewRound }) };
    }),
  };
  slice.review_fix_pr = identity;
  slice.review_fix_rounds = countThreadFix(counts, fix);
  const headSha = (pr as { head_sha?: unknown })?.head_sha;
  return { kind: "inline", commentIds, dispatchKey, ...(typeof headSha === "string" && { headSha }), threadFix: fix };
}
