import { randomUUID } from "node:crypto";
import {
  getBackend,
  LEGATE_DISPATCH_BACKEND,
  listBackends,
  missingCredentialMounts,
  missingRequiredEnvVars,
} from "../../spawn/backends.js";
import { recordHatcheryCanary, registerHatcheryCanarySource } from "../../observability/hatchery-metrics.js";
import { CANARY_DEFAULT_TIMEOUT_MS, type CanaryResult } from "../canary.js";
import { runCanaryInWorker } from "./spawn-runner.js";
import type { CanaryWorkerRequest } from "./types.js";

/**
 * Hatchery's canary scheduler: runs {@link runCanarySpawn} per backend, on
 * demand (`POST /canary`), on a timer, and after `march upgrade` (which asks
 * for one). Never two at once: a request while one runs joins it when that run
 * covers every backend asked for, and otherwise runs right after it. A canary is
 * not a job: it is not in the job store, the spawn window, the dispatch metrics
 * or the active-spawns gauge, and it holds no Steward session, so it never
 * takes a spawn slot from real work or hides a real failure streak.
 */

/** Seconds between timer canaries; `0` turns the timer off. */
export const CANARY_INTERVAL_ENV = "MARCH_HATCHERY_CANARY_INTERVAL_SECONDS";
/** End-to-end bound on one backend's canary, in seconds. */
export const CANARY_TIMEOUT_ENV = "MARCH_HATCHERY_CANARY_TIMEOUT_SECONDS";
/** Default interval: every 6 hours. */
export const CANARY_DEFAULT_INTERVAL_SECONDS = 6 * 60 * 60;
/** The first timer canary waits this long after boot (an upgrade asks for one sooner). */
export const CANARY_STARTUP_DELAY_MS = 5 * 60 * 1000;
/** How often the timer checks whether a canary is due. */
export const CANARY_TICK_MS = 60 * 1000;

export type CanaryTrigger = "demand" | "timer";

export interface CanaryRun {
  readonly id: string;
  readonly trigger: CanaryTrigger;
  readonly backends: readonly string[];
  readonly startedAt: string;
  finishedAt?: string;
  readonly results: CanaryResult[];
}

/** `GET /canary`. */
export interface CanaryStatus {
  /** The timer is on. */
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly timeout_seconds: number;
  readonly running: CanaryRun | null;
  readonly last_run: CanaryRun | null;
  /** The latest result per backend, from any run. */
  readonly latest: Readonly<Record<string, CanaryResult>>;
  /** When each backend last passed. */
  readonly last_success_at: Readonly<Record<string, string>>;
  /** When this Hatchery started, so a reader can tell "no canary yet" from "none for too long". */
  readonly booted_at: string;
}

export type CanaryExecutor = (request: CanaryWorkerRequest) => Promise<CanaryResult>;

function secondsFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Backends whose agent credential is present, so a canary can call the agent; the dispatch backend first. */
export function canaryBackends(env: NodeJS.ProcessEnv = process.env): string[] {
  const names = [LEGATE_DISPATCH_BACKEND, ...listBackends().filter((n) => n !== LEGATE_DISPATCH_BACKEND)];
  return names.filter((name) => {
    const backend = getBackend(name)!;
    return missingRequiredEnvVars(backend, env).length === 0 && missingCredentialMounts(backend, env).length === 0;
  });
}

export interface CanaryRunnerOptions {
  readonly executor?: CanaryExecutor;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Override the env-derived interval (seconds; 0 = off). */
  readonly intervalSeconds?: number;
  /** Override the env-derived per-backend timeout (seconds). */
  readonly timeoutSeconds?: number;
}

