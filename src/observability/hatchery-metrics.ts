import type {
  Attributes,
  Counter,
  Histogram,
  Meter,
  UpDownCounter,
} from "@opentelemetry/api";
import { getActiveOtel } from "./otel.js";
import { REQUEST_LATENCY_BUCKETS_SECONDS } from "./histogram-buckets.js";
import { PARKED_WORKTREE_STATES, type ParkedInventory } from "../hatchery/parked.js";

/** Outcome label for an HTTP request: 2xx/3xx is success, else error. */
export type RequestOutcome = "success" | "error";

/** A 2xx/3xx status is a success; everything else is an error. */
export function outcomeFromStatus(statusCode: number): RequestOutcome {
  return statusCode >= 200 && statusCode < 400 ? "success" : "error";
}

/**
 * Outcome label for a spawn DISPATCH job. Distinct from {@link RequestOutcome}:
 * a `POST /spawns` returns 202 (an HTTP success) and the job runs
 * asynchronously, so its eventual success/failure never shows up in the HTTP
 * request metric. This is the signal that surfaces a dispatch that threw.
 * Aligned with `march_spawn_runs_total` ("success"/"failure").
 */
export type DispatchOutcome = "success" | "failure";

export interface RecordHatcheryDispatchInput {
  readonly backend: string;
  readonly taskType: string;
  /** Deployment profile; `"unknown"` for ad-hoc dispatches with none. */
  readonly profile: string;
  readonly outcome: DispatchOutcome;
  /** Bounded failure code (e.g. `tessera:unconfigured`), `"none"` on success. */
  readonly reason?: string;
}

export interface RecordHatcheryRequestInput {
  /** Route TEMPLATE (e.g. "/spawns/:id"), never the concrete path — keeps cardinality bounded. */
  readonly route: string;
  readonly method: string;
  readonly outcome: RequestOutcome;
  readonly durationSeconds: number;
}

const HEARTBEAT_INTERVAL_MS = 15000;

// OTel expects each instrument created once and reused. Cache keyed by Meter so
// a fresh initOtel (e.g. between tests) transparently rebuilds against the new
// provider rather than reusing stale handles — mirrors spawn-metrics.ts.
let cachedMeter: Meter | undefined;
let requestsCounter: Counter | undefined;
let requestDuration: Histogram | undefined;
let activeSpawns: UpDownCounter | undefined;
let heartbeatCounter: Counter | undefined;
let dispatchesCounter: Counter | undefined;
let canaryCounter: Counter | undefined;

interface HatcheryInstruments {
  requests: Counter;
  duration: Histogram;
  active: UpDownCounter;
  heartbeat: Counter;
  dispatches: Counter;
  canary: Counter;
}

