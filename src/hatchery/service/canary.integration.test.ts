/**
 * @l2 @deterministic @ci
 *
 * Real Docker: Hatchery's canary spawn (`POST /canary`) from request to result.
 *
 * Everything on the path is real except the agent CLI: the Fastify service, the
 * worker thread (it reloads `dist/cli.js`), git, the production scaffold, the
 * snapshot image build, `docker create`/`cp`/`start`/`wait`/`logs`, the
 * worker result and patch file read from the stopped container, the
 * agent-failure scan and the ending's class, all against a
 * disposable Docker daemon. The worker image is `alpine` with a scripted agent
 * standing in for `codex` and `claude`. Assertions are on what `GET /canary`,
 * `/readyz`, the daemon and the filesystem say afterwards.
 *
 * No Castra, Brood or Tessera is configured: a canary needs none of them, and
 * must not create a Steward session, branch, worktree or spawn record.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "./server.js";
import { CanaryRunner, type CanaryStatus } from "./canary-runner.js";
import type { CanaryResult } from "../canary.js";
import {
  probeHostDocker,
  skipWithoutDocker,
  startDisposableDocker,
  writeWorkerImageContext,
  type DisposableDocker,
} from "../../testing/disposable-docker.js";

const CLI_PATH = resolve(import.meta.dirname, "../../../dist/cli.js");
/**
 * Recorded codex output from a live spawn whose login had expired (codex exits
 * 0 when its turn fails). Replayed verbatim by the stand-in agent, never typed.
 */
const RECORDED_EXPIRED_LOGIN = fs.readFileSync(resolve(
  import.meta.dirname,
  "../../templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/20260603-39888a/spawn-output.log",
), "utf-8").trimEnd();

/** Does the canary's task: append the line the prompt names to the file it names, and commit. */
const DOING_AGENT = `#!/bin/sh
set -eu
agent=$(basename "$0")
if [ "$agent" = claude ]; then prompt=$2; else prompt=$(cat); fi
line=$(printf '%s\\n' "$prompt" | grep '^march-canary: ')
printf '%s\\n' "$line" >> CANARY.md
git add CANARY.md
git commit -qm "canary line"
echo "fake-agent: appended the canary line"
`;

/** Replays the recorded expired-login output and exits 0, as codex does. */
const EXPIRED_LOGIN_AGENT = `#!/bin/sh
cat >/dev/null || true
cat <<'RECORDED'
${RECORDED_EXPIRED_LOGIN}
RECORDED
`;

const silentLogger = {
  info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, silent: () => {},
  level: "silent", child() { return this; },
} as never;

const probe = probeHostDocker();

