import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { CASTRA_TOKEN_ENV } from "../castra/config.js";
import { DOCKER_INSPECT_TIMEOUT_MS, imageExists } from "./exec.js";
import {
  MARCH_SERVICES,
  containerName,
  type MarchService,
} from "./services.js";
import { defaultTokenPath } from "./up.js";

/**
 * `march status` — stack health + reachability pre-flight.
 *
 * For each March service it reports three independent facts —
 * container state (running/stopped/absent), HTTP reachability on the loopback
 * port, and whether the shared `CASTRA_API_TOKEN` authenticates (where a route
 * is gated on it) — then surfaces the common misconfig classes: token drift, a
 * depended-on service that is down, and a missing locally-built image. The
 * stack is healthy only when every service is, so the command exits non-zero
 * when it is not (a pre-flight gate for automation).
 *
 * The command is read-only: it never starts, stops, or mutates anything — not
 * even the shared token (it reads the persisted token but, unlike `march up`,
 * never generates one).
 */

/** Container lifecycle state, as reported by `docker inspect`. */
export type ContainerState = "running" | "stopped" | "absent" | "unknown";

/** HTTP reachability on the loopback port. */
export type Reachability = "ok" | "unreachable" | "error";

/** Shared-token authentication state for a token-gated service. */
export type TokenState = "ok" | "drift" | "unknown" | "n/a";

export interface ServiceStatus {
  readonly service: string;
  readonly port: number;
  readonly container: ContainerState;
  readonly reachable: Reachability;
  /** HTTP status code from the health probe, when a response was received. */
  readonly httpStatus?: number;
  readonly token: TokenState;
  /** Readiness state, for services with a readiness endpoint that answered. */
  readonly readiness?: "ok" | "degraded" | "down";
  /** Present only for services with a locally-built image. */
  readonly imagePresent?: boolean;
  /** The build stamp the service's health endpoint reported, when it has one. */
  readonly build?: ServiceBuild;
  /** True when this service is up, reachable, and correctly token-wired. */
  readonly healthy: boolean;
  /**
   * Human-readable misconfig descriptions (empty when healthy). Not `readonly`:
   * the dependency pass in {@link stackStatus} appends to it after the per-service
   * status is built.
   */
  issues: string[];
}

/** The parts of a service's `/healthz` build stamp `status`/`upgrade` print. */
export interface ServiceBuild {
  readonly version: string | null;
  readonly commit: string | null;
  readonly built_at: string | null;
}

/** Read a `build` stamp off a health body; undefined when it has none. */
export function buildFromBody(body: unknown): ServiceBuild | undefined {
  const build = body && typeof body === "object" ? (body as { build?: unknown }).build : undefined;
  if (!build || typeof build !== "object") return undefined;
  const b = build as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return { version: str(b.version), commit: str(b.commit), built_at: str(b.built_at) };
}

export interface StackStatus {
  readonly services: ServiceStatus[];
  /** True only when every service is healthy. */
  readonly healthy: boolean;
}

/** Result of a single HTTP probe. */
export interface HttpProbeResult {
  /** True when an HTTP response was received (any status code). */
  readonly reachable: boolean;
  /** The HTTP status code, when a response came back. */
  readonly status?: number;
  /** The parsed JSON body, when the response carried one. */
  readonly body?: unknown;
}

export interface StatusOptions {
  /** Injected container-state probe (defaults to `docker inspect`). */
  readonly containerState?: (name: string) => ContainerState;
  /** Injected HTTP probe (defaults to {@link fetchProbe}). */
  readonly probeHttp?: (
    url: string,
    token?: string,
  ) => Promise<HttpProbeResult>;
  /** Injected image-presence check (defaults to {@link imageExists}). */
  readonly imagePresent?: (image: string) => boolean;
  /** Injected shared-token reader (defaults to {@link readSharedToken}). */
  readonly readToken?: () => string | null;
  /** Per-probe HTTP timeout in ms (default 3000). */
  readonly timeoutMs?: number;
  /** Bound on each default `docker inspect` / `docker image inspect` (default {@link DOCKER_INSPECT_TIMEOUT_MS}). */
  readonly dockerTimeoutMs?: number;
  /** Base env (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Read the shared `CASTRA_API_TOKEN` the way `march up` would, but WITHOUT the
 * generate-and-persist fallback: an operator-set env value wins, else the
 * previously persisted token is reused, else null (status is a read-only probe
 * and must not mint a token as a side effect).
 */
export function readSharedToken(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const fromEnv = env[CASTRA_TOKEN_ENV];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    const fromFile = fs.readFileSync(defaultTokenPath(), "utf-8");
    if (fromFile.trim()) return fromFile.trim();
  } catch {
    // No persisted token — treated as "not configured".
  }
  return null;
}

