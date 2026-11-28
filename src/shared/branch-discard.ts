import { MAX_EVIDENCE_COMMITS } from "../hatchery/launch-failure.js";

/**
 * What deleting a local branch would discard, and whether a confirmed discard
 * still matches it (launch-failure recovery step 3). One module so the rule
 * that reads the loss and the rule that decides a refusal are the same in every
 * process that deletes branches: Hatchery's collision evidence, the legate's
 * requeue / recovery checks, and Brood's guarded teardown.
 *
 * The git reads are written once, as a {@link GitWalk} (a generator that yields
 * git argv and receives each result). {@link walkSync} and {@link walkAsync}
 * drive the same walk over a blocking or an abortable git, so the sync callers
 * (Hatchery, the legate) and the async one (Brood) cannot drift apart.
 */

/** A full commit id: 40 hex characters (SHA-1) or 64 (SHA-256 repositories). */
export const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** One git invocation's exit code and stdout. A non-zero exit is data. */
export interface GitResult {
  readonly code: number;
  readonly stdout: string;
}

/** A git read sequence: yields argv, receives that call's {@link GitResult}. */
export type GitWalk<T> = Generator<readonly string[], T, GitResult>;

/** Run `walk` against a blocking git. */
export function walkSync<T>(walk: GitWalk<T>, git: (args: readonly string[]) => GitResult): T {
  let step = walk.next();
  while (!step.done) step = walk.next(git(step.value));
  return step.value;
}

/** Run `walk` against an async (e.g. abortable) git. A thrown git error propagates. */
export async function walkAsync<T>(
  walk: GitWalk<T>,
  git: (args: readonly string[]) => Promise<GitResult>,
): Promise<T> {
  let step = walk.next();
  while (!step.done) step = walk.next(await git(step.value));
  return step.value;
}

/** Best-effort unpushed-commit evidence (each field is dropped on a failed read). */
export interface UnpushedEvidence {
  commits?: string[];
  commitCount?: number;
  touchedFileCount?: number;
}

/**
 * The commits reachable from `rev` that exist nowhere else: not on any remote
 * ref and not on the local default branch (`origin/HEAD`'s target, else
 * `main`). These are what deleting the branch would discard.
 */
export function* unpushedEvidenceWalk(rev: string): GitWalk<UnpushedEvidence> {
  const exclude = ["--not", "--remotes"];
  const head = yield ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
  const base = (head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "") || "main";
  if ((yield ["show-ref", "--verify", "--quiet", "refs/heads/" + base]).code === 0) {
    exclude.push("refs/heads/" + base);
  }
  const range = [rev, ...exclude];
  const out: UnpushedEvidence = {};
  // One rev-list gives both the count and the list, so they describe the same
  // remote-ref state; two reads could disagree if a remote ref moved between them.
  const list = yield ["rev-list", ...range];
  if (list.code === 0) {
    const lines = list.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (lines.every((s) => FULL_COMMIT_ID.test(s))) {
      out.commitCount = lines.length;
      out.commits = lines.slice(0, MAX_EVIDENCE_COMMITS);
    }
  }
  const files = yield ["log", "--format=", "--name-only", ...range];
  if (files.code === 0) {
    out.touchedFileCount = new Set(files.stdout.split("\n").map((s) => s.trim()).filter(Boolean)).size;
  }
  return out;
}

/** What deleting a local branch would lose ({@link branchLossWalk}). */
export interface BranchLoss {
  /** The branch exists locally. False = nothing to delete, nothing lost. */
  readonly exists: boolean;
  /**
   * The branch tip the walk read. Every count below is relative to this commit,
   * and a compare-and-delete against it fails if the branch moved afterwards.
   */
  readonly head?: string;
  /** Unpushed commits on it (0 when absent or fully pushed / merged). */
  readonly commitCount: number;
  /** First {@link MAX_EVIDENCE_COMMITS} of them, newest first. */
  readonly commits: readonly string[];
  readonly touchedFileCount?: number;
}

/**
 * Read what deleting `branch` would discard, with the {@link unpushedEvidenceWalk}
 * rule. The tip is read once and every later read is relative to that SHA, not
 * to the moving ref, and the unpushed count and list come from one `rev-list`,
 * so they agree. What is pinned is the tip, not the remote refs: a remote ref
 * that moves or is pruned after this read can change what counts as unpushed,
 * and a compare-and-delete against the tip does not see that. The window is the
 * time between this read and the delete. Returns undefined when git cannot
 * answer; a caller must then not delete.
 */
