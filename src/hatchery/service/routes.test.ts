/**
 * @l1 @deterministic @ci
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import { IntegrationOutcomeError } from "../integration-outcome.js";
import { JobStore } from "./jobs.js";
import { runSpawnInWorker } from "./spawn-runner.js";
import { validateSpawnRequest, type ReadinessProbes } from "./routes.js";
import type { FastifyInstance } from "fastify";
import type { HatcherySpawnResult } from "../spawn-handoff.js";
import type { DockerProbeResult } from "../../shared/docker-daemon.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A daemon that answers, with both backends' base images built. */
const dockerUp = async (): Promise<DockerProbeResult> => ({
  daemon: { ok: true, server_version: "28.0.0", error: null },
  images: new Set(["march-spawn-codex:latest", "march-spawn-claude:latest"]),
});
/** A codex login directory, so the dispatch backend's credential is present. */
const CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "march-routes-codex-"));

function fakeResult(): HatcherySpawnResult {
  return {
    spawnId: "spawn-1",
    backend: "codex",
    branch: "march/spawn/spawn-1",
    managerSession: {
      sessionId: "s",
      title: "t",
      group: "g",
      branch: "march/spawn/spawn-1",
      worktreePath: "/repo/wt",
    },
    artifacts: {
      dir: "/l",
      spawnOutputPath: "/l/o",
      patchPath: "/l/p",
      managerPromptPath: "/l/m",
      metadataPath: "/l/j",
    },
    application: { spawnId: "spawn-1", status: "applied", touchedPaths: ["f"] },
    exitCode: 0,
    summary: "ok",
  };
}

async function makeApp(
  readiness?: ReadinessProbes,
  store: JobStore = new JobStore({ executor: async () => fakeResult() }),
): Promise<FastifyInstance> {
  // Silent logger to avoid noisy/file output in tests.
  const logger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    trace: () => {},
    fatal: () => {},
    silent: () => {},
    level: "silent",
    child() {
      return this;
    },
  } as never;
  const { app } = await buildServer({ store, logger, readiness });
  return app;
}