/**
 * Resolve the host port to probe for a service. Honors the service's
 * {@link MarchService.portEnv} override (e.g. `CASTRA_PORT`, which the castra
 * compose publishes) when it holds a valid positive integer; otherwise falls
 * back to the descriptor's default {@link MarchService.port}.
 */
export function resolveServicePort(
  svc: MarchService,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!svc.portEnv) return svc.port;
  const raw = env[svc.portEnv]?.trim();
  if (!raw) return svc.port;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : svc.port;
}

/** Default container-state probe via `docker inspect`. */
export function dockerContainerState(name: string, timeoutMs: number = DOCKER_INSPECT_TIMEOUT_MS): ContainerState {
  let out: string;
  try {
    out = execFileSync(
      "docker",
      ["inspect", "-f", "{{.State.Status}}", name],
      // Bounded: a hung daemon reads as "unknown" instead of blocking the command.
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" },
    ).trim();
  } catch (err) {
    const stderr = ((err as { stderr?: Buffer | string }).stderr ?? "")
      .toString()
      .toLowerCase();
    // A genuinely-absent container exits non-zero with "No such object". Any
    // other failure (docker binary missing, daemon down, permission denied)
    // means we could not determine the state — report "unknown" rather than
    // misreporting every service as absent.
    if (stderr.includes("no such object")) return "absent";
    return "unknown";
  }
  if (out === "running") return "running";
  if (out === "") return "unknown";
  // created / exited / paused / dead / restarting — all "not running".
  return "stopped";
}

/**
 * Default HTTP probe using global `fetch`. Returns `reachable: false` when the
 * connection fails or times out; otherwise reports the status code so callers
 * can distinguish a healthy 2xx from a 401/404.
 */
export async function fetchProbe(
  url: string,
  token: string | undefined,
  timeoutMs: number,
): Promise<HttpProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    let body: unknown;
    try {
      body = JSON.parse(await res.text());
    } catch {
      body = undefined;
    }
    return { reachable: true, status: res.status, ...(body !== undefined ? { body } : {}) };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Readiness from either body shape: a readyz `{ state, reasons }` (hatchery), or
 * Tessera's `/status` `providers[]`, which is ready only when the `github-app`
 * provider is `ok` (Tessera is the only GitHub credential source). Undefined
 * when the body is neither.
 */
export function readinessFromBody(
  body: unknown,
): { state: "ok" | "degraded" | "down"; reasons: string[] } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as { state?: unknown; reasons?: unknown; providers?: unknown };
  if (b.state === "ok" || b.state === "degraded" || b.state === "down") {
    const reasons = Array.isArray(b.reasons) ? b.reasons.filter((r): r is string => typeof r === "string") : [];
    return { state: b.state, reasons };
  }
  if (Array.isArray(b.providers)) {
    const app = b.providers.find((p) => (p as { provider?: unknown })?.provider === "github-app") as
      | { state?: unknown }
      | undefined;
    if (app?.state === "ok") return { state: "ok", reasons: [] };
    return {
      state: "down",
      reasons: [`cannot vend GitHub credentials: github-app provider ${app ? String(app.state) : "missing"}`],
    };
  }
  return undefined;
}

