/**
 * Parked failed spawns (#460, #752): reading the forensic manifests under
 * `~/.march/hatchery/parked/` and the state of the worktree each one kept.
 *
 * Two manifest shapes exist on disk. Parks since #752 record `repoPath`,
 * `failureClass` and `parkedAt`. Older parks ("legacy") record none of the
 * three. A legacy park is grouped under a legacy class built from its stage and
 * normalized error, is assumed to belong to its profile's repo, and is ordered
 * by the manifest file's mtime. That way the per-slice cap and the
 * uncommitted-patch report cover both shapes.
 *
 * Everything here reads. Removal stays in `pruneParkedSpawns`
 * (`spawn-handoff.ts`), which removes by exact path only (#155).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatchReasonCode } from "./dispatch-reason.js";

/** Directory holding the forensic manifests for parked failed spawns (#460). */
export function parkedManifestDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".march", "hatchery", "parked");
}

/** One parked spawn, normalized across the legacy and current manifest shapes. */
export interface ParkedSpawn {
  readonly file: string;
  readonly spawnId: string;
  readonly sliceId: string;
  readonly profile: string;
  /** The repo the park belongs to; undefined on a legacy manifest. */
  readonly repoPath?: string;
  /** `failureClass`, or `legacy:<stage>:<reason>` for a legacy manifest. */
  readonly failureClass: string;
  /** True when the manifest predates #752 (no `failureClass`/`repoPath`/`parkedAt`). */
  readonly legacy: boolean;
  /** `parkedAt`, or the manifest's mtime for a legacy manifest (ISO). */
  readonly parkedAt: string;
  readonly stage?: string;
  /** Only what the park actually moved aside; a failed move left the canonical
   *  names in place, which nothing here may touch. */
  readonly parkedBranch?: string;
  readonly parkedWorktreePath?: string;
}

/**
 * The class a legacy park is pooled under: `legacy:<stage>:<reason>`. The
 * reason is the bounded dispatch reason code of the recorded error. An agent
 * failure's `[agent_failure_reason=…]` tag is kept, so auth and other agent
 * failures stay apart.
 */
export function legacyParkedFailureClass(stage: unknown, error: unknown): string {
  const text = typeof error === "string" ? error : "";
  const agent = /\[agent_failure_reason=([a-z_]{1,32})\]/i.exec(text);
  const reason = agent ? "agent_failure_" + agent[1].toLowerCase() : dispatchReasonCode(text);
  const st = typeof stage === "string" && /^[a-z_]{1,32}$/.test(stage) ? stage : "unknown";
  return `legacy:${st}:${reason}`;
}

/** Parse one manifest file; undefined when unreadable or missing a spawn/slice id. */
export function readParkedManifest(file: string): ParkedSpawn | undefined {
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof m?.spawnId !== "string" || typeof m?.sliceId !== "string") return undefined;
    const legacy = typeof m.failureClass !== "string";
    const parkedAt = typeof m.parkedAt === "string" ? m.parkedAt : fs.statSync(file).mtime.toISOString();
    return {
      file,
      spawnId: m.spawnId,
      sliceId: m.sliceId,
      profile: typeof m.profile === "string" ? m.profile : "",
      ...(typeof m.repoPath === "string" && { repoPath: m.repoPath }),
      failureClass: legacy ? legacyParkedFailureClass(m.stage, m.error) : m.failureClass,
      legacy,
      parkedAt,
      ...(typeof m.stage === "string" && { stage: m.stage }),
      ...(typeof m.parkedBranch === "string" && m.branchRenamed !== false && { parkedBranch: m.parkedBranch }),
      ...(typeof m.parkedWorktreePath === "string" && m.worktreeMoved !== false && {
        parkedWorktreePath: m.parkedWorktreePath,
      }),
    };
  } catch {
    return undefined;
  }
}

/** Every readable manifest in the parked directory. Never throws. */
export function readParkedManifests(homeDir?: string): ParkedSpawn[] {
  const out: ParkedSpawn[] = [];
  try {
    const dir = parkedManifestDir(homeDir);
    if (!fs.existsSync(dir)) return out;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const entry = readParkedManifest(path.join(dir, name));
      if (entry) out.push(entry);
    }
  } catch {
    // An unreadable directory reports nothing.
  }
  return out;
}

