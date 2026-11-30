/**
 * @l1 @deterministic @ci
 *
 * Multi-tick integration for launch-failure classes (launch-failure recovery
 * plan, step 2): the legate's retry decision follows the structured class
 * Hatchery reports, not the error text.
 *
 * Drives the REAL coordinator pipeline with the REAL dispatch ops
 * (launch → complete → recover) against a world that keeps state across ticks:
 * git branches that persist (with or without unpushed commits), open PRs Herald
 * has observed, the default branch's artifact blobs, and a fake Hatchery that
 * fails per class UNTIL THE WORLD CHANGES. Each scenario asserts the outcome —
 * how many spawns were attempted and whether the next dispatch reached a steward
 * — never just that some function was called.
 */
import { describe, expect, it, vi } from "vitest";
import { runTick, type CoordinatorDeps } from "./coordinator.js";
import type { HandlerContext, LoopState } from "./state/types.js";
import {
  completePendingHatcheryDispatches,
  launchDispatch,
  recoverDispatch,
} from "./handlers/dispatch-ops.js";
import type { DispatchIoDeps } from "./handlers/dispatch-io.js";
import { dispatchBranch, dispatchSliceId } from "./pure/dispatch-id.js";
import { rebuildWorkingState } from "./state/sense.js";
import { foldEvents, type HeraldEvent } from "../../herald/events.js";
import type { LaunchFailure } from "../../hatchery/launch-failure.js";
import { workerExitFailure } from "../../hatchery/launch-failure-evidence.js";
import { codexBackend } from "../../spawn/backends.js";
import { canRunSpawnScaffold, captureSpawnRun } from "../../testing/fake-docker.js";
import { escalationsForWorkingState } from "./http.js";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { classifyLaunchThrow, launchAgentDeckManager } from "../../hatchery/spawn-handoff.js";
import { integrationDiagnostic } from "../../hatchery/integration-outcome.js";
import { readHatcheryGitHubDefaultBranch } from "../../hatchery/github-read.js";
import { CastraClient } from "../../castra/client.js";
import { classifyAgentFailure } from "../../observability/agent-output.js";
import { classForAgentFailure, DEFAULT_RETRY_POLICY } from "../../hatchery/launch-failure.js";

const GROUP = "legate-workers";
const T0 = Date.parse("2026-11-27T00:00:00Z");
const TASKS = "specs/x/x.tasks.md";
const SPEC = "specs/x/x.spec.md";
const ITEM = {
  path: TASKS,
  parent_path: SPEC,
  next_action: { command: "smithy.forge", arguments: [TASKS, "1"] },
};
const SLICE = dispatchSliceId(ITEM);
/** The local branch agent-deck creates for the slice (what Brood tears down). */
const BRANCH = "feature/" + dispatchBranch(ITEM);

/** The stateful world the fake Hatchery and Herald read. */
interface World {
  raw: any;
  tick: number;
  /** Local git branches: unpushed commits on each. */
  branches: Map<string, string[]>;
  /** Open PRs Herald observed, by branch. */
  prs: Map<string, number>;
  /** Default-branch blob of each plan artifact. */
  blobs: Record<string, string>;
  /** Whether Herald has observed the open PR yet (adopt-from-fold reads it). */
  heraldSeesPr: boolean;
  /** Castra outage: every spawn fails with `castra_error`. */
  outage: boolean;
  /** The agent declines while the task file is at one of these blobs. */
  declineAt: Set<string>;
  /**
   * A REAL worker run for a decline (its exit code and captured log). When set,
   * the fake Hatchery classifies it as Hatchery does, not with a canned class.
   */
  worker?: () => { exitCode: number; logs: string };
  jobs: Map<string, any>;
  spawns: any[];
  sessions: { id: string; status: string; group: string }[];
  emitted: any[];
  blobReads: number;
  /** Brood's registry: incarnation id → the branch it owns (teardown deletes it). */
  brood: Map<string, string>;
  /** A pending operator requeue (the fold's `requeueRequested`) and its seq. */
  requeue?: { seq: number; closePr: boolean; expectDiscard?: { branch: string; headSha: string | null } };
  /** Operator recover requests to drain on the next tick. */
  recoverRequests: string[];
  /** Wall time between ticks (default an hour, so any backoff elapses). */
  tickMs: number;
  /**
   * While set, every spawn fails with this job error: one the real Hatchery
   * code produced from a real error (see {@link realLaunchFailure}).
   */
  failWith?: { message: string; failure: LaunchFailure };
}

