# Handoff 04: preflight checks on the live stack

You are implementing **step 04** of [`plan.md`](plan.md). Read it first. Step
05 (a canary that runs a real worker) is a separate session and builds on
this one.

## The problem in one paragraph

Two of the last four outages were host configuration: a missing Tessera
credential and an expired codex login. CI cannot see either. The live stack's
own checks did not see them either, because they check less than their names
say. Hatchery's `/readyz` reports "docker" as ready when a `docker` binary is
on PATH, without contacting the daemon. It does not check that a spawn image
exists or that an agent credential is there. `march doctor` asks Hatchery
nothing. `march upgrade` recreates every container and returns without
checking that anything came back.

## Goal

Before real work is dispatched, the stack can say, cheaply and without
spending a token, whether a spawn could start:

1. `/readyz` tells the truth about Docker, the spawn images and the agent
   credentials.
2. Every service says which build it is running.
3. `march doctor` reports Hatchery's readiness.
4. `march upgrade` waits for the stack to be ready and reports it.

These checks cannot tell whether a credential is still **valid**. Only a real
agent call can, and that is step 05.

## Where to start (read at `a54e630f`; go by name)

- **`/readyz`:** `src/hatchery/service/routes.ts` (the handler and the default
  probes) and `src/hatchery/service/readiness.ts` (`deriveReadiness`,
  `GitHubCredentialChecker`, `SpawnWindow`).
  - `docker` is `isFinderAvailable() && isOnPath("docker")`.
  - `castra` is a real authenticated call.
  - `github` is a Tessera status call plus a client grant call, cached 5 s with
    a 1.5 s timeout. Copy that pattern for anything that is not free.
  - To add a check: a field on `ReadinessProbes` with a default, a call in the
    handler, a rule and a reason string in `deriveReadiness`, and the gauge
    source (`registerHatcheryReadinessSource`, and the `check` loop in
    `src/observability/hatchery-metrics.ts`).
- **Who reads `/readyz`:** `march status` (`src/stack/status.ts`) and the
  legate's per-tick service health (`src/legate/loop/service-health.ts`). A
  Hatchery that is `down` stops dispatch, so decide down against degraded with
  care.
- **Backends and credentials:** `src/spawn/backends.ts`. Each backend has a
  `baseImage`, `requiredEnvVars` (claude-code: `ANTHROPIC_API_KEY`) and
  credential mounts (codex: `$CODEX_HOME` or `~/.codex`). The spawn's own
  presence check is `validateHatcherySpawnBackend`, which calls
  `missingRequiredEnvVars` and `missingCredentialMounts`. Use the same
  functions, so the check and the spawn cannot disagree.
- **Toolchain images:** `resolveToolchain` picks variants such as
  `march-spawn-codex-jvm`. Spawn images are built locally and are not
  published, so "missing image" is a real state on a fresh host.
- **Build stamp:** the legate's `/healthz` returns a `build` object (version,
  commit, built-at). Hatchery's returns `{"status":"ok"}`. Find how the legate
  gets its stamp and reuse it.
- **`march doctor`:** `src/doctor/run.ts` (the `CHECKS` list) and
  `src/doctor/checks/`.
- **`march upgrade`:** `stackUpgrade` in `src/stack/upgrade.ts`. `stackStatus`
  in `src/stack/status.ts` already knows how to read every service's health
  and readiness.

## What to build

- **Docker:** ask the daemon (`docker info` or `docker version`), with a
  timeout. Service code may not use `execFileSync` (ESLint enforces it), so
  this is async. A daemon that does not answer is `down`.
- **Spawn images:** for each backend, whether its base image exists.
- **Agent credentials:** for each backend, whether its credential is present.
- **Per backend, not all-or-nothing.** A host that only uses codex should not
  be `down` because the claude image is missing. Report each backend's state
  in the body. Find out how the legate chooses a backend for a profile, and
  make Hatchery `down` only when no backend a profile uses can start. If that
  cannot be known inside Hatchery, report `degraded` with a clear reason and
  say so in the PR.
- **Build stamp** on Hatchery's `/healthz`, and on Brood's, Herald's and
  Castra's if they lack one.
- **`march doctor`:** one new check that reads Hatchery's `/readyz` and reports
  each failing reason with the fix (which image to build, which login to
  renew).
- **`march upgrade`:** after recreating, wait for each service to be healthy
  and ready, up to a bound, then print the result per service. Exit non-zero
  if one is not ready.

## Constraints

- **Operator commands work from a plain `npm i -g`.** `march doctor` and
  `march upgrade` may use the services' HTTP APIs and docker by container
  name. They must not read repository or compose files at runtime.
- **Metric labels stay low-cardinality.** `march.hatchery.ready{check}` gets a
  small fixed set of new values. Do not label by image tag.
- **No secrets in the body.** Report presence, never a path's contents or a
  token.

## Tests

- L1 for `deriveReadiness` with the new inputs.
- The Docker and image checks shell out, so prove them against a real daemon:
  daemon up and image present, image absent, daemon stopped. If step 02 has
  merged, use its shared dind helper in `src/testing/`. If not, say so and
  leave a note for step 02's follow-up; do not write a third copy of the
  daemon setup.
- `march upgrade`: a test that a service which never becomes ready makes the
  command exit non-zero.

## Observability (per `CLAUDE.md`)

Add the new checks to the readiness gauge and to
`docker/grafana/dashboards/march-hatchery.json`.

## Out of scope

- Running a spawn or calling an agent (step 05).
- Pulling or building images from `march upgrade` (issue #438).
- Checking credential validity by reading the credential's contents.

## Verification and delivery

- Node 22 on PATH; `npm run typecheck`, `npm run lint`, `npm run build` and
  `npm test` green; `npm run` scripts only.
- Update `docs/subsystems/hatchery/contract.md` (the `/readyz` and `/healthz`
  bodies) and the CLI documentation for `doctor` and `upgrade`.
- Branch from `origin/main`. One PR, for example
  `hatchery: readiness checks the daemon, the spawn images and agent credentials`.
  Fill row 04 of the plan's status table.
- Don't deploy, and don't merge.
