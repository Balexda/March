import { createHash } from "node:crypto";
import { TesseraClient, TesseraClientError } from "../../tessera/client.js";
import { resolveTesseraConfig } from "../../tessera/config.js";
import { dockerDaemonReason, type DockerDaemonCheck } from "../../shared/docker-daemon.js";
import {
  missingCredentialMounts,
  missingRequiredEnvVars,
  type SpawnBackend,
} from "../../spawn/backends.js";
import { resolveToolchainImage, type ResolvedToolchain } from "../../spawn/toolchain.js";

/**
 * Hatchery READINESS (`GET /readyz`) — "can this service do its job right now",
 * distinct from `/healthz` liveness. The 2026-11-22 incident: every spawn failed
 * `tessera:unconfigured` for 5h while `/healthz` (and `/readyz`, which only
 * checked docker + castra) stayed green. Readiness now also covers the GitHub
 * app/read credential spawns need (#628 base pinning) and a rolling window of
 * recent spawn outcomes, so a stack that cannot spawn reports `down`.
 *
 * Docker is the daemon answering (not a binary on PATH), and each backend
 * reports whether its spawn image is built and its agent credential is present
 * (the same presence checks the spawn itself runs). Only the backend the legate
 * dispatches (`LEGATE_DISPATCH_BACKEND`) can make Hatchery `down`; the
 * others are reported in `backends` without changing the state. Presence is not
 * validity: an expired login still reads as present here.
 */

export type ReadinessState = "ok" | "degraded" | "down";
export type GitHubCredentialSource = "tessera" | "fallback" | "none";

export interface GitHubCredentialCheck {
  readonly ok: boolean;
  readonly source: GitHubCredentialSource;
  /** Why no credential is available (`tessera:unconfigured`, `tessera:unreachable`,
   *  `tessera:provider_<state>`, `tessera:unauthorized`, `tessera:policy_denied`,
   *  `tessera:invalid_response`, or {@link FALLBACK_UNSUPPORTED_REASON}), else null. */
  readonly reason: string | null;
}

export interface SpawnWindowSnapshot {
  readonly recent: number;
  readonly failed: number;
  readonly consecutive_failures: number;
  readonly last_error: string | null;
  readonly last_error_at: string | null;
  readonly last_success_at: string | null;
}

/** Toolchain layers checked per backend, besides the base (`node`) image. */
export const TOOLCHAIN_VARIANTS: readonly Exclude<ResolvedToolchain, "node">[] = ["jvm"];

export interface BackendReadiness {
  /** Image built and credential present. */
  readonly ready: boolean;
  /** True for the backend the legate dispatches; only that one gates `state`. */
  readonly dispatch: boolean;
  /** The backend's base image; `present` is null when the daemon could not be asked. */
  readonly image: { readonly name: string; readonly present: boolean | null };
  /** Toolchain layer images (`jvm` → `march-spawn-codex-jvm:latest`). Reported, never gating:
   *  which toolchain a profile's repo needs is decided per spawn. */
  readonly toolchain_images: Readonly<Record<string, { readonly name: string; readonly present: boolean | null }>>;
  /** Presence only: names of the missing env vars / credential mounts, never a value. */
  readonly credential: { readonly present: boolean; readonly missing: readonly string[] };
  /** Operator sentences, each with its fix; empty when ready. */
  readonly problems: readonly string[];
}

/** One backend's canary, as `/readyz` reports it. */
export interface CanaryBackendReadiness {
  readonly ok: boolean;
  readonly class: string | null;
  readonly reason: string;
  readonly finished_at: string;
  readonly last_success_at: string | null;
}

/** The canary part of `/readyz`. */
export interface CanaryReadiness {
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly running: boolean;
  readonly backends: Readonly<Record<string, CanaryBackendReadiness>>;
}

/** What {@link deriveCanaryReadiness} reads: the canary runner's status. */
export interface CanaryReadinessInput {
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly running: unknown;
  readonly latest: Readonly<Record<string, { readonly ok: boolean; readonly class: string | null; readonly reason: string; readonly finishedAt: string }>>;
  readonly last_success_at: Readonly<Record<string, string>>;
  readonly booted_at: string;
}