export function* branchLossWalk(branch: string): GitWalk<BranchLoss | undefined> {
  const tip = yield ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch];
  if (tip.code === 1 && tip.stdout.trim() === "") return { exists: false, commitCount: 0, commits: [] };
  const head = tip.stdout.trim();
  if (tip.code !== 0 || !FULL_COMMIT_ID.test(head)) return undefined;
  const ev = yield* unpushedEvidenceWalk(head);
  if (typeof ev.commitCount !== "number" || !ev.commits || ev.commits.length > ev.commitCount) return undefined;
  if (ev.commitCount > 0 && ev.commits.length === 0) return undefined;
  return {
    exists: true,
    head,
    commitCount: ev.commitCount,
    commits: ev.commits,
    ...(typeof ev.touchedFileCount === "number" ? { touchedFileCount: ev.touchedFileCount } : {}),
  };
}

/**
 * The discard set an operator confirmed: the branch, the newest unpushed
 * commit they agreed to lose (`null` = "nothing unpushed"), and optionally how
 * many unpushed commits that was. With `commitCount`, the check also refuses
 * when the same head now carries more unpushed commits (a remote ref that
 * covered a parent moved or was pruned). Without it, only the head is bounded.
 */
export interface ExpectDiscard {
  readonly branch: string;
  readonly headSha: string | null;
  readonly commitCount?: number;
}

/** Copy only the wire fields of a confirmed discard (drops unknown keys). */
export function toExpectDiscard(e: ExpectDiscard): ExpectDiscard {
  return {
    branch: e.branch,
    headSha: e.headSha,
    ...(typeof e.commitCount === "number" ? { commitCount: e.commitCount } : {}),
  };
}

/** Wire validation shared by Herald's event validator and Brood's teardown route. */
export function isExpectDiscard(value: unknown): value is ExpectDiscard {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return typeof e.branch === "string" && e.branch.length > 0 && e.branch.length <= 256 &&
    (e.headSha === null || (typeof e.headSha === "string" && /^[0-9a-f]{7,64}$/i.test(e.headSha))) &&
    (e.commitCount === undefined ||
      (typeof e.commitCount === "number" && Number.isInteger(e.commitCount) && e.commitCount >= 0 && e.commitCount <= 1_000_000)) &&
    Object.keys(e).every((k) => k === "branch" || k === "headSha" || k === "commitCount");
}

/** Why a confirmed discard was refused. Low-cardinality: used as a span attribute. */
export type DiscardRefusal = "discard_moved" | "unverified";

/** The outcome of checking a confirmed discard against git. */
export type DiscardCheck =
  | { readonly ok: true }
  | {
    readonly ok: false;
    /** True: the discard set no longer matches. False: git could not answer. */
    readonly refuse: true;
    readonly refusal: "discard_moved";
    readonly reason: string;
    readonly loss?: BranchLoss;
    readonly branch: string;
  }
  | { readonly ok: false; readonly refuse: false; readonly refusal: "unverified"; readonly detail: string };

/** Does the unpushed head git reports match the SHA the operator confirmed? */
function sameSha(actual: string, confirmed: string): boolean {
  const a = actual.toLowerCase();
  const c = confirmed.toLowerCase();
  return a === c || (c.length >= 7 && a.startsWith(c));
}

/**
 * Check a confirmed discard against what deleting `branch` would lose NOW.
 * Passes when the branch is gone, holds no unpushed commits, or its unpushed
 * head is `headSha` with no more unpushed commits than `commitCount` (when
 * given). Refuses when the confirmation names a different branch, when git
 * cannot answer, when the head differs (even if fewer commits remain, e.g. after
 * a reset), when `headSha` is null and anything is unpushed, or when the same
 * head now carries more unpushed commits than were confirmed.
 */
export function checkConfirmedDiscard(
  expect: ExpectDiscard,
  branch: string,
  loss: BranchLoss | undefined,
): DiscardCheck {
  if (expect.branch !== branch) {
    return {
      ok: false, refuse: true, refusal: "discard_moved", branch,
      reason: `the confirmed branch ${expect.branch} is not the session's branch ${branch}`,
    };
  }
  if (!loss) {
    return { ok: false, refuse: false, refusal: "unverified", detail: `could not read what deleting ${branch} would lose` };
  }
  if (!loss.exists || loss.commitCount === 0) return { ok: true };
  // With unpushed commits the tip itself is unpushed, so it is the newest one.
  const head = loss.head ?? loss.commits[0];
  const sameHead = expect.headSha !== null && !!head && sameSha(head, expect.headSha);
  const withinCount = typeof expect.commitCount !== "number" || loss.commitCount <= expect.commitCount;
  if (sameHead && withinCount) return { ok: true };
  const what = loss.commitCount + " unpushed commit" + (loss.commitCount === 1 ? "" : "s")
    + (head ? " (head " + head.slice(0, 8) + ")" : "");
  return {
    ok: false,
    refuse: true,
    refusal: "discard_moved",
    branch,
    loss,
    reason: expect.headSha === null
      ? `branch ${branch} holds ${what}; the discard was confirmed as nothing`
      : sameHead
        ? `branch ${branch} holds ${what}, more than the ${expect.commitCount} confirmed`
        : `branch ${branch} moved since it was confirmed: it now holds ${what}, not head ${expect.headSha.slice(0, 8)}`,
  };
}
