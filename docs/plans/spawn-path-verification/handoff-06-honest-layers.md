# Handoff 06: honest layers and inputs

You are implementing **step 06** of [`plan.md`](plan.md). Read it first. This
step changes the test runner, CI, a few labels and the reviewer rules. It
changes no product behaviour.

## The problem in one paragraph

A green result should mean something ran and passed. Today several things are
green without running. The L3 layer selects no files and reports a pass. A
test file with a scope tag but without `@ci` belongs to no layer, and nothing
says so. The only test of Hatchery's service path skips itself on one CI leg
without a trace. Two files labelled as real-Docker tests replace the process
boundary with a mock. And the inputs that stand in for the agent CLI's output
are typed by hand, which is the practice that hid the last incident.

## Goal

1. A layer that ran nothing is not reported as a pass.
2. A test file that no layer runs is listed, every run.
3. A skip in CI is visible, and a file that must run in CI cannot skip there.
4. A label says what the test does.
5. The stand-in rule is something a reviewer, human or automated, applies.
6. The agent-failure detection is tested against recorded agent output.

## Where to start (read at `a54e630f`; go by name)

- **The runner:** `scripts/run-layered-tests.mjs`.
  - The empty-layer path in `runLayer` prints
    `…; layer passes empty.` and returns 0.
  - `selectLayerTestFiles` keeps a file only if it has the layer's scope tag
    **and** both `@deterministic` and `@ci`.
  - The untagged guard only requires one recognized tag. So a file tagged
    `@l2` alone, or `@stochastic`, or `@scheduled`, is in no layer and passes
    the guard.
- **The full lint:** `scripts/test-taxonomy.mjs` (`npm run test:taxonomy`)
  checks one tag per axis. No workflow calls it. The spec that added it says
  CI wiring was deferred
  (`specs/2026-05-23-006-tag-taxonomy-and-coverage-lint/`).
- **CI:** `.github/workflows/ci.yml`. Four jobs, one per layer, each on Node
  20, 22 and 24. No Docker setup step; the real-Docker tests use the runner's
  host daemon. `publish.yml` runs `npm test` before a release.
- **Skips:**
  - `src/hatchery/service/serve-spawn.integration.test.ts` is under
    `describe.skipIf(!sqliteAvailable)`: it needs Node 22.5, so it never runs
    on the Node 20 leg.
  - The dind tests use `it.skipIf(!process.env.CI && !dockerAvailable)` and
    then fail hard in CI if Docker is missing. That is the right shape.
- **Labels:** `src/spawn/container-launch.test.ts` and
  `src/spawn/snapshot-build.test.ts` are `@l2` and `vi.mock`
  `node:child_process`. `docs/testing-strategy.md` §5 and `CONTRIBUTING.md`
  ("Test Layer Migration") name them as governed legacy files and define what
  counts as a material edit.
- **Reviewer rules:** `.github/instructions/tests.instructions.md` is the file
  about tests. `AGENTS.md` has `## Code Review Rules`. `.coderabbit.yaml` maps
  rule files to paths and holds no rule text;
  `scripts/reviewer-instructions.test.mjs` keeps the map in sync. See
  `docs/reviewer-instructions.md`.
- **Recorded agent output:**
  `src/templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/`
  holds three real `spawn-output.log` files from 2026-06-03, including a codex
  refresh-token failure. They are read only by a shell self-test,
  `src/templates/skills/march.debug/scripts/tests.sh`, which nothing in
  `package.json` or `.github/` appears to run.
- **`.gitignore`:** `*.log` is ignored everywhere except
  `src/templates/skills/**/fixtures/**/*.log`.
- **The detector:** `classifyAgentFailure` in
  `src/observability/agent-output.ts`. It reads codex JSON events. Whether
  claude-code output is classified at all was not confirmed.

## What to build

**The runner**

- An empty layer exits non-zero. The plan's decision 3 recommends removing
  `test:l3-cassette` from `npm test` and from `ci.yml` until an L3 test
  exists, with a comment saying when it returns. Update the release checklist
  in `CONTRIBUTING.md` to match. If the operator chose otherwise, follow that.
- Every run prints the test files that are in no layer, with the reason (which
  tag is missing). If any exist and are not under `tests/quarantine/`, fail.
- Run `npm run test:taxonomy` in the `l0` job.

**Skips**

- Find the simplest way to make CI report how many tests skipped per layer,
  and to fail when a file that must run in CI skipped entirely on the Node 22
  leg. Vitest's JSON reporter and a small check after the run is one way.
  Recommend one before building anything large.

**Labels**

- Read the Test Layer Migration policy before touching the two governed
  files. If changing only the tag block to the layer their content matches is
  a non-material edit under that policy, make it, and update the policy text
  and `docs/testing-strategy.md` §5. If it would trigger the Cucumber.js port,
  do not port: stop and ask with a `NEED:` line.
- Add a check to `scripts/test-taxonomy.mjs`: a file tagged `@l2` or `@l3`
  must not `vi.mock("node:child_process")`. There is no local ESLint plugin, so
  the taxonomy script is the place.
- `docs/testing-strategy.md` §5 says L2 is Cucumber.js. The repo now has
  vitest L2 files that use a real daemon (#759, and step 02 if merged). Add a
  short paragraph recording that, per the plan's decision 1.

**The stand-in rule**

Add to `tests.instructions.md`, and a one-line pointer in `AGENTS.md`'s review
rules:

- A test input that stands in for another component's output is produced by
  running that component in the test, or is a recorded artifact whose
  provenance is stated (where it came from, when, which tool version).
- A hand-typed stand-in is a finding when the component can be run or its
  output recorded.
- A fix for a failure seen on a live stack includes the artifact that showed
  it, or a test that reproduces it by running the real components.

Keep it short and concrete, with the `agent_declined` case as the example.

**Recorded agent output**

- Give recorded agent output a home that vitest tests read, and a `.gitignore`
  exception for it. Reuse the three existing recordings; do not duplicate them.
- Point the `classifyAgentFailure` tests at recordings for at least: an auth
  failure, a rate limit if one exists, and a clean success with token usage.
  Where no recording exists, leave the typed case and list it in the PR as a
  recording still to be made.
- Each recording carries a provenance note: spawn id, date, agent CLI version.
  `docker/spawn-codex.Dockerfile` pins `CODEX_VERSION`; the existing recordings
  predate the current pin. Say so. The canary (step 05) is what detects drift.
- Check every recording for secrets and private paths before it is tracked.
  The repository is public.
- Find out whether `tests.sh` runs anywhere. If not, wire it into CI or report
  why not.

## Out of scope

- Writing an L3 test, cassette infrastructure, or the Cucumber.js migration
  (RFC 2026-002 M3, M5–M7).
- Porting the two governed files.
- New real-Docker scenarios (steps 02 and 03).

## Verification and delivery

- Node 22 on PATH; `npm run typecheck`, `npm run lint`, `npm run build` and
  `npm test` green; `npm run` scripts only.
- The runner has its own tests (`scripts/run-layered-tests.test.mjs`,
  `scripts/test-taxonomy.test.mjs`). Extend them for each new rule.
- In the PR description: the list of files that were in no layer before the
  change, and what happened to each.
- Branch from `origin/main`. One PR, for example
  `tests: an empty or skipped layer is not a pass`. If it grows past what one
  review can hold, split the recorded-output work into a second PR. Fill row 06
  of the plan's status table.
- Don't merge.
