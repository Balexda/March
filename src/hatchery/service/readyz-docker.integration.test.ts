/**
 * @l2 @deterministic @ci
 *
 * Real Docker: Hatchery's `/readyz` asks the daemon and lists the spawn images.
 *
 * The Fastify service and its default Docker probe (`docker version` +
 * `docker image ls`) run for real against a disposable daemon; Castra and the
 * Tessera grant are injected, since they are not what this file proves. Three
 * states of the host: the daemon answers but the dispatch backend's image is
 * not built, the image is built, and the daemon is gone. Each scenario builds
 * a fresh service so the probe's short cache never carries an answer over.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "./server.js";
import { JobStore } from "./jobs.js";
import { createParkedInventoryCache } from "../parked.js";
import { DockerDaemonProbe } from "../../shared/docker-daemon.js";
import { probeHostDocker, skipWithoutDocker, startDisposableDocker, type DisposableDocker } from "../../testing/disposable-docker.js";

const probe = probeHostDocker();
const silent = {
  info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, silent: () => {},
  level: "silent", child() { return this; },
} as never;

describe.skipIf(skipWithoutDocker(probe))("Hatchery /readyz against a real Docker daemon", () => {
  let root: string;
  let daemon: DisposableDocker | undefined;
  let env: NodeJS.ProcessEnv;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    expect(probe.available, `The readyz fixture requires a running Docker daemon: ${probe.error}`).toBe(true);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "march-readyz-")));
    const codexHome = path.join(root, "codex-home");
    fs.mkdirSync(codexHome);
    daemon = await startDisposableDocker({ root, labelKey: "march.readyz-fixture" });
    // The daemon's client env, the dispatch backend's credential, and no claude key.
    env = { PATH: process.env.PATH, ...daemon.clientEnv, CODEX_HOME: codexHome };
  }, 120_000);

  afterAll(async () => {
    while (apps.length) await apps.pop()!.close();
    daemon?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function readyz(): Promise<{ status: number; body: Record<string, any> }> {
    const { app } = await buildServer({
      store: new JobStore({ executor: async () => { throw new Error("no spawns in this file"); } }),
      logger: silent,
      parked: createParkedInventoryCache({ homeDir: root }),
      readiness: { env, castra: async () => true, github: async () => ({ ok: true, source: "tessera", reason: null }) },
    });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: "/readyz" });
    return { status: res.statusCode, body: res.json() };
  }

  it("is down, naming the image to build, while the dispatch backend's image is not built", async () => {
    const { status, body } = await readyz();
    expect(status).toBe(503);
    expect(body).toMatchObject({
      state: "down", docker: true, daemon: { ok: true, error: null },
      backends: { codex: { dispatch: true, image: { name: "march-spawn-codex:latest", present: false }, credential: { present: true } } },
    });
    expect(body.daemon.server_version).toMatch(/^28\./);
    expect(body.reasons).toEqual([expect.stringContaining("npm run build:spawn-codex-image")]);
  });

  it("is ok once the image is built; other backends and toolchain layers are reported, not gating", async () => {
    // A scratch image needs no pull: only its tag matters to the check.
    const ctx = path.join(root, "image");
    fs.mkdirSync(ctx);
    fs.writeFileSync(path.join(ctx, "marker"), "readyz\n");
    fs.writeFileSync(path.join(ctx, "Dockerfile"), "FROM scratch\nCOPY marker /marker\n");
    daemon!.build("march-spawn-codex:latest", ctx);

    const { status, body } = await readyz();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      state: "ok", reasons: [],
      backends: {
        codex: { ready: true, image: { present: true }, toolchain_images: { jvm: { name: "march-spawn-codex-jvm:latest", present: false } } },
        "claude-code": { ready: false, dispatch: false, image: { present: false }, credential: { present: false, missing: ["ANTHROPIC_API_KEY"] } },
      },
    });
  });

  it("is down, saying the daemon is unreachable, once the daemon is gone", async () => {
    daemon!.close();
    const { status, body } = await readyz();
    expect(status).toBe(503);
    expect(body).toMatchObject({
      state: "down", docker: false, daemon: { ok: false, server_version: null, error: "unreachable" },
      backends: { codex: { image: { present: null } } },
    });
    expect(body.reasons[0]).toContain("Docker daemon is not reachable");
    // Brood's /readyz shares this probe.
    expect((await new DockerDaemonProbe({ env }).check()).daemon).toEqual({ ok: false, server_version: null, error: "unreachable" });
  });
});