function makeWorld(over: Partial<World> = {}): World {
  return {
    raw: { slices: {}, archived_slices: {}, transient_retry_counts: {}, repo: { path: "/repo" } },
    tick: 0,
    branches: new Map(),
    prs: new Map(),
    blobs: { [TASKS]: "aaaaaaa1", [SPEC]: "bbbbbbb1" },
    heraldSeesPr: true,
    outage: false,
    declineAt: new Set(),
    jobs: new Map(),
    spawns: [],
    sessions: [],
    emitted: [],
    blobReads: 0,
    brood: new Map(),
    recoverRequests: [],
    tickMs: 60 * 60 * 1000,
    ...over,
  };
}

const nowIso = (world: World) => new Date(T0 + world.tick * world.tickMs).toISOString();

/** The fake Hatchery's verdict on one spawn request, against the world NOW. */
function runSpawn(world: World, request: any): any {
  const fail = (message: string, failure: LaunchFailure) => ({ status: "failed", error: { message, failure } });
  if (world.failWith) return { status: "failed", error: world.failWith };
  if (world.outage) {
    return fail("Castra session launch failed: castra unreachable", { class: "castra_error", retry: "auto", reason: "castra_error" });
  }
  const pr = world.prs.get(BRANCH);
  if (pr !== undefined) {
    return fail(`branch '${BRANCH}' already exists`, {
      class: "branch_collision", retry: "adopt", reason: "branch_collision",
      evidence: { branch: BRANCH, verdict: "unsafe:open-pr", prNumbers: [pr] },
    });
  }
  const unpushed = world.branches.get(BRANCH);
  if (unpushed && unpushed.length === 0) {
    // A leftover branch with nothing unpushed that Hatchery did not clean (the
    // #745 shape): agent-deck refuses to create it again. Retried with backoff.
    return fail(`agent-deck launch failed: branch '${BRANCH}' already exists`, {
      class: "branch_collision", retry: "auto", reason: "branch_collision",
      evidence: { branch: BRANCH, verdict: "safe:orphan-ref" },
    });
  }
  if (unpushed) {
    return fail(`branch '${BRANCH}' already exists\n\nOrphan branch ${BRANCH} was NOT auto-removed: unsafe to remove (diverged).`, {
      class: "branch_collision", retry: "operator", reason: "branch_collision",
      evidence: {
        branch: BRANCH, verdict: "unsafe:diverged", worktreePath: "/wt/x",
        commits: [...unpushed].reverse(), commitCount: unpushed.length, touchedFileCount: 13,
      },
    });
  }
  if (world.declineAt.has(world.blobs[TASKS]) && world.worker) {
    const { exitCode, logs } = world.worker();
    return fail(`Spawn 20261127-abcdef exited ${exitCode}; manager prompt was not sent.`, workerExitFailure({ exitCode, logs }));
  }
  if (world.declineAt.has(world.blobs[TASKS])) {
    return fail("Spawn 20261127-abcdef exited 3; manager prompt was not sent.", {
      class: "agent_declined", retry: "until_input_changes", reason: "agent_declined",
      evidence: {
        agentMessage: "Slice 1 is blocked until SD-001 is resolved.",
        artifacts: (request.artifactPaths ?? []).map((p: string) => ({ path: p, blob: world.blobs[p] ?? null })),
      },
    });
  }
  const sessionId = "steward-" + world.spawns.length;
  world.sessions.push({ id: sessionId, status: "running", group: GROUP });
  return {
    status: "succeeded",
    result: { spawnId: "spawn-" + world.spawns.length, managerSession: { sessionId, branch: BRANCH, worktreePath: "/wt/x" } },
  };
}

function ioDeps(world: World): DispatchIoDeps {
  return {
    meta: { profile: "march", worker_group: GROUP, repo: { path: "/repo" }, processor_name: "loop", paired_legate: "legate" },
    emitTransition: (e: any) => world.emitted.push(e),
    emit: () => {},
    log: () => {},
    postSpawn: async (request: any) => {
      world.spawns.push(request);
      const id = "job-" + world.spawns.length;
      world.jobs.set(id, runSpawn(world, request));
      return { id };
    },
    getJob: async (id: string) => world.jobs.get(id),
  };
}

