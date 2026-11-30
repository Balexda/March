/**
 * @l1 @deterministic @ci
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordedNoChangesResult, recordedPatchResult } from "../testing/recorded-worker-result.js";
import type { Span } from "@opentelemetry/sdk-trace-base";
import type { SpawnBackend } from "../spawn/backends.js";
import { getActiveOtel, initOtel } from "../observability/otel.js";
import { traceIdForDispatch } from "../observability/trace-ids.js";
import { removeSpawnWorktree } from "../brood/worktree.js";
import { BroodClient } from "../brood/service/client.js";
import type { IntegrationAttemptState } from "../brood/service/types.js";
import { jobFailure } from "./service/jobs.js";
import { agentDeclinedFailure } from "./launch-failure-evidence.js";

// Issue #244 acceptance: a steward.apply failure must produce a span carrying the
// slice/spawn/worktree/patch diagnostics AND a trace-correlated log. This drives
// runHatcherySpawn to a REAL git-apply conflict (a new-file patch the worktree
// base already contains with different content — neither --index nor --3way can
// resolve it) with telemetry on, then inspects the steward.apply span + the
// emitted log record.

const { worktreePath, sendPrompt, sessionOutput, workerPatch, recordedState, removeSession } = vi.hoisted(() => ({
  worktreePath: { value: "" },
  sendPrompt: vi.fn<(request: { sessionId: string; prompt: string }) => Promise<void>>(async () => {}),
  removeSession: vi.fn(async () => ({ removed: true })),
  // Hatchery must never read the session output: the Steward reports through Herald.
  sessionOutput: vi.fn<() => Promise<string>>(),
  workerPatch: { value: "" },
  recordedState: { paths: undefined as string[] | undefined, unavailable: false },
}));

// We exercise the steward.apply telemetry, not the #211 rollback — stub the
// exact-path removal so the real one doesn't warn about the temp worktree.
vi.mock("../brood/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/worktree.js")>();
  return { ...actual, removeSpawnWorktree: vi.fn() };
});

// The real decline evidence, wrapped so a test can pass the deadline while it is collected.
vi.mock("./launch-failure-evidence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./launch-failure-evidence.js")>();
  return { ...actual, agentDeclinedFailure: vi.fn(actual.agentDeclinedFailure) };
});

vi.mock("../brood/spawn-record.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/spawn-record.js")>();
  return {
    ...actual,
    loadSpawnRecord: (...args: Parameters<typeof actual.loadSpawnRecord>) =>
      recordedState.unavailable ? undefined : actual.loadSpawnRecord(...args),
    readSpawnRecordExtractionResult: (...args: Parameters<typeof actual.readSpawnRecordExtractionResult>) => {
      const result = actual.readSpawnRecordExtractionResult(...args);
      if (result?.status !== "succeeded" || !recordedState.paths) return result;
      return { ...result, patch: { ...result.patch, touchedPaths: recordedState.paths } };
    },
  };
});

vi.mock("../castra/client.js", () => {
  class CastraClientError extends Error {}
  class CastraClient {}
  const createCastraClientFromEnv = () => ({
    launchSession: vi.fn(
      async (req: { title: string; group?: string; branch: string }) => ({
        sessionId: "ad-xyz",
        title: req.title,
        group: req.group ?? "g",
        branch: req.branch,
        worktreePath: worktreePath.value,
      }),
    ),
    listSessions: vi.fn(async () => [{ sessionId: "ad-xyz" }]),
    removeSession,
    sendPrompt,
    sessionOutput,
  });
  return { CastraClient, CastraClientError, createCastraClientFromEnv };
});

vi.mock("../spawn/snapshot.js", () => {
  class SnapshotError extends Error {}
  return {
    SnapshotError,
    createBuildContext: vi.fn(() => ({ contextPath: "/ctx", cleanup: vi.fn() })),
  };
});

vi.mock("../spawn/snapshot-build.js", () => {
  class BuildError extends Error {}
  return {
    BuildError,
    writeSpawnDockerfile: vi.fn(() => "/ctx/Dockerfile"),
    buildSpawnImage: vi.fn(() => "march-spawn-img:latest"),
    removeSpawnImage: vi.fn(),
  };
});

// A new-file patch for `f`, which already exists in the base — conflicts.
const CONFLICTING_PATCH =
  "diff --git a/f b/f\nnew file mode 100644\nindex 0000000..deadbee\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+totally different content\n";
// The worker now emits the patch on the deterministic sentinel line (base64),
// not as raw `agent_message` text — mirror that so extraction yields the patch.

vi.mock("../spawn/container-launch.js", () => {
  class LaunchError extends Error {}
  return {
    LaunchError,
    createSpawnContainer: vi.fn(() => "container-id"),
    copyPromptToContainer: vi.fn(),
    copyOtelEmitterToContainer: vi.fn(),
    startSpawnContainer: vi.fn(),
    waitForSpawnContainer: vi.fn(() => ({ exitCode: 0 })),
    readSpawnWorkerResult: vi.fn(async () => recordedPatchResult()),
    readSpawnContainerLogs: vi.fn(() => "__MARCH_PATCH_B64__:" + Buffer.from(workerPatch.value).toString("base64")),
    removeSpawnContainer: vi.fn(),
  };
});

import { runHatcherySpawn } from "./spawn-handoff.js";
import { readSpawnWorkerResult, removeSpawnContainer } from "../spawn/container-launch.js";
import { BuildError, buildSpawnImage, removeSpawnImage } from "../spawn/snapshot-build.js";

const backend: SpawnBackend = {
  name: "codex",
  baseImage: "march-spawn-codex:latest",
  requiredEnvVars: [],
  credentialMounts: [],
  buildEntrypoint: () => ["sh", "-c", "true"],
  allowedEgressHosts: ["chatgpt.com"],
};

const tmpDirs: string[] = [];
function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apply-tel-home-"));
  tmpDirs.push(dir);
  return dir;
}
let repoPath: string;
const branch = "smithy/cut/01-spawn";

function makeWorktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apply-tel-wt-"));
  tmpDirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "f"), "hello\n");
  git("add", "f");
  git("commit", "-qm", "init");
  const remote = path.join(makeHome(), "remote.git");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  repoPath = dir;
  const target = path.join(makeHome(), "integration");
  git("worktree", "add", "-qb", "feature/" + branch, target);
  return target;
}

function captureSpans(): Span[] {
  const tracer = getActiveOtel().getTracer();
  const created: Span[] = [];
  const real = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, "startSpan").mockImplementation((...args: Parameters<typeof real>) => {
    const span = real(...args) as Span;
    created.push(span);
    return span;
  });
  return created;
}

beforeEach(() => {
  worktreePath.value = makeWorktree();
  workerPatch.value = CONFLICTING_PATCH;
  sendPrompt.mockReset();
  sendPrompt.mockImplementation(async () => {});
  removeSession.mockClear();
  sessionOutput.mockReset();
  recordedState.paths = undefined;
  recordedState.unavailable = false;
  vi.stubEnv("MARCH_BROOD_URL", "");
  vi.stubEnv("MARCH_HERALD_URL", "");
  initOtel({ MARCH_OTEL: "1", MARCH_OTEL_ENDPOINT: "http://localhost:4318" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  initOtel({});
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("steward.apply diagnostics (#244)", () => {
  it("sets diagnostic attributes on the steward.apply span and emits a correlated log on a conflict", async () => {
    const created = captureSpans();
    const emit = vi.spyOn(getActiveOtel().getLogger(), "emit");
    const home = makeHome();

    await expect(
      runHatcherySpawn({
        repoPath,
        prompt: "do the thing",
        backend,
        agentDeckProfile: "march",
        branch,
        sliceId: "my-slice-id",
        homeDir: home,
      }),
    ).rejects.toMatchObject({
      application: {
        spawnId: expect.any(String), status: "failed", touchedPaths: ["f"],
        diagnostic: "patch_conflict",
      },
    });
    expect(sendPrompt).not.toHaveBeenCalled();

    const span = created.find((s) => s.name === "steward.apply")!;
    expect(span).toBeDefined();
    expect(span.attributes).toMatchObject({
      "march.slice_id": "my-slice-id",
      "march.spawn_id": expect.stringMatching(/^\d{8}-[0-9a-f]{6}$/),
      "march.worktree": worktreePath.value,
      "march.patch.files": 1,
      "march.patch.first_path": "f",
      "march.patch.reject": "patch_conflict",
    });
    expect(span.attributes["march.patch.bytes"]).toBeGreaterThan(0);
    expect(span.status.code).toBe(2);
    expect(span.spanContext().traceId).toBe(traceIdForDispatch("my-slice-id"));

    // A trace-correlated log line for the failure.
    const logCall = emit.mock.calls.find(
      (c) => (c[0].attributes as Record<string, unknown>)?.event_kind === "steward_apply_failed",
    );
    expect(logCall).toBeDefined();
    expect(logCall![0].attributes).toMatchObject({
      "march.slice_id": "my-slice-id",
      "march.patch.reject": "patch_conflict",
    });
  });
});

it("fails the slice trace on a Tessera outage and processes the next local job", async () => {
  execFileSync("git", ["remote", "set-url", "origin", "git@github.com:team/repo.git"], {
    cwd: worktreePath.value,
  });
  vi.stubEnv("MARCH_TESSERA_URL", "http://outage-test-tessera");
  vi.stubEnv("MARCH_TESSERA_CLIENT_KEY", "outage-test-key");
  vi.stubEnv("MARCH_TESSERA_GH_TOKEN_FALLBACK", "");
  vi.stubEnv("GH_TOKEN", "");
  vi.stubEnv("GITHUB_TOKEN", "");
  const issuance = vi.fn(async () => { throw new Error("private transport diagnostics"); });
  vi.stubGlobal("fetch", issuance);
  const spans = captureSpans();
  const input = {
    repoPath, prompt: "do the thing", backend, branch,
    sliceId: "pin-outage-slice", homeDir: makeHome(),
  };

  await expect(runHatcherySpawn(input)).rejects.toMatchObject({
    name: "HatcheryGitHubError", code: "tessera:unreachable",
    message: "Hatchery GitHub read failed (tessera:unreachable)",
  });
  const pin = spans.find((span) => span.name === "manager.pin_base");
  expect(pin?.spanContext().traceId).toBe(traceIdForDispatch(input.sliceId));
  expect(pin?.status).toMatchObject({ code: 2, message: "Hatchery GitHub read failed (tessera:unreachable)" });
  expect(spans.some((span) => span.name === "spawn.start")).toBe(false);
  // The Brood launch row must exist before a pin failure can abort the spawn.
  expect(spans.some((span) => span.name === "brood.register" &&
    span.spanContext().traceId === pin?.spanContext().traceId)).toBe(true);
  expect(spans.find((span) => span.name === "hatchery.spawn" && span.spanContext().traceId === pin?.spanContext().traceId)
    ?.attributes["march.failure_stage"]).toBe("pin_base");

  worktreePath.value = makeWorktree();
  await expect(runHatcherySpawn({ ...input, repoPath, sliceId: "next-local-slice" })).rejects.toThrow(/git apply failed/);
  expect(issuance).toHaveBeenCalledTimes(1);
  expect(spans.some((span) => span.name === "steward.apply" &&
    span.spanContext().traceId === traceIdForDispatch("next-local-slice"))).toBe(true);
});

const ADD_PATCH = CONFLICTING_PATCH.replaceAll("/f", "/new file.txt");

function runFixture() {
  return runHatcherySpawn({ repoPath, branch, prompt: "do the thing", backend, homeDir: makeHome() });
}

function gitAt(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

it("reports exactly the staged paths and preserves the operator's file and index", async () => {
  fs.writeFileSync(path.join(repoPath, "f"), "operator staged edit\n");
  gitAt(repoPath, "add", "f");
  const indexBefore = fs.readFileSync(path.join(repoPath, ".git", "index"));
  workerPatch.value = ADD_PATCH;

  const result = await runFixture();

  expect(result.application).toEqual({
    spawnId: result.spawnId, status: "applied", touchedPaths: ["new file.txt"],
    appliedAt: expect.any(String),
  });
  // The patch is staged for the Steward and nothing is committed.
  expect(gitAt(worktreePath.value, "diff", "--cached", "--name-only")).toBe("new file.txt\n");
  expect(gitAt(worktreePath.value, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(fs.readFileSync(path.join(repoPath, "f"), "utf8")).toBe("operator staged edit\n");
  expect(fs.readFileSync(path.join(repoPath, ".git", "index"))).toEqual(indexBefore);
  expect(fs.existsSync(path.join(repoPath, "new file.txt"))).toBe(false);
  expect(sendPrompt).toHaveBeenCalledTimes(1);
});

it.each(["success", "persistence unavailable", "late send"] as const)("ends at the handoff: %s", async (mode) => {
  workerPatch.value = ADD_PATCH;
  const homeDir = makeHome();
  const sliceId = "handoff-slice";
  const brood = integrationFixture();
  if (mode === "persistence unavailable") {
    brood.write.mockRejectedValue(new Error("unavailable"));
    brood.read.mockRejectedValue(new Error("unavailable"));
  }
  if (mode === "late send") {
    // The deadline passes while Castra delivers the prompt.
    sendPrompt.mockImplementation(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(brood.request.stewardDeadline) + 1);
    });
  }
  const target = worktreePath.value;
  const remote = gitAt(repoPath, "remote", "get-url", "origin").trim();
  // Hatchery opens no pull request, so it has no reason to reach GitHub.
  const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error("unexpected GitHub request"); });
  vi.stubGlobal("fetch", fetch);
  const spans = captureSpans();

  vi.mocked(removeSpawnWorktree).mockClear();
  // The Legate named the attempt, so it follows the handoff: review mode.
  const completion = runHatcherySpawn({
    repoPath, branch, prompt: "do the thing", backend, baseBranch: "release", homeDir, sliceId, ...brood.request,
    legateTracked: true,
  });
  if (mode === "persistence unavailable") {
    const failure = await completion.catch((error: unknown) => error);
    expect(failure).toMatchObject({
      outcome: { status: "failed", failureReason: "persistence", application: { status: "applied" } },
      details: { stewardKept: true },
      message: "Brood could not confirm the integration attempt or its outcome. " +
        "The Steward had already been prompted, so its session, checkout and branch were kept.",
    });
    // The Steward has the prompt and what Brood recorded is unknown, so its
    // session, checkout and branch stay. The Legate reconciles against Brood.
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(removeSession).not.toHaveBeenCalled();
    expect(vi.mocked(removeSpawnWorktree)).not.toHaveBeenCalled();
    expect(gitAt(target, "diff", "--cached", "--name-only")).toBe("new file.txt\n");
    expect(spans.find((span) => span.name === "spawn.rollback")?.attributes).toMatchObject({
      "march.failure_stage": "steward_send", "march.rollback.steward_kept": true,
    });
    return;
  }
  if (mode === "late send") {
    await expect(completion).rejects.toMatchObject({
      outcome: { status: "failed", failureReason: "timeout", application: { status: "applied" } },
    });
    expect(removeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "ad-xyz", pruneWorktree: false }));
    return;
  }
  const result = await completion;

  expect(result.integrationOutcome).toEqual({
    status: "succeeded", spawnId: result.spawnId, completedAt: expect.any(String),
    branch: "feature/" + branch, stewardSessionId: "ad-xyz", worktreePath: target,
    artifactsDir: result.artifacts.dir,
    application: { spawnId: result.spawnId, status: "applied", touchedPaths: ["new file.txt"], appliedAt: expect.any(String) },
  });
  expect(brood.write).toHaveBeenCalledExactlyOnceWith(brood.request.attemptId, result.integrationOutcome);
  expect(result).not.toHaveProperty("commit");
  expect(result).not.toHaveProperty("pullRequestPublication");

  // The Steward is asked once, for a review, and nothing else is read from it.
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  const [{ sessionId, prompt }] = sendPrompt.mock.calls[0];
  expect(sessionId).toBe("ad-xyz");
  expect(prompt).toContain("Use the march-steward:steward-review skill now.");
  expect(prompt).toContain("march steward report review --verdict <passed|unavailable|failed>");
  expect(prompt).toContain("The pull request you are later asked to open targets `release`.");
  expect(prompt).toContain(`Patch input: ${result.artifacts.patchPath}`);
  expect(fs.readFileSync(result.artifacts.managerPromptPath, "utf8")).toBe(prompt);
  expect(sessionOutput).not.toHaveBeenCalled();

  // Hatchery leaves the change staged: no commit, no push, no GitHub call.
  expect(gitAt(target, "diff", "--cached", "--name-only")).toBe("new file.txt\n");
  expect(gitAt(target, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(gitAt(remote, "for-each-ref", "refs/heads").trim()).toBe("");
  expect(fetch).not.toHaveBeenCalled();
  expect(removeSession).not.toHaveBeenCalled();

  const send = spans.find((span) => span.name === "steward.send");
  expect(send?.spanContext().traceId).toBe(traceIdForDispatch(sliceId));
  expect(send?.status.code).not.toBe(2);
  expect(send?.attributes).toMatchObject({
    "march.slice_id": sliceId, "march.spawn_id": result.spawnId,
    "march.branch": "feature/" + branch, "march.steward.skill": "march-steward:steward-review",
    "march.steward.handoff_mode": "review",
  });
  expect(result.summary).toContain("for review.");
  const names = spans.map((span) => span.name);
  for (const gone of ["steward.commit", "steward.commit_lookup", "steward.push", "steward.pr.publish", "steward.pr.lookup", "steward.pr.create"]) {
    expect(names).not.toContain(gone);
  }
  expect(spans.find((span) => span.name === "hatchery.spawn")?.attributes).not.toHaveProperty("march.failure_stage");
});

it("asks a spawn with no slice to review and publish in one prompt", async () => {
  workerPatch.value = ADD_PATCH;
  const spans = captureSpans();

  // No slice id: no Legate follows the dispatch and Castra writes no session record.
  const result = await runFixture();

  expect(sendPrompt).toHaveBeenCalledTimes(1);
  const [{ prompt }] = sendPrompt.mock.calls[0];
  expect(prompt).toContain("No Legate follows this spawn, so nothing asks you to publish later.");
  expect(prompt).toContain("Review first. Use the march-steward:steward-review skill.");
  expect(prompt).toContain("Otherwise publish now. Use the march-steward:steward-pr skill.");
  expect(prompt).toContain("Do not run `march steward report review` or `march steward report published`.");
  expect(prompt).toContain("End your reply with `PR: <url>` on the final line.");
  expect(prompt).not.toContain("The Legate asks for publication");
  expect(fs.readFileSync(result.artifacts.managerPromptPath, "utf8")).toBe(prompt);
  expect(result.summary).toContain("to review and open the pull request.");
  expect(result.summary).not.toContain("for review.");
  expect(result.integrationOutcome).toBeUndefined();

  // Hatchery's own part is unchanged: the change is staged and nothing is committed.
  expect(gitAt(worktreePath.value, "diff", "--cached", "--name-only")).toBe("new file.txt\n");
  expect(gitAt(worktreePath.value, "rev-list", "--count", "HEAD").trim()).toBe("1");

  const send = spans.find((span) => span.name === "steward.send");
  expect(send?.status.code).not.toBe(2);
  expect(send?.attributes).toMatchObject({
    "march.spawn_id": result.spawnId,
    "march.steward.skill": "march-steward:steward-review",
    "march.steward.handoff_mode": "standalone",
  });
});

it("asks a spawn that names a slice the Legate did not dispatch to review and publish in one prompt", async () => {
  workerPatch.value = ADD_PATCH;
  const spans = captureSpans();
  // `march hatchery spawn --slice-id`: the job store invented the attempt id, so
  // no Legate will read a verdict or ask for publication.
  const brood = integrationFixture();

  const result = await runHatcherySpawn({
    repoPath, branch, prompt: "do the thing", backend, homeDir: makeHome(), sliceId: "operator-slice",
    ...brood.request, legateTracked: false,
  });

  const [{ prompt }] = sendPrompt.mock.calls[0];
  expect(prompt).toContain("No Legate follows this spawn, so nothing asks you to publish later.");
  expect(prompt).toContain("Otherwise publish now. Use the march-steward:steward-pr skill.");
  expect(prompt).toContain("Do not run `march steward report review` or `march steward report published`.");
  expect(prompt).not.toContain("The Legate asks for publication");
  expect(result.summary).toContain("to review and open the pull request.");
  // The handoff itself is still recorded for the attempt.
  expect(result.integrationOutcome).toMatchObject({ status: "succeeded", branch: "feature/" + branch });
  expect(spans.find((span) => span.name === "steward.send")?.attributes).toMatchObject({
    "march.slice_id": "operator-slice", "march.steward.handoff_mode": "standalone",
  });
});

it.each([
  ["parking off", ""],
  ["parking on", "1"],
])("keeps the prompted Steward when the handoff cannot be recorded (%s)", async (_, park) => {
  vi.stubEnv("MARCH_HATCHERY_PARK_FAILED", park);
  workerPatch.value = ADD_PATCH;
  const brood = integrationFixture();
  brood.write.mockRejectedValue(new Error("unavailable"));
  brood.read.mockRejectedValue(new Error("unavailable"));
  const spans = captureSpans();
  vi.mocked(removeSpawnWorktree).mockClear();
  vi.mocked(removeSpawnContainer).mockClear();
  vi.mocked(removeSpawnImage).mockClear();
  const homeDir = makeHome();

  const failure = await runHatcherySpawn({
    repoPath, branch, prompt: "do the thing", backend, homeDir, sliceId: "kept-slice", ...brood.request,
    legateTracked: true,
  }).catch((error: unknown) => error);

  expect(failure).toMatchObject({
    name: "IntegrationOutcomeError",
    outcome: { failureReason: "persistence", stewardSessionId: "ad-xyz", worktreePath: worktreePath.value },
    details: { stewardKept: true },
  });
  expect(jobFailure(failure)).toMatchObject({ class: "persistence", retry: "auto" });
  // Nothing of the Steward is removed or parked aside.
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(removeSession).not.toHaveBeenCalled();
  expect(vi.mocked(removeSpawnWorktree)).not.toHaveBeenCalled();
  expect(spans.some((span) => span.name === "manager.park")).toBe(false);
  expect(fs.existsSync(path.join(homeDir, ".march", "hatchery", "parked"))).toBe(false);
  expect(gitAt(worktreePath.value, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feature/" + branch);
  expect(gitAt(worktreePath.value, "diff", "--cached", "--name-only")).toBe("new file.txt\n");
  // The worker's container and image are not the Steward's: they still go.
  expect(vi.mocked(removeSpawnContainer)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(removeSpawnImage)).toHaveBeenCalledTimes(1);
  expect(spans.find((span) => span.name === "spawn.rollback")?.attributes).toMatchObject({
    "march.failure_stage": "steward_send", "march.rollback.steward_kept": true,
  });
});

it("fails the spawn at steward_send and rolls back when the send fails, whether or not it was delivered", async () => {
  workerPatch.value = ADD_PATCH;
  sendPrompt.mockRejectedValue(new Error("session not accepting input"));
  const spans = captureSpans();
  const sliceId = "send-failure-slice";

  const failure = await runHatcherySpawn({
    repoPath, branch, prompt: "do the thing", backend, homeDir: makeHome(), sliceId,
  }).catch((error: unknown) => error);

  expect(failure).toMatchObject({
    name: "HatcherySpawnError", message: "Castra session send failed: session not accepting input",
  });
  expect(jobFailure(failure)).toEqual({ class: "castra_error", retry: "auto", reason: "castra_error" });
  const send = spans.find((span) => span.name === "steward.send");
  expect(send?.status.code).toBe(2);
  expect(send?.spanContext().traceId).toBe(traceIdForDispatch(sliceId));
  expect(spans.find((span) => span.name === "hatchery.spawn")?.attributes["march.failure_stage"]).toBe("steward_send");
  // Delivery is unknown after a failed send (Castra finishes a send it started).
  // The attempt is recorded as failed either way, so its Steward and checkout
  // are removed and a retry starts clean.
  expect(spans.find((span) => span.name === "spawn.rollback")?.attributes).toMatchObject({
    "march.failure_stage": "steward_send", "march.rollback.steward_kept": false,
  });
  expect(removeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "ad-xyz", pruneWorktree: true }));
  expect(vi.mocked(removeSpawnWorktree)).toHaveBeenCalledWith(repoPath, expect.objectContaining({
    branch: "feature/" + branch, worktreePath: worktreePath.value,
  }));
});

it("decodes Git-quoted header paths so a non-ASCII filename passes the staged-path check", async () => {
  // Mixed patch: one plain name and one Git quotes by default (core.quotePath).
  workerPatch.value =
    ADD_PATCH.replaceAll("/new file.txt", "/regular.txt") +
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nnew file mode 100644\n' +
    'index 0000000..deadbee\n--- /dev/null\n+++ "b/caf\\303\\251.txt"\n@@ -0,0 +1 @@\n+bonjour\n';

  const result = await runFixture();

  expect(result.application).toMatchObject({
    status: "applied", touchedPaths: ["café.txt", "regular.txt"],
  });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
});

it.each(["missing", "missing branch", "wrong branch", "detached", "other repo", "operator symlink", "operator subdirectory"])(
  "stops before staging when the target is %s",
  async (invalidTarget) => {
    const target = worktreePath.value;
    switch (invalidTarget) {
      case "missing":
        worktreePath.value = path.join(makeHome(), "missing");
        break;
      case "missing branch":
        gitAt(target, "update-ref", "-d", "refs/heads/feature/" + branch);
        break;
      case "wrong branch":
        gitAt(target, "switch", "-qc", "unexpected");
        break;
      case "detached":
        gitAt(target, "switch", "-q", "--detach");
        break;
      case "other repo": {
        const operatorRepo = repoPath;
        worktreePath.value = makeWorktree();
        repoPath = operatorRepo;
        break;
      }
      case "operator symlink":
        worktreePath.value = path.join(makeHome(), "operator");
        fs.symlinkSync(repoPath, worktreePath.value, "dir");
        break;
      case "operator subdirectory":
        worktreePath.value = path.join(repoPath, "subdir");
        fs.mkdirSync(worktreePath.value);
        break;
    }
    workerPatch.value = ADD_PATCH;

    await expect(runFixture()).rejects.toMatchObject({
      application: { status: "failed", diagnostic: "integration_target_unavailable" },
    });
    expect(gitAt(repoPath, "diff", "--cached", "--name-only")).toBe("");
    expect(gitAt(target, "diff", "--cached", "--name-only")).toBe(invalidTarget === "missing branch" ? "f\n" : "");
    expect(sendPrompt).not.toHaveBeenCalled();
  },
);

it("refuses unrelated staged changes before applying", async () => {
  const target = worktreePath.value;
  fs.writeFileSync(path.join(target, "unrelated"), "existing staged content\n");
  gitAt(target, "add", "unrelated");
  workerPatch.value = ADD_PATCH;

  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", diagnostic: "staged_paths_mismatch" },
  });
  expect(gitAt(target, "diff", "--cached", "--name-only")).toBe("unrelated\n");
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("rejects an empty staged diff when the three-way result already exists", async () => {
  const target = worktreePath.value;
  fs.writeFileSync(path.join(target, "new file.txt"), "totally different content\n");
  gitAt(target, "add", "new file.txt");
  workerPatch.value = gitAt(target, "diff", "--cached", "--binary");
  gitAt(target, "commit", "-qm", "base already contains patch");

  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", diagnostic: "empty_staged_diff" },
  });
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("rejects the result if Git stages different paths from those admitted", async () => {
  workerPatch.value = ADD_PATCH;
  recordedState.paths = ["unexpected"];
  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", touchedPaths: ["unexpected"], diagnostic: "staged_paths_mismatch" },
  });
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("fails closed when the lifecycle record disappears before application", async () => {
  workerPatch.value = ADD_PATCH;
  recordedState.unavailable = true;

  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", diagnostic: "missing_lifecycle_state" },
  });
  expect(gitAt(worktreePath.value, "diff", "--cached", "--name-only")).toBe("");
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("guards the operator's staged changes even when base pinning could reset them", async () => {
  gitAt(repoPath, "update-ref", "refs/remotes/origin/main", "HEAD");
  fs.writeFileSync(path.join(repoPath, "f"), "operator staged edit\n");
  gitAt(repoPath, "add", "f");
  const indexBefore = fs.readFileSync(path.join(repoPath, ".git", "index"));
  worktreePath.value = repoPath;

  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", diagnostic: "integration_target_unavailable" },
  });
  expect(fs.readFileSync(path.join(repoPath, "f"), "utf8")).toBe("operator staged edit\n");
  expect(fs.readFileSync(path.join(repoPath, ".git", "index"))).toEqual(indexBefore);
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("reports a bounded Git timeout on the same slice trace", async () => {
  const directory = makeHome();
  fs.writeFileSync(path.join(directory, "git"), [
    "#!/bin/sh",
    'if [ "$1" = "apply" ]; then exec sleep 20; fi',
    'PATH="$MARCH_TEST_REAL_GIT_PATH" exec git "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  vi.stubEnv("MARCH_TEST_REAL_GIT_PATH", process.env.PATH);
  vi.stubEnv("PATH", directory + path.delimiter + process.env.PATH);
  const spans = captureSpans();
  const sliceId = "apply-timeout-slice";
  workerPatch.value = ADD_PATCH;

  await expect(runHatcherySpawn({
    repoPath, branch, prompt: "do the thing", backend, homeDir: makeHome(), sliceId,
  })).rejects.toMatchObject({ application: { status: "failed", diagnostic: "timeout" } });
  const span = spans.find((candidate) => candidate.name === "steward.apply");
  expect(span?.status.code).toBe(2);
  expect(span?.spanContext().traceId).toBe(traceIdForDispatch(sliceId));
  expect(sendPrompt).not.toHaveBeenCalled();
}, 12_000);

it("expects only the destination of a copy to be staged", async () => {
  workerPatch.value = "diff --git a/f b/g\nsimilarity index 100%\ncopy from f\ncopy to g\n";

  const result = await runFixture();

  expect(result.application).toMatchObject({ status: "applied", touchedPaths: ["f", "g"] });
  expect(gitAt(worktreePath.value, "diff", "--cached", "--name-only")).toBe("g\n");
  expect(sendPrompt).toHaveBeenCalledTimes(1);
});

it("fails when the worktree leaves the integration branch while the patch is applied", async () => {
  const directory = makeHome();
  fs.writeFileSync(path.join(directory, "git"), [
    "#!/bin/sh",
    'PATH="$MARCH_TEST_REAL_GIT_PATH"',
    'if [ "$1" = "apply" ]; then git switch -q -c concurrent-switch >/dev/null 2>&1; fi',
    'exec git "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  vi.stubEnv("MARCH_TEST_REAL_GIT_PATH", process.env.PATH);
  vi.stubEnv("PATH", directory + path.delimiter + process.env.PATH);
  workerPatch.value = ADD_PATCH;

  await expect(runFixture()).rejects.toMatchObject({
    application: { status: "failed", diagnostic: "integration_target_unavailable" },
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  // The switched checkout is no longer authorized: rollback must leave it alone.
  expect(vi.mocked(removeSpawnWorktree)).not.toHaveBeenCalled();
  expect(gitAt(worktreePath.value, "rev-parse", "--abbrev-ref", "HEAD")).toBe("concurrent-switch\n");
});

it("keeps a literal supplementary character beside an escape in a quoted path", async () => {
  // core.quotePath=false style: literal emoji, but the tab is still escaped.
  workerPatch.value =
    'diff --git "a/\u{1F600}\\t.txt" "b/\u{1F600}\\t.txt"\nnew file mode 100644\n' +
    'index 0000000..deadbee\n--- /dev/null\n+++ "b/\u{1F600}\\t.txt"\n@@ -0,0 +1 @@\n+hi\n';

  const result = await runFixture();

  expect(result.application).toMatchObject({ status: "applied", touchedPaths: ["\u{1F600}\t.txt"] });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
});


function integrationFixture() {
  const request = { attemptId: "tracked-attempt", stewardDeadline: new Date(Date.now() + 60_000).toISOString() };
  vi.spyOn(BroodClient.prototype, "register").mockImplementation(async (session) => ({ ...session, status: session.status ?? "created", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  let state: IntegrationAttemptState = { ...request, spawnId: null, fenced: false, outcome: null };
  const bind = vi.spyOn(BroodClient.prototype, "registerIntegrationAttempt").mockImplementation(async (binding) => {
    state = { ...state, ...binding };
    return state;
  });
  const read = vi.spyOn(BroodClient.prototype, "readIntegrationAttempt").mockImplementation(async () => state);
  const lifecycle = vi.spyOn(BroodClient.prototype, "get").mockImplementation(async (id) =>
    ({ id, kind: "spawn", status: "created", backend: "codex", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  const write = vi.spyOn(BroodClient.prototype, "writeIntegrationOutcome").mockImplementation(async (_, outcome) => {
    state = { ...state, outcome };
    return outcome;
  });
  return { request, bind, read, lifecycle, write };
}

function runTracked(request: ReturnType<typeof integrationFixture>["request"]) {
  return runHatcherySpawn({
    ...request, legateTracked: true,
    repoPath, branch, prompt: "do the thing", backend, homeDir: makeHome(), sliceId: "tracked-slice",
  });
}

it.each([
  ["extraction_rejected", "extraction"],
  ["missing_lifecycle", "lifecycle"],
  ["patch_conflict", "patch"],
  ["handoff_failed", "send"],
  ["timeout", "timeout"],
] as const)("durably reports %s through the live handoff", async (failureReason, fault) => {
  const brood = integrationFixture();
  workerPatch.value = fault === "patch" ? CONFLICTING_PATCH : ADD_PATCH;
  if (fault === "extraction") workerPatch.value = "";
  if (fault === "lifecycle") brood.lifecycle.mockResolvedValue(undefined);
  if (fault === "send") sendPrompt.mockRejectedValue(new Error("opaque credential from castra"));
  if (fault === "timeout") brood.request.stewardDeadline = new Date(Date.now() - 1).toISOString();
  const spans = captureSpans();
  const failure = await runTracked(brood.request).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: { failureReason, status: "failed" } });
  const outcome = brood.write.mock.calls[0][1];
  expect(outcome).toMatchObject({ failureReason, spawnId: brood.bind.mock.calls[0][0].spawnId });
  expect(JSON.stringify(outcome)).not.toContain("opaque credential");
  // Hatchery no longer commits or opens the pull request, so no outcome names either.
  expect(outcome).not.toHaveProperty("commit");
  expect(outcome).not.toHaveProperty("pullRequest");
  expect(spans.find(({ name }) => name === "steward.integration.persist")?.status.code).toBe(2);
  if (fault === "send") {
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ application: { status: "applied", touchedPaths: ["new file.txt"] } });
    // The legate retries a failed handoff as the Castra failure it is.
    expect(jobFailure(failure)).toEqual({ class: "castra_error", retry: "auto", reason: "handoff_failed" });
  } else expect(sendPrompt).not.toHaveBeenCalled();
});

it("records a decline read after the Steward deadline as a timeout, so reason and class agree", async () => {
  const brood = integrationFixture();
  // The worker declined in time, but the deadline passes during the result copy.
  vi.mocked(readSpawnWorkerResult).mockImplementationOnce(async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(brood.request.stewardDeadline) + 1);
    return recordedNoChangesResult();
  });
  const failure = await runTracked(brood.request).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: { failureReason: "timeout", status: "failed" } });
  expect(jobFailure(failure)).toEqual({ class: "timeout", retry: "auto", reason: "timeout" });
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("records a timeout class when the deadline passes while decline evidence is collected", async () => {
  const brood = integrationFixture();
  vi.mocked(readSpawnWorkerResult).mockImplementationOnce(async () => recordedNoChangesResult());
  const actual = await vi.importActual<typeof import("./launch-failure-evidence.js")>("./launch-failure-evidence.js");
  vi.mocked(agentDeclinedFailure).mockImplementationOnce((input) => {
    const failure = actual.agentDeclinedFailure(input);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(brood.request.stewardDeadline) + 1);
    return failure;
  });
  const failure = await runTracked(brood.request).catch((error: unknown) => error);
  expect(vi.mocked(agentDeclinedFailure)).toHaveBeenCalledTimes(1);
  expect(failure).toMatchObject({ outcome: { failureReason: "timeout", status: "failed" } });
  expect(brood.write.mock.calls[0][1]).toMatchObject({ failureReason: "timeout" });
  expect(jobFailure(failure)).toEqual({ class: "timeout", retry: "auto", reason: "timeout" });
});

it("keeps an on-time decline as agent_declined", async () => {
  const brood = integrationFixture();
  vi.mocked(readSpawnWorkerResult).mockImplementationOnce(async () => recordedNoChangesResult());
  const failure = await runTracked(brood.request).catch((error: unknown) => error);
  expect(jobFailure(failure)).toMatchObject({ class: "agent_declined", retry: "until_input_changes" });
});

it("fails before extraction when the Brood lookup cannot be confirmed", async () => {
  const brood = integrationFixture();
  brood.bind.mockRejectedValue(new Error("unavailable"));
  brood.read.mockRejectedValue(new Error("unavailable"));
  await expect(runTracked(brood.request)).rejects.toMatchObject({ outcome: { failureReason: "persistence" } });
  expect(brood.lifecycle).not.toHaveBeenCalled();
  expect(brood.write).not.toHaveBeenCalled();
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("reports the recorded persistence outcome's class, not the docker_error it replaced, when Brood cannot record the failure", async () => {
  const brood = integrationFixture();
  // A Docker build failure carries its own class (docker_error), so this
  // fails if that class survives onto the persistence outcome.
  vi.mocked(buildSpawnImage).mockImplementationOnce(() => { throw new BuildError("daemon down"); });
  brood.write.mockRejectedValue(new Error("unavailable"));
  brood.read.mockRejectedValue(new Error("unavailable"));
  const failure = await runTracked(brood.request).catch((error: unknown) => error);
  expect(failure).toMatchObject({ outcome: { failureReason: "persistence" } });
  expect(jobFailure(failure)).toMatchObject({ class: "persistence", reason: "persistence" });
});

it("returns a typed persistence failure with the applied patch if Brood is unavailable", async () => {
  const brood = integrationFixture();
  workerPatch.value = ADD_PATCH;
  brood.write.mockRejectedValue(new Error("secret in failed write"));
  brood.read.mockRejectedValue(new Error("secret in failed read"));
  await expect(runTracked(brood.request)).rejects.toMatchObject({
    outcome: {
      failureReason: "persistence", application: { status: "applied" },
      diagnostic: expect.not.stringContaining("secret"),
    },
  });
});

it("reads the recorded handoff when Brood drops the write acknowledgement", async () => {
  const brood = integrationFixture();
  workerPatch.value = ADD_PATCH;
  const write = brood.write.getMockImplementation()!;
  brood.write.mockImplementation(async (...args) => {
    await write(...args);
    throw new Error("lost acknowledgement");
  });
  const result = await runTracked(brood.request);
  expect(result.integrationOutcome).toMatchObject({ status: "succeeded", branch: "feature/" + branch });
  expect(brood.read).toHaveBeenCalledOnce();
  expect(brood.write).toHaveBeenCalledOnce();
  expect(removeSession).not.toHaveBeenCalled();
});
