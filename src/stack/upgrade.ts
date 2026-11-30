import { CASTRA_TOKEN_ENV } from "../castra/config.js";
import { DOCKER_INSPECT_TIMEOUT_MS, runCommand, describeExecError, type CommandRunner } from "./exec.js";
import { MARCH_SERVICES, locateCompose, type MarchService } from "./services.js";
import { resolveCastraToken, type ResolvedToken } from "./up.js";
import { stackStatus, type ServiceBuild, type StackStatus, type StatusOptions } from "./status.js";

/**
 * `march upgrade` — recreate the running service containers so they adopt the
 * latest available `march-*` images, in dependency order. It is the "roll the
 * stack onto new images" counterpart to `march up` (which only starts what is
 * stopped and never recreates a running container).
 *
 * `march upgrade` **never builds** and never reads a Dockerfile, so it works
 * from a plain `npm i -g @balexda/march` with no source tree present. It
 * operates on the **locally available** images — the local image store, "the
 * local registry." Producing those images is a separate concern:
 *
 * - Developers with the source rebuild them with the npm `build:*-image`
 *   scripts (`npm run build:images`), then run `march upgrade` to roll the
 *   containers onto them — `npm run deploy:local` chains both.
 * - Releases publish the service images to GHCR (`ghcr.io/balexda/march-<svc>`)
 *   plus a `march-stack.json` release asset. `upgrade` pulling them itself (so
 *   an npm/brew install with no source needs no manual `docker pull`/`docker
 *   tag`) is what remains of issue #438; until that lands, `upgrade` rolls
 *   whatever images are already present locally.
 *
 * Each service is recreated with `docker compose up -d --force-recreate
 * --no-build`. `--force-recreate` replaces the container even when the compose
 * config is unchanged — which is what picks up a new `:latest` image — while
 * preserving named volumes (registries, Herald's event log, telemetry); only
 * the container is replaced, not its state. Services are walked in dependency
 * order (otel-lgtm → castra → … → legate) so a service comes back up after the
 * ones it depends on. `--service <name>` scopes the operation to a single
 * service.
 *
 * Best-effort and per-service: a recreate failure marks that service failed but
 * the remaining services still upgrade.
 *
 * With {@link StackUpgradeOptions.wait}, it then waits (up to a bound) for every
 * recreated service to be healthy and ready — the same per-service judgment
 * `march status` makes, including Hatchery's and Brood's `/readyz` — and
 * reports each one with the build it is now running. A service that is not
 * ready by the deadline fails the upgrade ({@link upgradeSucceeded}).
 */

export type UpgradeOutcome = "upgraded" | "failed";

export interface ServiceUpgradeResult {
  readonly service: string;
  readonly outcome: UpgradeOutcome;
  readonly detail?: string;
}

/** One recreated service's state once the wait ended. */
export interface ServiceReadinessResult {
  readonly service: string;
  /** Healthy, and its readiness (where it has one) is not `down`. */
  readonly ready: boolean;
  readonly readiness?: "ok" | "degraded" | "down";
  readonly build?: ServiceBuild;
  readonly issues: readonly string[];
}

export interface UpgradeWaitResult {
  /** How long the wait ran, in ms. */
  readonly waitedMs: number;
  readonly timeoutMs: number;
  readonly services: ServiceReadinessResult[];
}

export interface StackUpgradeResult {
  /** The shared token used for the recreate. Undefined when the upgrade was rejected before resolving one. */
  readonly token?: ResolvedToken;
  /**
   * Set when `--service` named a service that is not part of the stack: no
   * service was touched, no token was resolved, and `services` is empty.
   */
  readonly unknownService?: string;
  /**
   * Set when a single-service (`--service`) upgrade was refused because no
   * shared `CASTRA_API_TOKEN` already exists (env or persisted file): recreating
   * one container with a freshly minted token would desync it from its
   * still-running siblings. `services` is empty.
   */
  readonly partialUpgradeTokenError?: string;
  readonly services: ServiceUpgradeResult[];
  /** Set when the upgrade waited for readiness. */
  readonly wait?: UpgradeWaitResult;
}

