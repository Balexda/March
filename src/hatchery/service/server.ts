import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
} from "fastify";
import { createHatcheryLogger } from "../../observability/logger.js";
import { getActiveOtel } from "../../observability/otel.js";
import { startHeartbeat } from "../../observability/hatchery-metrics.js";
import { registerSpawnWithBrood } from "./brood-registration.js";
import { JobStore, type JobStoreOptions } from "./jobs.js";
import { registerRoutes, type ReadinessProbes } from "./routes.js";
import { createParkedInventoryCache, type ParkedInventoryCache } from "../parked.js";
import { CanaryRunner } from "./canary-runner.js";

export interface BuildServerOptions {
  /** Provide a pre-built store (e.g. with a fake executor) for tests. */
  readonly store?: JobStore;
  readonly jobStoreOptions?: Omit<JobStoreOptions, "logger">;
  readonly logger?: FastifyBaseLogger;
  /** Override the `/readyz` probes (tests). */
  readonly readiness?: ReadinessProbes;
  /** Override the parked-spawn inventory (tests). */
  readonly parked?: ParkedInventoryCache;
  /** Override the canary runner (tests). */
  readonly canary?: CanaryRunner;
}

export interface HatcheryServer {
  readonly app: FastifyInstance;
  readonly store: JobStore;
  readonly parked: ParkedInventoryCache;
  readonly canary: CanaryRunner;
}

/** Build the Fastify app + job store. Testable in-process via `app.inject()`. */
export async function buildServer(
  options: BuildServerOptions = {},
): Promise<HatcheryServer> {
  const logger = options.logger ?? createHatcheryLogger();
  const store =
    options.store ??
    new JobStore({
      // Default: register completed spawns with Brood (no-op unless
      // MARCH_BROOD_URL is set). Overridable via jobStoreOptions.
      onSucceeded: (result, request) => registerSpawnWithBrood(result, request),
      ...options.jobStoreOptions,
      logger,
    });
  const app = Fastify({ loggerInstance: logger });
  const parked = options.parked ?? createParkedInventoryCache();
  const canary = options.canary ?? new CanaryRunner();
  await registerRoutes(app, { store, readiness: options.readiness, parked, canary });
  return { app, store, parked, canary };
}

/** How often the service re-reads the parked-spawn inventory for the gauge. */
const PARKED_REFRESH_MS = 5 * 60 * 1000;

export interface StartServerOptions {
  readonly port?: number;
  readonly host?: string;
}

/**
 * Boot the hatchery service and resolve only when it shuts down. This is the
 * `march hatchery serve` container entrypoint. OTel is initialized by the CLI's
 * runCli wrapper; this owns the graceful flush on SIGTERM/SIGINT.
 */
export async function startServer(options: StartServerOptions = {}): Promise<void> {
  const port =
    options.port ?? Number(process.env.MARCH_HATCHERY_PORT?.trim() || "8080");
  const host = options.host ?? "0.0.0.0";

  const { app, store, parked, canary } = await buildServer();
  store.startReaper();
  // Off when MARCH_HATCHERY_CANARY_INTERVAL_SECONDS=0.
  canary.startTimer();
  const stopHeartbeat = startHeartbeat();
  // Keep the parked gauge current without a request: read once at boot, then
  // every few minutes (git status per kept worktree, a few at a time).
  const refreshParked = () => {
    parked.refresh().catch((err) => app.log.warn({ err }, "parked spawn inventory failed"));
  };
  refreshParked();
  const parkedTimer = setInterval(refreshParked, PARKED_REFRESH_MS);
  parkedTimer.unref?.();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "hatchery service shutting down");
    stopHeartbeat();
    clearInterval(parkedTimer);
    canary.stopTimer();
    store.stopReaper();
    try {
      await app.close();
    } catch {
      // best-effort
    }
    try {
      await getActiveOtel().shutdown();
    } catch {
      // telemetry must never fail shutdown
    }
  };

  // Register the completion signal BEFORE listening / installing signal
  // handlers: a SIGTERM that races `app.listen()` could otherwise call
  // `app.close()` before the onClose hook exists, leaving startServer hung.
  const closed = new Promise<void>((resolve) => {
    app.addHook("onClose", async () => {
      resolve();
    });
  });

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ port, host });
  app.log.info({ port, host }, "hatchery service listening");

  await closed;
}
