# Handoff 06: close the gaps the live check found

Part of the launch-failure recovery plan ([`plan.md`](plan.md)). Read its
**Outcome** section first (merged in #758). Steps 1–3 are merged and v0.3.4 is
live:

- attach-helper holds correctly (`held_operator`, **Discard and requeue**
  naming `ada24ade`). That held through a restart.
- tessera did not hold, because the exit-3 marker went to stderr. **#759**
  (merged 2026-11-29, `ec339a34`, **not released or deployed**) moves the marker
  to stdout and classifies it `agent_declined`.

This handoff closes what the Outcome left open. Work in order: section 1
proves #759 live, section 2 answers the operator's original complaint, and
sections 3–4 are the engine follow-ups.

## Live state at handoff (2026-11-29 ~07:15Z)

- Every service is on v0.3.4 (`0b58f5f9`). `origin/main` is two commits ahead:
  #759 and the #758 docs.
- `GET /queue?profile=march`: `dispatchable 0, blocked 14, total 24`. The
  frontier decisions are:
  - `in_flight` 2
  - `held_operator` 1 (attach-helper)
  - `recovery_backoff` 1 (tessera)
  - archived 5
- The last dispatch of any non-target row was 2026-11-27 21:50Z.

## 1. Prove #759 live (needs a release; ask first)

- #759 changes the worker entrypoint that **Hatchery** passes to
  `docker create`, so a Hatchery deploy is enough and no spawn image needs a
  rebuild (see the #759 PR body). Check how v0.3.4 was cut and deployed:
  `git show 0b58f5f9`, `CONTRIBUTING.md`'s release checklist, `march upgrade`,
  and `.github/workflows/publish-images.yml`.
- **Ask the operator with a `NEED:` line** before cutting a release or
  replacing any running container. Give the exact version and commands. Pass
  `GH_TOKEN=$(gh auth token)` on any upgrade from a Claude shell, then check
  Herald's `last_observe_duration_ms > 0` (see
  `/home/jmbattista/.claude/projects/-home-jmbattista-Development-March/memory/reference_march_upgrade_gh_token.md`).
- After the deploy, on tessera's next attempt:
  - Hatchery returns `agent_declined` / `until_input_changes` with the agent's
    message and the artifact blobs.
  - `/queue` shows `held_until_input_changes`.
  - `/escalations` shows "The agent declined" with **Retry now**.
  - The console (`http://127.0.0.1:8899/#/now/march`, already on #47) shows
    the same.
  - No re-dispatch over several ticks, and none after a `march-legate`
    restart.
- Read-only on both jobs. **Don't press Retry now, Requeue or Recover.**

## 2. Why the queue is still at 0 dispatchable

This was the operator's first complaint: Hatchery failures made the whole
system do nothing. The two jobs now hold or back off quietly, but nothing else
has dispatched since 2026-11-27. Find out why.

- For each of the 14 blocked rows, say what blocks it. A row could be:
  - depending on one of the two held slices, or on the in-flight ones
  - waiting on an unmerged PR
  - blocked by readiness or smithy-status
  - something else
- Use `GET /queue` items, `smithy status` on the plan checkout, and the
  `march.debug` skill.
- Decide whether the result is correct, i.e. everything really does depend on
  held work, or whether it's another stall. If it's correct, the gap is
  visibility. The Now view should say "N rows wait on attach-helper / tessera"
  rather than look idle; propose where that belongs, engine or console.
- If it's a stall, find the cause before fixing anything, and report it with
  evidence.

## 3. Engine follow-ups (one PR, `fix/launch-failure-followups`)

From the Outcome's "Follow-ups found" and "Restart releases auto-retry
backoff":

1. **A restart must not re-fire every auto-retry escalation.**
   - The dispatch-recovery backoff is in memory (#460), so each deploy
     re-dispatches every `recovery_backoff` slice on the first tick. That's a
     retry storm on every release.
   - Make the next-attempt time durable. For example, fold it from the
     escalation or a transition event, as #752 did for holds.
   - Keep AIMD and the existing backoff math.
   - Test: a restart in the middle of a backoff doesn't dispatch before the
     recorded time.
2. **The parking cap covers pre-#752 parks.**
   - `pruneParkedSpawns` skips manifests without `failureClass`, `repoPath` or
     `parkedAt`.
   - Pool those under a legacy class (the normalized error reason), take the
     repo from the profile, and order them by manifest mtime.
   - Same keep-first-and-latest rule, removal by exact path only (#155), and
     never remove a park with uncommitted changes in its worktree.
   - Test with real-git fixtures shaped like the live legacy manifests.
3. **Surface parks that hold uncommitted worker patches.** About 42 live parks
   ("message not delivered" or Castra-unreachable failures) hold applied,
   uncommitted patches that nothing reports. Expose a count per profile
   (metric and/or a `march` CLI listing). Keep it low-cardinality, and update
   `docker/grafana/` if you add a metric. Don't build recovery for them; just
   make them visible.

Each gets the observability `CLAUDE.md` requires and a contract.md update
(legate, hatchery) in the same PR. `npm run typecheck`, `npm run build` and
`npm test` all green. Fresh worktrees need `export
PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.

## 4. Record it

Add this handoff (it lives in your worktree at
`docs/plans/launch-failure-recovery/handoff-06-close-the-gaps.md`, uncommitted)
to the PR. Add an **Outcome, part 2** to `plan.md` covering sections 1–2: what
was verified, the queue diagnosis, and anything still open.

## Out of scope

- Acting on the two jobs. `ada24ade` and the SD-001/SD-006 decisions are the
  operator's.
- Deleting parks: section 3 automates the cap; no manual cleanup in this
  session.
- The SmithyCli issue (draft in #748) and Smithy readiness for gated slices.
  List them as still open.

## Delivery

- One PR from `fix/launch-failure-followups`, titled in the repo's
  `<area>: <outcome>` style.
- A final report: section 1 evidence, the section 2 diagnosis, and the PR link.
- Deploy only after the operator answers the `NEED:`. Don't merge.
