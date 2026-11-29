# Plan: spawn-path verification

Status: proposed (2026-11-28). Owner: operator. Read against `origin/main` at
`a54e630f`. Follows [`../launch-failure-recovery/plan.md`](../launch-failure-recovery/plan.md).

| # | Handoff | PR | State |
|---|---|---|---|
| 01 | [Put the plan on main, then verify the decline fix live](handoff-01-verify-decline-fix.md) | | dispatched 2026-11-29; its second part waits on the operator deploying #759 |
| 02 | [Real-Docker Hatchery lane](handoff-02-real-docker-hatchery-lane.md) | | ready |
| 03 | [Cause every failure class for real](handoff-03-failure-classes-for-real.md) | | needs 02 |
| 04 | [Preflight checks](handoff-04-preflight-checks.md) | | ready |
| 05 | [Canary spawn](handoff-05-canary-spawn.md) | | needs 04; uses 02's harness if merged |
| 06 | [Honest layers and inputs](handoff-06-honest-layers.md) | | ready |
| 07 | [Keep the worker's stderr](handoff-07-worker-stderr.md) | | ready |
| 08 | [Close-out](handoff-08-close-out.md) | | last |

Sessions are dispatched one at a time, in this order unless the operator says
otherwise. Each handoff is one PR.

## Why this exists

Four times in a row the live stack stopped launching work while CI,
`/readyz` and `march doctor` were all green:

| Incident | What broke | Why every check was green |
|---|---|---|
| Tessera credentials missing | Hatchery could not get a GitHub credential | It was host configuration. CI has no live host, and nothing ran a spawn on the stack after the configuration changed. |
| codex login expired | The agent could not authenticate inside the container | Hatchery only checks that the credential directory exists. An expired login is found from the output of a real job. |
| Branch collision loop (#745, then #748–#754) | A leftover branch made every retry collide | Tests asserted calls ("teardown was called with X") against a world that held no state. |
| `agent_declined` never detected (#752, fixed by #759) | The scaffold reported a decline on stderr; Hatchery reads stdout | Every test typed the log string, marker included. Nothing ran the scaffold through the capture. |

The launch-failure recovery plan fixed the last two and wrote down why its
tests missed them. Each fix then added tests for its own failure. This plan is
about the shape they share: **each check was true about the part it ran, and
none ran the join that failed.**

## What the checks cover today

A service spawn goes through these stages (`executeHatcherySpawn` in
`src/hatchery/spawn-handoff.ts`):

1. backend credential presence check
2. Castra launches the steward session and its worktree
3. spawn record, Brood registration
4. pin the base (a Tessera GitHub token, for a GitHub origin)
5. snapshot image build
6. `docker create`, `cp`, `start`
7. `docker wait`, then `docker logs` (stdout only)
8. agent-failure scan, then the exit-code class
9. patch extraction and eligibility
10. apply and commit in the steward worktree
11. push, steward review, PR

What runs those stages before real work does:

| Where | What is real | What is not |
|---|---|---|
| L0 and L1 | Each stage, given typed inputs. Since #759, `src/testing/fake-docker.ts` runs the real scaffold through the real capture code, for the decline case. | Everything across a stage boundary, other than that one case. |
| L2, five files | Two run a real Docker daemon (`concurrent-dispatch`, `declined-dispatch`), both through the legacy `march spawn dispatch` CLI, which has no classification, extraction, steward or attempt. | `serve-spawn.integration.test.ts` is the only test of the service path, and its `docker` is a shell script: `wait` always prints 0 and `logs` prints a canned line. Two more files mock `node:child_process`. |
| L3 | Nothing. Zero files carry `@l3`. | The runner prints "layer passes empty" and exits 0, so the CI job is green. |
| `/readyz` | Castra reachable, a Tessera GitHub grant, a rolling window of real job outcomes. | "docker" means the binary is on PATH; the daemon is not contacted. No spawn image check. No agent credential check. |
| `march doctor` | Seven wiring and hygiene checks. | None asks Hatchery anything or runs a spawn. |
| `march upgrade` | Recreates the containers. | Verifies nothing afterwards. |

The gaps:

- **G1. No test runs Hatchery's service path against a real daemon.** Stages
  6–9 are where the last incident was.
- **G2. Most failure classes are tested from typed inputs only.** From reading
  the code (not run): in the service path, an error with no class attached at
  its throw site is recorded as `extraction_rejected`, "Spawn output did not
  yield an eligible patch." That would cover a Docker failure, a Castra
  failure, and a Tessera failure during the base pin, so `docker_error`,
  `castra_error`, `tessera_unreachable` and Tessera-side `auth` may be
  unreachable from a real spawn. Handoff 03 proves or refutes this first.
- **G3. A layer can report green without running.** L3 is empty. A test file
  with a scope tag but no `@ci` is dropped from every layer without a message.
  `npm run test:taxonomy` is not in CI. The service-path test skips silently on
  the Node 20 leg.
- **G4. Nothing runs a spawn on the live stack until real work does.** Both
  configuration incidents sit here. CI cannot see them at all.
- **G5. A worker's stderr is thrown away.** Today's diagnosis was possible
  only because parking had kept the container.
- **G6. Stand-ins for the agent CLI's output are typed.** The auth and
  rate-limit detection reads codex JSON events that tests write by hand.

## Principles

- **A check is evidence only for the joins it ran.** Every boundary between
  two components has at least one test where the real producer feeds the real
  consumer through the real transport.
- **Stand-ins are produced, or recorded.** A test input that represents
  another component's output comes from running that component in the test, or
  is a recorded artifact with its provenance. It is not typed from memory. An
  incident fix carries the artifact that showed the failure.
- **A layer that ran nothing reports nothing.** Empty, skipped and excluded
  are visible states, never a pass.
- **What CI cannot reach is checked on the live stack.** Credentials, logins,
  images and the daemon are checked where they live: by readiness checks, and
  by a canary that performs a real worker run after every upgrade and on a
  timer.
- **A canary runs the production code path.** A canary with its own copy of
  the launch code is the same hole again.
- **Failures keep their evidence, and their name.** The class and the text an
  operator reads say what actually failed.
- **Tests assert outcomes** (carried over): after the failure, the next
  dispatch succeeds.

## The work

### 01. Put the plan on main, then verify the decline fix live

#759 is merged and not deployed. First, commit this plan so later sessions
read it from `main`, and record the tessera job's state before the deploy.
Then, once the operator deploys, confirm on the live stack that the job is
classified `agent_declined` and holds, and close the open gap in the
launch-failure plan's Outcome. Read-only on the live stack.

Detail: [handoff-01-verify-decline-fix.md](handoff-01-verify-decline-fix.md).

### 02. Real-Docker Hatchery lane

Closes G1. The existing service-path harness already runs a real Hatchery
service, a real worker thread, a real Castra and Brood, and real git. Replace
its `docker` shell script with the disposable daemon the two CLI tests already
use, put a scripted fake agent in the worker image, and assert on the job
record for each way a worker can end: commits, edits without committing,
declines, crashes.

Detail: [handoff-02-real-docker-hatchery-lane.md](handoff-02-real-docker-hatchery-lane.md).

### 03. Cause every failure class for real

Closes G2. In the lane, cause each launch-failure class the way production
would (daemon down, Castra down, Tessera unconfigured, agent prints an auth
error, a leftover branch with unpushed work, a hung agent) and assert the class
the job reports and that the next dispatch succeeds once the cause is removed.
Fix whatever is reported wrong.

Detail: [handoff-03-failure-classes-for-real.md](handoff-03-failure-classes-for-real.md).

### 04. Preflight checks

Half of G4. `/readyz` asks the daemon instead of looking for a binary, checks
that the spawn images exist and that each backend's credential is present, and
reports its build. `march doctor` reads it. `march upgrade` waits for the
stack to be ready and says so.

Detail: [handoff-04-preflight-checks.md](handoff-04-preflight-checks.md).

### 05. Canary spawn

The other half of G4. Hatchery runs the worker half of a real spawn (image
build, container, real agent, capture, classification, patch extraction) on a
throwaway repository, with no steward, branch or PR. It runs after
`march upgrade`, on a timer, and on demand, and its result feeds `/readyz`, a
metric and an alert.

Detail: [handoff-05-canary-spawn.md](handoff-05-canary-spawn.md).

### 06. Honest layers and inputs

Closes G3 and G6. An empty layer is not a pass. Files dropped from every layer
are listed, and the taxonomy lint runs in CI. Skips in CI are visible. Tests
that mock the process boundary are not labelled as real-Docker tests. The
stand-in rule becomes a reviewer rule, and the agent-failure detection reads
recorded agent output.

Detail: [handoff-06-honest-layers.md](handoff-06-honest-layers.md).

### 07. Keep the worker's stderr

Closes G5. The container's stderr is saved as its own artifact next to
`spawn-output.log`. It is never parsed and never enters evidence.

Detail: [handoff-07-worker-stderr.md](handoff-07-worker-stderr.md).

### 08. Close-out

After the operator has deployed the above: confirm the checks and the canary
on the live stack, record the outcome here, and list what was not done.

Detail: [handoff-08-close-out.md](handoff-08-close-out.md).

## Decisions for the operator

Each handoff proceeds on the recommendation unless told otherwise.

1. **Framework for the lane (02, 03).** `docs/testing-strategy.md` §5 says L2
   is Cucumber.js, and RFC 2026-002 M3 ("first L2 vertical slice, spawn to
   steward") is where that starts. M3 is not started. #759 added a new vitest
   `@l2` file. **Recommendation: vitest now.** The lane is built on an existing
   vitest harness, and it should not wait on a framework migration. Handoff 06
   records the deviation in the strategy doc. M3 can port the scenarios later.
2. **The canary makes a real agent call (05).** One short turn per backend per
   run. **Recommendation: after every `march upgrade`, then every 6 hours,**
   for the backends that have a credential configured.
3. **The empty L3 job (06).** **Recommendation: the runner fails on an empty
   layer, and `test:l3-cassette` leaves `npm test` and CI until an L3 test
   exists.** The alternative keeps a job that is green and proves nothing.

## Operator actions, not session work

These are what stand between `march` and dispatching more work. As of
2026-11-29 07:16Z the queue has 0 dispatchable rows and 9 dependency-free ones:

| Rows | State | What clears it |
|---|---|---|
| 2 | in flight (`brood-cli-read-surface-us2-s1-forge`, `published-work-module-contract-us2-s1-forge`) | nothing needed |
| 1 | `tessera-credential-entitlement-service-us3-s1-forge`, retrying as `worker_exit` | Deploy #759 so it holds as `agent_declined`. The real unblock is answering SD-001 and SD-006 in the spec. |
| 1 | `interactive-session-attach-helper-us1-s1-forge`, `held_operator` | Keep or discard commit `ada24ade` (**Discard and requeue** in the console). |
| 5 | held by an archived slice with the same id: PRs #229 and #322 (merged), #333, #346 and #726 (closed) | `march legate requeue <slice> [--release-merged]`, after checking the old PR did not do the row's work. These never clear by themselves. |

Deploying #759 restarts the legate, which releases the in-memory backoff, so
tessera re-dispatches once on the first tick. Under the new Hatchery that run
should be its last.

## Out of scope

- The cassette infrastructure, the Cucumber.js migration and the full-loop L3
  test of RFC 2026-002 (M3, M5–M7). This plan adds the smallest real-Docker
  lane and the live checks. The RFC's milestones can absorb them.
- A canary that goes through the steward, the push and a PR. It needs a
  sandbox repository. Listed as a follow-up in handoff 05.
- The stuck jobs themselves. No session presses Requeue, Recover or Retry now.