async function statusForService(
  svc: MarchService,
  deps: {
    probeHttp: (url: string, token?: string) => Promise<HttpProbeResult>;
    token: string | null;
  },
  // Container state + image presence are inspected synchronously up front (see
  // stackStatus) and passed in, so this function does ONLY async HTTP work —
  // keeping the concurrent probe phase free of event-loop-blocking sync calls.
  container: ContainerState,
  imagePresent: boolean | undefined,
  // Effective host port (honors any portEnv override), resolved by the caller.
  port: number,
): Promise<ServiceStatus> {
  const issues: string[] = [];

  if (container !== "running") {
    issues.push(
      container === "absent"
        ? "container is absent"
        : `container is ${container}`,
    );
  }

  if (imagePresent === false) {
    issues.push(`image ${svc.image} is not built`);
  }

  const health = await deps.probeHttp(
    `http://127.0.0.1:${port}${svc.healthPath}`,
  );
  let reachable: Reachability;
  if (!health.reachable) {
    reachable = "unreachable";
    issues.push(`not reachable on port ${port}`);
  } else if (health.status !== undefined && health.status >= 200 && health.status < 300) {
    reachable = "ok";
  } else {
    // The port answered, but not with a healthy 2xx from the service's health
    // endpoint. This catches a service that is up-but-erroring (5xx) AND the
    // case where an unrelated process has taken the port (e.g. a 404 from a
    // foreign server, or the container failing to publish its port) — both mean
    // the March service is not actually reachable where clients connect.
    reachable = "error";
    issues.push(
      `port ${port} answered HTTP ${health.status ?? "?"} on ${svc.healthPath} (not a healthy 2xx — wrong service or unhealthy)`,
    );
  }

  // Token wiring: only meaningful for a token-gated service that is reachable.
  let token: TokenState;
  if (!svc.tokenGatedPath) {
    token = "n/a";
  } else if (!deps.token) {
    token = "unknown";
    issues.push(
      `${CASTRA_TOKEN_ENV} not set and no persisted token — cannot verify auth`,
    );
  } else if (reachable !== "ok") {
    // Service is down/unhealthy; auth can't be probed yet.
    token = "unknown";
  } else {
    const gated = await deps.probeHttp(
      `http://127.0.0.1:${port}${svc.tokenGatedPath}`,
      deps.token,
    );
    if (!gated.reachable) {
      token = "unknown";
    } else if (gated.status === 401 || gated.status === 403) {
      token = "drift";
      issues.push(
        `${CASTRA_TOKEN_ENV} rejected (HTTP ${gated.status}) — token drift`,
      );
    } else if (gated.status !== undefined && gated.status < 500) {
      // 2xx/4xx-other means the bearer was accepted (the gate is upstream of
      // routing/validation), so the shared token authenticates.
      token = "ok";
    } else {
      token = "unknown";
    }
  }

  // Readiness: a live service that cannot do its job (e.g. hatchery with no
  // GitHub credential) is `down` — unhealthy; `degraded` is reported only.
  let readiness: "ok" | "degraded" | "down" | undefined;
  if (svc.readinessPath && reachable === "ok") {
    const ready = await deps.probeHttp(`http://127.0.0.1:${port}${svc.readinessPath}`);
    const parsed = readinessFromBody(ready.body);
    if (parsed) {
      readiness = parsed.state;
      for (const r of parsed.reasons) issues.push(`${parsed.state === "down" ? "not ready" : "degraded"}: ${r}`);
      if (parsed.state === "down" && parsed.reasons.length === 0) issues.push(`not ready (${svc.readinessPath} state=down)`);
    } else {
      // A configured readiness endpoint that times out, refuses, or answers
      // without a readable state cannot vouch for the service: down.
      readiness = "down";
      issues.push(
        ready.reachable && ready.status !== undefined
          ? `not ready (${svc.readinessPath} answered HTTP ${ready.status} without a readiness state)`
          : `not ready (${svc.readinessPath} not answering)`,
      );
    }
  }

  const build = reachable === "ok" ? buildFromBody(health.body) : undefined;

  const healthy =
    readiness !== "down" &&
    container === "running" &&
    reachable === "ok" &&
    (token === "ok" || token === "n/a") &&
    imagePresent !== false;

  return {
    service: svc.name,
    port,
    container,
    reachable,
    ...(health.status !== undefined ? { httpStatus: health.status } : {}),
    token,
    ...(readiness !== undefined ? { readiness } : {}),
    ...(imagePresent !== undefined ? { imagePresent } : {}),
    ...(build ? { build } : {}),
    healthy,
    issues,
  };
}

