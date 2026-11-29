# Plan: launch-failure detection and recovery

Status: done (2026-11-29), with one open gap: `agent_declined` is never detected live (see
**Outcome**). Proposed 2026-11-27. Owner: operator. Branch of origin:
`feature/brancy-still-colliding`.

| Repo | PR | What |
|---|---|---|
| March | #748 | Step 1: cut steering gate (`march:needs-steering`) |
| March | #752 | Step 2: structured launch-failure classes; retry follows the class |
| March | #754 | Brood re-checks a confirmed discard before deleting a branch |
| March | #753 | Step 3: one `remediation` per escalation; Start over folded into Requeue; `expectDiscard` |
| March-Private | #47 | Step 3: the console shows the engine's one remediation |

## Why this exists

On 2026-11-27 the console's **Now** view for `march` showed two jobs stuck at
"could not start", and the queue had dispatched nothing for hours (0
dispatchable, 11 blocked behind them). PR #745 was meant to clear one of them
and did not. This is the third time in recent weeks that a Hatchery launch
failure stopped the system. Two of those times a fix PR moved the problem
rather than removing it.

The two stuck jobs fail for different reasons, and the system treated both the
same way:

| Console title | Slice | What actually happens |
|---|---|---|
| Isolate and Rotate Provider Secrets (57 starts) | `tessera-credential-entitlement-service-us3-s1-forge` | The agent reads its task file, which says "Slice 1 must not be forged until SD-001 and SD-006 are both resolved". It makes no commit, and the spawn exits 3 ("worker produced no commit"). The legate re-dispatched it about 57 times since 2026-11-19. Each attempt left a parked worktree. |
| Attach to an Exact Live Session | `interactive-session-attach-helper-us1-s1-forge` | Launch fails because `feature/smithy/forge/interactive-session-attach-helper-us1-s1` already exists. A Nov 22 steward left it there with an unpushed commit (`ada24ade`, 13 files). Hatchery correctly refuses to delete a branch that holds unpushed work, and the legate keeps re-dispatching into the same collision (attempt 8 and counting). |

## Root causes

There are four gaps, in the order they occur in a job's life.

