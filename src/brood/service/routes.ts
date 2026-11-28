import path from "node:path";
import type { FastifyInstance } from "fastify";
import { isFinderAvailable, isOnPath } from "../../shared/deps.js";
import { DockerDaemonProbe, dockerDaemonReason, type DockerProbeResult } from "../../shared/docker-daemon.js";
import { buildInfo } from "../../shared/build-info.js";
import {
  outcomeFromStatus,
  recordBroodRequest,
} from "../../observability/brood-metrics.js";
import { startBroodSpan } from "../../observability/brood-trace.js";
import { createCastraClientFromEnv } from "../../castra/client.js";
import type { SessionRepository } from "./repository.js";
import {
  ContainerObserverUnavailableError,
  dockerContainerObserver,
  type ContainerObservation,
  type ContainerObserver,
} from "./container-observer.js";
import { parseExtractionResult } from "./extraction.js";
import { registerIntegrationRoutes } from "./integration-routes.js";
import { workspaceReclaimActive } from "./teardown-deadline.js";
import { isExpectDiscard, toExpectDiscard } from "../../shared/branch-discard.js";
import { WORKSPACE_RECLAIMING_CODE } from "./types.js";
import { extractionReadiness } from "./extraction-readiness.js";
import {
  BroodLogUnavailableError,
  readSessionLogs,
  type LogReaderDeps,
} from "./logs.js";
import {
  defaultOrphanGate,
  defaultStewardGateway,
  sweepLeakedStewards,
  type CastraStewardGateway,
  type OrphanGate,
} from "./steward-removal.js";
import {
  BroodConflictError,
  BroodNotFoundError,
  isDeferredTeardownStep,
  TEARDOWN_DETAIL_LIMIT,
  teardownSession,
} from "./teardown.js";
import type {
  BroodReadView,
  ListSessionsFilter,
  RegisterSessionInput,
  SessionRecord,
  SessionKind,
  SessionStatus,
  TeardownRequest,
  TeardownResult,
  UpdateSessionInput,
} from "./types.js";

export interface RoutesOptions {
  readonly store: SessionRepository;
  /** Override teardown (tests). Defaults to the real ordered teardown. */
  readonly teardown?: (
    id: string,
    request: TeardownRequest,
    traceparent?: string,
  ) => Promise<TeardownResult>;
  /** Override the Castra gateway the sweep uses (tests). Defaults to env client. */
  readonly stewardGateway?: CastraStewardGateway;
  /** Override the orphan gate the sweep uses (tests). Defaults to Tessera-authenticated GitHub REST + `fs`. */
  readonly orphanGate?: OrphanGate;
  /** Override the liveness observer reconciled reads use (tests). Defaults to docker. */
  readonly containerObserver?: ContainerObserver;
  /** Override log source read dependencies (tests). Defaults to Docker, Castra, and archive files. */
  readonly logReader?: LogReaderDeps;
  /** Environment the admin gate reads its bearer token from (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv;
  /** Override the Docker daemon probe `/readyz` uses (tests). Defaults to the shared cached `docker version` probe. */
  readonly dockerProbe?: () => Promise<DockerProbeResult>;
}

/** Env var gating the break-glass `POST /admin/sweep` endpoint (#304). */
export const BROOD_ADMIN_TOKEN_ENV = "MARCH_BROOD_ADMIN_TOKEN";

/** An error-outcome request to log (so the `outcome=error` metric is drillable). */
export interface RequestErrorLog {
  readonly level: "warn" | "error";
  readonly fields: Record<string, unknown>;
  readonly msg: string;
}

/**
 * Decide how to log a completed request. Returns null for a 2xx/3xx (no log —
 * the request log was previously all 200/201, so the `outcome=error` counter had
 * nothing to drill into). A 5xx is a SERVER error → `error`; a 4xx is
 * client/expected (e.g. a not-found probe) → `warn`, so the two can be filtered
 * apart in Loki. Pure so it is unit-tested without standing up Fastify/pino.
 */