function senseFrom(world: World): LoopState {
  const ts = nowIso(world);
  const pr = world.heraldSeesPr ? world.prs.get(BRANCH) : undefined;
  return {
    ts,
    statePresent: true,
    stateError: null,
    raw: world.raw,
    slices: world.raw.slices,
    archived: world.raw.archived_slices,
    repoPath: "/repo",
    workerGroup: GROUP,
    sessions: world.sessions,
    sessionsById: new Map(world.sessions.map((s) => [s.id, s])),
    workers: { waiting: 0, running: 0, idle: 0, error: 0, stopped: 0, other: 0 },
    smithy: { ok: true, ready: [ITEM], queue: { dispatchable: 1, blocked: 0, total: 0 } },
    // Herald's observation of the slice's branch (adopt-from-fold reads it).
    perSlice: pr !== undefined
      ? { [SLICE]: { pr: { number: pr, url: "u/" + pr, state: "OPEN" } } }
      : {},
    requeueRequests: world.requeue ? [{ sliceId: SLICE, ...world.requeue }] : [],
    recoveryRequests: world.recoverRequests.splice(0),
  } as any;
}

function makeCtx(world: World): HandlerContext {
  return {
    meta: { profile: "march", worker_group: GROUP, processor_name: "loop", paired_legate: "legate", repo: { path: "/repo" } } as any,
    ts: nowIso(world),
    castra: {
      async launchSession() { throw new Error("no relaunch in this world"); },
      async sendPrompt() {},
      async removeSession() { return { removed: true }; },
      async recoverSessions() { return { recovered: [] }; },
    } as any,
    // Brood's exact-path teardown: removes the branch the incarnation owns.
    broodTeardown: vi.fn(async (id: string) => {
      const branch = world.brood.get(id);
      if (branch === undefined) return { ok: false, notTracked: true, detail: "not tracked" };
      world.branches.delete(branch);
      world.brood.delete(id);
      return { ok: true, notTracked: false, detail: "" };
    }),
    broodRegister: vi.fn(async (input: any) => {
      world.brood.set(input.id, input.branch);
      return { ok: true, detail: "" };
    }),
    broodRetire: vi.fn(async () => ({ ok: true, notTracked: false, detail: "" })),
    emitTransition: (e: any) => world.emitted.push(e),
    emit: vi.fn(),
    log: vi.fn(),
  } as any;
}

function deps(world: World): CoordinatorDeps {
  const io = ioDeps(world);
  return {
    sense: async () => senseFrom(world),
    makeContext: () => makeCtx(world),
    babysit: { sendMessage: vi.fn(async () => {}), requestJudgement: vi.fn(async () => null) } as any,
    dispatch: {
      completePending: (state: any, ts: string) => completePendingHatcheryDispatches(state, ts, io),
      launchDispatch: (state: any, ts: string, item: any, sliceId: string) => launchDispatch(state, ts, item, sliceId, io),
      recoverDispatch: (state: any, ts: string, item: any, sliceId: string, attempt: number) =>
        recoverDispatch(state, ts, item, sliceId, attempt, io),
      requestJudgement: vi.fn(async () => null),
      artifactRevisions: async (paths: readonly string[]) => {
        world.blobReads++;
        return Object.fromEntries(paths.map((p) => [p, world.blobs[p] ?? null]));
      },
    },
    relaunch: { worktreeExists: () => true, ensureWorktree: async () => {} },
    requeue: {
      closePr: async () => {},
      deleteRemoteBranch: async () => false,
      findWorktreeForBranch: (_repo, branch) => (world.branches.has(branch) ? "/wt/x" : undefined),
      // What deleting the branch would lose, from the world's git.
      lostWork: (_repo, branch) => {
        const commits = world.branches.get(branch);
        return commits === undefined
          ? { exists: false, commitCount: 0, commits: [] }
          : { exists: true, commitCount: commits.length, commits: [...commits].reverse(), touchedFileCount: 13 };
      },
    },
  };
}

/** Run one tick an hour after the last (so any backoff window can elapse). */
async function tick(world: World) {
  world.tick++;
  const before = world.emitted.length;
  const out = await runTick(deps(world));
  // The fold clears a pending requeue once its tombstone or refusal drains back.
  if (world.requeue && world.emitted.slice(before).some((e) =>
    e.sliceId === SLICE && (e.type === "slice.requeue.refused" || (e.type === "slice.recovery.requested" && e.rung === 3)))) {
    world.requeue = undefined;
  }
  return out;
}

/** What `GET /escalations` serves for the slice right now. */
const served = (world: World) => escalationsForWorkingState(world.raw).find((e) => e.task === SLICE);

let seq = 1000;
/** The operator presses the served remediation's requeue (with its confirmation). */
function requeueAsServed(world: World): void {
  const remediation = served(world)?.remediation;
  expect(remediation?.action).toBe("requeue");
  world.requeue = { seq: ++seq, closePr: false, ...(remediation?.expectDiscard ? { expectDiscard: remediation.expectDiscard } : {}) };
}