/** A canary is stale once its last pass is older than this many intervals. */
export const CANARY_STALE_INTERVALS = 2;

function hours(ms: number): string {
  const h = ms / 3_600_000;
  return h >= 1 ? `${Math.round(h)}h` : `${Math.max(1, Math.round(ms / 60_000))}m`;
}

/**
 * The canary's effect on readiness. Only the dispatch backend's canary counts,
 * and it can make Hatchery `degraded`, never `down`: a failed canary, or none
 * passing for {@link CANARY_STALE_INTERVALS} intervals. It is never `down`
 * because a canary that is itself wrong (a flaky turn, a rate limit on its one
 * call) would then stop every dispatch; the real outcomes already make Hatchery
 * `down` through the spawn window, and the daemon, image and credential checks
 * make it `down` before any spawn runs. Pure.
 */
export function deriveCanaryReadiness(
  input: CanaryReadinessInput,
  opts: { readonly dispatchBackend: string; readonly now: number },
): { readonly canary: CanaryReadiness; readonly degraded: boolean; readonly reasons: string[] } {
  const backends: Record<string, CanaryBackendReadiness> = {};
  for (const [name, r] of Object.entries(input.latest)) {
    backends[name] = {
      ok: r.ok, class: r.class, reason: r.reason, finished_at: r.finishedAt,
      last_success_at: input.last_success_at[name] ?? null,
    };
  }
  const canary: CanaryReadiness = {
    enabled: input.enabled,
    interval_seconds: input.interval_seconds,
    running: !!input.running,
    backends,
  };
  const reasons: string[] = [];
  const b = opts.dispatchBackend;
  const latest = input.latest[b];
  if (latest && !latest.ok) {
    reasons.push(`the ${b} canary failed (${latest.class ?? "other"}): ${latest.reason}`);
  } else if (input.enabled && input.interval_seconds > 0) {
    const staleMs = CANARY_STALE_INTERVALS * input.interval_seconds * 1000;
    const success = input.last_success_at[b] ? Date.parse(input.last_success_at[b]!) : undefined;
    const since = success ?? Date.parse(input.booted_at);
    if (opts.now - since > staleMs) {
      reasons.push(success === undefined
        ? `no ${b} canary has passed since Hatchery started ${hours(opts.now - since)} ago`
        : `the ${b} canary has not passed in ${hours(opts.now - since)}`);
    }
  }
  return { canary, degraded: reasons.length > 0, reasons };
}

export interface HatcheryReadiness {
  readonly ready: boolean;
  readonly state: ReadinessState;
  /** The Docker daemon answered. */
  readonly docker: boolean;
  readonly daemon: DockerDaemonCheck;
  readonly castra: boolean;
  readonly github: GitHubCredentialCheck;
  readonly spawns: SpawnWindowSnapshot;
  /** The backend the legate dispatches. */
  readonly dispatch_backend: string;
  readonly backends: Readonly<Record<string, BackendReadiness>>;
  /** The canary spawn's latest results; absent when no canary runner is wired. */
  readonly canary?: CanaryReadiness;
  readonly reasons: string[];
}

/** Rolling window size: the last N finished spawn jobs. */
export const SPAWN_WINDOW_SIZE = 20;
/** Consecutive spawn failures at which readiness is `degraded`. */
export const DEGRADED_CONSECUTIVE_FAILURES = 2;
/** Consecutive spawn failures at which readiness is `down`. */
export const DOWN_CONSECUTIVE_FAILURES = 5;

/** Reason when only the ambient-token migration fallback is configured. */
export const FALLBACK_UNSUPPORTED_REASON =
  "using ambient GH_TOKEN instead of Tessera (fallback is not a supported credential path)";

/** How long a Tessera `/status` answer is reused (readyz is polled every tick). */
export const TESSERA_STATUS_TTL_MS = 5_000;
/** Tessera `/status` probe timeout — short, so `/readyz` never hangs. */
export const TESSERA_STATUS_TIMEOUT_MS = 1_500;

