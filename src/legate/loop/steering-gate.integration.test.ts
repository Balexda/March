/**
 * @l1 @deterministic @ci
 *
 * Multi-tick integration for the cut steering gate (launch-failure recovery
 * plan, step 1). A cut PR that gates a slice on an unresolved decision must not
 * auto-merge until a human answers, even under `byTaskType.cut.approval: false`.
 *
 * The world holds state across ticks: a fake GitHub (PRs with labels, merges)
 * that the Steward publishes to and the legate's merge seam merges in, observed
 * each tick the way Herald does (`labelsNeedSteering` on the
 * `gh pr view --json labels` value). The coordinator pipeline is the real one.
 * Assertions are on outcomes: whether the PR merged, and what the legate
 * reports as the blocker.
 */
import { describe, expect, it, vi } from "vitest";
import { runTick, type CoordinatorDeps } from "./coordinator.js";
import type { HandlerContext, LoopState } from "./state/types.js";
import { labelsNeedSteering, NEEDS_STEERING_LABEL, steeringUnconfirmed, withUnconfirmedSteeringHold } from "../../shared/steering.js";

const NOW = "2026-11-19T00:00:00Z";
const GROUP = "legate-workers";
const REPO = "example/march";
const SLICE = "tessera-credential-entitlement-service-us3-cut";
const BRANCH = "feature/smithy/cut/tessera-credential-entitlement-service-us3";
const HEAD = "c".repeat(40);

interface FakePr { number: number; state: "OPEN" | "MERGED"; draft: boolean; labels: { name: string }[]; headSha: string }

interface World {
  raw: any;
  sessions: { id: string; status: string; group: string }[];
  /** `labelDenied`: GitHub refuses label writes, so a steering PR stays an unlabelled draft. */
  github: { prs: FakePr[]; labelDenied?: boolean };
  /** The Steward's typed results as Herald folds them. `steeringHeld` is what
   *  Herald records when a published result shows a labelled draft. */
  fold: { stewardReview?: { verdict: string; at: string }; stewardPublished?: { steeringHeld?: boolean } };
}

/** The Steward records its review verdict (`march steward report review`). */
function stewardReviews(world: World, verdict: "passed" | "steering"): void {
  world.fold.stewardReview = { verdict, at: NOW };
}

/**
 * `march steward report published` against Herald's rule for a steering
 * verdict: the result is refused unless the pull request is a draft carrying
 * the label, and an accepted one records the hold as applied.
 */
function stewardReportsPublished(world: World): boolean {
  const pr = world.github.prs.find((p) => p.number === 620)!;
  if (world.fold.stewardReview?.verdict !== "steering") {
    world.fold.stewardPublished = {};
    return true;
  }
  if (world.fold.stewardPublished?.steeringHeld) return true;
  if (!pr.draft || !labelsNeedSteering(pr.labels)) return false;
  world.fold.stewardPublished = { steeringHeld: true };
  return true;
}

/**
 * What the Steward's `steward-pr` skill does on GitHub for the #620 cut. A
 * `steering` verdict opens the PR as a draft and then applies the label; any
 * other approving verdict opens it ready. Returns whether the label is on.
 */
function stewardPublishes(world: World, verdict: "passed" | "steering"): boolean {
  let pr = world.github.prs.find((p) => p.number === 620);
  if (!pr) {
    pr = { number: 620, state: "OPEN", draft: verdict === "steering", labels: [], headSha: HEAD };
    world.github.prs.push(pr);
  }
  if (verdict !== "steering") return false;
  if (world.github.labelDenied) return false;
  if (!labelsNeedSteering(pr.labels)) pr.labels.push({ name: NEEDS_STEERING_LABEL });
  return true;
}

function makeWorld(): World {
  return {
    raw: {
      slices: {
        [SLICE]: {
          stage: "pr-open", command: "smithy.cut", worker_session_id: "w", branch: BRANCH,
          worktree_path: "/wt/cut", pr: { number: 620, url: "u", state: "OPEN" },
        },
      },
      archived_slices: {}, transient_retry_counts: {}, castra_recover_attempts: {}, repo: { path: "/repo" },
    },
    sessions: [{ id: "w", status: "idle", group: GROUP }],
    github: { prs: [] },
    fold: {},
  };
}

/** Herald's observation of the live PR: green, mergeable, unapproved; GitHub
 *  reports a draft's merge state as `draft`, otherwise `clean`. */