function hatcheryInstruments(meter: Meter): HatcheryInstruments {
  if (meter !== cachedMeter) {
    cachedMeter = meter;
    requestsCounter = meter.createCounter("march.hatchery.requests", {
      description: "Count of hatchery HTTP requests by route, method and outcome",
      unit: "1",
    });
    requestDuration = meter.createHistogram("march.hatchery.request.duration", {
      description: "Hatchery HTTP request wall-clock duration",
      unit: "s",
      advice: { explicitBucketBoundaries: REQUEST_LATENCY_BUCKETS_SECONDS },
    });
    activeSpawns = meter.createUpDownCounter("march.hatchery.active_spawns", {
      description: "Spawn jobs currently executing in the hatchery service",
      unit: "1",
    });
    heartbeatCounter = meter.createCounter("march.hatchery.heartbeat", {
      description: "Liveness heartbeat ticks emitted by the hatchery service",
      unit: "1",
    });
    dispatchesCounter = meter.createCounter("march.hatchery.dispatches", {
      description:
        "Count of spawn dispatch jobs by outcome (the async job's success/failure, not the 202 HTTP response)",
      unit: "1",
    });
    // The canary is not a dispatch: it has its own counter so it never moves
    // the dispatch metrics or hides a real failure streak.
    canaryCounter = meter.createCounter("march.hatchery.canary.runs", {
      description: "Canary spawns by backend, outcome (success|failure) and failure_class (none on success)",
      unit: "1",
    });
    // No `unit`, so the Prometheus name stays exactly
    // `march_hatchery_canary_last_success_timestamp_seconds`.
    meter
      .createObservableGauge("march.hatchery.canary.last_success_timestamp_seconds", {
        description: "Unix time of the last passing canary spawn, per backend (absent until one passes)",
      })
      .addCallback((result) => {
        const sample = sampleCanary();
        for (const [backend, at] of Object.entries(sample?.lastSuccess ?? {})) {
          result.observe(at / 1000, { backend });
        }
      });
    // The fallback the stale alert uses for a backend that has never passed:
    // without it, one backend's passes would hide another that never passes.
    meter
      .createObservableGauge("march.hatchery.canary.expected_since_timestamp_seconds", {
        description: "Unix time the canary started counting for each backend the timer runs (Hatchery's start)",
      })
      .addCallback((result) => {
        const sample = sampleCanary();
        for (const backend of sample?.expected ?? []) {
          result.observe(sample!.countingSince / 1000, { backend });
        }
      });
    meter
      .createObservableGauge("march.hatchery.canary.interval_seconds", {
        description: "Configured canary interval (0 = the timer is off)",
      })
      .addCallback((result) => {
        const sample = sampleCanary();
        if (sample) result.observe(sample.intervalSeconds);
      });
    // Uptime as an observable gauge — registered once per meter alongside the
    // other instruments so a fresh provider re-attaches the callback.
    meter
      .createObservableGauge("march.hatchery.uptime", {
        description: "Hatchery service process uptime",
        unit: "s",
      })
      .addCallback((result) => result.observe(process.uptime()));
    // Readiness gauges (2026-11-22 spawn-credential outage). No `unit`: a
    // `unit: "1"` gauge gets a `_ratio` suffix from the Prometheus bridge, and
    // the dashboards query exactly `march_hatchery_ready{check}` and
    // `march_hatchery_spawn_consecutive_failures`.
    meter
      .createObservableGauge("march.hatchery.ready", {
        description:
          "1 when the readiness check passes, else 0 (check=docker|castra|github; check=spawn_image|agent_credential carry backend)",
      })
      .addCallback((result) => {
        const sample = sampleReadiness();
        if (!sample) return;
        for (const check of ["docker", "castra", "github"] as const) {
          const v = sample.checks[check];
          if (v !== undefined) result.observe(v ? 1 : 0, { check });
        }
        // Per backend (a fixed set of two), never per image tag.
        for (const [backend, b] of Object.entries(sample.backends ?? {})) {
          if (b.spawnImage !== undefined) result.observe(b.spawnImage ? 1 : 0, { check: "spawn_image", backend });
          result.observe(b.agentCredential ? 1 : 0, { check: "agent_credential", backend });
        }
      });
    meter
      .createObservableGauge("march.hatchery.spawn.consecutive_failures", {
        description: "Consecutive failed spawn jobs since the last success (resets on success)",
      })
      .addCallback((result) => {
        const sample = sampleReadiness();
        if (sample) result.observe(sample.consecutiveFailures);
      });
    // Parked failed spawns by profile and kept-worktree state:
    // `worktree="dirty"` counts parks holding uncommitted worker patches. Both
    // labels are bounded (profiles are few; states are a fixed set).
    meter
      .createObservableGauge("march.hatchery.parked_spawns", {
        description: "Parked failed spawns by profile and kept-worktree state (missing|clean|dirty|foreign|unknown)",
      })
      .addCallback((result) => {
        const inventory = sampleParked();
        if (!inventory) return;
        for (const [profile, summary] of Object.entries(inventory.profiles)) {
          for (const worktree of PARKED_WORKTREE_STATES) result.observe(summary[worktree], { profile, worktree });
        }
      });
  }
  return {
    requests: requestsCounter!,
    duration: requestDuration!,
    active: activeSpawns!,
    heartbeat: heartbeatCounter!,
    dispatches: dispatchesCounter!,
    canary: canaryCounter!,
  };
}

/** What the readiness gauges observe. A check left undefined is not yet known
 *  (e.g. castra before the first `/readyz`) and is not emitted. */
export interface HatcheryReadinessSample {
  readonly checks: { readonly docker?: boolean; readonly castra?: boolean; readonly github?: boolean };
  /** Per-backend presence checks; `spawnImage` is omitted while the daemon cannot be asked. */
  readonly backends?: Readonly<Record<string, { readonly spawnImage?: boolean; readonly agentCredential: boolean }>>;
  readonly consecutiveFailures: number;
}

let readinessSource: (() => HatcheryReadinessSample) | undefined;

function sampleReadiness(): HatcheryReadinessSample | undefined {
  try {
    return readinessSource?.();
  } catch {
    return undefined; // telemetry must never throw into the SDK collect loop
  }
}

