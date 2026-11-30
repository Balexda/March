/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { parseIntegrationAttempt, parseIntegrationOutcome } from "./integration.js";

describe("parseIntegrationAttempt", () => {
  const binding = (stewardDeadline: string) => ({ attemptId: "a", spawnId: "s", stewardDeadline });

  it.each(["2026-11-27T12:00:00.000Z", "2026-11-27T12:00:00Z", "2026-11-27T12:00:00+02:00", "2026-11-27T12:00:00-0500"])(
    "accepts the timezone-qualified deadline %s",
    (deadline) => expect(parseIntegrationAttempt(binding(deadline))).toEqual(binding(deadline)),
  );

  it.each(["2026-11-27T12:00:00", "2026-11-27T12:00:00.000", "2026-11-27"])(
    "rejects the deadline %s without a timezone",
    (deadline) => expect(parseIntegrationAttempt(binding(deadline))).toBeUndefined(),
  );
});

describe("parseIntegrationOutcome", () => {
  const spawnId = "spawn-1";
  const at = "2026-11-29T12:00:00.000Z";
  const application = { spawnId, status: "applied", touchedPaths: ["src/hello.ts"], appliedAt: at };
  const branch = "feature/smithy/forge/hello";
  const commit = { spawnId, branch, commitSha: "f".repeat(40), patchSha256: "e".repeat(64), committedAt: at };
  const pullRequest = {
    provider: "github", repository: "owner/repo", number: 7, url: "https://github.com/owner/repo/pull/7",
    headBranch: branch, baseBranch: "main", state: "open", observedAt: at,
  };
  const success = { spawnId, completedAt: at, status: "succeeded", application };

  it("accepts a handoff success that names the Steward's branch and carries no commit or pull request", () => {
    const handoff = { ...success, branch, stewardSessionId: "sess-1", worktreePath: "/repo/wt", artifactsDir: "/logs/spawn-1" };
    expect(parseIntegrationOutcome(handoff)).toEqual(handoff);
  });

  it("still accepts a success recorded while Hatchery published, with or without the branch", () => {
    expect(parseIntegrationOutcome({ ...success, commit, pullRequest })).toEqual({ ...success, commit, pullRequest });
    expect(parseIntegrationOutcome({ ...success, branch, commit, pullRequest }))
      .toEqual({ ...success, branch, commit, pullRequest });
    // A branch and a pull request with no commit are consistent when the head is that branch.
    expect(parseIntegrationOutcome({ ...success, branch, pullRequest })).toEqual({ ...success, branch, pullRequest });
  });

  it.each([
    ["neither a branch nor a commit and pull request", success],
    ["a commit but no pull request and no branch", { ...success, commit }],
    ["a blank branch", { ...success, branch: " " }],
    ["a branch that is not the commit's", { ...success, branch: "feature/other", commit, pullRequest }],
    ["a branch that is not the pull request's head, with no commit", { ...success, branch: "feature/other", pullRequest }],
    ["a patch that was not applied", { ...success, branch, application: { ...application, status: "failed" } }],
  ])("rejects a success with %s", (_, outcome) => {
    expect(parseIntegrationOutcome(outcome)).toBeUndefined();
  });

  it("accepts handoff_failed and keeps the reasons Hatchery no longer produces", () => {
    const failed = { spawnId, completedAt: at, status: "failed", diagnostic: "The Steward could not be asked to review the applied patch." };
    for (const failureReason of ["handoff_failed", "commit_failed", "push_failed", "pr_failed"]) {
      expect(parseIntegrationOutcome({ ...failed, failureReason, application })).toMatchObject({ status: "failed", failureReason });
    }
    expect(parseIntegrationOutcome({ ...failed, failureReason: "review_failed" })).toBeUndefined();
  });
});
