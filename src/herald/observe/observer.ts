import type { MergePolicy } from "../profiles/merge-policy.js";
import { TesseraClientError } from "../../tessera/client.js";
import { senseObserved, type SenseDeps } from "../../legate/loop/state/sense.js";
import { startHeraldSpan } from "../../observability/herald-trace.js";
import { recordHeraldSync } from "../../observability/herald-metrics.js";
import { redactGitCredentials } from "../../spawn/git-auth.js";
import type { Attributes } from "@opentelemetry/api";
import { repoSyncChanged, type AppendEventInput, type EventBody, type HeraldEvent, type RepoSyncStatus, type SystemState } from "../events.js";
import type { CheckoutStatus, SyncResult } from "../../observe/sense-io.js";
import { diffObserved } from "./diff.js";

/** The slice of {@link EventStore} the observer needs. */
export interface ObserveStore {
  projectionFor(profile: string): SystemState;
  append(input: AppendEventInput): HeraldEvent;
}

export interface ObserverDeps {
  /** The Stage-1 sense I/O (built via `buildSenseIo` in src/observe/sense-io.ts).
   *  Built PER profile by the server, from that profile's registry record. */
  readonly senseDeps: SenseDeps;
  readonly mergePolicy?: MergePolicy;
  readonly store: ObserveStore;
  /** The profile being observed this tick — events are stamped with it and the
   *  `prev` projection is read from its bucket. */
  readonly profile: string;
  /**
   * Default-branch git sync for this profile (#300). Herald owns the sync, so it
   * fetches + fast-forwards origin's default branch BEFORE reading `smithy status`
   * — that is what makes freshly-merged work (e.g. a merged cut's `tasks.md`)
   * surface in the next observation. The server always wires it for every
   * active profile (#601: there is no global off switch). It is optional here
   * only as a test seam; when absent the observation runs against the local
   * checkout as-is. A sync failure can fall back to the local checkout. A
   * Tessera failure aborts this profile only.
   */
  readonly syncDefaultBranch?: (repoPath: string, knownDefault?: string) => Promise<SyncResult | void>;
  /** No-fetch checkout read, so a FAILED sync still reports the last-known
   *  HEAD and position (#592). Optional; absent → those fields are null. */
  readonly checkoutStatus?: (repoPath: string, knownDefault?: string) => Promise<CheckoutStatus>;
  /** Clock for the sync status `at`; defaults to ISO now. */
  readonly now?: () => string;
  /** Called as soon as the sync attempt finishes, before the rest of the
   *  observation, so the sync timestamps stay current even if sensing throws. */
  readonly onSync?: (sync: RepoSyncStatus) => void;
}

export interface ObserveResult {
  /** Observation time (the snapshot ts). */
  observedAt: string;
  /** Wall-clock spent sensing the world. */
  durationMs: number;
  /** The change events appended this tick (empty when nothing changed). */
  appended: HeraldEvent[];
  /** This tick's default-branch sync status (#592), or null when no sync ran. */
  sync: RepoSyncStatus | null;
}

/** A semantic span describing one observed state change. */
export interface ChangeSpan {
  /** Low-cardinality span name, e.g. `"herald.pr.merged"`. */
  readonly name: string;
  /**
   * The slice id when the change is slice-scoped — the span nests as a child of
   * that slice's dispatch trace so it joins `legate.dispatch → hatchery.spawn`
   * for a unified per-slice debug view. Undefined for system-wide changes
   * (workers/queue/session), which stand alone.
   */
  readonly dispatchKey?: string;
  readonly attributes: Attributes;
}

function prUpper(pr: unknown): string | undefined {
  const state = (pr as { state?: unknown } | undefined)?.state;
  return typeof state === "string" ? state.toUpperCase() : undefined;
}

/**
 * Map a diff'd change body to a semantic span — named for *what changed* (so a
 * Tempo timeline reads "pr.opened → pr.merged", not eight identical "observe"
 * lines). Slice-scoped changes carry `dispatchKey` so they nest in the slice's
 * dispatch trace. Returns undefined for bodies that should not be spanned.
 *
 * `prev` is the projection BEFORE this tick's appends, so the PR state
 * transition (none/open → merged/closed) can be resolved for the span name.
 */