export function classifyRequestLog(
  statusCode: number,
  route: string,
  method: string,
  elapsedMs: number,
  detail?: string,
): RequestErrorLog | null {
  if (statusCode < 400) return null;
  const fields: Record<string, unknown> = {
    route,
    method,
    status_code: statusCode,
    duration_ms: Math.round(elapsedMs),
  };
  if (detail) fields.detail = detail.slice(0, 500);
  return {
    level: statusCode >= 500 ? "error" : "warn",
    fields,
    msg: `brood request ${statusCode} ${method} ${route}`,
  };
}

/** Extract a `Bearer <token>` value from an Authorization header, or null. */
function bearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

const SESSION_KINDS: readonly SessionKind[] = ["spawn", "steward", "legate"];
const SESSION_STATUSES: readonly SessionStatus[] = [
  "created",
  "running",
  "stopped",
  "failed",
  "tearing-down",
  "torndown",
];

function formatAge(createdAt: string, now = new Date()): string {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return "";
  const seconds = Math.max(0, Math.floor((now.getTime() - createdMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

/**
 * Derives the non-persisted operator read view for one session row.
 *
 * `observed` carries the result of an actual liveness observation pass. When it
 * is supplied, `containerLive` reports what the substrate says and the row is
 * marked `reconciled`; when it is absent, `containerLive` falls back to the
 * registry fact and the row is explicitly NOT reconciled. The flag therefore
 * means "liveness was observed and applied", never merely "it was requested".
 */
export function deriveBroodReadView(
  record: SessionRecord,
  options: {
    readonly observed?: ReadonlyMap<string, ContainerObservation>;
    readonly now?: Date;
  },
): BroodReadView {
  const { observed } = options;
  let containerLive: boolean | null;
  if (!record.containerId) {
    // No container is tracked for this row (a steward is hosted in Castra), so
    // there is no liveness fact to report either way.
    containerLive = null;
  } else if (observed) {
    const observation = observed.get(record.containerId);
    containerLive = observation ? observation.present && observation.running : false;
  } else {
    containerLive = record.status === "running";
  }
  return {
    record,
    age: formatAge(record.createdAt, options.now),
    needsAttention: record.status === "failed",
    disposed: record.status === "torndown" || record.torndownAt !== undefined,
    containerLive,
    reconciled: observed !== undefined,
  };
}

type QueryRead<T> =
  | { readonly ok: true; readonly value: T | undefined }
  | { readonly ok: false; readonly error: string };

/**
 * Reads one scalar query value. A repeated parameter (`?kind=a&kind=b`) is
 * parsed by Fastify as an array; treating that as "absent" would silently skip
 * validation and answer with an unfiltered list, so it is rejected outright.
 */
function readQueryValue(value: unknown, field: string): QueryRead<string> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string") {
    return { ok: false, error: `${field} must be supplied at most once.` };
  }
  return { ok: true, value: value.length > 0 ? value : undefined };
}

function readBooleanQuery(value: unknown, field: string): QueryRead<boolean> {
  const raw = readQueryValue(value, field);
  if (!raw.ok) return raw;
  if (raw.value === undefined) return { ok: true, value: undefined };
  if (raw.value === "true") return { ok: true, value: true };
  if (raw.value === "false") return { ok: true, value: false };
  return { ok: false, error: `${field} must be true or false.` };
}

export type RegisterValidation =
  | { readonly ok: true; readonly input: RegisterSessionInput }
  | { readonly ok: false; readonly error: string };

/**
 * A git branch / refname brood will pass to `git branch -D` / `git worktree`.
 * Conservative: must start alphanumeric, allow `[A-Za-z0-9._/-]`, and reject
 * `..` (path traversal in refnames). Rejects whitespace, control chars, and a
 * leading `-` (which would be parsed as a git flag).
 */
function isSafeBranch(branch: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) && !branch.includes("..");
}

/**
 * Validate and normalize a POST /sessions body. Only known fields are kept
 * (unexpected keys are dropped so the API never echoes data the store silently
 * discards). Paths/branches are validated because teardown acts on them
 * (`git` + a `.git`-guarded `rmSync`).
 */
export function validateRegister(
  body: Partial<RegisterSessionInput>,
): RegisterValidation {
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) return { ok: false, error: "id is required." };
  const kind = body.kind;
  if (!kind || !SESSION_KINDS.includes(kind)) {
    return {
      ok: false,
      error: `kind must be one of: ${SESSION_KINDS.join(", ")}.`,
    };
  }
  if (body.status && !SESSION_STATUSES.includes(body.status)) {
    return { ok: false, error: `invalid status "${body.status}".` };
  }
  for (const field of ["repoPath", "worktreePath"] as const) {
    const value = body[field];
    if (value !== undefined && (typeof value !== "string" || !path.isAbsolute(value))) {
      return { ok: false, error: `${field} must be an absolute path.` };
    }
  }
  if (
    body.branch !== undefined &&
    (typeof body.branch !== "string" || !isSafeBranch(body.branch))
  ) {
    return { ok: false, error: `invalid branch "${String(body.branch)}".` };
  }

  // Allow-list: copy only known RegisterSessionInput fields.
  const input: RegisterSessionInput = { id, kind };
  if (body.status) input.status = body.status;
  if (body.parentId !== undefined) input.parentId = body.parentId;
  if (body.repoPath !== undefined) input.repoPath = body.repoPath;
  if (body.branch !== undefined) input.branch = body.branch;
  if (body.worktreePath !== undefined) input.worktreePath = body.worktreePath;
  if (body.containerId !== undefined) input.containerId = body.containerId;
  if (body.agentDeckSessionId !== undefined) {
    input.agentDeckSessionId = body.agentDeckSessionId;
  }
  if (body.profile !== undefined) input.profile = body.profile;
  if (body.group !== undefined) input.group = body.group;
  if (body.backend !== undefined) input.backend = body.backend;
  if (body.extractionResult !== undefined) {
    const parsed = parseExtractionResult(body.extractionResult);
    if (!parsed) return { ok: false, error: "invalid extractionResult." };
    input.extractionResult = parsed;
  }
  if (body.imageId !== undefined) input.imageId = body.imageId;
  if (body.exitCode !== undefined) input.exitCode = body.exitCode;
  if (body.failureReason !== undefined) input.failureReason = body.failureReason;
  return { ok: true, input };
}