describe("validateSpawnRequest", () => {
  it("rejects missing prompt / backend / repoPath", () => {
    expect(validateSpawnRequest({}).ok).toBe(false);
    expect(validateSpawnRequest({ prompt: "x" }).ok).toBe(false);
    expect(validateSpawnRequest({ prompt: "x", backend: "codex" }).ok).toBe(false);
  });

  it("rejects an unknown backend", () => {
    const r = validateSpawnRequest({ prompt: "x", backend: "nope", repoPath: "/r" });
    expect(r.ok).toBe(false);
  });

  it("accepts and normalizes a valid request", () => {
    const r = validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r" });
    expect(r).toEqual({
      ok: true,
      request: expect.objectContaining({ prompt: "x", backend: "codex", repoPath: "/r" }),
    });
  });

  it("accepts a valid toolchain", () => {
    const r = validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r", toolchain: "jvm" });
    expect(r).toMatchObject({ ok: true, request: { toolchain: "jvm" } });
  });

  it("rejects an unknown toolchain string at the HTTP boundary", () => {
    const r = validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r", toolchain: "rust" });
    expect(r.ok).toBe(false);
  });

  it("accepts any Git branch name as the pull request base, and rejects what Git would refuse", () => {
    const withBase = (baseBranch: unknown) =>
      validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r", baseBranch: baseBranch as string });
    expect(withBase("release")).toMatchObject({ ok: true, request: { baseBranch: "release" } });
    expect(withBase(" release/été ")).toMatchObject({ ok: true, request: { baseBranch: "release/été" } });
    for (const invalid of ["", "  ", "bad name", "a..b", "-x", "x.lock", "main^", 7]) {
      expect(withBase(invalid)).toEqual({
        ok: false,
        error: "baseBranch must be a valid Git branch name (the rules of `git check-ref-format --branch`, at most 255 bytes).",
      });
    }
  });

  it("never takes legateTracked from the request body", () => {
    const r = validateSpawnRequest({
      prompt: "x", backend: "codex", repoPath: "/r", sliceId: "s-1", legateTracked: true,
    } as Parameters<typeof validateSpawnRequest>[0]);
    expect(r.ok && "legateTracked" in r.request).toBe(false);
  });

  it("rejects a non-string toolchain (would crash resolveToolchain)", () => {
    // A raw HTTP body can carry any JSON type; `7`/`{}` must not reach
    // resolveToolchain() where `override?.trim()` would throw.
    expect(validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r", toolchain: 7 as unknown as string }).ok).toBe(false);
    expect(validateSpawnRequest({ prompt: "x", backend: "codex", repoPath: "/r", toolchain: {} as unknown as string }).ok).toBe(false);
  });
});

describe("routes", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it("GET /healthz returns ok", async () => {
    app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", build: { service: "hatchery" } });
  });

  it("POST /spawns validates the body", async () => {
    app = await makeApp();
    const missing = await app.inject({ method: "POST", url: "/spawns", payload: {} });
    expect(missing.statusCode).toBe(400);

    const badBackend = await app.inject({
      method: "POST",
      url: "/spawns",
      payload: { prompt: "x", backend: "nope", repoPath: "/r" },
    });
    expect(badBackend.statusCode).toBe(400);
  });

  it("POST /spawns accepts a job and GET /spawns/:id reports completion", async () => {
    app = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/spawns",
      payload: { prompt: "do it", backend: "codex", repoPath: "/repo" },
    });
    expect(created.statusCode).toBe(202);
    const { id, status } = created.json() as { id: string; status: string };
    expect(id).toBeTruthy();
    expect(status).toBe("pending");

    await vi.waitFor(async () => {
      const res = await app.inject({ method: "GET", url: `/spawns/${id}` });
      expect(res.json().status).toBe("succeeded");
    });
    const final = await app.inject({ method: "GET", url: `/spawns/${id}` });
    expect(final.json().result.spawnId).toBe("spawn-1");
  });

  it("GET /spawns/:id returns 404 for unknown id", async () => {
    app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/spawns/does-not-exist" });
    expect(res.statusCode).toBe(404);
  });

  it("GET /readyz reports docker + castra + github + spawns readiness", async () => {
    // Fixed probes: the response shape, not the host's docker/castra/Tessera.
    app = await makeApp({
      docker: dockerUp,
      castra: async () => true,
      github: async () => ({ ok: true, source: "tessera", reason: null }),
      env: { CODEX_HOME },
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, any>;
    expect(body).toMatchObject({
      ready: true, state: "ok", docker: true, castra: true,
      daemon: { ok: true, server_version: "28.0.0", error: null },
      dispatch_backend: "codex",
      backends: {
        codex: { ready: true, dispatch: true, image: { name: "march-spawn-codex:latest", present: true }, credential: { present: true } },
        // No ANTHROPIC_API_KEY: reported, but it does not change the state.
        "claude-code": { ready: false, dispatch: false, credential: { present: false, missing: ["ANTHROPIC_API_KEY"] } },
      },
    });
    expect(body.github).toEqual({ ok: true, source: "tessera", reason: null });
    expect(body.spawns).toEqual(expect.objectContaining({ recent: 0, consecutive_failures: 0 }));
    expect(Array.isArray(body.reasons)).toBe(true);
  });

  it("GET /readyz is 503 down with no GitHub credential (the tessera:unconfigured outage)", async () => {
    app = await makeApp({ docker: dockerUp, castra: async () => true, env: { MARCH_TESSERA_URL: "http://tessera:9477" } });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      ready: false, state: "down", docker: true, castra: true,
      github: { ok: false, source: "none", reason: "tessera:unconfigured" },
    });
  });

  it("GET /readyz is 200 ok only when Tessera vends; /healthz stays pure liveness", async () => {
    // Tessera vends: its provider is ok, and Hatchery's own key + app grant check out.
    const fetchImpl = (async (url: string) => String(url).endsWith("/v1/client")
      ? Response.json({ client: "hatchery", grants: [{ identity: "app", access: "read", repos: ["acme/widgets"] }] })
      : Response.json({ providers: [{ provider: "github-app", state: "ok" }, { provider: "github-user", state: "ok" }] })) as unknown as typeof fetch;
    app = await makeApp({
      docker: dockerUp, castra: async () => true, fetchImpl,
      env: { MARCH_TESSERA_URL: "http://tessera:9477", MARCH_TESSERA_CLIENT_KEY: "k", CODEX_HOME },
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ready: true, state: "ok", github: { ok: true, source: "tessera" }, reasons: [] });
    const live = await app.inject({ method: "GET", url: "/healthz" });
    expect(live.json()).toMatchObject({ status: "ok", build: { service: "hatchery" } });
  });

  it("GET /readyz is 503 down on the ambient-token fallback (not a supported credential path)", async () => {
    app = await makeApp({
      docker: dockerUp, castra: async () => true,
      env: { MARCH_TESSERA_GH_TOKEN_FALLBACK: "1", GH_TOKEN: "t" },
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ state: "down", github: { ok: false, source: "fallback" } });
  });

  it("GET /readyz is 503 down when the Docker daemon does not answer", async () => {
    app = await makeApp({
      docker: async () => ({ daemon: { ok: false, server_version: null, error: "unreachable" }, images: null }),
      castra: async () => true, github: async () => ({ ok: true, source: "tessera", reason: null }), env: { CODEX_HOME },
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ state: "down", docker: false, backends: { codex: { image: { present: null } } } });
  });

  it("GET /readyz is 503 down when the dispatch backend's credential is missing", async () => {
    app = await makeApp({
      docker: dockerUp, castra: async () => true, github: async () => ({ ok: true, source: "tessera", reason: null }),
      env: { CODEX_HOME: path.join(CODEX_HOME, "absent") },
    });
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json().reasons).toEqual([expect.stringContaining("dispatch backend codex cannot start: agent credential missing")]);
  });

  it("GET /readyz goes down after 5 consecutive spawn failures", async () => {
    const store = new JobStore({ executor: async () => { throw new Error("Hatchery GitHub read failed (tessera:unconfigured)"); } });
    app = await makeApp({ docker: dockerUp, castra: async () => true, github: async () => ({ ok: true, source: "tessera", reason: null }) }, store);
    for (let i = 0; i < 5; i++) store.create({ prompt: "p", backend: "codex", repoPath: "/r" });
    await vi.waitFor(() => expect(store.spawnWindow.consecutiveFailures).toBe(5));
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      state: "down",
      spawns: { recent: 5, failed: 5, consecutive_failures: 5, last_error: "tessera:unconfigured", last_success_at: null },
    });
  });
});

