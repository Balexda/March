/**
 * @l2 @deterministic @ci
 *
 * Real Docker: what a spawn whose agent changes nothing reads back.
 *
 * Hatchery classifies a declined forge (`agent_declined`) from the worker's
 * exit code and its captured log, and the capture is the stdout of
 * `docker logs`. The scaffold once reported its no-op on stderr, so the
 * classifier never saw it. This dispatches through the production CLI against
 * a real daemon, with a real container and the real scaffold, and asserts on
 * what the capture returned. Nothing here is told what Docker does with a
 * container's two streams.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { listSpawnRecords } from "../brood/spawn-index.js";
import { spawnOutputPath } from "../brood/spawn-record.js";
import { NO_COMMIT_LINE } from "../hatchery/launch-failure.js";
import { workerExitFailure } from "../hatchery/launch-failure-evidence.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const AGENT_STDERR = "claude: nothing to change";
// A cold CI runner's daemon can take several seconds to answer, so allow a
// generous probe and keep the failure reason for the assertion message.
let dockerProbeError = "";
const dockerAvailable = (() => {
  try {
    execFileSync("docker", ["info", "--format", "{{.OSType}}"], { timeout: 60_000, stdio: "pipe" });
    return true;
  } catch (error) {
    dockerProbeError = error instanceof Error ? error.message : String(error);
    console.error(`docker probe failed: ${dockerProbeError}`);
    return false;
  }
})();

it.skipIf(!process.env.CI && !dockerAvailable)(
  "reads the scaffold's no-commit line back from a real container, so the exit is classified agent_declined",
  async () => {
    expect(dockerAvailable, `The declined dispatch fixture requires a running Docker daemon: ${dockerProbeError}`).toBe(true);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "march-declined-")));
    const daemon = path.basename(root).toLowerCase();
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const base = path.join(root, "base");
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: tmp,
      DOCKER_HOST: `unix://${root}/docker.sock`,
      ANTHROPIC_API_KEY: "cassette-unused",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const run = (command: string, args: string[], options: { env: NodeJS.ProcessEnv } = { env }, timeout = 10_000) =>
      execFileSync(command, args, { ...options, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: "pipe" }).trim();
    const docker = (...args: string[]) => run("docker", args);
    const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
    const outer = (args: string[], timeout?: number) => run("docker", args, { env: process.env }, timeout);
    let startingDaemon = false;

    try {
      for (const dir of [repo, home, tmp, base]) fs.mkdirSync(dir);
      git("init", "-q");
      fs.writeFileSync(path.join(repo, "seed.txt"), "snapshot\n");
      git("add", "seed.txt");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@march.local", "commit", "-qm", "seed");

      // A disposable daemon: the production CLI names its image and container
      // after the spawn id and builds on the backend's base image tag, none of
      // which may touch the host's.
      startingDaemon = true;
      outer([
        "run", "--detach", "--rm", "--privileged", "--name", daemon,
        "--label", `march.declined-fixture=${daemon}`, "--userns=host",
        "--mount", `type=bind,src=${root},dst=/fixture`,
        // Keep the image's entrypoint: it nests cgroup v2 controllers, without
        // which runc cannot start containers on cgroup v2 hosts.
        "--env", "DOCKER_TLS_CERTDIR=", "docker:28-dind",
        "dockerd", "--host=unix:///fixture/docker.sock", "--storage-driver=vfs",
      ], 90_000);
      await expect.poll(() => {
        try {
          outer(["exec", daemon, "chmod", "666", "/fixture/docker.sock"]);
          return docker("info", "--format", "{{.OSType}}");
        } catch {
          return "";
        }
      }, { timeout: 30_000, interval: 200 }).toBe("linux");

      fs.writeFileSync(path.join(base, "Dockerfile"), [
        "FROM alpine:3.22",
        "RUN apk add --no-cache git && addgroup march && adduser -D -G march march && mkdir -p /march/workspace && chown -R march:march /march",
        "COPY claude /usr/local/bin/claude",
      ].join("\n") + "\n");
      // The agent reads its task and declines: a result on stdout (no trailing
      // newline), a diagnostic on stderr, and no change to the tree.
      fs.writeFileSync(path.join(base, "claude"), `#!/bin/sh
set -eu
test "$(cat seed.txt)" = "snapshot"
echo '${AGENT_STDERR}' >&2
printf '{"result":"Slice 1 is blocked on SD-001. No commit was made."}'
`, { mode: 0o755 });
      run("docker", ["build", "-t", "march-spawn-claude:latest", base], { env }, 120_000);

      const dispatch = spawnSync(process.execPath, [
        cli, "spawn", "dispatch", "--backend", "claude-code", "--prompt", "forge slice 1",
      ], { cwd: repo, env, timeout: 120_000, killSignal: "SIGKILL", encoding: "utf8" });

      const records = listSpawnRecords({ homeDir: home, warn: () => {} });
      expect(records, dispatch.stderr).toHaveLength(1);
      const [record] = records;
      // A non-zero exit is recorded as a failed spawn, with the exit code kept.
      expect(record).toMatchObject({ status: "failed", exitCode: 3 });
      expect(dispatch.status).not.toBe(0);

      // What the production capture returned, and how Hatchery classifies it.
      const captured = fs.readFileSync(spawnOutputPath(record.id, home), "utf8");
      expect(captured.split("\n")).toContain(NO_COMMIT_LINE);
      expect(workerExitFailure({ exitCode: record.exitCode!, logs: captured })).toMatchObject({
        class: "agent_declined",
        retry: "until_input_changes",
      });
      expect(dispatch.stdout.trimEnd()).toBe(captured.trimEnd());

      // Why it has to be stdout: the daemon replays the container's stderr on
      // a separate stream, which the capture never returns.
      const logs = spawnSync("docker", ["logs", record.containerId!], { env, encoding: "utf8", timeout: 15_000 });
      expect(logs.stderr).toContain(AGENT_STDERR);
      expect(logs.stdout).toBe(captured);
      expect(captured).not.toContain(AGENT_STDERR);
    } finally {
      try {
        if (startingDaemon) {
          const owned = outer(["ps", "-aq", "--filter", `label=march.declined-fixture=${daemon}`]);
          if (owned) outer(["rm", "-f", "-v", ...owned.split("\n")], 30_000);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  },
  360_000,
);
