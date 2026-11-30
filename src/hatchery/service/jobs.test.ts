/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import { errorMessage, JobStore, type JobLogger } from "./jobs.js";
import { HatcherySpawnError, type HatcherySpawnResult } from "../spawn-handoff.js";
import { IntegrationOutcomeError } from "../integration-outcome.js";
import type { SpawnRequest } from "./types.js";

interface LogCall {
  readonly level: "info" | "error";
  readonly obj: Record<string, unknown>;
  readonly msg?: string;
}

/** Captures structured log records so tests can assert their fields. */
function recordingLogger(): { logger: JobLogger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const logger: JobLogger = {
    info: (obj, msg) => calls.push({ level: "info", obj: obj as Record<string, unknown>, msg }),
    error: (obj, msg) => calls.push({ level: "error", obj: obj as Record<string, unknown>, msg }),
  };
  return { logger, calls };
}

function fakeResult(spawnId = "spawn-123"): HatcherySpawnResult {
  return {
    spawnId,
    backend: "codex",
    branch: `march/spawn/${spawnId}`,
    managerSession: {
      sessionId: "sess-1",
      title: "t",
      group: "g",
      branch: `march/spawn/${spawnId}`,
      worktreePath: "/repo/feature-march-spawn",
    },
    artifacts: {
      dir: "/logs",
      spawnOutputPath: "/logs/out.log",
      patchPath: "/logs/patch.diff",
      managerPromptPath: "/logs/prompt.md",
      metadataPath: "/logs/meta.json",
    },
    application: { spawnId: spawnId, status: "applied", touchedPaths: ["f"] },
    exitCode: 0,
    summary: "ok",
  };
}

const request: SpawnRequest = {
  prompt: "do it",
  backend: "codex",
  repoPath: "/repo",
};

