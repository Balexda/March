/**
 * @l1 @deterministic @ci
 *
 * The parked-spawn cap and inventory against real git: worktrees and branches
 * parked aside the way `parkSpawnWorktree` leaves them, with manifests shaped
 * like the live ones. Pre-#752 manifests carry no `repoPath`, `failureClass` or
 * `parkedAt`; current ones do.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capParkedSpawns, writeParkedSpawnManifest } from "./spawn-handoff.js";
import { inventoryParkedSpawns, legacyParkedFailureClass, parkedManifestDir, removeParkedWorktree } from "./parked.js";

const tmp: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf-8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

function repo(): string {
  const dir = tmpDir("parked-repo-");
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.ts"), "base\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

const CASTRA_DOWN = "Castra session send failed: Could not reach Castra at http://castra:9264: fetch failed";
const AUTH = "Spawn 20260705-0a0a0a agent failure (exit 1); manager prompt was not sent. [agent_failure_reason=auth] Logs: /x/spawn-output.log";

interface Park { spawnId: string; worktree: string; branch: string; file: string }

/** Park a worktree aside like `parkSpawnWorktree` and write a pre-#752 manifest. */
function legacyPark(
  dir: string, home: string, parent: string,
  o: { spawnId: string; sliceId: string; profile?: string; stage?: string; error?: string; mtime: Date; dirty?: boolean },
): Park {
  const branch = `parked/${o.spawnId}/smithy/forge/${o.sliceId}`;
  const worktree = path.join(parent, `feature-smithy-forge-${o.sliceId}-parked-${o.spawnId}`);
  git(dir, "worktree", "add", "-q", "-b", branch, worktree);
  // An applied worker patch nobody committed (the "message not delivered" shape).
  if (o.dirty) fs.writeFileSync(path.join(worktree, "a.ts"), "applied worker patch\n");
  const file = writeParkedSpawnManifest(home, {
    spawnId: o.spawnId,
    sliceId: o.sliceId,
    profile: o.profile ?? "march",
    stage: o.stage ?? "steward_send",
    error: o.error ?? CASTRA_DOWN,
    containerId: "6e6888d708cb",
    originalBranch: `feature/smithy/forge/${o.sliceId}`,
    originalWorktreePath: path.join(parent, `feature-smithy-forge-${o.sliceId}`),
    parkedBranch: branch,
    parkedWorktreePath: worktree,
    worktreeMoved: true,
    branchRenamed: true,
    artifactsDir: `/home/x/.march/logs/hatchery-spawns/${o.spawnId}`,
  })!;
  fs.utimesSync(file, o.mtime, o.mtime);
  return { spawnId: o.spawnId, worktree, branch, file };
}

const exists = (dir: string, p: Park) => fs.existsSync(p.worktree) && git(dir, "branch", "--list", p.branch) !== "";
const gone = (dir: string, p: Park) => !fs.existsSync(p.worktree) && git(dir, "branch", "--list", p.branch) === "";
const noDocker = { removeContainer: () => {}, removeImage: () => {} };

describe("legacy parked failure class", () => {
  it("pools by stage and normalized reason, keeping agent failure reasons apart", async () => {
    expect(legacyParkedFailureClass("steward_send", CASTRA_DOWN)).toBe("legacy:steward_send:castra_error");
    expect(legacyParkedFailureClass("steward_send", CASTRA_DOWN.replace("fetch failed", "The operation was aborted due to timeout")))
      .toBe("legacy:steward_send:castra_error");
    expect(legacyParkedFailureClass("container_run", AUTH)).toBe("legacy:container_run:agent_failure_auth");
    expect(legacyParkedFailureClass("container_run", AUTH.replace("auth", "other"))).toBe("legacy:container_run:agent_failure_other");
    expect(legacyParkedFailureClass("pin_base", "Hatchery GitHub read failed (tessera:unconfigured)"))
      .toBe("legacy:pin_base:tessera:unconfigured");
    expect(legacyParkedFailureClass(undefined, undefined)).toBe("legacy:unknown:other");
  });
});