export interface GitHubCredentialCheckerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Can a spawn get a GitHub app/read credential? Tessera is the ONLY supported
 * source: `ok` requires Tessera to be configured (URL + client key), reachable,
 * its `github-app` provider to report `ok`, AND Hatchery's own key to be
 * accepted with an app grant of read (or write) access — checked with the
 * authenticated `GET /v1/client`, which mints nothing. The ambient-token
 * fallback is reported (`source: "fallback"`) but is NOT ok — the stack is down
 * without Tessera. Both probes time out quickly and the answer is cached for a
 * few seconds, so `/readyz` stays cheap and never hangs.
 */
export class GitHubCredentialChecker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private cached?: { key: string; at: number; result: GitHubCredentialCheck };
  private last?: GitHubCredentialCheck;

  constructor(options: GitHubCredentialCheckerOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.ttlMs = options.ttlMs ?? TESSERA_STATUS_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? TESSERA_STATUS_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** The most recent result, for the readiness gauge (undefined before the first check). */
  get latest(): GitHubCredentialCheck | undefined {
    return this.last;
  }

  async check(): Promise<GitHubCredentialCheck> {
    const result = await this.compute();
    this.last = result;
    return result;
  }

  private async compute(): Promise<GitHubCredentialCheck> {
    const config = resolveTesseraConfig({ env: this.env });
    if (!config) {
      const fallback = this.env.MARCH_TESSERA_GH_TOKEN_FALLBACK === "1"
        && [this.env.GH_TOKEN, this.env.GITHUB_TOKEN].some((v) => v?.trim() && !/[\r\n]/.test(v));
      return fallback
        ? { ok: false, source: "fallback", reason: FALLBACK_UNSUPPORTED_REASON }
        : { ok: false, source: "none", reason: "tessera:unconfigured" };
    }
    const at = this.now();
    // Keyed on the key's digest too, so a rotated or revoked key is re-checked at once.
    const key = `${config.baseUrl}\n${createHash("sha256").update(config.clientKey).digest("hex")}`;
    if (this.cached && this.cached.key === key && at - this.cached.at < this.ttlMs) return this.cached.result;
    const [provider, access] = await Promise.all([this.probe(config.baseUrl), this.probeAccess(config)]);
    const result = provider.ok ? access : provider;
    this.cached = { key, at, result };
    return result;
  }

  /** Hatchery's own key and policy: accepted, with an app grant that can read. Fails closed. */
  private async probeAccess(config: { baseUrl: string; clientKey: string }): Promise<GitHubCredentialCheck> {
    try {
      const info = await new TesseraClient({ baseUrl: config.baseUrl, clientKey: config.clientKey, env: {}, fetchImpl: this.fetchImpl })
        .client({ timeoutMs: this.timeoutMs });
      const canRead = info.grants.some((g) => g.identity === "app" && (g.access === "read" || g.access === "write") && g.repos.length > 0);
      return canRead ? { ok: true, source: "tessera", reason: null } : { ok: false, source: "tessera", reason: "tessera:policy_denied" };
    } catch (error) {
      const code = error instanceof TesseraClientError && /^[a-z_]{1,32}$/.test(error.code) ? error.code : "unreachable";
      return { ok: false, source: "tessera", reason: `tessera:${code === "policy_denied" ? "policy_denied" : code}` };
    }
  }

  private async probe(baseUrl: string): Promise<GitHubCredentialCheck> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let body: unknown;
    try {
      const res = await this.fetchImpl(baseUrl + "/status", { method: "GET", signal: controller.signal, redirect: "error" });
      if (res.status !== 200) return { ok: false, source: "tessera", reason: "tessera:unreachable" };
      body = JSON.parse(await res.text());
    } catch {
      return { ok: false, source: "tessera", reason: "tessera:unreachable" };
    } finally {
      clearTimeout(timer);
    }
    const providers = (body as { providers?: unknown } | null)?.providers;
    const app = Array.isArray(providers)
      ? (providers.find((p) => (p as { provider?: unknown })?.provider === "github-app") as { state?: unknown } | undefined)
      : undefined;
    const state = typeof app?.state === "string" && /^[a-z_]{1,32}$/.test(app.state) ? app.state : "invalid";
    if (state === "ok") return { ok: true, source: "tessera", reason: null };
    return { ok: false, source: "tessera", reason: `tessera:provider_${state}` };
  }
}

