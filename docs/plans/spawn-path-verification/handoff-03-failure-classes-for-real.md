# Handoff 03: cause every launch-failure class for real

You are implementing **step 03** of [`plan.md`](plan.md). Read it first. Step
02 built the real-Docker lane for Hatchery's service path; this step uses it.
If step 02 is not merged, stop and say so.

## The problem in one paragraph

#752 gave every launch failure a class, and the legate's retry decision
follows the class. Two classes have since been proven on the live stack
(`branch_collision`, and `agent_declined` after #759). The rest are tested from
inputs a test author typed: an error object, a reason string, a log line.
`agent_declined` was tested the same way, and it never fired in production.

## A suspected defect to settle first

From reading the code at `a54e630f`, not from running it:

- `JobStore.create` gives every service spawn an attempt id, so every service
  spawn takes the integration-attempt path.
- In `executeHatcherySpawn`'s catch block, an error that is not a timeout, an
  apply failure or a publication failure, and is not in the `steward_send`
  stage, is recorded with `attempt.fail("extraction_rejected")`. Its
  diagnostic is fixed: "Spawn output did not yield an eligible patch."
- The class on the job is whatever the throw site attached (`launchFailureOf`).
  A Docker `LaunchError`, a Castra launch error and a `HatcheryGitHubError`
  from the base pin attach none.
- `jobFailure` then classifies from the integration reason, so the job reports
  class `extraction_rejected`, retry `auto`.

If that reading is right, a service spawn can never report `docker_error`,
`castra_error` or `tessera_unreachable`, and a Tessera credential failure
(`tessera:unconfigured` and its siblings, which map to `auth`) is reported as
`extraction_rejected`, with the remediation "Retrying automatically" instead
of "Fix the credential". The operator-facing text says the spawn output had no
patch when no container ran.

**Your first job is a failing test that settles this**, one way or the other.

## Goal

1. For each class in `LAUNCH_FAILURE_CLASSES` (`src/hatchery/launch-failure.ts`),
   the lane causes it the way production would and asserts what the job
   reports.
2. What is reported wrong is fixed, so the job's `error.failure`, the
   `slice.escalated` event, the span attribute, the metric label and the text
   an operator reads all name what actually failed.
3. For each class, once the cause is removed, the next dispatch succeeds.
4. A class that cannot be caused by any real path is deleted or marked
   unreachable with the reason, not left in the table as if it worked.

## Causes (a starting list; refine against the code)

| Class | A way to cause it in the lane |
|---|---|
| `docker_error` | Break the image build (remove the base image tag), or stop the daemon before `docker create`. |
| `castra_error` | Close the in-process Castra before submitting, or make the `agent-deck` stub fail on `launch`. |
| `tessera_unreachable` | Give the repo a GitHub-shaped origin URL and point Tessera at a closed port. `pinManagerWorktreeToDefaultBranch` only calls Tessera for a GitHub origin; a local path skips it. No request reaches GitHub, because the token call fails first. |
| `auth` (Tessera side) | The same origin with Tessera unconfigured, which gives `tessera:unconfigured`. |
| `auth`, `rate_limit` (agent side) | The fake agent prints the error events a real agent prints. Use recorded output, not typed: `src/templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/*/spawn-output.log` holds real codex output, including a `turn.failed` refresh-token error. |
| `timeout` | The fake agent sleeps. Find the wait timeout's knob (`waitForSpawnContainer`) and shorten it for the test. |
| `branch_collision`, unpushed work | A leftover `feature/<branch>` with a commit that is not on origin. Expect retry `operator` and the commit SHAs as evidence. Then delete the branch and dispatch again: it succeeds. |
| `branch_collision`, safe orphan | A leftover branch with no unique commits. Hatchery removes it and the dispatch goes through. |
| `patch_conflict` | The agent's patch touches a file that the steward worktree has changed since the snapshot. |
| `extraction_rejected` | Find out whether the real scaffold can exit 0 without printing the patch line. If it cannot, say so. |
| `commit_failed`, `push_failed`, `pr_failed`, `persistence`, `missing_lifecycle` | Cause what you can cheaply. `pr_failed` is already what the lane's success path ends in. List the rest as not covered, with why. |

## Fixing the classification

- Attach the class where the failure is known: at the throw site, or in the
  catch from the stage and the error type. Do not pattern-match the message
  where a typed error exists.
- Keep the integration `failureReason` vocabulary bounded. It is a Brood and
  Herald contract, and its diagnostics are fixed strings so that no secret or
  raw subprocess text leaks (see the rule at the top of
  `src/hatchery/integration-outcome.ts`). If you need a new reason, update
  `docs/subsystems/{hatchery,brood,herald}/contract.md`, the Herald
  `POST /events` validator and the reducer in the same change, and note the
  console's contract client as a March-Private follow-up.
- The legate builds the escalation text from the outcome
  (`completePendingHatcheryDispatches` and `escalate` in
  `src/legate/loop/handlers/dispatch-ops.ts`) and the remediation from the
  class (`remediationFor` in `src/legate/loop/pure/remediation.ts`). Once the
  class is right, check each text reads correctly for it.
- **The spawn breaker.** `SpawnBreaker` (`src/legate/loop/spawn-breaker.ts`)
  opens only on an agent-output `auth` failure. #752's table says a Tessera
  credential failure is also a stack-wide breaker condition. Find out what
  stops dispatch today when Tessera is unconfigured (Hatchery's `/readyz`
  `github` check and the legate's service health may already do it). If
  nothing does, report it as a finding. Don't widen the breaker in this PR.

## Legate side

For each class you newly prove, add one multi-tick scenario to
`src/legate/loop/launch-failure-classes.integration.test.ts`, in the style
#759 used: the fake Hatchery's failure is produced by running the real
classification on a real worker result, not written out by hand. Assert the
retry decision, the remediation served, and that the next dispatch succeeds
once the world changes.

## Observability (per `CLAUDE.md`)

A newly reachable class shows up as `march.failure_class` on `hatchery.spawn`
and as the `reason` label on `march.hatchery.dispatches`. Both are
low-cardinality by construction; confirm they still are. Update the dashboards
under `docker/grafana/` where they list reasons.

## Out of scope

- The canary and readiness checks (steps 04, 05).
- Saving stderr (step 07).
- The March-Private console.
- The two live stuck jobs.

## Verification and delivery

- Node 22 on PATH; `npm run typecheck`, `npm run lint`, `npm run build` and
  `npm test` green; `npm run` scripts only.
- In the PR description: a table with one row per class giving how it was
  caused, what the job reported before your change, and what it reports now.
  Include the classes you could not cause.
- Update the affected `contract.md` files in the same change.
- Branch from `origin/main`. One PR, for example
  `hatchery: report the class that actually failed for every launch failure`.
  If the fix and the scenarios together are too large to review, split them:
  scenarios that pass today first, then the fix with its failing cases. Fill
  row 03 of the plan's status table.
- Don't deploy, and don't merge.
