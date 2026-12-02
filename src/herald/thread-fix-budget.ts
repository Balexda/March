export interface ThreadFixPr {
  repository: string;
  number: number;
}

export interface ThreadFixAttribution {
  pr: ThreadFixPr;
  deliveryId: string;
  origin: "ordinary-review-response" | "policy-sweep";
  threads: {
    threadId: string;
    ordinal: number;
    reviewRound?: { reviewer: string; reviewedHead: string };
  }[];
}

export interface ThreadFixBudget {
  pr: ThreadFixPr;
  counts: Record<string, number>;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function repositoryName(value: unknown): value is string {
  return typeof value === "string" && /^[^/\s]+\/[^/\s]+$/.test(value);
}

export function validThreadFixPr(value: unknown): value is ThreadFixPr {
  const pr = value as Partial<ThreadFixPr> | undefined;
  return repositoryName(pr?.repository) && typeof pr?.number === "number" &&
    Number.isSafeInteger(pr.number) && pr.number > 0;
}

export function validThreadFixAttribution(value: unknown): value is ThreadFixAttribution {
  const fix = value as Partial<ThreadFixAttribution> | undefined;
  if (!validThreadFixPr(fix?.pr) || !nonempty(fix?.deliveryId) ||
      (fix.origin !== "ordinary-review-response" && fix.origin !== "policy-sweep") ||
      !Array.isArray(fix.threads) || fix.threads.length === 0) return false;
  const ids = new Set<string>();
  for (const thread of fix.threads) {
    if (!nonempty(thread?.threadId) || ids.has(thread.threadId) ||
        !Number.isSafeInteger(thread.ordinal) || thread.ordinal < 1) return false;
    if (thread.reviewRound !== undefined &&
        (!nonempty(thread.reviewRound?.reviewer) || !nonempty(thread.reviewRound?.reviewedHead))) return false;
    ids.add(thread.threadId);
  }
  return true;
}

export function threadFixPr(snapshot: unknown): ThreadFixPr | undefined {
  const pr = snapshot as { number?: unknown; review_repository?: unknown; url?: unknown } | undefined;
  const urlRepo = typeof pr?.url === "string" ? /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+(?:[/?#]|$)/.exec(pr.url)?.[1] : undefined;
  const number = typeof pr?.number === "string" && /^\d+$/.test(pr.number) ? Number(pr.number) : pr?.number;
  const identity = { repository: pr?.review_repository ?? urlRepo, number };
  if (validThreadFixPr(identity)) return { ...identity, repository: identity.repository.toLowerCase() };
}

export function sameThreadFixPr(a?: ThreadFixPr, b?: ThreadFixPr): boolean {
  return a !== undefined && b !== undefined &&
    a.number === b.number && a.repository.toLowerCase() === b.repository.toLowerCase();
}

export function threadFixCount(counts: Record<string, number> | undefined, threadId: string): number {
  return counts && Object.hasOwn(counts, threadId) ? counts[threadId]! : 0;
}

/** Call once per distinct delivery in the active budget. */
export function countThreadFix(counts: Record<string, number> | undefined, fix: ThreadFixAttribution): Record<string, number> {
  return {
    ...counts,
    ...Object.fromEntries(fix.threads.map(({ threadId }) => [threadId, threadFixCount(counts, threadId) + 1])),
  };
}