/**
 * Register the callback the readiness gauges read at collect time
 * (`march_hatchery_ready{check}`, `march_hatchery_spawn_consecutive_failures`).
 * Registering also creates the instruments when telemetry is on. No-op
 * otherwise.
 */
export function registerHatcheryReadinessSource(source: () => HatcheryReadinessSample): void {
  readinessSource = source;
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter());
}

let parkedSource: (() => ParkedInventory | undefined) | undefined;

function sampleParked(): ParkedInventory | undefined {
  try {
    return parkedSource?.();
  } catch {
    return undefined; // telemetry must never throw into the SDK collect loop
  }
}

/**
 * Register the callback the parked gauge reads at collect time
 * (`march_hatchery_parked_spawns{profile,worktree}`). No-op when telemetry is off.
 */
export function registerHatcheryParkedSource(source: () => ParkedInventory | undefined): void {
  parkedSource = source;
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter());
}

/**
 * What the canary gauges observe: the last success per backend (epoch ms), the
 * backends the timer runs, when counting started for them (epoch ms) and the
 * timer interval.
 */
export interface HatcheryCanarySample {
  readonly lastSuccess: Readonly<Record<string, number>>;
  readonly expected: readonly string[];
  readonly countingSince: number;
  readonly intervalSeconds: number;
}

let canarySource: (() => HatcheryCanarySample) | undefined;

function sampleCanary(): HatcheryCanarySample | undefined {
  try {
    return canarySource?.();
  } catch {
    return undefined; // telemetry must never throw into the SDK collect loop
  }
}

/** Register the callback the canary gauges read at collect time. No-op when telemetry is off. */
export function registerHatcheryCanarySource(source: () => HatcheryCanarySample): void {
  canarySource = source;
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter());
}

/** Count one finished canary. Labels are bounded: two backends, two outcomes, the failure-class vocabulary. */
export function recordHatcheryCanary(input: { readonly backend: string; readonly failureClass: string | null }): void {
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter()).canary.add(1, {
    backend: input.backend,
    outcome: input.failureClass === null ? "success" : "failure",
    failure_class: input.failureClass ?? "none",
  });
}

/** Record one HTTP request: count + duration tagged by route/method/outcome. No-op when disabled. */
export function recordHatcheryRequest(input: RecordHatcheryRequestInput): void {
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  const { requests, duration } = hatcheryInstruments(otel.getMeter());
  const attributes: Attributes = {
    route: input.route,
    method: input.method,
    outcome: input.outcome,
  };
  requests.add(1, attributes);
  duration.record(input.durationSeconds, attributes);
}

/**
 * Record one spawn dispatch job reaching a terminal state, tagged by
 * backend/task_type/profile/outcome. This is what makes async dispatch failures
 * observable — the HTTP request metric only sees the 202. No-op when disabled.
 * Ids stay out of labels to keep cardinality bounded (per-spawn detail is in
 * traces), mirroring spawn-metrics.
 */
export function recordHatcheryDispatch(input: RecordHatcheryDispatchInput): void {
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  const { dispatches } = hatcheryInstruments(otel.getMeter());
  dispatches.add(1, {
    backend: input.backend,
    task_type: input.taskType,
    profile: input.profile,
    outcome: input.outcome,
    reason: input.reason ?? "none",
  });
}

/** Bump the active-spawns gauge when a job starts. No-op when disabled. */
export function incActiveSpawns(): void {
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter()).active.add(1);
}

/** Drop the active-spawns gauge when a job reaches a terminal state. No-op when disabled. */
export function decActiveSpawns(): void {
  const otel = getActiveOtel();
  if (!otel.enabled) return;
  hatcheryInstruments(otel.getMeter()).active.add(-1);
}

/**
 * Start the periodic liveness heartbeat (and register the uptime gauge).
 * Returns a stop function. No-op (returns a no-op stopper) when telemetry is
 * disabled. The interval is unref'd so it never keeps the process alive.
 */
export function startHeartbeat(intervalMs: number = HEARTBEAT_INTERVAL_MS): () => void {
  const otel = getActiveOtel();
  if (!otel.enabled) return () => {};
  const { heartbeat } = hatcheryInstruments(otel.getMeter());
  heartbeat.add(1); // tick immediately so liveness is visible before the first interval
  const timer = setInterval(() => heartbeat.add(1), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