export function describeChangeSpan(
  prev: SystemState,
  body: EventBody,
): ChangeSpan | undefined {
  switch (body.type) {
    case "slice.pr.changed": {
      const pr = body.pr as { number?: number } | undefined;
      const newState = prUpper(body.pr);
      const priorState = prUpper(prev.slices[body.sliceId]?.pr);
      let name = "herald.pr.changed";
      if (newState === "MERGED") name = "herald.pr.merged";
      else if (newState === "CLOSED") name = "herald.pr.closed";
      else if (newState === "OPEN" && priorState !== "OPEN") name = "herald.pr.opened";
      const attributes: Attributes = { "march.slice_id": body.sliceId };
      if (typeof pr?.number === "number") attributes["march.pr_number"] = pr.number;
      if (newState) attributes["march.pr_state"] = newState;
      return { name, dispatchKey: body.sliceId, attributes };
    }
    case "slice.output.changed":
      return {
        name: "herald.output.changed",
        dispatchKey: body.sliceId,
        attributes: {
          "march.slice_id": body.sliceId,
          "march.output_error": Boolean(body.recentOutput?.error),
        },
      };
    case "session.changed":
      return {
        name: "herald.session.changed",
        attributes: {
          "march.session_id": body.session.id,
          "march.session_present": body.session.present,
          ...(body.session.status ? { "march.session_status": body.session.status } : {}),
        },
      };
    case "workers.changed":
      return {
        name: "herald.workers.changed",
        attributes: {
          "march.workers_running": body.workers.running,
          "march.workers_idle": body.workers.idle,
          "march.workers_error": body.workers.error,
        },
      };
    case "smithy.queue.changed":
      return {
        name: "herald.queue.changed",
        attributes: {
          "march.queue_dispatchable": body.dispatchable,
          "march.queue_blocked": body.blocked,
          "march.queue_total": body.total,
        },
      };
    default:
      // heartbeat / state.* are not emitted by the observer; nothing to span.
      return undefined;
  }
}

/**
 * Run one observation tick: read the current projection, sense the world, diff,
 * and append one event per delta to the log (stamped with the observation ts).
 * The store's hot projection advances as a side effect of each append. Returns
 * the appended events + timing so the server can update `/status` and metrics.
 *
 * Telemetry-wise this tick emits a span PER state change (not per tick), named
 * for what changed (`herald.pr.merged`, …). Slice-scoped changes nest in the
 * slice's dispatch trace so a "stuck task" investigation reads as one trace
 * across legate/hatchery/herald. A quiet tick emits nothing; a failed tick emits
 * one errored `herald.observe.failed`. All no-ops when telemetry is disabled.
 *
 * Since the cutover (#176) Herald learns which slices to observe from its OWN
 * projection (`prev`, fed by the legate's `slice.dispatched` transition events)
 * rather than reading the legate's `state.json` — {@link senseObserved} takes the
 * projection and reads the live PR/output for each non-terminal slice.
 */
/**
 * Run this profile's default-branch sync before the observation read (#300).
 * The server always wires `deps.syncDefaultBranch` (#601). The sync is
 * best-effort for transport or checkout failures, which leave the tick to
 * observe the local checkout. Tessera failures abort the profile tick before
 * it can emit observations. No-op when the sync isn't wired (tests) or the
 * repo path is unknown.
 *
 * A failure is made LOUD on every channel (#301 live-validation: the original
 * silence is exactly how the bug hid). It hits (1) the structured warn log
 * (`herald.jsonl` + OTLP), (2) the `march.herald.sync{outcome="error"}` metric
 * (queryable in Grafana), and (3) the process stderr so `docker logs march-herald`
 * surfaces it — because the service's pino logger writes only to a file/OTLP, not
 * the container's stdout/stderr. A success records `outcome="ok"` so a working
 * sync is visible too.
 */
