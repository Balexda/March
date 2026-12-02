import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatMissingBackendAuthError,
  missingCredentialMounts,
  missingRequiredEnvVars,
  type SpawnBackend,
} from "../spawn/backends.js";
import {
  copyOtelEmitterToContainer,
  copyPromptToContainer,
  createSpawnContainer,
  LaunchError,
  readSpawnContainerLogs,
  readSpawnWorkerPatch,
  readSpawnWorkerResult,
  removeSpawnContainer,
  startSpawnContainer,
  waitForSpawnContainer,
} from "../spawn/container-launch.js";
import {
  hatcheryGitEnv,
  HatcheryGitHubError,
  readHatcheryGitHubDefaultBranch,
  resolveHatcheryOrigin,
  runHatcheryNetworkGit,
} from "./github-read.js";
import { NEEDS_STEERING_LABEL, NEEDS_STEERING_LABEL_SPEC, PLANNING_VERBS, type PlanningVerb } from "../shared/steering.js";
import { createBuildContext, SnapshotError } from "../spawn/snapshot.js";
import { resolveToolchain, resolveToolchainImage } from "../spawn/toolchain.js";
import {
  buildSpawnImage,
  BuildError,
  removeSpawnImage,
  writeSpawnDockerfile,
} from "../spawn/snapshot-build.js";
import { generateSpawnId, parkSpawnWorktree, removeSpawnWorktree } from "../brood/worktree.js";
import {
  parkBelongsTo,
  parkedManifestDir,
  parkedWorktreeState,
  readParkedManifests,
  removeParkedWorktree,
  type ParkedSpawn,
  type ParkedWorktreeState,
} from "./parked.js";

type ParkedRemoveResult = { worktreeRemoved: boolean; branchDeleted: boolean };

export { parkedManifestDir } from "./parked.js";
import {
  readSpawnRecordExtractionResult,
  loadSpawnRecord,
  markSpawnRecordFailed,
  markSpawnRecordRunning,
  markSpawnRecordStopped,
  SpawnRecordError,
  type ExtractionResult,
  updateSpawnRecordImageId,
  updateSpawnRecordExtractionResult,
  updateSpawnRecordPrompt,
  updateSpawnRecordStewardSession,
  writeInitialSpawnRecord,
} from "../brood/spawn-record.js";
import {
  type DispatchSpanHandle,
  startDispatchSpan,
  type DispatchTrace,
} from "../observability/spawn-trace.js";
import { emitSpawnLog } from "../observability/logs.js";
import {
  recordAgentFailure,
  recordSpawnRun,
  recordSpawnTokens,
  type SpawnFailureStage,
} from "../observability/spawn-metrics.js";
import { classifyAgentFailure, parseTokenUsage, type AgentFailureReason } from "../observability/agent-output.js";
import {
  classifyBranchSafety,
  describeVerdict,
  findWorktreePathForBranch,
  verdictLabel,
  type BranchSafetyVerdict,
} from "./orphan-branch.js";
import { buildSpawnOtelContext } from "../observability/in-spawn-emitter.js";
import {
  CastraClient,
  CastraClientError,
  createCastraClientFromEnv,
} from "../castra/client.js";
import {
  DEFAULT_AGENT_DECK_PROFILE,
  DEFAULT_MANAGER_GROUP,
  DEFAULT_MANAGER_MODEL,
} from "./defaults.js";
import { registerStewardLaunchWithBrood } from "./service/brood-registration.js";
import type { IntegrationFailureReason, PrIntegrationResult } from "../brood/service/types.js";
import { IntegrationAttempt, IntegrationOutcomeError } from "./integration-outcome.js";
import {
  classForAgentFailure,
  DEFAULT_RETRY_POLICY,
  launchFailureFromReason,
  launchFailureOf,
  type CarriesLaunchFailure,
  type LaunchFailure,
  type LaunchFailureClass,
} from "./launch-failure.js";
import { agentDeclinedFailure, collisionFailure, headCommit } from "./launch-failure-evidence.js";
import { RESULT_FAILURE_REASONS, WORKER_RESULT_TIMEOUT_MS, type PatchFailureReason, type ResultRetrieval, type WorkerResult } from "../spawn/worker-result.js";
import { INVALID_BASE_BRANCH, inlineCode, isGitBranchName, shellArgument } from "./git-branch-name.js";
import { dispatchReasonCode } from "./dispatch-reason.js";
import { attemptDeadlineSignal, stewardDeadlineExpired, stewardTimeRemaining, withStewardDeadline } from "./integration-deadline.js";
import { BroodWorkspaceReclaimingError } from "../brood/service/client.js";
import { publishStewardAttachedToHerald } from "./service/herald-registration.js";

export {
  DEFAULT_AGENT_DECK_PROFILE,
  DEFAULT_MANAGER_GROUP,
  DEFAULT_MANAGER_MODEL,
} from "./defaults.js";

export class HatcherySpawnError extends Error implements CarriesLaunchFailure {
  /** The structured failure class + evidence the legate's retry policy follows. */
  launchFailure?: LaunchFailure;

  constructor(message: string, launchFailure?: LaunchFailure) {
    super(message);
    this.name = "HatcherySpawnError";
    if (launchFailure) this.launchFailure = launchFailure;
  }
}

export interface HatcherySpawnOptions {
  readonly repoPath: string;
  readonly prompt: string;
  readonly backend: SpawnBackend;
  readonly agentDeckProfile?: string;
  readonly managerGroup?: string;
  readonly title?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly homeDir?: string;
  /**
   * Deployment profile for telemetry tagging — the Legate deployment's profile,
   * passed down from the loop (set at `march legate init`). Owned by the
   * deployment, not derived from the agent-deck profile. `"unknown"` for ad-hoc
   * spawns. Lets test/integ telemetry be filtered out of real metrics.
   */
  readonly profile?: string;
  /** Smithy verb (forge/cut/render/mark) for telemetry tagging. */
  readonly taskType?: string;
  /** Work-item slug for telemetry tagging. */
  readonly taskName?: string;
  /** Dispatch slice id; hashed into the trace id so all spans share one trace. */
  readonly sliceId?: string;
  readonly attemptId?: string;
  readonly stewardDeadline?: string;
  /**
   * True when the caller supplied the attempt id, which only the Legate does:
   * it tracks the dispatch, reads the Steward's verdict and asks for
   * publication. Hatchery's job store sets it from the request it accepted (it
   * invents an attempt id for every other request, so `attemptId` alone does
   * not say this). Unset or false: no Legate follows the handoff.
   */
  readonly legateTracked?: boolean;
  /**
   * Per-profile worker toolchain override (issue #287). `auto`/undefined →
   * auto-detect the stack from the snapshot's marker files; an explicit value
   * (`jvm`, `node`) forces the toolchain layer image. Resolves the spawn's base
   * image to `f(agent, toolchain)` so non-node repos can build in-container.
   */
  readonly toolchain?: string;
  /**
   * Repo-relative plan artifacts this dispatch builds from (the slice's task
   * file and its parent spec). When the worker reports no changes,
   * Hatchery records each one's blob id at the snapshot base so the legate can
   * re-dispatch once the plan changes (`agent_declined`).
   */
  readonly artifactPaths?: readonly string[];
}

export interface AgentDeckManagerSession {
  readonly sessionId: string;
  readonly title: string;
  readonly group: string;
  readonly branch: string;
  readonly worktreePath: string;
}

export interface HatcherySpawnArtifacts {
  readonly dir: string;
  readonly spawnOutputPath: string;
  readonly patchPath: string;
  readonly managerPromptPath: string;
  readonly metadataPath: string;
}

export interface StewardHandoffInput {
  readonly spawnId: string;
  readonly backend: string;
  readonly patchText: string;
  readonly patchSha256: string;
  readonly touchedPaths: readonly string[];
  readonly extractedAt: string;
}

export type StewardHandoffEligibility =
  | {
      readonly eligible: true;
      readonly handoff: StewardHandoffInput;
    }
  | {
      readonly eligible: false;
      readonly reason: HandoffRefusalReason;
      readonly diagnostic: string;
      readonly failureReason?: string;
      readonly backend?: string;
      readonly extractedAt?: string;
    };

export type HandoffRefusalReason = "missing" | "failed" | "noop";

export interface PatchApplicationResult {
  readonly spawnId: string;
  readonly status: "applied" | "failed";
  readonly touchedPaths: string[];
  readonly diagnostic?: string;
  readonly appliedAt?: string;
}

export class StewardApplyError extends HatcherySpawnError {
  constructor(
    readonly application: PatchApplicationResult,
    readonly targetAuthorized: boolean,
  ) {
    super(application.diagnostic === "timeout"
      ? "Steward patch application timed out"
      : "git apply failed in manager worktree (" + application.diagnostic + ")");
    this.name = "StewardApplyError";
  }
}

export interface HatcherySpawnResult {
  readonly spawnId: string;
  readonly backend: string;
  readonly branch: string;
  readonly managerSession: AgentDeckManagerSession;
  readonly artifacts: HatcherySpawnArtifacts;
  readonly exitCode: number;
  readonly summary: string;
  /** The validated patch as applied and staged in the Steward's checkout. */
  readonly application: PatchApplicationResult;
  /** The recorded handoff, for a dispatch that carries an integration attempt. */
  readonly integrationOutcome?: Extract<PrIntegrationResult, { status: "succeeded" }>;
}

const EXEC_MAX_BUFFER = 16 * 1024 * 1024;

export function hatcherySpawnLogDir(
  spawnId: string,
  homeDir: string = os.homedir(),
): string {
  return path.join(homeDir, ".march", "logs", "hatchery-spawns", spawnId);
}

export function managerBranchName(spawnId: string): string {
  return `march/spawn/${spawnId}`;
}

/**
 * The local branch ref agent-deck/castra actually creates for a manager
 * session: a `feature/` prefix on the bare dispatch branch. The dispatched
 * `branch` is the symbolic name (e.g. `smithy/cut/01-spawn-f3-s3`); the real
 * local ref is `feature/smithy/cut/01-spawn-f3-s3`. Idempotent when `branch`
 * is already prefixed. Used by the failed-spawn rollback to delete the orphan
 * branch Castra's worktree-prune leaves behind (issue #211).
 */
export function orphanManagerBranch(branch: string): string {
  return "feature/" + branch.replace(/^feature\//, "");
}

/**
 * Whether a FAILED spawn should be PARKED (state preserved for forensics) rather
 * than destructively rolled back. Off by default; flipped on per deployment via
 * `MARCH_HATCHERY_PARK_FAILED` (any non-empty value). When on, the failed spawn's
 * worker container + image are kept and its manager worktree/branch are renamed
 * aside (see {@link parkSpawnWorktree}) so #460-class failures can be inspected,
 * while the canonical path/branch are freed so the loop's self-healing
 * re-dispatch starts clean. Each failure leaves one `parked/<spawnId>.json`.
 */
export function parkFailedSpawnsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MARCH_HATCHERY_PARK_FAILED || "").trim().length > 0;
}

/**
 * Write the forensic manifest for a parked failed spawn — the pointer record an
 * operator (or the follow-up investigation) reads to find everything the park
 * preserved: the kept worker container/image (by spawn id), the parked-aside
 * worktree + branch, the persisted patch/log artifacts, and the failure stage.
 * Best-effort; never throws (parking must not fail the rollback).
 */
