# Handoff: Step 3, one remediation per escalation; the console shows it

You are implementing **step 3** of [`plan.md`](plan.md). Read it first: it has
the incident, the root causes and the principles. Steps 1 and 2 are done:

- **#748** (merged 2026-11-28): planning PRs that gate a slice on an unresolved
  decision are held by the `march:needs-steering` label.
- **#752** (merged 2026-11-28): every failed launch carries a structured
  `LaunchFailure {class, retry, reason, evidence}`. The legate's retry follows
  `retry` (`auto` / `adopt` / `operator` / `until_input_changes`), the failure is
  folded onto `slice.escalated` (so it survives a restart), and
  `GET /escalations` already returns it as `failure`.

This step spans **two repos and two PRs**: the engine (`March`) first, then the
console (`March-Private`). Stay inside this scope.

## The problem in one paragraph

The operator looking at a stuck launch sees two buttons, **Start over** and
**Requeue**, and can't tell which one applies or what either one destroys. The
console derives them itself. `Asks.kt:143` ports the engine's recovery ladder
("no PR → START_OVER"), and `Offers.kt` adds Requeue next to it. For a job with
no PR, Start over is rung 3 of the ladder (`src/legate/loop/handlers/recovery.ts`,
"nuke"). It tombstones the record and re-dispatches **without** reclaiming the
session, worktree or branch, so after a collision it is guaranteed to collide
again. Requeue (`src/legate/loop/handlers/requeue.ts`, fixed by #745) does
reclaim the workspace. That means it deletes the branch, including any unpushed
commits, but its label doesn't say so. "Start over" sounds more destructive than
"Requeue" yet was less so. The operator should see **one** action the engine
chose for this failure, and its label and text should say exactly what it
discards.

## Goal

1. **The legate computes one `remediation` per escalated slice** and serves it
   on `GET /escalations`. The console renders it. It never decides which action
   applies.
2. **Start over folds into Requeue for slices with no PR.** There is one
   operation with one name. Its label follows what it actually discards.
3. **A destructive action names what it destroys and can't destroy more than
   it named.** The operator confirms against the evidence they saw.
4. **The console shows the engine's remediation** and deletes its client-side
   copy of the ladder for escalations that carry one.

## Remediation shape (starting point; refine against the code)

`GET /escalations` adds a field next to `failure`:

```ts
remediation: {
  action: "requeue" | "retry_now" | "respond" | "relaunch" | "recover" | "none",
  destructive: boolean,
  title: string,         // the button label, e.g. "Discard and requeue"
  explanation: string,   // one or two sentences: what's wrong and what the action does
  discards?: {           // present iff destructive
    branch?: string,
    worktreePath?: string,
    commits?: string[],  // bounded, from failure.evidence
    commitCount?: number,
    filesTouched?: number,
    pr?: number,         // only when the action closes a PR
  },
  nextAttemptAt?: string // action "none" for auto-retry classes
} | null
```

Mapping. Derive it from the folded state and `failure`, not from `detail` text:

| Situation | Action | Title / explanation |
|---|---|---|
| `branch_collision`, `retry: operator` (unpushed commits) | `requeue`, destructive | **Discard and requeue**: "Deletes branch `…` and N unpushed commits (`ada24ade`, …; M files), then starts the plan item again." |
| `agent_declined`, `until_input_changes` | `retry_now`, not destructive (override) | "The agent declined to build this." Show the agent's message and the artifact paths. Explain that it re-arms by itself when the task file or spec changes on main. **Retry now** is the override and dispatches once. |
| `branch_collision`, `adopt` | `none` | "An open PR (#N) already owns this branch; the engine adopts it on the next observation." |
| any `auto` class (outages, patch failures, `other`) | `none` | "The engine retries by itself; next attempt at …", using the backoff schedule already in working state. |
| auth / Tessera unconfigured / credential invalid | `none` | Instruction text for the operator fix (the spawn breaker). No button. |
| `steward_awaiting_input` | `respond` | Unchanged semantics. The engine refuses recover over a pending question. |
| no-PR slice, nothing to lose | `requeue`, not destructive | **Requeue** |
| PR-bearing slice, dead steward | `relaunch` or `recover` (ladder rung 0–1) | The ladder's gentle rungs, still the right first move when a PR exists |

`title` and `explanation` are server-owned copy so wording changes don't need a
console release. Keep `action` a bounded enum (it may become a metric label).

**`retry_now`** may not exist as a lever today. Check whether
`POST /slices/:id/recover` or the `until_input_changes` re-arm (#752,
`dispatch.ts` / `pure/slice.ts`) can be triggered by an operator. If not, add a
minimal lever that re-arms the hold once. Don't route it through requeue: there
is nothing to discard.

## Start over folds into Requeue

- The ladder's **rung 3 for a slice with no PR** goes through the same Brood
  teardown as requeue (`teardownIncarnation` in `handlers/requeue.ts`, which
  reclaims the real `feature/` branch and worktree via `managerWorkspace` /
  `findWorktreeForBranch`). It no longer leaves the workspace behind.
- Rung 3 must **not** silently discard unpushed work. When teardown would lose
  commits (the same unpushed-commit check Hatchery uses; reuse
  `src/hatchery/orphan-branch.ts` / `launch-failure-evidence.ts` rather than
  re-deriving it), rung 3 refuses and the remediation becomes
  **Discard and requeue**. An operator-pressed "recover" can never be the
  thing that deletes commits.
- Rung 3 for PR-bearing slices: decide whether it also becomes requeue-with-
  teardown (keeping the PR unless `closePr`), and justify the choice in the PR.
  Rungs 0–2 are unchanged.
- **Wording:** "Start over" disappears from engine-served copy. Plain
  **Requeue** when nothing would be lost; **Discard and requeue** when
  something would.

## Destructive confirmation (no TOCTOU)

`POST /slices/:id/requeue` (`src/legate/loop/http.ts` ~686, `resolveRequeueTarget`
~417) should accept the discard set the operator confirmed, e.g.
`expectDiscard: {branch, headSha}`. Brood teardown on the next tick then
refuses (409, or a recorded refusal event, whichever fits the lever's async
202 model) if the branch head moved past what was shown. Without it, a requeue
confirmed against "1 commit" could delete 5. A requeue with no expectation
keeps today's behavior for existing callers (CLI and older consoles) but is
attributed as unconfirmed. Validate the approach against how the requeue
handler executes before building it.

## What exists today (verified on `origin/main` at `5b43a207`)

- **`GET /escalations`:**
  - `EscalationEntry` and `escalationsForWorkingState` in
    `src/legate/loop/http.ts` (~319–375). They already carry `failure:
    LaunchFailure | null` via `parseLaunchFailure(s.launch_failure)`.
  - Add `remediation` there. A pure function (e.g.
    `src/legate/loop/pure/remediation.ts`) that takes the slice, the failure
    and the backoff state is the natural seam and is unit-testable.
- **Failure types:** `src/hatchery/launch-failure.ts` (classes, policies,
  `LaunchFailureEvidence`: branch, worktreePath, verdict, commits, counts,
  agent message, declined artifact blobs).
- **Operator levers:** `src/legate/loop/http.ts` `registerSliceLever` for
  `recover`, `merge`, `relaunch`, `resend`, plus `requeue` and
  `escalations/:id/respond`.
- **Ladder:** `src/legate/loop/handlers/recovery.ts` (rungs 0b, 0a, 1, 2, 3;
  rung 3 calls `dropRecoveredSlice`, then `slice.recovery.requested {rung:3}`).
- **Requeue:** `src/legate/loop/handlers/requeue.ts`, through Brood exact-path
  teardown (#155: never a prune).
- **Console (`March-Private`, `origin/main` at `a0ec825`):**
  - `apps/ui/core/src/commonMain/kotlin/march/console/core/Asks.kt`:
    `RecoveryOutcome`, `recoveryOutcome()` (~136–143), `LAUNCH_FAILURES`
    (~96), the requeue-requested state (~196–214), the dispatch-recovery
    retries text (~326)
  - `.../core/Offers.kt`: `recover()` (~185–212, "Start over" / "Restart
    agent"), `requeue()` (~219–235), per-group ordering (~255–261), the
    "use Start over afterwards" note (~153)
  - `.../core/AgentTrouble.kt`: remedies for auth and rate_limit only
  - `packages/contract-client/src/commonMain/kotlin/march/contract/Legate.kt`:
    `LegateEscalations` / `LegateEscalation` (~60–104), requeue request (~108–132)
  - `apps/ui/server/src/main/kotlin/march/console/server/ActionService.kt`:
    recover is still a direct Herald append of `slice.recovery.requested`
    (~266–279). Since #593 the legate has an authenticated
    `POST /slices/:id/recover`. Move to it while you're there, if that's in reach.
  - There is no `AGENTS.md` or `CLAUDE.md` in March-Private. Read its README and
    CI workflow (`.github/workflows/`) for build and test commands.

## Console PR (March-Private)

- Add `failure` and `remediation` to `LegateEscalation` (all optional, so an
  older engine still decodes).
- When an escalation carries `remediation`, render exactly that one action, or
  the instruction text when `action: none`. Show `discards` in the confirmation
  for destructive actions, and send `expectDiscard` with the requeue.
- When it doesn't (an older engine), keep today's behavior. Don't break the
  console against the currently deployed stack.
- Delete the client-side ladder port for remediated escalations: the
  `recoveryOutcome` → START_OVER path and the launch-failure branches in
  `Offers.kt`. Leave non-launch flows alone (questions, review, merge).
- Tests: Offers and Asks tests for each remediation, the fallback without
  one, and no Start over anywhere for a no-PR launch failure.

## Observability (per `CLAUDE.md`)

- A span event or attribute (`march.remediation`) on the lever span when an
  operator acts, carrying the remediation action they acted on.
- An errored span when an `expectDiscard` requeue is refused because the branch
  moved.
- Rung-3 refusal (unpushed work) emits an errored span on the recovery handler.
- Optionally a gauge `march_legate_escalations{remediation}` (bounded enum).
  Then update `docker/grafana/` if it's added.

## Tests (required; assert outcomes, not calls)

- **Pure remediation table:** one case per row above, including the fallback
  for a `hatchery_dispatch_failed` without a folded `failure` (pre-#752 events).
- **Multi-tick coordinator scenarios** extending
  `src/legate/loop/launch-failure-classes.integration.test.ts` (#752's
  stateful world):
  - diverged collision → `/escalations` serves **Discard and requeue** naming
    the SHAs → operator requeues with `expectDiscard` → the branch is gone and
    the **next dispatch succeeds**
  - the same, but the branch gains a commit between view and confirm → the
    requeue is refused and nothing is deleted
  - no-PR slice, nothing to lose, operator presses recover → rung 3 reclaims
    the workspace → the next dispatch does **not** collide (the #745 gap,
    through the ladder this time)
  - no-PR slice with unpushed commits, operator presses recover → rung 3
    refuses, commits intact, remediation is Discard and requeue
  - `agent_declined` → `retry_now` dispatches exactly once, then holds again on
    a second decline
- **Real-git test:** a leftover `feature/` branch and worktree with an unpushed
  commit is removed by requeue through Brood's actual exact-path teardown, and
  a dispatch afterwards does not collide. The plan lists this; check whether
  #745 or #752 already added it before writing another.

## Out of scope

- Re-classifying failures or changing retry policy (step 2, done).
- The two live stuck jobs. Don't requeue or clean them by hand. Once this is
  deployed, attach-helper should show one **Discard and requeue** naming
  `ada24ade`, and tessera should show "the agent declined" with **Retry now**.
- The ~60 parked tessera worktrees, and SmithyCli.

## Verification and delivery

- Fresh March worktrees need Node 22 on PATH: `export
  PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.
- **March:** `npm run typecheck`, `npm run build` and `npm test` all green
  (use the `npm run` scripts only, see `AGENTS.md`). Update
  `docs/subsystems/legate/contract.md` (`/escalations` shape, the requeue
  `expectDiscard` field, rung 3) and any others you touch.
- **March-Private:** its Gradle build and tests green, per its CI workflow.
- Two PRs, each branched from its repo's `origin/main`, titled in the repo's
  `<area>: <outcome>` style (e.g. `legate: serve one remediation per
  escalation`). The console PR links the engine PR and says which engine
  version it needs for the new behavior. Link `plan.md` and this handoff in
  both summaries.
- Don't deploy, and don't merge.
