/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import {
  branchLossWalk,
  checkConfirmedDiscard,
  isExpectDiscard,
  walkAsync,
  walkSync,
  type BranchLoss,
  type GitResult,
} from "./branch-discard.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const loss = (over: Partial<BranchLoss> = {}): BranchLoss => ({
  exists: true, head: HEAD, commitCount: 1, commits: [HEAD], ...over,
});

describe("checkConfirmedDiscard", () => {
  const expect_ = (headSha: string | null, branch = "feature/x") => ({ branch, headSha });

  it("passes when the unpushed head is the confirmed one (full or >=7-char prefix)", () => {
    expect(checkConfirmedDiscard(expect_(HEAD), "feature/x", loss())).toEqual({ ok: true });
    expect(checkConfirmedDiscard(expect_(HEAD.slice(0, 7).toUpperCase()), "feature/x", loss())).toEqual({ ok: true });
  });

  it("passes when there is less to lose than confirmed: nothing unpushed, or no branch", () => {
    expect(checkConfirmedDiscard(expect_(HEAD), "feature/x", loss({ commitCount: 0, commits: [] }))).toEqual({ ok: true });
    expect(checkConfirmedDiscard(expect_(null), "feature/x", { exists: false, commitCount: 0, commits: [] }))
      .toEqual({ ok: true });
  });

  it("refuses a different branch as discard_moved", () => {
    expect(checkConfirmedDiscard(expect_(HEAD, "feature/y"), "feature/x", loss()))
      .toMatchObject({ ok: false, refuse: true, refusal: "discard_moved", branch: "feature/x" });
  });

  it("refuses when git cannot answer as unverified", () => {
    expect(checkConfirmedDiscard(expect_(HEAD), "feature/x", undefined))
      .toMatchObject({ ok: false, refuse: false, refusal: "unverified" });
  });

  it("refuses a head that moved past the confirmation, and any unpushed commit confirmed as none", () => {
    const moved = checkConfirmedDiscard(expect_(OTHER), "feature/x", loss({ commitCount: 2, commits: [HEAD, OTHER] }));
    expect(moved).toMatchObject({ ok: false, refuse: true, refusal: "discard_moved" });
    expect(!moved.ok && moved.refuse && moved.reason).toContain("2 unpushed commits");
    expect(checkConfirmedDiscard(expect_(null), "feature/x", loss()))
      .toMatchObject({ ok: false, refuse: true, refusal: "discard_moved" });
  });

  it("with commitCount, refuses the same head carrying more unpushed commits than confirmed", () => {
    // A remote ref that covered a parent was pruned: same tip, bigger loss.
    const grown = checkConfirmedDiscard({ branch: "feature/x", headSha: HEAD, commitCount: 1 }, "feature/x",
      loss({ commitCount: 3, commits: [HEAD, OTHER, "c".repeat(40)] }));
    expect(grown).toMatchObject({ ok: false, refuse: true, refusal: "discard_moved" });
    expect(!grown.ok && grown.refuse && grown.reason).toContain("more than the 1 confirmed");
    expect(checkConfirmedDiscard({ branch: "feature/x", headSha: HEAD, commitCount: 3 }, "feature/x",
      loss({ commitCount: 2, commits: [HEAD, OTHER] }))).toEqual({ ok: true });
    expect(checkConfirmedDiscard({ branch: "feature/x", headSha: HEAD, commitCount: 2 }, "feature/x",
      loss({ commitCount: 2, commits: [HEAD, OTHER] }))).toEqual({ ok: true });
  });

  it("refuses a different head even when fewer commits remain (a reset)", () => {
    expect(checkConfirmedDiscard({ branch: "feature/x", headSha: OTHER, commitCount: 2 }, "feature/x", loss()))
      .toMatchObject({ ok: false, refuse: true, refusal: "discard_moved" });
  });

  it("does not accept a prefix shorter than 7 characters", () => {
    // The wire validator already rejects these; the decision must not rely on it.
    expect(checkConfirmedDiscard(expect_(HEAD.slice(0, 6)), "feature/x", loss()))
      .toMatchObject({ ok: false, refusal: "discard_moved" });
  });

  it("uses the branch tip as the unpushed head, not rev-list order", () => {
    expect(checkConfirmedDiscard(expect_(HEAD), "feature/x", loss({ commits: [OTHER, HEAD], commitCount: 2 })))
      .toEqual({ ok: true });
  });
});

