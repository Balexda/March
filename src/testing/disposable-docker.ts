import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * A disposable Docker daemon for real-Docker tests (`docker:28-dind`, started on
 * the host daemon). Tests point `DOCKER_HOST` at its socket, so the production
 * code's name-based images, containers and rollback never touch the host's.
 *
 * The fixture `root` is bind-mounted into the daemon at the SAME absolute path
 * it has on the host. A bind mount a test's code asks the inner daemon for
 * (the codex backend mounts `$CODEX_HOME`) resolves in the daemon's own
 * filesystem, so any host path under `root` is valid there too.
 *
 * Everything this module runs against the HOST daemon is scoped to the one
 * container it started, found by its own label.
 */

/** Result of probing the host daemon once per file. */
export interface HostDockerProbe {
  readonly available: boolean;
  /** Why the probe failed, for the assertion message; empty when available. */
  readonly error: string;
}

/**
 * Probe the host daemon. A cold CI runner's daemon can take several seconds to
 * answer, so the probe is generous. The failure is also logged: some reporter
 * versions crash before printing assertion text.
 */
export function probeHostDocker(): HostDockerProbe {
  try {
    execFileSync("docker", ["info", "--format", "{{.OSType}}"], { timeout: 60_000, stdio: "pipe" });
    return { available: true, error: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`docker probe failed: ${message}`);
    return { available: false, error: message };
  }
}

/**
 * Skip when there is no daemon locally; in CI a missing daemon is a failure
 * (the test runs and its first assertion names the probe error).
 */
export function skipWithoutDocker(probe: HostDockerProbe): boolean {
  return !process.env.CI && !probe.available;
}

export interface DisposableDocker {
  /** The fixture root, mounted at the same path inside the daemon. */
  readonly root: string;
  /** `unix://<root>/docker.sock`. */
  readonly dockerHost: string;
  /** Client env for the disposable daemon: `DOCKER_HOST` plus an empty `DOCKER_CONFIG`. */
  readonly clientEnv: Readonly<Record<string, string>>;
  /** Run a `docker` command against the disposable daemon; returns trimmed stdout. */
  docker(args: readonly string[], timeoutMs?: number): string;
  /** `docker build -t <tag> <contextDir>` against the disposable daemon. */
  build(tag: string, contextDir: string): void;
  /** Remove the daemon (and its storage) by its own label. Idempotent. */
  close(): void;
}

export interface StartDisposableDockerOptions {
  /** Absolute, real (symlink-free) fixture root that this daemon owns. */
  readonly root: string;
  /** Label key put on the daemon container, e.g. `march.declined-fixture`. */
  readonly labelKey: string;
  /** Extra env for client calls (e.g. `PATH`); `DOCKER_HOST`/`DOCKER_CONFIG` win. */
  readonly env?: NodeJS.ProcessEnv;
}

function run(args: readonly string[], env: NodeJS.ProcessEnv, timeout = 10_000): string {
  return execFileSync("docker", args as string[], {
    env, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: "pipe",
  }).trim();
}

/**
 * Start a disposable daemon whose socket is `<root>/docker.sock`. The caller
 * must call `close()` in a `finally`; if start fails part-way, it cleans up
 * before rethrowing.
 */
export async function startDisposableDocker(options: StartDisposableDockerOptions): Promise<DisposableDocker> {
  const { root, labelKey } = options;
  const name = path.basename(root).toLowerCase();
  const label = `${labelKey}=${name}`;
  const dockerHost = `unix://${root}/docker.sock`;
  const dockerConfig = path.join(root, ".docker-client");
  fs.mkdirSync(dockerConfig, { recursive: true });
  const clientEnv = { DOCKER_HOST: dockerHost, DOCKER_CONFIG: dockerConfig };
  const env: NodeJS.ProcessEnv = { ...(options.env ?? { PATH: process.env.PATH }), ...clientEnv };
  // The host daemon's client env, captured now: a test later points
  // process.env's DOCKER_HOST at THIS daemon, and cleanup must never follow it.
  const hostEnv: NodeJS.ProcessEnv = { ...process.env };
  const outer = (args: readonly string[], timeout?: number) => run(args, hostEnv, timeout);
  let closed = false;
  const close = () => {
    if (closed) return;
    const owned = outer(["ps", "-aq", "--filter", `label=${label}`]);
    if (owned) outer(["rm", "-f", "-v", ...owned.split("\n")], 30_000);
    // Only once removal succeeded, so a failed close can be retried.
    closed = true;
  };

  try {
    outer([
      "run", "--detach", "--rm", "--privileged", "--name", name,
      "--label", label, "--userns=host",
      // The image's `dind` script mounts a fresh tmpfs over /tmp unless /tmp is
      // already a mount point, which would hide a fixture root under /tmp.
      // Give it its own /tmp (with the options the script asks for) first.
      "--tmpfs", "/tmp:rw,exec,dev,mode=1777",
      "--mount", `type=bind,src=${root},dst=${root}`,
      // Keep the image's entrypoint: it nests cgroup v2 controllers, without
      // which runc cannot start containers on cgroup v2 hosts.
      "--env", "DOCKER_TLS_CERTDIR=", "docker:28-dind",
      "dockerd", `--host=${dockerHost}`, "--storage-driver=vfs",
    ], 90_000);
    // A plain wait (not `expect.poll`) so this also runs from `beforeAll`.
    const deadline = Date.now() + 30_000;
    let lastError = "";
    for (;;) {
      try {
        outer(["exec", name, "chmod", "666", `${root}/docker.sock`]);
        if (run(["info", "--format", "{{.OSType}}"], env) === "linux") break;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() > deadline) throw new Error(`disposable docker daemon did not answer within 30s: ${lastError}`);
      await delay(200);
    }
  } catch (error) {
    try {
      close();
    } catch {
      // Keep the start failure.
    }
    throw error;
  }

  return {
    root,
    dockerHost,
    clientEnv,
    docker: (args, timeoutMs) => run(args, env, timeoutMs),
    build: (tag, contextDir) => {
      run(["build", "-t", tag, contextDir], env, 180_000);
    },
    close,
  };
}

/**
 * Write a minimal worker base image context: `alpine:3.22` with git and a
 * `march` user (busybox supplies the scaffold's `setsid` and `base64`), plus
 * each stand-in agent CLI as an executable on PATH.
 */
export function writeWorkerImageContext(dir: string, agents: Readonly<Record<string, string>>): void {
  fs.mkdirSync(dir, { recursive: true });
  const names = Object.keys(agents);
  fs.writeFileSync(path.join(dir, "Dockerfile"), [
    "FROM alpine:3.22",
    "RUN apk add --no-cache git && addgroup march && adduser -D -G march march && mkdir -p /march/workspace && chown -R march:march /march",
    ...names.map((agent) => `COPY ${agent} /usr/local/bin/${agent}`),
  ].join("\n") + "\n");
  for (const agent of names) fs.writeFileSync(path.join(dir, agent), agents[agent]!, { mode: 0o755 });
}
