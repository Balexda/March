/**
 * @l0 @deterministic @ci
 *
 * The remediation table (launch-failure recovery step 3): one case per row of
 * the handoff's mapping, plus the pre-#752 fallback.
 */
import { describe, expect, it } from "vitest";
import { remediationFor, REMEDIATION_ACTIONS } from "./remediation.js";
import { DISPATCH_RECOVERY_DOMAIN } from "./slice.js";

const ID = "x-us1-s1-forge";
const SHA = "ada24ade" + "1".repeat(32);
const SHA2 = "bbbbbbbb" + "2".repeat(32);

function escalated(over: Record<string, unknown> = {}): any {
  return { stage: "escalated", branch: "smithy/forge/x-us1-s1", escalated_reason: "hatchery_dispatch_failed", ...over };
}

const at = (slice: any, raw: any = { slices: { [ID]: slice } }, nowMs = Date.parse("2026-11-28T00:00:00Z")) =>
  remediationFor({ sliceId: ID, slice, raw, nowMs });

describe("remediationFor", () => {
  it("failed Steward review with no PR → nothing offered; the uncommitted change is kept for the agent to correct", () => {
    const r = at(escalated({ escalated_reason: "steward_review_failed", worktree_path: "/wt/x" }))!;
    expect(r).toMatchObject({ action: "none", destructive: false, title: "Correct it with the agent" });
    expect(r.explanation).toContain("not yet committed");
    expect(r.discards).toBeUndefined();
    expect(r.expectDiscard).toBeUndefined();
    // With an open PR the change is published, so the ordinary agent restart applies.
    expect(at(escalated({ escalated_reason: "steward_review_failed", pr: { number: 9, state: "OPEN" } }))).toMatchObject({ action: "recover" });
  });

  it("is null for a slice that is not escalated", () => {
    expect(at({ stage: "pr-open", pr: { number: 3 } })).toBeNull();
    expect(at(undefined)).toBeNull();
  });

  it("unpushed-commit collision → destructive Discard and requeue naming the SHAs", () => {
    const r = at(escalated({
      launch_failure: {
        class: "branch_collision", retry: "operator", reason: "branch_collision",
        evidence: {
          branch: "feature/smithy/forge/x-us1-s1", worktreePath: "/wt/x", verdict: "unsafe:diverged",
          commits: [SHA, SHA2], commitCount: 2, touchedFileCount: 13,
        },
      },
    }))!;
    expect(r).toMatchObject({
      action: "requeue",
      destructive: true,
      title: "Discard and requeue",
      discards: { branch: "feature/smithy/forge/x-us1-s1", worktreePath: "/wt/x", commits: [SHA, SHA2], commitCount: 2, filesTouched: 13 },
      expectDiscard: { branch: "feature/smithy/forge/x-us1-s1", headSha: SHA, commitCount: 2 },
    });
    expect(r.explanation).toContain("`ada24ade`");
    expect(r.explanation).toContain("2 unpushed commits");
    expect(r.explanation).toContain("13 files");
    expect(r.explanation).not.toMatch(/start over/i);
  });

  it("agent_declined → non-destructive Retry now naming the watched artifacts", () => {
    const r = at(escalated({
      launch_failure: {
        class: "agent_declined", retry: "until_input_changes", reason: "agent_declined",
        evidence: { agentMessage: "blocked on SD-001", artifacts: [{ path: "specs/x/x.tasks.md", blob: "aaaaaaa1" }] },
      },
    }))!;
    expect(r).toMatchObject({ action: "retry_now", destructive: false, title: "Retry now" });
    expect(r.explanation).toContain("declined");
    expect(r.explanation).toContain("`specs/x/x.tasks.md`");
    expect(r.discards).toBeUndefined();
  });

  it("open-PR collision → none: the engine adopts it", () => {
    const r = at(escalated({
      launch_failure: {
        class: "branch_collision", retry: "adopt", reason: "branch_collision",
        evidence: { branch: "feature/smithy/forge/x-us1-s1", prNumbers: [512] },
      },
    }))!;
    expect(r).toMatchObject({ action: "none", destructive: false });
    expect(r.explanation).toContain("#512");
    expect(r.explanation).toContain("adopts it");
  });

  it("an adopt hold wins over recorded unpushed work: no discard while the PR is adopted", () => {
    const r = at(escalated({
      launch_failure: {
        class: "branch_collision", retry: "adopt", reason: "branch_collision",
        evidence: { branch: "feature/smithy/forge/x-us1-s1", prNumbers: [512] },
      },
      unpushed_work: { branch: "feature/smithy/forge/x-us1-s1", commits: [SHA], commitCount: 1, at: "t" },
    }))!;
    expect(r).toMatchObject({ action: "none", destructive: false, title: "Adopting the open PR" });
    expect(r.discards).toBeUndefined();
  });

  it("auto class → none with the next attempt from the backoff window", () => {
    const until = Date.parse("2026-11-28T01:00:00Z");
    const slice = escalated({ launch_failure: { class: "castra_error", retry: "auto", reason: "castra_error" } });
    const raw = {
      slices: { [ID]: slice },
      transient_retry_counts: { [DISPATCH_RECOVERY_DOMAIN.retryKey(ID)]: 2 },
      [DISPATCH_RECOVERY_DOMAIN.backoffField]: { [ID]: until },
    };
    const r = at(slice, raw)!;
    expect(r).toMatchObject({ action: "none", destructive: false, title: "Retrying automatically", nextAttemptAt: "2026-11-28T01:00:00.000Z" });
    expect(r.explanation).toContain("castra error");
    expect(r.explanation).toContain("2026-11-28T01:00:00.000Z");
  });

  it("patch failures and `other` are auto too", () => {
    for (const cls of ["patch_apply_failed", "other"]) {
      expect(at(escalated({ launch_failure: { class: cls, retry: "auto", reason: cls } }))!.action).toBe("none");
    }
  });

  it("credential failure → none with the operator instruction, no button", () => {
    const r = at(escalated({ launch_failure: { class: "auth", retry: "auto", reason: "tessera:unconfigured" } }))!;
    expect(r).toMatchObject({ action: "none", destructive: false, title: "Fix the credential" });
    expect(r.explanation).toContain("Tessera");
  });

  it("pre-#752 hatchery_dispatch_failed with no folded failure → the auto-retry fallback", () => {
    const r = at(escalated())!;
    expect(r).toMatchObject({ action: "none", destructive: false, title: "Retrying automatically" });
    expect(r.nextAttemptAt).toBeUndefined();
  });

  it("steward_awaiting_input → respond", () => {
    const r = at(escalated({ escalated_reason: "steward_awaiting_input", pr: { number: 9 } }))!;
    expect(r).toMatchObject({ action: "respond", destructive: false });
  });

  it("no-PR steward escalation with nothing known to lose → plain Requeue confirming nothing", () => {
    const r = at(escalated({ escalated_reason: "steward_stuck" }))!;
    expect(r).toMatchObject({
      action: "requeue",
      destructive: false,
      title: "Requeue",
      expectDiscard: { branch: "feature/smithy/forge/x-us1-s1", headSha: null },
    });
    expect(r.discards).toBeUndefined();
  });

  it("a recorded workspace with no branch to check → destructive, never 'nothing is known to be lost'", () => {
    const r = at(escalated({ escalated_reason: "steward_stuck", branch: undefined, actual_branch: null, worktree_path: "/wt/orphan" }))!;
    expect(r).toMatchObject({ action: "requeue", destructive: true, title: "Discard and requeue", discards: { worktreePath: "/wt/orphan" } });
    expect(r.explanation).not.toContain("nothing is known to be lost");
    expect(r.expectDiscard).toBeUndefined();
  });

  it("no-PR slice with unpushed work a refusal recorded → Discard and requeue with those commits", () => {
    const r = at(escalated({
      escalated_reason: "steward_stuck",
      unpushed_work: { branch: "feature/smithy/forge/x-us1-s1", commits: [SHA], commitCount: 1, touchedFileCount: 2, at: "t" },
    }))!;
    expect(r).toMatchObject({
      action: "requeue",
      destructive: true,
      title: "Discard and requeue",
      discards: { commits: [SHA], commitCount: 1, filesTouched: 2 },
      expectDiscard: { branch: "feature/smithy/forge/x-us1-s1", headSha: SHA, commitCount: 1 },
    });
    expect(r.explanation).toContain("1 unpushed commit (");
  });

  it("PR-bearing dead steward → recover (the ladder's gentle rungs), nothing discarded", () => {
    const r = at(escalated({ escalated_reason: "steward_stuck", pr: { number: 77, state: "OPEN" } }))!;
    expect(r).toMatchObject({ action: "recover", destructive: false, title: "Restart agent" });
    expect(r.explanation).toContain("#77");
  });

  it("never serves 'Start over' copy and always uses the bounded action enum", () => {
    const cases = [
      escalated(),
      escalated({ escalated_reason: "steward_stuck" }),
      escalated({ escalated_reason: "steward_stuck", pr: { number: 1 } }),
      escalated({ launch_failure: { class: "branch_collision", retry: "operator", reason: "branch_collision", evidence: { commits: [SHA] } } }),
      escalated({ launch_failure: { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined" } }),
    ];
    for (const slice of cases) {
      const r = at(slice)!;
      expect(REMEDIATION_ACTIONS).toContain(r.action);
      expect(r.title + " " + r.explanation).not.toMatch(/start over/i);
      expect(r.destructive).toBe(r.discards !== undefined);
    }
  });
});
