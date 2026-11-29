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
import { probeHostDocker, skipWithoutDocker, startDisposableDocker, writeWorkerImageContext, type DisposableDocker } from "../testing/disposable-docker.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const AGENT_STDERR = "claude: nothing to change";
const probe = probeHostDocker();

it.skipIf(skipWithoutDocker(probe))(
  "reads the scaffold's no-commit line back from a real container, so the exit is classified agent_declined",
  async () => {
    expect(probe.available, `The declined dispatch fixture requires a running Docker daemon: ${probe.error}`).toBe(true);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "march-declined-")));
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const base = path.join(root, "base");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: tmp,
      ANTHROPIC_API_KEY: "cassette-unused",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const run = (command: string, args: string[], options: { env: NodeJS.ProcessEnv } = { env }, timeout = 10_000) =>
      execFileSync(command, args, { ...options, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: "pipe" }).trim();
    const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
    let daemon: DisposableDocker | undefined;

    try {
      for (const dir of [repo, home, tmp, base]) fs.mkdirSync(dir);
      git("init", "-q");
      fs.writeFileSync(path.join(repo, "seed.txt"), "snapshot\n");
      git("add", "seed.txt");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@march.local", "commit", "-qm", "seed");

      // A disposable daemon: the production CLI names its image and container
      // after the spawn id and builds on the backend's base image tag, none of
      // which may touch the host's.
      daemon = await startDisposableDocker({ root, labelKey: "march.declined-fixture", env });
      Object.assign(env, daemon.clientEnv);

      // The agent reads its task and declines: a result on stdout (no trailing
      // newline), a diagnostic on stderr, and no change to the tree.
      writeWorkerImageContext(base, { claude: `#!/bin/sh
set -eu
test "$(cat seed.txt)" = "snapshot"
echo '${AGENT_STDERR}' >&2
printf '{"result":"Slice 1 is blocked on SD-001. No commit was made."}'
` });
      daemon.build("march-spawn-claude:latest", base);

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
        daemon?.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  },
  360_000,
);
