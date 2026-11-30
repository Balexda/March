/**
 * @l1 @deterministic @ci
 *
 * A worker container's stderr is saved as `spawn-stderr.log`, beside
 * `spawn-output.log`, on every path that reads the container back. It runs
 * `runHatcherySpawn` with the real launch + capture code and the real
 * scaffold, through the fake Docker CLI that keeps a container's stdout and
 * stderr apart the way the daemon does. `spawn-output.log` (the text the
 * parsers read) stays the container's stdout only, and the stderr text never
 * reaches the failure's message or evidence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexBackend } from "../spawn/backends.js";
import { canRunSpawnScaffold, installFakeDocker, type FakeDocker } from "../testing/fake-docker.js";

vi.mock("../brood/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/worktree.js")>();
  return { ...actual, removeSpawnWorktree: vi.fn() };
});

vi.mock("../castra/client.js", () => {
  class CastraClientError extends Error {}
  class CastraClient {}
  const createCastraClientFromEnv = () => ({
    launchSession: vi.fn(async (req: { title: string; group?: string; branch: string }) => ({
      sessionId: "ad-xyz",
      title: req.title,
      group: req.group ?? "g",
      branch: req.branch,
      worktreePath: "/wt/ad-xyz",
    })),
    removeSession: vi.fn(async () => ({ removed: true })),
    sendPrompt: vi.fn(async () => {}),
  });
  return { CastraClient, CastraClientError, createCastraClientFromEnv };
});

vi.mock("../spawn/snapshot.js", () => {
  class SnapshotError extends Error {}
  return { SnapshotError, createBuildContext: vi.fn(() => ({ contextPath: "/ctx", cleanup: vi.fn() })) };
});

vi.mock("../spawn/snapshot-build.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../spawn/snapshot-build.js")>();
  return {
    ...actual,
    writeSpawnDockerfile: vi.fn(() => "/ctx/Dockerfile"),
    buildSpawnImage: vi.fn(() => "march-spawn-img:latest"),
    removeSpawnImage: vi.fn(),
  };
});

// `../spawn/container-launch.js` is deliberately NOT mocked.
import { launchFailureOf, NO_COMMIT_LINE } from "./launch-failure.js";
import { runHatcherySpawn } from "./spawn-handoff.js";

const STDOUT_LINE = "fake-codex: progress on stdout";
const STDERR_LINE = "fake-codex: Untrusted project-local configuration is disabled";
const codexEvent = (event: unknown) => `printf '%s\\n' '${JSON.stringify(event)}'`;
const agentMessage = (text: string) => codexEvent({ type: "item.completed", item: { type: "agent_message", text } });
/** Every agent below writes one line to each stream before doing its part. */
const preamble = ["cat > /dev/null", `echo '${STDOUT_LINE}'`, `echo '${STDERR_LINE}' >&2`];

let docker: FakeDocker | undefined;
let home: string;

function useAgent(lines: readonly string[]): void {
  docker = installFakeDocker({ agent: { name: "codex", script: [...preamble, ...lines].join("\n") } });
  for (const [name, value] of Object.entries(docker.env)) vi.stubEnv(name, value);
  vi.stubEnv("CODEX_HOME", path.join(docker.root, "march", "codex-auth"));
}

async function spawnFailure(): Promise<Error> {
  try {
    await runHatcherySpawn({
      repoPath: "/repo",
      prompt: "forge slice 1",
      backend: codexBackend,
      agentDeckProfile: "march",
      branch: "smithy/forge/us3-s1",
      taskType: "forge",
      profile: "test",
      homeDir: home,
    });
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the spawn to fail");
}

function artifact(name: string): string {
  const logsDir = path.join(home, ".march", "logs", "hatchery-spawns");
  const [spawnId] = fs.readdirSync(logsDir);
  return fs.readFileSync(path.join(logsDir, spawnId, name), "utf-8");
}

/** Both artifacts hold exactly their own stream, and the failure carries no stderr text. */
function expectStreamsKeptApart(err: Error): void {
  const stdout = artifact("spawn-output.log");
  const stderr = artifact("spawn-stderr.log");
  expect(stdout.split("\n")).toContain(STDOUT_LINE);
  expect(stdout).not.toContain(STDERR_LINE);
  expect(stderr.split("\n")).toContain(STDERR_LINE);
  expect(stderr).not.toContain(STDOUT_LINE);
  expect(err.message).not.toContain(STDERR_LINE);
  expect(JSON.stringify(launchFailureOf(err) ?? {})).not.toContain(STDERR_LINE);
  const metadata = JSON.parse(artifact("metadata.json")) as { artifacts: { spawnStderrPath?: string } };
  expect(metadata.artifacts.spawnStderrPath).toMatch(/spawn-stderr\.log$/);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-stderr-"));
  vi.stubEnv("MARCH_BROOD_URL", "");
  vi.stubEnv("MARCH_HATCHERY_PARK_FAILED", "");
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
  vi.stubEnv("TRACEPARENT", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  docker?.cleanup();
  docker = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!canRunSpawnScaffold)("a worker's stderr is kept as spawn-stderr.log", () => {
  it("on an agent failure (codex auth error)", async () => {
    useAgent([
      codexEvent({ type: "error", message: "Your access token could not be refreshed because your refresh token was already used." }),
      codexEvent({ type: "turn.failed", error: { message: "refresh token was already used" } }),
    ]);
    const err = await spawnFailure();
    expect(launchFailureOf(err)?.class).toBe("auth");
    expectStreamsKeptApart(err);
  });

  it("on a decline (exit 3), with the classifier still reading stdout only", async () => {
    useAgent([agentMessage("Nothing to do.")]);
    const err = await spawnFailure();
    expect(launchFailureOf(err)).toEqual({
      class: "agent_declined",
      retry: "until_input_changes",
      reason: "agent_declined",
      evidence: { agentMessage: "Nothing to do." },
    });
    expect(artifact("spawn-output.log").split("\n")).toContain(NO_COMMIT_LINE);
    expectStreamsKeptApart(err);
  });

  it("on a worker_exit (exit 4), whose failure carries no stderr text", async () => {
    useAgent([
      "echo change > change.txt",
      "printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit",
      agentMessage("Implemented slice 1."),
    ]);
    const err = await spawnFailure();
    expect(launchFailureOf(err)).toEqual({ class: "worker_exit", retry: "auto", reason: "worker_exit" });
    expectStreamsKeptApart(err);
  });

  it("on a worker that produced a patch, before the steward apply runs", async () => {
    // The mocked steward worktree does not exist, so the spawn fails after
    // extraction; the artifacts were written on the success path before that.
    useAgent([
      "echo change > change.txt",
      "git add change.txt",
      "git commit -qm change",
      agentMessage("Implemented slice 1."),
    ]);
    const err = await spawnFailure();
    expect(artifact("patch.diff")).toContain("diff --git a/change.txt b/change.txt");
    expectStreamsKeptApart(err);
  });
});