function observePr(world: World): any {
  const pr = world.github.prs.find((p) => p.number === 620)!;
  return {
    number: pr.number, url: `https://github.com/${REPO}/pull/${pr.number}`, state: pr.state,
    mergeable: "MERGEABLE", checks: "NONE", needs_response_count: 0, thread_count: 0, is_draft: pr.draft,
    head_branch: BRANCH, head_sha: pr.headSha, merge_state_status: pr.draft ? "draft" : "clean",
    human_approval_count: 0, changes_requested_count: 0, conversation_comments: [],
    needs_steering: labelsNeedSteering(pr.labels),
  };
}

function senseFrom(world: World): LoopState {
  return {
    ts: NOW, statePresent: true, stateError: null, raw: world.raw,
    slices: world.raw.slices, archived: world.raw.archived_slices, repoPath: "/repo", workerGroup: GROUP,
    sessions: world.sessions, sessionsById: new Map(world.sessions.map((s) => [s.id, s])),
    workers: { waiting: 0, running: 0, idle: 1, error: 0, stopped: 0, other: 0 },
    smithy: { ok: true, ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } },
    // The steward finished normally (as #620's did): its self-report is no gate.
    // The fold reader's rule: a steering verdict holds the observed pull request
    // until Herald recorded the hold as applied.
    perSlice: { [SLICE]: {
      recentOutput: { output: "" },
      pr: steeringUnconfirmed(world.fold) ? withUnconfirmedSteeringHold(observePr(world)) : observePr(world),
      stewardReport: { status: "working", classified: true },
    } },
    // March's live policy: cuts auto-merge without approval.
    mergePolicy: { byTaskType: { cut: { approval: false } } },
  } as LoopState;
}

function makeDeps(world: World) {
  const mergePr = vi.fn(async ({ prNumber }: { prNumber: number }) => {
    world.github.prs.find((p) => p.number === prNumber)!.state = "MERGED";
    return { merged: true, mergeSha: "e".repeat(40) };
  });
  const ctx = {
    meta: { profile: "march", worker_group: GROUP, processor_name: "loop", paired_legate: "legate" },
    ts: NOW,
    castra: { async sendPrompt() {}, async removeSession() { return { removed: true }; } },
    broodTeardown: vi.fn(async () => ({ ok: true, notTracked: false, detail: "" })),
    broodRegister: vi.fn(async () => ({ ok: true, detail: "" })),
    broodRetire: vi.fn(async () => ({ ok: true, notTracked: false, detail: "" })),
    emitTransition: vi.fn(),
    emit: vi.fn(),
    log: vi.fn(),
  } as unknown as HandlerContext;
  const deps: CoordinatorDeps = {
    sense: async () => senseFrom(world),
    makeContext: () => ctx,
    babysit: { sendMessage: vi.fn(async () => {}), requestJudgement: vi.fn(async () => null), mergePr } as any,
    dispatch: {
      completePending: vi.fn(async () => ({ actions: [], failures: [], mutated: false, notifications: [] })),
      launchDispatch: vi.fn(async () => ({ actions: [], failures: [], mutated: false })),
      recoverDispatch: vi.fn(async () => ({ actions: [], failures: [], mutated: false })),
      requestJudgement: vi.fn(async () => null),
    } as any,
    relaunch: { worktreeExists: () => true, ensureWorktree: async () => {} },
  };
  return { deps, mergePr };
}

const babysitActions = (out: any): string[] => out.results.babysit.actions.map((a: any) => a.action);
const merged = (world: World) => world.github.prs.find((p) => p.number === 620)?.state === "MERGED";