it("uses the orchestration attempt as an idempotent job ID and exposes the terminal outcome", async () => {
  const result = fakeResult();
  const integrationOutcome = {
    spawnId: result.spawnId,
    status: "succeeded" as const,
    completedAt: "2026-01-01T00:00:00Z",
    application: result.application,
    branch: "recorded",
    stewardSessionId: result.managerSession.sessionId,
  };
  const executor = vi.fn(async () => ({ ...result, integrationOutcome }));
  const app = await makeApp(undefined, new JobStore({ executor }));
  try {
    const payload = {
      repoPath: "/r", prompt: "work", backend: "codex",
      attemptId: "dispatch-1", stewardDeadline: "2099-01-01T00:00:00Z",
    };
    const first = await app.inject({ method: "POST", url: "/spawns", payload });
    const duplicate = await app.inject({ method: "POST", url: "/spawns", payload });
    expect(first.json().id).toBe(payload.attemptId);
    expect(duplicate.json().id).toBe(payload.attemptId);
    expect(executor).toHaveBeenCalledOnce();
    const job = await app.inject({ method: "GET", url: "/spawns/dispatch-1" });
    expect(job.json()).toMatchObject({ status: "succeeded", integrationOutcome });
  } finally {
    await app.close();
  }
});


it("exposes typed persistence failure and the validated agent failure reason", async () => {
  const outcome = {
    spawnId: "spawn-1", status: "failed" as const, failureReason: "persistence" as const,
    diagnostic: "Brood could not confirm the integration attempt or its outcome.",
    completedAt: "2026-01-01T00:00:00Z",
  };
  const app = await makeApp(undefined, new JobStore({ executor: async () => {
    throw new IntegrationOutcomeError(outcome, "auth");
  } }));
  try {
    await app.inject({ method: "POST", url: "/spawns", payload: {
      repoPath: "/r", prompt: "work", backend: "codex", attemptId: "failing-dispatch",
      stewardDeadline: "2099-01-01T00:00:00Z",
    } });
    const job = await app.inject({ method: "GET", url: "/spawns/failing-dispatch" });
    expect(job.json()).toMatchObject({ status: "failed", integrationOutcome: outcome,
      error: { message: outcome.diagnostic, agentFailureReason: "auth" } });
  } finally {
    await app.close();
  }
});

