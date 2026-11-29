# Handoff 02: run Hatchery's service path against a real Docker daemon

You are implementing **step 02** of [`plan.md`](plan.md). Read it first: it
has the incidents, the gaps and the principles. Step 03 (the remaining failure
classes) is a separate session and builds on what you make here. Stay inside
this scope.

## The problem in one paragraph

Hatchery's service path (`POST /spawns`) has one integration test,
`src/hatchery/service/serve-spawn.integration.test.ts`. Everything in it is
real except Docker, which is a shell script on PATH: `create` echoes a fixed
id, `wait` always prints 0, and `logs` prints a canned line. So no test has
ever run the stages where a worker's result is produced and read back: the
scaffold inside a container, `docker wait`, `docker logs`, the exit-code class,
and patch extraction. The last incident was in exactly those stages. #759
fixed it and added a real-Docker test, but through the legacy
`march spawn dispatch` CLI, which has no classification, extraction, steward
or attempt.

## Goal

One test file where the real Hatchery service drives a real container through
a real daemon, and the assertions are on what the job record says afterwards.

- For each way a worker can end, the job reports the right result.
- A failed attempt leaves nothing behind that makes the next dispatch fail.
- The file runs in CI on every PR.

## Where to start (read at `a54e630f`; go by name, line numbers drift)

- **The harness you keep:** `serve-spawn.integration.test.ts`.
  - `buildServer` from `src/hatchery/service/server.js`, driven by
    `app.inject` on `POST /spawns` and `GET /spawns/:id`.
  - The real worker thread, which reloads `dist/cli.js` through
    `MARCH_HATCHERY_WORKER_ENTRY`. It needs a build first; `npm test` builds.
  - A real in-process Castra whose adapter runs an `agent-deck` stub. The stub
    does a real `git worktree add` on `launch`.
  - A real in-process Brood (`dbPath: ":memory:"`).
  - A real throwaway repo with a bare local origin (`makeRealRepo`).
- **The part you replace:** `makeDockerStub`.
- **The daemon you reuse:** `src/spawn/concurrent-dispatch.integration.test.ts`
  and `src/spawn/declined-dispatch.integration.test.ts` each start a
  disposable `docker:28-dind` container on the host daemon, point `DOCKER_HOST`
  at its socket, build a minimal worker image inside it under the backend's
  `baseImage` tag, and remove everything by label afterwards. The setup is
  written out in both files. Move it to `src/testing/` and make both files use
  it, along with yours.
- **The worker image:** `alpine:3.22` with git and a `march` user, plus a
  shell script standing in for the agent CLI. The scaffold also needs `setsid`
  and `base64`. Tag it as the backend's `baseImage` (`march-spawn-codex:latest`,
  `march-spawn-claude:latest`; see `src/spawn/backends.ts`).
- **The fake agent:** one script that picks its behaviour from the prompt, as
  the existing two do.
- **What the job record carries on failure:** `jobFailure` in
  `src/hatchery/service/jobs.ts`. The class is at `error.failure`.
- **How far the success path gets offline:** with a local origin there is no
  Tessera call and no PR can be opened. The existing test's success case ends
  `failed` / `pr_failed` with `application.status: "applied"` and a commit on
  the branch. That is the furthest a no-network test reaches, and it is far
  enough: every stage up to the push ran for real.

## Scenarios

Assert on the job record, on `spawn-output.log`, and on the repository.

| The agent | The job must report |
|---|---|
| commits a change | the patch applied in the steward worktree (check the file's content), a commit on the branch, then `pr_failed` (no remote to publish to) |
| edits a file and does not commit | the same |
| changes nothing, and says why | `agent_declined` / `until_input_changes`, with the agent's last message as evidence |
| exits 1 | `worker_exit` / `auto` |
| exits 3 itself, after quoting the no-commit line | `worker_exit`, not a decline |

Then:

- **Both backends.** Run at least the commit and decline cases for `codex` and
  `claude-code`. Their entrypoints differ.
- **The next dispatch.** After the decline, post the same request again. It
  must be accepted and reach the same result. Run this once with
  `MARCH_HATCHERY_PARK_FAILED=1`, which is the production default: the first
  attempt's worktree and branch are renamed aside, and the second must not
  collide with them.

## Known traps

- **codex mounts a host directory.** The codex backend bind-mounts
  `$CODEX_HOME` at `/march/codex-auth`. A dind daemon resolves a bind source
  in its own filesystem, so mount the fixture root into the dind container at
  the same path it has on the host. The two existing dind tests use
  `claude-code`, which takes an environment variable, so they have not met
  this.
- **The worker thread copies `process.env`.** Mutate it, never reassign it.
  The existing harness has a comment on this. `DOCKER_HOST` has to be set
  before the job is submitted.
- **Silent skips.** The harness is under `describe.skipIf(!sqliteAvailable)`,
  so it does not run on the Node 20 CI leg. The dind tests skip locally when
  Docker is absent, and in CI they fail hard instead. Keep that second rule.
  For the first, make sure the file demonstrably runs on the Node 22 leg and
  say so in the PR. Handoff 06 deals with skips in general.
- **Time.** Start one daemon and build the image once per file, not per test.
- **Cleanup.** Remove containers by label in a `finally`. Don't run `docker`
  commands against the host daemon that match more than your own label.

## Prove the lane bites

In the PR description, show that the decline scenario fails with #759's fix
reverted (put the no-commit line back on stderr in
`composeGitScaffoldedEntrypoint`). #759 did the same for its own tests. A lane
that passes either way has proved nothing.

## Out of scope

- Other failure classes: daemon down, Castra down, Tessera, timeouts, auth
  output, branch collisions. That is **step 03**.
- The runner, CI configuration and layer labels (**step 06**), except what you
  need for this file to run.
- Cucumber.js. The plan's decision 1 is vitest for now. If the operator has
  said otherwise in the plan's status table or your prompt, follow that.
- Changing production code. If a scenario fails because production is wrong,
  that is a finding: report it, fix it only if it is small and clearly inside
  the worker-result path, and say which you did.

## Verification and delivery

- Fresh worktrees need Node 22 on PATH:
  `export PATH=$HOME/.nvm/versions/node/v22.16.0/bin:$PATH`.
- `npm run typecheck`, `npm run lint`, `npm run build` and `npm test` all
  green. Use the `npm run` scripts only (see `AGENTS.md`). Run `npm test` with
  `env -u GITHUB_TOKEN -u GH_TOKEN`.
- Tag the file `@l2 @deterministic @ci` in a leading `/** */` block.
- Report the file's wall-clock time locally and in CI.
- Branch from `origin/main`. One PR, titled in the repo's `<area>: <outcome>`
  style, for example
  `hatchery: prove the service spawn path against a real Docker daemon`.
  Link `plan.md` and this handoff. Fill row 02 of the plan's status table.
- Don't deploy, and don't merge.
