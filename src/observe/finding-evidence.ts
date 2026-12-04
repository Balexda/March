import { isReviewSubmissionTime } from "../herald/review-rounds.js";
import { normalizeBotLogin } from "../herald/profiles/merge-policy.js";
import { isBotActor } from "./coderabbit-review.js";
import { observeReviewThreadOpening } from "./finding-severity.js";

interface OpeningComment {
  author?: { login?: string; __typename?: string } | null;
  body?: unknown;
  createdAt?: string;
  originalCommit?: { oid?: string } | null;
  replyTo?: { id: string } | null;
}

interface Review {
  author?: { login?: string; __typename?: string } | null;
  commit?: { oid?: string } | null;
  submittedAt?: string;
  state?: string;
}

interface Thread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  comments?: { nodes?: OpeningComment[] };
}

export interface FindingEvidence {
  complete: boolean;
  threads: ReturnType<typeof observeFinding>[];
}

function sha(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : null;
}

function originApproval(opening: OpeningComment | undefined, origin: string | null, reviews: readonly Review[] | undefined) {
  if (!origin || !isReviewSubmissionTime(opening?.createdAt) || !reviews) return null;
  const raisedAt = Date.parse(opening.createdAt);
  const latest = new Map<string, { time: number; approved: boolean | null }>();
  for (const review of reviews) {
    if (!review) return null;
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    const commit = sha(review.commit?.oid);
    if (commit && commit !== origin) continue;
    const time = isReviewSubmissionTime(review.submittedAt) ? Date.parse(review.submittedAt) : NaN;
    if (time >= raisedAt) continue;
    const actor = review.author?.login;
    const login = typeof actor === "string" ? actor.trim().toLowerCase() : "";
    if (!commit || !Number.isFinite(time) || !login) return null;
    // A dismissal's timestamp and original verdict are not present in the review history.
    const approved = review.state === "APPROVED" ? true : review.state === "CHANGES_REQUESTED" ? false : null;
    const key = isBotActor({ login, __typename: review.author?.__typename }) ? `bot:${normalizeBotLogin(login)}` : `user:${login}`;
    const previous = latest.get(key);
    if (!previous || time > previous.time) latest.set(key, { time, approved });
    else if (time === previous.time && previous.approved !== approved) latest.set(key, { time, approved: null });
  }
  const standings = [...latest.values()];
  if (standings.some((verdict) => verdict.approved === true)) return true;
  return standings.some((verdict) => verdict.approved === null) ? null : false;
}

function observeFinding(thread: Thread, reviews: readonly Review[] | undefined) {
  const first = thread.comments?.nodes?.[0];
  const opening = first?.replyTo ? undefined : first;
  const { classification, severity } = observeReviewThreadOpening(opening ? [opening] : []);
  const origin = sha(opening?.originalCommit?.oid);
  const actor = opening?.author?.login;
  return {
    thread_id: thread.id,
    reviewer: typeof actor === "string" && actor.trim() ? actor : null,
    classification,
    ...(classification === "bot" ? { severity } : {}),
    origin_sha: origin,
    raised_on_approved_head: originApproval(opening, origin, reviews),
    resolved: thread.isResolved,
    outdated: thread.isOutdated,
  };
}

function usableThread(value: unknown): value is Thread {
  const thread = value as Partial<Thread> | null | undefined;
  return typeof thread?.id === "string" && thread.id.trim().length > 0 &&
    typeof thread.isResolved === "boolean" && typeof thread.isOutdated === "boolean";
}

export function observeFindings(
  nodes: readonly unknown[], complete: boolean, total: unknown, reviews: readonly Review[] | undefined,
): FindingEvidence {
  const unique = new Map<string, ReturnType<typeof observeFinding>>();
  for (const node of nodes) {
    if (!usableThread(node)) {
      complete = false;
      continue;
    }
    const finding = observeFinding(node, reviews);
    const previous = unique.get(node.id);
    if (!previous) unique.set(node.id, finding);
    else if (JSON.stringify(previous) !== JSON.stringify(finding)) complete = false;
  }
  return {
    complete: complete && unique.size === total,
    threads: [...unique.values()].sort((a, b) => a.thread_id < b.thread_id ? -1 : a.thread_id > b.thread_id ? 1 : 0),
  };
}