interface SpawnOutcome {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly at: string;
}

/**
 * In-memory rolling window over the last {@link SPAWN_WINDOW_SIZE} finished
 * spawn jobs. In-memory is fine: a restart resets it, and the very next spawn
 * re-establishes the signal (the GitHub credential check covers the config side
 * without waiting for a spawn).
 */
export class SpawnWindow {
  private readonly outcomes: SpawnOutcome[] = [];
  private consecutive = 0;
  private lastError: string | null = null;
  private lastErrorAt: string | null = null;
  private lastSuccessAt: string | null = null;

  constructor(private readonly size: number = SPAWN_WINDOW_SIZE) {}

  record(ok: boolean, reason: string | null, at: string = new Date().toISOString()): void {
    this.outcomes.push({ ok, reason, at });
    if (this.outcomes.length > this.size) this.outcomes.shift();
    if (ok) {
      this.consecutive = 0;
      this.lastSuccessAt = at;
    } else {
      this.consecutive++;
      this.lastError = reason ?? "other";
      this.lastErrorAt = at;
    }
  }

  get consecutiveFailures(): number {
    return this.consecutive;
  }

  snapshot(): SpawnWindowSnapshot {
    return {
      recent: this.outcomes.length,
      failed: this.outcomes.filter((o) => !o.ok).length,
      consecutive_failures: this.consecutive,
      last_error: this.lastError,
      last_error_at: this.lastErrorAt,
      last_success_at: this.lastSuccessAt,
    };
  }
}

function githubReasonSentence(github: GitHubCredentialCheck): string {
  switch (github.reason) {
    case "tessera:unconfigured":
      return "no GitHub credential: Tessera is not configured for Hatchery (MARCH_TESSERA_URL + a client key from MARCH_TESSERA_CLIENT_KEY_FILE, see `march tessera provision`) (tessera:unconfigured)";
    case "tessera:unreachable":
      return "no GitHub credential: Tessera is not reachable (tessera:unreachable)";
    case FALLBACK_UNSUPPORTED_REASON:
      return "no GitHub credential: " + FALLBACK_UNSUPPORTED_REASON;
    default:
      return github.reason?.startsWith("tessera:provider_")
        ? `no GitHub credential: Tessera's github-app provider is ${github.reason.slice("tessera:provider_".length)} (${github.reason})`
        : `no GitHub credential (${github.reason ?? "unknown"})`;
  }
}

/** The npm script that builds a spawn image (`march-spawn-codex-jvm:latest` → `build:spawn-codex-jvm-image`). */
export function imageBuildScript(image: string): string {
  const slash = image.lastIndexOf("/");
  const colon = image.lastIndexOf(":");
  const name = image.slice(slash + 1, colon > slash ? colon : undefined).replace(/^march-/, "");
  return `build:${name}-image`;
}

/** The fix for a missing agent credential, per backend. */
export const CREDENTIAL_REMEDY: Readonly<Record<string, string>> = {
  codex: "run `codex login` on the host so ~/.codex (or $CODEX_HOME) holds a login, then recreate Hatchery (march upgrade --service hatchery)",
  "claude-code": "set ANTHROPIC_API_KEY in Hatchery's environment, then recreate it (march upgrade --service hatchery)",
};

/**
 * One backend's readiness from the local image list (`null` = the daemon could
 * not be asked) and Hatchery's own env. The credential check is the spawn's own
 * ({@link missingRequiredEnvVars}, {@link missingCredentialMounts}), so this and
 * a real spawn cannot disagree about presence.
 */
