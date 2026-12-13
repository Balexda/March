/**
 * @l0 @deterministic @ci
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actionableLayer0Items, frontierDependencies } from "./smithy-graph.js";
import { classifyReady, DISPATCH_DECISIONS } from "./slice.js";
import { buildQueueFrontier, type BlockedRow, type FrontierRow } from "./waits-on.js";

// The March plan checkout's real graph at 9e28029c (2026-11-30), trimmed: the
// shapes the launch-failure queue audit (Outcome part 2) traced by hand.
const status = JSON.parse(
  readFileSync(new URL("../../../../tests/fixtures/smithy-status/march-stalled-frontier.json", import.meta.url), "utf8"),
);

const TESSERA_03 = "specs/2026-11-15-013-tessera-credential-entitlement-service/03-keep-credentials-only-in-tessera.tasks.md";
const ATTACH_01 = "specs/2026-11-22-017-interactive-session-attach-helper/01-attach-to-an-interactive-session.tasks.md";
const PUBLISHED_02 = "specs/2026-11-27-020-published-work-module-contract/02-interpret-signals-and-request-bounded-actions.tasks.md";
const BROOD_CLI_02 = "specs/2026-08-14-012-brood-cli-read-surface/02-inspect-one-session.tasks.md";
const forge = (path: string, extra: Record<string, unknown>) => ({
  command: "smithy.forge",
  arguments: [path, "1"],
  artifact_path: path,
  ...extra,
});

// The working-state shapes rebuilt from the live Herald fold for the same rows.
function liveState(overrides: { slices?: Record<string, any> } = {}): any {
  return {
    slices: {
      "interactive-session-attach-helper-us1-s1-forge": forge(ATTACH_01, {
        branch: "smithy/forge/interactive-session-attach-helper-us1-s1",
        stage: "escalated",
        escalated_reason: "hatchery_dispatch_failed",
        launch_failure: { class: "branch_collision", retry: "operator" },
      }),
      "tessera-credential-entitlement-service-us3-s1-forge": forge(TESSERA_03, {
        branch: "smithy/forge/tessera-credential-entitlement-service-us3-s1",
        stage: "escalated",
        escalated_reason: "hatchery_dispatch_failed",
        launch_failure: { class: "agent_declined", retry: "until_input_changes" },
      }),
      "published-work-module-contract-us2-s1-forge": forge(PUBLISHED_02, {
        branch: "smithy/forge/published-work-module-contract-us2-s1",
        stage: "implementing",
      }),
      "brood-cli-read-surface-us2-s1-forge": forge(BROOD_CLI_02, {
        branch: "smithy/forge/brood-cli-read-surface-us2-s1",
        stage: "pr-open",
        pr: { number: 545, state: "OPEN" },
      }),
      "review-outcome-landing-policy-m1-render": {
        command: "smithy.render",
        arguments: ["docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md", "1"],
        branch: "smithy/render/review-outcome-landing-policy-m1",
        stage: "pr-open",
      },
      // PR #632 merged, smithy still marks S2 in progress: a fourth partial merge.
      "tessera-credential-entitlement-service-us5-s2-forge": {
        branch: "smithy/forge/tessera-credential-entitlement-service-us5-s2",
        stage: "merged",
        pr: { number: 632, state: "OPEN" },
      },
      ...overrides.slices,
    },
    archived_slices: {
      "01-spawn-f4-s3-cut": { branch: "smithy/cut/01-spawn-f4-s3", terminal_state: "MERGED", pr_number: 229 },
      "02-subsystem-contract-documentation-track-f2-s3-cut": {
        branch: "smithy/cut/02-subsystem-contract-documentation-track-f2-s3",
        terminal_state: "MERGED",
        pr_number: 322,
      },
      "multi-backend-execution-interface-us2-s1-forge": {
        branch: "smithy/forge/multi-backend-execution-interface-us2-s1",
        terminal_state: "CLOSED",
        pr_number: 333,
      },
      "spawn-output-extraction-us2-s1-forge": {
        branch: "smithy/forge/spawn-output-extraction-us2-s1",
        terminal_state: "CLOSED",
        pr_number: 346,
      },
      "github-triage-labels-and-signals-us2-s1-forge": {
        branch: "smithy/forge/github-triage-labels-and-signals-us2-s1",
        terminal_state: "CLOSED",
        pr_number: 726,
      },
      "multi-backend-execution-interface-us5-s1-forge": {
        branch: "smithy/forge/multi-backend-execution-interface-us5-s1",
        terminal_state: "MERGED",
        pr_number: 337,
      },
      "profile-schema-and-validation-library-us4-s1-forge": {
        branch: "smithy/forge/profile-schema-and-validation-library-us4-s1",
        terminal_state: "MERGED",
        pr_number: 420,
      },
      "profile-schema-and-validation-library-us5-s1-forge": {
        branch: "smithy/forge/profile-schema-and-validation-library-us5-s1",
        terminal_state: "MERGED",
        pr_number: 433,
      },
    },
  };
}

function frontier(state = liveState()) {
  const ready = actionableLayer0Items(status);
  return buildQueueFrontier(state, status, ready, classifyReady(state, ready, NaN), "march");
}

const tail = (node: string | null) => (node ?? "").replace(/^.*\//, "");
const itemAt = (items: FrontierRow[], suffix: string) => {
  const found = items.find((r) => (r.node ?? "").endsWith(suffix));
  if (!found) throw new Error(`no frontier row for ${suffix}`);
  return found;
};
const blockedAt = (blocked: BlockedRow[], suffix: string) => {
  const found = blocked.find((r) => r.node.endsWith(suffix));
  if (!found) throw new Error(`no blocked row for ${suffix}`);
  return found;
};
const waits = (row: BlockedRow) => row.waitsOn.map((w) => `${tail(w.node)} ${w.decision}${w.cause ? ` ${w.cause}` : ""}`);

describe("/queue frontier on the live March graph (queue waitsOn)", () => {
  it("names a slice-id collision with its merged PR and the requeue lever", () => {
    const row = itemAt(frontier().items, "spawn-sandbox-security.spec.md#US3");
    expect(row).toMatchObject({
      decision: "archived_merged",
      stalled: true,
      cause: "slice_id_collision",
      heldBy: { sliceId: "01-spawn-f4-s3-cut", prNumber: 229 },
    });
    expect(row.reason).toContain("PR #229");
    expect(row.reason).toContain("march legate requeue 01-spawn-f4-s3-cut --profile march --release-merged");
  });

  it("an archive that did this row's own work is not called a collision, and the release is conditional", () => {
    const state = liveState();
    const ready = actionableLayer0Items(status);
    const rows = classifyReady(state, ready, NaN).map((r: any) =>
      r.heldBy?.sliceId === "01-spawn-f4-s3-cut" ? { ...r, heldBy: { ...r.heldBy, matchedOn: "action_key" } } : r);
    const row = itemAt(buildQueueFrontier(state, status, ready, rows, "march").items, "spawn-sandbox-security.spec.md#US3");
    expect(row).toMatchObject({ decision: "archived_merged", stalled: true, cause: "archived" });
    expect(row.reason).not.toContain("did other work");
    expect(row.reason).toContain("merged PR #229 (01-spawn-f4-s3-cut) did this row's work");
    expect(row.reason).toContain("still lists it as not started");
    expect(row.reason).toContain("only if it did not, release it: march legate requeue 01-spawn-f4-s3-cut --profile march --release-merged");
  });

  it("names a PR closed unmerged with its number and the retry lever", () => {
    const row = itemAt(frontier().items, "02-control-triage-through-issue-labels.tasks.md#S1");
    expect(row).toMatchObject({ decision: "archived_closed", stalled: true, cause: "closed_unmerged", heldBy: { prNumber: 726 } });
    expect(row.reason).toContain("PR #726 closed unmerged");
    expect(row.reason).toContain("march legate requeue github-triage-labels-and-signals-us2-s1-forge --profile march");
    expect(row.reason).not.toContain("--release-merged");
  });

  it("serves the in-progress partial merges dispatch skips, saying no engine path resumes them", () => {
    const items = frontier().items;
    for (const [suffix, pr] of [
      ["05-per-backend-image-and-env-derivation-in-the-dispatch-pipeline.tasks.md#S1", 337],
      ["04-a3-structural-enforcement-envwhitelist-is-the-only-env-mechanism.tasks.md#S1", 420],
      ["05-a7-network-policy-is-a-closed-allowlist-with-structured-endpoints.tasks.md#S1", 433],
      ["05-stewards-open-pull-requests-as-the-bot.tasks.md#S2", 632],
    ] as const) {
      const row = itemAt(items, suffix);
      expect(row, suffix).toMatchObject({ decision: "stalled_partial_merge", stalled: true, cause: "partial_merge", heldBy: { prNumber: pr } });
      expect(row.reason).toContain(`PR #${pr} merged with tasks left`);
      expect(row.reason).toContain("No engine path resumes a partial merge");
    }
  });

  it("serves a milestone behind a stalled sibling as not_actionable and stalled", () => {
    const row = itemAt(frontier().items, "layered-testing-framework.rfc.md#M4");
    expect(row).toMatchObject({ decision: "not_actionable", stalled: true, sliceId: null, branch: null, cause: "not_actionable" });
    expect(row.reason).toContain("smithy.render 3");
  });

  it("serves a milestone behind an in-flight sibling as not_actionable but not stalled", () => {
    const row = itemAt(frontier().items, "review-outcome-landing-policy.rfc.md#M2");
    expect(row).toMatchObject({ decision: "not_actionable", stalled: false });
    expect(row.cause).toBeUndefined();
  });

  it("a container whose next_action target waits on the container itself is stalled", () => {
    const cyclic = JSON.parse(JSON.stringify(status));
    const m3 = Object.keys(cyclic.graph.nodes).find((k) => k.endsWith("layered-testing-framework.rfc.md#M3"))!;
    cyclic.graph.nodes[m3].row.depends_on = ["M4"];
    const ready = actionableLayer0Items(cyclic);
    const f = buildQueueFrontier(liveState(), cyclic, ready, classifyReady(liveState(), ready, NaN), "march");
    expect(itemAt(f.items, "layered-testing-framework.rfc.md#M4")).toMatchObject({ decision: "not_actionable", stalled: true });
    expect(f.items.filter((r) => (r.node ?? "").endsWith("layered-testing-framework.rfc.md#M4"))).toHaveLength(1);
  });

  it("a container nothing targets needs authoring", () => {
    const bare = JSON.parse(JSON.stringify(status));
    bare.records = bare.records.filter((r: any) => !r.path.endsWith("layered-testing-framework.rfc.md"));
    const ready = actionableLayer0Items(bare);
    const f = buildQueueFrontier(liveState(), bare, ready, classifyReady(liveState(), ready, NaN), "march");
    expect(itemAt(f.items, "layered-testing-framework.rfc.md#M4")).toMatchObject({ decision: "not_actionable", stalled: true });
    expect(itemAt(f.items, "layered-testing-framework.rfc.md#M4").reason).toContain("needs authoring");
  });

  it("says what each layer-1 row waits on: held, in-flight and stalled nodes", () => {
    const { blocked } = frontier();
    expect(blocked).toHaveLength(15);
    // Held target (attach-helper) plus an in-flight PR, through decomposed features → spec → tasks.
    expect(waits(blockedAt(blocked, "03-brood.features.md#F6"))).toEqual([
      "02-inspect-one-session.tasks.md#S1 in_flight",
      "01-attach-to-an-interactive-session.tasks.md#S1 held_operator",
    ]);
    expect(blockedAt(blocked, "03-brood.features.md#F6").stalled).toBe(false);
    // Held until the plan changes (tessera's decline).
    expect(waits(blockedAt(blocked, "03-keep-credentials-only-in-tessera.tasks.md#S2"))).toEqual([
      "03-keep-credentials-only-in-tessera.tasks.md#S1 held_until_input_changes",
    ]);
    // In flight (published-work US2), across RFC → features → spec → tasks.
    expect(waits(blockedAt(blocked, "work-modules.rfc.md#M2"))).toEqual([
      "02-interpret-signals-and-request-bounded-actions.tasks.md#S1 in_flight",
    ]);
    // Stalled: partial merges, a collision through a milestone's features file, a closed PR.
    expect(waits(blockedAt(blocked, "02-hatchery.features.md#F2"))).toEqual([
      "04-a3-structural-enforcement-envwhitelist-is-the-only-env-mechanism.tasks.md#S1 stalled_partial_merge partial_merge",
      "05-a7-network-policy-is-a-closed-allowlist-with-structured-endpoints.tasks.md#S1 stalled_partial_merge partial_merge",
    ]);
    expect(waits(blockedAt(blocked, "layered-testing-framework.rfc.md#M3"))).toEqual([
      "containerized-service-contracts-hatchery-brood-herald-castra.spec.md#US3 archived_merged slice_id_collision",
    ]);
    expect(waits(blockedAt(blocked, "issue-triage.rfc.md#M2"))).toEqual([
      "02-control-triage-through-issue-labels.tasks.md#S1 archived_closed closed_unmerged",
    ]);
    const m3 = blockedAt(blocked, "layered-testing-framework.rfc.md#M3");
    expect(m3.stalled).toBe(true);
    expect(m3.waitsOn[0]).toMatchObject({ sliceId: expect.any(String), prNumber: 322 });
  });

  it("counts the stalled frontier and the blocked rows behind it", () => {
    const f = frontier();
    // 2 collisions + 3 closed + 4 partial merges + the milestone behind a stalled sibling.
    expect(f.stalledFrontier).toBe(10);
    expect(
      f.blocked.filter((b) => b.stalled).map((b) => tail(b.node)).sort(),
    ).toEqual([
      "02-hatchery.features.md#F2",
      "issue-triage.rfc.md#M2",
      "issue-triage.rfc.md#M3",
      "layered-testing-framework.rfc.md#M3",
      "profile-schema-and-validation-library.spec.md#US8",
      "spawn-sandbox-security.spec.md#US6",
    ]);
    expect(f.blockedOnStalled).toBe(6);
  });

  it("a held node is not stalled: an operator decision is already surfaced in /escalations", () => {
    const row = itemAt(frontier().items, "01-attach-to-an-interactive-session.tasks.md#S1");
    expect(row).toMatchObject({ decision: "held_operator", stalled: false });
  });

  it("keeps every served decision inside the bounded metric vocabulary", () => {
    for (const row of frontier().items) expect(DISPATCH_DECISIONS).toContain(row.decision);
  });

  it("without a graph, annotates the rows and adds nothing", () => {
    const flat = { records: status.records };
    const ready = actionableLayer0Items(flat);
    const rows = classifyReady(liveState(), ready, NaN);
    const f = buildQueueFrontier(liveState(), flat, ready, rows, "march");
    expect(f.items).toHaveLength(rows.length);
    expect(f.items.every((r) => r.node === null && typeof r.reason === "string")).toBe(true);
    expect(f.blocked).toEqual([]);
    const merged = f.items.find((r) => r.decision === "archived_merged");
    expect(merged?.cause).toBe("archived");
  });
});

describe("frontierDependencies", () => {
  it("drops a dependency that is done (absent from the pending graph) and survives a cycle", () => {
    const g = {
      graph: {
        nodes: {
          "a.md#S1": { record_path: "a.md", status: "not-started", row: { id: "S1", depends_on: [] } },
          "a.md#S2": { record_path: "a.md", status: "not-started", row: { id: "S2", depends_on: ["S1", "S9", "S3"] } },
          "a.md#S3": { record_path: "a.md", status: "not-started", row: { id: "S3", depends_on: ["S2"] } },
        },
        layers: [
          { layer: 0, node_ids: ["a.md#S1"] },
          { layer: 1, node_ids: ["a.md#S2", "a.md#S3"] },
        ],
      },
    };
    expect(frontierDependencies(g, "a.md#S2")).toEqual(["a.md#S1"]);
  });
});
