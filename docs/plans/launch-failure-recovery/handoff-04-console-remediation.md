# Handoff 04: land the console half of step 3 (March-Private #47)

Part of the launch-failure recovery plan ([`plan.md`](plan.md)). The engine work
for all three steps is merged:

| PR | What |
|---|---|
| Balexda/March#748 | Cut steering gate (`march:needs-steering`) |
| Balexda/March#752 | Structured launch-failure classes; retry follows the class |
| Balexda/March#754 | Brood re-checks a confirmed discard before deleting a branch (handoff 03b) |
| Balexda/March#753 | One `remediation` per escalation on `GET /escalations`; Start over folded into Requeue; `expectDiscard` on requeue (handoff 03) |

The console half is **Balexda/March-Private#47** ("console: show the engine's
one remediation per escalation"). It's still open, and your job is to get it
mergeable. Read [`handoff-03-one-remediation.md`](handoff-03-one-remediation.md)
(the "Console PR" section) and
[`handoff-03b-brood-guarded-teardown.md`](handoff-03b-brood-guarded-teardown.md)
for the intent.

## State of #47 (2026-11-29)

- Branch `feature/launch-failure-remediation`, one commit `ad140e9` (2026-11-28
  16:13), on top of `a0ec825`. Worktree:
  `~/Development/WorkTrees/March-Private/feature-launch-failure-remediation`.
- **Behind main:** `origin/main` now has `1db9af5` (detekt with a defect-class
  rule set and a baseline, #48). Rebase onto it and make detekt pass. Don't
  widen the baseline to hide new findings in this PR's code.
- **Reviews:** CodeRabbit requested changes (3 actionable comments) and Codex
  left 1 P2. Read them all (`gh api repos/Balexda/March-Private/pulls/47/comments`
  and the review bodies):
  - Codex P2, `ActionService.kt`: forward the confirmed `closePr` flag for
    remediated requeues.
  - CodeRabbit, `Asks.kt` (1) and `ActionService.kt` (2, major).
  - Fix what's right; reply with reasoning to what isn't. Resolve the threads
    you addressed.
- **Engine drift:** #47 was written before #753's last commits and before #754.
  Re-read the **merged** contract and reconcile the client against it, not
  against what #47 assumed:
  - `EscalationEntry` and the remediation shape in `src/legate/loop/http.ts` and
    the pure remediation module #753 added (find it under `src/legate/loop/pure/`)
  - the requeue body (`expectDiscard {branch, headSha | null}`, `closePr`) and
    its validator
  - the refusal surface: what the legate records or serves when a confirmed
    discard is refused (`discard_moved` / `unverified` from #754, and #753's
    "records what it found, so the next remediation names the real commits").
    The console should show that refusal plainly ("the branch moved since you
    looked; review the new commits") and offer the refreshed remediation. It
    shouldn't show a generic error.
  - `docs/subsystems/legate/contract.md` and `docs/subsystems/brood/contract.md`
    in `March` at `origin/main` (`8f84a2c0`)
  - Every new field in `LegateEscalation` stays optional, so the console still
    works against an engine without #753 (the currently deployed stack).

## Done means

- One action per remediated escalation. No "Start over" anywhere for a no-PR
  launch failure. Destructive confirmations list `discards` (branch, commit
  SHAs, count, files) and send `expectDiscard` with `closePr` when the
  remediation closes a PR.
- Fallback to today's behavior when an escalation carries no `remediation`.
- Tests for each remediation action, the fallback, the refusal display, and the
  `closePr` forwarding.
- Gradle tests, the Wasm compile and detekt green locally and in CI (the PR's
  checks: "Gradle tests and Wasm compile", "Updater install scripts"). There's
  no `AGENTS.md` in March-Private; take commands from `.github/workflows/` and
  the README.
- The PR body links the merged engine PRs (#752, #753, #754) and says the
  console needs an engine at or after `8f84a2c0` for the new behavior.

## Out of scope

- Engine changes. If the merged contract is wrong for the console, stop and
  describe it in a `NEED:` line. Don't patch `March` from this session.
- Deploying either repo, and the two live stuck jobs (attach-helper `ada24ade`
  and tessera us3-s1). They're the live verification once the operator
  deploys.
- The ~60 parked tessera worktrees, and the SmithyCli follow-up.

## Delivery

Push to the existing branch (force-with-lease after the rebase is fine on this
PR's own branch). Don't open a new PR, don't merge, don't deploy.
