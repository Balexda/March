# Handoff 05: a canary spawn on the live stack

You are implementing **step 05** of [`plan.md`](plan.md). Read it first. Step
04 added the cheap preflight checks. This step adds the one check that can
tell whether a worker actually runs.

## The problem in one paragraph

Nothing runs a spawn on the live stack until real work is dispatched. So a
stack that cannot launch a worker (an expired agent login, a broken spawn
image, a daemon that refuses containers, a scaffold that no longer matches its
reader) is discovered by a real job failing, and then by every job after it.
The preflight checks of step 04 see that a credential is present. Only a real
agent call can see that it works.

## Goal

Hatchery can run the worker half of a spawn on demand, against nothing that
matters, and report the result where the operator and the legate will see it.

1. It runs the **production code** for the worker half: image build, container
   create and start, wait, log capture, agent-failure scan, exit-code class,
   patch extraction.
2. It touches no profile repository, launches no steward, creates no branch
   and opens no PR.
3. It runs after `march upgrade`, on a timer, and on demand.
4. A failing canary is visible on `/readyz`, on a metric with an alert, and in
   the output of `march upgrade` and `march doctor`.

## What exists (read at `a54e630f`; go by name)

- **No canary exists.** The closest thing is the legate's breaker "probe
  tick", which is one real dispatch of queued work while the breaker is open.
- **`POST /spawns` cannot be the canary.** `executeHatcherySpawn`
  (`src/hatchery/spawn-handoff.ts`) launches the steward session and its
  worktree through Castra as its **first** stage, before any container runs.
  There is no mode that stops after patch extraction.
- **`march spawn dispatch` cannot be the canary either.** It runs in the CLI's
  process, not in the Hatchery container, so it has a different environment,
  different credentials and a different Docker socket. It also does no
  classification and no extraction.
- **The worker half** is the `image_build` and `container_run` stages through
  `patch_extract` in `executeHatcherySpawn`: `createBuildContext`,
  `writeSpawnDockerfile`, `buildSpawnImage`, `createSpawnContainer`,
  `copyPromptToContainer`, `startSpawnContainer`, `waitForSpawnContainer`,
  `readSpawnContainerLogs`, `classifyAgentFailure`, `workerExitFailure`,
  `extractPatchFromSpawnOutput`.
- **Readiness:** `src/hatchery/service/readiness.ts`. `SpawnWindow` already
  turns consecutive real failures into `degraded` and `down`.

## Design (a starting point; refine against the code)

- **One shared function, not a copy.** Pull the worker half out of
  `executeHatcherySpawn` into a function that both the real spawn and the
  canary call. If the canary has its own copy of the launch sequence, it can
  pass while the real path is broken, which is the hole this plan exists to
  close. If the extraction is too invasive for one PR, do it first as a
  refactor-only PR with no behaviour change, and say so.
- **The repository** is a temporary directory Hatchery creates: one file, one
  commit. It is deleted afterwards.
- **The prompt** is fixed and tiny, for example: append one named line to one
  named file and commit. The canary passes when the extracted patch contains
  that line.
- **Per backend.** Run it for each backend whose credential is present.
- **Surface:** a Hatchery route to start one and a route to read the latest
  result per backend, plus a CLI command (`march hatchery canary` or
  `march doctor --canary`).
- **Timer** inside the Hatchery service, with the interval from an environment
  variable. The plan's decision 2 recommends 6 hours. It must be possible to
  turn it off. Never run two canaries at once, and never let one hold a spawn
  slot that real work is waiting for.
- **`march upgrade`** runs it after the stack is ready (step 04's wait) and
  prints the result. A failing canary makes the command exit non-zero.
- **Readiness.** A failed canary, or one older than twice the interval, makes
  `/readyz` `degraded` with a reason that names the class. Decide whether it
  should ever be `down`; a canary that is wrong would then stop all dispatch.
  Recommend one and say why.
- **Cleanup always.** Container, image and temporary directory are removed on
  every path. A canary never parks.
- **Bounded cost.** One short turn per backend per run, with a short timeout.

## Tests

- **In the lane.** If step 02's shared dind helper is merged, run the canary
  against the real daemon with the fake agent:
  - the agent does the task: the canary passes
  - the agent prints an auth error: the canary reports `auth`
  - the base image is missing: the canary reports the Docker failure
  - afterwards: no container, no image, no temporary directory, and no branch,
    worktree or session anywhere
- **The shared function.** The existing spawn tests must still pass unchanged
  after the extraction. That is the evidence it changed nothing.
- **Readiness** derivation with a failed and a stale canary.

## Observability (per `CLAUDE.md`)

- A `hatchery.canary` span, errored on failure, with `march.failure_class`.
- A counter by backend and outcome, and a gauge for the time of the last
  success. Low-cardinality labels only.
- A panel and an alert rule under `docker/grafana/`: alert when the last
  success is older than twice the interval.

## Constraints

- **No secrets** in the result, the span or the log line. Report the class
  and a bounded reason.
- **`march` CLI commands work from a plain `npm i -g`:** HTTP to the service
  only.
- **The canary does not count as a real job** in dispatch metrics or in
  `SpawnWindow`, or it will hide a real failure streak.

## Out of scope

- The steward half: the Castra launch, the base pin, the push and the PR. The
  `/readyz` checks for Castra and the Tessera grant cover reachability. A
  canary that goes all the way to a PR needs a sandbox repository; list it as
  a follow-up.
- Running the canary on the live stack. That is the operator's deploy, then
  step 08.

## Verification and delivery

- Node 22 on PATH; `npm run typecheck`, `npm run lint`, `npm run build` and
  `npm test` green; `npm run` scripts only.
- Update `docs/subsystems/hatchery/contract.md`, the CLI documentation and
  `docs/Observability.md`.
- Branch from `origin/main`. One PR (or two, if the extraction is split out),
  for example `hatchery: canary spawn that runs the real worker path`. Fill
  row 05 of the plan's status table.
- Don't deploy, and don't merge.
