import { parseIntegrationOutcome } from "../../brood/service/integration.js";
import { heraldPort } from "../config.js";
import type { PrIntegrationResult } from "../../brood/service/types.js";
import type { MultiStateProjection, StateProjection } from "./state-projection.js";
import type { HeraldEvent, StewardReviewVerdict } from "../events.js";
import type { AdminEventRequest } from "./admin.js";
import type { EventsPage } from "./types.js";

export class HeraldClientError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "HeraldClientError";
  }
}

/** Herald was unreachable (connection refused / DNS / timeout). */
export class HeraldUnavailableError extends HeraldClientError {
  constructor(message: string) {
    super(message);
    this.name = "HeraldUnavailableError";
  }
}

/** Herald returned 404 for a requested resource. */
export class HeraldNotFoundError extends HeraldClientError {
  constructor(message: string) {
    super(message);
    this.name = "HeraldNotFoundError";
  }
}

/**
 * True when a Herald endpoint is explicitly configured (`MARCH_HERALD_URL`).
 * The legate gates inbox consumption on this so a deployment without Herald —
 * or a test — keeps its own polling path instead of attempting a doomed
 * localhost connection.
 */
export function heraldConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MARCH_HERALD_URL?.trim().length ?? 0) > 0;
}

/** Resolve the Herald service base URL (no trailing slash). */
export function resolveHeraldUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.MARCH_HERALD_URL?.trim();
  const base =
    explicit && explicit.length > 0
      ? explicit
      : `http://localhost:${heraldPort()}`;
  return base.replace(/\/+$/, "");
}

type FetchImpl = typeof fetch;

/**
 * The stored event a 201 must carry: the `seq` Herald assigned and the type
 * that was sent. A proxy's empty 201 is not an acknowledgement, so it fails
 * here and the caller never reads an undefined `seq`.
 */
function storedEvent(body: unknown, type: string, route: string): HeraldEvent {
  const event = body as { seq?: unknown; type?: unknown } | null;
  if (!event || typeof event !== "object" || typeof event.seq !== "number" ||
      !Number.isSafeInteger(event.seq) || event.seq <= 0 || event.type !== type) {
    throw new HeraldClientError(`herald POST ${route} answered 201 without the stored ${type} event.`);
  }
  return body as HeraldEvent;
}

async function parseJsonBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