describe("isExpectDiscard", () => {
  it.each([
    [{ branch: "feature/x", headSha: null }, true],
    [{ branch: "feature/x", headSha: "abcdef0" }, true],
    [{ branch: "feature/x", headSha: "A".repeat(64) }, true],
    [{ branch: "", headSha: null }, false],
    [{ branch: "x".repeat(257), headSha: null }, false],
    [{ branch: "feature/x", headSha: "abcdef" }, false],
    [{ branch: "feature/x", headSha: "z".repeat(40) }, false],
    [{ branch: "feature/x" }, false],
    [{ branch: "feature/x", headSha: null, extra: 1 }, false],
    [{ branch: "feature/x", headSha: "abcdef0", commitCount: 2 }, true],
    [{ branch: "feature/x", headSha: "abcdef0", commitCount: 0 }, true],
    [{ branch: "feature/x", headSha: "abcdef0", commitCount: -1 }, false],
    [{ branch: "feature/x", headSha: "abcdef0", commitCount: 1.5 }, false],
    [{ branch: "feature/x", headSha: "abcdef0", commitCount: "2" }, false],
    [[], false],
    [null, false],
    ["feature/x", false],
  ])("%j → %s", (value, ok) => {
    expect(isExpectDiscard(value)).toBe(ok);
  });
});

describe("branchLossWalk", () => {
  /** A fake git keyed by the first argv word. */
  function fakeGit(map: Record<string, GitResult>, seen: string[][] = []) {
    return (args: readonly string[]): GitResult => {
      seen.push([...args]);
      const key = args[0]!;
      return map[key] ?? { code: 0, stdout: "" };
    };
  }

  it("reads one snapshot relative to the tip SHA it read", async () => {
    const seen: string[][] = [];
    const git = fakeGit({
      "rev-parse": { code: 0, stdout: HEAD + "\n" },
      "symbolic-ref": { code: 0, stdout: "origin/main\n" },
      "show-ref": { code: 0, stdout: "" },
      "rev-list": { code: 0, stdout: HEAD + "\n" },
      log: { code: 0, stdout: "a.txt\n\nb.txt\n" },
    }, seen);
    const sync = walkSync(branchLossWalk("feature/x"), git);
    expect(sync).toEqual({ exists: true, head: HEAD, commitCount: 1, commits: [HEAD], touchedFileCount: 2 });
    expect(await walkAsync(branchLossWalk("feature/x"), async (a) => git(a))).toEqual(sync);
    const revLists = seen.filter((a) => a[0] === "rev-list" || a[0] === "log");
    for (const args of revLists) {
      expect(args).toContain(HEAD);
      expect(args).not.toContain("refs/heads/feature/x");
      expect(args).toContain("refs/heads/main");
    }
  });

  it("keeps 64-character commit ids (SHA-256 repositories)", () => {
    const tip = "e".repeat(64);
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({
      "rev-parse": { code: 0, stdout: tip + "\n" },
      "rev-list": { code: 0, stdout: tip + "\n" },
    }))).toMatchObject({ exists: true, head: tip, commitCount: 1, commits: [tip] });
    // A line that is not a commit id makes the whole read untrusted.
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({
      "rev-parse": { code: 0, stdout: tip + "\n" },
      "rev-list": { code: 0, stdout: tip + "\n" + "f".repeat(50) + "\n" },
    }))).toBeUndefined();
    // A 41-63 character "id" is not a commit id.
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({ "rev-parse": { code: 0, stdout: "a".repeat(50) } })))
      .toBeUndefined();
  });

  it("reports an absent branch as nothing to lose", () => {
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({ "rev-parse": { code: 1, stdout: "" } })))
      .toEqual({ exists: false, commitCount: 0, commits: [] });
  });

  it("returns undefined when git cannot answer", () => {
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({ "rev-parse": { code: 128, stdout: "" } }))).toBeUndefined();
    expect(walkSync(branchLossWalk("feature/x"), fakeGit({
      "rev-parse": { code: 0, stdout: HEAD },
      "rev-list": { code: 128, stdout: "" },
    }))).toBeUndefined();
  });

  it("takes the count and the capped list from one rev-list, so they cannot disagree", () => {
    const seen: string[][] = [];
    const all = Array.from({ length: 12 }, (_, i) => i.toString(16).repeat(40).slice(0, 40));
    const out = walkSync(branchLossWalk("feature/x"), fakeGit({
      "rev-parse": { code: 0, stdout: all[0] + "\n" },
      "rev-list": { code: 0, stdout: all.join("\n") + "\n" },
    }, seen));
    expect(out).toMatchObject({ commitCount: 12, commits: all.slice(0, 10) });
    expect(seen.filter((a) => a[0] === "rev-list")).toHaveLength(1);
  });
});