/**
 * Whether a park belongs to this repo + profile. Profiles share the directory
 * and slice ids carry no repo identity. A legacy manifest has no `repoPath`, so
 * it is taken to belong to its profile's repo.
 */
export function parkBelongsTo(entry: ParkedSpawn, repoPath: string, profile: string): boolean {
  if (entry.profile !== profile) return false;
  return entry.repoPath === undefined ? true : entry.repoPath === repoPath;
}

/**
 * The state of a park's kept worktree:
 * - `missing`: no worktree, or it is already gone.
 * - `clean`: a worktree of this repo with nothing uncommitted.
 * - `dirty`: holds uncommitted changes, e.g. an applied worker patch never committed.
 * - `foreign`: belongs to another repo.
 * - `unknown`: git could not tell.
 */
export type ParkedWorktreeState = "missing" | "clean" | "dirty" | "foreign" | "unknown";

export const PARKED_WORKTREE_STATES: readonly ParkedWorktreeState[] = ["missing", "clean", "dirty", "foreign", "unknown"];

const GIT_TIMEOUT_MS = 10_000;

/**
 * The canonical shared git directory of a checkout, asked of git. A linked
 * worktree's `.git` is a pointer file, so `<path>/.git` is not the shared
 * directory; `--git-common-dir` is, for both a main and a linked checkout.
 */