async function syncDefaultBranchBeforeObserve(deps: ObserverDeps): Promise<RepoSyncStatus | null> {
  if (!deps.syncDefaultBranch) return null;
  const repoPath = deps.senseDeps.meta.repo?.path;
  if (typeof repoPath !== "string" || repoPath.length === 0) return null;
  const started = Date.now();
  const at = (deps.now ?? (() => new Date().toISOString()))();
  const knownDefault = deps.store.projectionFor(deps.profile).repoSync?.defaultBranch ?? undefined;
  try {
    const result = await deps.syncDefaultBranch(repoPath);
    recordHeraldSync("ok");
    return {
      ok: true,
      defaultBranch: result?.default_branch ?? knownDefault ?? null,
      head: result?.head ?? null,
      originHead: result?.origin_head ?? null,
      behind: result?.behind ?? null,
      ahead: result?.ahead ?? null,
      at,
    };
  } catch (err) {
    recordHeraldSync("error");
    // Errored span for the failed sync (a timed-out step included), since the
    // tick carries on and `herald.observe.failed` never sees it.
    startHeraldSpan({
      name: "herald.sync.failed",
      startTimeMs: started,
      attributes: {
        "march.profile": deps.profile,
        "march.failure_stage": "default_branch_sync",
        "march.sync.timed_out": (err as { killed?: boolean } | null)?.killed === true,
      },
    }).end({ error: true });
    if (err instanceof TesseraClientError) {
      // The observation still aborts, but report the failed attempt first so the
      // sync timestamps stay current. Only the protocol code, never raw text.
      deps.onSync?.({
        ok: false,
        defaultBranch: knownDefault ?? null,
        head: null, originHead: null, behind: null, ahead: null,
        error: `tessera: ${err.code}`,
        at,
      });
      throw err;
    }
    // The legacy path's error echoes the git argv, which carries the GitHub token
    // from gitHubAuthConfigArgs. Mask it before it reaches any log channel.
    const detail = redactGitCredentials(err instanceof Error ? err.message : String(err));
    const message = `default-branch sync failed for ${deps.profile}: ${detail} — observing against stale local repo`;
    deps.senseDeps.warn?.(message);
    // Bypass the file-only pino logger so the failure is visible in `docker logs`.
    process.stderr.write(`[herald] ${message}\n`);
    let last: CheckoutStatus | null = null;
    try {
      last = deps.checkoutStatus ? await deps.checkoutStatus(repoPath, knownDefault) : null;
    } catch {
      last = null;
    }
    return {
      ok: false,
      defaultBranch: last?.default_branch ?? knownDefault ?? null,
      head: last?.head ?? null,
      originHead: last?.origin_head ?? null,
      behind: last?.behind ?? null,
      ahead: last?.ahead ?? null,
      error: detail.slice(0, 500),
      at,
    };
  }
}

export async function runObservation(deps: ObserverDeps): Promise<ObserveResult> {
  const prev = deps.store.projectionFor(deps.profile);
  // Herald owns the default-branch sync (#300): pull origin's default branch
  // BEFORE the read so a freshly auto-merged cut's `tasks.md` surfaces in this
  // tick's `smithy status` (rather than drifting behind until an operator pulls).
  // Always wired by the server (#601). The service isolates failures by profile.
  const tickStarted = Date.now();
  try {
    const sync = await syncDefaultBranchBeforeObserve(deps);
    if (sync) deps.onSync?.(sync);
    // #592: record the checkout's sync status in the fold only when it changes,
    // so the legate (and the console) can see HEAD / commits behind without a
    // per-tick event. Appended before the read; diffObserved ignores repoSync.
    const syncEvents: HeraldEvent[] = [];
    if (sync && repoSyncChanged(prev.repoSync, sync)) {
      syncEvents.push(
        deps.store.append({ source: "herald", ts: sync.at, profile: deps.profile, type: "repo.sync.changed", sync } as AppendEventInput),
      );
    }
    const started = Date.now();
    const loop = await senseObserved(deps.senseDeps, prev);
    const senseEndMs = Date.now();
    const durationMs = senseEndMs - started;

    const bodies = diffObserved(prev, { ...loop, mergePolicy: deps.mergePolicy });
    // Resolve span descriptors from the pristine `prev` BEFORE the append loop
    // mutates the hot projection (so PR-state transitions read correctly).
    const spans = bodies.map((body) => describeChangeSpan(prev, body));

    const appended: HeraldEvent[] = [...syncEvents];
    bodies.forEach((body, i) => {
      appended.push(
        deps.store.append({ source: "herald", ts: loop.ts, profile: deps.profile, ...body } as AppendEventInput),
      );
      const change = spans[i];
      if (change) {
        startHeraldSpan({
          name: change.name,
          dispatchKey: change.dispatchKey,
          // `march.profile` is a span ATTRIBUTE (cardinality-tolerant), never a
          // metric label — keeps the low-cardinality metric contract intact.
          attributes: { ...change.attributes, "march.profile": deps.profile },
          startTimeMs: started,
        }).end({ endTimeMs: senseEndMs });
      }
    });
    return { observedAt: loop.ts, durationMs, appended, sync };
  } catch (err) {
    startHeraldSpan({
      name: "herald.observe.failed",
      startTimeMs: tickStarted,
      attributes: { "march.profile": deps.profile },
    }).end({
      error: true,
    });
    throw err;
  }
}