describe("JobStore", () => {
  it("runs a job to succeeded with the executor result", async () => {
    const store = new JobStore({ executor: async () => fakeResult() });
    const record = store.create(request);
    expect(record.status).toBe("pending");

    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("succeeded"));
    const done = store.get(record.id)!;
    expect(done.result?.spawnId).toBe("spawn-123");
    expect(done.startedAt).toBeTruthy();
    expect(done.finishedAt).toBeTruthy();
    expect(done.error).toBeUndefined();
  });

  it("marks a job failed with the error message", async () => {
    const store = new JobStore({
      executor: async () => {
        throw new Error("boom");
      },
    });
    const record = store.create(request);

    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(store.get(record.id)?.error?.message).toBe("boom");
  });

  it("reports the apply details an integration outcome failure carries", async () => {
    const application = { spawnId: "spawn-1", status: "failed" as const, touchedPaths: ["a.ts"], diagnostic: "conflict" };
    const outcome = {
      spawnId: "spawn-1", status: "failed" as const, failureReason: "patch_conflict" as const,
      diagnostic: "The validated patch could not be applied.", completedAt: "2026-11-27T12:00:00.000Z",
    };
    const store = new JobStore({
      executor: async () => { throw new IntegrationOutcomeError(outcome).withDetails({ application }); },
    });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(store.get(record.id)?.error?.application).toEqual(application);
    expect(store.get(record.id)?.integrationOutcome).toEqual(outcome);
  });

  it("carries the structured failure a throw site attached (launch-failure step 2)", async () => {
    const failure = {
      class: "agent_declined" as const, retry: "until_input_changes" as const, reason: "agent_declined",
      evidence: { agentMessage: "Slice 1 is blocked until SD-001 is resolved." },
    };
    const store = new JobStore({
      executor: async () => { throw new HatcherySpawnError("Spawn 1 exited 3; manager prompt was not sent.", failure); },
    });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(store.get(record.id)?.error).toMatchObject({ message: expect.stringContaining("exited 3"), failure });
  });

  it("keeps the class on an integration outcome that hid it behind extraction_rejected", async () => {
    const outcome = {
      spawnId: "spawn-1", status: "failed" as const, failureReason: "extraction_rejected" as const,
      diagnostic: "Spawn output did not yield an eligible patch.", completedAt: "2026-11-27T12:00:00.000Z",
    };
    const failure = {
      class: "branch_collision" as const, retry: "operator" as const, reason: "branch_collision",
      evidence: { branch: "feature/x", commits: ["ada24ade" + "0".repeat(32)], commitCount: 1, touchedFileCount: 13 },
    };
    const store = new JobStore({
      executor: async () => {
        const err = new IntegrationOutcomeError(outcome);
        err.launchFailure = failure;
        throw err;
      },
    });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(store.get(record.id)?.error?.failure).toEqual(failure);
  });

  it("classifies an unstructured failure from its bounded reason code (fail-open auto)", async () => {
    const store = new JobStore({ executor: async () => { throw new Error("Castra session launch failed: boom"); } });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(store.get(record.id)?.error?.failure).toEqual({ class: "castra_error", retry: "auto", reason: "castra_error" });
  });

  it("logs profile/task_type/slice_id on the spawn-start record", async () => {
    const { logger, calls } = recordingLogger();
    const store = new JobStore({ executor: async () => fakeResult(), logger });
    const detailed: SpawnRequest = {
      ...request,
      profile: "smithy",
      taskType: "render",
      taskName: "render-foo",
      sliceId: "slice-7",
    };
    const record = store.create(detailed);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("succeeded"));

    const start = calls.find((c) => c.msg === "spawn job started");
    expect(start?.obj).toMatchObject({
      job_id: record.id,
      backend: "codex",
      task_name: "render-foo",
      task_type: "render",
      profile: "smithy",
      slice_id: "slice-7",
    });
  });

  it("omits undefined optional fields from the log record", async () => {
    const { logger, calls } = recordingLogger();
    // `request` carries no profile/taskType/taskName/sliceId.
    const store = new JobStore({ executor: async () => fakeResult(), logger });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("succeeded"));

    const start = calls.find((c) => c.msg === "spawn job started")!;
    expect(start.obj).toEqual({ job_id: record.id, backend: "codex" });
    expect(Object.keys(start.obj)).not.toContain("profile");
    expect(Object.keys(start.obj)).not.toContain("task_type");
  });

  it("logs the structured fields on the failure record", async () => {
    const { logger, calls } = recordingLogger();
    const store = new JobStore({
      executor: async () => {
        throw new Error("boom");
      },
      logger,
    });
    const detailed: SpawnRequest = {
      ...request,
      profile: "smithy",
      taskType: "render",
      sliceId: "slice-7",
    };
    const record = store.create(detailed);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));

    const failure = calls.find((c) => c.msg === "spawn job failed");
    expect(failure?.level).toBe("error");
    expect(failure?.obj).toMatchObject({
      job_id: record.id,
      profile: "smithy",
      task_type: "render",
      slice_id: "slice-7",
      err: "boom",
    });
  });

  it("marks a dispatch Legate-tracked only when the caller named the attempt", async () => {
    const executor = vi.fn(async (_request: SpawnRequest) => fakeResult());
    const store = new JobStore({ executor });
    // The Legate names its attempt; a wire value for legateTracked is ignored.
    const tracked = store.create({
      ...request, sliceId: "slice-7", attemptId: "legate-attempt", stewardDeadline: "2099-01-01T00:00:00Z",
      legateTracked: false,
    });
    // `march hatchery spawn --slice-id`: the store invents the attempt id.
    const untracked = store.create({ ...request, sliceId: "slice-7", legateTracked: true });
    await vi.waitFor(() => expect(executor).toHaveBeenCalledTimes(2));
    expect(executor.mock.calls[0]![0]).toMatchObject({ attemptId: "legate-attempt", legateTracked: true });
    expect(executor.mock.calls[1]![0]).toMatchObject({
      attemptId: untracked.id, stewardDeadline: expect.any(String), legateTracked: false,
    });
    expect(tracked.id).toBe("legate-attempt");
  });

  it("carries a kept Steward from the outcome error into the job error", async () => {
    const outcome = {
      spawnId: "s-1", status: "failed" as const, failureReason: "persistence" as const,
      diagnostic: "Brood could not confirm the integration attempt or its outcome.", completedAt: "2026-11-29T00:00:00.000Z",
    };
    const store = new JobStore({
      executor: async () => { throw new IntegrationOutcomeError(outcome).withDetails({ stewardKept: true }); },
    });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("failed"));
    expect(record.error).toMatchObject({
      stewardKept: true,
      message: "Brood could not confirm the integration attempt or its outcome. " +
        "The Steward had already been prompted, so its session, checkout and branch were kept.",
      failure: { class: "persistence", retry: "auto" },
    });
    expect(record.integrationOutcome).toEqual(outcome);
  });

  it("assigns distinct ids to concurrent jobs", () => {
    const store = new JobStore({ executor: async () => fakeResult() });
    const a = store.create(request);
    const b = store.create(request);
    expect(a.id).not.toBe(b.id);
    expect(store.size()).toBe(2);
  });

  it("reaps terminal jobs older than the TTL but keeps fresh ones", async () => {
    const store = new JobStore({
      executor: async () => fakeResult(),
      terminalTtlMs: 1000,
    });
    const record = store.create(request);
    await vi.waitFor(() => expect(store.get(record.id)?.status).toBe("succeeded"));

    // Not yet past TTL.
    expect(store.reapNow(Date.now())).toBe(0);
    expect(store.size()).toBe(1);

    // Far in the future -> evicted.
    expect(store.reapNow(Date.now() + 10_000)).toBe(1);
    expect(store.size()).toBe(0);
  });
});

describe("errorMessage", () => {
  it("extracts a message from Error/string/other", () => {
    expect(errorMessage(new Error("x"))).toBe("x");
    expect(errorMessage("y")).toBe("y");
    expect(errorMessage(42)).toBe("42");
  });
});
