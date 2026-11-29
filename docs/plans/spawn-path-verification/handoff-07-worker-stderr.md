# Handoff 07: keep the worker's stderr

You are implementing **step 07** of [`plan.md`](plan.md). Read it first. This
is a small Hatchery change.

## The problem in one paragraph

Hatchery reads a finished worker with `readSpawnContainerLogs`, which returns
the stdout of `docker logs` and drops the container's stderr. So
`spawn-output.log` is stdout only, and whatever the scaffold, git or the agent
CLI wrote to stderr is in no artifact. When a worker fails for a reason nobody
predicted, that text is usually the explanation. The `agent_declined`
diagnosis found the scaffold's marker on stderr only because parking had kept
the container. Parking is capped per slice, and a container that is removed
takes its stderr with it.

## Goal

A failed spawn's stderr can be read after its container is gone.

1. Hatchery saves the container's stderr as its own file,
   `spawn-stderr.log`, next to `spawn-output.log`.
2. Nothing parses it, and it never enters a failure's evidence, an event, a
   span or a metric.
3. `spawn-output.log` and the string the parsers read are unchanged.

## Why not merge it into the log

#759 considered it and declined, for reasons that still hold:

- Four parsers read the captured log as codex JSON lines
  (`classifyAgentFailure`, `parseTokenUsage`, `extractPatchFromSpawnOutput`,
  `lastAgentMessage`). Uncontrolled text in it could change a classification.
- The two streams are ordered only per write, so a stderr write can land
  inside a stdout line.
- `src/hatchery/launch-failure.ts` states that subprocess stderr never enters
  evidence. It can hold anything, including text that should not leave the
  host.

So this step adds a second artifact. It does not change the first.

## Where to start (read at `a54e630f`; go by name)

- `readSpawnContainerLogs` in `src/spawn/container-launch.ts`. Its callers are
  `executeHatcherySpawn` (`src/hatchery/spawn-handoff.ts`) and the legacy
  `march spawn dispatch` in `src/cli/program.ts`.
- `createHatcherySpawnArtifacts` in `spawn-handoff.ts` writes
  `spawn-output.log` under `~/.march/logs/hatchery-spawns/<spawnId>/`
  (`hatcherySpawnLogDir`). It is called on every path that has logs: agent
  failure, non-zero exit, extraction failure, ineligible, and success.
- Brood already reads both streams: `readContainerLogsAsync` in
  `src/brood/service/docker-logs.ts`. See whether it can be shared.
- The operator's tool for reading a failed spawn is the `march.debug` skill's
  `spawn-failure.sh`. Skill sources are under
  `src/templates/skills/march.debug/`; `npm run skills:generate` renders them.

## What to build

- Capture stderr in the same `docker logs` call, or in a second function
  beside `readSpawnContainerLogs`. Do not change what the existing function
  returns: its callers and its tests depend on it being stdout.
- Write `spawn-stderr.log` wherever `spawn-output.log` is written. Bound its
  size.
- A read that fails for stderr must not fail the spawn.
- In a `worker_exit` failure's evidence, at most a flag or a byte count that
  says stderr was saved. Never its text.
- `spawn-failure.sh` prints the tail of `spawn-stderr.log` when the file
  exists.
- The legacy `march spawn dispatch` keeps printing stdout only.

## Tests

- **Real daemon.** The stream separation is Docker's behaviour, so prove it
  against a daemon: a fake agent that writes one line to each stream leaves
  the stdout line in `spawn-output.log` only and the stderr line in
  `spawn-stderr.log` only. Use the shared dind helper in `src/testing/` if
  step 02 has merged; `src/spawn/declined-dispatch.integration.test.ts`
  already asserts where an agent's stderr goes and is the nearest example.
- **L1** with `src/testing/fake-docker.ts`, which keeps the two streams apart
  the way the daemon does: the artifact is written on each failure path, and
  the parsers' input is unchanged.
- The four parsers' existing tests pass unchanged.

## A finding to pass on, not fix

codex writes "Untrusted project-local configuration is disabled" to stderr on
every spawn. Note it in the PR description. Whether project-local configuration
should be trusted inside a worker is a separate decision.

## Out of scope

- Changing a classification based on stderr.
- Showing stderr in the console.
- Parking and its cap.

## Verification and delivery

- Node 22 on PATH; `npm run typecheck`, `npm run lint`, `npm run build` and
  `npm test` green; `npm run` scripts only.
- Update `docs/subsystems/hatchery/contract.md` and
  `docs/subsystems/spawn/contract.md`: both now say the capture is stdout
  only.
- Branch from `origin/main`. One PR, for example
  `hatchery: keep a worker's stderr as its own artifact`. Fill row 07 of the
  plan's status table.
- Don't deploy, and don't merge.
