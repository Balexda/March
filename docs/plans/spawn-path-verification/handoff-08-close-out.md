# Handoff 08: verify on the live stack and close the plan

Part of the spawn-path verification plan ([`plan.md`](plan.md)). Steps 02–07
are merged, and the operator has deployed them. This step turns "merged" into
"working", and records the outcome. Where something does not behave as
described, **diagnose and report it. Don't patch around it.** A fix is its own
PR.

## Precondition

- Read the plan's status table. Every row from 02 to 07 has a PR number, or a
  note saying it was dropped and why.
- Confirm each service runs a build that contains those PRs. Step 04 added a
  build stamp to `/healthz`; use it.
- If something is not deployed, stop and say so with a `NEED:` line. Do not
  deploy.

## 1. CI (read-only)

On the latest `main` run of `.github/workflows/ci.yml`:

- The real-Docker lane (step 02's file, and step 03's scenarios) ran on the
  Node 22 leg and reports a test count, not a skip. Give the count and the
  wall-clock time.
- No layer reports an empty pass. The runner lists no file as being in no
  layer.
- `npm run test:taxonomy` ran.

## 2. The live stack (read-only, except the canary)

Use the `march.debug` skill.

- **Readiness.** Hatchery's `/readyz` shows the daemon, the spawn images and
  each backend's credential. `march doctor` reports the same. `march status`
  is healthy.
- **The canary.** Run it on demand once. Report the result per backend, the
  spawn's duration, and that it left nothing behind: no container, no image,
  no branch, worktree or session. It makes one short agent call per backend;
  that is the cost the operator accepted in the plan's decision 2.
- **The timer.** Show the last scheduled canary, its age against the
  interval, and the metric and the alert rule in Grafana.
- **Classes.** For any launch failure that occurred since the deploy, show
  that the class on the job, the `slice.escalated` event and the console text
  agree with what actually failed.
- **Stderr.** For one failed spawn since the deploy, show that
  `spawn-stderr.log` exists next to `spawn-output.log`.

**Do not break the live stack to test a check.** The failing cases were proven
in CI. Here, show the passing state and whatever real failures happened by
themselves.

**Do not press Requeue, Recover or Retry now on any job.**

## 3. Close the plan

- Set `plan.md`'s Status to done, and complete the status table.
- Add an **Outcome** section in the style of
  `docs/plans/launch-failure-recovery/plan.md`: for each gap G1–G6, what closed
  it and the evidence. Say what was verified live and what was not.
- For each of the four incidents in "Why this exists", state which check
  would now catch it, and at which point: before merge, at upgrade, or within
  one canary interval.
- List the follow-ups found along the way. Known ones:
  - a canary that goes through the steward, the push and a PR, on a sandbox
    repository
  - RFC 2026-002 M3: port the lane's scenarios to Cucumber.js
  - RFC 2026-002 M7: a full-loop L3 test, after which the L3 job returns
  - recordings of agent output that step 06 listed as still to be made
- One docs PR, titled `docs: record the spawn-path verification outcome`.

## Delivery

- A verification report in your final message: per item, expected, observed,
  evidence.
- One docs PR. Don't merge. Don't deploy.
- Fresh worktrees need Node 22 on PATH:
  `export PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.
