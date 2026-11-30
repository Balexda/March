/**
 * @l1 @deterministic @ci
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "./server.js";
import { CanaryRunner, type CanaryStatus } from "./canary-runner.js";
import { JobStore } from "./jobs.js";
import type { CanaryResult } from "../canary.js";
import type { CanaryWorkerRequest } from "./types.js";
import type { DockerProbeResult } from "../../shared/docker-daemon.js";

const CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "march-routes-canary-codex-"));
const dockerUp = async (): Promise<DockerProbeResult> => ({
  daemon: { ok: true, server_version: "28.0.0", error: null },
  images: new Set(["march-spawn-codex:latest", "march-spawn-claude:latest"]),
});
const logger = {
  info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, silent: () => {},
  level: "silent", child() { return this; },
} as never;

function failedAuth(req: CanaryWorkerRequest): CanaryResult {
  const at = new Date().toISOString();
  return {
    backend: req.backend, ok: false, class: "auth", reason: "A credential is missing or was rejected (Tessera, or the agent's login).",
    detail: null, exitCode: 0, stage: "container_run", spawnId: "canary-x", startedAt: at, finishedAt: at, durationMs: 5,
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function makeApp(executor: (req: CanaryWorkerRequest) => Promise<CanaryResult>) {
  const store = new JobStore({ executor: async () => { throw new Error("no spawns here"); } });
  const canary = new CanaryRunner({ executor, intervalSeconds: 21600, timeoutSeconds: 60 });
  const server = await buildServer({
    store, logger, canary,
    readiness: {
      docker: dockerUp, castra: async () => true,
      github: async () => ({ ok: true, source: "tessera", reason: null }), env: { CODEX_HOME },
    },
  });
  app = server.app;
  return { app: server.app, store, canary };
}

async function finished(a: FastifyInstance, id: string): Promise<CanaryStatus> {
  for (let i = 0; i < 200; i++) {
    const status = (await a.inject({ method: "GET", url: "/canary" })).json<CanaryStatus>();
    if (status.last_run?.id === id) return status;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("canary run did not finish");
}

describe("canary routes", () => {
  it("POST /canary rejects an unknown backend", async () => {
    const { app: a } = await makeApp(async (req) => failedAuth(req));
    const res = await a.inject({ method: "POST", url: "/canary", payload: { backend: "nope" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("Unknown backend");
  });

  it("POST /canary starts a run, GET /canary reports it, /readyz turns degraded naming the class", async () => {
    const { app: a, store } = await makeApp(async (req) => failedAuth(req));
    const res = await a.inject({ method: "POST", url: "/canary", payload: { backend: "codex" } });
    expect(res.statusCode).toBe(202);
    const started = res.json<{ id: string; joined: boolean; backends: string[] }>();
    expect(started).toMatchObject({ joined: false, backends: ["codex"] });

    const status = await finished(a, started.id);
    expect(status.latest.codex).toMatchObject({ ok: false, class: "auth" });
    expect(status).toMatchObject({ enabled: true, interval_seconds: 21600, timeout_seconds: 60, running: null });

    const readyz = await a.inject({ method: "GET", url: "/readyz" });
    expect(readyz.statusCode).toBe(200);
    const body = readyz.json<Record<string, any>>();
    expect(body.state).toBe("degraded");
    expect(body.reasons).toContain("the codex canary failed (auth): A credential is missing or was rejected (Tessera, or the agent's login).");
    expect(body.canary.backends.codex).toMatchObject({ ok: false, class: "auth" });
    // Not a job: the spawn window, which drives `down`, never saw it.
    expect(body.spawns).toMatchObject({ recent: 0, consecutive_failures: 0 });
    expect(store.size()).toBe(0);
  });

  it("a second POST while a run is going joins it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app: a } = await makeApp(async (req) => {
      await gate;
      return failedAuth(req);
    });
    const first = (await a.inject({ method: "POST", url: "/canary", payload: { backend: "codex" } })).json<{ id: string }>();
    const second = (await a.inject({ method: "POST", url: "/canary", payload: {} })).json<{ id: string; joined: boolean }>();
    expect(second).toMatchObject({ id: first.id, joined: true });
    release();
    await finished(a, first.id);
  });
});
