# Observability

March emits OpenTelemetry traces, metrics, and logs so you can answer three
questions about the autonomous dispatch loop:

1. **Spawn success rate** — what fraction of dispatched spawns exit cleanly?
2. **Spawn runtime** — how long do spawns take, by backend and task type?
3. **Per-dispatch lineage** — what happened to one unit of work, across the three
   separate processes that touch it (the loop, the spawn orchestrator, the
   in-container agent)?

Telemetry is **opt-in and a complete no-op unless `MARCH_OTEL=1`**. A missing or
down collector can never fail a command — emitters are best-effort behind short
timeouts, and the spawn sandbox's argv is byte-for-byte identical whether
telemetry is on or off.

## The stack: `otel-lgtm`

[`docker/otel-lgtm.docker-compose.yml`](../docker/otel-lgtm.docker-compose.yml)
runs Grafana's all-in-one [`grafana/otel-lgtm`](https://github.com/grafana/docker-otel-lgtm)
image: Grafana + an OpenTelemetry Collector + **T**empo (traces) + **L**oki
(logs) + Prometheus/Mimir (**G**rafana **M**etrics). Datasources are
auto-provisioned; March's dashboard is provisioned on top (see below).

```bash
docker compose -f docker/otel-lgtm.docker-compose.yml up -d
open http://localhost:3000      # Grafana — default login admin/admin
```

Exposed ports: Grafana `3000`, OTLP gRPC `4317`, OTLP HTTP `4318`. **Do not
expose these on a public interface.** Persistence is via named volumes, so
dashboards/metrics/traces survive a restart; `docker compose ... down -v` wipes
them.

The compose declares a `march` network. It's the seed of the eventual
multi-container stack — a containerized loop / hatchery / Herald can join it and
reach the collector at `otel-lgtm:4318`.

## Turning telemetry on

| Variable | Default | Meaning |
|---|---|---|
| `MARCH_OTEL` | unset | Master switch. Telemetry is active **only** when set to `1`. |
| `MARCH_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | OTLP/HTTP base endpoint. `MARCH_OTEL_ENDPOINT` wins if both are set. |
| `MARCH_OTEL_SERVICE_NAME` | `march` | `service.name` resource attribute for the orchestrator's spans/metrics. The Legate loop's own spans always report `service.name=march-legate`; the Hatchery service container sets `march-hatchery`. |
| `MARCH_HATCHERY_URL` | `http://localhost:8080` | Base URL the `march hatchery spawn` thin client posts to. |
| `MARCH_HATCHERY_PORT` | `8080` | Port the `march hatchery serve` service listens on. |
| `MARCH_HATCHERY_LOG_DIR` | `~/.march/logs` | Directory for the service's JSONL log file (`hatchery.jsonl`). |

How each emitter reaches the collector:

- **`march` CLI on the host** → `http://localhost:4318`
- **a spawn sandbox** (bridge network) → `http://host.docker.internal:4318`
  (the orchestrator injects this plus a W3C `traceparent` into the container)
- **a containerized legate loop** → `http://host.docker.internal:4318`, or
  `http://otel-lgtm:4318` when the container is attached to the `march` network

### Enabling it for a Legate deployment

The Legate loop freezes its telemetry config into its meta file at
`march legate init` time (so the loop service container needs no env at
runtime). The loop dispatches by POSTing to the Hatchery service over HTTP
(`MARCH_HATCHERY_URL`), and that service emits its own spawn telemetry. So **set
the env before `init`, and keep it set in the environment the loop runs in**:

```bash
export MARCH_OTEL=1
export MARCH_OTEL_ENDPOINT=http://otel-lgtm:4318   # endpoint reachable from the loop container
march legate init …            # freezes endpoint + enabled into loop meta
```

- **Managed container (the only loop runtime):** the loop runs as a service
  (`march legate loop`, one Hatchery-managed container per profile, no agent-deck
  session for the loop). `MARCH_OTEL*` / `OTEL_EXPORTER_OTLP_ENDPOINT` are
  forwarded into the container, but the endpoint must be reachable from *inside*
  it — use `http://host.docker.internal:4318` (or `http://otel-lgtm:4318` on the
  `march` network). Run `init` with the **same** endpoint the container will use,
  so the loop's frozen config matches its runtime network. (The service also
  reconciles env from the frozen `meta.otel` at startup, so a meta written with
  telemetry on lights up the SDK without re-setting the env.)

## What gets emitted

### Traces — one trace per dispatched unit of work

The trace id is hashed deterministically from the slice id
(`trace id = sha256("march.trace:" + sliceId)[:32]`), so spans emitted by three
separate processes with no shared in-memory context still land in one trace.
`legate.dispatch` claims the deterministic root span id
(`sha256("march.span:" + sliceId)[:16]`); everything else nests beneath it.
render / mark / cut / forge stay **separate** traces — there is no work-item
grouping.

