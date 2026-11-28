/**
 * @l1 @deterministic @ci
 *
 * Real-git requeue (launch-failure recovery plan, "Real-git test"): a leftover
 * `feature/` branch and worktree holding an unpushed commit — the shape a failed
 * spawn leaves behind — is removed by an operator requeue through Brood's ACTUAL
 * exact-path teardown (`teardownSession` + the host substrate's workspace
 * removal, #155), and afterwards the dispatch's `git worktree add -b` for the
 * same branch does not collide. Only Docker (compute) and Castra (steward
 * removal) are stubbed; git, the Brood registry and the teardown are real.
 *
 * Also proves the confirmation: a requeue confirmed against an older head is
 * refused and leaves the branch and the commit intact.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply, assess } from "./handlers/requeue.js";
import type { HandlerContext, LoopState } from "./state/types.js";
import { dispatchBranch, dispatchSliceId } from "./pure/dispatch-id.js";
import { managerWorkspace } from "./pure/session.js";
import { lostWorkOnDelete } from "../../hatchery/launch-failure-evidence.js";
import { findWorktreePathForBranch } from "../../hatchery/orphan-branch.js";
import { sqliteAvailable } from "../../brood/service/sqlite.js";
import { SessionStore } from "../../brood/service/store.js";
import { teardownSession } from "../../brood/service/teardown.js";
import { hostTeardownSubstrate } from "../../brood/service/substrate.js";

const ITEM = {
  path: "specs/x/x.tasks.md",
  parent_path: "specs/x/x.spec.md",
  next_action: { command: "smithy.forge", arguments: ["specs/x/x.tasks.md", "1"] },
};
const SLICE = dispatchSliceId(ITEM);

// Drop inherited repo-location variables so the fixture's git only ever touches
// its own temp repo.
const REPO_LOCATION_VARS = new Set([
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX",
]);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !REPO_LOCATION_VARS.has(k))),
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL" }).trim();

const tmp: string[] = [];
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop()!, { recursive: true, force: true });
});

/** A repo on `main` plus the failed spawn's leftover: its `feature/` branch +
 *  worktree at agent-deck's path, holding one unpushed commit. */
function leftoverWorld() {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "requeue-real-git-")));
  tmp.push(parent);
  const repo = path.join(parent, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "initial");

  const slice: any = {
    kind: "smithy", stage: "escalated", escalated_reason: "hatchery_dispatch_failed",
    branch: dispatchBranch(ITEM), actual_branch: null, worktree_path: null, worker_session_id: null, pr: null,
  };
  const { branch, worktreePath } = managerWorkspace(slice, repo);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, worktreePath, "main");
  fs.writeFileSync(path.join(worktreePath, "work.txt"), "unpushed\n");
  git(worktreePath, "add", "work.txt");
  git(worktreePath, "commit", "-q", "-m", "steward work");
  const head = git(worktreePath, "rev-parse", "HEAD");

  const home = path.join(parent, "home");
  fs.mkdirSync(home);
  const store = new SessionStore({ dbPath: ":memory:" });
  const teardownDeps = {
    homeDir: home,
    // No containers on this host; the workspace removal is the real one.
    substrate: { ...hostTeardownSubstrate, stopCompute: async () => ({ outcome: "absent" as const }), removeCompute: async () => {} },
    removeSteward: async () => ({ outcome: "absent" as const, sessionIds: [] }),
  };
  const ctx = {
    meta: { profile: "march", processor_name: "loop" } as any,
    ts: "2026-11-28T00:00:00.000Z",
    castra: { removeSession: vi.fn(async () => ({ removed: true })) } as any,
    broodRegister: async (input: any) => {
      store.register(input);
      return { ok: true, detail: "registered" };
    },
    broodTeardown: async (id: string, opts: any) => {
      try {
        await teardownSession(store, id, { force: opts?.force === true }, teardownDeps as any);
        return { ok: true, notTracked: false, detail: "torn down" };
      } catch (err: any) {
        return { ok: false, notTracked: /not found|unknown/i.test(String(err?.message)), detail: String(err?.message ?? err) };
      }
    },
    emitTransition: vi.fn(),
    emit: vi.fn(),
    log: vi.fn(),
  } as unknown as HandlerContext;
  const state = (request: any): LoopState => ({
    ts: ctx.ts, statePresent: true, stateError: null,
    raw: { slices: { [SLICE]: slice }, archived_slices: {} },
    slices: undefined as any, archived: {}, repoPath: repo, workerGroup: "g",
    sessions: [], sessionsById: new Map(), workers: {} as any,
    smithy: { ok: true, ready: [ITEM] } as any, perSlice: {},
    requeueRequests: [{ sliceId: SLICE, seq: 1, closePr: false, ...request }],
  } as any);
  const deps = {
    closePr: async () => {},
    deleteRemoteBranch: async () => false,
    findWorktreeForBranch: (r: string, b: string) => findWorktreePathForBranch(r, b),
    lostWork: (r: string, b: string) => lostWorkOnDelete(r, b),
  };
  const branchExists = () => {
    try {
      git(repo, "show-ref", "--verify", "--quiet", "refs/heads/" + branch);
      return true;
    } catch {
      return false;
    }
  };
  return { repo, slice, branch, worktreePath, head, ctx, state, deps, branchExists };
}

describe.skipIf(!sqliteAvailable)("requeue through Brood's real exact-path teardown", () => {
  it("removes the leftover branch + worktree holding an unpushed commit, and the next dispatch does not collide", async () => {
    const w = leftoverWorld();
    // What the remediation would have shown the operator.
    expect(lostWorkOnDelete(w.repo, w.branch)).toMatchObject({ exists: true, commitCount: 1, commits: [w.head] });

    const s = w.state({ expectDiscard: { branch: w.branch, headSha: w.head } });
    s.slices = s.raw.slices;
    const res = await apply(assess(s), w.ctx, s, w.deps);
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "requeue-done", confirmed: true }));
    expect(w.branchExists()).toBe(false);
    expect(fs.existsSync(w.worktreePath)).toBe(false);

    // The fresh dispatch: agent-deck creates the same branch + worktree again.
    expect(() => git(w.repo, "worktree", "add", "-q", "-b", w.branch, w.worktreePath, "main")).not.toThrow();
  });

  it("refuses a requeue confirmed against an older head: the branch and the commit stay", async () => {
    const w = leftoverWorld();
    const older = git(w.repo, "rev-parse", "main"); // not the unpushed head
    fs.writeFileSync(path.join(w.worktreePath, "more.txt"), "more\n");

    const s = w.state({ expectDiscard: { branch: w.branch, headSha: older } });
    s.slices = s.raw.slices;
    const res = await apply(assess(s), w.ctx, s, w.deps);
    expect(res.actions).toContainEqual(expect.objectContaining({ action: "requeue-refused" }));
    expect(w.branchExists()).toBe(true);
    expect(git(w.repo, "rev-parse", w.branch)).toBe(w.head);
    expect(fs.existsSync(path.join(w.worktreePath, "work.txt"))).toBe(true);
    expect(w.slice.unpushed_work).toMatchObject({ branch: w.branch, commitCount: 1, commits: [w.head] });
  });
});
