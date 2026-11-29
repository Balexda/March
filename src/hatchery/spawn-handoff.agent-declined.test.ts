/**
 * @l1 @deterministic @ci
 *
 * A declined forge must reach the classifier through the REAL capture path.
 *
 * `agent_declined` was never detected in production: the scaffold wrote its
 * "no commit" marker to stderr, `readSpawnContainerLogs` returns only the
 * stdout of `docker logs`, and every unit test fed the classifier a log string
 * that already held the marker. These tests feed it nothing. They run
 * `runHatcherySpawn` with the real launch + capture code and the real
 * scaffold: the entrypoint Hatchery hands to `docker create` is executed by a
 * fake Docker CLI that keeps the container's stdout and stderr apart, as the
 * daemon does. Whatever the scaffold prints on the uncaptured stream is lost
 * here exactly as it is live.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Span } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getActiveOtel, initOtel } from "../observability/otel.js";
import { codexBackend } from "../spawn/backends.js";
import { canRunSpawnScaffold, installFakeDocker, type FakeDocker } from "../testing/fake-docker.js";

const { removeSpawnWorktreeSpy } = vi.hoisted(() => ({ removeSpawnWorktreeSpy: vi.fn() }));

vi.mock("../brood/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/worktree.js")>();
  return { ...actual, removeSpawnWorktree: removeSpawnWorktreeSpy };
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

// The image build is skipped; the real launch code still needs the module's naming helpers.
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

const DECLINE_MESSAGE = "Slice 1 is blocked on SD-001 and SD-006. The tree is clean and no commit was made.";
const codexEvent = (event: unknown) => `printf '%s\\n' '${JSON.stringify(event)}'`;
const agentMessage = (text: string) => codexEvent({ type: "item.completed", item: { type: "agent_message", text } });

/** Reads its task, finds the gate unresolved, and changes nothing. */
const DECLINING_AGENT = [
  "cat > /dev/null",
  agentMessage(DECLINE_MESSAGE),
  codexEvent({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  "echo 'codex: session closed' >&2",
].join("\n");

let docker: FakeDocker | undefined;
let home: string;

function useAgent(script: string): void {
  docker = installFakeDocker({ agent: { name: "codex", script } });
  for (const [name, value] of Object.entries(docker.env)) vi.stubEnv(name, value);
  // The codex backend's credential mount must be a readable directory.
  vi.stubEnv("CODEX_HOME", path.join(docker.root, "march", "codex-auth"));
}

/** Run one forge spawn to its failure and return the rejection. */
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

function spawnOutputLog(): string {
  const logsDir = path.join(home, ".march", "logs", "hatchery-spawns");
  const [spawnId] = fs.readdirSync(logsDir);
  return fs.readFileSync(path.join(logsDir, spawnId, "spawn-output.log"), "utf-8");
}

/** Every span the real tracer starts from now on. */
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-declined-"));
  vi.stubEnv("MARCH_BROOD_URL", ""); // no launch-time Brood registration
  vi.stubEnv("MARCH_HATCHERY_PARK_FAILED", "");
  // The in-container span emitter runs on the host here; give it nowhere to post.
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
  vi.stubEnv("TRACEPARENT", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  initOtel({});
  docker?.cleanup();
  docker = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!canRunSpawnScaffold).each([
  { label: "bare entrypoint", telemetry: false },
  { label: "telemetry-wrapped entrypoint", telemetry: true },
])("a declined forge through the real capture path ($label)", ({ telemetry }) => {
  // Telemetry on is the production shape: the entrypoint is wrapped by the
  // span emitter. The collector address is a closed port, so nothing is sent.
  const spans = (): Span[] => {
    if (!telemetry) return [];
    initOtel({ MARCH_OTEL: "1", MARCH_OTEL_ENDPOINT: "http://127.0.0.1:9" });
    return captureSpans();
  };

  it("classifies a worker that makes no commit as agent_declined, held until the plan changes", async () => {
    useAgent(DECLINING_AGENT);
    const created = spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 3; manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({
      class: "agent_declined",
      retry: "until_input_changes",
      reason: "agent_declined",
      evidence: { agentMessage: DECLINE_MESSAGE },
    });
    // The persisted log an operator reads names the reason for the exit. It
    // stays the container's stdout: the agent's stderr is not mixed into the
    // text the JSON-line parsers and the evidence extractor read.
    expect(spawnOutputLog().split("\n")).toContain(NO_COMMIT_LINE);
    expect(spawnOutputLog()).not.toContain("codex: session closed");
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes).toMatchObject({
        "march.failure_class": "agent_declined",
        "march.retry_policy": "until_input_changes",
        "march.failure_stage": "container_run",
      });
    }
  });

  it("keeps worker_exit for an agent that itself exits 3, even when its output quotes the marker", async () => {
    // A forge of March's own source can print the marker text inside an event
    // (a `grep` of the scaffold). That is the agent's output, not the
    // scaffold's verdict, and the scaffold passes the agent's exit code on.
    useAgent([
      "cat > /dev/null",
      agentMessage("grep found: echo \"" + NO_COMMIT_LINE + "\""),
      "exit 3",
    ].join("\n"));
    const created = spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 3; manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({ class: "worker_exit", retry: "auto", reason: "worker_exit" });
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes).toMatchObject({ "march.failure_class": "worker_exit", "march.retry_policy": "auto" });
    }
  });

  it("keeps worker_exit for a worker whose changes could not be committed", async () => {
    // No commit was made, but the tree is not clean: a commit hook rejected
    // the scaffold's capture commit. The agent did not decline, so the spawn
    // is retried, not held.
    useAgent([
      "cat > /dev/null",
      "echo change > change.txt",
      "printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit",
      agentMessage("Implemented slice 1."),
    ].join("\n"));
    spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 4; manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({ class: "worker_exit", retry: "auto", reason: "worker_exit" });
    expect(spawnOutputLog()).not.toContain(NO_COMMIT_LINE);
  });

  it("keeps the agent's own failure class when a failed turn also leaves the tree clean", async () => {
    // An expired credential makes codex exit 0 with nothing changed, so the
    // scaffold still reports a no-op. The recognized failure wins.
    useAgent([
      "cat > /dev/null",
      codexEvent({ type: "error", message: "Your access token could not be refreshed because your refresh token was already used." }),
      codexEvent({ type: "turn.failed", error: { message: "refresh token was already used" } }),
    ].join("\n"));
    spans();

    const err = await spawnFailure();

    expect(launchFailureOf(err)).toEqual({ class: "auth", retry: "auto", reason: "auth" });
  });
});