describe("cut steering gate — multi-tick", () => {
  it("the #620 cut is held, not merged, while its steering question is open; removing the label merges it", async () => {
    const world = makeWorld();
    stewardReviews(world, "steering");
    expect(stewardPublishes(world, "steering")).toBe(true);
    expect(world.github.prs[0]).toMatchObject({ draft: true, labels: [{ name: NEEDS_STEERING_LABEL }] });
    expect(stewardReportsPublished(world)).toBe(true);
    const { deps, mergePr } = makeDeps(world);

    const actions: string[] = [];
    for (let tick = 0; tick < 5; tick++) {
      const out = await runTick(deps);
      actions.push(...babysitActions(out));
      // The pr_blocker{reason="needs_steering"} gauge reads this tally.
      expect(out.tick.prBlockerCounts.needs_steering).toBe(1);
      expect(out.tick.waitingOnApprovalCount).toBe(1);
    }
    expect(mergePr).not.toHaveBeenCalled();
    expect(merged(world)).toBe(false);
    expect(world.raw.slices[SLICE]).toMatchObject({ stage: "pr-open", pr_blocker: "needs_steering", merge_gate: "waiting-approval" });
    // The hold is recorded once per head, not every tick.
    expect(actions.filter((a) => a === "pr-steering-hold")).toHaveLength(1);
    expect(actions).not.toContain("pr-auto-merge");

    // The human answers; the steward applies it, removes the label and marks it ready.
    world.github.prs[0].labels = [];
    world.github.prs[0].draft = false;
    const out = await runTick(deps);
    expect(babysitActions(out)).toContain("pr-auto-merge");
    expect(merged(world)).toBe(true);
    expect(world.raw.slices[SLICE].stage).toBe("merged");
  });

  it("a cut whose steering label could not be applied stays unmerged as a draft", async () => {
    const world = makeWorld();
    world.github.labelDenied = true;
    stewardReviews(world, "steering");
    expect(stewardPublishes(world, "steering")).toBe(false);
    expect(world.github.prs[0]).toMatchObject({ draft: true, labels: [] });
    // Herald refuses the published result for an unlabelled pull request.
    expect(stewardReportsPublished(world)).toBe(false);
    const { deps, mergePr } = makeDeps(world);

    for (let tick = 0; tick < 5; tick++) {
      const out = await runTick(deps);
      expect(babysitActions(out)).not.toContain("pr-auto-merge");
    }
    expect(mergePr).not.toHaveBeenCalled();
    expect(merged(world)).toBe(false);

    // The Steward's retry finishes the label on the same draft.
    world.github.labelDenied = false;
    expect(stewardPublishes(world, "steering")).toBe(true);
    expect(world.github.prs).toHaveLength(1);
    expect(world.github.prs[0].labels).toEqual([{ name: NEEDS_STEERING_LABEL }]);
    await runTick(deps);
    expect(world.raw.slices[SLICE].pr_blocker).toBe("needs_steering");
  });

  it("a steering verdict holds a pull request the Steward opened ready and unlabelled", async () => {
    // The Steward recorded `steering`, then ran a plain `gh pr create`: no draft, no label.
    const world = makeWorld();
    stewardReviews(world, "steering");
    world.github.prs.push({ number: 620, state: "OPEN", draft: false, labels: [], headSha: HEAD });
    expect(stewardReportsPublished(world)).toBe(false);
    const { deps, mergePr } = makeDeps(world);
    const requests = (deps.babysit as any).requestJudgement;

    const actions: string[] = [];
    for (let tick = 0; tick < 5; tick++) {
      const out = await runTick(deps);
      actions.push(...babysitActions(out));
      expect(out.tick.prBlockerCounts.needs_steering).toBe(1);
    }
    // GitHub would allow the merge (ready, clean, policy needs no approval). The verdict holds it.
    expect(mergePr).not.toHaveBeenCalled();
    expect(merged(world)).toBe(false);
    expect(actions.filter((a) => a === "pr-steering-hold")).toHaveLength(1);
    // The operator is told once that the hold is not on the pull request.
    expect(requests).toHaveBeenCalledTimes(1);
    expect(requests.mock.calls[0][0]).toMatchObject({ reason: "steering_hold_unconfirmed" });

    // The Steward puts the hold on the pull request and reports it: the label decides from here.
    world.github.prs[0].draft = true;
    world.github.prs[0].labels.push({ name: NEEDS_STEERING_LABEL });
    expect(stewardReportsPublished(world)).toBe(true);
    await runTick(deps);
    expect(merged(world)).toBe(false);
    expect(world.raw.slices[SLICE].pr_blocker).toBe("needs_steering");

    // The human answers; the Steward removes the label and marks it ready.
    world.github.prs[0].labels = [];
    world.github.prs[0].draft = false;
    await runTick(deps);
    expect(merged(world)).toBe(true);
  });

  it("a new verdict that is not steering releases a hold that was never confirmed", async () => {
    const world = makeWorld();
    stewardReviews(world, "steering");
    world.github.prs.push({ number: 620, state: "OPEN", draft: false, labels: [], headSha: HEAD });
    const { deps, mergePr } = makeDeps(world);
    await runTick(deps);
    expect(mergePr).not.toHaveBeenCalled();

    // The decision is applied and the Steward reviews again.
    stewardReviews(world, "passed");
    await runTick(deps);
    expect(merged(world)).toBe(true);
  });

  it("control: a cut with spec debt but no gate merges on the first tick, as today", async () => {
    const world = makeWorld();
    stewardReviews(world, "passed");
    stewardPublishes(world, "passed");
    expect(world.github.prs[0]).toMatchObject({ draft: false, labels: [] });
    const { deps, mergePr } = makeDeps(world);

    const out = await runTick(deps);
    expect(babysitActions(out)).toContain("pr-auto-merge");
    expect(mergePr).toHaveBeenCalledTimes(1);
    expect(merged(world)).toBe(true);
  });
});
