/**
 * @l1 @deterministic @ci
 *
 * Real-git guarded teardown (launch-failure recovery, handoff 03b): Brood's ACTUAL
 * teardown (`teardownSession` + the host substrate's branch-loss read and exact-path
 * workspace removal, #155) re-checks a confirmed discard after stopping every
 * writer, and deletes the branch only by compare-and-delete against the head it
 * read. Only Docker (compute) and Castra (steward removal) are stubbed; git, the
 * Brood registry and the teardown are real.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteAvailable } from "./sqlite.js";
import { SessionStore } from "./store.js";
import { DISCARD_REFUSED_PREFIX, teardownSession, type TeardownDeps } from "./teardown.js";
import { hostTeardownSubstrate, type TeardownSubstrate } from "./substrate.js";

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
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd, env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, killSignal: "SIGKILL",
  }).trim();

const tmp: string[] = [];
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop()!, { recursive: true, force: true });
});

const commit = (worktreePath: string, file: string): string => {
  fs.writeFileSync(path.join(worktreePath, file), file + "\n");
  git(worktreePath, "add", file);
  git(worktreePath, "commit", "-q", "-m", file);
  return git(worktreePath, "rev-parse", "HEAD");
};

/**
 * A repo on `main` and a tracked steward group whose `feature/` branch and
 * worktree hold one unpushed commit: the discard set the operator confirmed.
 */
function world() {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "brood-guarded-teardown-")));
  tmp.push(parent);
  const repo = path.join(parent, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "initial");
  const branch = "feature/smithy/x";
  const worktreePath = path.join(parent, "worktrees", "x");
  git(repo, "worktree", "add", "-q", "-b", branch, worktreePath, "main");
  const confirmed = commit(worktreePath, "work.txt");

  const home = path.join(parent, "home");
  fs.mkdirSync(home);
  const store = new SessionStore({ dbPath: ":memory:" });
  const id = "requeue-steward";
  store.register({
    id, kind: "steward", status: "running", agentDeckSessionId: id, profile: "march",
    repoPath: repo, worktreePath, branch,
  });
  // No containers on this host; Git and the workspace removal are the real ones.
  const substrate: TeardownSubstrate = {
    ...hostTeardownSubstrate,
    stopCompute: async () => ({ outcome: "absent" as const }),
    removeCompute: async () => {},
  };
  const deps = (over: Partial<TeardownDeps> = {}): TeardownDeps => ({
    homeDir: home,
    substrate,
    removeSteward: async () => ({ outcome: "absent" as const, removedIds: [] }),
    ...over,
  });
  const branchHead = (): string | undefined => {
    try {
      return git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch);
    } catch {
      return undefined;
    }
  };
  return { repo, branch, worktreePath, confirmed, store, id, substrate, deps, branchHead };
}

describe.skipIf(!sqliteAvailable)("guarded teardown through Brood's real exact-path teardown", () => {
  it("deletes the branch and worktree when the unpushed head is the confirmed one", async () => {
    const w = world();
    const result = await teardownSession(w.store, w.id, {
      force: true, expectDiscard: { branch: w.branch, headSha: w.confirmed },
    }, w.deps());

    expect(result.status).toBe("torndown");
    expect(result.refusal).toBeUndefined();
    expect(w.branchHead()).toBeUndefined();
    expect(fs.existsSync(w.worktreePath)).toBe(false);
    w.store.close();
  });

  it("refuses when the branch gains a commit after the request: branch, worktree and commit stay", async () => {
    const w = world();
    let landed = "";
    // A steward Herald had not observed keeps writing until Brood stops it.
    const deps = w.deps({
      removeSteward: async () => {
        landed = commit(w.worktreePath, "late.txt");
        return { outcome: "removed" as const, removedIds: [w.id] };
      },
    });

    const result = await teardownSession(w.store, w.id, {
      force: true, expectDiscard: { branch: w.branch, headSha: w.confirmed },
    }, deps);

    expect(result.status).toBe("tearing-down");
    expect(result.refusal).toMatchObject({
      reason: "discard_moved", branch: w.branch, observedHead: landed, commitCount: 2,
    });
    expect(result.steps.find((s) => s.step === "branch")?.detail?.startsWith(DISCARD_REFUSED_PREFIX)).toBe(true);
    expect(w.branchHead()).toBe(landed);
    expect(git(w.repo, "rev-list", "--count", "main.." + w.branch)).toBe("2");
    expect(fs.existsSync(path.join(w.worktreePath, "late.txt"))).toBe(true);
    w.store.close();
  });

  it("refuses an unpushed commit when the discard was confirmed as nothing", async () => {
    const w = world();
    const result = await teardownSession(w.store, w.id, {
      force: true, expectDiscard: { branch: w.branch, headSha: null },
    }, w.deps());

    expect(result.refusal?.reason).toBe("discard_moved");
    expect(w.branchHead()).toBe(w.confirmed);
    expect(fs.existsSync(w.worktreePath)).toBe(true);
    w.store.close();
  });

  it("compare-and-delete keeps a commit that lands after the check passed", async () => {
    const w = world();
    let landed = "";
    // The check has passed by the worktree step. Land a commit on the branch
    // before the worktree goes, as a writer the check could not see would.
    const deps = w.deps({
      substrate: {
        ...w.substrate,
        removeWorkspace: async (repo, target, signal) => {
          if (target.worktreePath) landed = commit(w.worktreePath, "racing.txt");
          return w.substrate.removeWorkspace(repo, target, signal);
        },
      },
    });

    const result = await teardownSession(w.store, w.id, {
      force: true, expectDiscard: { branch: w.branch, headSha: w.confirmed },
    }, deps);

    expect(result.status).toBe("tearing-down");
    expect(result.refusal).toMatchObject({ reason: "discard_moved", branch: w.branch, observedHead: landed });
    expect(w.branchHead()).toBe(landed);
    expect(git(w.repo, "cat-file", "-t", landed)).toBe("commit");
    w.store.close();
  });

  it("without expectDiscard, deletes the branch and its unpushed commit exactly as today", async () => {
    const w = world();
    const result = await teardownSession(w.store, w.id, { force: true }, w.deps());

    expect(result.status).toBe("torndown");
    expect(result.refusal).toBeUndefined();
    expect(w.branchHead()).toBeUndefined();
    expect(fs.existsSync(w.worktreePath)).toBe(false);
    w.store.close();
  });
});