export function backendReadiness(
  backend: SpawnBackend,
  opts: { readonly images: ReadonlySet<string> | null; readonly dispatch: boolean; readonly env?: NodeJS.ProcessEnv },
): BackendReadiness {
  const env = opts.env ?? process.env;
  const present = (name: string): boolean | null => (opts.images ? opts.images.has(name) : null);
  const image = { name: backend.baseImage, present: present(backend.baseImage) };
  const toolchainImages = Object.fromEntries(TOOLCHAIN_VARIANTS.map((t) => {
    const name = resolveToolchainImage(backend.baseImage, t);
    return [t, { name, present: present(name) }];
  }));
  const missing = [
    ...missingRequiredEnvVars(backend, env),
    ...missingCredentialMounts(backend, env).map((m) => m.name),
  ];
  const problems: string[] = [];
  if (image.present === false) {
    problems.push(`spawn image ${image.name} is not built: build it from a March checkout with \`npm run ${imageBuildScript(image.name)}\``);
  }
  if (missing.length > 0) {
    problems.push(`agent credential missing (${missing.join(", ")}): ${CREDENTIAL_REMEDY[backend.name] ?? "provide it and recreate Hatchery"}`);
  }
  return {
    ready: image.present === true && missing.length === 0,
    dispatch: opts.dispatch,
    image,
    toolchain_images: toolchainImages,
    credential: { present: missing.length === 0, missing },
    problems,
  };
}

/** Derive the `/readyz` body from its independent checks. Pure. */
export function deriveReadiness(input: {
  daemon: DockerDaemonCheck;
  castra: boolean;
  github: GitHubCredentialCheck;
  spawns: SpawnWindowSnapshot;
  dispatchBackend: string;
  backends: Readonly<Record<string, BackendReadiness>>;
  canary?: CanaryReadinessInput;
  now?: number;
}): HatcheryReadiness {
  const { daemon, castra, github, spawns, dispatchBackend, backends } = input;
  const reasons: string[] = [];
  let down = false;
  let degraded = false;
  if (!daemon.ok) {
    down = true;
    reasons.push(`${dockerDaemonReason(daemon.error)}, so spawn containers cannot start`);
  }
  const dispatch = backends[dispatchBackend];
  if (!dispatch) {
    down = true;
    reasons.push(`the dispatch backend "${dispatchBackend}" is not a known backend`);
  } else if (!dispatch.ready) {
    // An image the daemon could not be asked about is already covered by the
    // daemon reason; anything else the backend reports stops every dispatch.
    for (const problem of dispatch.problems) {
      down = true;
      reasons.push(`dispatch backend ${dispatchBackend} cannot start: ${problem}`);
    }
    if (daemon.ok && dispatch.image.present === null) {
      degraded = true;
      reasons.push(`could not list local images, so the ${dispatchBackend} spawn image is unverified`);
    }
  }
  if (!castra) {
    down = true;
    reasons.push("Castra is not reachable, so steward sessions cannot be created");
  }
  if (!github.ok) {
    down = true;
    reasons.push(githubReasonSentence(github));
  }
  const n = spawns.consecutive_failures;
  if (n >= DOWN_CONSECUTIVE_FAILURES) {
    down = true;
    reasons.push(`the last ${n} spawns failed (${spawns.last_error ?? "other"})`);
  } else if (n >= DEGRADED_CONSECUTIVE_FAILURES) {
    degraded = true;
    reasons.push(`the last ${n} spawns failed (${spawns.last_error ?? "other"})`);
  }
  let canary: CanaryReadiness | undefined;
  if (input.canary) {
    const derived = deriveCanaryReadiness(input.canary, { dispatchBackend, now: input.now ?? Date.now() });
    canary = derived.canary;
    if (derived.degraded) degraded = true;
    reasons.push(...derived.reasons);
  }
  const state: ReadinessState = down ? "down" : degraded ? "degraded" : "ok";
  return {
    ready: state !== "down",
    state,
    docker: daemon.ok,
    daemon,
    castra,
    github,
    spawns,
    dispatch_backend: dispatchBackend,
    backends,
    ...(canary && { canary }),
    reasons,
  };
}