/** Default readiness bound: long enough for the legate's first tick after a recreate. */
export const UPGRADE_WAIT_TIMEOUT_MS = 120_000;
/** How often the wait re-reads the stack. */
export const UPGRADE_WAIT_INTERVAL_MS = 2_000;

export interface UpgradeWaitOptions {
  /** Bound on the wait; 0 checks once without waiting. Default {@link UPGRADE_WAIT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  /** Injected stack reader (defaults to {@link stackStatus}). */
  readonly status?: (opts: StatusOptions) => Promise<StackStatus>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface StackUpgradeOptions {
  /** Restrict the upgrade to a single service (by {@link MarchService.name}). */
  readonly service?: string;
  /** Injected command runner (defaults to `docker` via `execFileSync`). */
  readonly run?: CommandRunner;
  /** Injected compose locator (defaults to {@link locateCompose}). */
  readonly locate?: (basename: string) => string | null;
  /** Injected token resolver (defaults to {@link resolveCastraToken}). */
  readonly resolveToken?: () => ResolvedToken;
  /** Base env for compose interpolation (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Wait for the recreated services to be ready (the CLI always does). Omitted: no wait. */
  readonly wait?: UpgradeWaitOptions;
}

/**
 * Recreate a service's container from the latest available image, preserving
 * named volumes. `--force-recreate` replaces the container even when the
 * compose config is unchanged, which is what picks up a new `:latest` image.
 * `--no-build` keeps the recreate honest: it must adopt an image that already
 * exists locally and fail loudly otherwise, never silently trigger compose's
 * own `build:` section (mirrors `march up`'s no-build guarantee).
 */
function recreateService(
  svc: MarchService,
  opts: {
    run: CommandRunner;
    locate: (basename: string) => string | null;
    env: NodeJS.ProcessEnv;
  },
): ServiceUpgradeResult {
  const composePath = opts.locate(svc.compose);
  if (!composePath) {
    return {
      service: svc.name,
      outcome: "failed",
      detail: `could not locate docker/${svc.compose}`,
    };
  }
  try {
    opts.run(
      "docker",
      ["compose", "-f", composePath, "up", "-d", "--force-recreate", "--no-build"],
      opts.env,
    );
    return { service: svc.name, outcome: "upgraded" };
  } catch (err) {
    return { service: svc.name, outcome: "failed", detail: describeExecError(err) };
  }
}

/** Recreate the March service stack onto the latest local images. See {@link StackUpgradeOptions}. */
export async function stackUpgrade(
  opts: StackUpgradeOptions = {},
): Promise<StackUpgradeResult> {
  const run = opts.run ?? runCommand;
  const locate = opts.locate ?? ((b: string) => locateCompose(b));

  // Validate `--service` before resolving the token so an unknown service never
  // generates/persists a fresh ~/.march/castra-token as a side effect.
  let targets: readonly MarchService[] = MARCH_SERVICES;
  if (opts.service) {
    const match = MARCH_SERVICES.find((s) => s.name === opts.service);
    if (!match) {
      return { unknownService: opts.service, services: [] };
    }
    targets = [match];
  }

  const token = (opts.resolveToken ?? (() => resolveCastraToken(opts.env)))();

  // A single-service recreate must reuse the token the rest of the stack is
  // already running with. A freshly *generated* token (no env value, no
  // persisted file) means there is no shared secret to reuse — recreating just
  // one container with a new token would desync it from its still-running
  // siblings (cross-service auth failures). Refuse rather than break the stack;
  // a full `march upgrade` rolls every container onto the new shared token at once.
  if (opts.service && token.source === "generated") {
    return {
      token,
      partialUpgradeTokenError:
        `Cannot upgrade only "${opts.service}" without an existing shared ${CASTRA_TOKEN_ENV}: ` +
        "recreating one container with a freshly generated token would desync it from the " +
        `rest of the stack. Set ${CASTRA_TOKEN_ENV} (or run \`march up\` once to persist a ` +
        "shared token), or run `march upgrade` without --service to roll the whole stack together.",
      services: [],
    };
  }

  // Inject the shared token so compose-file interpolation succeeds on recreate
  // (the service compose files declare CASTRA_API_TOKEN as required).
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    [CASTRA_TOKEN_ENV]: token.token,
  };