async function gitCommonDir(cwd: string): Promise<string> {
  const raw = (await gitAsync(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  const p = path.resolve(cwd, raw);
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function gitAsync(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // SIGKILL on timeout: a git that ignores SIGTERM must not leave the call
    // (and the rollback awaiting it) pending.
    execFile("git", args, {
      cwd, encoding: "utf-8", timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** {@link ParkedWorktreeState} of a kept worktree (async, so a service never blocks on git). */
export async function parkedWorktreeState(worktreePath: string | undefined, repoPath?: string): Promise<ParkedWorktreeState> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return "missing";
  try {
    if (repoPath !== undefined) {
      const [own, expected] = await Promise.all([gitCommonDir(worktreePath), gitCommonDir(repoPath)]);
      if (own !== expected) return "foreign";
    }
    const porcelain = await gitAsync(worktreePath, ["status", "--porcelain", "--untracked-files=normal"]);
    return porcelain.trim().length > 0 ? "dirty" : "clean";
  } catch {
    return "unknown";
  }
}

/**
 * Remove one parked worktree and its parked branch by EXACT path and name, for
 * the parking cap only. Unlike the shared teardown remover it never forces:
 * `git worktree remove` without `--force` refuses a worktree with modified or
 * untracked files, so a park that became dirty after it was classified is kept.
 * Every git call has a timeout, and nothing is ever pruned (#155). Never throws.
 */
export async function removeParkedWorktree(
  repoPath: string,
  target: { readonly worktreePath?: string; readonly branch?: string },
): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
  let worktreeRemoved = true;
  if (target.worktreePath && fs.existsSync(target.worktreePath)) {
    try {
      await gitAsync(repoPath, ["worktree", "remove", path.resolve(target.worktreePath)]);
    } catch {
      // Dirty, locked, or git could not tell: keep it.
    }
    worktreeRemoved = !fs.existsSync(target.worktreePath);
  }
  let branchDeleted = true;
  if (worktreeRemoved && target.branch) {
    const present = await branchPresent(repoPath, target.branch);
    if (present === true) {
      try {
        await gitAsync(repoPath, ["branch", "-D", "--", target.branch]);
      } catch {
        branchDeleted = false;
      }
    } else if (present === undefined) {
      // The lookup itself failed (timeout, git error): not confirmed gone, so
      // the manifest stays for the next park to retry.
      branchDeleted = false;
    }
  } else if (target.branch) {
    branchDeleted = false;
  }
  return { worktreeRemoved, branchDeleted };
}

/**
 * Whether a local branch exists: true, false only when git confirms it is
 * absent (`show-ref --verify` exits 1), undefined when the lookup failed.
 */
async function branchPresent(repoPath: string, branch: string): Promise<boolean | undefined> {
  try {
    await gitAsync(repoPath, ["show-ref", "--verify", "--quiet", "refs/heads/" + branch]);
    return true;
  } catch (err) {
    const e = err as { code?: unknown; killed?: boolean; signal?: unknown };
    return e.code === 1 && !e.killed && !e.signal ? false : undefined;
  }
}

/** One row of the parked-spawn inventory (`GET /parked`, `march hatchery parked`). */
export interface ParkedSpawnRow {
  readonly spawnId: string;
  readonly sliceId: string;
  readonly profile: string;
  readonly failureClass: string;
  readonly legacy: boolean;
  readonly parkedAt: string;
  readonly stage: string | null;
  readonly parkedWorktreePath: string | null;
  readonly parkedBranch: string | null;
  readonly worktree: ParkedWorktreeState;
}

/** Per-profile counts by worktree state. */
export type ParkedProfileSummary = { total: number } & Record<ParkedWorktreeState, number>;

export interface ParkedInventory {
  readonly at: string;
  readonly profiles: Record<string, ParkedProfileSummary>;
  readonly parked: ParkedSpawnRow[];
}

/**
 * Read every manifest and check each kept worktree, a few at a time. A
 * `repoPaths` entry for a profile lets a legacy park be checked against its
 * profile's repo. Rows are ordered by profile, then oldest first.
 */
export async function inventoryParkedSpawns(input: {
  readonly homeDir?: string;
  readonly profile?: string;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly concurrency?: number;
} = {}): Promise<ParkedInventory> {
  const entries = readParkedManifests(input.homeDir)
    .filter((e) => input.profile === undefined || e.profile === input.profile)
    .sort((a, b) => a.profile.localeCompare(b.profile) || a.parkedAt.localeCompare(b.parkedAt) || a.spawnId.localeCompare(b.spawnId));
  const rows: ParkedSpawnRow[] = new Array(entries.length);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      const e = entries[i];
      const repo = e.repoPath ?? input.repoPaths?.[e.profile];
      rows[i] = {
        spawnId: e.spawnId,
        sliceId: e.sliceId,
        profile: e.profile,
        failureClass: e.failureClass,
        legacy: e.legacy,
        parkedAt: e.parkedAt,
        stage: e.stage ?? null,
        parkedWorktreePath: e.parkedWorktreePath ?? null,
        parkedBranch: e.parkedBranch ?? null,
        worktree: await parkedWorktreeState(e.parkedWorktreePath, repo),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, input.concurrency ?? 8) }, worker));
  const profiles: Record<string, ParkedProfileSummary> = {};
  for (const r of rows) {
    const s = profiles[r.profile] ??= { total: 0, missing: 0, clean: 0, dirty: 0, foreign: 0, unknown: 0 };
    s.total++;
    s[r.worktree]++;
  }
  return { at: new Date().toISOString(), profiles, parked: rows };
}

/** A cached, single-flight inventory: the gauge reads `latest()` at collect
 *  time and `GET /parked` reads `get()`, so neither runs git per request. */
export interface ParkedInventoryCache {
  /** The last inventory, refreshed first when older than the TTL. */
  get(): Promise<ParkedInventory>;
  /** Re-read now (single-flight). */
  refresh(): Promise<ParkedInventory>;
  /** The last inventory, without waiting; undefined before the first one. */
  latest(): ParkedInventory | undefined;
}

export function createParkedInventoryCache(
  options: { readonly homeDir?: string; readonly ttlMs?: number; readonly now?: () => number } = {},
): ParkedInventoryCache {
  const ttlMs = options.ttlMs ?? 5 * 60 * 1000;
  const now = options.now ?? Date.now;
  let last: { at: number; inventory: ParkedInventory } | undefined;
  let inflight: Promise<ParkedInventory> | undefined;
  const refresh = () => {
    inflight ??= inventoryParkedSpawns({ homeDir: options.homeDir })
      .then((inventory) => {
        last = { at: now(), inventory };
        return inventory;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
  return {
    refresh,
    latest: () => last?.inventory,
    get: () => (last && now() - last.at < ttlMs ? Promise.resolve(last.inventory) : refresh()),
  };
}