async function ticks(world: World, n: number) {
  const outs = [];
  for (let i = 0; i < n; i++) outs.push(await tick(world));
  return outs;
}

const slice = (world: World) => world.raw.slices[SLICE];
const decision = (out: any) => out.results.dispatch.dispatchDecisions?.find((r: any) => r.sliceId === SLICE)?.decision;

/** Cold-start rebuild of the working state from the events the legate emitted. */
function restart(world: World): void {
  const events = world.emitted.map((e, i) => ({
    seq: i + 1, id: "e" + (i + 1), ts: nowIso(world), source: "legate", profile: "march", ...e,
  })) as HeraldEvent[];
  world.raw = rebuildWorkingState(foldEvents(events), { repo: { path: "/repo" } } as any);
}

describe("launch-failure classes — multi-tick", () => {
  it("outage: retried with backoff, then the world heals and the dispatch reaches a steward", async () => {
    const world = makeWorld({ outage: true });
    await ticks(world, 4);
    // Every failure was classed an outage and the loop kept re-dispatching it.
    expect(world.emitted.filter((e) => e.type === "slice.escalated" && e.failure?.class === "castra_error").length)
      .toBeGreaterThanOrEqual(2);
    const attemptsDuringOutage = world.spawns.length;
    expect(attemptsDuringOutage).toBeGreaterThanOrEqual(2);

    world.outage = false;
    // Backoff doubles per failure; a few hourly ticks always clear it.
    for (let i = 0; i < 6 && slice(world)?.stage !== "implementing"; i++) await tick(world);
    expect(slice(world).stage).toBe("implementing");
    expect(slice(world).worker_session_id).toMatch(/^steward-/);
    expect(world.spawns.length).toBeGreaterThan(attemptsDuringOutage);
  });

  it("unpushed-commit collision: never re-dispatched, held with the SHAs, then succeeds once the branch is gone", async () => {
    const shas = ["ada24ade" + "0".repeat(32)];
    const world = makeWorld({ branches: new Map([[BRANCH, shas]]) });
    const outs = await ticks(world, 8);

    // One spawn (the first dispatch), never another over 8 ticks.
    expect(world.spawns).toHaveLength(1);
    expect(slice(world)).toMatchObject({
      stage: "escalated",
      escalated_reason: "hatchery_dispatch_failed",
      launch_failure: { class: "branch_collision", retry: "operator", evidence: { commits: shas, touchedFileCount: 13 } },
    });
    expect(decision(outs.at(-1))).toBe("held_operator");
    // The escalation detail the console reads today still works.
    expect(slice(world).last_action_note).toMatch(/^NEED: Hatchery dispatch failed: .*already exists/s);
    // The class is durable: it rode on slice.escalated.
    expect(world.emitted).toContainEqual(expect.objectContaining({
      type: "slice.escalated", sliceId: SLICE, failure: expect.objectContaining({ retry: "operator" }),
    }));

    // The operator requeues: the branch is removed and the slice tombstoned.
    world.branches.delete(BRANCH);
    world.emitted.push({ type: "slice.recovery.requested", sliceId: SLICE, rung: 3 });
    delete world.raw.slices[SLICE];

    await tick(world);
    expect(world.spawns).toHaveLength(2);
    await tick(world);
    expect(slice(world).stage).toBe("implementing");
  });

  it("agent_declined: held while the plan is unchanged, one re-dispatch per change, held again on a second decline", async () => {
    const world = makeWorld();
    world.declineAt = new Set(["aaaaaaa1", "aaaaaaa2"]); // gate unresolved in both revisions
    const outs = await ticks(world, 6);

    expect(world.spawns).toHaveLength(1);
    expect(world.spawns[0].artifactPaths).toEqual([TASKS, SPEC]);
    expect(slice(world).launch_failure).toMatchObject({
      class: "agent_declined", retry: "until_input_changes",
      evidence: {
        agentMessage: expect.stringContaining("SD-001"),
        artifacts: [{ path: TASKS, blob: "aaaaaaa1" }, { path: SPEC, blob: "bbbbbbb1" }],
      },
    });
    expect(decision(outs.at(-1))).toBe("held_until_input_changes");
    // The hold reads the default branch once per tick, not once per artifact.
    expect(world.blobReads).toBe(5);

    // The task file changes on the default branch → exactly one re-dispatch.
    world.blobs[TASKS] = "aaaaaaa2";
    await ticks(world, 5);
    expect(world.spawns).toHaveLength(2);
    // It declined again at the NEW blob, so it holds there.
    expect(slice(world).launch_failure.evidence.artifacts[0]).toEqual({ path: TASKS, blob: "aaaaaaa2" });

    // The gate is resolved (the agent builds at this revision) → one more dispatch that succeeds.
    world.blobs[TASKS] = "aaaaaaa3";
    await ticks(world, 2);
    expect(world.spawns).toHaveLength(3);
    expect(slice(world).stage).toBe("implementing");
  });

  // The scenario above hands the legate a class the fake Hatchery wrote by
  // hand. Live, Hatchery never produced it: the scaffold's no-commit marker went
  // to the container's stderr, the capture reads stdout, so every decline was
  // `worker_exit` and retried forever. Here the decline is a real worker run:
  // the real scaffold around an agent that changes nothing, in a container
  // whose stdout and stderr are separate streams, read back and classified by
  // the code Hatchery runs.
  it.skipIf(!canRunSpawnScaffold)("agent_declined from a real worker run: the exit-3 no-op is held, not retried, and re-arms on a plan change", async () => {
    const world = makeWorld();
    world.declineAt = new Set(["aaaaaaa1"]);
    world.worker = () => captureSpawnRun({
      backend: codexBackend,
      agentScript: [
        "cat > /dev/null",
        `printf '%s\\n' '${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Slice 1 is blocked on SD-001 and SD-006. No commit was made." } })}'`,
      ].join("\n"),
    });
    const outs = await ticks(world, 6);

    expect(world.spawns).toHaveLength(1);
    expect(slice(world).launch_failure).toMatchObject({
      class: "agent_declined", retry: "until_input_changes",
      evidence: { agentMessage: expect.stringContaining("SD-001") },
    });
    expect(decision(outs.at(-1))).toBe("held_until_input_changes");
    expect(served(world)?.remediation?.action).not.toBe("requeue");

    // The gate is resolved on the default branch → exactly one re-dispatch, which builds.
    world.blobs[TASKS] = "aaaaaaa2";
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(2);
    expect(slice(world).stage).toBe("implementing");
  });

  it("open-PR collision: held (not re-spawned) until Herald observes the PR, then adopted", async () => {
    const world = makeWorld({ heraldSeesPr: false });
    world.prs.set(BRANCH, 512);
    const outs = await ticks(world, 4);
    expect(world.spawns).toHaveLength(1);
    expect(slice(world)).toMatchObject({
      stage: "escalated", launch_failure: { retry: "adopt", evidence: { prNumbers: [512] } },
    });
    expect(decision(outs.at(-1))).toBe("held_adopt");

    // Herald observes the PR → adopt-from-fold adopts it; still no new spawn.
    world.heraldSeesPr = true;
    await ticks(world, 3);
    expect(slice(world).stage).toBe("pr-open");
    expect(slice(world).launch_failure).toBeUndefined();
    expect(world.spawns).toHaveLength(1);
  });

  it("restart mid-hold: the class and the hold survive the rebuild (no retry storm)", async () => {
    const world = makeWorld({ branches: new Map([[BRANCH, ["ada24ade" + "0".repeat(32)]]]) });
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(1);

    restart(world);
    expect(slice(world)).toMatchObject({
      stage: "escalated",
      escalated_reason: "hatchery_dispatch_failed",
      launch_failure: { class: "branch_collision", retry: "operator" },
    });
    const outs = await ticks(world, 6);
    expect(world.spawns).toHaveLength(1);
    expect(decision(outs.at(-1))).toBe("held_operator");
  });

  it("restart mid-backoff: the recorded next attempt survives the rebuild (no re-dispatch before it)", async () => {
    // Minute ticks, so the backoff (2 min, doubling) spans several of them.
    const world = makeWorld({ outage: true, tickMs: 60 * 1000 });
    const now = () => T0 + world.tick * world.tickMs;
    const lastEscalation = () => world.emitted.filter((e) => e.type === "slice.escalated" && e.sliceId === SLICE).at(-1);
    // Run until the loop has re-dispatched and failed again into a backoff window
    // that spans several ticks (attempt counter > 0, so the window gates).
    for (let i = 0; i < 60; i++) {
      await tick(world);
      const e = lastEscalation();
      if (world.spawns.length >= 3 && e?.retryAt && Date.parse(e.retryAt) > now() + 2 * world.tickMs) break;
    }
    const escalated = lastEscalation();
    expect(escalated?.retryAt).toEqual(expect.any(String));
    const retryAt = Date.parse(escalated.retryAt);
    expect(retryAt).toBeGreaterThan(now() + 2 * world.tickMs);

    restart(world);
    expect(world.raw.dispatch_recovery_backoff_until?.[SLICE]).toBe(retryAt);
    expect(served(world)?.remediation?.nextAttemptAt).toBe(escalated.retryAt);
    // Before the recorded time: still backing off, nothing dispatched.
    const spawnsAtRestart = world.spawns.length;
    while (now() + world.tickMs < retryAt) {
      const out = await tick(world);
      expect(decision(out)).toBe("recovery_backoff");
    }
    expect(world.spawns).toHaveLength(spawnsAtRestart);
    // Once it is due, the loop re-dispatches exactly as before the restart.
    await ticks(world, 2);
    expect(world.spawns.length).toBe(spawnsAtRestart + 1);
  });

  it("a held escalation records no retry time, and a fresh dispatch drops a stale one", () => {
    const base = { seq: 1, id: "e", ts: "2026-11-27T00:00:00Z", source: "legate", profile: "march" } as const;
    const folded = foldEvents([
      { ...base, seq: 1, id: "e1", type: "slice.escalated", sliceId: SLICE, reason: "hatchery_dispatch_failed", retryAt: "2026-11-27T01:00:00.000Z" },
      { ...base, seq: 2, id: "e2", type: "slice.escalated", sliceId: SLICE, reason: "hatchery_dispatch_failed",
        failure: { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined" } },
    ] as HeraldEvent[]);
    expect(folded.slices[SLICE].escalationRetryAt).toBeUndefined();
    const rebuilt = rebuildWorkingState(folded, { repo: { path: "/repo" } } as any);
    expect(rebuilt.dispatch_recovery_backoff_until).toBeUndefined();
  });

  it("restart mid-agent_declined hold: still held, and still re-arms on a plan change", async () => {
    const world = makeWorld();
    world.declineAt = new Set(["aaaaaaa1"]);
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(1);

    restart(world);
    await ticks(world, 4);
    expect(world.spawns).toHaveLength(1);

    world.blobs[TASKS] = "aaaaaaa2";
    await ticks(world, 2);
    expect(world.spawns).toHaveLength(2);
    expect(slice(world).stage).toBe("implementing");
  });
});

describe("one remediation per escalation — multi-tick (step 3)", () => {
  const ADA = "ada24ade" + "0".repeat(32);
  const NEXT = "c0ffee00" + "0".repeat(32);

  it("diverged collision: serves Discard and requeue naming the SHA; a confirmed requeue deletes it and the next dispatch succeeds", async () => {
    const world = makeWorld({ branches: new Map([[BRANCH, [ADA]]]) });
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(1);

    const remediation = served(world)?.remediation;
    expect(remediation).toMatchObject({
      action: "requeue",
      destructive: true,
      title: "Discard and requeue",
      discards: { branch: BRANCH, commits: [ADA], commitCount: 1, filesTouched: 13 },
      expectDiscard: { branch: BRANCH, headSha: ADA },
    });
    expect(remediation?.explanation).toContain("`ada24ade`");

    requeueAsServed(world);
    await tick(world);
    // Brood's teardown removed the branch; the same tick re-dispatched the item.
    expect(world.branches.has(BRANCH)).toBe(false);
    expect(world.emitted).toContainEqual({ type: "slice.recovery.requested", sliceId: SLICE, rung: 3 });
    for (let i = 0; i < 3 && slice(world)?.stage !== "implementing"; i++) await tick(world);
    expect(slice(world).stage).toBe("implementing");
    expect(slice(world).worker_session_id).toMatch(/^steward-/);
    expect(world.spawns).toHaveLength(2);
  });

  it("the branch gains a commit between view and confirm: the requeue is refused and nothing is deleted", async () => {
    const world = makeWorld({ branches: new Map([[BRANCH, [ADA]]]) });
    await ticks(world, 2);
    requeueAsServed(world); // confirmed against head ada24ade
    world.branches.set(BRANCH, [ADA, NEXT]); // someone commits before the tick acts

    await tick(world);
    expect(world.branches.get(BRANCH)).toEqual([ADA, NEXT]);
    expect(world.emitted).toContainEqual(expect.objectContaining({ type: "slice.requeue.refused", sliceId: SLICE }));
    expect(world.emitted).not.toContainEqual({ type: "slice.recovery.requested", sliceId: SLICE, rung: 3 });
    expect(slice(world).stage).toBe("escalated");
    expect(world.spawns).toHaveLength(1);
    // The remediation now names what is really there.
    expect(served(world)?.remediation).toMatchObject({
      action: "requeue", destructive: true,
      discards: { commits: [NEXT, ADA], commitCount: 2 },
      expectDiscard: { branch: BRANCH, headSha: NEXT },
    });

    // Confirming the new set goes through.
    requeueAsServed(world);
    await ticks(world, 2);
    expect(world.branches.has(BRANCH)).toBe(false);
    expect(slice(world).stage).toBe("implementing");
  });

  it("no-PR slice, nothing to lose: recover's rung 3 reclaims the workspace and the next dispatch does not collide", async () => {
    // The #745 gap through the ladder: a leftover branch with nothing unpushed.
    // Ticks a minute apart, like the live loop: between auto-retries (backoff
    // >= 2 min) the slice sits escalated, colliding on every attempt.
    const world = makeWorld({ branches: new Map([[BRANCH, []]]), tickMs: 60 * 1000 });
    for (let i = 0; i < 8 && slice(world)?.stage !== "escalated"; i++) await tick(world);
    expect(world.spawns.length).toBeGreaterThanOrEqual(2); // it keeps colliding
    expect(slice(world)).toMatchObject({ stage: "escalated", launch_failure: { class: "branch_collision", retry: "auto" } });
    const attempts = world.spawns.length;

    world.recoverRequests.push(SLICE);
    await tick(world);
    expect(world.branches.has(BRANCH)).toBe(false);
    for (let i = 0; i < 3 && slice(world)?.stage !== "implementing"; i++) await tick(world);
    expect(slice(world).stage).toBe("implementing");
    expect(world.spawns.length).toBe(attempts + 1);
  });

  it("no-PR slice with unpushed commits: recover's rung 3 refuses, the commits stay, the remediation is Discard and requeue", async () => {
    const world = makeWorld({ branches: new Map([[BRANCH, [ADA]]]) });
    await ticks(world, 2);

    world.recoverRequests.push(SLICE);
    const out = await tick(world);
    expect(out.results.recovery.actions).toContainEqual(expect.objectContaining({ action: "recovery-refused", refusal: "unpushed_work" }));
    expect(world.branches.get(BRANCH)).toEqual([ADA]);
    expect(world.emitted).not.toContainEqual({ type: "slice.recovery.requested", sliceId: SLICE, rung: 3 });
    expect(slice(world).stage).toBe("escalated");
    expect(slice(world).recovery_rung).toBeUndefined();
    expect(served(world)?.remediation).toMatchObject({
      action: "requeue", destructive: true, title: "Discard and requeue", expectDiscard: { headSha: ADA },
    });
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(1);
    expect(world.branches.get(BRANCH)).toEqual([ADA]);
  });

  it("agent_declined: Retry now (recover) dispatches exactly once, then holds again on a second decline", async () => {
    const world = makeWorld();
    world.declineAt = new Set(["aaaaaaa1"]);
    await ticks(world, 3);
    expect(world.spawns).toHaveLength(1);
    expect(served(world)?.remediation).toMatchObject({ action: "retry_now", destructive: false, title: "Retry now" });

    world.recoverRequests.push(SLICE);
    await ticks(world, 5);
    // Exactly one more spawn, which declined again: held, no loop, nothing torn down.
    expect(world.spawns).toHaveLength(2);
    expect(slice(world)).toMatchObject({ stage: "escalated", launch_failure: { class: "agent_declined" } });
    expect(slice(world).operator_rearm).toBeUndefined();
    expect(world.emitted).not.toContainEqual({ type: "slice.recovery.requested", sliceId: SLICE, rung: 3 });
    expect(served(world)?.remediation?.action).toBe("retry_now");
  });
});

// Launch failures the fake Hatchery reports here are produced by the real code:
// the real Castra client against a closed port, the real Tessera client with no
// configuration, the real scaffold replaying a recorded expired codex login. The
// job error carries the class and the fixed text Hatchery derives from them.
const RECORDED_EXPIRED_LOGIN = fs.readFileSync(path.resolve(
  import.meta.dirname,
  "../../templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/20260603-39888a/spawn-output.log",
), "utf-8").trimEnd();

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** Classify a real thrown error the way Hatchery's catch does, into the job error it reports. */
async function realLaunchFailure(stage: "manager_launch" | "pin_base", produce: () => Promise<unknown>) {
  const err = await produce().then(() => { throw new Error("expected the launch step to fail"); }, (e: unknown) => e);
  const failure = classifyLaunchThrow(err, stage)!;
  return { message: integrationDiagnostic("spawn_failed", failure.class), failure };
}

const TESSERA_KEYS = ["MARCH_TESSERA_URL", "MARCH_TESSERA_CLIENT_KEY", "MARCH_TESSERA_CLIENT_KEY_FILE", "MARCH_TESSERA_GH_TOKEN_FALLBACK"];

async function withoutTessera<T>(work: () => Promise<T>): Promise<T> {
  const saved = TESSERA_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of TESSERA_KEYS) delete process.env[key];
  try {
    return await work();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Fail every spawn with `error` for 4 ticks, then heal. Returns what the
 * operator was served while it was escalated.
 */
async function failThenHeal(error: { message: string; failure: LaunchFailure }) {
  const world = makeWorld({ failWith: error });
  const served_: any[] = [];
  const outs: any[] = [];
  for (let i = 0; i < 4; i++) {
    outs.push(await tick(world));
    if (slice(world)?.stage === "escalated") served_.push({ note: slice(world).last_action_note, remediation: served(world)?.remediation });
  }
  const escalations = world.emitted.filter((e) => e.type === "slice.escalated" && e.failure?.class === error.failure.class);
  const attempts = world.spawns.length;
  world.failWith = undefined;
  for (let i = 0; i < 6 && slice(world)?.stage !== "implementing"; i++) await tick(world);
  return { world, served: served_, outs, escalations, attempts };
}

describe("launch-failure classes produced by the real Hatchery code — multi-tick", () => {
  it("castra_error (real Castra client, closed port): retried with backoff, then the dispatch reaches a steward", async () => {
    const port = await closedPort();
    const error = await realLaunchFailure("manager_launch", () => launchAgentDeckManager(
      { repoPath: "/repo", spawnId: "20261129-c0ffee", branch: "smithy/cut/x", title: "t", group: GROUP, profile: "default" },
      new CastraClient({ baseUrl: `http://127.0.0.1:${port}`, token: "t" }),
    ));
    expect(error).toEqual({
      message: "Castra could not launch the Steward session.",
      failure: { class: "castra_error", retry: "auto", reason: "castra_error" },
    });
    const run = await failThenHeal(error);
    expect(run.escalations.length).toBeGreaterThanOrEqual(2);
    expect(run.attempts).toBeGreaterThanOrEqual(2);
    expect(run.served[0]).toMatchObject({
      note: "NEED: Hatchery dispatch failed: Castra could not launch the Steward session.",
      remediation: { action: "none", title: "Retrying automatically", explanation: expect.stringContaining("(castra error)") },
    });
    expect(slice(run.world).stage).toBe("implementing");
  });

  it("auth from Tessera (real client, unconfigured): Fix the credential, retried per slice; the spawn breaker never opens", async () => {
    const error = await withoutTessera(() => realLaunchFailure("pin_base", () => readHatcheryGitHubDefaultBranch("march-lane/fixture", SLICE)));
    expect(error).toEqual({
      message: "A credential is missing or was rejected (Tessera, or the agent's login).",
      failure: { class: "auth", retry: "auto", reason: "tessera:unconfigured" },
    });
    const run = await failThenHeal(error);
    expect(run.attempts).toBeGreaterThanOrEqual(2);
    expect(run.served[0]).toMatchObject({
      note: "NEED: Hatchery dispatch failed: A credential is missing or was rejected (Tessera, or the agent's login).",
      remediation: { action: "none", title: "Fix the credential", explanation: expect.stringContaining("Tessera has no credential configured") },
    });
    // Finding: the breaker counts only agent-output auth. An unconfigured Tessera
    // fails every spawn, yet nothing stops dispatch stack-wide; each slice backs off.
    for (const out of run.outs) expect(out.results.dispatch.hardDownFailures).toBeUndefined();
    expect(slice(run.world).stage).toBe("implementing");
  });

  it.skipIf(!canRunSpawnScaffold)("auth from the agent (real scaffold, recorded expired codex login): Fix the credential, then the dispatch reaches a steward", async () => {
    const { logs } = captureSpawnRun({
      backend: codexBackend,
      agentScript: ["cat > /dev/null", "cat <<'RECORDED'", RECORDED_EXPIRED_LOGIN, "RECORDED"].join("\n"),
    });
    const reason = classifyAgentFailure(logs);
    expect(reason).toBe("auth");
    const cls = classForAgentFailure(reason as "auth");
    const error = { message: integrationDiagnostic("spawn_failed", cls), failure: { class: cls, retry: DEFAULT_RETRY_POLICY[cls], reason: cls } };
    const run = await failThenHeal(error);
    expect(run.served[0]).toMatchObject({
      note: "NEED: Hatchery dispatch failed: A credential is missing or was rejected (Tessera, or the agent's login).",
      remediation: { action: "none", title: "Fix the credential" },
    });
    expect(slice(run.world).stage).toBe("implementing");
  });
});