describe.skipIf(skipWithoutDocker(probe))("hatchery canary spawn against a real Docker daemon", () => {
  let root: string;
  let daemon: DisposableDocker | undefined;

  beforeAll(async () => {
    expect(probe.available, `The real-Docker canary lane requires a running Docker daemon: ${probe.error}`).toBe(true);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "march-canary-lane-")));
    daemon = await startDisposableDocker({ root, labelKey: "march.canary-lane-fixture" });
    const doing = path.join(root, "doing-image");
    writeWorkerImageContext(doing, { codex: DOING_AGENT, claude: DOING_AGENT });
    daemon.build("lane-agent:doing", doing);
    const expired = path.join(root, "expired-image");
    writeWorkerImageContext(expired, { codex: EXPIRED_LOGIN_AGENT, claude: EXPIRED_LOGIN_AGENT });
    daemon.build("lane-agent:expired", expired);
  }, 300_000);

  afterAll(() => {
    try {
      daemon?.close();
    } finally {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  const MANAGED_KEYS = [
    "PATH", "HOME", "TMPDIR", "CODEX_HOME", "ANTHROPIC_API_KEY", "DOCKER_HOST", "DOCKER_CONFIG", "MARCH_OTEL",
    "MARCH_HATCHERY_WORKER_ENTRY", "MARCH_BROOD_URL", "CASTRA_URL", "CASTRA_API_TOKEN", "MARCH_HERALD_URL",
    "MARCH_TESSERA_URL", "MARCH_TESSERA_CLIENT_KEY", "MARCH_TESSERA_CLIENT_KEY_FILE", "GH_TOKEN", "GITHUB_TOKEN",
  ] as const;
  let saved: Record<string, string | undefined>;
  let caseDir: string;
  let home: string;
  let tmp: string;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    saved = {};
    for (const key of MANAGED_KEYS) saved[key] = process.env[key];
    caseDir = fs.mkdtempSync(path.join(root, "case-"));
    home = path.join(caseDir, "home");
    tmp = path.join(caseDir, "tmp");
    fs.mkdirSync(home);
    fs.mkdirSync(tmp);
    const codexHome = path.join(home, "codex-home");
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, "auth.json"), "{}\n");
    // Mutate (never reassign) process.env: the worker thread copies it.
    process.env.PATH = [path.dirname(process.execPath), saved.PATH ?? ""].join(path.delimiter);
    process.env.HOME = home;
    process.env.TMPDIR = tmp;
    process.env.CODEX_HOME = codexHome;
    process.env.ANTHROPIC_API_KEY = "cassette-unused";
    Object.assign(process.env, daemon!.clientEnv);
    process.env.MARCH_OTEL = "0";
    process.env.MARCH_HATCHERY_WORKER_ENTRY = CLI_PATH;
    for (const key of ["MARCH_BROOD_URL", "CASTRA_URL", "CASTRA_API_TOKEN", "MARCH_HERALD_URL", "MARCH_TESSERA_URL",
      "MARCH_TESSERA_CLIENT_KEY", "MARCH_TESSERA_CLIENT_KEY_FILE", "GH_TOKEN", "GITHUB_TOKEN"]) {
      delete process.env[key];
    }
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      for (const key of MANAGED_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(caseDir, { recursive: true, force: true });
    }
  });

  /** Point both backends' base images at one stand-in agent image. */
  function useAgent(tag: "lane-agent:doing" | "lane-agent:expired", backends: readonly string[] = ["codex", "claude"]): void {
    for (const b of backends) daemon!.docker(["tag", tag, `march-spawn-${b}:latest`]);
  }

  async function startService(): Promise<FastifyInstance> {
    const canary = new CanaryRunner({ intervalSeconds: 0, timeoutSeconds: 120 });
    app = (await buildServer({ logger: silentLogger, canary })).app;
    return app;
  }

  async function runCanary(a: FastifyInstance, payload: Record<string, unknown> = {}): Promise<CanaryResult[]> {
    const res = await a.inject({ method: "POST", url: "/canary", payload });
    expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json<{ id: string }>();
    for (let i = 0; i < 2400; i++) {
      const status = (await a.inject({ method: "GET", url: "/canary" })).json<CanaryStatus>();
      if (status.last_run?.id === id) return status.last_run.results;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("canary run did not finish in time");
  }

  /** Nothing left anywhere: container, image, repository, spawn record, worktree or session. */
  function expectNothingLeft(): void {
    expect(daemon!.docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").filter((n) => n.startsWith("march-spawn-canary-"))).toEqual([]);
    expect(daemon!.docker(["images", "--format", "{{.Repository}}"]).split("\n").filter((n) => n.startsWith("march-spawn-canary-"))).toEqual([]);
    // Only the scratch the worker's own build context used, which it removes too.
    expect(fs.readdirSync(tmp)).toEqual([]);
    // No spawn record, artifact log, parked manifest or anything else under ~/.march.
    expect(fs.existsSync(path.join(home, ".march"))).toBe(false);
  }

  it("passes for each backend with a credential when the agent does the task, and leaves nothing behind", async () => {
    useAgent("lane-agent:doing");
    const a = await startService();
    const results = await runCanary(a);
    expect(results.map((r) => [r.backend, r.ok, r.class])).toEqual([["codex", true, null], ["claude-code", true, null]]);
    expect(results[0]).toMatchObject({ exitCode: 0, stage: null, detail: null });
    expectNothingLeft();

    const readyz = (await a.inject({ method: "GET", url: "/readyz" })).json<Record<string, any>>();
    expect(readyz.canary.backends.codex).toMatchObject({ ok: true, class: null });
    expect(readyz.canary.backends.codex.last_success_at).toBeTruthy();
    // The canary is not a job: the spawn window never saw it.
    expect(readyz.spawns).toMatchObject({ recent: 0 });
  }, 600_000);

  it("auth: the agent's recorded expired-login output, and /readyz names the class", async () => {
    useAgent("lane-agent:expired");
    const a = await startService();
    const [result] = await runCanary(a, { backend: "codex" });
    expect(result).toMatchObject({ backend: "codex", ok: false, class: "auth", stage: "container_run" });
    // The fixed text for the class, not the agent's output.
    expect(result!.reason).toBe("A credential is missing or was rejected (Tessera, or the agent's login).");
    expectNothingLeft();
    const readyz = (await a.inject({ method: "GET", url: "/readyz" })).json<Record<string, any>>();
    expect(readyz.reasons).toContain(`the codex canary failed (auth): ${result!.reason}`);
  }, 600_000);

  it("docker_error: the base image is missing; reported at image_build, and nothing is left behind", async () => {
    useAgent("lane-agent:doing");
    daemon!.docker(["rmi", "march-spawn-codex:latest"]);
    const a = await startService();
    const [result] = await runCanary(a, { backend: "codex" });
    expect(result).toMatchObject({ backend: "codex", ok: false, class: "docker_error", stage: "image_build", exitCode: null });
    expect(result!.reason).toBe("Docker could not build or run the worker container.");
    expectNothingLeft();
  }, 600_000);

  it("extraction_rejected: an agent that commits something else does not pass", async () => {
    // Commits a change, but not the one the canary asked for.
    const silent = path.join(caseDir, "silent-image");
    const SILENT = `#!/bin/sh\ncat >/dev/null || true\nprintf 'other\\n' > other.txt\ngit add other.txt\ngit commit -qm other\n`;
    writeWorkerImageContext(silent, { codex: SILENT });
    daemon!.build("march-spawn-codex:latest", silent);
    const a = await startService();
    const [result] = await runCanary(a, { backend: "codex" });
    expect(result).toMatchObject({ ok: false, class: "extraction_rejected", detail: "canary_line_missing", exitCode: 0 });
    expectNothingLeft();
  }, 600_000);
});
