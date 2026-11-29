# Handoff: Step 2, classify launch failures; retry only what can heal

You are implementing **step 2** of [`plan.md`](plan.md). Read it first: it has
the incident, the root causes and the principles. Step 1 is done (PR #748,
merged 2026-11-28: planning PRs that gate a slice on an unresolved decision
are held by the `march:needs-steering` label). Step 3 (a single remediation
per escalation, and the console) is a separate session. Stay inside this scope.

## The problem in one paragraph

Every Hatchery launch failure reaches the legate as an error **string**, and
the legate retries every `hatchery_dispatch_failed` escalation **forever**
with exponential backoff (#460/#462). That's right for an outage and wrong for
a failure that can only clear when someone changes something. Two jobs on the
live `march` stack show it:

- **`interactive-session-attach-helper-us1-s1-forge`:** the launch collides
  with `feature/smithy/forge/interactive-session-attach-helper-us1-s1`, which
  a Nov 22 steward left with an unpushed commit (`ada24ade`, 13 files).
  Hatchery correctly refuses to delete it ("unsafe to remove (diverged)"). The
  legate re-dispatched into the same collision 8+ times.
- **`tessera-credential-entitlement-service-us3-s1-forge`:** the agent reads a
  task file that says the slice must not be forged until SD-001 and SD-006 are
  resolved, makes no commit, and the spawn exits 3. This has happened about 57
  times since 2026-11-19, and each attempt left a parked worktree (around 60
  `…-us3-s1-parked-*` worktrees and `parked/*` branches in `March`).

## Goal

1. **Hatchery reports a structured failure class** for every failed launch,
   instead of the legate matching on the error message. The class comes with
   the evidence the operator needs. There is no raw secret-bearing text,
   matching the fixed-diagnostic rule in `src/hatchery/integration-outcome.ts`.
2. **The legate's retry decision follows the class.** Failures that can heal
   keep the current backoff and AIMD pacing. Failures that need a change stop
   retrying and wait for that change.
3. **The class survives a legate restart**, because it is folded from Herald
   events and not held only in warm state.
4. **Repeated identical failures don't litter worktrees.** Parking keeps a
   bounded number per slice.

The single operator remediation and the console are **step 3**. Here, only
make sure the escalation carries the class and the evidence that step 3 will
render. Keep the existing escalation `detail` text working, since the console
reads it today.

## Classes and retry policy (starting point; refine against the code)

| Class | Retry policy | Evidence carried |
|---|---|---|
| Outages: `castra_error`, `docker_error`, `timeout`, `worker_exit`, Tessera-unreachable, `rate_limit` | **auto**: existing backoff + AIMD | bounded reason code |
| `patch_apply_failed` / `patch_conflict` / `extraction_rejected` (workers vary run to run) | **auto**, as today | reason code |
| `branch_collision`, safe orphan | Hatchery already removes it (`selfHealManagerLaunchCollision`), then **auto** | — |
| `branch_collision`, open PR | **adopt**, never re-spawn (existing `adoptOpenPrOnCollision` / adopt-from-fold path) | PR number |
| `branch_collision`, unpushed commits ("diverged") | **operator**: no automatic retry | branch, worktree path, the unpushed commit SHAs and touched-file count (bounded, e.g. first 10 SHAs) |
| `agent_declined`: exit 3, "worker produced no commit and the worktree is clean" (`src/spawn/backends.ts`) | **until-input-changes**: hold; when the slice's task file or its parent spec changes on the default branch, dispatch **once** automatically | the agent's last message (bounded; codex `agent_message` / `turn.failed` text from the spawn log), the artifact path(s), and the content hash it was declined at |
| auth / `tessera:unconfigured` / `credential_invalid` | unchanged: the stack-wide spawn breaker and the operator fix | reason code |
| `other` (unknown) | **auto**, as today (fail-open for retry; observe it) | reason code |

**Re-arm for `agent_declined`.** Record the blob hash or commit at which the
artifact (`slice.artifactPath`, plus its parent `*.spec.md`) was declined. Each
tick, cheaply compare it against the default branch, which Herald keeps synced.
If it changed, re-dispatch once; a second decline at the new hash holds again.
Find out whether the legate already reads artifact state through
smithy-status or the fold before adding any git calls, and keep the call count
flat. See
`~/.claude/projects/-home-jmbattista-Development-March/memory/project_gh_over_usage.md`.

## What exists today (verified on `origin/main` at `21dd14e9`)

There are **two** failure paths into the legate, and both need the class:

- **The recorded-integration path (newer, already structured):**
  - Hatchery throws `IntegrationOutcomeError` (`src/hatchery/integration-outcome.ts`).
  - Its `outcome.failureReason` is a typed `IntegrationFailureReason`
    (`src/brood/service/types.ts:310`): `extraction_rejected`, `patch_conflict`,
    `commit_failed`, `push_failed`, `pr_failed`, `timeout`, `persistence`,
    `missing_lifecycle`. It also carries `agentFailureReason`.
  - The legate handles it in `src/legate/loop/handlers/dispatch-ops.ts`
    (around 570–600): appends `slice.integration.failed`, then calls
    `escalate(...)` with the outcome.
  - **Extend this vocabulary and shape rather than inventing a parallel one.**
- **The legacy job path (string):**
  - `job.error.message` at `dispatch-ops.ts` ~628.
  - It goes through `adoptOpenPrOnCollision` first, then `escalate(slice,
    sliceId, errorText)`.
  - The two live cases came through here: the Castra launch collision (with
    the "NOT auto-removed: unsafe to remove (diverged)" suffix from
    `src/hatchery/spawn-handoff.ts` ~2445) and the exit-3 `HatcherySpawnError`
    (`spawn-handoff.ts` ~2094).
  - The job record is built in `src/hatchery/service/jobs.ts` (~166–180):
    `record.error = { message, agentFailureReason?, ...details }`. That's the
    natural place for a structured `failure: {class, retry, evidence}`.
- **Today's classifiers:**
  - `src/hatchery/dispatch-reason.ts` maps message regexes to a metric label
    (exit 3 currently becomes `other`).
  - `src/legate/loop/judgement.ts` reuses it for the judgement line.
  - The collision safety verdict is a typed `BranchSafetyVerdict` in
    `src/hatchery/orphan-branch.ts` (`absent` / `safe` / `unsafe:{reason}`).
    Carry it, don't re-derive it.
- **The retry gate:**
  - `RECOVERABLE_ESCALATION_REASONS` and `recoverableEscalations()` in
    `src/legate/loop/pure/slice.ts` (~360, ~529).
  - The pacing lives in `src/legate/loop/pure/self-heal.ts`.
  - `DISPATCH_RECOVERY_LIMIT = 2` is now only the "ping the operator once"
    threshold.
  - Decision rows for `GET /queue` use `DISPATCH_DECISIONS`. Add a held
    decision, e.g. `held_operator` / `held_until_input_changes`. It's a metric
    label, so keep it low-cardinality.
- **Escalation event:**
  - `slice.escalated` in `src/herald/events.ts:193` is `{sliceId, reason?}`.
    Add optional class and evidence fields, extend the reducer and the
    `POST /events` validator, and keep pre-change events folding.
  - `GET /escalations` (`src/legate/loop/http.ts` ~595) should expose the
    class and evidence for step 3. Today `reason`, `detail` and `escalated_at`
    come back null after a legate restart (engine issue #588); folding the
    class fixes that for these fields.
- **Parking:**
  - `MARCH_HATCHERY_PARK_FAILED` and `parkSpawnWorktree`
    (`src/brood/worktree.ts:488`, called at `spawn-handoff.ts` ~2654) write
    `~/.march/hatchery/parked/<id>.json`.
  - Cap it per slice, keeping the first and the latest of an identical failure
    class. Removal goes by exact path through the existing helpers (#155:
    never a blanket prune).

## Observability (per `CLAUDE.md`)

- The failure class goes on the existing `hatchery.spawn` / dispatch span as an
  attribute.
- A held (not retried) escalation emits an errored or flagged span on the
  legate dispatch decision.
- Metric: the held decisions on `march.legate.dispatch.items{decision}`.
- Add a class label to `march_hatchery_dispatches_total` only if it stays
  bounded; otherwise reuse `reason`.
- Update the dashboards under `docker/grafana/` where they list decisions or
  reasons.

## Tests (required; assert outcomes, not calls)

The gap that let #745 through was tests that checked "teardown was called with
X" instead of "the next dispatch succeeds".

- **Multi-tick coordinator scenarios**, built like
  `src/legate/loop/recovery-ladder.integration.test.ts`. Use a world that keeps
  state across ticks: git branches and worktrees that persist, the default
  branch's artifact hashes, and a fake Hatchery that fails per class **until
  the world changes**. One scenario per class:
  - outage → retried with backoff → the world heals → the dispatch succeeds
  - unpushed-commit collision → **never** re-dispatched over N ticks; held
    with the commit SHAs as evidence; once the branch is removed (simulating
    the operator's requeue) the next dispatch succeeds
  - `agent_declined` → held, no re-dispatch over N ticks while the artifact is
    unchanged; change the artifact on the default branch → exactly one
    re-dispatch; decline again → held again
  - open-PR collision → adopted, no new spawn
  - restart: rebuild warm state from the fold mid-hold → the class and the
    hold survive (no retry storm after a restart)
- **Hatchery unit tests:**
  - exit 3 with an agent message → `agent_declined`, with the message as
    evidence
  - collision with a diverged verdict → `branch_collision` with the unpushed
    SHAs
  - the job record carries the structured failure
- **Parking cap:** N identical failures leave at most the first and latest
  parked worktrees, removed by exact path.

## Out of scope

- The operator remediation object, folding Start over into Requeue, the
  "Discard and requeue" wording, and the March-Private console. That's
  **step 3**. Leave the console's current behavior working.
- The two live stuck jobs. Don't requeue or clean them by hand; they verify
  this step once it's deployed.
- Cleaning up the ~60 existing parked tessera worktrees (a follow-up after
  deploy).
- SmithyCli changes.

## Verification and delivery

- Fresh worktrees need Node 22 on PATH: `export
  PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`. `/usr/bin/node` is 18,
  and tsup fails with `ERR_REQUIRE_ESM`.
- `npm run typecheck`, `npm run build` and `npm test` all green. Use the
  `npm run` scripts only (see `AGENTS.md`).
- Update the affected `docs/subsystems/<x>/contract.md` (hatchery, legate,
  herald) in the same change.
- Branch from `origin/main`. One PR, titled in the repo's `<area>: <outcome>`
  style (e.g. `legate: stop retrying launch failures that need a change`).
  Link `plan.md` and this handoff in the summary.
- Don't deploy, and don't merge.