describe("parked spawn cap over pre-#752 parks", () => {
  it("keeps the first and latest by manifest mtime, never a dirty worktree, and only this profile's parks", async () => {
    const dir = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    const slice = "smithy-persona-command-us4-s2-forge";
    // Spawn ids sort opposite to park time, so ordering must come from mtime.
    const parks = [
      legacyPark(dir, home, parent, { spawnId: "20260705-ffff01", sliceId: slice, mtime: new Date("2026-07-05T01:00:00Z") }),
      legacyPark(dir, home, parent, { spawnId: "20260705-eeee02", sliceId: slice, mtime: new Date("2026-07-05T02:00:00Z") }),
      legacyPark(dir, home, parent, { spawnId: "20260705-dddd03", sliceId: slice, mtime: new Date("2026-07-05T03:00:00Z"), dirty: true }),
      legacyPark(dir, home, parent, { spawnId: "20260705-cccc04", sliceId: slice, mtime: new Date("2026-07-05T04:00:00Z") }),
      legacyPark(dir, home, parent, { spawnId: "20260705-bbbb05", sliceId: slice, mtime: new Date("2026-07-05T05:00:00Z") }),
    ];
    // A different legacy class for the same slice is its own (single-entry) pool.
    const auth = legacyPark(dir, home, parent, {
      spawnId: "20260705-aaaa06", sliceId: slice, stage: "container_run", error: AUTH, mtime: new Date("2026-07-05T03:30:00Z"),
    });
    // Another profile's legacy parks of the same slice stay, whatever their count.
    const foreign = [1, 2, 3].map((i) => legacyPark(dir, home, parent, {
      spawnId: `20260705-0f0f0${i}`, sliceId: slice, profile: "smithy", mtime: new Date(Date.UTC(2026, 6, 5, i, 10)),
    }));

    const containers: string[] = [];
    // The cap runs when some OTHER slice parks; the sweep reaches the legacy pool.
    const result = await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: "tessera-us3-s1-forge", failureClass: "worker_exit" },
      { removeContainer: (id) => containers.push(id), removeImage: () => {} },
    );

    expect(result.removed.sort()).toEqual([parks[1].spawnId, parks[3].spawnId].sort());
    expect(result.kept).toEqual([parks[2].spawnId]);
    expect(containers.sort()).toEqual(result.removed.sort());
    for (const p of [parks[1], parks[3]]) {
      expect(gone(dir, p)).toBe(true);
      expect(fs.existsSync(p.file)).toBe(false);
    }
    // First and latest by mtime, the dirty park (with its patch), the other class
    // and the other profile all stay, manifests included.
    for (const p of [parks[0], parks[4], parks[2], auth, ...foreign]) {
      expect(exists(dir, p)).toBe(true);
      expect(fs.existsSync(p.file)).toBe(true);
    }
    expect(fs.readFileSync(path.join(parks[2].worktree, "a.ts"), "utf-8")).toBe("applied worker patch\n");

    // Idempotent: nothing more to remove, and the dirty park is still reported.
    expect(await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: "tessera-us3-s1-forge", failureClass: "worker_exit" }, noDocker,
    )).toEqual({ removed: [], kept: [parks[2].spawnId] });
  });

  it("caps the park's own pool in full but other pools only up to the sweep budget", async () => {
    const dir = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    const own = "tessera-us3-s1-forge";
    for (let i = 0; i < 5; i++) {
      const spawnId = `20261129-00000${i}`;
      const branch = `parked/${spawnId}/smithy/forge/t`;
      const worktree = path.join(parent, `t-parked-${spawnId}`);
      git(dir, "worktree", "add", "-q", "-b", branch, worktree);
      writeParkedSpawnManifest(home, {
        spawnId, sliceId: own, profile: "march", repoPath: dir, failureClass: "worker_exit",
        parkedAt: new Date(Date.UTC(2026, 10, 29, i)).toISOString(), parkedBranch: branch, parkedWorktreePath: worktree,
      });
    }
    const legacy = [0, 1, 2, 3, 4].map((i) => legacyPark(dir, home, parent, {
      spawnId: `20260705-1111${i}0`, sliceId: "old-us1-s1-forge", mtime: new Date(Date.UTC(2026, 6, 5, i)),
    }));

    const result = await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: own, failureClass: "worker_exit", sweepBudget: 1, sweepOffset: 0 },
      noDocker,
    );
    // Own pool: 3 removed. Legacy pool: only one of its three, the oldest middle.
    expect(result.removed).toEqual(["20261129-000001", "20261129-000002", "20261129-000003", legacy[1].spawnId]);
    expect(gone(dir, legacy[1])).toBe(true);
    for (const p of [legacy[2], legacy[3]]) expect(exists(dir, p)).toBe(true);

    // The next park drains the rest of the backlog.
    expect((await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: own, failureClass: "worker_exit" }, noDocker,
    )).removed.sort()).toEqual([legacy[2].spawnId, legacy[3].spawnId].sort());
  });

  it("bounds inspection of other pools, and a later sweep starting elsewhere gets past kept parks", async () => {
    const dir = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    // Two other pools of four: two middles each. The first pool's middles are dirty.
    const a = [0, 1, 2, 3].map((i) => legacyPark(dir, home, parent, {
      spawnId: `20260705-5555${i}0`, sliceId: "a-us1-s1-forge", mtime: new Date(Date.UTC(2026, 6, 5, i)), dirty: i === 1 || i === 2,
    }));
    const b = [0, 1, 2, 3].map((i) => legacyPark(dir, home, parent, {
      spawnId: `20260705-6666${i}0`, sliceId: "b-us1-s1-forge", mtime: new Date(Date.UTC(2026, 6, 5, i)),
    }));
    const input = { repoPath: dir, homeDir: home, profile: "march", sliceId: "z", failureClass: "worker_exit", sweepInspectBudget: 2 };

    // From the start: the budget is spent on the two dirty parks and nothing is removed.
    expect(await capParkedSpawns({ ...input, sweepOffset: 0 }, noDocker))
      .toEqual({ removed: [], kept: [a[1].spawnId, a[2].spawnId] });
    // Starting elsewhere reaches the removable ones.
    expect((await capParkedSpawns({ ...input, sweepOffset: 2 }, noDocker)).removed)
      .toEqual([b[1].spawnId, b[2].spawnId]);

    // A slow check spends the time budget: no further inspection starts.
    let calls = 0;
    let clock = 0;
    const slow = await capParkedSpawns(
      { ...input, sweepInspectBudget: 10, sweepTimeBudgetMs: 1_000, sweepOffset: 0, now: () => clock },
      { ...noDocker, worktreeState: async () => { calls++; clock += 5_000; return "unknown"; } },
    );
    expect(calls).toBe(1);
    expect(slow.removed).toEqual([]);
  });

  it("keeps a park that became dirty after it was classified clean", async () => {
    const dir = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    // All three look clean when classified; the middle one is dirty by removal time.
    const parks = [0, 1, 2].map((i) => legacyPark(dir, home, parent, {
      spawnId: `20260705-7777${i}0`, sliceId: "r-us1-s1-forge", mtime: new Date(Date.UTC(2026, 6, 5, i)), dirty: i === 1,
    }));
    const result = await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: "z", failureClass: "worker_exit", sweepOffset: 0 },
      { ...noDocker, worktreeState: async () => "clean" },
    );
    expect(result).toEqual({ removed: [], kept: [parks[1].spawnId] });
    expect(exists(dir, parks[1])).toBe(true);
    expect(fs.existsSync(parks[1].file)).toBe(true);
    expect(fs.readFileSync(path.join(parks[1].worktree, "a.ts"), "utf-8")).toBe("applied worker patch\n");
  });

  it("never removes a park whose worktree belongs to another repo", async () => {
    const dir = repo();
    const other = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    // Legacy manifests of profile "march" whose worktrees live in another repo.
    const parks = [0, 1, 2].map((i) => legacyPark(other, home, parent, {
      spawnId: `20260705-2222${i}0`, sliceId: "x-us1-s1-forge", mtime: new Date(Date.UTC(2026, 6, 5, i)),
    }));
    const result = await capParkedSpawns(
      { repoPath: dir, homeDir: home, profile: "march", sliceId: "y", failureClass: "worker_exit" }, noDocker,
    );
    expect(result).toEqual({ removed: [], kept: [parks[1].spawnId] });
    expect(exists(other, parks[1])).toBe(true);
  });
});