1. **Steering questions were never put to a human (the real cause of the tessera job).**
   - The `cut` that wrote the tessera task file (#620) declared a forge gate on
     open spec debt. Its own PR body says "Slice 1 is gated on resolving it".
     It was then auto-merged under `march`'s `byTaskType.cut.approval: false`
     policy, with only CodeRabbit approving.
   - Auto-merging cuts is right in general: a cut turns user stories into
     detailed task lists for agents, and that is not where steering decisions
     are made. It is wrong exactly when the cut can't finish that job without a
     human decision.
   - "Slice N must not be forged until SD-X is resolved" is the cut saying so.
     That cut should have stopped and asked. Nothing in the steward's
     instructions or the merge gate makes it stop.

2. **Hatchery flattens the cause into a string.**
   - Hatchery already knows the collision branch is "diverged" (holds unpushed
     commits): see `src/hatchery/orphan-branch.ts`.
   - It knows the exit 3 means "agent made no commit": see `src/spawn/backends.ts`.
   - Both reach the legate only as free text. `src/hatchery/dispatch-reason.ts`
     maps the exit 3 to `other`.

3. **The legate retries every launch failure forever.**
   - `RECOVERABLE_ESCALATION_REASONS = {hatchery_dispatch_failed}` in
     `src/legate/loop/pure/slice.ts`, plus the backoff in
     `src/legate/loop/pure/self-heal.ts` (#460/#462), retries any Hatchery
     failure indefinitely.
   - That is right for an outage and pointless for a failure that can only
     clear by someone changing something (unpushed work in the way, an agent
     that declined on purpose).

4. **The console guesses at remediation.**
   - March-Private `Asks.kt:143` copies the engine's recovery ladder ("no PR →
     START_OVER"), and `Offers.kt` adds **Requeue** next to it.
   - The engine's "Start over" for a job with no PR (rung 3 in
     `src/legate/loop/handlers/recovery.ts`) drops the record and re-dispatches
     **without reclaiming the session, worktree or branch**, so after a
     collision it is guaranteed to collide again.
   - Requeue (`src/legate/loop/handlers/requeue.ts`, fixed by #745) does
     reclaim the workspace. But it only runs when an operator presses it, the
     automatic retry never takes that path, and no requeue had run since
     v0.3.3 was deployed.
   - The operator sees two buttons. One cannot work, and the safe-sounding one
     ("Requeue") is the one that deletes work.

**Why the tests missed it.** Each fix was tested against its own failure, with
assertions on calls made, e.g. "teardown was called with branch X". Nothing
drives "Hatchery fails like this → legate decides → operator acts → the next
dispatch succeeds" against a world that holds state. #745's tests passed while
the live slice stayed wedged.

## Principles

- **Ask the human at the point the question arises**, not 8 days and 57 agent
  starts later. Operator involvement is fine. Discovering a steering question
  by watching launches fail is not.
- **Spec debt alone never blocks.** Agents should build through a small number
  of debt items. Only an explicit gate, a decision the work can't proceed
  without, stops anything.
- **The engine owns the diagnosis and the remedy.** The console shows exactly
  one action, or an instruction, that the engine chose for this failure. It
  never offers a pair that "may or may not" apply.
- **Retry policy follows the failure class.** Outages retry with backoff.
  Failures that need a change wait for that change (an operator action, or the
  plan changing on main).
- **A destructive action says what it destroys.** It names the branch and lists
  the unpushed commits it discards.
- **Tests assert outcomes.** After the remedy, the next dispatch succeeds.
  Asserting that a teardown function was called is not enough.

## The plan: three layers, most important first

### Step 1: raise steering questions at cut time

Goal: a cut that gates any slice on an open, unresolved decision does not merge
until a human has answered. The question reaches the human when the cut is
written.

- **Steward instructions:** for planning verbs, starting with `cut`, a steward
  whose artifact gates a slice on open debt does not hand off as done. It asks
  the human, listing each steering question, its options, and the slices it
  blocks. It then applies the human's answer to the spec or task file, removing
  the gate, and finishes.
  - Sources: the manager prompt (`buildManagerPrompt` in
    `src/hatchery/spawn-handoff.ts`) and the steward-pr skill
    (`src/templates/steward/skills/steward-pr/SKILL.md`).
  - The existing steward self-report hook turns the question into
    `steward_awaiting_input`. That already keeps the PR out of the merge gate
    and surfaces it in the console.
- **Deterministic backstop in the merge gate:** auto-merge must not depend only
  on the steward choosing to ask.
  - The steward marks the PR with a structured "steering required" signal (a
    PR label is the cheapest one Herald can observe).
  - The legate's merge gate (`pr-auto-merge` in
    `src/legate/loop/handlers/babysit.ts`) refuses to auto-merge a PR that
    carries the signal and reports a `needs_steering` blocker.
  - Removing the signal, after the gate is resolved, re-arms auto-merge.
- **Upstream (SmithyCli issue, not this repo):** `smithy.cut` writes gates as
  data, e.g. a `blocks` column in the debt table, instead of improvised prose.
  Today the wording varies; only one task file in March uses "must not be
  forged". Once that lands, the backstop can check the task file itself and
  stop relying on the steward.

Detail: [handoff-01-cut-steering-gate.md](handoff-01-cut-steering-gate.md).

### Step 2: classify launch failures; retry only what can heal

Goal: no more endless retry loops. Each Hatchery launch failure carries a
structured class, and the legate's retry decision follows from it.

- **Hatchery job failure** carries `{class, retry, evidence}` (structured, not
  pattern-matched from the error message). Initial classes:
  - **auto-retry with backoff:** `castra_error`, `docker_error`, `timeout`,
    `worker_exit`, Tessera-unreachable, rate limits, and `patch_apply_failed`
    (workers vary run to run).
  - **`branch_collision`, safe:** Hatchery already removes the branch itself,
    then auto-retries.
  - **`branch_collision`, unpushed commits:** the operator decides. The
    evidence lists the commit SHAs and the files they touch.
  - **`branch_collision`, open PR:** adopt the PR (the existing
    adopt-from-fold path), never re-spawn.
  - **`agent_declined`** (exit 3, no commit): held until the slice's task file
    or its parent spec changes on main, then dispatched once automatically. The
    evidence is the agent's own last message.
  - **auth / Tessera-unconfigured / credential-invalid:** stays the
    stack-wide breaker condition with the operator's fix, as today.
- The legate records the class on `slice.escalated` (folded, so it survives a
  restart) and gates `recoverableEscalations` on the retry policy, not on the
  escalation reason.
- **Parking hygiene:** repeated identical failures keep only the first and
  latest parked worktree per slice, not one per attempt.

### Step 3: one remediation per escalation; the console shows it

Goal: the operator sees exactly one action that the engine knows applies, with
wording that matches how destructive it is.

- **Legate** computes a single `remediation` per escalated slice and serves it
  on `GET /escalations`: `{action, destructive, title, explanation, discards}`.
  For example:
  - unpushed-commit collision → **Discard and requeue**: "deletes branch …
    and 1 unpushed commit (`ada24ade`, 13 files)"
  - `agent_declined` → no destructive button. Shows "The agent declined to
    build this", its reason, and the debt items. **Retry now** is the override.
  - outage → no button: "the engine retries by itself; next attempt at …"
- **Start over folds into Requeue** for jobs with no PR. The engine's last
  resort for a no-PR slice reclaims the workspace through the same Brood
  teardown as requeue, so there is one operation with one name.
  - "Start over" sounds more destructive than "Requeue" but was less so. The
    label now follows what is actually discarded.
  - Plain **Requeue** when nothing would be lost; **Discard and requeue** when
    something would.
- **Console (March-Private, separate PR):** show the engine's `remediation`.
  Delete the client-side copy of the recovery ladder (`Asks.kt` recovery
  derivation, and the launch-failure branches in `Offers.kt`) for escalations
  that carry one.
  - Update the contract client (`LegateEscalation` in
    `packages/contract-client/.../Legate.kt`).

## Tests (in every step, not a separate phase)

- **Multi-tick coordinator scenarios** built like
  `src/legate/loop/recovery-ladder.integration.test.ts`: the real pipeline,
  run against a fake world that holds state (git branches and worktrees that
  persist across ticks, a Hatchery that fails per class until the world
  changes). For each failure class, assert:
  1. the retry decision (no loop for classes that need operator action or a
     plan change)
  2. the remediation served
  3. after the operator acts, or the plan changes, the next dispatch
     **succeeds**
- **Real-git test:** a leftover `feature/` branch and worktree with an unpushed
  commit is removed by requeue through Brood's actual exact-path teardown, and
  a dispatch afterwards does not collide.
- **Step 1 scenarios:** a cut PR carrying the steering signal is never
  auto-merged; removing the signal re-arms the merge; the steward instructions
  require asking when a gate is present (a snapshot or content test of the
  rendered prompt or skill).

## Live stack: what happens to the two stuck jobs

- **tessera us3-s1:** step 1 can't help retroactively, because #620 is merged.
  Step 2 classifies it `agent_declined` and stops the loop. Resolving SD-001
  and SD-006 in the spec re-arms it. Until then it sits as one clear "the agent
  declined: SD-001, SD-006 unresolved" entry.
- **attach-helper us1-s1:** step 2 stops the retry loop. Step 3 gives it one
  **Discard and requeue** action naming `ada24ade`. Until step 3 ships, the
  console's existing **Requeue** button is the correct lever and #745 makes it
  work. **Start over** must not be used on it.
- These are not being patched by hand. They are the reproduction cases for
  steps 2 and 3.

## Follow-ups (not in this plan's PRs)

- SmithyCli: `smithy.cut` emits forge gates as structured debt-table data.
- Smithy readiness: a slice whose gate is unresolved shows as held ("needs
  decision SD-001") and is never dispatched.
- Clean up the ~60 existing parked tessera worktrees once step 2 is deployed.

## Outcome

Verified live on the `march` stack on 2026-11-29, engine v0.3.4 (`0b58f5f9`,
all four engine PRs), between 02:24Z and 02:35Z. Read-only: no Requeue,
Recover or Retry was pressed on either job.

### attach-helper us1-s1: works as planned

- The first dispatch under v0.3.4 (02:25Z, job `7361c17e`) collided with the
  diverged branch. Hatchery returned `branch_collision` / `operator`, verdict
  `unsafe:diverged`, with commit `ada24ade` and 13 files as evidence.
- The legate recorded `slice.escalated` with that `failure` (Herald seq 39932).
  Herald's fold keeps it as `escalationFailure`.
- `/queue` changed from `recovery_due` to `held_operator` and stayed there.
  There were no further dispatches.
- `/escalations` serves one remediation: **Discard and requeue** (`requeue`,
  destructive). It names the branch, lists `ada24ade` (1 commit, 13 files) and
  carries `expectDiscard {branch, headSha: ada24ade…, commitCount: 1}`.
- Telemetry: `hatchery.spawn` errored with `march.failure_class=branch_collision`
  and `march.retry_policy=operator`. `legate.dispatch.held` has the same
  attributes. `march_legate_dispatch_items{decision="held_operator"}` is 1.
- It survives a restart. After `docker restart march-legate` (05:27Z), the
  first tick still has it `held_operator`, with the same remediation and
  `expectDiscard` head `ada24ade`, and it does not re-dispatch.

### tessera us3-s1: gap; still retries

- The agent declined exactly as before (02:24Z, job `3a905497`, spawn
  `20261129-10d3b8`): "Slice 1 is blocked … SD-001 and SD-006 … No commit was
  made". The worker exited 3, and `docker logs` shows the scaffold's marker
  `worker produced no commit and the worktree is clean`.
- Hatchery still classified it `worker_exit` / `auto`, not `agent_declined`.
  `/queue` went to `recovery_backoff`, and `/escalations` shows "Retrying
  automatically", next attempt at 09:21Z. The loop continues on backoff.
- **Cause:** the scaffold writes the marker to stderr
  (`src/spawn/backends.ts`, `>&2`). `readSpawnContainerLogs`
  (`src/spawn/container-launch.ts`) returns only the **stdout** of
  `docker logs`, so `isAgentDeclined(3, logs)` never sees the marker. The unit
  tests pass a log string with the marker already in it, so they don't
  exercise the real capture. A fix is its own PR: capture stderr, or detect
  "exit 3 and a clean tree" without the log marker. Add a test that runs the
  real capture.

### Queue

- With attach-helper held, nothing waits on retry pacing for it. The `march`
  frontier is in-flight work (3), the attach-helper hold (1), tessera's backoff
  (1) and archived holds (5). `dispatchable` stays 0 and `blocked` 14.
- No other row became dispatchable during the window, so "other work
  dispatches again" was not observed. The last non-target dispatch was
  2026-11-27 21:50Z.

### Console

March-Private v0.0.2 (`0e1fe48`, which includes #47) runs on the host,
console only, installed 05:15Z. Checked through the console's `/api/now` and
`/api/job`, nothing pressed:

- attach-helper: one offer, **Discard and requeue**, primary and destructive.
  Its note names the branch and `ada24ade` (13 files). No Start over.
- tessera: no offer, only "The launch failed (worker exit); the engine retries
  by itself" with the next attempt time. That is correct for the class the
  engine gave it. "The agent declined" with **Retry now** can't appear until
  the classification gap above is fixed.

### Parked worktrees

- Inventory: 473 manifests (242 march, 221 smithy, 10 gatecli). Two point at a
  worktree and branch that are already gone, and no parked worktree or branch
  lacks a manifest. No parked branch has commits outside `origin`.
- The cap rule (first and latest per slice and failure) selects 264 for removal,
  each with `git status --porcelain` empty, plus 36 containers and 36 images.
- 42 more parks hold uncommitted, applied worker patches. They are listed
  separately and left out.
- The operator approved the 264. Execution is recorded in this PR's description.

### Restart releases auto-retry backoff

The legate's dispatch-recovery backoff is in memory by design (#460). The
05:27Z restart therefore released tessera's 09:21Z backoff, and the slice
re-dispatched on the first tick. Holds (`held_*`) come from the fold and
survive a restart. A backoff does not, so each deploy re-fires every
auto-retry escalation once.

### Follow-ups found

- `agent_declined` detection (above).
- `pruneParkedSpawns` (#752) skips every pre-#752 park: those manifests have no
  `failureClass`, `repoPath` or `parkedAt`. It could pool them under a legacy
  class (the normalized error), take the repo from the profile and order them
  by manifest mtime.
- About 42 parked worktrees from "message not delivered" or Castra-unreachable
  failures hold uncommitted, applied worker patches. Parking keeps them, but
  nothing surfaces them.

## Outcome, part 2

From [handoff 06](handoff-06-close-the-gaps.md), on the `march` stack on
2026-11-29 from 07:13Z, all services on v0.3.4 (`0b58f5f9`). Read-only on both
jobs: no Retry now, Requeue or Recover was pressed.

### #759 live: not yet verified

#759 (`ec339a34`) is merged but not released. The proof needs a Hatchery
deploy, and that waits on the operator. Until then tessera keeps the
`worker_exit` / `auto` class from 05:28Z. Its next attempt is 12:18:10Z, served
by `/escalations` as "Retrying automatically". The checks to run after the
deploy are in handoff 06 §1.

### Why the queue is at 0 dispatchable: a stall, not correct waiting

`/queue` serves only the actionable layer-0 frontier (9 items). The 14
`blocked` rows are layer 1 of `smithy status --pending` on the plan checkout
(`a54e630f`, `behind 0`). Each one was traced to the layer-0 node it waits on,
through decomposed containers (feature → spec → task slice).

There are 13 layer-0 nodes, and none of them can dispatch:

| Layer-0 node | `/queue` decision | Why it doesn't dispatch |
|---|---|---|
| brood-cli-read-surface `02` S1 | `in_flight` | PR #545 is open, `CHANGES_REQUESTED`. Review threads are answered and it waits on a reviewer |
| published-work-module-contract `02` S1 | `in_flight` | `implementing` since 2026-11-27 21:50Z (the "last dispatch") |
| tessera `03` S1 | `recovery_backoff` | target job; #759 not deployed |
| attach-helper `01` S1 | `held_operator` | target job (`ada24ade`) |
| spawn-sandbox-security US3 (cut) | `archived_merged` | **slice-id collision**: id `01-spawn-f4-s3-cut` is held by merged PR #229, which did other work (US2 egress). US3 never got a tasks file |
| containerized-service-contracts US3 (cut) | `archived_merged` | **slice-id collision**: id `…-f2-s3-cut` is held by merged PR #322 (the US1 Hatchery contract) |
| multi-backend `02` S1 | `archived_closed` | PR #333 closed unmerged 2026-06-13 |
| spawn-output-extraction `02` S1 | `archived_closed` | PR #346 closed unmerged 2026-07-02 |
| github-triage `02` S1 | `archived_closed` | PR #726 closed unmerged 2026-11-25 |
| multi-backend `05` S1 | not served | **partial merge**: PR #337 merged 1 of 3 tasks. Smithy marks the slice `in-progress`, which `actionableLayer0Items` skips by design; nothing resumes it |
| profile-schema `04` S1 | not served | **partial merge**: PR #420, 1 of 3 tasks |
| profile-schema `05` S1 | not served | **partial merge**: PR #433, 1 of 4 tasks (the slice is also `steward_awaiting_input`) |
| layered-testing M4 | not served | a milestone container with no child artifact and no `next_action`, so not actionable |

The 14 `blocked` rows, by what they wait on:

| Waits on | Layer-1 rows |
|---|---|
| tessera (held target) | tessera `03` S2, tessera US7 |
| attach-helper (held target) + PR #545 | brood F6 |
| PR #545 (in flight) | brood-cli `02` S2 |
| published-work US2 (in flight) | published-work US3, work-modules F2, F5, M2 |
| partial merges #420 / #433 | profile-schema US8, hatchery F2 |
| collision #229 | spawn-sandbox US6 |
| collision #322 | layered-testing M3 |
| closed PR #726 | issue-triage M2, M3 |

**Verdict:** 6 of the 14 wait on work that is held or in flight, which is
correct. The other 8 wait on frontier nodes that no engine path will ever move:

- 2 slice-id collisions with merged PRs.
- 3 PRs closed unmerged.
- 3 partial merges.

These are the same shapes the 2026-08-17 starvation diagnosis found (#229,
#333, #346 are on both lists). The launch-failure work removed the retry noise
but did not touch them. Nothing reports them: the 3 partial merges are not in
`/queue` at all, and the archived ones show only as `archived_*`.

Levers today, all operator decisions:

- `march legate requeue <slice> --profile march` releases an `archived_*` row
  (the two collisions, and the three closed PRs if they should be retried).
- A partial merge needs the remaining tasks forged. The engine has no path for
  this, because partial-merge dispatch was deleted in #144.

**Proposal: put the visibility in the engine, and have the console render it.**
`/queue` already computes the frontier, so make it serve a `waitsOn` row for each
layer-1 node (the frontier slice and decision it waits on). It should also
serve the layer-0 nodes it skips today (`in-progress` partial merges,
non-actionable containers), each with a reason. The Now view then renders
"N rows wait on attach-helper / tessera / PR #545 / a stale slice id" from that
field. It should not re-derive the graph. Not built here: it is its own change.

### Engine follow-ups (this PR)

- A restart keeps the dispatch-recovery backoff. `slice.escalated.retryAt` is
  folded and seeded on a cold start.
- The parking cap covers pre-#752 parks and never removes a dirty worktree.
- Dirty parks are visible through `GET /parked`, `march hatchery parked` and
  `march_hatchery_parked_spawns`.

### Still open

- #759 live verification (above).
- The 8 stalled rows above, and the `/queue` `waitsOn` visibility.
- The SmithyCli issue (draft in #748) and Smithy readiness for gated slices.
- `ada24ade` and SD-001/SD-006 are the operator's.
- The 264 approved park removals from part 1 have not run: 475 manifests are
  live. With this PR deployed, each new park removes up to 20 clean, capped
  parks of its profile, so they drain automatically.