  const services: ServiceUpgradeResult[] = [];
  // Forward dependency order: otel-lgtm (network owner) first, legate last.
  for (const svc of targets) {
    services.push(recreateService(svc, { run, locate, env }));
  }

  if (!opts.wait) return { token, services };
  const recreated = services.filter((s) => s.outcome === "upgraded").map((s) => s.service);
  return { token, services, wait: await waitForReady(recreated, env, opts.wait) };
}

/**
 * Re-read the stack until every named service is ready or the bound runs out.
 * Always reads at least once, so a 0 bound is a single check.
 */
async function waitForReady(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: UpgradeWaitOptions,
): Promise<UpgradeWaitResult> {
  const timeoutMs = Math.max(0, opts.timeoutMs ?? UPGRADE_WAIT_TIMEOUT_MS);
  // Nothing was recreated (every recreate failed): there is nothing to wait for.
  if (names.length === 0) return { waitedMs: 0, timeoutMs, services: [] };
  const intervalMs = opts.intervalMs ?? UPGRADE_WAIT_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const read = opts.status ?? stackStatus;
  const start = now();
  let results: ServiceReadinessResult[] = [];
  for (;;) {
    // The default reader's docker inspections are synchronous, so no outer
    // timer can interrupt them: give each a share of what is left (two per
    // service), so one read cannot run far past the deadline when the daemon hangs.
    const remaining = Math.max(0, timeoutMs - (now() - start));
    const dockerTimeoutMs = Math.min(DOCKER_INSPECT_TIMEOUT_MS, Math.max(250, Math.floor(remaining / (2 * MARCH_SERVICES.length))));
    const status = await read({ env, dockerTimeoutMs, timeoutMs: Math.min(3_000, Math.max(500, remaining)) });
    results = names.map((name): ServiceReadinessResult => {
      const s = status.services.find((x) => x.service === name);
      if (!s) return { service: name, ready: false, issues: ["not reported by march status"] };
      return {
        service: name,
        ready: s.healthy,
        ...(s.readiness !== undefined ? { readiness: s.readiness } : {}),
        ...(s.build ? { build: s.build } : {}),
        issues: [...s.issues],
      };
    });
    if (results.every((r) => r.ready) || now() - start >= timeoutMs) break;
    await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - (now() - start))));
  }
  return { waitedMs: now() - start, timeoutMs, services: results };
}

/** True when every recreate succeeded and every waited-for service is ready. */
export function upgradeSucceeded(result: StackUpgradeResult): boolean {
  if (result.unknownService || result.partialUpgradeTokenError) return false;
  if (result.services.some((s) => s.outcome === "failed")) return false;
  return !result.wait || result.wait.services.every((s) => s.ready);
}

function describeBuild(build: ServiceBuild | undefined): string {
  if (!build) return "";
  const parts = [build.version ? `v${build.version}` : null, build.commit ? build.commit.slice(0, 8) : null].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** The per-service readiness lines `march upgrade` prints after the wait. */
export function formatUpgradeWait(wait: UpgradeWaitResult): string[] {
  const lines: string[] = [];
  for (const s of wait.services) {
    if (s.ready) {
      const degraded = s.readiness === "degraded";
      lines.push(`${degraded ? "!" : "✓"} ${s.service}: ${degraded ? "ready, degraded" : "ready"}${describeBuild(s.build)}`);
      if (degraded) for (const issue of s.issues) lines.push(`    ⚠ ${issue}`);
    } else {
      lines.push(`✗ ${s.service}: not ready after ${Math.round(wait.waitedMs / 1000)}s${describeBuild(s.build)}`);
      for (const issue of s.issues) lines.push(`    ⚠ ${issue}`);
    }
  }
  const notReady = wait.services.filter((s) => !s.ready).length;
  lines.push(notReady === 0
    ? `Stack: READY (${wait.services.length}/${wait.services.length} recreated services ready)`
    : `Stack: NOT READY (${notReady} of ${wait.services.length} recreated service(s) not ready within ${Math.round(wait.timeoutMs / 1000)}s)`);
  return lines;
}
