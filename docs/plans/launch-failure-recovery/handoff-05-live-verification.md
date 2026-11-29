# Handoff 05: verify the fix on the live stack, then clean up

Part of the launch-failure recovery plan ([`plan.md`](plan.md)). Everything is
merged:

| Repo | PR | What |
|---|---|---|
| March | #748 | Cut steering gate (`march:needs-steering`) |
| March | #752 | Structured launch-failure classes; retry follows the class |
| March | #754 | Brood re-checks a confirmed discard before deleting a branch |
| March | #753 | One `remediation` per escalation; Start over folded into Requeue; `expectDiscard` |
| March-Private | #47 | Console shows the engine's one remediation |

This step turns "merged" into "fixed". It confirms on the live `march` stack
that the two reproduction jobs now behave as the plan says, gets the console
onto the new build, and cleans up what the old retry loop left behind. Where
something doesn't behave as described, **diagnose and report it. Don't patch
around it.** A fix becomes its own PR or handoff.

## Live state at handoff (2026-11-29 ~02:25Z)

- **Engine:** v0.3.4 (`0b58f5f9`, includes all four engine PRs), deployed by
  the operator at 02:23Z. The legate is on `127.0.0.1:8787`; check
  `/healthz` `build`.
- **Console:** `march-console:latest`, built 2026-11-27 and up 31h. It's
  **pre-#47**: it still shows Start over and Requeue.
- **`interactive-session-attach-helper-us1-s1-forge`:**
  - escalated `hatchery_dispatch_failed`, `/queue` decision `recovery_backoff`
  - `failure: null`, because the escalation predates #752, so its remediation
    is the fallback "Retrying automatically"
  - Expected: its next dispatch, under the new Hatchery, collides with the
    diverged branch, is classified `branch_collision` / `operator`, and holds
    (`held_operator`). `/escalations` then serves **Discard and requeue** naming
    `ada24ade` (13 files).
- **`tessera-credential-entitlement-service-us3-s1-forge`:**
  - `/queue` decision `recovery_due`, so it dispatches imminently
  - Expected: the agent declines (exit 3), the failure is classified
    `agent_declined` / `until_input_changes`, and it holds
    (`held_until_input_changes`). The remediation is "The agent declined" with
    the agent's message and **Retry now**. There are no further dispatches while
    the task file and spec are unchanged.
- **Parked worktrees:**
  - 473 manifests in `~/.march/hatchery/parked/`
  - about 240 `parked` worktrees on `~/Development/March`
  - Pre-#752 parks have no `failureClass`, so #752's cap leaves them alone.

## 1. Verify the engine (read-only)

Use the `march.debug` skill for fold, event log and trace reading. Check
`march legate` and `march status` for the commands.

For each of the two jobs, record:

- the `/queue` decision and the `/escalations` `failure` and `remediation`, over
  enough ticks to show a hold actually holds (no new `hatchery.spawn` for the
  slice, and dispatch counts flat)
- the `slice.escalated` event with `failure` in Herald's log, and that a legate
  restart keeps the hold. A `docker restart march-legate` is acceptable; it's
  how #752 claims durability.
- the `legate.dispatch.held` span, the `march.failure_class` attribute on
  `hatchery.spawn`, and `march_legate_dispatch_items{decision=held_*}` in
  otel-lgtm / Grafana

Also confirm that the queue moves again. The plan's symptom was "0
dispatchable, 11 blocked behind them". Show that other work dispatches now that
these two hold instead of looping.

If attach-helper stays on `failure: null` / backoff and never re-dispatches,
that's a gap: pre-#752 escalations would never be classified. Find out why and
report it.

**Do not press Requeue, Recover or Retry now on either job.** Acting on them is
the operator's decision, and the `ada24ade` commit is theirs to keep or discard.

## 2. Get the console onto #47

- Find how the console is released and installed. March-Private's release
  workflow (#44, #46) cuts a console and updater release and installs it on
  the host; see `.github/workflows/` and `deploy/updater/`.
- **Before triggering a release, or replacing the running `march-console`,
  ask the operator with a `NEED:` line**, stating the exact version and command.
  It's outward-facing (a GitHub release) and replaces a running service.
- After install, at `http://127.0.0.1:8899/#/now/march`, check:
  - attach-helper shows one action, **Discard and requeue**, listing `ada24ade`
  - tessera shows "The agent declined" with its reason and **Retry now**
  - neither shows Start over
  - Screenshot or describe each; don't press them.

## 3. Clean up parked worktrees (destructive; dry-run first)

- **Inventory:** group `~/.march/hatchery/parked/*.json` by slice and by
  failure (class if present, otherwise the recorded reason or error). Cross-check
  each manifest's worktree path and branch against `git worktree list` and
  `git branch --list 'parked/*'` on the profile repos. Report manifests without
  a worktree, worktrees without a manifest, and the totals.
- **Proposal:** for each slice and failure, keep the first and the latest (the
  same rule as #752's cap), and remove the rest, plus their kept containers and
  images if any. Write the exact list (paths, branches, containers) to a file
  and **ask the operator to approve it with a `NEED:` line** before deleting
  anything. Flag any parked branch that has commits not on `origin`, since that
  could be real work, and leave it out of the default list.
- **Check the worktree contents too.** The exact-path helper runs
  `git worktree remove --force`, which deletes uncommitted and untracked files.
  Run `git -C <path> status --porcelain` on every removal candidate. List each
  worktree that has changes separately, with its changed files, and keep it out
  of the default list. Remove one only after its patch is preserved, or after
  the operator accepts in so many words that the patch will be lost.
- **Execution, once approved:** by exact path and branch only, through the
  existing helpers where they apply. Never `git worktree prune` or a glob
  delete (#155). Re-run the inventory afterwards and report before and after.
- If the cap's code path (#752) could do this itself for pre-#752 parks, for
  example by treating a missing `failureClass` as its own class, say so as a
  follow-up instead of building it here.

## 4. Commit the plan

`docs/plans/launch-failure-recovery/` (`plan.md` and handoffs 01–05) is
uncommitted on `feature/brancy-still-colliding`
(`~/Development/WorkTrees/March/feature-brancy-still-colliding`).

- Copy it into your worktree.
- Set `plan.md`'s status to done, with the PR list and a short **Outcome**
  section from steps 1–3 above. Say what was verified live and what wasn't.
- Open one docs PR titled `docs: record the launch-failure recovery plan and
  its outcome`.

## Follow-ups to list, not do

- SmithyCli issue: `smithy.cut` emits forge gates as structured debt-table
  data. Draft text is in #748's body; filing it needs the operator's go-ahead.
- Smithy readiness: show gated slices as held ("needs decision SD-001")
  instead of dispatching them.
- Anything section 1 finds.

## Delivery

- One docs PR, a verification report in your final message (per job: expected,
  observed, evidence), and the cleanup before and after.
- Don't merge.
- Deploy only the console, and only after the operator answers the `NEED:`.
