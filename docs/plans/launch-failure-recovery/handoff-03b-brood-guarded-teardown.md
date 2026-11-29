# Handoff 03b: Brood re-checks the discard before deleting a branch

Part of the launch-failure recovery plan (`plan.md` in this folder). It splits off from
step 3 (`handoff-03-one-remediation.md`, engine PR Balexda/March#753), which should
merge only after this lands.

## Why

Step 3 lets an operator confirm a destructive requeue. The console sends
`expectDiscard: {branch, headSha | null}`: the branch and the newest unpushed commit
they agreed to lose (`null` means "nothing"). The legate's requeue handler and the
recovery ladder's rung 3 check that against git before they ask Brood to tear down,
and refuse if the branch holds unpushed commits nobody confirmed.

The check and the delete happen in two processes, so a commit can land between them.
#753 narrows the window: before checking, the legate stops every steward it knows of
(`stopWorkspaceWriters` in `src/legate/loop/handlers/requeue.ts`: the recorded
session plus live sessions on the same worktree path). It cannot close the window,
for two reasons:

- The legate's view of sessions comes from Herald's fold. Brood lists Castra again
  at teardown and can find a steward Herald hasn't observed yet, such as a fresh
  re-key. That steward keeps writing until Brood stops it.
- Brood's teardown then deletes the worktree and branch without looking at the head.

CodeRabbit flagged this on #753, and it is right. Brood owns the lifecycle, so the
guard belongs there.

## What to build

The worktree is `~/Development/WorkTrees/March/feature-brood-guarded-teardown`,
on branch `feature/brood-guarded-teardown` from origin/main 5b43a207. The branch
tracks origin/main, so push with `git push -u origin feature/brood-guarded-teardown`.

1. **Request contract.** Add an optional `expectDiscard?: { branch: string; headSha: string | null }`
   to `TeardownRequest` (`src/brood/service/types.ts`). Validate it on
   `POST /sessions/:id/teardown` (`src/brood/service/routes.ts`) with the same shape
   Herald's validator uses in #753: branch 1–256 chars, headSha 7–64 hex or null, no
   other keys. Carry it through the client (`src/brood/service/client.ts` `teardown`),
   the legate seam (`src/legate/loop/clients/brood.ts` `broodTeardown`,
   `BroodTeardownOptions` in `src/legate/loop/state/types.ts`), and
   `march brood teardown` if that CLI exposes the request.
2. **The re-check** (`runTeardown`, `src/brood/service/teardown.ts`). Run it when
   `expectDiscard` is present and the group's `primary.branch` is set. Place it after
   compute is stopped and stewards are removed (so no known writer is left), and
   before step 4 (worktree). Read what deleting the branch would lose, using the rule
   in `lostWorkOnDelete` / `unpushedCommitEvidence` (`src/hatchery/launch-failure-evidence.ts`):
   commits not on any remote ref and not on the local default branch. Then:
   - The branch differs from `expectDiscard.branch` → refuse.
   - Git can't answer → refuse (never delete on an unknown).
   - There are unpushed commits and the newest isn't `headSha` (prefix match allowed,
     at least 7 chars) → refuse. Any unpushed commit when `headSha` is null → refuse.
   - Fewer commits than confirmed, or none → fine.
   - As shipped (#753/#754), `expectDiscard` also carries the confirmed
     `commitCount`. If the unpushed set grows past it, the re-check refuses even
     when the head still matches, for example when a remote ref that held an
     older commit was deleted after confirmation. The rule is
     `checkConfirmedDiscard` in `src/shared/branch-discard.ts`, and the test is
     "more than the 1 confirmed" in `src/shared/branch-discard.test.ts`.

   Keep the code that decides refusal in one place, shared by Brood and the legate.
   Move it out of `src/legate/loop/handlers/requeue.ts`, where #753 has it as
   `checkConfirmedDiscard`, into a module both can import. On main, the source of
   truth is the copy in #753's branch; take it from there, or re-derive it from the
   rules above.
3. **Make the delete itself conditional.** At step 5, delete with
   `git update-ref -d refs/heads/<branch> <observedHead>` (compare-and-delete), not
   with an unconditional `git branch -D`. That way a commit that lands after the
   re-check makes the delete fail instead of losing it. Check what
   `removeSpawnWorktreeExactAsync` in `src/brood/service/substrate.ts` does today;
   it lives behind the `TeardownSubstrate` adapter (#169), so extend that interface
   with an optional expected head instead of special-casing the host. Keep the
   exact-path, never-prune guarantee (#155).
4. **Refusal outcome.** On a refusal, delete nothing: no worktree and no branch. The
   session stays retryable, as it does for today's deferred steps. Return it in a
   shape the legate can tell apart from a generic failure. One option: a `branch`
   step with outcome `failed` and a stable detail prefix, plus a new
   `refusal: "discard_moved" | "unverified"` field on `TeardownResult` carrying the
   observed head and commit count. A 409 through the existing `BroodConflictError`
   is another. Pick one, and document it in `docs/subsystems/brood/contract.md`.
5. **Telemetry.** Emit an errored `brood.teardown.discard_check` child span (or an
   event on `brood.teardown`) with `march.teardown.refusal`, and update
   `docs/Observability.md`. Keep attribute values low-cardinality: no SHAs as
   attributes.
6. **Tests.** Unit-test the refusal decision. Add a real-git test in the style of
   `src/legate/loop/requeue-real-git.integration.test.ts` (#753): a branch gains a
   commit after the request is made, and teardown refuses with the branch and
   commit intact. Add a test that a stale `observedHead` makes the compare-and-delete
   refuse, and a test that a teardown with no `expectDiscard` behaves exactly as
   today.

## Out of scope

- The legate wiring that sends `expectDiscard` to Brood. That goes on #753 once this
  merges (see below).
- Uncommitted changes in the worktree. Only commits count, as in #753.
- Teardowns with no `expectDiscard` (sweeps, reaper, CLI): unchanged.

## Back on #753 after this merges

- Merge main into `feature/launch-failure-remediation`.
- Pass `expectDiscard` through `teardownIncarnation` → `ctx.broodTeardown`:
  - A confirmed requeue sends the operator's confirmation.
  - Rung 3 sends `{branch, headSha: null}`, since it only reclaims when nothing
    unpushed was seen.
- Map Brood's refusal to the existing `requeue-refused` / `recovery-refused` paths,
  record the unpushed work, and keep the slice escalated.
- Answer the open CodeRabbit threads on `requeue.ts` and `coordinator.ts`.

## Repo rules

- Use `npm run typecheck`, `npm run build` and `npm test` only, never `npx`.
- Put Node 22 on PATH: `export PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.
- The real-git tests need the Homebrew git first on PATH (`/home/linuxbrew/.linuxbrew/bin`);
  the system git is too old for `git init -b`.
- Update `docs/subsystems/brood/contract.md` in the same change.
- Open one PR against main. Don't merge or deploy.