export function writeParkedSpawnManifest(homeDir: string = os.homedir(), manifest: Record<string, unknown> = {}): string | null {
  try {
    const dir = parkedManifestDir(homeDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${manifest.spawnId}.json`);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
    return file;
  } catch {
    return null;
  }
}

/** The stages a spawn fails in before its worker has produced a patch. */
const PRE_PATCH_STAGES: ReadonlySet<SpawnFailureStage> = new Set<SpawnFailureStage>([
  "manager_launch", "record_init", "pin_base", "image_build", "container_run",
]);

/**
 * The launch-failure class of an error thrown during a spawn, from the error
 * TYPE and the STAGE it was thrown in, never its message: a class the throw
 * site attached wins; a Tessera/GitHub read failure maps its bounded code; a
 * Docker build or container error is `docker_error`; a spawn-record write is
 * `persistence`; anything else thrown while launching the Steward session is
 * Castra's (a "branch already exists" launch is the collision the self-heal
 * refines). Undefined after the worker produced a patch, where the integration
 * reason already names the failure.
 */
export function classifyLaunchThrow(err: unknown, stage: SpawnFailureStage): LaunchFailure | undefined {
  const carried = launchFailureOf(err);
  if (carried) return carried;
  const of = (cls: LaunchFailureClass, reason: string = cls): LaunchFailure =>
    ({ class: cls, retry: DEFAULT_RETRY_POLICY[cls], reason });
  if (err instanceof HatcheryGitHubError) return launchFailureFromReason(dispatchReasonCode(err));
  if (err instanceof BuildError || err instanceof LaunchError) return of("docker_error");
  if (err instanceof SpawnRecordError) return of("persistence");
  if (err instanceof CastraClientError) return of("castra_error");
  if (!PRE_PATCH_STAGES.has(stage)) return undefined;
  if (stage === "manager_launch") return isBranchAlreadyExistsError(err) ? of("branch_collision") : of("castra_error");
  return of("other");
}

/**
 * The integration `failureReason` recorded for an error with no outcome of its
 * own. A failure before the worker ran to completion is `spawn_failed` (the
 * class's fixed diagnostic names what failed), including a Steward-target check
 * that fails while pinning the base, since no patch was applied. A spawn-record
 * write that fails at any stage is also `spawn_failed`, with the `persistence`
 * class's text: the failure is Hatchery's storage, not the worker's output. A
 * worker that exited 0 but whose output yielded no eligible patch (no patch
 * file, an empty patch, or one the eligibility check refused) is
 * `extraction_rejected`.
 */
export function integrationFailureReason(
  err: unknown, stage: SpawnFailureStage, timeout: boolean,
): IntegrationFailureReason {
  if (timeout) return "timeout";
  if (PRE_PATCH_STAGES.has(stage) || err instanceof SpawnRecordError) return "spawn_failed";
  if (err instanceof StewardApplyError) return "patch_conflict";
  return stage === "steward_send" ? "handoff_failed" : "extraction_rejected";
}

/** The failure class a parked spawn is grouped under for the per-slice cap. */
export function parkedFailureClass(err: unknown): string {
  const structured = launchFailureOf(err);
  if (structured) return structured.class;
  if (err instanceof IntegrationOutcomeError) return launchFailureFromReason(err.outcome.failureReason).class;
  return launchFailureFromReason(dispatchReasonCode(err)).class;
}

/** Removers {@link pruneParkedSpawns} uses; injectable so tests run without docker. */
export interface ParkedSpawnRemovers {
  /** Defaults to {@link removeParkedWorktree}: non-forced, so a park that became
   *  dirty after it was classified is refused, and every git call is time-bound. */
  readonly removeWorktree?: (repoPath: string, target: { worktreePath?: string; branch?: string }) =>
    ParkedRemoveResult | Promise<ParkedRemoveResult>;
  readonly removeContainer?: (spawnId: string) => void;
  readonly removeImage?: (spawnId: string) => void;
  /** The kept worktree's state; only a `clean` or `missing` one may be removed. */
  readonly worktreeState?: (worktreePath: string | undefined, repoPath: string) => Promise<ParkedWorktreeState>;
}

/** How many parks of OTHER slices one park may remove, so a backlog (the
 *  pre-#752 parks) drains over several parks without stalling one rollback. */
export const PARKED_SWEEP_BUDGET = 20;

/** How many parks of OTHER slices one park may inspect, and for how long, so
 *  parks that are kept (dirty, foreign, or slow for git) cannot stall the
 *  rollback. Each sweep starts at a different point, so later sweeps get past them. */
export const PARKED_SWEEP_INSPECT_BUDGET = 40;
export const PARKED_SWEEP_TIME_BUDGET_MS = 30_000;

export interface ParkedCapResult {
  /** Spawn ids whose park was removed. */
  readonly removed: string[];
  /** Spawn ids the cap selected but kept: their worktree holds uncommitted
   *  changes, belongs to another repo, or git could not tell. */
  readonly kept: string[];
}

/**
 * Cap the parked attempts per slice and failure class: keep the FIRST (the
 * original evidence) and the LATEST (the current evidence) and remove the rest.
 *
 * The group of the park that just happened (`sliceId` + `failureClass`) is
 * capped in full. Then the other groups of this repo + profile are capped too,
 * up to {@link PARKED_SWEEP_BUDGET} removals, {@link PARKED_SWEEP_INSPECT_BUDGET}
 * inspections and {@link PARKED_SWEEP_TIME_BUDGET_MS}, starting at a random point
 * among them, so parks of slices that never fail again are still capped over
 * successive parks. Parks from before #752 (no `failureClass`, `repoPath`
 * or `parkedAt`) are pooled under their legacy class, taken to belong to the
 * profile's repo, and ordered by manifest mtime (see `parked.ts`).
 *
 * A park is removed only when its kept worktree is `clean` or already gone. A
 * worktree with uncommitted changes (an applied worker patch nobody committed)
 * is never removed. Each removal goes by EXACT path: the parked worktree and
 * parked branch the manifest names, then the kept container + image by spawn id,
 * never a blanket prune (#155). A manifest is deleted only once its worktree and
 * branch are gone, so a failed removal stays tracked. Never throws.
 */
export async function capParkedSpawns(
  input: {
    readonly repoPath: string; readonly homeDir?: string; readonly profile: string;
    readonly sliceId: string; readonly failureClass: string; readonly sweepBudget?: number;
    readonly sweepInspectBudget?: number; readonly sweepTimeBudgetMs?: number;
    /** Where the sweep over other groups starts (tests); random by default. */
    readonly sweepOffset?: number;
    readonly now?: () => number;
  },
  removers: ParkedSpawnRemovers = {},
): Promise<ParkedCapResult> {
  const removeWorktree = removers.removeWorktree ?? removeParkedWorktree;
  const removeContainer = removers.removeContainer ?? removeSpawnContainer;
  const removeImage = removers.removeImage ?? removeSpawnImage;
  const worktreeState = removers.worktreeState ?? parkedWorktreeState;
  const removed: string[] = [];
  const kept: string[] = [];
  try {
    if (!input.sliceId) return { removed, kept };
    const groups = new Map<string, ParkedSpawn[]>();
    for (const entry of readParkedManifests(input.homeDir)) {
      if (!parkBelongsTo(entry, input.repoPath, input.profile)) continue;
      const key = entry.sliceId + "\0" + entry.failureClass;
      const group = groups.get(key);
      if (group) group.push(entry);
      else groups.set(key, [entry]);
    }
    const own = input.sliceId + "\0" + input.failureClass;
    // The middles of each group of more than two: everything but its first and latest.
    const middles = (key: string): ParkedSpawn[] => {
      const entries = groups.get(key)!;
      if (entries.length <= 2) return [];
      entries.sort((a, b) => a.parkedAt.localeCompare(b.parkedAt) || a.spawnId.localeCompare(b.spawnId));
      return entries.slice(1, -1);
    };
    /** Remove one park if its worktree may go; true when it was removed. */
    const capOne = async (entry: ParkedSpawn): Promise<boolean> => {
      try {
        const state = await worktreeState(entry.parkedWorktreePath, input.repoPath);
        if (state !== "clean" && state !== "missing") {
          kept.push(entry.spawnId);
          return false;
        }
        const result = await removeWorktree(input.repoPath, {
          worktreePath: entry.parkedWorktreePath, branch: entry.parkedBranch,
        });
        if (!result.worktreeRemoved) {
          // Refused: it changed since it was classified. Keep it, and report it.
          kept.push(entry.spawnId);
          return false;
        }
        if (!result.branchDeleted) return false;
        removeContainer(entry.spawnId);
        removeImage(entry.spawnId);
        fs.rmSync(entry.file, { force: true });
        removed.push(entry.spawnId);
        return true;
      } catch {
        // Keep the manifest; the next park retries.
        return false;
      }
    };

    // This park's own group: in full.
    if (groups.has(own)) for (const entry of middles(own)) await capOne(entry);

    // Other groups: bounded, from a rotating start.
    const others = [...groups.keys()].filter((k) => k !== own).sort().flatMap(middles);
    if (others.length === 0) return { removed, kept };
    const now = input.now ?? Date.now;
    const deadline = now() + Math.max(0, input.sweepTimeBudgetMs ?? PARKED_SWEEP_TIME_BUDGET_MS);
    let removals = Math.max(0, input.sweepBudget ?? PARKED_SWEEP_BUDGET);
    let inspections = Math.max(0, input.sweepInspectBudget ?? PARKED_SWEEP_INSPECT_BUDGET);
    const start = (((input.sweepOffset ?? Math.floor(Math.random() * others.length)) % others.length) + others.length) % others.length;
    for (let i = 0; i < others.length; i++) {
      if (removals <= 0 || inspections <= 0 || now() >= deadline) break;
      inspections--;
      if (await capOne(others[(start + i) % others.length])) removals--;
    }
  } catch {
    // Parking hygiene must never fail the rollback.
  }
  return { removed, kept };
}

/** {@link capParkedSpawns}, returning only the removed spawn ids. */
export async function pruneParkedSpawns(
  input: Parameters<typeof capParkedSpawns>[0],
  removers: ParkedSpawnRemovers = {},
): Promise<string[]> {
  return (await capParkedSpawns(input, removers)).removed;
}

/**
 * Does this error look like agent-deck/git refusing because the dispatch branch
 * already exists? The `manager.launch` failure surfaces as
 * `Castra session launch failed: agent-deck launch failed: Error: branch
 * '<ref>' already exists (remove -b flag ...)`. Combined with the
 * `manager_launch` stage guard at the call site, matching `already exists` is a
 * precise signal for the orphan-branch collision (#243).
 */
export function isBranchAlreadyExistsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /already exists/i.test(message);
}

export interface SelfHealResult {
  readonly orphanBranch: string;
  readonly verdict: BranchSafetyVerdict;
  /** True when the orphan was a safe ref and removal was performed. */
  readonly removed: boolean;
  /** Exact worktree path git records for the orphan branch, when one exists. */
  readonly worktreePath?: string;
}

/**
 * Self-heal a `manager.launch` "branch already exists" collision (#243). When
 * the launch throws, `manager` is undefined, so the standard rollback's
 * `mgr && !handedOff` branch — the only place that removes a leaked branch —
 * never runs, and every retry re-collides (self-perpetuating wedge). Here we
 * resolve the real orphan ref, classify it with the SAME safety contract as
 * `legate.unwedge`, and:
 *   - safe orphan (ancestor of default / merged PR) -> remove by EXACT path
 *     (never a blanket `git worktree prune`, #155); the next dispatch re-creates
 *     it cleanly.
 *   - unsafe (open PR / diverged) -> leave it; the caller escalates with the
 *     verdict (open-PR adoption is #173, out of scope).
 * The worktree path is derived from git's own records (not `mgr`, which is
 * undefined here). Emits a `spawn.self_heal` span + trace-correlated log.
 */
async function selfHealManagerLaunchCollision(input: {
  readonly repoPath: string;
  readonly spawnId: string;
  readonly branch: string;
  readonly sliceId: string;
  readonly dispatch: DispatchTrace;
}): Promise<SelfHealResult> {
  const orphanBranch = orphanManagerBranch(input.branch);
  return input.dispatch.spanAsync("spawn.self_heal", async (span) => {
    span.setAttributes({
      "march.slice_id": input.sliceId,
      "march.spawn_id": input.spawnId,
      "march.orphan_branch": orphanBranch,
    });
    const verdict = await classifyBranchSafety(input.repoPath, orphanBranch, undefined, input.sliceId);
    const worktreePath = findWorktreePathForBranch(input.repoPath, orphanBranch);
    let removed = false;
    span.setAttributes({
      "march.self_heal.verdict": verdictLabel(verdict),
      "march.worktree": worktreePath ?? "",
    });
    if (verdict.kind === "safe") {
      try {
        // Remove the worktree (if any) THEN the branch, both by exact path —
        // `git branch -D` refuses a branch checked out in a worktree.
        removeSpawnWorktree(input.repoPath, {
          spawnId: input.spawnId,
          branch: orphanBranch,
          worktreePath: worktreePath ?? "",
        });
        removed = true;
      } catch {
        // removeSpawnWorktree surfaces its own incomplete-rollback warning;
        // preserve the original launch failure for the caller.
      }
    }
    const sc = span.spanContext();
    emitSpawnLog({
      severity: verdict.kind === "safe" ? "WARN" : "ERROR",
      body:
        `spawn.self_heal: orphan branch ${orphanBranch} ${describeVerdict(verdict)}` +
        (removed
          ? " — removed; the next dispatch will re-create it cleanly."
          : verdict.kind === "safe"
            ? " — removal incomplete (see warning); manual cleanup may be required."
            : verdict.kind === "absent"
              ? " — already gone; the next dispatch will re-create it cleanly."
              : " — left in place; operator must reconcile (legate.unwedge / #173 adopt path)."),
      traceId: sc?.traceId,
      spanId: sc?.spanId,
      attributes: {
        event_kind: "spawn_self_heal",
        "march.slice_id": input.sliceId,
        "march.spawn_id": input.spawnId,
        "march.orphan_branch": orphanBranch,
        "march.self_heal.verdict": verdictLabel(verdict),
        "march.self_heal.removed": removed,
      },
    });
    return { orphanBranch, verdict, removed, ...(worktreePath && { worktreePath }) };
  });
}

export function buildSpawnCommitPrompt(operatorPrompt: string): string {
  return [
    "Operator request:",
    operatorPrompt.trimEnd(),
    "",
    "Hatchery instructions:",
    "- You are working inside a git repository at the current directory.",
    "- Complete only the operator request above by editing files in the working tree.",
    "- When the change is complete, COMMIT it:",
    '    git add -A && git commit -m "<short summary of the change>"',
    "- In that same commit, flip every `tasks.md` row this work completes from",
    "  `[ ]` to `[x]`.",
    "- Do NOT push, open a pull request, or run `gh` — a separate steward session",
    "  handles delivery. Do NOT hand-write, print, or paste a diff/patch; the",
    "  commit you make is the only deliverable.",
    "- If the request requires no change, make no commit and leave the tree clean.",
    "- Optionally end with a one-line summary of what you changed.",
  ].join("\n");
}

export class PatchRejection extends Error {
  constructor(readonly reason: PatchFailureReason, options?: ErrorOptions) {
    super(`Worker patch rejected (${reason})`, options);
  }
}

/** The worker's patch file, checked against its result's metadata and the checkout it applies to. Throws {@link PatchRejection}. */
export function validateWorkerPatch(
  file: Awaited<ReturnType<typeof readSpawnWorkerPatch>>,
  metadata: NonNullable<WorkerResult["patch"]>,
  worktree: string,
): string {
  if (file.kind === "absent") throw new PatchRejection("patch_missing");
  if (file.kind === "oversized") throw new PatchRejection("patch_oversized");
  if (file.kind !== "entry" || !file.bytes) throw new PatchRejection("patch_not_regular_file");
  if (!file.bytes.length) throw new PatchRejection("patch_empty");
  const sha256 = crypto.createHash("sha256").update(file.bytes).digest("hex");
  if (file.bytes.length !== metadata.byteLength || sha256 !== metadata.sha256.toLowerCase()) {
    throw new PatchRejection("patch_mismatch");
  }
  let patch: string;
  try {
    patch = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
  } catch (cause) {
    throw new PatchRejection("patch_not_utf8", { cause });
  }
  validatePatchText(patch, worktree);
  return patch;
}

const GIT_QUOTE_ESCAPES: Readonly<Record<string, number>> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92,
};

/**
 * Decode a Git C-style quoted path (`"caf\303\251.txt"`, the default
 * `core.quotePath` form for non-ASCII or special characters). Octal escapes
 * are raw bytes, so the result is decoded as UTF-8. Returns null when the
 * token is not a well-formed quoted string.
 */
function decodeGitQuotedPath(token: string): string | null {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) return null;
  const bytes: number[] = [];
  const body = token.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    // Read whole code points: with core.quotePath=false a literal supplementary
    // character (e.g. an emoji) sits beside escapes, and encoding its UTF-16
    // surrogates separately would corrupt it (#735 review).
    const ch = String.fromCodePoint(body.codePointAt(i)!);
    if (ch === '"') return null;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf-8"));
      i += ch.length - 1;
      continue;
    }
    const next = body[++i];
    if (next === undefined) return null;
    if (/[0-7]/.test(next)) {
      const octal = body.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(octal)) return null;
      bytes.push(parseInt(octal, 8));
      i += 2;
    } else if (next in GIT_QUOTE_ESCAPES) {
      bytes.push(GIT_QUOTE_ESCAPES[next]);
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf-8");
}

/** Strip a required `a/` or `b/` prefix from a (decoded) header path. */
function stripDiffPrefix(path: string, prefix: "a/" | "b/"): string | null {
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Length of a leading quoted token in `s` (including both quotes), or -1. */
function quotedTokenLength(s: string): number {
  if (!s.startsWith('"')) return -1;
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i + 1;
  }
  return -1;
}

interface PatchFileOp {
  readonly oldPath: string;
  readonly newPath: string;
  /** The block carries `copy from`/`copy to`: the old path is left unchanged. */
  readonly copy: boolean;
  readonly block: string;
}

/**
 * Old/new paths from every `diff --git` header, decoding Git's quoted form so
 * filenames such as `café.txt` match the names `git diff --cached -z` stages.
 * Handles either side being quoted independently (#735 review).
 */
function patchFileOps(patch: string): PatchFileOp[] {
  const ops: PatchFileOp[] = [];
  const headerRe = /^diff --git (.+)$/gm;
  const headers = [...patch.matchAll(headerRe)];
  for (const [index, match] of headers.entries()) {
    const blockEnd = headers[index + 1]?.index ?? patch.length;
    const block = patch.slice(match.index, blockEnd);
    const rest = match[1];
    let oldRaw: string | null = null;
    let newRaw: string | null = null;
    const qa = quotedTokenLength(rest);
    if (qa > 0) {
      oldRaw = decodeGitQuotedPath(rest.slice(0, qa));
      const tail = rest.slice(qa);
      if (tail.startsWith(" ")) {
        const b = tail.slice(1);
        newRaw = b.startsWith('"') ? decodeGitQuotedPath(b) : b;
      }
    } else if (rest.endsWith('"')) {
      const split = rest.lastIndexOf(' "b/');
      if (split > 0) {
        oldRaw = rest.slice(0, split);
        newRaw = decodeGitQuotedPath(rest.slice(split + 1));
      }
    } else {
      const plain = /^(a\/.+?) (b\/.+)$/.exec(rest);
      if (plain) {
        oldRaw = plain[1];
        newRaw = plain[2];
      }
    }
    const oldPath = oldRaw === null ? null : stripDiffPrefix(oldRaw, "a/");
    const newPath = newRaw === null ? null : stripDiffPrefix(newRaw, "b/");
    if (oldPath === null || newPath === null) {
      throw new HatcherySpawnError(
        "Spawn patch has an unparseable `diff --git` header; refusing to apply.",
      );
    }
    ops.push({ oldPath, newPath, copy: /^copy from /m.test(block), block });
  }
  return ops;
}

function patchHeaderPaths(patch: string): string[] {
  return patchFileOps(patch).flatMap((op) => [op.oldPath, op.newPath]);
}

function patchTouchedPaths(patch: string): string[] {
  return [...new Set(patchHeaderPaths(patch))].sort();
}

/**
 * Copy sources that `git apply --index` leaves unstaged: a copy stages only its
 * destination, while a rename (with `--no-renames`) stages both sides. A path
 * that is also modified by another block still counts as staged (#735 review).
 */
function patchUnstagedCopySources(patch: string): Set<string> {
  const ops = patchFileOps(patch);
  const changed = new Set(ops.flatMap((op) => (op.copy ? [op.newPath] : [op.oldPath, op.newPath])));
  return new Set(ops.filter((op) => op.copy && !changed.has(op.oldPath)).map((op) => op.oldPath));
}

/**
 * A `git diff` that carries only a `diff --git` header — no hunk and no
 * file-operation metadata — touches a path in name only: there is no content,
 * mode, rename, or create/delete change to apply. `patchTouchedPaths` still
 * reports such a header, so the no-op guard cannot rely on `touchedPaths`
 * alone (#350 review). Require at least one real change marker.
 */
function patchHasRealChange(patch: string): boolean {
  return (
    /^@@ /m.test(patch) ||
    /^(new file mode|deleted file mode|rename (from|to)|copy (from|to)|old mode|new mode) /m.test(
      patch,
    )
  );
}

function worktreeLink(pathname: string): string | undefined {
  try {
    return fs.readlinkSync(pathname);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EINVAL" || code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Validate the diff against the destination before recording it as eligible. */
export function validatePatchText(patch: string, worktree: string): void {
  const ops = patchFileOps(patch);
  if (!ops.length) throw new HatcherySpawnError("Worker patch has no git diff header.");
  const links = new Map<string, string>();
  const replaced = new Set<string>();
  for (const { oldPath, newPath, copy, block } of ops) {
    for (const candidate of [oldPath, newPath]) {
      if (path.isAbsolute(candidate) || candidate.split("/").some((part) => !part || part === "." || part === "..") || candidate.includes("\0")) {
        throw new HatcherySpawnError("Spawn patch references an unsafe path; refusing to apply.");
      }
    }
    if (!copy) replaced.add(oldPath);
    replaced.add(newPath);
    const hunkStart = block.search(/^@@ /m);
    const header = hunkStart === -1 ? block : block.slice(0, hunkStart);
    for (const [, label, raw] of header.matchAll(/^(---|\+\+\+|rename from|rename to|copy from|copy to) (.+)$/gm)) {
      const hunkPath = label === "---" || label === "+++";
      const from = label === "---" || label.endsWith("from");
      const name = from ? oldPath : newPath;
      const expected = hunkPath ? (from ? "a/" : "b/") + name : name;
      const token = hunkPath ? raw.replace(/\t.*$/, "") : raw;
      const decoded = token.startsWith('"') ? decodeGitQuotedPath(token) : token;
      if (decoded !== expected && !(hunkPath && decoded === "/dev/null")) {
        throw new HatcherySpawnError("Spawn patch has inconsistent paths; refusing to apply.");
      }
    }
    const modes = [...header.matchAll(/^(?:new file mode|new mode|index [\da-fA-F]+\.\.[\da-fA-F]+) ([^\n]+)$/gm)];
    const mode = modes[0]?.[1].trim();
    if (modes.length > 1 || (mode !== undefined && !/^[0-7]{6}$/.test(mode))) {
      throw new HatcherySpawnError("Spawn patch has ambiguous file modes; refusing to apply.");
    }
    const modeIsLink = mode !== undefined && (Number.parseInt(mode, 8) & 0o170000) === 0o120000;
    const deleted = /^deleted file mode /m.test(header);
    if (deleted && mode !== undefined) {
      throw new HatcherySpawnError("Spawn patch has ambiguous file modes; refusing to apply.");
    }
    if (deleted || (mode !== undefined && !modeIsLink)) continue;

    const existingLink = worktreeLink(path.join(worktree, oldPath));
    if (!modeIsLink && existingLink === undefined) continue;
    if (/^GIT binary patch$/m.test(header)) {
      throw new HatcherySpawnError("Spawn patch contains a binary symbolic link; refusing to apply.");
    }
    const original = existingLink ?? "";
    const target = hunkStart === -1 ? original : patchedLinkTarget(block.slice(hunkStart), original);
    if (!target || target.includes("\0")) {
      throw new HatcherySpawnError("Spawn patch has an invalid symbolic link target; refusing to apply.");
    }
    if (links.has(newPath)) {
      throw new HatcherySpawnError("Spawn patch has duplicate symbolic link changes; refusing to apply.");
    }
    links.set(newPath, target);
  }
  for (const [name, target] of links) {
    assertLinkInsideWorktree(worktree, name, target, links, replaced);
  }
}

/** Reconstruct the entire link target, including unchanged lines between hunks. */
function patchedLinkTarget(hunks: string, original: string): string {
  const before = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const after: string[] = [];
  let offset = 0;
  let consumed = 0;
  const invalid = () => new HatcherySpawnError("Spawn patch has an invalid symbolic link hunk; refusing to apply.");
  for (const hunk of hunks.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@[^\n]*\n([\s\S]*?)(?=^@@ |(?![\s\S]))/gm)) {
    if (hunk.index !== consumed) throw invalid();
    consumed += hunk[0].length;
    const oldCount = Number(hunk[2] ?? 1);
    const newCount = Number(hunk[3] ?? 1);
    const start = Number(hunk[1]) - (oldCount ? 1 : 0);
    if (start < offset || start > before.length) throw invalid();
    after.push(...before.slice(offset, start));
    offset = start;
    let added = 0;
    const lines = hunk[4].split("\n");
    lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const prefix = lines[i][0];
      let line = lines[i].slice(1) + "\n";
      if (lines[i + 1] === "\\ No newline at end of file") {
        line = line.slice(0, -1);
        i++;
      }
      if (prefix !== "+" && prefix !== "-" && prefix !== " ") throw invalid();
      if (prefix !== "+" && before[offset++] !== line) throw invalid();
      if (prefix !== "-") {
        after.push(line);
        added++;
      }
    }
    if (offset - start !== oldCount || added !== newCount) throw invalid();
  }
  if (consumed !== hunks.length) throw invalid();
  return after.concat(before.slice(offset)).join("");
}

/** Walk components in filesystem order, including links introduced by this patch. */
function assertLinkInsideWorktree(
  worktree: string,
  name: string,
  target: string,
  links: ReadonlyMap<string, string>,
  replaced: ReadonlySet<string>,
): void {
  const pending: string[] = [];
  const resolved: string[] = [];
  let followed = 0;
  const unsafe = () => new HatcherySpawnError("Spawn patch references an unsafe symbolic link; refusing to apply.");
  const enqueueTarget = (link: string) => {
    if (path.isAbsolute(link)) {
      const root = fs.realpathSync(worktree);
      const prefix = [path.resolve(worktree), root].find((base) => link === base || link.startsWith(base + "/"));
      if (!prefix) throw unsafe();
      link = link.slice(prefix.length);
      resolved.length = 0;
    }
    pending.push(...link.split("/").reverse());
  };
  enqueueTarget(target);
  if (!path.isAbsolute(target)) pending.push(...path.posix.dirname(name).split("/").reverse());
  while (pending.length) {
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!resolved.length) throw unsafe();
      resolved.pop();
      continue;
    }
    const relative = [...resolved, part].join("/");
    const absolute = path.join(worktree, relative);
    const link = links.get(relative) ?? (replaced.has(relative) ? undefined : worktreeLink(absolute));
    if (link === undefined) {
      resolved.push(part);
      continue;
    }
    if (++followed > 40) throw unsafe();
    enqueueTarget(link);
  }
}

function extractionFailureResult(input: {
  readonly spawnId: string;
  readonly backend: string;
  readonly failureReason: string;
  readonly diagnostic: string;
}): ExtractionResult {
  return {
    spawnId: input.spawnId,
    backend: input.backend,
    status: "failed",
    failureReason: input.failureReason,
    diagnostic: input.diagnostic.slice(0, 2048),
    extractedAt: new Date().toISOString(),
  };
}

function extractionSuccessResult(input: {
  readonly spawnId: string;
  readonly backend: string;
  readonly patchText: string;
}): ExtractionResult {
  return {
    spawnId: input.spawnId,
    backend: input.backend,
    status: "succeeded",
    patch: {
      spawnId: input.spawnId,
      backend: input.backend,
      patchText: input.patchText,
      touchedPaths: patchTouchedPaths(input.patchText),
      sha256: cryptoHash(input.patchText),
    },
    extractedAt: new Date().toISOString(),
  };
}

function cryptoHash(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}

function refusal(
  reason: HandoffRefusalReason,
  diagnostic: string,
  extras?: Omit<Extract<StewardHandoffEligibility, { eligible: false }>, "eligible" | "reason" | "diagnostic">,
): StewardHandoffEligibility {
  return { eligible: false, reason, diagnostic, ...extras };
}

function setEligibilitySpanAttributes(
  span: DispatchSpanHandle,
  input: {
    readonly spawnId: string;
    readonly result?: ExtractionResult;
    readonly eligible: boolean;
    readonly reason: "ready" | "missing" | "failed" | "noop";
  },
): void {
  span.setAttributes({
    "march.spawn_id": input.spawnId,
    "march.handoff.eligible": input.eligible,
    "march.handoff.reason": input.reason,
    "march.extraction.status": input.result?.status ?? "missing",
    "march.backend": input.result?.backend ?? "",
  });
}

export function evaluateStewardHandoffEligibility(input: {
  readonly spawnId: string;
  readonly homeDir?: string;
  readonly dispatch?: DispatchTrace;
  readonly readExtractionResult?: (
    spawnId: string,
    homeDir?: string,
  ) => ExtractionResult | undefined;
}): StewardHandoffEligibility {
  const readResult =
    input.readExtractionResult ?? readSpawnRecordExtractionResult;
  const safeReadResult = () => {
    try {
      return readResult(input.spawnId, input.homeDir);
    } catch {
      return undefined;
    }
  };
  try {
    return (input.dispatch ?? NOOP_DISPATCH_TRACE).span(
      "steward.handoff_eligibility",
      (span) => {
        const result = safeReadResult();
        if (!result) {
          setEligibilitySpanAttributes(span, {
            spawnId: input.spawnId,
            result,
            eligible: false,
            reason: "missing",
          });
          throw new HatcherySpawnError(
            `Spawn ${input.spawnId} is not eligible for Steward handoff: extraction result is missing.`,
          );
        }
        if (result.status === "failed") {
          setEligibilitySpanAttributes(span, {
            spawnId: input.spawnId,
            result,
            eligible: false,
            reason: "failed",
          });
          throw new HatcherySpawnError(
            `Spawn ${input.spawnId} is not eligible for Steward handoff: extraction failed (${result.failureReason}).`,
          );
        }
        if (
          result.patch.patchText.trim().length === 0 ||
          result.patch.touchedPaths.length === 0 ||
          !result.patch.patchText.includes("diff --git ") ||
          !patchHasRealChange(result.patch.patchText)
        ) {
          setEligibilitySpanAttributes(span, {
            spawnId: input.spawnId,
            result,
            eligible: false,
            reason: "noop",
          });
          throw new HatcherySpawnError(
            `Spawn ${input.spawnId} is not eligible for Steward handoff: validated patch is empty or no-op.`,
          );
        }

        setEligibilitySpanAttributes(span, {
          spawnId: input.spawnId,
          result,
          eligible: true,
          reason: "ready",
        });
        return {
          eligible: true,
          handoff: {
            spawnId: result.spawnId,
            backend: result.backend,
            patchText: result.patch.patchText,
            patchSha256: result.patch.sha256,
            touchedPaths: result.patch.touchedPaths,
            extractedAt: result.extractedAt,
          },
        };
      },
    );
  } catch {
    const result = safeReadResult();
    if (!result) {
      return refusal(
        "missing",
        `Spawn ${input.spawnId} is not eligible for Steward handoff: extraction result is missing.`,
      );
    }
    if (result.status === "failed") {
      const diagnostic = result.diagnostic
        ? `Spawn ${input.spawnId} is not eligible for Steward handoff: extraction failed (${result.failureReason}). ${result.diagnostic}`
        : `Spawn ${input.spawnId} is not eligible for Steward handoff: extraction failed (${result.failureReason}).`;
      return refusal(
        "failed",
        diagnostic,
        {
          failureReason: result.failureReason,
          backend: result.backend,
          extractedAt: result.extractedAt,
        },
      );
    }
    return refusal(
      "noop",
      `Spawn ${input.spawnId} is not eligible for Steward handoff: validated patch is empty or no-op.`,
      {
        backend: result.backend,
        extractedAt: result.extractedAt,
      },
    );
  }
}

const NOOP_DISPATCH_TRACE: DispatchTrace = {
  enabled: false,
  spanContext: () => undefined,
  span: (_name, fn) => fn({ setAttributes: () => {}, setError: () => {}, spanContext: () => undefined }),
  spanAsync: (_name, fn) => fn({ setAttributes: () => {}, setError: () => {}, spanContext: () => undefined }),
  setAttributes: () => {},
  recordException: () => {},
  traceparent: () => undefined,
  end: () => {},
};

/**
 * The planning verb (`cut`, `render`, …) a spawn ran, from the Smithy command in
 * its operator prompt or, failing that, the slice id suffix. Undefined for code
 * verbs (`forge`, `fix`) and unrecognised requests.
 */
export function planningVerbOf(operatorPrompt: string, sliceId?: string): PlanningVerb | undefined {
  const command = /\bsmithy\.([a-z]+)\b/i.exec(operatorPrompt)?.[1]?.toLowerCase();
  const verb = command ?? PLANNING_VERBS.find((v) => String(sliceId ?? "").toLowerCase().endsWith(`-${v}`));
  return PLANNING_VERBS.find((v) => v === verb);
}

/** The skill the handoff prompt asks the Steward to run. */
export const STEWARD_REVIEW_SKILL = "march-steward:steward-review";

/** The skill a standalone handoff also asks for, to publish in the same turn. */
export const STEWARD_PR_SKILL = "march-steward:steward-pr";

/**
 * How the Steward is asked to finish. `review`: a dispatch the Legate tracks,
 * where the Steward reports a typed verdict and the Legate asks for publication
 * later. `standalone`: any other dispatch. No Legate follows it, so nothing
 * would send that later prompt; the Steward reviews and opens the pull request
 * in one turn. The value is a span attribute, so it stays a fixed pair.
 */
export type StewardHandoffMode = "review" | "standalone";

/**
 * `review` only when the dispatch names a slice AND the Legate tracks it
 * (`legateTracked`, see {@link HatcherySpawnOptions}). A slice id alone does not
 * establish that: an operator's `march hatchery spawn --slice-id` names a slice
 * no Legate will follow, and a review-only prompt would strand its change.
 */
export function stewardHandoffMode(
  sliceId: string | undefined,
  legateTracked: boolean | undefined,
): StewardHandoffMode {
  return sliceId?.trim() && legateTracked === true ? "review" : "standalone";
}

/** Steering guidance for a planning steward (launch-failure recovery plan, step 1). */
function steeringGuidance(verb: PlanningVerb, mode: StewardHandoffMode): string[] {
  const afterAnswer = [
    "- When the human answers: apply the decision to the spec or task file (mark the debt row",
    "  resolved and remove the gate), commit and push to the PR branch, remove the label with",
    `  \`gh pr edit <number> --remove-label ${NEEDS_STEERING_LABEL}\`, mark it ready with`,
    "  `gh pr ready <number>`, and report the PR as done.",
  ];
  const check = [
    `Steering check (this is a planning step: smithy.${verb}):`,
    `Before you ${mode === "standalone" ? "publish" : "report"}, check whether the change gates any slice on an unresolved decision:`,
    "wording such as \"slice N must not be forged until SD-001 is resolved\", \"blocked until X is",
    "decided\", or a slice that cannot be built until a human chooses between options.",
    "- Ordinary specification debt is NOT a reason to escalate. Agents build through open debt;",
    "  only an explicit gate on a decision the work cannot proceed without counts.",
  ];
  if (mode === "standalone") {
    return [
      ...check,
      "- If there is no such gate, publish as usual.",
      "- If there is a gate, the verdict is steering. Still publish, with three differences: open the",
      "  pull request as a draft (`gh pr create --draft`); list each question under",
      "  `## Steering required` (the decision, its options with their trade-offs, and the slices it",
      `  blocks); and add the ${NEEDS_STEERING_LABEL} label (\`gh label create ${NEEDS_STEERING_LABEL}`,
      `  --color ${NEEDS_STEERING_LABEL_SPEC.color} --force\`, then \`gh pr edit <number> --add-label ${NEEDS_STEERING_LABEL}\`).`,
      "  End with a `NEED:` line that asks the human to decide.",
      ...afterAnswer,
    ];
  }
  return [
    ...check,
    "- If there is no such gate, report as usual.",
    "- If there is a gate, report `--verdict steering` and pass `--question` once for each steering",
    "  question: the decision, its options with their trade-offs, and the slices it blocks.",
    "  When you are asked to publish, the pull request opens as a draft with the",
    `  ${NEEDS_STEERING_LABEL} label, and March will not auto-merge it while either holds.`,
    ...afterAnswer,
  ];
}

/**
 * The handoff prompt. For a dispatch the Legate tracks it asks the Steward to
 * review the applied patch with the `march-steward:steward-review` skill and to
 * report a typed verdict; publication is a later prompt, sent by the Legate
 * once it has read the verdict. For a standalone dispatch (`mode:
 * "standalone"`: no slice, or a slice the Legate did not dispatch) nothing
 * sends that later prompt, so this one asks for the review and the pull request
 * in a single turn and tells the Steward to skip the report commands, which
 * record a result for a tracked dispatch. Either way it states the contract in
 * full, so a Steward whose skill did not load can still finish.
 *
 * Throws {@link HatcherySpawnError} for a `baseBranch` that is not a Git branch
 * name: dropping it would open the pull request against the repository default.
 */
export function buildManagerPrompt(input: {
  readonly operatorPrompt: string;
  readonly sliceId?: string;
  readonly patchPath?: string;
  readonly spawnOutputPath?: string;
  readonly metadataPath?: string;
  /** The branch the dispatch asked the pull request to target, when it named one. */
  readonly baseBranch?: string;
  /** Default `review`. The caller decides it with {@link stewardHandoffMode}. */
  readonly mode?: StewardHandoffMode;
}): string {
  // Any Git branch name is kept (`release/été` is one). It is rendered quoted:
  // as inline code in prose, and as one shell argument after `--base`.
  const baseBranch = input.baseBranch?.trim() || undefined;
  if (baseBranch !== undefined && !isGitBranchName(baseBranch)) throw new HatcherySpawnError(INVALID_BASE_BRANCH);
  const baseFlag = baseBranch ? inlineCode(`--base ${shellArgument(baseBranch)}`) : "";
  const artifactGuidance =
    input.patchPath || input.metadataPath || input.spawnOutputPath
      ? [
          "Validated handoff artifacts:",
          input.patchPath
            ? `- Patch input: ${input.patchPath} (validated ExtractionResult.patch.patchText; already applied).`
            : "- Patch input: already applied from validated ExtractionResult.patch.patchText.",
          input.metadataPath
            ? `- Handoff metadata: ${input.metadataPath} (spawn id, backend, touched paths, digest, extraction timestamp).`
            : "- Handoff metadata: recorded with spawn artifacts.",
          input.spawnOutputPath
            ? `- Diagnostic log: ${input.spawnOutputPath} (bounded review context only; do not use it as patch input).`
            : "- Diagnostic log: bounded review context only; do not use raw backend output as patch input.",
          "",
        ]
      : [];
  const planningVerb = planningVerbOf(input.operatorPrompt, input.sliceId);
  const verdicts = planningVerb ? "passed|unavailable|failed|steering" : "passed|unavailable|failed";
  const reviewSteps = [
    "1. Review the staged change (`git status --short`, `git diff --cached`) against the request for",
    "   correctness and security, and run the smallest meaningful verification for the touched code.",
    "2. Correct what you can in this checkout, and stage it: every acceptance criterion in scope is",
    "   met, and every tasks.md row the change completes reads `[x]`.",
  ];
  const verdictMeanings = [
    "   passed: reviewed and verified. unavailable: reviewed, but the verification could not run.",
    input.mode === "standalone"
      ? "   failed: it needs a correction you could not make."
      : "   failed: it needs a correction you could not make; name it in the summary.",
    ...(planningVerb
      ? ["   steering: it gates a slice on an unresolved decision (see the steering check)."]
      : []),
  ];
  if (input.mode === "standalone") {
    return [
      "You are the March Steward for a completed spawn.",
      "",
      "The spawn's validated patch is applied and staged in this checkout. Nothing is committed or pushed.",
      "No Legate follows this spawn, so nothing asks you to publish later. Review the change",
      "and open the pull request in this one turn.",
      ...(baseBranch ? [`The pull request targets ${inlineCode(baseBranch)}.`] : []),
      "",
      `Original request:\n${input.operatorPrompt.trimEnd()}`,
      "",
      ...artifactGuidance,
      `Review first. Use the ${STEWARD_REVIEW_SKILL} skill. If the skill does not load, do this:`,
      ...reviewSteps,
      `3. Decide the verdict (${verdicts}).`,
      ...verdictMeanings,
      "Do not run `march steward report review` or `march steward report published`. Both skills tell",
      "you to run them, but they record a result for a dispatch the Legate tracks, and this is not",
      "one: they fail here. Do not end the turn on a `REVIEW:` line either.",
      "",
      "If the verdict is failed, do not commit or push. End with",
      "`NEED: review failed — <what must be corrected>`.",
      "",
      `Otherwise publish now. Use the ${STEWARD_PR_SKILL} skill. If the skill does not load, do this:`,
      "4. Commit the reviewed change on this branch and push the exact branch",
      "   (`git push -u origin \"$(git branch --show-current)\"`).",
      `5. Open the pull request with \`gh pr create\`${baseFlag ? ` and ${baseFlag}` : ""}. Title it \`<verb>: <goal>\`, the verb being the`,
      "   Smithy command without its `smithy.` prefix; never the spawn id or the branch name. Give",
      "   the description `## Summary`, `## Spec debt & uncertainty` and `## Validation` sections,",
      "   and `## ⚠️ Manager corrections to the spawned draft` when you changed the worker's draft.",
      "End your reply with `PR: <url>` on the final line. If a step cannot be completed, end with",
      "`NEED: <summary> — <next action>`.",
      ...(planningVerb ? ["", ...steeringGuidance(planningVerb, "standalone")] : []),
    ].join("\n");
  }
  return [
    "You are the March Steward for a completed spawn.",
    "",
    "The spawn's validated patch is applied and staged in this checkout. Nothing is committed or pushed.",
    ...(baseBranch
      ? [`The pull request you are later asked to open targets ${inlineCode(baseBranch)}` +
          (shellArgument(baseBranch) === baseBranch ? "." : ` (pass ${baseFlag}).`)]
      : []),
    "",
    `Original request:\n${input.operatorPrompt.trimEnd()}`,
    "",
    ...artifactGuidance,
    `Use the ${STEWARD_REVIEW_SKILL} skill now. If the skill does not load, do this:`,
    ...reviewSteps,
    "3. End the turn by running",
    `   \`march steward report review --verdict <${verdicts}> --summary "<one or two sentences>"\`.`,
    ...verdictMeanings,
    "   After it succeeds, end your reply with `REVIEW: <verdict>` on the final line.",
    "   If the command fails, end with `NEED: review report failed — <the error>`.",
    "Do not commit, push or open a pull request in this turn. The Legate asks for publication after",
    "it reads your verdict.",
    ...(planningVerb ? ["", ...steeringGuidance(planningVerb, "review")] : []),
  ].join("\n");
}

async function stopTimedOutSteward(
  castra: CastraClient, dispatch: DispatchTrace, sessionId: string, profile: string, traceKey: string,
): Promise<void> {
  await dispatch.spanAsync("steward.timeout.stop", () => castra.removeSession({
    sessionId, profile, pruneWorktree: false, traceKey, signal: AbortSignal.timeout(20_000),
  })).catch(() => {});
}

const RESULT_RETRIEVAL_DIAGNOSTICS = {
  absent: "No worker result at the result location.",
  malformed: "The worker result has invalid JSON or fields.",
  unsupported_version: "The worker result schema version is unsupported.",
  oversized: "The worker result exceeds the size limit.",
  not_regular_file: "The worker result location is not a regular file in the result directory.",
  inconsistent: "The worker result contradicts itself or its patch evidence.",
  runtime_error: "The container runtime could not copy the worker result.",
} satisfies Record<keyof typeof RESULT_FAILURE_REASONS | "runtime_error", string>;

function saveWorkerResultEvidence(
  spawnId: string,
  homeDir: string | undefined,
  containerExitCode: number,
  retrieval: ResultRetrieval | { readonly status: "runtime_error" },
): void {
  const dir = hatcherySpawnLogDir(spawnId, homeDir);
  const file = path.join(dir, "worker-result.json");
  const temp = `${file}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  const evidence = {
    spawnId,
    status: retrieval.status,
    containerExitCode,
    retrievedAt: new Date().toISOString(),
    ...(retrieval.status === "retrieved"
      ? { result: retrieval.result }
      : { diagnostic: RESULT_RETRIEVAL_DIAGNOSTICS[retrieval.status] }),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Preserve the original write failure.
    }
    throw new SpawnRecordError(`Failed to save worker result evidence at "${file}": ${(err as Error).message}`);
  }
}

export function createHatcherySpawnArtifacts(input: {
  readonly spawnId: string;
  readonly homeDir?: string;
  readonly spawnOutput: string;
  readonly patch: string;
  readonly managerPrompt: string;
  readonly metadata: Record<string, unknown>;
}): HatcherySpawnArtifacts {
  const dir = hatcherySpawnLogDir(input.spawnId, input.homeDir);
  fs.mkdirSync(dir, { recursive: true });

  const spawnOutputPath = path.join(dir, "spawn-output.log");
  const patchPath = path.join(dir, "patch.diff");
  const managerPromptPath = path.join(dir, "manager-prompt.md");
  const metadataPath = path.join(dir, "metadata.json");

  fs.writeFileSync(spawnOutputPath, input.spawnOutput, "utf-8");
  fs.writeFileSync(patchPath, input.patch, "utf-8");
  fs.writeFileSync(managerPromptPath, input.managerPrompt, "utf-8");
  fs.writeFileSync(
    metadataPath,
    JSON.stringify(
      {
        ...input.metadata,
        artifacts: {
          dir,
          spawnOutputPath,
          patchPath,
          managerPromptPath,
          metadataPath,
        },
      },
      null,
      2,
    ) + "\n",
    "utf-8",
  );

  return { dir, spawnOutputPath, patchPath, managerPromptPath, metadataPath };
}

/**
 * Launch the steward (manager) session through Castra's HTTP API. Castra owns
 * the one tmux server / agent-deck install; it performs the launch, the
 * concurrent-launch worktree-race guard, the worktree-path resolution, and the
 * session-level auto-mode set server-side (see `src/castra/adapter.ts`). The
 * Hatchery only needs the resulting session — its worktree is created on the
 * shared host HOME, which the Hatchery container mounts at the identical path so
 * the patch-apply and build-context steps can still operate on it locally.
 *
 * A Castra `conflict` (409) — a launch that raced onto the wrong worktree —
 * surfaces here as a HatcherySpawnError so the loop re-dispatches on the next
 * tick rather than corrupting the colliding spawn's worktree.
 */
export async function launchAgentDeckManager(
  input: {
    readonly repoPath: string;
    readonly spawnId: string;
    readonly branch: string;
    readonly title: string;
    readonly group: string;
    readonly profile: string;
    readonly traceKey?: string;
    /** Dispatch slice id, stamped into the session's queryable metadata (#214). */
    readonly sliceId?: string;
    /** Steward deadline; aborts the launch in addition to Castra's own budget. */
    readonly signal?: AbortSignal;
    /** Integration attempt id, stamped into the session metadata. */
    readonly attemptId?: string;
    /** False attaches to the existing branch checkout instead of creating it. */
    readonly createBranch?: boolean;
  },
  castra: CastraClient = createCastraClientFromEnv(),
): Promise<AgentDeckManagerSession> {
  let session;
  try {
    session = await castra.launchSession({
      signal: input.signal,
      profile: input.profile,
      repoPath: input.repoPath,
      branch: input.branch,
      title: input.title,
      group: input.group,
      model: DEFAULT_MANAGER_MODEL,
      traceKey: input.traceKey,
      ...(input.createBranch === false && { createBranch: false }),
      // Self-describe the session so Herald's pull path can reconcile it to its
      // slice by exact id, not the brittle worktree/title heuristic (#214).
      metadata: {
        spawnId: input.spawnId,
        ...(input.sliceId ? { sliceId: input.sliceId } : {}),
        // Lets Legate find this attempt's session exactly when Hatchery never
        // learned it, for example after a lost launch acknowledgement.
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      },
    });
  } catch (err) {
    if (input.signal?.aborted) {
      // Castra may still finish a launch the deadline aborted. Report any such
      // session so the caller's timeout path can stop it.
      const created = await findLaunchedManager(castra, input).catch(() => undefined);
      if (created) throw new ManagerLaunchAbortedError(created);
    }
    throw new HatcherySpawnError(
      `Castra session launch failed: ${
        err instanceof CastraClientError || err instanceof Error
          ? err.message
          : String(err)
      }`,
    );
  }

  if (!session.worktreePath) {
    throw new HatcherySpawnError(
      `Castra session "${session.sessionId}" did not report a worktree path.`,
    );
  }

  return {
    sessionId: session.sessionId,
    title: session.title || input.title,
    group: session.group || input.group,
    branch: session.branch || input.branch,
    worktreePath: session.worktreePath,
  };
}

/** Keep the apply details of `cause` on an outcome error. */
function withErrorDetails(error: unknown, cause: unknown): unknown {
  if (!(error instanceof IntegrationOutcomeError)) return error;
  if (cause instanceof StewardApplyError) return error.withDetails({ application: cause.application });
  return error;
}

/** A deadline aborted the launch after Castra had created the session. */
export class ManagerLaunchAbortedError extends HatcherySpawnError {
  constructor(readonly manager: AgentDeckManagerSession) {
    super("Castra session launch exceeded the Steward deadline.");
    this.name = "ManagerLaunchAbortedError";
  }
}

const LAUNCH_RECONCILE_TIMEOUT_MS = 10_000;

async function findLaunchedManager(
  castra: CastraClient,
  input: { readonly spawnId: string; readonly profile: string; readonly group: string; readonly title: string; readonly branch: string },
): Promise<AgentDeckManagerSession | undefined> {
  const sessions = await castra.listSessions(
    input.profile, input.group, AbortSignal.timeout(LAUNCH_RECONCILE_TIMEOUT_MS),
  );
  const session = sessions.find((candidate) => candidate.metadata?.spawnId === input.spawnId);
  if (!session) return undefined;
  return {
    sessionId: session.sessionId,
    title: session.title || input.title,
    group: session.group || input.group,
    branch: session.branch || input.branch,
    worktreePath: session.worktreePath,
  };
}

export async function removeAgentDeckManager(
  input: {
    readonly sessionId: string;
    readonly profile: string;
    readonly traceKey?: string;
  },
  castra: CastraClient = createCastraClientFromEnv(),
): Promise<void> {
  try {
    await castra.removeSession({
      profile: input.profile,
      sessionId: input.sessionId,
      pruneWorktree: true,
      traceKey: input.traceKey,
    });
  } catch {
    // Best-effort cleanup for failed handoffs. Surface the original error.
  }
}

export async function sendPromptToAgentDeckManager(
  input: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly profile: string;
    readonly traceKey?: string;
    readonly signal?: AbortSignal;
  },
  castra: CastraClient = createCastraClientFromEnv(),
): Promise<void> {
  try {
    await castra.sendPrompt({
      profile: input.profile,
      sessionId: input.sessionId,
      prompt: input.prompt,
      traceKey: input.traceKey,
      signal: input.signal,
    });
  } catch (err) {
    throw new HatcherySpawnError(
      `Castra session send failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Diff-stat summary of a patch file, for `steward.apply` span attributes (#244). */
export interface PatchSummary {
  /** Count of `diff --git` headers (one per file). */
  readonly files: number;
  /** Patch size in bytes. */
  readonly bytes: number;
  /** First target path (`b/<path>`) in the patch, or undefined when empty. */
  readonly firstPath: string | undefined;
}

/** Summarize a patch file without throwing — a missing/empty patch is `0/0`. */
export function summarizePatch(patchPath: string): PatchSummary {
  let content = "";
  try {
    content = fs.readFileSync(patchPath, "utf-8");
  } catch {
    return { files: 0, bytes: 0, firstPath: undefined };
  }
  const files = (content.match(/^diff --git /gm) ?? []).length;
  const first = content.match(/^diff --git a\/.+? b\/(.+)$/m);
  return {
    files,
    bytes: Buffer.byteLength(content, "utf-8"),
    firstPath: first?.[1],
  };
}

/**
 * The line of git's stderr that best explains the failure. Prefers the first
 * `error:` line (the canonical reject git emits for `--index`), and falls back to
 * the `--3way` conflict summary (`Applied patch to '<path>' with conflicts.` /
 * `U <path>`), which carries no `error:` prefix.
 */
export function firstGitRejectLine(stderr: string): string | undefined {
  const lines = stderr.split("\n").map((l) => l.trim());
  const errorLine = lines.find((l) => l.startsWith("error:"));
  if (errorLine) return errorLine;
  return lines.find(
    (l) => l.includes("with conflicts") || /^U[\t ]/.test(l),
  );
}

/**
 * The offending file path from a git-apply reject line. Handles the `--index`
 * forms (`error: patch failed: <path>:<line>` and `error: <path>: <reason>` such
 * as "already exists in index") and the `--3way` conflict forms (`Applied patch
 * to '<path>' with conflicts.` and `U <path>`).
 */
export function offendingPathFromReject(
  rejectLine: string | undefined,
): string | undefined {
  if (!rejectLine) return undefined;
  const conflict = rejectLine.match(/Applied patch to '(.+)' with conflicts/);
  if (conflict) return conflict[1];
  const unmerged = rejectLine.match(/^U[\t ]+(.+)$/);
  if (unmerged) return unmerged[1].trim();
  const stripped = rejectLine.replace(/^error:\s*/, "");
  const patchFailed = stripped.match(/^patch failed:\s*(.+):\d+$/);
  if (patchFailed) return patchFailed[1];
  const colon = stripped.match(/^(.+?):\s/);
  return colon?.[1];
}

/** Which apply strategy succeeded — recorded on the span so a `--3way` save is visible. */
export type PatchApplyStrategy = "index" | "index-3way";

/**
 * A `git apply` failure that survived the `--3way` fallback (#244). Carries the
 * parsed diagnostics so the `steward.apply` span/log can name the offending path
 * and reject without re-parsing. Subclasses {@link HatcherySpawnError} so the
 * dispatch catch still classifies it as a clean Hatchery failure.
 */
export class PatchApplyError extends HatcherySpawnError {
  readonly stderr: string;
  readonly firstRejectLine: string | undefined;
  readonly offendingPath: string | undefined;
  constructor(stderr: string, fallbackMessage?: string) {
    super(
      stderr
        ? `git apply failed in manager worktree:\n${stderr}`
        : `git apply failed in manager worktree: ${fallbackMessage ?? ""}`,
    );
    this.name = "PatchApplyError";
    this.stderr = stderr;
    this.firstRejectLine = firstGitRejectLine(stderr);
    this.offendingPath = offendingPathFromReject(this.firstRejectLine);
  }
}

/**
 * Apply the worker's patch into the manager worktree. Tries `git apply --index`,
 * then falls back to `git apply --index --3way` (#244): a new-file-on-existing or
 * context-drifted patch the base happens to already contain can still merge where
 * a 3-way merge resolves it. A genuine conflict still fails — now with a parsed
 * {@link PatchApplyError} so the failure is legible in telemetry rather than a
 * bare stderr string — and is routed through the dispatch rollback / self-heal.
 */
export function applyPatchToManagerWorktree(input: {
  readonly patchPath: string;
  readonly worktreePath: string;
  readonly repoPath?: string;
}): PatchApplyStrategy {
  // Pre-check cwd existence so we don't surface Node's misleading
  // "spawnSync git ENOENT" — which happens when execFileSync can't chdir
  // to the manager worktree, and looks identical to "git is not
  // installed." The race in launchAgentDeckManager used to produce this
  // error every time a concurrent dispatch attached to the wrong session;
  // even after the race fix, surfacing a clear message keeps future
  // failures debuggable.
  const worktreePath = input.worktreePath.trim();
  if (worktreePath.length === 0) {
    throw new HatcherySpawnError(
      "git apply --index aborted: manager worktree path is empty.",
    );
  }
  if (!fs.existsSync(worktreePath)) {
    throw new HatcherySpawnError(
      `git apply --index aborted: manager worktree not found at ${worktreePath}. ` +
        `This usually means launchAgentDeckManager attached to the wrong session (race) ` +
        `or the worktree was removed between launch and patch-apply.`,
    );
  }
  const repoPath = input.repoPath?.trim();
  if (repoPath) {
    // Refuse to apply into the operator checkout. An exact `path.resolve`
    // comparison is too weak (#389 review): a symlinked operator checkout
    // (common with mounted volumes) or a path *inside* the checkout (a
    // subdirectory) both compare unequal and slip past. Collapse the worktree
    // to its git top-level so a subdirectory maps back to the checkout root,
    // and realpath both sides so symlinks can't disguise the same directory.
    const worktreeTop = worktreeGitToplevel(worktreePath) ?? worktreePath;
    if (realPath(worktreeTop) === realPath(repoPath)) {
      throw new HatcherySpawnError(
        `git apply --index aborted: refusing to apply Steward handoff patch in the operator checkout at ${worktreePath}. ` +
          `Expected a manager or spawn worktree branch.`,
      );
    }
  }
  assertBranchOwnedWorktree(worktreePath);
  return applyWithFallback(worktreePath, input.patchPath);
}

function applyWithFallback(worktreePath: string, patchPath: string, patchText?: string): PatchApplyStrategy {
  try {
    runGitApply(["apply", "--index", patchPath], worktreePath, patchText);
    return "index";
  } catch (errIndex) {
    if (gitTimedOut(errIndex)) throw errIndex;
    const stderrIndex = stderrText((errIndex as { stderr?: unknown }).stderr);
    // Defensive fallback (#244): a 3-way merge can resolve a patch whose base
    // context drifted (e.g. a "new file" the worktree base already has). It
    // never silently masks a real conflict — that still throws below.
    try {
      runGitApply(["apply", "--index", "--3way", patchPath], worktreePath, patchText);
      return "index-3way";
    } catch (err3way) {
      if (gitTimedOut(err3way)) throw err3way;
      const stderr3way = stderrText((err3way as { stderr?: unknown }).stderr);
      // Combine both rejects: the plain `--index` stderr names the path with an
      // `error:` line, while the `--3way` stderr explains why the merge couldn't
      // resolve it. Together they make the failure root-causable from telemetry.
      const combined = [
        stderrIndex ? `--index:\n${stderrIndex}` : "",
        stderr3way ? `--index --3way:\n${stderr3way}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      throw new PatchApplyError(combined, (err3way as Error).message);
    }
  }
}

/**
 * Canonicalize a path, resolving symlinks. Falls back to `path.resolve` when the
 * target can't be stat'd (e.g. it was removed between checks) so the caller still
 * gets a comparable absolute path rather than a throw.
 */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The git checkout root (`git rev-parse --show-toplevel`) for `cwd`, or undefined
 * when `cwd` isn't inside a git worktree. A subdirectory of a checkout collapses
 * to the checkout root, so it can be compared against the operator repo path.
 */
function worktreeGitToplevel(cwd: string): string | undefined {
  try {
    return runGitCapture(["rev-parse", "--show-toplevel"], cwd) || undefined;
  } catch {
    return undefined;
  }
}

function assertBranchOwnedWorktree(worktreePath: string): void {
  let branch = "";
  try {
    branch = stewardGit(worktreePath, "rev-parse", "--abbrev-ref", "HEAD").trim();
  } catch (err) {
    throw new HatcherySpawnError(
      `git apply --index aborted: manager worktree at ${worktreePath} is not a readable git worktree. ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!branch || branch === "HEAD") {
    throw new HatcherySpawnError(
      `git apply --index aborted: manager worktree at ${worktreePath} is not on a branch-owned checkout.`,
    );
  }
}

function gitTimedOut(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ETIMEDOUT";
}

function runGitApply(args: string[], cwd: string, input?: string): void {
  execFileSync("git", args, {
    cwd,
    env: { ...hatcheryGitEnv(), LC_ALL: "C" },
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"],
    maxBuffer: EXEC_MAX_BUFFER,
    timeout: stewardTimeRemaining(5_000),
    killSignal: "SIGKILL",
  });
}

function stewardGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: hatcheryGitEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: EXEC_MAX_BUFFER,
    timeout: stewardTimeRemaining(5_000),
    killSignal: "SIGKILL",
  });
}

function integrationBranchForManager(worktreePath: string, dispatchBranch: string): string {
  const agentDeckBranch = orphanManagerBranch(dispatchBranch);
  try {
    // Castra can report a symbolic launch name even when agent-deck used its
    // feature/ prefix. Record the exact ref from the requested branch family.
    const ref = stewardGit(worktreePath, "symbolic-ref", "--quiet", "HEAD").trimEnd();
    if (ref === "refs/heads/" + dispatchBranch) return dispatchBranch;
  } catch {
    // Authorization reports an unavailable or detached checkout if it persists.
  }
  return agentDeckBranch;
}

interface StewardTarget {
  readonly spawnId: string;
  readonly repoPath: string;
  readonly managerWorktreePath: string;
  readonly homeDir?: string;
}

function targetFailureReason(error: unknown): string {
  if (error instanceof SpawnRecordError) return "missing_lifecycle_state";
  if (gitTimedOut(error)) return "timeout";
  return "integration_target_unavailable";
}

interface AuthorizedStewardTarget {
  readonly target: string;
  readonly branchRef: string;
}

function stewardHeadRef(target: string): string {
  return stewardGit(target, "symbolic-ref", "--quiet", "HEAD").trimEnd();
}

function resolveStewardTarget(input: StewardTarget): AuthorizedStewardTarget {
  const record = loadSpawnRecord(input.spawnId, input.homeDir);
  if (!record || record.id !== input.spawnId) throw new SpawnRecordError("missing_lifecycle_state");
  if (!record.repoPath || !record.worktreePath || !record.integrationBranch) {
    throw new Error("integration_target_unavailable");
  }
  return authorizeLinkedCheckout(input, {
    repoPath: record.repoPath,
    worktreePath: record.worktreePath,
    integrationBranch: record.integrationBranch,
  });
}

/**
 * The checkout must be a linked worktree (never the operator checkout) of the
 * requested repository, at the manager path, with the exact branch checked out.
 */
function authorizeLinkedCheckout(
  input: StewardTarget,
  record: { readonly repoPath: string; readonly worktreePath: string; readonly integrationBranch: string },
): AuthorizedStewardTarget {
  const gitPath = (cwd: string, flag: string) =>
    fs.realpathSync(stewardGit(cwd, "rev-parse", "--path-format=absolute", flag).replace(/\n$/, ""));
  const repo = gitPath(record.repoPath, "--show-toplevel");
  const target = fs.realpathSync(record.worktreePath);
  const commonDir = gitPath(repo, "--git-common-dir");
  if (
    repo !== gitPath(input.repoPath, "--show-toplevel") ||
    target === repo ||
    target !== gitPath(target, "--show-toplevel") ||
    target !== fs.realpathSync(input.managerWorktreePath) ||
    gitPath(target, "--git-common-dir") !== commonDir ||
    gitPath(target, "--git-dir") === commonDir ||
    stewardHeadRef(target) !== "refs/heads/" + record.integrationBranch
  ) {
    throw new Error("integration_target_unavailable");
  }
  stewardGit(target, "rev-parse", "--verify", "HEAD^{commit}");
  return { target, branchRef: "refs/heads/" + record.integrationBranch };
}

function canAuthorizeRollback(
  target: StewardTarget | undefined,
  integrationBranch: string,
): boolean {
  if (!target) return false;
  try {
    if (loadSpawnRecord(target.spawnId, target.homeDir)) {
      resolveStewardTarget(target);
    } else {
      // No lifecycle record was written (e.g. record_init failed): authorize the
      // values that would have been recorded, with the same checkout checks.
      authorizeLinkedCheckout(target, {
        repoPath: target.repoPath,
        worktreePath: target.managerWorktreePath,
        integrationBranch,
      });
    }
    return true;
  } catch {
    return false;
  }
}

function applyStewardHandoff(input: StewardTarget & {
  readonly handoff: StewardHandoffInput;
  readonly span: DispatchSpanHandle;
}): PatchApplicationResult {
  const { spawnId, handoff, span } = input;
  const touchedPaths = [...new Set(handoff.touchedPaths)].sort();
  let targetAuthorized = false;
  const fail = (diagnostic: string) =>
    new StewardApplyError({ spawnId, status: "failed", touchedPaths, diagnostic }, targetAuthorized);

  try {
    const { target, branchRef } = resolveStewardTarget(input);
    if (handoff.spawnId !== spawnId) throw fail("patch_apply_failed");
    const expectedStaged = touchedPaths.filter((name) => !patchUnstagedCopySources(handoff.patchText).has(name));
    const assertOnBranch = () => {
      // Another process could switch this clean worktree between authorization,
      // application, and the Steward handoff (#735 review). A switched checkout
      // is no longer the authorized target, so rollback must not touch it.
      if (stewardHeadRef(target) !== branchRef) {
        targetAuthorized = false;
        throw fail("integration_target_unavailable");
      }
    };

    targetAuthorized = true;
    const staged = () => stewardGit(target, "diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=none", "-z")
      .split("\0").filter(Boolean).sort();
    if (staged().length) throw fail("staged_paths_mismatch");

    let strategy: PatchApplyStrategy;
    assertOnBranch();
    try {
      strategy = applyWithFallback(target, "-", handoff.patchText);
    } catch (error) {
      // Git diagnostics can include private paths and content. Expose a fixed reason.
      if (error instanceof PatchApplyError &&
          /patch does not apply|patch failed|already exists|with conflicts|does not match index/i.test(error.stderr)) {
        throw fail("patch_conflict");
      }
      throw error;
    }
    span.setAttributes({ "march.patch.strategy": strategy });
    const paths = staged();
    if (!paths.length) throw fail("empty_staged_diff");
    if (paths.length !== expectedStaged.length || paths.some((name, i) => name !== expectedStaged[i])) {
      throw fail("staged_paths_mismatch");
    }
    assertOnBranch();

    return { spawnId, status: "applied", touchedPaths, appliedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof StewardApplyError) throw error;
    throw fail(targetAuthorized && !gitTimedOut(error) ? "patch_apply_failed" : targetFailureReason(error));
  }
}

/** Run a git command for its side effect, discarding stdout. */
function runGitQuiet(args: readonly string[], cwd: string): void {
  execFileSync("git", args as string[], {
    cwd,
    env: hatcheryGitEnv(),
    stdio: ["ignore", "ignore", "pipe"],
    maxBuffer: EXEC_MAX_BUFFER,
    timeout: stewardTimeRemaining(5_000),
    killSignal: "SIGKILL",
  });
}

/** Run a git command and return its trimmed stdout. */
function runGitCapture(args: readonly string[], cwd: string): string {
  return execFileSync("git", args as string[], {
    cwd,
    env: hatcheryGitEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: EXEC_MAX_BUFFER,
    timeout: stewardTimeRemaining(5_000),
    killSignal: "SIGKILL",
  }).trim();
}

/**
 * True iff `ancestor` is an ancestor of (or identical to) `descendant`.
 * `git merge-base --is-ancestor` exits 0 when true, 1 when false, and non-0/1
 * on error (e.g. either ref is missing) — all non-zero exits surface as a throw,
 * which we treat as "not a safe fast-forward".
 */
function isAncestor(ancestor: string, descendant: string, cwd: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      env: hatcheryGitEnv(),
      stdio: ["ignore", "ignore", "ignore"],
      maxBuffer: EXEC_MAX_BUFFER,
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a repo's default branch (e.g. `main` / `master`) from
 * `refs/remotes/origin/HEAD`, falling back to `main` when `origin/HEAD` is not
 * set locally. Exposed for tests.
 */
export function resolveDefaultBranch(worktreePath: string): string {
  // origin/HEAD unset (e.g. a worktree whose remote HEAD was never fetched) —
  // fall through to the conventional default.
  return readOriginHead(worktreePath) ?? "main";
}

function readOriginHead(worktreePath: string): string | undefined {
  try {
    const ref = runGitCapture(
      ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      worktreePath,
    );
    return ref.replace(/^origin\//, "").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pin a freshly-created manager worktree to the up-to-date default branch so the
 * worker's snapshot base — and the apply target, which is this same worktree —
 * contain already-merged files (#460).
 *
 * Without this, agent-deck cuts the worktree from whatever stale local base it
 * chose and never fetches; when that base predates a merge that *created* a
 * file, the worker can't see it, authors it from scratch, and the resulting
 * `new file` patch is rejected at apply time ("already exists in index") — a
 * conflict `--3way` cannot resolve — stranding the slice after the recovery
 * budget is spent.
 *
 * Safe to hard-reset because the manager branch has no commits yet (the worker
 * runs against a container snapshot, not this worktree). GitHub origins use
 * a repository-scoped Tessera entitlement over HTTPS.
 *
 * The reset is **fast-forward-only**: it pins to `origin/<default>` ONLY when
 * that ref is at least as new as the worktree's current HEAD (HEAD is an
 * ancestor of it). A divergent or locally-ahead base — or a failed fetch that
 * left a stale tracking ref behind HEAD — is left untouched and reported
 * `pinned: false`, so the pin never *regresses* the base below agent-deck's
 * original (review on #460). Returns the resolved default branch for telemetry.
 * Exposed for tests.
 */
export interface PinBaseResult {
  /** The resolved default branch (`main` / `master`). */
  readonly defaultBranch: string;
  /** Whether the origin fetch succeeded this run. */
  readonly fetched: boolean;
  /** Whether the worktree was hard-reset onto `origin/<default>`. */
  readonly pinned: boolean;
}

export async function pinManagerWorktreeToDefaultBranch(
  worktreePath: string,
  sliceId?: string,
  authorizeWrite?: () => void,
): Promise<PinBaseResult> {
  if (!fs.existsSync(worktreePath)) {
    return { defaultBranch: resolveDefaultBranch(worktreePath), fetched: false, pinned: false };
  }
  const origin = await resolveHatcheryOrigin(worktreePath);
  if (origin) authorizeWrite?.();
  // For a GitHub origin, ask GitHub through the same scope: a local origin/HEAD
  // is not refreshed by `git fetch` and can still name a renamed/deleted branch,
  // and guessing `main` without one would fail the fetch the same way.
  const defaultBranch = origin?.repo
    ? await readHatcheryGitHubDefaultBranch(origin.repo, sliceId)
    : readOriginHead(worktreePath) ?? "main";
  let fetched = false;
  if (origin) {
    const result = await runHatcheryNetworkGit(
      worktreePath, origin, ["fetch", "--no-recurse-submodules", "--no-auto-maintenance", "--"],
      ["+refs/heads/" + defaultBranch + ":refs/remotes/origin/" + defaultBranch],
      sliceId,
    );
    fetched = result === 0;
    if (!fetched && origin.repo) throw new HatcheryGitHubError("fetch_failed");
  }
  let tip: string | undefined;
  try {
    // Resolve once so another job cannot move the tracking ref between the
    // ancestry check and reset.
    const candidate = runGitCapture(
      ["rev-parse", "--verify", "refs/remotes/origin/" + defaultBranch + "^{commit}"],
      worktreePath,
    );
    if (isAncestor("HEAD", candidate, worktreePath)) tip = candidate;
  } catch {
    // Preserve the original base if there is no tracking ref or reset fails.
  }
  let pinned = false;
  if (tip) {
    authorizeWrite?.();
    try {
      runGitQuiet(["reset", "--hard", tip], worktreePath);
      pinned = true;
    } catch {
      // Preserve the original base if the reset fails.
    }
  }
  return { defaultBranch, fetched, pinned };
}

export type SpawnWorkerStage = "image_build" | "container_run";

/**
 * Bounds for the worker's Docker calls. Each returns the call's timeout in ms,
 * or undefined for the call's own default. `check` throws once the caller's
 * deadline has passed, and runs before the container is created;
 * `deadlinePassed` reports it without throwing, for the ending's classification.
 */
export interface SpawnWorkerBounds {
  readonly check: () => void;
  readonly build: () => number | undefined;
  readonly container: () => number | undefined;
  readonly wait: () => number | undefined;
  /** Each copy of the worker result and of its patch file. */
  readonly result: () => number | undefined;
  readonly deadlinePassed: () => boolean;
}

/** What the caller records as the worker half advances. Each runs where the worker would have written it. */
export interface SpawnWorkerHooks {
  readonly stage?: (stage: SpawnWorkerStage) => void;
  readonly imageBuilt?: (imageTag: string) => void;
  /** The container exists from here on: the caller removes it (or parks it). */
  readonly containerCreated?: (containerId: string) => void;
  readonly running?: (containerId: string) => void;
  /** The typed result as read from the stopped container (in the `spawn.result.persist` span). */
  readonly resultRetrieved?: (exitCode: number, retrieval: SpawnWorkerRetrieval) => void;
  readonly stopped?: (exitCode: number) => void;
}

export interface SpawnWorkerInput {
  readonly spawnId: string;
  readonly backend: SpawnBackend;
  /** The checkout the worker's snapshot is built from (its tracked files). */
  readonly sourcePath: string;
  /** The prompt the worker runs, already wrapped by {@link buildSpawnCommitPrompt}. */
  readonly prompt: string;
  readonly toolchain?: string;
  /** Parent of the `image.build`, `spawn.*` spans. */
  readonly trace: DispatchTrace;
  /** Resource attributes for the in-container emitter, besides `service.name`. */
  readonly otelAttributes: Readonly<Record<string, string>>;
  readonly bounds: SpawnWorkerBounds;
  readonly hooks?: SpawnWorkerHooks;
}

export type SpawnWorkerRetrieval = ResultRetrieval | { readonly status: "runtime_error" };
export type SpawnWorkerPatchFile = Awaited<ReturnType<typeof readSpawnWorkerPatch>>;

/**
 * How the worker ended. `failed` carries the class (deadline, agent CLI event,
 * runtime or result failure, or a result that is neither a patch nor a clean
 * decline). `no_changes` is the worker's own clean decline: the caller builds
 * its evidence. `patch_produced` carries the patch file, still unvalidated.
 */
export interface SpawnWorkerOutcome {
  readonly exitCode: number;
  readonly logs: string;
  readonly retrieval: SpawnWorkerRetrieval;
  readonly result?: WorkerResult;
  readonly agentFailureReason: AgentFailureReason;
  /** The patch file was read: a produced patch, no agent failure, and the deadline had not passed. */
  readonly patchEligible: boolean;
  readonly ending:
    | { readonly kind: "failed"; readonly failure: LaunchFailure }
    | { readonly kind: "no_changes" }
    | {
        readonly kind: "patch_produced";
        readonly patchFile: SpawnWorkerPatchFile;
        readonly metadata: NonNullable<WorkerResult["patch"]>;
      };
}

/**
 * The worker half of a spawn: build the snapshot image, create, fill and start
 * the container, wait for it, read its typed result, output and patch file,
 * then classify the ending. A real spawn ({@link runHatcherySpawn}) and the
 * canary ({@link runCanarySpawn}) both run exactly this. Docker failures before
 * the wait throw (`BuildError`, `LaunchError`, `SnapshotError`); every way the
 * worker itself can end is returned. The stopped container is left in place:
 * the caller removes or parks it, and removes the image once the build started.
 */
export async function runSpawnWorker(input: SpawnWorkerInput): Promise<SpawnWorkerOutcome> {
  const { trace, bounds, hooks = {} } = input;
  hooks.stage?.("image_build");
  trace.span("image.build", (buildSpan) => {
    const handle = createBuildContext(input.sourcePath);
    try {
      // Pick the toolchain layer image for this (agent, repo): an explicit
      // profile override wins, else auto-detect from the snapshot's marker
      // files. Node repos resolve to the unchanged base image (no layer), so
      // this is a no-op for today's node-only flow. The snapshot already
      // mirrors the worktree's tracked files, so detect against it.
      const resolvedToolchain = resolveToolchain(input.toolchain, handle.contextPath);
      const baseImage = resolveToolchainImage(input.backend.baseImage, resolvedToolchain.toolchain);
      buildSpan.setAttributes({
        "march.toolchain": resolvedToolchain.toolchain,
        "march.toolchain.source": resolvedToolchain.source,
      });
      const dockerfilePath = writeSpawnDockerfile(handle.contextPath, baseImage);
      const buildTimeoutMs = bounds.build();
      const imageTag = buildSpawnImage({
        spawnId: input.spawnId,
        contextPath: handle.contextPath,
        dockerfilePath,
        ...(buildTimeoutMs !== undefined && { timeoutMs: buildTimeoutMs }),
      });
      hooks.imageBuilt?.(imageTag);
    } finally {
      handle.cleanup();
    }
  });

  hooks.stage?.("container_run");
  bounds.check();
  let containerId: string | undefined;
  trace.span("spawn.start", () => {
    const otelCtx = buildSpawnOtelContext({
      traceparent: trace.traceparent(),
      attributes: { "service.name": "march-spawn", ...input.otelAttributes },
    });
    const createTimeoutMs = bounds.container();
    containerId = createSpawnContainer({
      spawnId: input.spawnId,
      backend: input.backend,
      otel: otelCtx,
      ...(createTimeoutMs !== undefined && { timeoutMs: createTimeoutMs }),
    });
    hooks.containerCreated?.(containerId);
    copyPromptToContainer(containerId, input.prompt, bounds.container());
    if (otelCtx) copyOtelEmitterToContainer(containerId, bounds.container());
    startSpawnContainer(containerId, bounds.container());
    hooks.running?.(containerId);
  });
  const id = containerId!;

  const { exitCode } = trace.span("spawn.end", () => waitForSpawnContainer(id, bounds.wait()));
  const retrieval: SpawnWorkerRetrieval = await trace.spanAsync("spawn.result", async () =>
    readSpawnWorkerResult(id, bounds.result()))
    .catch(() => ({ status: "runtime_error" } as const));
  if (hooks.resultRetrieved) {
    const persist = hooks.resultRetrieved;
    trace.span("spawn.result.persist", () => persist(exitCode, retrieval));
  }
  const logs = readSpawnContainerLogs(id);
  hooks.stopped?.(exitCode);
  // Agent CLI events outrank retrieval errors and the worker's own result.
  const agentFailureReason = classifyAgentFailure(logs);
  const deadlinePassed = bounds.deadlinePassed();
  const result = retrieval.status === "retrieved" ? retrieval.result : undefined;

  const patchEligible = !deadlinePassed && agentFailureReason === "none" && result?.outcome === "patch_produced";
  const patchFile = patchEligible
    ? await trace.spanAsync("spawn.patch", async () => readSpawnWorkerPatch(id, bounds.result()))
      .catch(() => undefined)
    : undefined;

  const base = { exitCode, logs, retrieval, ...(result && { result }), agentFailureReason, patchEligible };
  const failed = (failure: LaunchFailure): SpawnWorkerOutcome => ({ ...base, ending: { kind: "failed", failure } });
  if (deadlinePassed || bounds.deadlinePassed()) return failed(launchFailureFromReason("timeout"));
  if (agentFailureReason !== "none") return failed(launchFailureFromReason(classForAgentFailure(agentFailureReason)));
  if (retrieval.status === "runtime_error" || (result?.outcome === "patch_produced" && !patchFile)) {
    return failed(launchFailureFromReason("docker_error"));
  }
  if (retrieval.status !== "retrieved") return failed(launchFailureFromReason(RESULT_FAILURE_REASONS[retrieval.status]));
  if (result?.outcome === "no_changes") return { ...base, ending: { kind: "no_changes" } };
  if (result?.outcome !== "patch_produced" || !patchFile || !result.patch) {
    return failed(launchFailureFromReason("worker_exit"));
  }
  return { ...base, ending: { kind: "patch_produced", patchFile, metadata: result.patch } };
}

export function validateHatcherySpawnBackend(backend: SpawnBackend): void {
  const missingEnvVars = missingRequiredEnvVars(backend);
  const missingMounts = missingCredentialMounts(backend);
  if (missingEnvVars.length > 0 || missingMounts.length > 0) {
    throw new HatcherySpawnError(
      formatMissingBackendAuthError(backend, missingEnvVars, missingMounts),
    );
  }
}

export function runHatcherySpawn(input: HatcherySpawnOptions): Promise<HatcherySpawnResult> {
  // Refused before anything is launched: the handoff prompt could not name it,
  // and leaving it out would open the pull request against the default branch.
  const baseBranch = input.baseBranch?.trim();
  if (baseBranch && !isGitBranchName(baseBranch)) return Promise.reject(new HatcherySpawnError(INVALID_BASE_BRANCH));
  return withStewardDeadline(input.stewardDeadline, () => executeHatcherySpawn(input));
}

async function executeHatcherySpawn(input: HatcherySpawnOptions): Promise<HatcherySpawnResult> {
  validateHatcherySpawnBackend(input.backend);

  const spawnId = generateSpawnId();
  const branch = input.branch?.trim() || managerBranchName(spawnId);
  const title = input.title?.trim() || `spawn manager ${spawnId}`;
  const group = input.managerGroup?.trim() || DEFAULT_MANAGER_GROUP;
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const taskType = input.taskType?.trim() || "unknown";
  const taskName = input.taskName?.trim() || "unknown";
  const profile = input.profile?.trim() || "unknown";
  const sliceId = input.sliceId?.trim() || "";
  // Only a dispatch the Legate tracks is followed by a publication prompt.
  // Every other one asks the Steward to review and publish in one turn.
  const handoffMode = stewardHandoffMode(sliceId, input.legateTracked);
  // Castra needs a concrete profile on every request; the deterministic loop
  // always sets one, ad-hoc spawns fall back to agent-deck's default profile.
  const agentDeckProfile =
    input.agentDeckProfile?.trim() || DEFAULT_AGENT_DECK_PROFILE;
  // Shared trace key: passed to Castra as x-march-slice-id so its launch/send
  // spans hash into the same trace as this dispatch span.
  const traceKey = sliceId || spawnId;
  const castra = createCastraClientFromEnv();

  const dispatch = startDispatchSpan({
    traceKey,
    rootName: "hatchery.spawn",
    attributes: {
      "march.profile": profile,
      "march.task.name": taskName,
      "march.task.type": taskType,
      "march.backend": input.backend.name,
      "march.slice_id": sliceId,
      "march.spawn_id": spawnId,
    },
  });
  const attempt = input.attemptId && input.stewardDeadline
    ? new IntegrationAttempt(input.attemptId, input.stewardDeadline, spawnId, dispatch, traceKey)
    : undefined;
  let exitCode: number | undefined;
  let agentFailureReason: AgentFailureReason = "none";

  let manager: AgentDeckManagerSession | undefined;
  let integrationBranch = orphanManagerBranch(branch);
  // Rollback writes Git state in the manager worktree, so it only runs once the
  // recorded target is authorized at rollback time (#735 review).
  let stewardTarget: StewardTarget | undefined;
  let containerId: string | undefined;
  let logs = "";
  let handedOff = false;
  // Set as soon as the Steward has the review prompt. From then on a failure to
  // record the handoff must not take the Steward's checkout away (see the catch).
  let promptSent = false;
  // Set once the image build starts; before that there is no image to remove.
  let imageBuildStarted = false;
  // Lifecycle stage tracker: advanced as the handoff progresses so the finally
  // block (and the rollback span) can report WHICH step failed when a step
  // throws — the container can exit 0 yet a later step fail (issue #211), so
  // outcome must be derived from `handedOff`, not the exit code. `"none"` is
  // recorded on success.
  let stage: SpawnFailureStage = "manager_launch";
  try {
    stewardTimeRemaining(1);
    try {
      manager = await dispatch.spanAsync("manager.launch", () =>
        launchAgentDeckManager(
          {
            repoPath: input.repoPath,
            spawnId,
            branch,
            title,
            group,
            profile: agentDeckProfile,
            traceKey,
            sliceId: sliceId || undefined,
            attemptId: input.attemptId,
            signal: attemptDeadlineSignal(),
          },
          castra,
        ),
      );
    } catch (error) {
      // Track a session created after the deadline so the timeout path stops it.
      if (error instanceof ManagerLaunchAbortedError) manager = error.manager;
      throw error;
    }
    // A launch that returns after the deadline must not start further work.
    stewardTimeRemaining(1);

    const spawnPrompt = buildSpawnCommitPrompt(input.prompt);
    stage = "record_init";

    integrationBranch = integrationBranchForManager(manager.worktreePath, branch);
    // Set before the record write so a failed write can still authorize rollback.
    const recordedTarget: StewardTarget = {
      spawnId, repoPath: input.repoPath, managerWorktreePath: manager.worktreePath, homeDir: input.homeDir,
    };
    stewardTarget = recordedTarget;
    if (attempt) {
      attempt.artifacts = { stewardSessionId: manager.sessionId, worktreePath: manager.worktreePath };
      await attempt.bind(spawnId);
    }
    writeInitialSpawnRecord({
      id: spawnId,
      repoPath: input.repoPath,
      branch,
      integrationBranch,
      worktreePath: manager.worktreePath,
      backend: input.backend.name,
    }, input.homeDir);
    updateSpawnRecordPrompt(spawnId, spawnPrompt, input.homeDir);
    // Record the steward<->spawn link so Brood (and a standalone
    // `march brood teardown`) can address the steward during teardown.
    updateSpawnRecordStewardSession(spawnId, manager.sessionId, input.homeDir);

    // Register the steward (and a minimal spawn row) with Brood NOW, at launch —
    // not just on success (#172). The Castra session already exists; if any step
    // below fails (image/container build, patch extraction, prompt send) the
    // in-process cleanup is best-effort and can be skipped (Castra unreachable,
    // worker killed, crash). The launch-time row makes the steward Brood-trackable
    // so ghost-cleanup can reclaim it instead of deferring on a "registration gap".
    // The writer is best-effort and the managed integration gate below verifies
    // the resulting lifecycle row. The onSucceeded hook later enriches it. The
    // exception is Brood refusing the row because it is reclaiming this group's
    // workspace: that throws, and the rollback below removes the steward session
    // and worktree instead of leaving it running unregistered (#717 review).
    const stewardSessionId = manager.sessionId;
    const managerWorktree = manager.worktreePath;

    await dispatch.spanAsync("brood.register", () =>
      registerStewardLaunchWithBrood({
        spawnId,
        stewardSessionId,
        repoPath: input.repoPath,
        branch,
        worktreePath: managerWorktree,
        backend: input.backend.name,
        profile: agentDeckProfile,
        group,
      }, { client: attempt?.client }),
    );

    await attempt?.requireLifecycle(input.backend.name);

    // Pin the worker's base to the up-to-date default branch (#460). agent-deck
    // cut this worktree from a stale local base and never fetched; pinning it to
    // origin/<default> NOW — before the snapshot the worker diffs against AND
    // before the apply that targets this same worktree — makes the worker edit
    // already-merged files instead of re-creating them and colliding at apply.
    // Runs after brood.register so a pin failure (e.g. Tessera outage) still
    // leaves a Brood row that can drive steward teardown.
    stage = "pin_base";
    await dispatch.spanAsync("manager.pin_base", async (pinSpan) => {
      pinSpan.setAttributes({ "march.worktree": managerWorktree });
      const pin = await pinManagerWorktreeToDefaultBranch(managerWorktree, sliceId, () => {
        try {
          resolveStewardTarget(recordedTarget);
        } catch (error) {
          throw new StewardApplyError({
            spawnId, status: "failed", touchedPaths: [],
            diagnostic: targetFailureReason(error),
          }, false);
        }
      });
      pinSpan.setAttributes({
        "march.default_branch": pin.defaultBranch,
        "march.pin_base.fetched": pin.fetched,
        "march.pin_base.pinned": pin.pinned,
      });
    });

    // Publish the slice↔session↔spawn correlation to Herald NOW, at launch (#213),
    // the push half of the durable stranded-steward fix. Hatchery owns these facts
    // (it alone holds all three ids); Herald's projection then links the slice to
    // its steward within a tick, so gated PR-discovery runs without waiting on the
    // legate's job poll. Best-effort and MARCH_HERALD_URL-gated, mirroring the
    // Brood push; a no-op for ad-hoc spawns with no sliceId.
    await dispatch.spanAsync("herald.publish", () =>
      publishStewardAttachedToHerald({
        sliceId,
        sessionId: stewardSessionId,
        spawnId,
        branch,
        worktreePath: managerWorktree,
      }),
    );

    stage = "image_build";
    imageBuildStarted = true;
    const snapshotBase = headCommit(managerWorktree);
    const remaining = (cap: number) => (attempt ? stewardTimeRemaining(cap) : undefined);
    const worker = await runSpawnWorker({
      spawnId,
      backend: input.backend,
      sourcePath: managerWorktree,
      prompt: spawnPrompt,
      toolchain: input.toolchain,
      trace: dispatch,
      otelAttributes: {
        "march.profile": profile,
        "march.task.name": taskName,
        "march.task.type": taskType,
        "march.backend": input.backend.name,
        "march.spawn_id": spawnId,
        "march.slice_id": sliceId,
      },
      bounds: {
        check: () => { stewardTimeRemaining(1); },
        build: () => remaining(2_147_483_647),
        container: () => remaining(60_000),
        wait: () => remaining(2_147_483_647),
        // The read is capped by the Steward deadline. A result that arrives after
        // it is a timeout, like the wait it follows, so the recorded reason and the
        // job's class name the same failure.
        result: () => remaining(WORKER_RESULT_TIMEOUT_MS),
        deadlinePassed: () => attempt !== undefined && stewardDeadlineExpired(),
      },
      hooks: {
        stage: (next) => { stage = next; },
        imageBuilt: (imageTag) => updateSpawnRecordImageId(spawnId, imageTag, input.homeDir),
        containerCreated: (id) => { containerId = id; },
        running: (id) => markSpawnRecordRunning(spawnId, id, input.homeDir),
        resultRetrieved: (containerExitCode, retrieval) =>
          saveWorkerResultEvidence(spawnId, input.homeDir, containerExitCode, retrieval),
        stopped: (containerExitCode) => markSpawnRecordStopped(spawnId, containerExitCode, input.homeDir),
      },
    });
    exitCode = worker.exitCode;
    logs = worker.logs;
    agentFailureReason = worker.agentFailureReason;
    const waitResult = { exitCode: worker.exitCode };
    const result = worker.result;
    if (result) dispatch.setAttributes({ "march.spawn_outcome": result.outcome });

    if (agentFailureReason !== "none") {
      recordAgentFailure({ backend: input.backend.name, profile, reason: agentFailureReason });
      dispatch.setAttributes({ "march.agent_failure_reason": agentFailureReason });
    }

    if (worker.patchEligible) {
      // Record token usage of the completed turn (codex emits it on the final
      // `turn.completed` line) before moving on to patch extraction.
      const tokenUsage = parseTokenUsage(logs);
      if (tokenUsage) {
        recordSpawnTokens({ backend: input.backend.name, profile, taskType, usage: tokenUsage });
      }
    }
    const patchFile = worker.ending.kind === "patch_produced" ? worker.ending.patchFile : undefined;

    let failure: LaunchFailure | undefined;
    if (worker.ending.kind === "failed") {
      failure = worker.ending.failure;
    } else if (worker.ending.kind === "no_changes") {
      failure = agentDeclinedFailure({
        logs,
        worktreePath: manager.worktreePath,
        baseCommit: snapshotBase,
        artifactPaths: input.artifactPaths,
      });
    }
    if (failure) {
      const artifacts = createHatcherySpawnArtifacts({
        spawnId,
        homeDir: input.homeDir,
        spawnOutput: logs,
        patch: "",
        managerPrompt: buildManagerPrompt({ operatorPrompt: input.prompt, mode: handoffMode }),
        metadata: metadataFor(input, manager, spawnId, branch, exitCode, startedAt, result?.patch),
      });
      const diagnostic = agentFailureReason === "none" ? failure.reason : `[agent_failure_reason=${agentFailureReason}]`;
      throw new HatcherySpawnError(
        `Spawn ${spawnId} exited ${exitCode} (${diagnostic}); manager prompt was not sent. Logs: ${artifacts.spawnOutputPath}`,
        failure,
      );
    }

    // Patch extraction persists the backend-neutral result. Handoff eligibility
    // below consumes that persisted contract instead of scraping logs again.
    stage = "patch_extract";
    stewardTimeRemaining(1);
    try {
      const patch = validateWorkerPatch(patchFile!, result!.patch!, manager.worktreePath);
      updateSpawnRecordExtractionResult(
        spawnId,
        extractionSuccessResult({
          spawnId,
          backend: input.backend.name,
          patchText: patch,
        }),
        input.homeDir,
      );
    } catch (err) {
      // The spawn record could not be written: a storage failure, not the
      // worker's output. Reported as itself (`persistence`), never as a
      // rejected patch.
      if (err instanceof SpawnRecordError) throw err;
      const reason = err instanceof PatchRejection ? err.reason : "patch_extraction_failed";
      const managerPrompt = buildManagerPrompt({
        operatorPrompt: input.prompt,
        mode: handoffMode,
      });
      const artifacts = createHatcherySpawnArtifacts({
        spawnId,
        homeDir: input.homeDir,
        spawnOutput: logs,
        patch: "",
        managerPrompt,
        metadata: metadataFor(input, manager, spawnId, branch, waitResult.exitCode, startedAt, result?.patch),
      });
      updateSpawnRecordExtractionResult(
        spawnId,
        extractionFailureResult({
          spawnId,
          backend: input.backend.name,
          failureReason: reason,
          diagnostic: (err as Error).message,
        }),
        input.homeDir,
      );
      // Emit the errored eligibility span so the refused handoff stays visible
      // in the trace, then fail at the patch_extract stage (don't let the
      // failure stage drift to handoff_eligibility) with the artifacts pointer
      // restored to the terminal diagnostic (#350 review).
      evaluateStewardHandoffEligibility({
        spawnId,
        homeDir: input.homeDir,
        dispatch,
      });
      throw new HatcherySpawnError(
        `${(err as Error).message} Logs: ${artifacts.spawnOutputPath}`,
        launchFailureFromReason(reason),
      );
    }

    stage = "handoff_eligibility";
    const eligibility = evaluateStewardHandoffEligibility({
      spawnId,
      homeDir: input.homeDir,
      dispatch,
    });
    if (!eligibility.eligible) {
      if (attempt) {
        const artifacts = createHatcherySpawnArtifacts({
          spawnId, homeDir: input.homeDir, spawnOutput: logs, patch: "", managerPrompt: "",
          metadata: metadataFor(input, manager, spawnId, branch, waitResult.exitCode, startedAt, result?.patch),
        });
        Object.assign(attempt.artifacts, { artifactsDir: artifacts.dir });
      }
      throw new HatcherySpawnError(eligibility.diagnostic);
    }

    // The artifact paths are fixed by the spawn id, so the prompt can name them
    // before they are written.
    const artifactDir = hatcherySpawnLogDir(spawnId, input.homeDir);
    const managerPrompt = buildManagerPrompt({
      operatorPrompt: input.prompt,
      sliceId,
      mode: handoffMode,
      baseBranch: input.baseBranch,
      patchPath: path.join(artifactDir, "patch.diff"),
      spawnOutputPath: path.join(artifactDir, "spawn-output.log"),
      metadataPath: path.join(artifactDir, "metadata.json"),
    });
    const artifacts = createHatcherySpawnArtifacts({
      spawnId,
      homeDir: input.homeDir,
      spawnOutput: logs,
      patch: eligibility.handoff.patchText,
      managerPrompt,
      metadata: metadataFor(
        input,
        manager,
        spawnId,
        branch,
        waitResult.exitCode,
        startedAt,
        result?.patch,
        eligibility.handoff,
      ),
    });
    if (attempt) Object.assign(attempt.artifacts, { artifactsDir: artifacts.dir });
    stage = "patch_apply";
    const managerWorktreePath = manager.worktreePath;
    const { touchedPaths, patchText } = eligibility.handoff;
    const application: PatchApplicationResult = dispatch.span("steward.apply", (span) => {
      span.setAttributes({
        "march.slice_id": sliceId,
        "march.spawn_id": spawnId,
        "march.worktree": managerWorktreePath,
        "march.patch_path": artifacts.patchPath,
        "march.patch.files": touchedPaths.length,
        "march.patch.bytes": Buffer.byteLength(patchText),
        "march.patch.first_path": touchedPaths[0]?.slice(0, 256) ?? "",
      });
      try {
        return applyStewardHandoff({
          ...recordedTarget,
          handoff: eligibility.handoff,
          span,
        });
      } catch (error) {
        if (error instanceof StewardApplyError) {
          const diagnostic = error.application.diagnostic ?? "patch_apply_failed";
          span.setAttributes({ "march.patch.reject": diagnostic });
          const sc = span.spanContext();
          emitSpawnLog({
            severity: "ERROR",
            body: error.message,
            traceId: sc?.traceId,
            spanId: sc?.spanId,
            attributes: {
              event_kind: "steward_apply_failed",
              "march.slice_id": sliceId,
              "march.spawn_id": spawnId,
              "march.patch.reject": diagnostic,
            },
          });
        }
        throw error;
      }
    });
    if (attempt) Object.assign(attempt.artifacts, { application });

    // The handoff: ask the Steward to review the staged change. Hatchery's part
    // ends here. The Steward corrects, commits, pushes and opens the pull
    // request, and reports each step through Herald; the Legate asks for
    // publication once it has read the review verdict. A standalone dispatch
    // (no slice) has no Legate, so its one prompt asks for both.
    stage = "steward_send";
    stewardTimeRemaining(1);
    await dispatch.spanAsync("steward.send", (span) => {
      span.setAttributes({
        "march.slice_id": sliceId,
        "march.spawn_id": spawnId,
        "march.branch": integrationBranch,
        "march.steward.skill": STEWARD_REVIEW_SKILL,
        "march.steward.handoff_mode": handoffMode,
      });
      return sendPromptToAgentDeckManager(
        { sessionId: stewardSessionId, prompt: managerPrompt, profile: agentDeckProfile, traceKey, signal: attemptDeadlineSignal() },
        castra,
      );
    });
    // Set only when Castra accepted the send. A send that throws may still have
    // reached the Steward (Castra finishes a send it started), and the rollback
    // removes that Steward anyway: the attempt is recorded as failed, a failed
    // attempt's Steward is always removed (here or by the Legate's cull), and
    // nothing it did is committed before a verdict.
    promptSent = true;
    // Recorded only after the send: a success means the Steward has the work.
    const integrationOutcome = await attempt?.succeed(application, integrationBranch);
    handedOff = true;

    return {
      spawnId,
      backend: input.backend.name,
      branch,
      managerSession: manager,
      artifacts,
      application,
      integrationOutcome,
      exitCode: waitResult.exitCode,
      summary: [
        handoffMode === "standalone"
          ? `Hatchery spawn ${spawnId} handed off to manager session ${manager.sessionId} to review and open the pull request.`
          : `Hatchery spawn ${spawnId} handed off to manager session ${manager.sessionId} for review.`,
        `Branch: ${branch}`,
        `Worktree: ${manager.worktreePath}`,
        `Patch: ${artifacts.patchPath}`,
        `Logs: ${artifacts.spawnOutputPath}`,
      ].join("\n"),
    };
  } catch (err) {
    // Classified once, before the outcome is recorded, so the integration
    // reason, its diagnostic and the job's class all name the same failure.
    const timeout = agentFailureReason === "timeout" || stewardDeadlineExpired() || gitTimedOut(err) ||
      (err instanceof LaunchError && /timed out/.test(err.message)) ||
      (err instanceof StewardApplyError && err.application.diagnostic === "timeout");
    let thrownClass = err instanceof IntegrationOutcomeError ? launchFailureOf(err)
      // A recorded timeout always carries the timeout class: a failure built
      // before the deadline passed (a decline still collecting evidence) must
      // not keep its own class under a timeout reason.
      : timeout ? launchFailureFromReason("timeout")
      : classifyLaunchThrow(err, stage);
    let terminalError: IntegrationOutcomeError | undefined;
    // Set when recording the outcome replaced the failure: the job then
    // reports what was recorded, ahead of any class derived later.
    let outcomeReplaced = false;
    if (attempt) {
      if (err instanceof StewardApplyError) Object.assign(attempt.artifacts, { application: err.application });
      const artifactsDir = hatcherySpawnLogDir(spawnId, input.homeDir);
      if (fs.existsSync(artifactsDir)) Object.assign(attempt.artifacts, { artifactsDir });
      if (err instanceof IntegrationOutcomeError) terminalError = err;
      else {
        const reason = integrationFailureReason(err, stage, timeout);
        try {
          if (!attempt.isBound()) await attempt.bind(spawnId);
          await attempt.fail(reason, thrownClass?.class);
        } catch (error) {
          if (!(error instanceof IntegrationOutcomeError)) throw error;
          terminalError = error;
          // Binding or recording the outcome can itself fail (Brood down, the
          // deadline passed): the job then reports what was recorded, so its
          // class follows that outcome, not the error it replaced.
          if (error.outcome.failureReason !== reason) {
            outcomeReplaced = true;
            thrownClass = launchFailureOf(error) ?? launchFailureFromReason(error.outcome.failureReason);
          }
        }
      }
    }
    dispatch.recordException(terminalError ?? err);
    if (!(err instanceof HatcherySpawnError) || err instanceof StewardApplyError) {
      try {
        markSpawnRecordFailed(spawnId, { error: (err as Error).message }, input.homeDir);
      } catch {
        // Preserve the original error.
      }
    }
    // Roll back the partial spawn as ONE conceptual action — it crosses several
    // seams (Docker rm, Castra removeSession, git branch -D), so it gets a
    // single span tagged with the stage that triggered it, not one span per
    // call. Best-effort throughout; never mask the original failure.
    // Every Git-writing rollback below needs an authorized target, whatever
    // failed, and it is re-checked now: the checkout may have changed since it
    // was authorized, and a rejected target stays outside the rollback path.
    const rollbackAuthorized = (err instanceof StewardApplyError ? err.targetAuthorized : true) &&
      canAuthorizeRollback(stewardTarget, integrationBranch);
    const timedOut = attempt && (stewardDeadlineExpired() || attempt.timedOut || terminalError?.outcome.failureReason === "timeout");
    // The Steward was prompted, then the handoff could not be recorded, so what
    // Brood holds for this attempt is unknown: the write may have landed. Its
    // session, checkout and branch are kept (not removed, not parked), because
    // a recorded success promises them. The Legate reads Brood's record: it
    // proceeds when the handoff was recorded, and otherwise confirms the
    // failure and removes this Steward by exact path. The worker container and
    // image are still removed.
    const stewardKept = promptSent && !handedOff && !timedOut &&
      terminalError?.outcome.failureReason === "persistence";
    if (stewardKept) terminalError?.withDetails({ stewardKept: true });
    const mgr = rollbackAuthorized && !timedOut && !stewardKept ? manager : undefined;
    if (timedOut && manager) {
      await stopTimedOutSteward(castra, dispatch, manager.sessionId, agentDeckProfile, traceKey);
    }
    // #243: `manager.launch` failed because the dispatch branch already exists.
    // `mgr` is undefined, so the `mgr && !handedOff` rollback below cannot clean
    // it — the gap that makes the wedge self-perpetuating. Detect it here so the
    // self-heal runs after the standard rollback.
    const launchCollision =
      !mgr && stage === "manager_launch" && isBranchAlreadyExistsError(err);
    // #460: PARK this failure instead of destroying it, when enabled and there is
    // a manager worktree to preserve. Parking keeps the worker container/image and
    // renames the worktree/branch aside (the canonical names are freed for the
    // self-healing re-dispatch); the destructive rollback runs otherwise.
    // Never park a launch Brood refused mid-reclaim: renaming the worktree aside
    // would race Brood's exact-path Git cleanup of the same checkout.
    const park = parkFailedSpawnsEnabled() && !!mgr && !handedOff &&
      !(err instanceof BroodWorkspaceReclaimingError);
    await dispatch.spanAsync(
      "spawn.rollback",
      async () => {
        // When parking we deliberately KEEP the worker container + image so the
        // failed snapshot/base can be inspected (`docker exec`/`cp` by spawn id).
        if (!park) {
          if (containerId) removeSpawnContainer(spawnId);
          if (imageBuildStarted) removeSpawnImage(spawnId);
        }
        if (mgr && !handedOff) {
          if (park) {
            // Preserve the manager worktree + branch by renaming them ASIDE (never
            // deleted/pruned, #155); free the canonical names for re-dispatch and
            // drop a forensic manifest. This MUST run BEFORE removeAgentDeckManager
            // below: Castra's removeSession prunes the worktree, which would destroy
            // the forensic apply-target before we could move it. Moving first means
            // that later prune no-ops on the freed canonical path, and the parked
            // worktree survives the session removal.
            await dispatch.spanAsync("manager.park", async (parkSpan) => {
              const parked = parkSpawnWorktree(input.repoPath, {
                spawnId,
                branch: integrationBranch,
                worktreePath: mgr.worktreePath,
              });
              const failureClass = thrownClass?.class ?? parkedFailureClass(err);
              const manifestPath = writeParkedSpawnManifest(input.homeDir, {
                spawnId,
                sliceId,
                profile,
                repoPath: input.repoPath,
                stage,
                failureClass,
                parkedAt: new Date().toISOString(),
                error: (err as Error).message,
                containerId: containerId ?? null,
                originalBranch: orphanManagerBranch(branch),
                originalWorktreePath: mgr.worktreePath,
                parkedBranch: parked.parkedBranch,
                parkedWorktreePath: parked.parkedWorktreePath,
                worktreeMoved: parked.worktreeMoved,
                branchRenamed: parked.branchRenamed,
                artifactsDir: hatcherySpawnLogDir(spawnId, input.homeDir),
              });
              parkSpan.setAttributes({
                "march.spawn_id": spawnId,
                "march.park.worktree_moved": parked.worktreeMoved,
                "march.park.branch_renamed": parked.branchRenamed,
                "march.park.parked_worktree": parked.parkedWorktreePath,
                "march.park.manifest": manifestPath ?? "",
              });
              // Repeated identical failures keep only the first and the latest
              // parked attempt per slice, not one per attempt.
              const cap = await capParkedSpawns({ repoPath: input.repoPath, homeDir: input.homeDir, profile, sliceId, failureClass });
              parkSpan.setAttributes({ "march.park.pruned": cap.removed.length, "march.park.kept_uncommitted": cap.kept.length });
            });
          }
          await removeAgentDeckManager(
            { sessionId: mgr.sessionId, profile: agentDeckProfile, traceKey },
            castra,
          );
          if (!park) {
            // Castra's removeSession prunes the worktree but LEAVES the local
            // branch behind. A later re-dispatch of the same slice would then
            // collide on "branch already exists" and strand the slice
            // operator-only (issue #211). Remove the orphan branch (and the
            // worktree, idempotently) by EXACT path via the rollback helper — it
            // never runs a blanket `git worktree prune` (#155).
            try {
              removeSpawnWorktree(input.repoPath, {
                spawnId,
                branch: integrationBranch,
                worktreePath: mgr.worktreePath,
              });
            } catch {
              // Swallowed — removeSpawnWorktree surfaces its own incomplete-
              // rollback warning; preserve the original failure below.
            }
          }
        }
      },
      { "march.failure_stage": stage, "march.rollback.steward_kept": stewardKept },
    );

    // #243: self-heal the orphan-branch collision that the rollback above could
    // not reach (mgr undefined). Removes a safe orphan so the next dispatch
    // succeeds; for an unsafe branch (open PR / diverged) it is left in place and
    // we escalate with the classification instead of the bare "already exists".
    let selfHeal: SelfHealResult | undefined;
    if (launchCollision) {
      selfHeal = await selfHealManagerLaunchCollision({
        repoPath: input.repoPath,
        spawnId,
        branch,
        sliceId,
        dispatch,
      });
    }
    // The structured class the legate's retry policy follows. A collision is
    // classified from the self-heal's verdict (carried, not re-derived); every
    // other failure keeps the class its throw site attached. When the recorded
    // outcome replaced the failure (Brood could not record the collision), the
    // recorded outcome's class wins; the self-heal still ran.
    const launchFailure: LaunchFailure | undefined = selfHeal && !outcomeReplaced
      ? collisionFailure({
          repoPath: input.repoPath,
          branch: selfHeal.orphanBranch,
          verdict: selfHeal.verdict,
          worktreePath: selfHeal.worktreePath,
        })
      : thrownClass;
    if (launchFailure) {
      dispatch.setAttributes({
        "march.failure_class": launchFailure.class,
        "march.retry_policy": launchFailure.retry,
        "march.failure_reason": launchFailure.reason,
      });
    }
    if (!terminalError && selfHeal?.verdict.kind === "unsafe") {
      throw new HatcherySpawnError(
        `${(err as Error).message}\n\nOrphan branch ${selfHeal.orphanBranch} was NOT auto-removed: ` +
          `${describeVerdict(selfHeal.verdict)}. Operator must reconcile before this slice can re-dispatch.`,
        launchFailure,
      );
    }

    if (terminalError) {
      const outcomeError = agentFailureReason !== "none"
        ? new IntegrationOutcomeError(terminalError.outcome, agentFailureReason).withDetails(terminalError.details)
        : terminalError;
      if (launchFailure) outcomeError.launchFailure = launchFailure;
      throw withErrorDetails(outcomeError, err);
    }
    if (launchFailure && err && typeof err === "object") (err as CarriesLaunchFailure).launchFailure = launchFailure;
    if (
      err instanceof SnapshotError ||
      err instanceof BuildError ||
      err instanceof LaunchError ||
      err instanceof SpawnRecordError ||
      err instanceof HatcherySpawnError ||
      err instanceof HatcheryGitHubError
    ) {
      throw err;
    }
    throw new HatcherySpawnError((err as Error).message, launchFailure);
  } finally {
    // Outcome is the real HANDOFF result, not the container exit code: a 0 exit
    // followed by a failed patch-apply / steward-send is a FAILED spawn (issue
    // #211). `handedOff` is set only after the send succeeds and, for a tracked
    // attempt, the handoff is recorded, so it is the
    // single source of truth here.
    const failed = !handedOff;
    if (exitCode !== undefined) {
      dispatch.setAttributes({ "march.exit_code": exitCode });
    }
    if (failed) {
      dispatch.setAttributes({ "march.failure_stage": stage });
    }
    dispatch.end({ error: failed });
    recordSpawnRun({
      backend: input.backend.name,
      taskType,
      profile,
      outcome: failed ? "failure" : "success",
      failureStage: failed ? stage : undefined,
      durationSeconds: (Date.now() - startMs) / 1000,
    });
  }
}

function metadataFor(
  input: HatcherySpawnOptions,
  manager: AgentDeckManagerSession,
  spawnId: string,
  branch: string,
  exitCode: number,
  startedAt: string,
  workerPatch?: WorkerResult["patch"],
  handoff?: StewardHandoffInput,
): Record<string, unknown> {
  return {
    version: 1,
    spawnId,
    backend: input.backend.name,
    repoPath: input.repoPath,
    branch,
    managerSession: manager,
    exitCode,
    startedAt,
    completedAt: new Date().toISOString(),
    ...(workerPatch && { workerPatch }),
    ...(handoff
      ? {
          handoff: {
            source: "extraction-result",
            patchInput: "validated-patch",
            spawnId: handoff.spawnId,
            backend: handoff.backend,
            touchedPaths: handoff.touchedPaths,
            patchSha256: handoff.patchSha256,
            extractedAt: handoff.extractedAt,
            diagnostic: "Patch artifact is validated ExtractionResult.patch.patchText; raw backend output is diagnostic-only.",
          },
        }
      : {}),
  };
}

function stderrText(stderr: unknown): string {
  if (Buffer.isBuffer(stderr)) return stderr.toString("utf-8").trimEnd();
  if (typeof stderr === "string") return stderr.trimEnd();
  return "";
}
