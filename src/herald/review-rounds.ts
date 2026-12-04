import { eligibleReviewer, normalizeBotLogin } from "./profiles/merge-policy.js";

export interface ReviewHistoryEntry {
  login: string;
  author_kind: "human" | "bot";
  commit_sha: string | null;
  state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";
  submitted_at: string;
  review_id: number;
}

export interface ReviewRoundCounts {
  reviewRounds: number;
  changeRequestRounds: number;
  peakChangeRequestRounds: number;
}

export interface PrReviewRounds extends ReviewRoundCounts {
  verdicts: Record<string, ReviewHistoryEntry>;
}

interface ReviewHistorySnapshot {
  review_history?: unknown;
  review_repository?: unknown;
  review_bot_approvers?: unknown;
  review_excluded_logins?: unknown;
  reviews_complete?: unknown;
  skipped?: unknown;
}

export function isReviewSubmissionTime(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value));
}

function isHistoryEntry(value: unknown): value is ReviewHistoryEntry {
  const review = value as Partial<ReviewHistoryEntry> | null | undefined;
  return typeof review?.login === "string" && review.login.trim().length > 0 &&
    (review.author_kind === "human" || review.author_kind === "bot") &&
    (review.commit_sha === null || typeof review.commit_sha === "string") &&
    (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED" || review.state === "DISMISSED") &&
    isReviewSubmissionTime(review.submitted_at) &&
    typeof review.review_id === "number" && Number.isSafeInteger(review.review_id) && review.review_id > 0;
}

function isLoginList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((login) => typeof login === "string" && login.trim().length > 0);
}

export function validReviewHistorySnapshot(pr: unknown): boolean {
  const snapshot = pr as ReviewHistorySnapshot | null | undefined;
  return (snapshot?.review_history === undefined ||
      (Array.isArray(snapshot.review_history) && snapshot.review_history.every(isHistoryEntry))) &&
    (snapshot?.review_repository === undefined ||
      (typeof snapshot.review_repository === "string" && /^[^/\s]+\/[^/\s]+$/.test(snapshot.review_repository))) &&
    (snapshot?.review_bot_approvers === undefined || isLoginList(snapshot.review_bot_approvers)) &&
    (snapshot?.review_excluded_logins === undefined || isLoginList(snapshot.review_excluded_logins)) &&
    // Review-cap matching reads the repository from the PR url.
    ((snapshot as { url?: unknown } | null | undefined)?.url === undefined ||
      typeof (snapshot as { url?: unknown }).url === "string");
}

export function reviewRoundKey(repository: string, number: number): string {
  return JSON.stringify([repository.toLowerCase(), number]);
}

export function getPrReviewRoundCounts(
  rounds: Record<string, PrReviewRounds> | undefined,
  repository: string,
  number: number,
): ReviewRoundCounts {
  const projection = rounds?.[reviewRoundKey(repository, number)];
  return {
    reviewRounds: projection?.reviewRounds ?? 0,
    changeRequestRounds: projection?.changeRequestRounds ?? 0,
    peakChangeRequestRounds: projection?.peakChangeRequestRounds ?? 0,
  };
}

export function completeReviewHistory(pr: unknown) {
  const snapshot = pr as ReviewHistorySnapshot | null | undefined;
  if (snapshot?.reviews_complete !== true || snapshot.skipped ||
      typeof snapshot.review_repository !== "string" || !Array.isArray(snapshot.review_history) ||
      !Array.isArray(snapshot.review_bot_approvers) || !Array.isArray(snapshot.review_excluded_logins) ||
      !validReviewHistorySnapshot(pr)) return undefined;
  return {
    repository: snapshot.review_repository,
    history: snapshot.review_history as ReviewHistoryEntry[],
    botApprovers: snapshot.review_bot_approvers as string[],
    excludedLogins: snapshot.review_excluded_logins as string[],
  };
}

function supersedes(next: ReviewHistoryEntry, prior: ReviewHistoryEntry): boolean {
  const order = Date.parse(next.submitted_at) - Date.parse(prior.submitted_at) || next.review_id - prior.review_id;
  // GitHub can dismiss an existing review without changing its submission order.
  return order > 0 || (order === 0 && next.state === "DISMISSED" && prior.state !== "DISMISSED");
}

export function applyReviewHistory(
  prior: PrReviewRounds | undefined,
  history: readonly ReviewHistoryEntry[],
  botApprovers: readonly string[],
  excludedLogins: readonly string[],
): PrReviewRounds {
  // March's own logins as the observer recorded them, so replay never reads the environment.
  const excluded = new Set(excludedLogins.map(normalizeBotLogin));
  const verdicts = { ...prior?.verdicts };
  for (const review of history) {
    const head = review.commit_sha?.trim().toLowerCase();
    const login = normalizeBotLogin(review.login);
    if (!head || excluded.has(login)) continue;
    const key = JSON.stringify([login, review.author_kind, head]);
    if (!verdicts[key] || supersedes(review, verdicts[key])) {
      verdicts[key] = { ...review, login, commit_sha: head };
    }
  }
  let reviewRounds = 0;
  let changeRequestRounds = 0;
  for (const review of Object.values(verdicts)) {
    if (excluded.has(review.login) || !eligibleReviewer({ botApprovers }, review, null)) continue;
    reviewRounds++;
    if (review.state === "CHANGES_REQUESTED") changeRequestRounds++;
  }
  return {
    verdicts,
    reviewRounds,
    changeRequestRounds,
    peakChangeRequestRounds: Math.max(prior?.peakChangeRequestRounds ?? 0, changeRequestRounds),
  };
}
