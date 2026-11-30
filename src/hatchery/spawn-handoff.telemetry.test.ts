/**
 * @l1 @deterministic @ci
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordedPatchResult } from "../testing/recorded-worker-result.js";
import type { SpawnBackend } from "../spawn/backends.js";

// Phase 1 of the spawn-failure observability work: the dispatch OUTCOME and the
// `failure_stage` label must reflect the real handoff result, not the container
// exit code. A spawn whose container exits 0 but whose `git apply` then fails is
// a FAILED spawn at stage `patch_apply` (issue #211) — it used to be recorded as
// a success because the metric keyed off the exit code alone.
//
// These tests drive runHatcherySpawn to a chosen failure stage with mocked
// seams and assert what `recordSpawnRun` receives.

const {
  recordSpawnRunSpy,
  removeSpawnWorktreeSpy,
  removeSessionSpy,
  buildShouldThrow,
  worktreePath,
} = vi.hoisted(() => ({
  recordSpawnRunSpy: vi.fn(),
  removeSpawnWorktreeSpy: vi.fn(),
  removeSessionSpy: vi.fn(async () => ({ removed: true })),
  buildShouldThrow: { value: false },
  worktreePath: { value: "/wt/ad-xyz" },
}));

vi.mock("../observability/spawn-metrics.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../observability/spawn-metrics.js")>();
  return { ...actual, recordSpawnRun: recordSpawnRunSpy };
});

vi.mock("../brood/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/worktree.js")>();
  return { ...actual, removeSpawnWorktree: removeSpawnWorktreeSpy };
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
    removeSession: removeSessionSpy,
    sendPrompt: vi.fn(async () => {}),
  });
  return { CastraClient, CastraClientError, createCastraClientFromEnv };
});

vi.mock("../spawn/snapshot.js", () => {
  class SnapshotError extends Error {}
  const createBuildContext = vi.fn(() => ({
    contextPath: "/ctx",
    cleanup: vi.fn(),
  }));
  return { SnapshotError, createBuildContext };
});

vi.mock("../spawn/snapshot-build.js", () => {
  class BuildError extends Error {}
  return {
    BuildError,
    writeSpawnDockerfile: vi.fn(() => "/ctx/Dockerfile"),
    buildSpawnImage: vi.fn(() => {
      if (buildShouldThrow.value) throw new BuildError("image build failed");
      return "march-spawn-img:latest";
    }),
    removeSpawnImage: vi.fn(),
  };
});

vi.mock("../spawn/container-launch.js", async () => {
  // Produce the patch the way the scaffold does: `git diff base..head` over a
  // real repository, so the fixture is git's output rather than hand-written.
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-telemetry-patch-"));
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=March Spawn", "-c", "user.email=spawn@march.local", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "f"), "a\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  fs.writeFileSync(path.join(repo, "f"), "b\n");
  git("commit", "-q", "-am", "change");
  const patchText = git("diff", "HEAD~1..HEAD");
  fs.rmSync(repo, { recursive: true, force: true });
  class LaunchError extends Error {}
  return {
    LaunchError,
    createSpawnContainer: vi.fn(() => "container-id"),
    copyPromptToContainer: vi.fn(),
    copyOtelEmitterToContainer: vi.fn(),
    startSpawnContainer: vi.fn(),
    waitForSpawnContainer: vi.fn(() => ({ exitCode: 0 })),
    readSpawnWorkerResult: vi.fn(async () => recordedPatchResult(patchText)),
    readSpawnWorkerPatch: vi.fn(async () => ({ kind: "entry", type: 48, bytes: Buffer.from(patchText) })),
    readSpawnContainerLogs: vi.fn(() => ""),
    removeSpawnContainer: vi.fn(),
  };
});

import { runHatcherySpawn } from "./spawn-handoff.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-telemetry-"));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  buildShouldThrow.value = false;
  worktreePath.value = "/wt/ad-xyz";
  vi.stubEnv("MARCH_BROOD_URL", ""); // disable launch-time brood registration
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("runHatcherySpawn outcome + failure_stage telemetry", () => {
  it("records failure at stage image_build when the image build fails", async () => {
    buildShouldThrow.value = true;
    const home = makeHome();

    await expect(
      runHatcherySpawn({
        repoPath: "/repo",
        prompt: "do the thing",
        backend,
        agentDeckProfile: "march",
        branch: "smithy/cut/01-spawn-f3-s3",
        homeDir: home,
      }),
    ).rejects.toThrow(/image build failed/);

    expect(recordSpawnRunSpy).toHaveBeenCalledTimes(1);
    expect(recordSpawnRunSpy).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failure", failureStage: "image_build" }),
    );
  });

  it("persists the supplied backend name in the initial SpawnRecord", async () => {
    buildShouldThrow.value = true;
    const home = makeHome();

    await expect(
      runHatcherySpawn({
        repoPath: "/repo",
        prompt: "do the thing",
        backend: { ...backend, name: "fixture-backend" },
        agentDeckProfile: "march",
        branch: "smithy/cut/01-spawn-f3-s3",
        homeDir: home,
      }),
    ).rejects.toThrow(/image build failed/);

    const spawnsDir = path.join(home, ".march", "spawns");
    const recordFiles = fs
      .readdirSync(spawnsDir)
      .filter((file) => file.endsWith(".json"));
    expect(recordFiles).toHaveLength(1);
    const record = JSON.parse(
      fs.readFileSync(path.join(spawnsDir, recordFiles[0]), "utf-8"),
    );
    expect(record.backend).toBe("fixture-backend");
    expect(record.version).toBe(1);
  });

  it("records failure at stage patch_apply when the container exits 0 but git apply fails (#211)", async () => {
    // Point the manager worktree at a path that does not exist so the real
    // applyPatchToManagerWorktree throws — the post-container failure that used
    // to be mislabeled a success.
    worktreePath.value = path.join(os.tmpdir(), "does-not-exist-" + Date.now());
    const home = makeHome();

    await expect(
      runHatcherySpawn({
        repoPath: "/repo",
        prompt: "do the thing",
        backend,
        agentDeckProfile: "march",
        branch: "smithy/cut/01-spawn-f3-s3",
        homeDir: home,
      }),
    ).rejects.toThrow(/integration_target_unavailable/);

    // Outcome is failure even though the container exited 0.
    expect(recordSpawnRunSpy).toHaveBeenCalledTimes(1);
    expect(recordSpawnRunSpy).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failure", failureStage: "patch_apply" }),
    );
    expect(removeSpawnWorktreeSpy).not.toHaveBeenCalled();
  });
});