it("normalizes an abnormal worker exit before it can report the linked spawn", async () => {
  vi.stubEnv("MARCH_HATCHERY_WORKER_ENTRY", "/march/missing-worker-entry.js");
  try {
    await expect(runSpawnInWorker({
      repoPath: "/r", prompt: "work", backend: "codex", attemptId: "unstarted-dispatch",
      stewardDeadline: "2099-01-01T00:00:00Z",
    })).rejects.toMatchObject({ outcome: { status: "failed", failureReason: "persistence", spawnId: null } });
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("GET /parked", () => {
  const inventory = {
    at: "2026-11-29T07:00:00.000Z",
    profiles: {
      march: { total: 2, dirty: 1, clean: 1, missing: 0, foreign: 0, unknown: 0 },
      smithy: { total: 1, dirty: 0, clean: 0, missing: 1, foreign: 0, unknown: 0 },
    },
    parked: [
      { spawnId: "a", sliceId: "s1", profile: "march", failureClass: "legacy:steward_send:castra_error", legacy: true,
        parkedAt: "2026-07-05T00:00:00.000Z", stage: "steward_send", parkedWorktreePath: "/wt/a", parkedBranch: "parked/a", worktree: "dirty" },
      { spawnId: "b", sliceId: "s2", profile: "march", failureClass: "worker_exit", legacy: false,
        parkedAt: "2026-11-29T00:00:00.000Z", stage: "container_run", parkedWorktreePath: "/wt/b", parkedBranch: "parked/b", worktree: "clean" },
      { spawnId: "c", sliceId: "s3", profile: "smithy", failureClass: "worker_exit", legacy: false,
        parkedAt: "2026-11-29T01:00:00.000Z", stage: "container_run", parkedWorktreePath: null, parkedBranch: null, worktree: "missing" },
    ],
  } as const;

  async function parkedApp() {
    const get = vi.fn(async () => inventory as any);
    const logger = { info() {}, error() {}, warn() {}, debug() {}, trace() {}, fatal() {}, silent() {}, level: "silent", child() { return this; } } as never;
    const { app } = await buildServer({
      store: new JobStore({ executor: async () => fakeResult() }), logger,
      parked: { get, refresh: get, latest: () => inventory as any },
    });
    return { app, get };
  }

  it("serves the per-profile counts and every park", async () => {
    const { app } = await parkedApp();
    const res = await app.inject({ method: "GET", url: "/parked" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.profiles.march.dirty).toBe(1);
    expect(body.parked).toHaveLength(3);
  });

  it("filters by profile and worktree state", async () => {
    const { app } = await parkedApp();
    const res = await app.inject({ method: "GET", url: "/parked?profile=march&worktree=dirty" });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().profiles)).toEqual(["march"]);
    expect(res.json().parked.map((r: any) => r.spawnId)).toEqual(["a"]);
  });

  it("rejects an unknown worktree state", async () => {
    const { app, get } = await parkedApp();
    const res = await app.inject({ method: "GET", url: "/parked?worktree=wet" });
    expect(res.statusCode).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
});