/** Probe the full stack. See {@link StatusOptions}. */
export async function stackStatus(
  opts: StatusOptions = {},
): Promise<StackStatus> {
  const env = opts.env ?? process.env;
  const dockerTimeoutMs = opts.dockerTimeoutMs ?? DOCKER_INSPECT_TIMEOUT_MS;
  const containerState = opts.containerState ?? ((name: string) => dockerContainerState(name, dockerTimeoutMs));
  const imagePresent = opts.imagePresent ?? ((image: string) => imageExists(image, dockerTimeoutMs));
  const timeoutMs = opts.timeoutMs ?? 3000;
  const probeHttp =
    opts.probeHttp ?? ((url, token) => fetchProbe(url, token, timeoutMs));
  const token = (opts.readToken ?? (() => readSharedToken(env)))();

  // Phase 1: inspect container + image state synchronously, up front. The
  // default probes shell out via `execFileSync` ("docker inspect"), which blocks
  // the event loop for a few hundred ms each. Doing them here — BEFORE arming any
  // HTTP probe — keeps that blocking out of the concurrent probe phase; otherwise
  // the sync calls interleaved between probes would delay the per-probe abort
  // timers past their deadline and spuriously fail the first services (the
  // event-loop-starvation bug found testing against the live stack).
  const inspected = MARCH_SERVICES.map((svc) => ({
    svc,
    container: containerState(containerName(svc.name)),
    imagePresent: svc.image ? imagePresent(svc.image) : undefined,
    port: resolveServicePort(svc, env),
  }));

  // Phase 2: probe every service over HTTP concurrently — independent loopback
  // checks with no synchronous work interleaved, so all abort timers are armed
  // in one tight burst.
  const services = await Promise.all(
    inspected.map((i) =>
      statusForService(
        i.svc,
        { probeHttp, token },
        i.container,
        i.imagePresent,
        i.port,
      ),
    ),
  );

  // Dependency pass: explain a degraded service by naming the unhealthy
  // dependency it relies on. This is informational — the dependency being
  // unhealthy already drags the overall stack to UNHEALTHY on its own.
  const byName = new Map(services.map((s) => [s.service, s]));
  for (const svc of MARCH_SERVICES) {
    if (!svc.dependsOn) continue;
    const status = byName.get(svc.name);
    if (!status) continue;
    for (const dep of svc.dependsOn) {
      const depStatus = byName.get(dep);
      if (depStatus && !depStatus.healthy) {
        status.issues.push(`depends on ${dep}, which is not healthy`);
      }
    }
  }

  return { services, healthy: services.every((s) => s.healthy) };
}

/** Render the stack status as a human-readable table. */
export function formatStatusTable(status: StackStatus): string {
  const lines: string[] = [];
  // Data rows prefix a 2-char status glyph ("✓ "/"✗ "), so the header's SERVICE
  // column is widened by 2 to keep the columns aligned.
  const header = `${"  SERVICE".padEnd(13)}${"CONTAINER".padEnd(10)}${"REACHABLE".padEnd(16)}TOKEN`;
  lines.push(header);
  for (const s of status.services) {
    const reach =
      s.reachable === "ok"
        ? `ok (:${s.port})`
        : s.reachable === "error"
          ? `error (:${s.port})`
          : "unreachable";
    const mark = !s.healthy ? "✗" : s.readiness === "degraded" ? "!" : "✓";
    lines.push(
      `${mark} ${s.service.padEnd(11)}${s.container.padEnd(10)}${reach.padEnd(16)}${s.token}`,
    );
    for (const issue of s.issues) {
      lines.push(`    ⚠ ${issue}`);
    }
  }
  const degraded = status.services.filter((s) => !s.healthy).length;
  lines.push("");
  lines.push(
    status.healthy
      ? `Stack: HEALTHY (${status.services.length}/${status.services.length} services up)`
      : `Stack: UNHEALTHY (${degraded} of ${status.services.length} service(s) degraded)`,
  );
  return lines.join("\n");
}