export class CanaryRunner {
  readonly intervalSeconds: number;
  readonly timeoutSeconds: number;
  private readonly executor: CanaryExecutor;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly bootedAt: number;
  private running: { run: CanaryRun; done: Promise<CanaryRun> } | undefined;
  private lastRun: CanaryRun | undefined;
  /** When the last run that covered the timer's backends started: the timer counts from here. */
  private lastScheduledAt: number | undefined;
  private readonly latest = new Map<string, CanaryResult>();
  private readonly lastSuccess = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: CanaryRunnerOptions = {}) {
    this.env = options.env ?? process.env;
    this.executor = options.executor ?? runCanaryInWorker;
    this.now = options.now ?? Date.now;
    this.bootedAt = this.now();
    this.intervalSeconds = options.intervalSeconds ?? secondsFromEnv(this.env, CANARY_INTERVAL_ENV, CANARY_DEFAULT_INTERVAL_SECONDS);
    this.timeoutSeconds = options.timeoutSeconds ?? secondsFromEnv(this.env, CANARY_TIMEOUT_ENV, CANARY_DEFAULT_TIMEOUT_MS / 1000);
    registerHatcheryCanarySource(() => ({
      lastSuccess: Object.fromEntries(this.lastSuccess),
      expected: this.timerBackends(),
      countingSince: this.bootedAt,
      intervalSeconds: this.intervalSeconds,
    }));
  }

  /**
   * Start a canary run, or join the one already running when it covers every
   * backend asked for. A request for a backend the running run does not cover
   * runs right after it (still never two at once), so its result is for the
   * backends it asked for. `backends` defaults to every backend with a
   * credential, else the dispatch backend (whose canary then reports the
   * missing credential).
   */
  start(trigger: CanaryTrigger, backends?: readonly string[]): { run: CanaryRun; done: Promise<CanaryRun>; joined: boolean } {
    const defaults = this.timerBackends();
    const requested = backends && backends.length > 0 ? [...backends] : defaults;
    const current = this.running;
    if (current && requested.every((b) => current.run.backends.includes(b))) return { ...current, joined: true };
    const run: CanaryRun = {
      id: randomUUID(),
      trigger,
      backends: requested,
      startedAt: new Date(this.now()).toISOString(),
      results: [],
    };
    // A demand run for some backends must not postpone the timer's run of the others.
    if (trigger === "timer" || defaults.every((b) => requested.includes(b))) this.lastScheduledAt = this.now();
    const done = current
      ? current.done.catch(() => undefined).then(() => this.execute(run))
      : this.execute(run);
    // Callers may not await it (the timer, `POST /canary`).
    done.catch(() => undefined);
    this.running = { run, done };
    return { run, done, joined: false };
  }

  /** The backends a run without a backend list (the timer's) covers. */
  private timerBackends(): string[] {
    const credentialed = canaryBackends(this.env);
    return credentialed.length > 0 ? credentialed : [LEGATE_DISPATCH_BACKEND];
  }

  private async execute(run: CanaryRun): Promise<CanaryRun> {
    try {
      // One backend at a time: never two canaries at once.
      for (const backend of run.backends) {
        const result = await this.executor({ backend, timeoutMs: this.timeoutSeconds * 1000 });
        run.results.push(result);
        this.latest.set(backend, result);
        if (result.ok) this.lastSuccess.set(backend, Date.parse(result.finishedAt));
        recordHatcheryCanary({ backend, failureClass: result.class });
      }
    } finally {
      run.finishedAt = new Date(this.now()).toISOString();
      this.lastRun = run;
      if (this.running?.run === run) this.running = undefined;
    }
    return run;
  }

  /** True when the timer should start a canary now. */
  due(): boolean {
    if (this.intervalSeconds <= 0 || this.running) return false;
    const at = this.now();
    if (this.lastScheduledAt === undefined) return at - this.bootedAt >= CANARY_STARTUP_DELAY_MS;
    return at - this.lastScheduledAt >= this.intervalSeconds * 1000;
  }

  /** Start the timer (no-op when the interval is 0). Unref'd: it never keeps the process alive. */
  startTimer(tickMs: number = CANARY_TICK_MS): void {
    if (this.timer || this.intervalSeconds <= 0) return;
    this.timer = setInterval(() => {
      if (this.due()) void this.start("timer").done;
    }, tickMs);
    this.timer.unref?.();
  }

  stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  status(): CanaryStatus {
    return {
      enabled: this.intervalSeconds > 0,
      interval_seconds: this.intervalSeconds,
      timeout_seconds: this.timeoutSeconds,
      running: this.running?.run ?? null,
      last_run: this.lastRun ?? null,
      latest: Object.fromEntries(this.latest),
      last_success_at: Object.fromEntries([...this.lastSuccess].map(([b, at]) => [b, new Date(at).toISOString()])),
      booted_at: new Date(this.bootedAt).toISOString(),
    };
  }
}
