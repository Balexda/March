import { execFile } from "node:child_process";

/**
 * Ask the Docker DAEMON, not the PATH. A `docker` binary on PATH says nothing
 * about whether the daemon behind `DOCKER_HOST` (or the mounted socket)
 * answers, which is what a spawn (Hatchery) or a teardown (Brood) needs. Every
 * call is async with a hard timeout, so a service's `/readyz` never blocks its
 * event loop or hangs, and the answer is cached for a few seconds because the
 * legate polls `/readyz` every tick.
 */

/** Why the daemon did not answer: a bounded code (never the raw stderr). */
export type DockerDaemonError = "no_binary" | "timeout" | "unreachable" | "error";

export interface DockerDaemonCheck {
  readonly ok: boolean;
  /** The daemon's server version, when it answered. */
  readonly server_version: string | null;
  readonly error: DockerDaemonError | null;
}

export interface DockerProbeResult {
  readonly daemon: DockerDaemonCheck;
  /** `repository:tag` of every local image; null when not listed or the daemon did not answer. */
  readonly images: ReadonlySet<string> | null;
}

/** One `docker` CLI call: resolves stdout, rejects with the execFile error. */
export type DockerRunner = (args: readonly string[], options: { readonly timeoutMs: number; readonly env: NodeJS.ProcessEnv }) => Promise<string>;

/** How long a daemon answer is reused. */
export const DOCKER_PROBE_TTL_MS = 5_000;
/**
 * Per-call timeout. Short: the legate gives a whole `/readyz` 2 s, and the
 * daemon and image calls run in parallel with the Castra and Tessera probes.
 */
export const DOCKER_PROBE_TIMEOUT_MS = 1_500;

export const defaultDockerRunner: DockerRunner = (args, { timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    execFile("docker", args as string[], { timeout: timeoutMs, killSignal: "SIGKILL", env, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });

/** Map an execFile failure to a bounded code. */
export function classifyDockerError(error: unknown): DockerDaemonError {
  const e = error as { code?: unknown; killed?: boolean; signal?: unknown; stderr?: unknown } | null;
  if (e?.code === "ENOENT") return "no_binary";
  if (e?.killed || e?.signal === "SIGKILL") return "timeout";
  const stderr = typeof e?.stderr === "string" ? e.stderr : "";
  if (/cannot connect|connection refused|no such file|is the docker daemon running|error during connect|permission denied/i.test(stderr)) {
    return "unreachable";
  }
  return typeof e?.code === "number" ? "unreachable" : "error";
}

/** The operator-facing sentence for a daemon failure. */
export function dockerDaemonReason(error: DockerDaemonError | null): string {
  switch (error) {
    case "no_binary":
      return "the docker CLI is not installed in this container";
    case "timeout":
      return `the Docker daemon did not answer within ${DOCKER_PROBE_TIMEOUT_MS} ms`;
    case "unreachable":
      return "the Docker daemon is not reachable (check the /var/run/docker.sock mount and that dockerd is running)";
    default:
      return "the Docker daemon check failed";
  }
}

export interface DockerProbeOptions {
  readonly run?: DockerRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** Also list local images (one `docker image ls`, in parallel with the daemon call). */
  readonly listImages?: boolean;
}

/**
 * Cached, single-flight daemon probe shared by Hatchery's and Brood's
 * `/readyz`. `docker version` proves the daemon answers; with `listImages`,
 * `docker image ls` runs alongside it so one probe costs one round trip.
 */
export class DockerDaemonProbe {
  private readonly run: DockerRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly listImages: boolean;
  private cached?: { at: number; result: DockerProbeResult };
  private inflight?: Promise<DockerProbeResult>;
  private last?: DockerProbeResult;

  constructor(options: DockerProbeOptions = {}) {
    this.run = options.run ?? defaultDockerRunner;
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? DOCKER_PROBE_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? DOCKER_PROBE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.listImages = options.listImages ?? false;
  }

  /** The most recent result (undefined before the first check). */
  get latest(): DockerProbeResult | undefined {
    return this.last;
  }

  async check(): Promise<DockerProbeResult> {
    const at = this.now();
    if (this.cached && at - this.cached.at < this.ttlMs) return this.cached.result;
    this.inflight ??= this.compute().finally(() => {
      this.inflight = undefined;
    });
    const result = await this.inflight;
    this.cached = { at: this.now(), result };
    this.last = result;
    return result;
  }

  private async compute(): Promise<DockerProbeResult> {
    const opts = { timeoutMs: this.timeoutMs, env: this.env };
    const [version, images] = await Promise.allSettled([
      this.run(["version", "--format", "{{.Server.Version}}"], opts),
      this.listImages ? this.run(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], opts) : Promise.resolve(""),
    ]);
    if (version.status === "rejected") {
      return { daemon: { ok: false, server_version: null, error: classifyDockerError(version.reason) }, images: null };
    }
    const serverVersion = /^[\w.+-]{1,64}$/.test(version.value) ? version.value : null;
    const list = this.listImages && images.status === "fulfilled"
      ? new Set(images.value.split("\n").map((l) => l.trim()).filter((l) => l && !l.includes("<none>")))
      : null;
    return { daemon: { ok: true, server_version: serverVersion, error: null }, images: list };
  }
}
