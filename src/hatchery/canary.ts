import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateSpawnId } from "../brood/worktree.js";
import { LaunchError, removeSpawnContainer } from "../spawn/container-launch.js";
import { missingCredentialMounts, missingRequiredEnvVars, type SpawnBackend } from "../spawn/backends.js";
import { removeSpawnImage } from "../spawn/snapshot-build.js";
import { startDispatchSpan } from "../observability/spawn-trace.js";
import { integrationDiagnostic } from "./integration-outcome.js";
import { launchFailureFromReason, type LaunchFailureClass } from "./launch-failure.js";
import {
  buildSpawnCommitPrompt,
  classifyLaunchThrow,
  PatchRejection,
  runSpawnWorker,
  validateWorkerPatch,
  type SpawnWorkerOutcome,
} from "./spawn-handoff.js";
import { WORKER_RESULT_TIMEOUT_MS } from "../spawn/worker-result.js";
import type { SpawnFailureStage } from "../observability/spawn-metrics.js";

/**
 * The canary spawn: the worker half of a real spawn ({@link runSpawnWorker},
 * the same function a dispatch runs), on a throwaway repository Hatchery makes
 * for it. It builds the snapshot image, runs the real agent CLI in the real
 * container with one tiny task, reads its typed result, output and patch file,
 * and classifies the ending. It passes when the patch carries the line it asked for.
 *
 * It touches no profile repository and creates no Steward session, branch,
 * worktree, spawn record, Brood row or pull request. Its container, image and
 * repository are removed on every path; a canary is never parked. Its failure
 * class comes from the same code a real spawn's does ({@link classifyLaunchThrow},
 * the agent-failure scan, the worker result's ending, the patch checks), and its text is that class's
 * fixed diagnostic, so nothing it reports echoes agent or subprocess output.
 */

/** The file the canary's task edits. */
export const CANARY_FILE = "CANARY.md";

/** Default bound on one canary run, end to end. */
export const CANARY_DEFAULT_TIMEOUT_MS = 300_000;

/** Per Docker call (create, copy, start) inside a canary. */
const CANARY_CONTAINER_CALL_MS = 60_000;
const GIT_TIMEOUT_MS = 15_000;

/** A bounded explanation beside the class, where the class alone is not enough. */
export type CanaryDetail = "credential_missing" | "canary_line_missing" | "worker_crashed";

export interface CanaryResult {
  readonly backend: string;
  readonly ok: boolean;
  /** The launch-failure class, `null` on success. */
  readonly class: LaunchFailureClass | null;
  /** Fixed text for the class (never agent or subprocess output). */
  readonly reason: string;
  readonly detail: CanaryDetail | null;
  /** The worker's exit code, when it ran to the end. */
  readonly exitCode: number | null;
  /** The worker-half stage it failed in, `null` on success. */
  readonly stage: SpawnFailureStage | null;
  readonly spawnId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
}

export const CANARY_PASS_TEXT = "The worker ran the agent and its patch carried the canary line.";

/** The line the agent is asked to append; the nonce keeps an old output from passing. */
export function canaryLine(nonce: string): string {
  return `march-canary: ${nonce}`;
}

/** The canary's task, before the commit instructions every spawn prompt carries. */
export function canaryTask(nonce: string): string {
  return [
    `Append exactly this line to the end of the file ${CANARY_FILE}, and change nothing else:`,
    "",
    canaryLine(nonce),
  ].join("\n");
}

/**
 * True when the patch adds the canary line inside the canary file's own hunks:
 * a file section whose destination is exactly {@link CANARY_FILE}. The line
 * added to any other file (`CANARY.md.bak`, a new file) does not count.
 */
export function patchCarriesCanaryLine(patch: string, nonce: string): boolean {
  const added = `+${canaryLine(nonce)}`;
  const sections = patch.split(/^(?=diff --git )/m).filter((section) => section.startsWith("diff --git "));
  return sections.some((section) => {
    const lines = section.split("\n");
    if (lines[0] !== `diff --git a/${CANARY_FILE} b/${CANARY_FILE}`) return false;
    const hunkStart = lines.findIndex((l) => l.startsWith("@@ "));
    if (hunkStart < 0 || !lines.slice(0, hunkStart).includes(`+++ b/${CANARY_FILE}`)) return false;
    return lines.slice(hunkStart).some((l) => l === added);
  });
}

/**
 * The class of a worker that ran to the end and did not pass, from the same
 * classification and patch checks a real spawn applies. A clean decline is
 * `agent_declined`, as for a spawn; the canary asked for a change, so it fails.
 */
export function classOfEnding(
  outcome: SpawnWorkerOutcome,
  nonce: string,
  repo: string,
): { cls: LaunchFailureClass; detail: CanaryDetail | null } | null {
  const { ending } = outcome;
  if (ending.kind === "failed") return { cls: ending.failure.class, detail: null };
  if (ending.kind === "no_changes") return { cls: "agent_declined", detail: null };
  let patch: string;
  try {
    patch = validateWorkerPatch(ending.patchFile, ending.metadata, repo);
  } catch (err) {
    return { cls: launchFailureFromReason(err instanceof PatchRejection ? err.reason : "patch_extraction_failed").class, detail: null };
  }
  return patchCarriesCanaryLine(patch, nonce) ? null : { cls: "extraction_rejected", detail: "canary_line_missing" };
}

function isTimeout(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ETIMEDOUT" || (err instanceof LaunchError && /timed out/.test(err.message));
}

