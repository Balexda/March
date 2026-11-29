# Handoff 01: put the plan on main, then verify the decline fix live

Part of the spawn-path verification plan ([`plan.md`](plan.md)). Read it
first. This step has two parts:

- **Part 1 runs now.** It commits the plan and records the state before the
  deploy.
- **Part 2 waits for the operator.** It verifies #759 on the live stack once
  the operator says it is deployed.

Both parts are read-only on the live stack. The only output is docs.

## Live state at handoff (2026-11-29 08:21Z)

- **`main`** is at `74ba819c`. It contains `ec339a34` (#759, "spawn: report a
  no-commit worker on stdout so Hatchery classifies agent_declined") and #758
  (the launch-failure plan and its outcome).
- **The live stack runs v0.3.4 (`0b58f5f9`)**, which predates #759. The
  legate's `/healthz` reports that build, started 05:27Z. The `march-hatchery`
  container was created at 02:23Z. **#759 is not deployed.**
- **`tessera-credential-entitlement-service-us3-s1-forge`** (profile `march`):
  - escalated at 05:28Z, after the legate restart re-dispatched it
  - latest spawn `20261129-6276b1`; the one before it was `20261129-10d3b8`
  - `/escalations` gives `failure: worker_exit / auto` and "Retrying
    automatically", next attempt at **12:18Z**
  - `/queue` decision: `recovery_backoff`
- **`interactive-session-attach-helper-us1-s1-forge`:** `held_operator`, with
  one remediation, **Discard and requeue**, naming `ada24ade` (13 files).
- **The plan files are not on `main`.** They are untracked in the operator's
  worktree at
  `~/Development/WorkTrees/March/feature-march-worker-exit/docs/plans/spawn-path-verification/`
  (`plan.md` and `handoff-01` to `handoff-08`).

## Part 1: put the plan on main, and record the "before"

### Commit the plan

- Copy the nine files from the path above into `docs/plans/spawn-path-verification/`
  in your own worktree.
- **Copy nothing else from that worktree, and do not change it.** It also
  holds an uncommitted fix for the same bug #759 fixed. That work is
  superseded and is the operator's to discard.
- Before committing, check:
  - The repository is public. No absolute home paths (use `~`), no email
    addresses, no tokens.
  - Every relative link resolves on `main`, including
    `../launch-failure-recovery/plan.md`.
  - The plan says it was read against `a54e630f`. `main` has one commit since
    (#756, an RFC document). If you find a statement in the plan that is wrong
    against `main`, fix it and say what you changed. Do not rewrite the plan.
- Do not start any other handoff's work.

### Record the state before the deploy

Read-only, with the `march.debug` skill. This gives part 2 a "before".

- For spawn `20261129-6276b1`: its exit code, and that
  `~/.march/logs/hatchery-spawns/20261129-6276b1/spawn-output.log` does **not**
  contain the line
  `march-spawn: worker produced no commit and the worktree is clean`. That file
  is the container's stdout.
- If the container `march-spawn-20261129-6276b1` still exists, show that the
  marker is on its stderr:
  `bash -c 'docker logs march-spawn-20261129-6276b1 2>&1 >/dev/null'`. Use
  `bash -c`: the session shell is zsh, and its multi-output redirection sends
  stdout down the pipe as well.
- The slice's `/queue` decision and its `/escalations` entry.
- How many times the slice has been dispatched since v0.3.4 was deployed
  (02:23Z).

### Open the PR, then ask for the deploy

- One docs PR, titled `docs: add the spawn-path verification plan`. In the
  description, list what part 2 will add under a "Pending" heading, as #758
  did.
- Then end your turn with a `NEED:` line asking the operator to deploy a
  Hatchery build that contains `ec339a34`, and to tell you when it is done.
  **Do not deploy.** Only the Hatchery build matters: Hatchery composes the
  worker's entrypoint when it creates the container, so no spawn image needs a
  rebuild.

## Part 2: verify, after the operator says it is deployed

### Confirm the build

Confirm the running **Hatchery** is a build that contains `ec339a34` before
anything else. The legate's `/healthz` reports a `build`; Hatchery's returns
only `{"status":"ok"}`, so find its build another way (image labels, the build
stamp the release workflow verifies) and say how you did. If you cannot tell,
say so: that is a finding for handoff 04.

### What should happen

- The deploy restarts the legate. Its retry backoff is in memory, so the
  tessera slice re-dispatches on the first tick after the restart.
- The agent declines again. Under the new Hatchery the worker prints the
  no-commit line on its own stdout line, and Hatchery classifies the exit
  `agent_declined` / `until_input_changes`.
- The legate holds the slice. There are no further dispatches while its task
  file and spec are unchanged.

### Record, with the evidence for each

- **The spawn.** The new spawn id, its exit code, and that its
  `spawn-output.log` contains the no-commit line.
- **The class.** The Hatchery job's `error.failure`: class `agent_declined`,
  retry `until_input_changes`, and the agent's last message as evidence.
- **The hold.** `/queue` shows `held_until_input_changes` for the slice, over
  enough ticks to show it holds: at least 30 minutes with no new
  `hatchery.spawn` for the slice.
- **The fold.** `slice.escalated` in Herald's log carries the `failure`.
- **The remediation.** `/escalations` serves "The agent declined" with the
  agent's message and **Retry now**. The console shows the same at
  `http://127.0.0.1:8899/#/now/march`, and no Start over.
- **Telemetry.** `march.failure_class=agent_declined` on `hatchery.spawn` and
  `legate.dispatch.held`, and
  `march_legate_dispatch_items{decision="held_until_input_changes"}` is 1.
- **Restart.** The hold survives `docker restart march-legate`. Before
  restarting, check `/queue` for any row in `recovery_backoff`: a restart
  re-fires each of those once. If there is one, ask with a `NEED:` line first.
- **attach-helper** is still `held_operator` with the same remediation.

**Do not press Requeue, Recover or Retry now on either job.**

### If it does not behave as described

Diagnose and report it. Don't patch around it. A fix is its own PR or handoff.
Check the worker's stderr on the kept container before theorising.

### Record the outcome

- In `docs/plans/launch-failure-recovery/plan.md`, change the Status line and
  the **tessera us3-s1** Outcome section to say the gap is closed by #759, with
  what you observed. Keep what was observed before as history.
- In this plan's `plan.md`, fill row 01 of the status table.
- Push to the same PR if it is still open, and retitle it
  `docs: add the spawn-path verification plan and record the decline fix verified`.
  If it has merged, open a second PR titled
  `docs: record the decline fix verified live`.

## Delivery

- After part 1: the PR link, the "before" record, and the `NEED:` line.
- After part 2: a verification report in your final message. Per item:
  expected, observed, evidence.
- Don't merge. Don't deploy.
- Fresh worktrees need Node 22 on PATH:
  `export PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.