/** Allowed mutable fields on PATCH /sessions/:id. */
const UPDATE_FIELDS: readonly (keyof UpdateSessionInput)[] = [
  "status",
  "containerId",
  "imageId",
  "exitCode",
  "failureReason",
  "agentDeckSessionId",
  "worktreePath",
  "branch",
  "profile",
  "group",
  "extractionResult",
  "startedAt",
  "stoppedAt",
  "torndownAt",
];

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** First inbound W3C `traceparent` header value, if any (dedup array form). */
function inboundTraceparent(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const tp = headers["traceparent"];
  return Array.isArray(tp) ? tp[0] : tp;
}

export async function registerRoutes(
  app: FastifyInstance,
  opts: RoutesOptions,
): Promise<void> {
  const { store } = opts;
  const env = opts.env ?? process.env;
  const teardown =
    opts.teardown ??
    ((id, request, traceparent) =>
      teardownSession(store, id, request, { traceparent }));

  // Capture an error response body (the handlers' `{ error }`) so the log below
  // can include WHY, not just the status. Bounded + best-effort.
  app.addHook("onSend", async (request, _reply, payload) => {
    if (_reply.statusCode >= 400 && typeof payload === "string") {
      (request as { _broodErrorDetail?: string })._broodErrorDetail = payload;
    }
    return payload;
  });

  // Record every request keyed by route TEMPLATE (not the concrete path) to
  // keep metric cardinality bounded — the same rule spawn/hatchery metrics use —
  // AND log error-outcome requests so the `march_brood_requests_total{outcome=
  // "error"}` counter is drillable (5xx→error, 4xx→warn) instead of opaque.
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unknown";
    recordBroodRequest({
      route,
      method: request.method,
      outcome: outcomeFromStatus(reply.statusCode),
      durationSeconds: reply.elapsedTime / 1000,
    });
    const entry = classifyRequestLog(
      reply.statusCode,
      route,
      request.method,
      reply.elapsedTime,
      (request as { _broodErrorDetail?: string })._broodErrorDetail,
    );
    if (entry) request.log[entry.level](entry.fields, entry.msg);
  });

  app.get("/healthz", async () => ({ status: "ok", build: buildInfo("brood") }));
  registerIntegrationRoutes(app, store.integration);

  // The same daemon check Hatchery's /readyz runs: Brood removes containers, so
  // a docker binary on PATH is not enough — the daemon has to answer.
  const dockerDaemon = new DockerDaemonProbe({ env });
  const probeDocker = opts.dockerProbe ?? (() => dockerDaemon.check());
  app.get("/readyz", async (_request, reply) => {
    const git = isFinderAvailable() && isOnPath("git");
    // Brood needs docker + git locally to reclaim artifacts; steward teardown is
    // delegated to Castra over HTTP (probed best-effort, not gating readiness).
    const [probe, castra] = await Promise.all([
      probeDocker().catch((): DockerProbeResult => ({ daemon: { ok: false, server_version: null, error: "error" }, images: null })),
      createCastraClientFromEnv().reachable().catch(() => false),
    ]);
    const docker = probe.daemon.ok;
    const reasons: string[] = [];
    if (!docker) reasons.push(`${dockerDaemonReason(probe.daemon.error)}, so spawn containers cannot be removed`);
    if (!git) reasons.push("git is not installed in this container, so worktrees and branches cannot be removed");
    const ready = docker && git;
    reply.code(ready ? 200 : 503);
    return { ready, state: ready ? "ok" : "down", docker, daemon: probe.daemon, git, castra, reasons };
  });

  // Allow six bytes of JSON escaping per patch byte plus 4 MiB of metadata.
  const extractionBodyLimit = { bodyLimit: 100 * 1024 * 1024 };
  app.post("/sessions", extractionBodyLimit, async (request, reply) => {
    const validation = validateRegister(
      (request.body ?? {}) as Partial<RegisterSessionInput>,
    );
    if (!validation.ok) {
      reply.code(400);
      return { error: validation.error };
    }
    // Server-side register span — nests under the inbound traceparent the
    // BroodClient sends so the Hatchery's client-side `brood.register` and this
    // handler land in one trace (#233).
    const { input } = validation;
    if (reclaimBlocks(store, input.id, input.parentId)) {
      reply.code(409);
      return {
        error: `Session "${input.id}" joins a group whose workspace is being reclaimed; retry after teardown.`,
        code: WORKSPACE_RECLAIMING_CODE,
      };
    }
    if (input.extractionResult !== undefined && extractionClosed(store, input.id)) {
      reply.code(409);
      return { error: `Session "${input.id}" is being torn down; extractionResult is closed.` };
    }
    const span = startBroodSpan({
      name: "brood.register",
      key: input.id,
      traceparent: inboundTraceparent(request.headers),
      attributes: {
        "march.session.id": input.id,
        "march.session.kind": input.kind,
        ...(input.kind === "spawn" ? { "march.spawn.id": input.id } : {}),
        ...(input.worktreePath
          ? { "march.worktree.path": input.worktreePath }
          : {}),
      },
    });
    try {
      const record = store.register(input);
      span.end();
      reply.code(201);
      return record;
    } catch (err) {
      span.end({ error: true });
      throw err;
    }
  });

  app.get("/sessions", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const filter: ListSessionsFilter = {};
    const kind = readQueryValue(query.kind, "kind");
    if (!kind.ok) {
      reply.code(400);
      return { error: kind.error };
    }
    if (kind.value && !SESSION_KINDS.includes(kind.value as SessionKind)) {
      reply.code(400);
      return { error: `kind must be one of: ${SESSION_KINDS.join(", ")}.` };
    }
    if (kind.value) {
      filter.kind = kind.value as SessionKind;
    }
    const status = readQueryValue(query.status, "status");
    if (!status.ok) {
      reply.code(400);
      return { error: status.error };
    }
    if (status.value && !SESSION_STATUSES.includes(status.value as SessionStatus)) {
      reply.code(400);
      return { error: `status must be one of: ${SESSION_STATUSES.join(", ")}.` };
    }
    if (status.value) {
      filter.status = status.value as SessionStatus;
    }
    const parentId = readQueryValue(query.parentId, "parentId");
    if (!parentId.ok) {
      reply.code(400);
      return { error: parentId.error };
    }
    if (parentId.value) filter.parentId = parentId.value;
    const reconcile = readBooleanQuery(query.reconcile, "reconcile");
    if (!reconcile.ok) {
      reply.code(400);
      return { error: reconcile.error };
    }
    const sessions = store.list(filter);
    // Reconciliation is observational and service-owned: only an actual
    // liveness read may mark a view reconciled, and an unreachable source is an
    // explicit 503 rather than registry data mislabelled as observed.
    let observed: ReadonlyMap<string, ContainerObservation> | undefined;
    if (reconcile.value === true) {
      const observer = opts.containerObserver ?? dockerContainerObserver();
      const containerIds = [
        ...new Set(
          sessions
            .map((record) => record.containerId)
            .filter((id): id is string => id !== undefined),
        ),
      ];
      try {
        observed = await observer.observe(containerIds);
      } catch (err) {
        reply.code(503);
        return {
          error:
            err instanceof ContainerObserverUnavailableError
              ? err.message
              : `reconciliation source unreachable: ${(err as Error).message}`,
        };
      }
    }
    return {
      sessions,
      views: sessions.map((record) => deriveBroodReadView(record, { observed })),
    };
  });

  app.get("/sessions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = store.get(id);
    if (!record) {
      reply.code(404);
      return { error: `No session with id "${id}".` };
    }
    const query = (request.query ?? {}) as Record<string, unknown>;
    // Padded values (`?reconcile= false `) are trimmed; anything else that is
    // not exactly true/false, or a repeated parameter, is rejected.
    const reconcile = readBooleanQuery(
      typeof query.reconcile === "string" ? query.reconcile.trim() : query.reconcile,
      "reconcile",
    );
    if (!reconcile.ok) {
      reply.code(400);
      return { error: reconcile.error };
    }
    if (reconcile.value === false) return deriveBroodReadView(record, {});
    // Inspect reconciliation is on by default and degrades rather than fails:
    // an unreachable liveness source still returns the registry record, marked
    // `reconciled: false`, with an errored span recording why.
    const observer = opts.containerObserver ?? dockerContainerObserver();
    try {
      const observed = await observer.observe(
        record.containerId ? [record.containerId] : [],
      );
      return deriveBroodReadView(record, { observed });
    } catch (err) {
      const span = startBroodSpan({
        name: "brood.inspect.reconcile",
        key: id,
        traceparent: inboundTraceparent(request.headers),
        attributes: {
          "march.session.id": id,
          "march.session.kind": record.kind,
          "march.brood.reconciled": false,
          "march.brood.reconcile_error":
            err instanceof Error ? err.message : String(err),
        },
      });
      span.end({ error: true });
      return deriveBroodReadView(record, {});
    }
  });

  app.get("/sessions/:id/extraction-readiness", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = store.get(id);
    if (!record || record.kind !== "spawn") {
      reply.code(404);
      return { error: `No spawn session with id "${id}".` };
    }
    return extractionReadiness(record);
  });

  app.get("/sessions/:id/logs", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = store.get(id);
    if (!record) {
      reply.code(404);
      return { error: `No session with id "${id}".` };
    }
    try {
      const result = await readSessionLogs(record, opts.logReader);
      reply
        .type("text/plain; charset=utf-8")
        .header("X-March-Log-Source", result.source.kind);
      return result.content;
    } catch (err) {
      if (err instanceof BroodLogUnavailableError) {
        reply.code(err.reason === "live-source-failed" ? 502 : 409);
        return { error: err.message };
      }
      reply.code(500);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.patch("/sessions/:id", extractionBodyLimit, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Partial<UpdateSessionInput>;
    if (body.status && !SESSION_STATUSES.includes(body.status)) {
      reply.code(400);
      return { error: `invalid status "${body.status}".` };
    }
    if (
      body.worktreePath !== undefined &&
      (typeof body.worktreePath !== "string" ||
        !path.isAbsolute(body.worktreePath))
    ) {
      reply.code(400);
      return { error: "worktreePath must be an absolute path." };
    }
    if (
      body.branch !== undefined &&
      (typeof body.branch !== "string" || !isSafeBranch(body.branch))
    ) {
      reply.code(400);
      return { error: `invalid branch "${String(body.branch)}".` };
    }
    // `torndownAt` is the durable completed-teardown marker: a PATCH may set it
    // (status-only retire, #308) but never clear it — `null` would erase the
    // evidence `extractionClosed` relies on after the snapshot row is gone.
    if (
      body.torndownAt !== undefined &&
      (typeof body.torndownAt !== "string" || body.torndownAt.length === 0)
    ) {
      reply.code(400);
      return { error: "torndownAt must be a non-empty timestamp string and cannot be cleared." };
    }
    let parsedExtraction: UpdateSessionInput["extractionResult"];
    if (body.extractionResult !== undefined) {
      parsedExtraction = parseExtractionResult(body.extractionResult);
      if (!parsedExtraction) {
        reply.code(400);
        return { error: "invalid extractionResult." };
      }
    }
    // Whitelist: only known mutable fields reach the store.
    const changes: UpdateSessionInput = {};
    for (const field of UPDATE_FIELDS) {
      if (body[field] !== undefined) {
        (changes as Record<string, unknown>)[field] = body[field];
      }
    }
    // Write-once: keep the first completed-teardown timestamp (idempotent retire).
    if (changes.torndownAt !== undefined && store.get(id)?.torndownAt !== undefined) {
      delete changes.torndownAt;
    }
    // Persist the validated/normalized extraction, not the raw request shape.
    if (parsedExtraction) {
      // Teardown archives the result it reads after admission; a later write
      // could land after compute removal without ever reaching the archive.
      if (extractionClosed(store, id)) {
        reply.code(409);
        return { error: `Session "${id}" is being torn down; extractionResult is closed.` };
      }
      changes.extractionResult = parsedExtraction;
    }
    if (reclaimBlocks(store, id)) {
      reply.code(409);
      return {
        error: `Session "${id}" belongs to a group whose workspace is being reclaimed; retry after teardown.`,
        code: WORKSPACE_RECLAIMING_CODE,
      };
    }
    const record = store.update(id, changes);
    if (!record) {
      reply.code(404);
      return { error: `No session with id "${id}".` };
    }
    return record;
  });

  // Break-glass remedial cleanup (#304): reap leaked Castra stewards — true
  // orphans (no active Brood record) whose work is genuinely done (PR
  // merged/closed or worktree gone). Gated like Herald's admin endpoint so an
  // unguarded "remove sessions" surface is never exposed by default.
  //
  // The token (MARCH_BROOD_ADMIN_TOKEN) is read PER REQUEST so the gate tracks
  // the live env: UNSET → 404 (invisible by default — prod leaves it unset);
  // SET but the Bearer is missing/wrong → 401. Read at request time so a single
  // long-lived server can be armed and disarmed without a restart.
  app.post("/admin/sweep", async (request, reply) => {
    const expected = env[BROOD_ADMIN_TOKEN_ENV]?.trim();
    if (!expected) {
      reply.code(404);
      return { error: "not found" };
    }
    if (bearerToken(request.headers["authorization"]) !== expected) {
      reply.code(401);
      return { error: "invalid or missing admin bearer token." };
    }
    const gateway = opts.stewardGateway ?? defaultStewardGateway();
    const gate = opts.orphanGate ?? defaultOrphanGate();
    return sweepLeakedStewards(store, gateway, gate);
  });

  app.post("/sessions/:id/teardown", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as TeardownRequest;
    // A confirmed discard set (launch-failure recovery step 3): the same shape
    // Herald accepts on `slice.requeue.requested`.
    if (body.expectDiscard !== undefined && !isExpectDiscard(body.expectDiscard)) {
      reply.code(400);
      return { error: "expectDiscard must be {branch: string (1-256 chars), headSha: hex sha (7-64) | null, commitCount?: integer}." };
    }
    const traceparent = inboundTraceparent(request.headers);
    try {
      const result = await teardown(
        id,
        {
          force: body.force === true,
          kill: body.kill === true,
          reason: asString(body.reason),
          ...(body.expectDiscard !== undefined
            ? { expectDiscard: toExpectDiscard(body.expectDiscard) }
            : {}),
        },
        traceparent,
      );
      const affectedSteps = result.steps
        .filter((step) => step.outcome === "failed" || isDeferredTeardownStep(step))
        .map(({ step, outcome, detail }) => ({
          step,
          outcome,
          ...(detail ? { detail: detail.slice(0, TEARDOWN_DETAIL_LIMIT) } : {}),
        }));
      // A nonterminal result is incomplete even when every cleanup step
      // succeeded (e.g. journal finalization failed); the warnings carry why.
      if (affectedSteps.length > 0 || result.status !== "torndown") {
        request.log.warn({
          route: request.routeOptions.url,
          method: request.method,
          status_code: reply.statusCode,
          session_id: result.id,
          teardown_status: result.status,
          teardown_steps: affectedSteps,
          ...(result.status !== "torndown"
            ? { teardown_warnings: result.warnings.map((warning) => warning.slice(0, TEARDOWN_DETAIL_LIMIT)) }
            : {}),
        }, "brood teardown cleanup incomplete");
      }
      return result;
    } catch (err) {
      if (err instanceof BroodNotFoundError) {
        reply.code(404);
        return { error: err.message };
      }
      if (err instanceof BroodConflictError) {
        reply.code(409);
        return { error: err.message };
      }
      reply.code(500);
      return { error: (err as Error).message };
    }
  });
}

// Teardown holds a reclaim lease from its steward-membership check through each
// Git mutation. Registration into that group, or a change to one of its rows,
// would otherwise land after the check and lose its checkout (#717 review).
// The check and the store write run in one synchronous step.
function reclaimBlocks(store: SessionRepository, id: string, parentId?: string): boolean {
  const existing = store.get(id);
  return workspaceReclaimActive(id) ||
    workspaceReclaimActive(parentId) ||
    workspaceReclaimActive(existing?.parentId);
}

// Durable teardown evidence closes extraction writes: a later lifecycle PATCH
// can move `status`, but not `torndownAt` or an admitted teardown's snapshot.
function extractionClosed(store: SessionRepository, id: string): boolean {
  const record = store.get(id);
  return record?.status === "tearing-down" ||
    record?.status === "torndown" ||
    record?.torndownAt !== undefined ||
    store.teardownAdmitted(id);
}