/** The class of an error the canary's run threw, from the same rule a real spawn uses. */
export function classOfThrow(err: unknown, stage: SpawnFailureStage): LaunchFailureClass {
  if (isTimeout(err)) return "timeout";
  return classifyLaunchThrow(err, stage)?.class ?? "other";
}

/** The fixed text for a canary's class. */
export function canaryReason(cls: LaunchFailureClass | null): string {
  return cls === null ? CANARY_PASS_TEXT : integrationDiagnostic("spawn_failed", cls);
}

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    // Never the operator's or the service's git config: a fixed identity below.
    env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** The throwaway repository: one file, one commit. */
export async function createCanaryRepo(tmpRoot: string = os.tmpdir()): Promise<string> {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "march-canary-"));
  try {
    await git(dir, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(dir, CANARY_FILE), "# March canary\n\nA throwaway file for Hatchery's canary spawn.\n");
    await git(dir, ["add", CANARY_FILE]);
    await git(dir, [
      "-c", "user.name=march-canary", "-c", "user.email=canary@march.invalid", "-c", "commit.gpgsign=false",
      "commit", "-q", "-m", "canary",
    ]);
    return dir;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export interface RunCanaryOptions {
  readonly backend: SpawnBackend;
  /** End-to-end bound; default {@link CANARY_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Where the throwaway repository is made (default the OS temp dir). */
  readonly tmpRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

/**
 * Run one canary for one backend. Never rejects: every failure is a result.
 * The worker half makes synchronous Docker calls, like a spawn, so the service
 * runs this in a worker thread.
 */
export async function runCanarySpawn(options: RunCanaryOptions): Promise<CanaryResult> {
  const { backend } = options;
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? CANARY_DEFAULT_TIMEOUT_MS;
  const spawnId = `canary-${generateSpawnId()}`;
  const nonce = crypto.randomBytes(4).toString("hex");
  const startMs = now();
  const startedAt = new Date(startMs).toISOString();
  const deadline = startMs + timeoutMs;

  const trace = startDispatchSpan({
    traceKey: spawnId,
    rootName: "hatchery.canary",
    attributes: { "march.backend": backend.name, "march.spawn_id": spawnId, "march.canary": true },
  });

  // Null until the worker half starts (a missing credential never reaches it).
  let stage: SpawnFailureStage | null = null;
  let imageBuildStarted = false;
  let containerCreated = false;
  let repo: string | undefined;
  let exitCode: number | null = null;
  let outcome: { cls: LaunchFailureClass; detail: CanaryDetail | null } | null;
  let thrown: unknown;

  const remaining = (limit: number): number => {
    const left = deadline - now();
    if (left <= 0) throw Object.assign(new Error("The canary deadline expired."), { code: "ETIMEDOUT" });
    return Math.min(left, limit);
  };

  try {
    const missing = [...missingRequiredEnvVars(backend, env), ...missingCredentialMounts(backend, env).map((m) => m.name)];
    if (missing.length > 0) {
      outcome = { cls: "auth", detail: "credential_missing" };
    } else {
      repo = await createCanaryRepo(options.tmpRoot);
      const worker = await runSpawnWorker({
        spawnId,
        backend,
        sourcePath: repo,
        prompt: buildSpawnCommitPrompt(canaryTask(nonce)),
        trace,
        otelAttributes: { "march.backend": backend.name, "march.spawn_id": spawnId, "march.canary": "true" },
        bounds: {
          check: () => void remaining(1),
          build: () => remaining(timeoutMs),
          container: () => remaining(CANARY_CONTAINER_CALL_MS),
          wait: () => remaining(timeoutMs),
          result: () => remaining(WORKER_RESULT_TIMEOUT_MS),
          deadlinePassed: () => now() >= deadline,
        },
        hooks: {
          stage: (next) => {
            stage = next;
            if (next === "image_build") imageBuildStarted = true;
          },
          containerCreated: () => {
            containerCreated = true;
          },
        },
      });
      exitCode = worker.exitCode;
      outcome = classOfEnding(worker, nonce, repo);
    }
  } catch (error) {
    thrown = error;
    outcome = { cls: classOfThrow(error, stage ?? "image_build"), detail: null };
  } finally {
    // Always, on every path: a canary leaves nothing behind and is never parked.
    if (containerCreated) removeSpawnContainer(spawnId);
    if (imageBuildStarted) removeSpawnImage(spawnId);
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  }

  const finishMs = now();
  const cls = outcome?.cls ?? null;
  // Assigned in the stage hook, which the compiler does not follow.
  const failedStage = cls === null ? null : (stage as SpawnFailureStage | null);
  if (exitCode !== null) trace.setAttributes({ "march.exit_code": exitCode });
  if (cls !== null) {
    trace.setAttributes({
      "march.failure_class": cls,
      ...(failedStage && { "march.failure_stage": failedStage }),
      ...(outcome?.detail && { "march.canary.detail": outcome.detail }),
    });
    // The class's fixed text under the error's type name: a Docker or git
    // error's message can quote subprocess output, which never leaves here.
    const name = thrown instanceof Error ? thrown.name : "CanaryFailure";
    trace.recordException(Object.assign(new Error(canaryReason(cls)), { name }));
  }
  trace.end({ error: cls !== null });
  return {
    backend: backend.name,
    ok: cls === null,
    class: cls,
    reason: canaryReason(cls),
    detail: outcome?.detail ?? null,
    exitCode,
    stage: failedStage,
    spawnId,
    startedAt,
    finishedAt: new Date(finishMs).toISOString(),
    durationMs: finishMs - startMs,
  };
}