describe("parked worktree removal", () => {
  it("counts a branch as deleted only when git confirms it is gone", async () => {
    const dir = repo();
    const missing = path.join(tmpDir("parked-gone-"), "nope");
    // Confirmed absent: nothing to delete.
    expect(await removeParkedWorktree(dir, { worktreePath: missing, branch: "parked/none" }))
      .toEqual({ worktreeRemoved: true, branchDeleted: true });
    // The lookup fails (not a git repo): not confirmed, so the manifest must stay.
    expect(await removeParkedWorktree(tmpDir("parked-nogit-"), { worktreePath: missing, branch: "parked/none" }))
      .toEqual({ worktreeRemoved: true, branchDeleted: false });
    // Present: deleted.
    git(dir, "branch", "parked/here");
    expect(await removeParkedWorktree(dir, { branch: "parked/here" })).toEqual({ worktreeRemoved: true, branchDeleted: true });
    expect(git(dir, "branch", "--list", "parked/here")).toBe("");
  });
});

describe("parked spawn inventory", () => {
  it("counts parks per profile by worktree state, legacy ones included", async () => {
    const dir = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    legacyPark(dir, home, parent, { spawnId: "20260705-300001", sliceId: "a", mtime: new Date("2026-07-05T01:00:00Z"), dirty: true });
    legacyPark(dir, home, parent, { spawnId: "20260705-300002", sliceId: "b", mtime: new Date("2026-07-05T02:00:00Z") });
    const gonePark = legacyPark(dir, home, parent, { spawnId: "20260705-300003", sliceId: "c", mtime: new Date("2026-07-05T03:00:00Z") });
    git(dir, "worktree", "remove", "--force", gonePark.worktree);
    legacyPark(dir, home, parent, {
      spawnId: "20260705-300004", sliceId: "d", profile: "smithy", mtime: new Date("2026-07-05T04:00:00Z"), dirty: true,
    });
    fs.writeFileSync(path.join(parkedManifestDir(home), "broken.json"), "{");

    const inv = await inventoryParkedSpawns({ homeDir: home, repoPaths: { march: dir } });
    expect(inv.profiles.march).toEqual({ total: 3, dirty: 1, clean: 1, missing: 1, foreign: 0, unknown: 0 });
    // No repo known for smithy: the worktree is still checked for changes.
    expect(inv.profiles.smithy).toEqual({ total: 1, dirty: 1, clean: 0, missing: 0, foreign: 0, unknown: 0 });
    expect(inv.parked.map((r) => [r.spawnId, r.worktree])).toEqual([
      ["20260705-300001", "dirty"], ["20260705-300002", "clean"], ["20260705-300003", "missing"], ["20260705-300004", "dirty"],
    ]);
    expect(inv.parked[0]).toMatchObject({ legacy: true, failureClass: "legacy:steward_send:castra_error", parkedAt: "2026-07-05T01:00:00.000Z" });

    const marchOnly = await inventoryParkedSpawns({ homeDir: home, profile: "march", repoPaths: { march: dir } });
    expect(Object.keys(marchOnly.profiles)).toEqual(["march"]);
  });

  it("treats parks as this repo's when the profile checkout is itself a linked worktree", async () => {
    const dir = repo();
    const other = repo();
    const home = tmpDir("parked-home-");
    const parent = tmpDir("parked-wt-");
    // The profile's repoPath is a linked worktree: its `.git` is a pointer file.
    const profileCheckout = path.join(tmpDir("parked-profile-"), "March");
    git(dir, "worktree", "add", "-q", "-b", "profile-checkout", profileCheckout);
    expect(fs.statSync(path.join(profileCheckout, ".git")).isFile()).toBe(true);
    legacyPark(dir, home, parent, { spawnId: "20260705-400001", sliceId: "a", mtime: new Date("2026-07-05T01:00:00Z"), dirty: true });
    legacyPark(dir, home, parent, { spawnId: "20260705-400002", sliceId: "b", mtime: new Date("2026-07-05T02:00:00Z") });
    legacyPark(other, home, parent, { spawnId: "20260705-400003", sliceId: "c", mtime: new Date("2026-07-05T03:00:00Z") });

    const inv = await inventoryParkedSpawns({ homeDir: home, repoPaths: { march: profileCheckout } });
    expect(inv.parked.map((r) => [r.spawnId, r.worktree])).toEqual([
      ["20260705-400001", "dirty"], ["20260705-400002", "clean"], ["20260705-400003", "foreign"],
    ]);
  });
});