| span | emitted by | where |
|---|---|---|
| `legate.dispatch` | Legate loop | loop service (`emitLoopSpan`, `src/observability/loop-spans.ts`; classified by `maybeEmitLoopSpan` in `src/legate/loop/runtime.ts`) |
| `legate.babysit` | Legate loop | loop service |
| `legate.cleanup` | Legate loop | loop service |
| `legate.relaunch` | Legate loop | A Steward was re-attached to a slice whose session is gone (errored when the relaunch failed). `march.relaunch.phase` = `pr` \| `review` \| `publish` \| `adopt`: what it was re-attached to. `pr` is an adopted pull request. The other three are an `implementing` slice with none yet: no review verdict (`review`), an approving verdict (`publish`), or a pull request already reported or observed (`adopt`) |
| `legate.dependency-merge` / `legate.dependency-unblock` | Legate loop | Dependabot auto-merge and its conflict ladder (#573). Not slices: one root trace per PR (`<processor>-dependency-pr-<n>`); errored on a `*-failed` action or an escalation |
| `legate.review.request` | Legate loop | A configured reviewer request was made, deferred or refused. The slice child span records the reviewer, verb, reason and outcome. Failures, cap exhaustion and unavailable identity mark it errored |
| `legate.operator.<action>` | Legate loop | An operator lever on the Legate API (#593): `recover`, `merge`, `relaunch`, `resend_threads`, `tick`, `pause`, `resume`. Carries `march.operator` and `march.operator.action`. A child of the slice trace for slice levers, a root for the profile levers. Errored on refusal. Respond and requeue keep `legate.respond` / `legate.requeue.request` and add `march.operator`. `recover` and `legate.requeue.request` also carry `march.remediation`, the remediation `GET /escalations` was serving when the operator acted (`requeue`, `retry_now`, `respond`, `relaunch`, `recover`, `none`, or `unescalated`), and the requeue request span carries `march.requeue.confirmed` |
| `legate.operator-merge` | Legate loop | The tick's execution of an accepted merge-now request (#593): the squash-merge, or a refusal/failed merge (errored, with `march.error` and `march.failure_stage` = `precondition`, `read` or `merge`). `legate.operator.merge` records only the API's acceptance |
| `legate.pr-label` | Legate loop | Owned PR label reconciliation (`march:opened` / `march:needs-human`, `pr-label-added` / `pr-label-removed`). Nested on the slice's trace when the PR is slice-linked, else a per-loop trace; errored on `pr-label-failed`. Kill switch `MARCH_LEGATE_PR_LABELS=0` |
| `hatchery.spawn` | orchestrator | `runHatcherySpawn`. A failed spawn carries `march.failure_class` and `march.retry_policy` (the launch-failure class the legate's retry follows: `auto`, `adopt`, `operator`, `until_input_changes`) |
| `hatchery.canary` | orchestrator | `runCanarySpawn`: the canary spawn, a root of its own trace keyed by its id (`canary-<date>-<hex>`), with `march.backend`, `march.spawn_id` and `march.canary = true`. Its children are the same `image.build`, `spawn.start` and `spawn.end` spans a spawn emits, from the same `runSpawnWorker`. Errored on failure with `march.failure_class`, `march.failure_stage` and, where set, `march.canary.detail` (`credential_missing`, `canary_line_missing`); the recorded exception carries the class's fixed text, never subprocess output |
| `legate.dispatch.held` | Legate loop | errored child span on the slice trace when a launch failure is held, not retried (`march.failure_class`, `march.retry_policy`): a diverged-branch collision waiting for the operator, an agent that declined, or an open PR to adopt |
| `legate.dispatch.backoff` | Legate loop | errored child span on the slice trace when an `auto` launch failure is put on backoff (`march.failure_class`, `march.retry_policy`, `march.retry_at`). `march.retry_at` is the next attempt; the same time rides on `slice.escalated.retryAt`, so it survives a legate restart |
| `legate.dispatch.rearm` | Legate loop | an `agent_declined` hold re-armed because its task file or parent spec changed on the default branch, or (`march.rearm=operator`) because an operator pressed Retry now; the next span is the single re-dispatch |
| `legate.recovery.retry_now` | Legate loop | an operator recover on an `agent_declined` hold re-armed it once (launch-failure recovery step 3); no teardown |
| `legate.recovery.refused` | Legate loop | errored child span: the recovery ladder's rung 3 refused to reclaim a no-PR slice's workspace (`march.recovery.refusal`: `unpushed_work`, `unverified`, or `teardown_failed` after 3 attempts), by its own check or by Brood's re-check of `expectDiscard {branch, headSha: null}`. The commits are never deleted; only a Brood compare-and-delete refusal comes after the worktree step, so the worktree may be gone. After `unpushed_work`, `GET /escalations` serves "Discard and requeue" naming the commits; `unverified` and `teardown_failed` record no commits, so it serves the remediation for the slice's other state (such as "Requeue" or "Retrying automatically") |
| `legate.requeue.refused` | Legate loop | errored child span: a confirmed requeue (`expectDiscard`) was refused because the branch's unpushed head no longer matched what the operator confirmed (`march.requeue.refusal=discard_moved`), either by the legate's own check or by Brood's re-check (`brood.teardown.discard_check`). The commits are kept; only a Brood compare-and-delete refusal comes after the worktree step, so the worktree may be gone |
| `spawn.start` | orchestrator | container create/start |
| `spawn.end` | orchestrator | `waitForSpawnContainer` |
| `steward.apply` | orchestrator | Steward patch application with `march.patch.*` diff stats and a bounded failure code. The patch is staged in the Steward's checkout, not committed |
| `steward.send` | orchestrator | The handoff: the one prompt asking the Steward to review the staged change, with `march.slice_id`, `march.spawn_id`, `march.branch`, `march.steward.skill` (`march-steward:steward-review`) and `march.steward.handoff_mode` (`review` for a dispatch the Legate tracks: a slice id and the Legate's attempt id; `standalone` for any other dispatch, including an operator's `march hatchery spawn --slice-id`, whose one prompt asks the Steward to review and open the pull request in the same turn, with no `march steward report`). It is the last Hatchery span of a successful dispatch besides `steward.integration.persist`: Hatchery emits no commit, push, review or pull request span. Errored when Castra does not accept the prompt; the root then carries `march.failure_stage = steward_send` |
| `spawn.rollback` | orchestrator | the rollback of a failed spawn, as one span tagged with `march.failure_stage`. `march.rollback.steward_kept` (boolean) is true when the Steward had already been prompted and the handoff could not be recorded in Brood: its session, checkout and branch are kept, and only the container and image are removed. The Legate then reads Brood's record: it proceeds if the handoff was recorded, and otherwise confirms the failure and removes that Steward |
| `spawn.self_heal` | orchestrator | orphan-branch cleanup after a `manager.launch` "branch already exists" collision — carries `march.self_heal.verdict` (#243) |
| `spawn.exec` | **inside the sandbox** | wrapped backend entrypoint |
| `brood.teardown.discard_check` | Brood | child of `brood.teardown` on a guarded teardown (`expectDiscard`): Brood re-reads what deleting the branch would lose after every writer is stopped and before any Git step. Carries `march.teardown.refusal` = `none`, `discard_moved` (unpushed work nobody confirmed, or a different branch) or `unverified` (git could not answer); errored on a refusal. A refusal at the check keeps the worktree and the branch; the compute and stewards that teardown already removed stay removed. A compare-and-delete that finds the branch moved after the check sets `march.teardown.refusal=discard_moved` on `brood.teardown.branch`; the worktree is gone by then, the branch and its commits are kept. `brood.teardown` carries the same attribute whenever it refused. `march.teardown.refusal` holds no SHA; short SHA prefixes appear only in free text: `march.teardown.detail`, the `teardown.branch` event's `detail` on `brood.teardown`, and the response |

The human `march spawn dispatch` path emits `spawn.dispatch` → `spawn.start` /
`spawn.end`.

**Failed-spawn handling** also shows up as traces. The loop tags every dispatch
span with `march.dispatch_mode`:

- `spawn` — a normal codex spawn.
- `recovery` — a recovery codex spawn after a prior dispatch failed
  (`<sliceId>-recovery-N`). It is its own dispatched unit of work, so it gets its
  own trace and the recovery spawn's `hatchery.spawn` / `spawn.*` spans nest
  beneath it.
- `direct_steward` — the no-spawn direct-steward fallback (`<sliceId>-direct`).
  There is no codex container, so the trace is just the root span.

A dispatch whose **launch throws** (the orchestrator never runs) is recorded as
an **errored** `legate.dispatch` span carrying `march.error`, so the failure
still surfaces as a trace even though no `hatchery.spawn` was ever emitted.

Every span also carries `march.profile` — see [Profiles](#profiles-isolating-testinteg-telemetry).

#### Herald observation spans

Herald joins the same per-slice trace from the **observe** side. It emits one
span *per state change it detects* — named for **what changed**, never a generic
per-tick "observe" (a timeline of eight identical `herald.observe` lines tells
you nothing):

| span | when |
|---|---|
| `herald.pr.opened` / `herald.pr.merged` / `herald.pr.closed` / `herald.pr.changed` | a slice's PR state changed (name picked from the new state vs. the prior projection) |
| `herald.output.changed` | a slice's recent session output changed (`march.output_error=true` when it carries a login/error) |
| `herald.session.changed` | a worker session appeared / changed status / disappeared |
| `herald.workers.changed` / `herald.queue.changed` | worker bucket counts or the smithy readiness queue moved |
| `herald.steward.review` | a Steward reported its review verdict with `march steward report review` (`march.steward.verdict`; errored for `failed`). Errored with `march.steward.refusal = superseded_attempt` when the report names a dispatch attempt that is not the slice's current one, or arrives while a recovery is replacing the slice's dispatch, and with `recovered_slice` when the slice was recovered; nothing is recorded |
| `herald.steward.published` | a Steward reported the pull request it opened with `march steward report published` (`march.pr_number`, `march.commit_sha`, `march.branch`). A refused result is errored and carries `march.steward.refusal`: `steering_not_held` (with `march.steward.verdict = steering`) when the slice's verdict is `steering` and the pull request is not a draft carrying `march:needs-steering`, `superseded_attempt` when the report names a dispatch attempt that is not the slice's current one or arrives while a recovery is replacing the slice's dispatch, `recovered_slice` when the slice was recovered, `foreign_repository` when the pull request is not in the profile's repository, and `foreign_branch` when the pull request's head branch is not the slice's |
| `herald.observe.failed` | the tick threw (errored span) |
| `herald.sync.failed` | the default-branch sync failed or a step timed out (errored span; `march.sync.timed_out`). An ordinary failure lets the tick observe the local checkout; a `TesseraClientError` aborts that profile's tick after the span |
| `herald.request` | an inbound mutation (`POST /events`) or a `5xx` only |

The two `herald.steward.*` spans are not observations: the Steward pushes them,
and they are counted in `march.herald.steward_results` (`march_herald_steward_results_total`)
by `kind` (`review`, `published`), `outcome` (the verdict, `published`, or
`refused` for a result of either kind that Herald turned away with a 409) and `profile`. Each registered profile's series start at 0, so `increase()` counts a profile's first result. A result refused with a 400 or 404, or posted to `POST /events`, is not counted and has no span. Between them the Legate's `legate.babysit` span with
`march.action = steward-publish` marks the prompt that asked for publication
(`march.steward.verdict` carries the verdict it answered); `steward-publish-failed`
and `steward-review-failed` are errored.

**Slice-scoped** changes (`herald.pr.*`, `herald.output.changed`) carry
`march.slice_id` and nest as **children** of that slice's dispatch trace via
`traceIdForDispatch(sliceId)` ([`src/observability/herald-trace.ts`](../src/observability/herald-trace.ts)),
so a single slice's trace reads end-to-end across `legate.dispatch → hatchery.spawn
→ steward.send → herald.pr.merged`. **System-wide** changes
(workers/queue/session) have no dispatch trace and stand alone. The semantic
name→event mapping lives in `describeChangeSpan`
([`src/herald/observe/observer.ts`](../src/herald/observe/observer.ts)).

Two deliberate properties:

- **Change-driven, like the event log itself.** A no-change tick emits *nothing*;
  Herald spans appear only on activity. The high-frequency `GET /events` drain and
  health polls are likewise left to the RED metrics, not traced. (Liveness is the
  heartbeat metric, not a per-tick span.)
- **Herald never originates a dispatch trace.** Its slice spans are always
  children pointing at `spanIdForDispatch(sliceId)` — they never claim that id —
  so `legate.dispatch` stays the sole root. The one exception: if the legate
  restarts mid-slice its root span is not re-emitted, so later Herald spans on
  that slice show against a missing root.

#### Herald break-glass admin endpoint (`POST /admin/events`, #265)

When a since-fixed bug leaves the fold in a state the current code cannot reach
naturally (e.g. a pre-#213 slice with an empty `worker_session_id`), the operator
authors the missing event **through the normal pipeline** rather than hand-editing
the sqlite log or growing dead auto-heal code in the legate loop. `POST
/admin/events` validates the inner event against the same discriminated-union
validator `POST /events` uses (plus the two typed Steward results,
`slice.steward.review` and `slice.steward.published`, which `POST /events`
refuses with a 403: a Steward sends them to the `/steward-report/*` routes, and
an operator's correction comes through here), allocates a `seq` from Herald's single sequencer,
stamps the row with audit columns (`admin`/`operator`/`note`), and appends a paired
forensic `admin.event.appended` audit row. The corrective event then folds by its
own type — identically to a producer-emitted one — and the reducer ignores the
audit row.

- **Gate.** The endpoint is gated on `MARCH_HERALD_ADMIN_TOKEN`. **Unset → the
  route 404s and is invisible** (prod leaves it unset; the token is read per
  request, so a long-lived Herald is armed/disarmed without a restart). Set but the
  `Authorization: Bearer …` is missing/wrong → 401. It is a *separate* token from
  any legate/observer credential.
- **Observability.** Each append increments `march.herald.admin.events`
  (`march_herald_admin_events_total`, labelled `event_type`) and writes a pino
  `info` line carrying the operator + note. The mutation is also spanned as
  `herald.request` like any other `POST`.
- **Operator workflow.** Set the token for the intervention window only, then unset
  it again:
  ```bash
  export MARCH_HERALD_URL=http://localhost:8818
  export MARCH_HERALD_ADMIN_TOKEN=<token also set on the herald container>
  march herald admin event \
    --profile march \
    --type slice.steward.attached \
    --slice-id 01-spawn-f5-s2-cut \
    --session-id e3bde73d-1779515948 \
    --worktree-path /home/jmbattista/Development/WorkTrees/March/feature-smithy-cut-01-spawn-f5-s2 \
    --branch smithy/cut/01-spawn-f5-s2 \
    --note "legacy slice pre-#213; unstick PR #240"
  ```
  The CLI echoes the JSON body and prompts for confirmation (`--yes` to skip),
  prints the appended seq, and the next legate tick picks up the populated
  `worker_session_id`. Adding the token to `docker/herald.docker-compose.yml` is
  the commented-out `MARCH_HERALD_ADMIN_TOKEN` line — uncomment, recreate the
  container, do the intervention, then comment it out and recreate again.

### Metrics

Tagged `{backend, task_type, profile, outcome}`. `spawn_id` / `slice_id` are
deliberately **not** metric labels — per-spawn detail lives in traces, and
keeping ids out of labels bounds cardinality.

| OTel instrument | Prometheus series | Meaning |
|---|---|---|
| `march.spawn.runs` (counter) | `march_spawn_runs_total` | spawn dispatches by outcome |
| `march.spawn.duration` (histogram, `s`) | `march_spawn_duration_seconds_{bucket,count,sum}` | spawn wall-clock duration |
| `march.spawn.agent_failures` (counter) | `march_spawn_agent_failures_total` | agent-level spawn failures by `{backend, profile, reason}` |
| `march.spawn.tokens.{input,cached_input,output,reasoning}` (counters) | `march_spawn_tokens_*_total` | agent token usage by `{backend, profile, task_type}` |

`outcome` is `success` (container exit 0) or `failure`. `reason` is the bounded
agent-failure class — `auth` / `rate_limit` / `timeout` / `other` — classified
from the codex output by [`agent-output.ts`](../src/observability/agent-output.ts).
`reason="auth"` (codex "refresh token already used") is the **agent-is-down**
signal: it drives the codex-auth-down alert and the legate's dispatch
circuit-breaker (`march_legate_spawn_effective_cap` / `march_legate_spawn_breaker_open`,
see the legate metrics), which collapses the effective spawn cap to 0 so the loop
stops flooding doomed spawns until the agent is re-authenticated. Token counters
are recorded from the codex `turn.completed` usage line on successful spawns.

#### Hatchery service metrics

The Hatchery service (see [Hatchery as a service](#hatchery-as-a-service)) emits
its own instruments, defined in
[`src/observability/hatchery-metrics.ts`](../src/observability/hatchery-metrics.ts).
Labels stay low-cardinality — `route` is the route **template** (`/spawns/:id`),
never the concrete path.

| OTel instrument | Prometheus series | Meaning |
|---|---|---|
| `march.hatchery.requests` (counter) | `march_hatchery_requests_total` | HTTP requests by `{route, method, outcome}` (`outcome` = `success` for 2xx/3xx, else `error`) |
| `march.hatchery.request.duration` (histogram, `s`) | `march_hatchery_request_duration_seconds_{bucket,count,sum}` | HTTP request latency |
| `march.hatchery.dispatches` (counter) | `march_hatchery_dispatches_total` | spawn dispatch jobs by `{backend, task_type, profile, outcome, reason}` (`outcome` = `success`/`failure`; `reason` = the low-cardinality failure code — a Hatchery GitHub code such as `tessera:unconfigured`, or `worker_exit`/`patch_apply_failed`/`branch_collision`/`agent_declined`/`castra_error`/`docker_error`/`timeout`/`other`, or an integration reason such as `handoff_failed` (the review prompt could not be delivered) — and `none` on success; a failure whose throw site knew its launch-failure class reports that class's code; a service spawn derives the class from the error type and stage, so a Docker, Castra, Tessera or spawn-record failure is named, not `extraction_rejected`; the Hatchery dashboard's *Dispatch failures by reason* panel breaks failures down by this label) |
| `march.hatchery.ready` (gauge, no unit) | `march_hatchery_ready` | `1`/`0` per readiness `{check}` = `docker` (the daemon answered) / `castra` / `github`, and per `{check, backend}` = `spawn_image` (the backend's base image is built; omitted while the daemon cannot be asked) / `agent_credential` (its credential is present), with `backend` = `codex` or `claude-code`. All as of the last `/readyz`, which the legate polls every tick. Panels: the Hatchery dashboard's Readiness row |
| `march.hatchery.spawn.consecutive_failures` (gauge, no unit) | `march_hatchery_spawn_consecutive_failures` | finished spawn jobs that failed in a row since the last success (`/readyz` goes `degraded` at 2, `down` at 5) |
| `march.hatchery.parked_spawns` (gauge, no unit) | `march_hatchery_parked_spawns` | parked failed spawns per `{profile, worktree}` (`worktree` = `missing`/`clean`/`dirty`/`foreign`/`unknown`). `worktree="dirty"` counts parks holding uncommitted worker patches, which the parking cap never removes and nothing recovers (`march hatchery parked --dirty` lists them). Refreshed every 5 minutes |
| `march.hatchery.canary.runs` (counter) | `march_hatchery_canary_runs_total` | finished canary spawns by `{backend, outcome, failure_class}` (`outcome` = `success`/`failure`; `failure_class` = the launch-failure class, `none` on success). A canary is never counted in `march_hatchery_dispatches_total`, `march_spawn_runs_total` or `march_hatchery_active_spawns` |
| `march.hatchery.canary.last_success_timestamp_seconds` (gauge, no unit) | `march_hatchery_canary_last_success_timestamp_seconds` | Unix time of the last passing canary, per `{backend}`; absent until one passes. The *Canary spawn stale* alert fires when it is older than twice the interval |
| `march.hatchery.canary.expected_since_timestamp_seconds` (gauge, no unit) | `march_hatchery_canary_expected_since_timestamp_seconds` | Hatchery's start time, per `{backend}` the timer runs. The stale alert counts from it for a backend that has never passed, so one backend's passes never hide another that never passes |
| `march.hatchery.canary.interval_seconds` (gauge, no unit) | `march_hatchery_canary_interval_seconds` | the canary timer's interval (`MARCH_HATCHERY_CANARY_INTERVAL_SECONDS`, default 21600; `0` = off) |
| `march.hatchery.active_spawns` (up/down) | `march_hatchery_active_spawns` | spawn jobs currently executing |
| `march.hatchery.uptime` (gauge, `s`) | `march_hatchery_uptime_seconds` | service process uptime |
| `march.hatchery.heartbeat` (counter) | `march_hatchery_heartbeat_total` | liveness tick (every 15s) |

`march.hatchery.dispatches` is the **async** dispatch outcome, distinct from the
HTTP request metric: `POST /spawns` returns `202` (an HTTP success) and the job
runs in the background, so a dispatch that *fails* never shows up in
`march_hatchery_requests_total`. The dashboard's "Dispatch error rate" panel
reads this counter so failed spawns surface even though the HTTP response was a
202. Its `reason` label names the failure class, so a stack-wide outage (the
2026-11-22 `tessera:unconfigured` incident) reads as one series.

**Readiness, not liveness.** `march_hatchery_heartbeat_total` only proves the
process is up — it stayed green through five hours of 100% spawn failures. The
readiness gauges above, and the legate-side `march_stack_service_state` below,
answer "can Hatchery spawn". Hatchery `GET /readyz` carries the same facts with
human `reasons` (contract: `docs/subsystems/hatchery/contract.md`).

#### Stack service readiness (legate probe)

The legate probes every stack service once per tick (Hatchery/Brood/Castra
`/readyz`, Herald `/healthz`, Tessera `/status`; 2s timeout each, never breaking the
tick), caches the result for `GET /status` → `services`, and emits:

| OTel instrument | Prometheus series | Meaning |
|---|---|---|
| `march.stack.service.state` (gauge, no unit) | `march_stack_service_state` | one series per `{service, state}` — `service` ∈ `castra`/`hatchery`/`brood`/`herald`/`tessera`, `state` ∈ `ok`/`degraded`/`down` — valued `1` for the current state and `0` for the others, so `max by (service) (march_stack_service_state{state="down"})` is the red signal. Tessera has no "not deployed" state: it is the only GitHub credential source, so not running, or running but unable to vend, is `down`. |

Defined in [`src/observability/loop-metrics.ts`](../src/observability/loop-metrics.ts)
(`recordStackServiceStates`), fed by
[`src/legate/loop/service-health.ts`](../src/legate/loop/service-health.ts).

#### Castra (interactive-sessions host)

The Castra service (`service.name=march-castra`) emits one counter + histogram
per API request, tagged with **low-cardinality labels only** —
`{route, method, status_class, profile, outcome}`. The matched route *pattern*
(e.g. `/v1/sessions/:id`) is the label, never the raw URL; session ids, branches,
and prompt bodies stay out of metrics (they belong in spans/logs).

| OTel instrument | Prometheus series | Meaning |
|---|---|---|
| `march.castra.requests` (counter) | `march_castra_requests_total` | API requests by route + outcome |
| `march.castra.request.duration` (histogram, `s`) | `march_castra_request_duration_seconds_{bucket,count,sum}` | API request wall-clock duration |
| `march.castra.heartbeat` (counter) | `march_castra_heartbeat_total` | Liveness ticks (one every 15s while serving) |
| `march.castra.uptime` (observable gauge, `s`) | `march_castra_uptime_seconds` | Process uptime of the Castra service |
| `march.castra.sends` (counter, no unit) | `march_castra_sends_total` | Session sends by `{profile, outcome}`; `outcome` = `delivered`/`refused` (agent-deck ran and refused: composer occupied)/`refused_cached` (failed fast in the refusal cooldown, agent-deck not run)/`not_found`/`failed` |
| `march.castra.refused_sessions` (observable gauge, no unit) | `march_castra_refused_sessions` | Sessions currently in their composer-refusal cooldown (5 min, or until the pane changes) |
| `march.castra.event_loop_lag_ms` (observable gauge, no unit) | `march_castra_event_loop_lag_ms` | The worst 5-second event-loop lag p99 in the last minute (`perf_hooks.monitorEventLoopDelay`), in ms; a peak, not a whole-minute p99. Over 2000 makes `/readyz` `down` |
| `march.castra.trust_dialogs` (counter, no unit) | `march_castra_trust_dialogs_total` | Claude directory-trust dialogs Castra found, by `{profile, outcome, trigger}`; `outcome` = `resolved`/`not_owned`/`failed`, `trigger` = `send_refusal`/`recover` |

**Readiness, not liveness.** On 2026-11-22 two stewards sat on Claude Code's
"Adding a new directory … trust?" dialog. Each send to them took ~15s in a
synchronous `agent-deck` call that froze Castra's event loop, so `/healthz` took
14s and every Hatchery spawn failed "Could not reach Castra", while heartbeat
and uptime stayed green. Castra now runs every child process async with a
timeout, and `GET /readyz` reports `degraded` (sessions in refusal cooldown, or
3+ failed sends in 5 minutes) or `down` (event-loop lag p99 over 2s). The
"Event-loop lag p99" and "Refused sessions / sends" tiles on the Castra
dashboard's Service-health row read these gauges. Contract:
`docs/subsystems/castra/contract.md`.

`outcome` is `success` (status < 500) or `failure`. Mutating requests
(`launch`/`send`/`set`/`remove`) also emit a `castra.<op>` span carrying
investigation-friendly attributes (these are span attributes, **not** metric
labels, so high-cardinality values are fine): `castra.session_id`,
`march.slice_id` (when the `x-march-slice-id` header is present),
`castra.branch` (launch), and a truncated `castra.message_preview` +
`castra.message_bytes` (send). When the caller passes `x-march-slice-id`, the
span keys off that dispatch slice id so it nests under the existing per-dispatch
trace; without it the span is a standalone root (the legate populating the slice
header on **all** sends — not just dispatch — and emitting the parent loop-action
span is a separate legate-side change).

When Castra finds Claude's directory-trust dialog on a steward's pane (after a
composer refusal, or during `POST /v1/sessions/recover`), it emits one
`castra.trust_dialog` span plus one log line carrying `castra.session_id`,
`castra.trust_dir`, `castra.trust_trigger` (`send_refusal`/`recover`) and
`castra.trust_outcome`. Castra answers "Yes, add it" only for its own steward
directory (`resolved`). A dialog for any other directory is left alone
(`not_owned`), and one Castra could not answer safely is `failed`; both are
errored spans. On a send, the span keys off the `x-march-slice-id` slice trace
when the caller set it.

`castra serve` also ships request logs through the OTLP pino logger
(`createCastraLogger`, `service.name=march-castra`) and starts a periodic
heartbeat — giving Castra the same Service-health row (heartbeat / uptime) and
Loki logs panel as the other services. Each `castra.<op>` emits one structured
log line carrying the span's `trace_id`/`span_id`, attached **explicitly** from
`DispatchTrace.spanContext()` — this codebase registers no OTel ContextManager,
so the pino `traceMixin` sees no active span and `context.with` can't propagate
one; explicit attach (the same approach as `emitLoopLog`) is what works. The
pino→OTel bridge then promotes those ids to the log record's trace context, which
is what makes Grafana's "Logs for this span" resolve for a `castra.*` span.

#### Loop heartbeat metrics

The loop **service** emits one set of heartbeat metrics per tick via the OTel SDK
([`src/observability/loop-metrics.ts`](../src/observability/loop-metrics.ts)),
tagged `{profile, conductor}` only (plus a bounded `state` on the workers gauge).
These answer "is the loop alive?" and "how deep is the queue?".

| OTel instrument | Prometheus series | Meaning |
|---|---|---|
| `march.legate.loop.up` (gauge) | `march_legate_loop_up` | `1` while alive; absence ⇒ down |
| `march.legate.loop.heartbeats` (counter) | `march_legate_loop_heartbeats_total` | completed ticks |
| `march.legate.tick.age` (gauge, `s`) | `march_legate_tick_age_seconds` | seconds since last tick (staleness) |
| `march.legate.tick.duration` (histogram, `s`) | `march_legate_tick_duration_seconds_{bucket,count,sum}` | tick wall-clock |
| `march.legate.queue.dispatchable` (gauge) | `march_legate_queue_dispatchable` | tasks the loop would dispatch this tick (ready − in-flight; #219) |
| `march.legate.queue.blocked` (gauge) | `march_legate_queue_blocked` | pending tasks blocked on deps |
| `march.legate.queue.total` (gauge) | `march_legate_queue_total` | total pending tasks |
| `march.legate.dispatch.items` (gauge) | `march_legate_dispatch_items` | dependency-free plan items by dispatch `decision` (#592): `dispatch`, `spawn_cap`, `paused`, `in_flight`, `recovery_due`, `recovery_backoff`, `held_operator`, `held_until_input_changes`, `held_adopt` (a launch failure that needs a change, not retried), `archived_merged`, `archived_closed`, `archived_other`; the per-item rows are on the legate's `GET /queue` |
| `march.legate.workers` (gauge) | `march_legate_workers` | worker sessions by `state` |
| `march.legate.slices` (gauge) | `march_legate_slices` | non-archived slices by lifecycle `stage` (#220) |
| `march.legate.slices.ready_to_merge` (gauge) | `march_legate_slices_ready_to_merge` | `pr-open` slices clean+mergeable, no threads owed (#220) |
| `march.legate.dispatch.actions` (counter) | `march_legate_dispatch_actions_total` | dispatch actions taken |
| `march.legate.dispatch.failures` (counter) | `march_legate_dispatch_failures_total` | dispatch failures |
| `march.legate.loop.actions` (counter) | `march_legate_loop_actions_total` | non-dispatch loop actions by `action`: `cleanup`, `ghost_cleanup`, `relaunch`, `babysit`, `steward_nudge`, `steward_stranded`, `steward_publish`, `steward_publish_failed`, `steward_review_failed` |
| `march.legate.dependency.unblock` (counter) | `march_legate_dependency_unblock_total` | Dependabot conflict-ladder steps (#573) by `outcome`: `recreate_requested`, `recreate_failed`, `escalated`, `escalate_failed`, `resolved`; labelled with `processor` |
| `march.legate.review.requests` (counter) | `march_legate_review_requests_total` | Review decisions by `reviewer` and `outcome` |
| `march.legate.review.rate_limited` (counter) | `march_legate_review_rate_limited_total` | Observed rate-limit hits by `reviewer` |
| `march.legate.operator.actions` (counter) | `march_legate_operator_actions_total` | Operator levers requested through the Legate API (#593), by `action` (`recover`, `respond`, `requeue`, `merge`, `relaunch`, `resend_threads`, `tick`, `pause`, `resume`) and `outcome` (`accepted` / `refused`). Who asked is in the event envelope and span, never a label |
| `march.legate.dispatch.paused` (gauge) | `march_legate_dispatch_paused` | `1` while an operator has paused fresh dispatch for the profile (#593) |
| `march.legate.pr_labels` (counter) | `march_legate_pr_labels_total` | Owned PR label reconciliations by `label` (`march:opened`, `march:needs-human`, `other`), `op` (`add`, `remove`, `unknown`) and `outcome` (`ok`, `failed`); labelled with `processor` |

> Gauges carry no `unit`: the OTel→Prometheus bridge exports a `unit: "1"`
> instrument with a `_ratio` suffix (e.g. `march_legate_loop_up_ratio`), which
> both mislabels a count and silently broke every gauge panel + the `$profile`
> dropdown (#205). Dimensionless counts/booleans are therefore declared without a
> unit so the exported series names match this table. The `steward_nudge` /
> `steward_stranded` action kinds (#212) make a runaway stranded-steward watchdog
> visible as a rate on the dashboard's **Stewards** row instead of only in the log
> file; per-steward detail (which steward, nudge count) stays in the logs/traces
> to keep the `action` label low-cardinality.

> **`dispatchable` is ready − in-flight (#219).** It is driven by the same dedup
> the dispatcher applies (`dispatchableReady` in
> [`src/legate/loop/pure/slice.ts`](../src/legate/loop/pure/slice.ts), shared with
> `dispatch.assess()`), not the raw `smithy status` ready count. Smithy keeps a
> slice in its ready layer until the slice's PR merges, so stewarded and escalated
> slices stay "ready" — counting them would over-report dispatchable. Escalated
> slices are in-flight (terminal until operator), so they surface in
> `march_legate_slices{stage="escalated"}`, not here.

> **`march_legate_slices{stage}` (#220)** is the work-by-stage view that
> `workers{state}` (keyed by Castra session status) cannot express. `stage` is a
> metric label — keep it the fixed lifecycle vocabulary (`hatchery-pending`,
> `implementing`, `pr-open`, `pr-in-fix`, `pr-resolving-conflicts`, `escalated`);
> the per-stage values sum to the loop's non-archived slice count. It powers the
> **Work Status** dashboard (below).

### Logs

The **Hatchery service** writes structured JSONL with pino to a log file
(`$MARCH_HATCHERY_LOG_DIR/hatchery.jsonl`, default `~/.march/logs/`) **and**, when
`MARCH_OTEL=1`, mirrors each record to the collector over OTLP/HTTP
(`/v1/logs`) → Loki. The file sink is always on so logs survive even with
telemetry off; the OTLP bridge and pino level→OTel-severity mapping live in
[`src/observability/logger.ts`](../src/observability/logger.ts). Records carry
`trace_id`/`span_id` when emitted inside a dispatch span, so you can pivot from a
log line to its trace. In Grafana: **Explore → Loki**, query
`{service_name="march-hatchery"}`.

The **Legate loop service** forwards its action log to Loki via the OTel logs SDK
([`src/observability/logs.ts`](../src/observability/logs.ts);
`service.name=march-legate`), **in addition to** writing the NDJSON/text files in
the mounted conductor dir (so `docker logs` / `tail` still work for offline
debugging). Each action event becomes one log record tagged `{profile, conductor,
event_kind}`; failures map to `severity_text=ERROR`. Records for a dispatched
unit of work carry the **same deterministic `trace_id`/`span_id`** as the dispatch
span, so a log line in Grafana links straight to its Tempo trace. The per-tick
heartbeat is **not** logged (it is captured by the metrics above).

### The loop HTTP API

The loop service runs a small loopback HTTP API (`src/legate/loop/http.ts`,
Fastify) so the legate-agent can read loop state deterministically instead of
scraping logs. It exposes `GET /healthz` (liveness) and `GET /status` (the latest
heartbeat: queue depth, slice/worker counts, last-tick age, `dispatch_paused`).
Its POST routes are the operator levers (recover, respond, requeue, merge,
relaunch, review-thread resend, tick, pause/resume; #593), gated by
`MARCH_LEGATE_OPERATOR_TOKEN` when set. It is published on a
**deterministic per-conductor loopback host port** (`legateLoopHostPort`,
8800–9799) so multiple per-profile containers don't collide; the port is printed
in the `march legate init` summary. Loopback only — never exposed publicly.

### Profiles (isolating test/integ telemetry)

Every metric and span is tagged with a **profile** — metric label `profile`,
span attribute `march.profile`. The profile is the **Legate deployment's
profile**, chosen at deploy time:

```bash
march legate init -p smithy …    # this deployment's telemetry is profile="smithy"
```

It is owned by the deployment, not derived from the agent-deck profile or an
environment variable. The same profile is what places the deployment's
agent-deck sessions, so telemetry, sessions, and on-disk paths all line up under
one name.

This is what keeps integration-test runs from polluting a real deployment's
numbers: run the tests under a dedicated profile (e.g. `gate`), and every panel
filters them out with `profile=~"$profile"` (or
`march_spawn_runs_total{profile!="gate"}` in a raw query). The profile flows
through every emitter — loop spans (`meta.profile`), the orchestrator and the
in-sandbox `spawn.exec` span (`march hatchery spawn --profile`, passed down by
the loop), and the metrics. Spawns with no deployment profile (e.g. an ad-hoc
`march spawn dispatch` without `--profile`) report `profile="unknown"`.

## Hatchery as a service

Hatchery runs as a **single long-running container** that exposes an HTTP API;
`march hatchery spawn` is a thin client that posts to it instead of doing the
work in-process. This gives one place that emits the logs/metrics/traces above
and can be observed as a service.

- **Entrypoint:** `march hatchery serve` (Fastify). Compose:
  [`docker/hatchery.docker-compose.yml`](../docker/hatchery.docker-compose.yml),
  image: [`docker/hatchery.Dockerfile`](../docker/hatchery.Dockerfile).
- **API:** `POST /spawns` (creates a job, returns `202 {id}`),
  `GET /spawns/:id` (job status/result), `GET /healthz` (liveness),
  `GET /readyz` (readiness: docker + Castra reachable, Tessera reachable and
  vending GitHub credentials, and the rolling spawn-failure window; `503` when
  `down`). Spawns can run up to an hour, so
  the API is an async job + poll. The `march hatchery spawn` CLI and the legate
  loop are both clients: the loop's dispatch runner POSTs a spawn and polls the
  job to completion (via `MARCH_HATCHERY_URL`), writing the same result shape its
  completion logic always consumed.
- **Execution:** each job runs in a `worker_threads` worker that re-loads the CLI
  bundle and calls the unchanged `runHatcherySpawn`, so the synchronous
  agent-deck/docker/git work never blocks the event loop.
- **Host access:** the container joins the `march` network (reaches the collector
  at `otel-lgtm:4318`) and mounts the docker socket, the host `HOME` at the
  **identical path** (so repo + worktree paths agent-deck creates are valid
  inside the container — this is required for `git apply`), the host tmux socket,
  and the agent-deck binary. Spawn sandboxes it launches are siblings on the host
  daemon and still reach the collector at `host.docker.internal:4318`.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the bring-up commands.

## The dashboard

[`docker/grafana/dashboards/march-spawns.json`](../docker/grafana/dashboards/march-spawns.json)
("**March — Spawn observability**") is auto-provisioned into a **March** folder
in Grafana. The provider config
([`docker/grafana/provisioning/dashboards/march.yaml`](../docker/grafana/provisioning/dashboards/march.yaml))
is mounted alongside the image's own provider files, so it adds the folder
without clobbering the bundled datasources or RED/JVM dashboards.

Panels: spawn success rate, spawns by outcome, spawn rate by outcome, a
task-type × outcome breakdown table, duration percentiles (p50/p95/p99), p95 by
task type, and a recent-dispatch-traces table (Tempo). `backend` / `task_type` /
`profile` / `outcome` template variables filter the metric panels — set
`profile` to scope a dashboard to one deployment (or exclude a test profile).

Two more dashboards cover the services.
[`docker/grafana/dashboards/march-hatchery.json`](../docker/grafana/dashboards/march-hatchery.json)
("**March — Hatchery service**") covers the Hatchery service: heartbeat/uptime,
active spawns, dispatch error rate (`march_hatchery_dispatches_total`), HTTP
request rate + latency percentiles, spawn success rate (shared
`march_spawn_runs_total`), a Loki logs panel
(`{service_name="march-hatchery"}`), a Tempo traces table, the readiness
checks, and a Canary spawn row: the time since each backend's last passing
canary, and canary runs by backend, outcome and failure class. The silent
alert rule `march-hatchery-canary-stale`
([`docker/grafana/provisioning/alerting/march-alerts.yaml`](../docker/grafana/provisioning/alerting/march-alerts.yaml))
fires when no canary has passed for twice the canary interval (counted from
Hatchery's start when none has passed yet), and is off with the timer.
[`docker/grafana/dashboards/march-legate-loop.json`](../docker/grafana/dashboards/march-legate-loop.json)
("**March — Legate loop service**", uid `march-legate-loop`) monitors the loop
service: liveness (up / last-tick age / heartbeat rate), queue depth
(dispatchable / blocked / total), dispatch activity, workers by state, and
forwarded loop logs (Loki, with trace links). It is filtered by `profile` /
`conductor`, and cross-links the spawn dashboard via its header links.

A third dashboard,
[`docker/grafana/dashboards/march-castra.json`](../docker/grafana/dashboards/march-castra.json)
("**March — Castra sessions host**"), opens with a Service-health row
(heartbeat / uptime / event-loop lag p99 / refused sessions and sends) and then
shows the Castra API's RED metrics:
request rate, 5xx error ratio, rate by status class, duration percentiles
(p50/p95/p99), a route × status-class table, and p95 by route — with `profile`
and `route` template variables.

The Statio dashboard,
[`docker/grafana/dashboards/march-statio.json`](../docker/grafana/dashboards/march-statio.json)
("**March — Statio forge gateway**", uid `march-statio`), covers the forge-read
gateway at `service.name=march-statio`: heartbeat/uptime, request rate, 5xx
error ratio, latency percentiles, route/operation/outcome tables, forge-error
rate by operation, recent logs, and recent request traces. It uses only the
route-pattern and operation labels emitted by Statio.

The **Work Status** dashboard,
[`docker/grafana/dashboards/march-work-status.json`](../docker/grafana/dashboards/march-work-status.json)
("**March — Work Status**", uid `march-work-status`), answers "where is the work
right now" at a glance — no logs, no per-service RED. A service up/down row
(Brood / Hatchery / Herald / Castra via their `_heartbeat_total`, Legate loop via
`march_legate_loop_up`) sits above the work buckets: **Dispatchable**
(the #219-corrected `march_legate_queue_dispatchable`), **In spawn**
(`slices{stage="hatchery-pending"}`), **In steward**
(`implementing`+`pr-in-fix`+`pr-resolving-conflicts`), **Waiting for merge**
(`march_legate_slices_ready_to_merge`), **Escalated**
(`slices{stage="escalated"}`), **Blocked** (`march_legate_queue_blocked`), and
**Total remaining** (`march_legate_queue_total`) — followed by a stacked
work-by-stage timeseries. Filtered by `profile` only.

The **Agent status** dashboard,
[`docker/grafana/dashboards/march-agent-status.json`](../docker/grafana/dashboards/march-agent-status.json)
("**March — Agent status**", uid `march-agent-status`), focuses on the LLM agents
the spawns drive: an **Agent — UP/DOWN** tile that flips to DOWN on codex auth
failure (`march_spawn_agent_failures_total{reason="auth"}`), the dispatch
**circuit-breaker** state and configured-vs-effective cap
(`march_legate_spawn_{cap,effective_cap,breaker_open}`), agent-failure rate by
reason, **token usage** (input / cached / output / reasoning from
`march_spawn_tokens_*_total`), latency percentiles, and the use-case mix by task
type. Its alerts live in
[`docker/grafana/provisioning/alerting/march-agent-status-alerts.yaml`](../docker/grafana/provisioning/alerting/march-agent-status-alerts.yaml)
— `march-agent-codex-auth-down` (the actionable "re-authenticate codex" alarm)
and `march-agent-all-failing` — silent like the rest (record state, no
notification), under the global `team: march` mute. The auth-down alarm fires on
the auth-failure **rate** OR `march_legate_spawn_breaker_open`: once the breaker
trips it pauses dispatch, so the failure rate falls to ~0 while the agent is
still down — the breaker gauge is the durable steady-state signal that keeps both
the alarm and the dashboard's UP/DOWN tile lit for the whole outage.

All dashboards land in the same **March** folder
(the provider loads every JSON under `/etc/march/dashboards`, so dropping the file
in is all that's needed).

To browse raw traces: **Explore → Tempo**, query
`{ resource.service.name =~ "march.*" }`. Metrics: **Explore → Prometheus**,
e.g. `march_spawn_runs_total` or `march_castra_requests_total`. Logs: **Explore → Loki**,
`{service_name="march-hatchery"}`.

## Running Statio with observability

Start Statio after the shared observability stack has created the external
`march` network. Forge reads require Tessera and a registered Statio client key.

```bash
docker compose -f docker/otel-lgtm.docker-compose.yml up -d
npm run build:statio-image
export MARCH_STATIO_TOKEN=$(openssl rand -hex 32)
export MARCH_STATIO_PORT=9689
export MARCH_STATIO_URL=http://statio:${MARCH_STATIO_PORT}
docker compose -f docker/statio.docker-compose.yml up -d
open http://localhost:3000/d/march-statio
```

`MARCH_STATIO_TOKEN` is required and compose aborts without it. The service
publishes `127.0.0.1:${MARCH_STATIO_PORT:-9689}` on the host and joins the
external `march` network so peer containers can use `MARCH_STATIO_URL`
(`http://statio:9689` by default). See the [Statio contract](subsystems/statio/contract.md)
for Tessera and repository settings. The compose recipe defaults `MARCH_OTEL` to
`1` like the other March services, so RED metrics, heartbeat, spans, and OTLP
logs appear on the **March — Statio forge gateway** dashboard out of the box.
Set `MARCH_OTEL=0` (or leave `MARCH_OTEL` unset when running `march statio
serve` outside compose) and telemetry export is a no-op with service behavior
unchanged; local/container pino logs still remain available.

## Validating the stack end to end

```bash
docker compose -f docker/otel-lgtm.docker-compose.yml up -d
export MARCH_OTEL=1 MARCH_OTEL_ENDPOINT=http://localhost:4318
# run a tagged dispatch (or let the Legate loop run one), then:
open http://localhost:3000/d/march-spawns
```

You should see the spawn counters climb and a trace per dispatch
(`legate.dispatch → hatchery.spawn → spawn.start/end/steward.apply + spawn.exec`)
in the traces table. If panels are empty, confirm `MARCH_OTEL=1` was set for the
emitting process and that its endpoint resolves from where it runs (host vs.
container).

## Debugging a stuck task with traces

A stuck slice has **one trace** — its dispatch trace, keyed by the slice id
(`trace id = sha256("march.trace:" + sliceId)[:32]`). In Grafana → Explore →
Tempo, search by attribute:

```traceql
{ .march.slice_id = "<sliceId>" }
```

Open the trace and read it top to bottom — the timeline *is* the slice's life
across every service, in causal order. The diagnosis is almost always a **gap**:
a leg whose span is **absent**, **errored**, or carries the **wrong attributes**.

| symptom in the trace | reading |
|---|---|
| `legate.dispatch` (root) errored / wrong `march.action`, `march.dispatch_mode`, `march.task.type` | the legate didn't dispatch, or dispatched the wrong command |
| `hatchery.spawn` / `spawn.*` errored or absent | the container/image/patch step failed before the agent ran |
| the latest `hatchery.canary` errored too | the worker path is broken stack-wide, not this slice: its `march.failure_class` names why (`auth` an expired agent login, `docker_error` a missing image or a daemon refusing containers). `march hatchery canary` re-runs it |
| `steward.apply` errored | the recorded checkout could not be authorized or the staged patch could not be verified. Read the bounded `march.patch.reject` code on the span or in the trace-correlated `steward_apply_failed` log |
| `spawn.self_heal` with `march.self_heal.verdict = unsafe:*` | a `manager.launch` branch collision was left in place (open PR / diverged) and escalated; `safe:*` means it was auto-removed and the next dispatch re-creates it cleanly (#243) |
| `legate.dispatch.held` and no later `hatchery.spawn` | the launch failure needs a change, so the loop stopped retrying on purpose. `GET /escalations` carries the class and evidence (unpushed commit SHAs, the agent's message, the declined artifact blobs) |
| `legate.dispatch.backoff`, then a recovery dispatch (`march.dispatch_mode = recovery`, its own `<sliceId>-recovery-N` trace) whose `hatchery.spawn` starts before that `march.retry_at` | a backoff that did not hold. The original trace's `hatchery.spawn` always precedes the deadline, so compare the recovery trace's spawn time instead. The time is folded from `slice.escalated.retryAt` and seeded on a cold start; an escalation without `retryAt` (emitted before this change) still re-dispatches on the first tick after a restart |
| `steward.send` / `castra.send` errored or absent | the review prompt never reached the steward (e.g. Castra rejected it). The job fails `handoff_failed` (class `castra_error`) and Hatchery rolls the Steward back, so the next dispatch starts clean |
| `steward.send` ok and nothing after it | Hatchery's part is done. The Steward has not reported its review (`march steward report review`), or the Legate has not yet sent the publication prompt. Read the Herald and Legate legs of the trace, not Hatchery. With `march.steward.handoff_mode = standalone` (a dispatch the Legate does not track) no Herald or Legate leg is expected: the Steward reviews and opens the pull request in that one turn |
| `steward.send` ok, **no** `herald.steward.review` | the Steward never reported a verdict: it is still reviewing, its `march steward report review` failed (it then ends on a `NEED:` line, which escalates as `steward_awaiting_input`), or the host's `march` is older than the stack. The Legate nudges it (`steward-nudge`), then alerts |
| `herald.steward.review` errored (`march.steward.verdict = failed`) | the Steward could not correct the change. The Legate holds the slice (`steward-review-failed`, escalation reason `steward_review_failed`) until the Steward reports a new verdict; nothing is committed |
| `herald.steward.review` ok, **no** `legate.babysit` `steward-publish` | the Legate has not sent the publication prompt: the Steward is still running, its session is not `waiting` or `idle` (stopped or starting; castra-recover or relaunch brings it back), or the send failed (`steward-publish-failed`, errored, retried each tick). An `awaiting_input` self-report does not block it: a recorded verdict outranks the hook until the prompt is out |
| Slice `implementing`, no pull request, Steward gone | look for `legate.relaunch` with `march.relaunch.phase` `review` or `publish`: relaunch re-attaches a Steward to the existing checkout. An errored one whose detail says the worktree is gone means the applied change is lost (one `steward-change-lost` request): requeue the slice. A `failed` verdict is not relaunched; babysit holds it as `steward_review_failed` until a newer verdict releases it (`steward-review-cleared`), and only then does relaunch pick the slice up |
| `steward-publish` sent, **no** `herald.steward.published` | the Steward has not opened or reported the pull request. `march steward report published` refuses a pull request that is not open, whose head is behind the checkout, or whose head branch is not the checkout's branch |
| `herald.steward.review` or `herald.steward.published` errored with `march.steward.refusal = superseded_attempt` | a Steward from an earlier dispatch of the slice reported after the slice was dispatched again. Herald recorded nothing and told it to stop. The current dispatch's Steward is unaffected |
| `herald.steward.review` or `herald.steward.published` errored with `march.steward.refusal = recovered_slice` | a Steward reported for a slice an operator recovered. Nothing was recorded; that Steward's work no longer applies |
| `herald.steward.published` errored with `march.steward.refusal = foreign_repository` | the reported pull request is in a repository other than the profile's `origin`. Nothing was recorded; the Steward is told to report the pull request opened in its checkout's origin repository |
| `herald.steward.published` errored with `march.steward.refusal = foreign_branch` | the reported pull request was opened from a branch that is not the slice's. Nothing was recorded; the Steward is told to report the pull request opened from its own checkout's branch |
| `legate.relaunch` errored (`march.relaunch.phase` `review` or `publish`) with a detail that the launch landed in another checkout | Castra attached the replacement Steward to a worktree other than the recorded one, which holds the unpublished change. The slice was not rebound and the new session was removed; relaunch retries after its backoff |
| `spawn.rollback` with `march.rollback.steward_kept = true` | the review prompt reached the Steward but Brood could not record the handoff. Hatchery kept the Steward and its checkout and failed the job (`persistence`). Read the Legate leg next: it proceeds if Brood has the record, and otherwise confirms the failure and removes that Steward before the retry |
| `herald.steward.published` errored (`march.steward.verdict = steering`) | the verdict is `steering` but the reported pull request is not a labelled draft, so Herald refused the result. The Steward is told to convert it and add the label. Until a result is accepted the Legate holds the merge on the verdict |
| `legate.babysit` `pr-steering-hold` whose detail says the hold is not confirmed | the slice's verdict is `steering` and Herald has no published result showing a labelled draft, so the Legate holds the merge on the verdict and raises one `steering_hold_unconfirmed` request. It ends when the Steward reports the labelled draft, or reports a newer verdict that is not `steering` |
| `herald.steward.published` present, **no** `herald.pr.opened` | Herald has not adopted the reported pull request: its head branch is not one of the slice's, or the read failed. The Legate alerts once after 25 minutes |
| `herald.pr.opened` present but **no** `herald.pr.merged` | Herald never observed the merge-ready state — cross-check the PR on GitHub to tell a real not-ready from an observation gap |
| the trace simply **can't** answer "where did it stall" | that silence is itself the bug — see below |

**Treat a blind spot as a telemetry defect, not bad luck.** If the trace can't
locate the stall, the fix is to make the silent boundary visible: add or enrich a
span where the slice goes dark — a new `march.*` attribute that would have
disambiguated, an **errored** span on a newly-discovered failure mode, or a
brand-new span for a path that emits nothing today — following the rules in
[Keeping observability current](#keeping-observability-current). The goal is that
every "stuck task" question is answerable from its one trace.

## Keeping observability current

Telemetry only stays useful if it tracks the code. When you change the dispatch
machinery, update the signals in lock-step:

- **New loop lifecycle action or dispatch path** (a new `kind`/`action` in the
  loop's event stream) → add a branch to `maybeEmitLoopSpan` in
  [`src/legate/loop/runtime.ts`](../src/legate/loop/runtime.ts) that calls
  `emitLoopSpan` ([`src/observability/loop-spans.ts`](../src/observability/loop-spans.ts),
  the OTel SDK tracer) keyed off the slice id. A *new dispatched unit of work* is
  a root span (`root: true`) — it claims `spanIdForDispatch(sliceId)` so the
  orchestrator's spans nest beneath it; a lifecycle action on an existing
  dispatch is a child (`root: false`) under that same deterministic parent.
  Action events flowing through `append` are also forwarded to Loki by
  `maybeEmitLoopLog` — add the kind there too if it should show in the logs panels.
- **New failure mode** → emit an **errored** span (and, where the orchestrator
  runs, the appropriate metric `outcome`) so the failure shows up rather than
  silently vanishing. Recovery and direct-steward dispatches are the worked
  example.
- **New Herald observation (a new change Herald can detect)** → map it to a
  *semantic* span in `describeChangeSpan`
  ([`src/herald/observe/observer.ts`](../src/herald/observe/observer.ts)) named for
  *what changed* (not a generic "observe"), keep the name set low-cardinality, and
  put the slice id in `march.slice_id`. If it is slice-scoped, pass
  `dispatchKey: sliceId` to `startHeraldSpan`
  ([`src/observability/herald-trace.ts`](../src/observability/herald-trace.ts)) so
  it nests in the slice's dispatch trace as a **child** (never a root — the legate
  owns the root); system-wide changes stand alone. Span only on *activity* (a
  no-change tick stays silent), and emit an errored `herald.observe.failed` when a
  tick throws.
- **A new process joins a trace** → reuse the deterministic id helpers so its
  spans land in the right trace. The loop service emits its spans through the OTel
  SDK ([`src/observability/loop-spans.ts`](../src/observability/loop-spans.ts)),
  reusing [`src/observability/trace-ids.ts`](../src/observability/trace-ids.ts) for
  the trace id and the deterministic parent span id; because the SDK assigns span
  ids itself, the root `legate.dispatch` span pins its id via the
  [`DeterministicIdGenerator`](../src/observability/deterministic-id-generator.ts)
  installed on the tracer provider. The in-container emitter
  ([`src/observability/in-spawn-emitter.ts`](../src/observability/in-spawn-emitter.ts))
  keeps a stand-alone raw-OTLP copy of the id derivation since it ships into a
  no-`node_modules` container without the SDK. Keep them aligned — the
  cross-process test in `init.test.ts` locks this in. A *service* that observes or
  acts on an existing slice nests on the same deterministic id rather than starting
  its own root: Herald via
  [`herald-trace.ts`](../src/observability/herald-trace.ts) (`dispatchKey`), brood
  teardown via [`brood-trace.ts`](../src/observability/brood-trace.ts), and Castra
  via the `x-march-slice-id` header it keys `castra.<op>` spans off.
- **New metric or label** → spawn metrics in
  [`src/observability/spawn-metrics.ts`](../src/observability/spawn-metrics.ts);
  Hatchery service metrics in
  [`src/observability/hatchery-metrics.ts`](../src/observability/hatchery-metrics.ts);
  loop heartbeat metrics in
  [`src/observability/loop-metrics.ts`](../src/observability/loop-metrics.ts).
  Keep labels low-cardinality — never add a per-spawn/per-slice id or a concrete
  request path as a label; ids belong in traces, and routes use the template
  form. Then update the dashboard JSON if a panel should use it.
- **New log call** → the Hatchery service uses the pino logger in
  [`src/observability/logger.ts`](../src/observability/logger.ts) (file sink +
  OTLP); the loop uses the OTel logs SDK in
  [`src/observability/logs.ts`](../src/observability/logs.ts). Both stay no-ops
  when `MARCH_OTEL!=1` (the loop still writes its files). Keep log attributes
  low-cardinality.
- **New panel / query** → edit
  [`docker/grafana/dashboards/march-spawns.json`](../docker/grafana/dashboards/march-spawns.json),
  [`docker/grafana/dashboards/march-hatchery.json`](../docker/grafana/dashboards/march-hatchery.json),
  or
  [`docker/grafana/dashboards/march-legate-loop.json`](../docker/grafana/dashboards/march-legate-loop.json).
  Reference datasources by uid (`prometheus`, `tempo`, `loki`). Validate against
  a live stack before committing.

Source of truth for the emitters lives under
[`src/observability/`](../src/observability/); see [AGENTS.md](../AGENTS.md) and
[CONTRIBUTING.md](../CONTRIBUTING.md) for ownership.