function bodyError(body: unknown, fallback: string): string {
  const message = (body as { error?: unknown }).error;
  return typeof message === "string" && message.length > 0 ? message : fallback;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface HeraldClientOptions {
  readonly baseUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: FetchImpl;
  /** W3C traceparent to propagate so herald spans nest under the caller's trace. */
  readonly traceparent?: string;
  /** Per-request timeout in ms (default 30s). */
  readonly timeoutMs?: number;
  /** Bearer token for the break-glass `POST /admin/events` endpoint (#265).
   *  Defaults to `MARCH_HERALD_ADMIN_TOKEN`; only the admin path reads it. */
  readonly adminToken?: string;
  /** Operator bearer sent on {@link HeraldClient.append} (#593), which Herald
   *  requires for operator-request event types when it has the token set.
   *  Defaults to `MARCH_LEGATE_OPERATOR_TOKEN`. */
  readonly operatorToken?: string;
}

/**
 * Thin HTTP client for the Herald service. The legate drains the inbox with
 * {@link events} (and posts transition events with {@link append}, PR2);
 * operators read {@link state}/{@link status}. A connection failure raises
 * {@link HeraldUnavailableError} so callers degrade safely.
 */
export class HeraldClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchImpl;
  private readonly traceparent?: string;
  private readonly timeoutMs: number;
  private readonly adminToken?: string;
  private readonly operatorToken?: string;

  constructor(options: HeraldClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? resolveHeraldUrl(options.env);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.traceparent = options.traceparent;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.adminToken =
      options.adminToken ?? ((options.env ?? process.env).MARCH_HERALD_ADMIN_TOKEN?.trim() || undefined);
    this.operatorToken =
      options.operatorToken ?? ((options.env ?? process.env).MARCH_LEGATE_OPERATOR_TOKEN?.trim() || undefined);
  }

  private headers(json: boolean, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    if (json) headers["content-type"] = "application/json";
    if (this.traceparent) headers["traceparent"] = this.traceparent;
    return { ...headers, ...extra };
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(body !== undefined, extraHeaders),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new HeraldUnavailableError(
        `Could not reach the herald service at ${this.baseUrl}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return { status: res.status, body: await parseJsonBody(res) };
  }

  /** Drain the inbox: events with `seq` strictly greater than `after`. */
  async events(query: { after?: number; limit?: number } = {}): Promise<EventsPage> {
    const params = new URLSearchParams();
    if (query.after !== undefined) params.set("after", String(query.after));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    const { status, body } = await this.request("GET", `/events${qs ? `?${qs}` : ""}`);
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald GET /events failed (${status})`));
    }
    const page = body as Partial<EventsPage>;
    return { events: page.events ?? [], lastSeq: page.lastSeq ?? (query.after ?? 0) };
  }

  /** Append a transition event (the legate's write path; Herald assigns seq). */
  async append(input: { type: string; [k: string]: unknown }): Promise<HeraldEvent> {
    const { status, body } = await this.request(
      "POST",
      "/events",
      { source: "legate", ...input },
      this.operatorToken ? { authorization: `Bearer ${this.operatorToken}` } : undefined,
    );
    if (status !== 201) {
      throw new HeraldClientError(bodyError(body, `herald POST /events failed (${status})`), status);
    }
    return body as HeraldEvent;
  }

  /**
   * Record a steward self-report via the purpose-shaped `POST /steward-report`
   * path (distinct from `POST /events`, which only accepts transition events).
   * Herald records it as a `slice.steward.report` event the legate folds. The
   * respond endpoint uses this to post a NON-awaiting status, which clears a
   * latched `steward_awaiting_input` escalation on the next tick.
   */
  async stewardReport(input: {
    profile: string;
    sliceId: string;
    classified: boolean;
    status?: "awaiting_input" | "reported" | "working";
    summary?: string;
  }): Promise<HeraldEvent> {
    const { status, body } = await this.request("POST", "/steward-report", input);
    if (status !== 201) {
      throw new HeraldClientError(bodyError(body, `herald POST /steward-report failed (${status})`));
    }
    return body as HeraldEvent;
  }

  /**
   * Record a Steward's typed review verdict (`POST /steward-report/review`).
   * Herald refuses a result it cannot place on a live slice, or one whose
   * `attemptId` is not the slice's current dispatch, and the error carries its
   * reason.
   */
  async stewardReview(input: {
    profile: string;
    sliceId: string;
    attemptId?: string;
    verdict: StewardReviewVerdict;
    summary?: string;
    questions?: readonly string[];
  }): Promise<HeraldEvent> {
    const { status, body } = await this.request("POST", "/steward-report/review", input);
    if (status !== 201) {
      throw new HeraldClientError(bodyError(body, `herald POST /steward-report/review failed (${status})`));
    }
    return storedEvent(body, "slice.steward.review", "/steward-report/review");
  }

  /**
   * Record the pull request a Steward opened (`POST /steward-report/published`).
   * `needsSteering` says the pull request carries the steering label. Herald
   * refuses the report for a `steering` verdict unless the pull request is a
   * draft with that label, for a superseded `attemptId`, and for a head branch
   * that is not the slice's own.
   */
  async stewardPublished(input: {
    profile: string;
    sliceId: string;
    attemptId?: string;
    prNumber: number;
    url: string;
    headSha: string;
    headBranch: string;
    baseBranch?: string;
    draft?: boolean;
    needsSteering?: boolean;
  }): Promise<HeraldEvent> {
    const { status, body } = await this.request("POST", "/steward-report/published", input);
    if (status !== 201) {
      throw new HeraldClientError(bodyError(body, `herald POST /steward-report/published failed (${status})`));
    }
    return storedEvent(body, "slice.steward.published", "/steward-report/published");
  }

  /**
   * Author a corrective event via the break-glass `POST /admin/events` endpoint
   * (#265). Sends the admin bearer token; Herald validates the inner event,
   * sequences it, stamps the audit attributes, and appends a paired audit row.
   * Returns the appended seq + the paired audit seq.
   */
  async adminEvent(input: AdminEventRequest): Promise<{ seq: number; auditSeq: number }> {
    if (!this.adminToken) {
      throw new HeraldClientError(
        "MARCH_HERALD_ADMIN_TOKEN is not set — the herald admin endpoint is disabled.",
      );
    }
    const { status, body } = await this.request("POST", "/admin/events", input, {
      authorization: `Bearer ${this.adminToken}`,
    });
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald POST /admin/events failed (${status})`));
    }
    return body as { seq: number; auditSeq: number };
  }

  /** The current projection (or, with `at`, the projection as of a seq). When
   *  `profile` is given, that profile's SystemState; otherwise the default
   *  profile's (back-compat single-profile view). */
  async state(at?: number, profile?: string): Promise<StateProjection> {
    const params = new URLSearchParams();
    if (at !== undefined) params.set("at", String(at));
    if (profile !== undefined) params.set("profile", profile);
    const qs = params.toString();
    const { status, body } = await this.request("GET", `/state${qs ? `?${qs}` : ""}`);
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald GET /state failed (${status})`));
    }
    return body as StateProjection;
  }

  /** Read the current dispatch attempt's outcome, or null while none exists. */
  async integrationOutcome(sliceId: string, profile?: string): Promise<PrIntegrationResult | null> {
    const query = profile === undefined ? "" : `?${new URLSearchParams({ profile })}`;
    const { status, body } = await this.request("GET", `/state/integration/${encodeURIComponent(sliceId)}${query}`);
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald integration outcome read failed (${status})`));
    }
    const raw = (body as { outcome?: unknown } | null)?.outcome;
    if (raw === null) return null;
    const outcome = parseIntegrationOutcome(raw);
    if (!outcome) throw new HeraldClientError("Invalid integration outcome response from Herald.");
    return outcome;
  }

  /** The full multi-profile projection (or, with `at`, as of a seq). The legate's
   *  single-cursor cold-start seed for every profile in one round-trip. */
  async stateAll(at?: number): Promise<MultiStateProjection> {
    const params = new URLSearchParams({ all: "1" });
    if (at !== undefined) params.set("at", String(at));
    const { status, body } = await this.request("GET", `/state?${params.toString()}`);
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald GET /state?all failed (${status})`));
    }
    return body as MultiStateProjection;
  }

  /** The events that moved state from `from` to `to` (default `to` = latest). */
  async delta(from: number, to?: number): Promise<{ from: number; to: number; events: HeraldEvent[] }> {
    const params = new URLSearchParams({ from: String(from) });
    if (to !== undefined) params.set("to", String(to));
    const { status, body } = await this.request("GET", `/state/delta?${params.toString()}`);
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald GET /state/delta failed (${status})`));
    }
    return body as { from: number; to: number; events: HeraldEvent[] };
  }

  /** Heartbeat/observe summary (mirrors the legate loop's /status). */
  async status(): Promise<Record<string, unknown>> {
    const { status, body } = await this.request("GET", "/status");
    if (status !== 200) {
      throw new HeraldClientError(bodyError(body, `herald GET /status failed (${status})`));
    }
    return body as Record<string, unknown>;
  }
}
