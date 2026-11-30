# Agent Guide

This repo is the March CLI. Keep changes aligned with the product subsystem boundaries; do not put new runtime code directly under `src/` unless it is the executable entrypoint.

## Read these before designing anything new

Two long-lived repo docs anchor *why* March is shaped the way it is. Read them before proposing a new component, a new spec, or a non-trivial behavior change. They are short and load-bearing.

- [`docs/vision.md`](docs/vision.md) — March's thesis: **Smithy decomposes ideas into high-quality plans; March executes those plans with minimum operator intervention.** The "ideas in, quality out" framing.
- [`docs/operating-philosophy.md`](docs/operating-philosophy.md) — the per-component intervention-avoidance table (which component eliminates which intervention) and three rules of thumb every spec is held to:
  1. **No interactive surfaces inside an autonomous component** — no permission prompts, no "are you sure?", no blocking on input the spawn can't receive. Escalations are events, not blocks.
  2. **Minimum required access, not zero access** — sandboxes start tight and peel back through typed interfaces (e.g., `SpawnBackend.credentialMounts`), never through operator-authored exceptions.
  3. **Failures are clean exits, not hangs** — timeouts kill containers; pre-flights fail fast; terminal-state events fire so consumers don't wait forever.

When you write a spec or a piece of code that makes the operator/automation trade-off (and most non-trivial March changes do), cite these docs rather than restating the philosophy. If a change would violate one of the rules of thumb, surface the trade-off explicitly — either resolve it in the spec and revise the philosophy doc with the new rule, or push back on the change.

## Source Ownership

- `src/cli.ts`: bin wrapper only. It should import `runCli` and do no command work itself.
- `src/cli/`: Commander setup and command dispatch. Keep command handlers thin; move subsystem behavior into the owning domain directory.
- `src/bootstrap/`: install/update/manifest/skill deployment (CLI-installation bootstrap) and `march update`. The bootstrap is run as the first-run step of `march init` (folded in, not a separate command). The top-level `march init [profile]` is wired in `src/cli/program.ts` over `src/legate/`: with no profile it just runs that first-run bootstrap; with a `<profile>` it also onboards the profile.
- `src/spawn/`: one-shot spawn execution: snapshot, Dockerfile/image build, backend entrypoint, container launch, prompt handoff, output extraction.
- `src/hatchery/`: container/profile policy and the spawn orchestrator (`runHatcherySpawn`). It drives the steward (manager) session through the Castra HTTP API (`src/castra/client.ts`) rather than shelling out to `agent-deck`, so the container needs neither the binary nor the tmux socket — only `CASTRA_URL`/`CASTRA_API_TOKEN` and the shared host `HOME` (so the worktree Castra creates resolves for `git apply` + the build context). `src/hatchery/service/` is the containerized Fastify service (`march hatchery serve`): routes, in-memory job store, the worker that runs `runHatcherySpawn`, and the thin HTTP client `march hatchery spawn` uses. Image/compose live in `docker/hatchery.Dockerfile` and `docker/hatchery.docker-compose.yml`.
- `src/brood/`: lifecycle state and cleanup: spawn records, worktrees, branches, running/stopped session tracking.
- `src/herald/`: deterministic event bus and mini-herald modules. PR event schema, snapshots, event log, cursor handling, and daemon code belong here.
- `src/legate/`: Legate conductor setup and orchestration bootstrap. Static deployed assets stay in `src/templates/legate/`.
- `src/castra/`: Castra interactive-sessions host — the agent-deck adapter, the Fastify HTTP API over it, and request telemetry. `march castra serve` is the container entrypoint; the image/compose live at `docker/castra.Dockerfile` and `docker/castra.docker-compose.yml` (mirrors Hatchery). Owns the seam between consumers and `agent-deck`. See [`docs/Castra.md`](docs/Castra.md).
- `src/observability/`: OpenTelemetry bootstrap (traces, metrics, **logs**), deterministic trace/span id helpers, spawn metrics (`spawn-metrics.ts`), Hatchery service metrics (`hatchery-metrics.ts`), the pino+OTLP logger (`logger.ts`), the dispatch-trace helper, and the in-sandbox emitter. Telemetry is env-gated (`MARCH_OTEL=1`) and a no-op when off (the log file is still written). Grafana/stack assets live under `docker/` (`otel-lgtm.docker-compose.yml`, `grafana/`).
- `src/shared/`: small infrastructure utilities with no durable domain owner.

When a feature spans multiple subsystems, split code by ownership. For example, a future dispatch option may add CLI parsing in `src/cli/`, profile resolution in `src/hatchery/`, lifecycle updates in `src/brood/`, and execution changes in `src/spawn/`.

## Working Rules

- Prefer behavior-preserving moves before behavior changes. Move tests with their modules.
- Keep `src/templates/legate/` packaged as static assets; do not merge template files into `src/legate/`.
- Preserve the public CLI contract unless the task explicitly changes it.
- **Keep subsystem contract docs current at edit time.** When a change alters a subsystem's mapped public surface, update that subsystem's `contract.md` in the same change; when a change touches no mapped public surface, no contract update is required. Treat this as normal edit-time upkeep for authors and Smithy agents (the Smithy tools used for most edits already update affected docs), not as a separate freshness pass. Feature 7's mechanically-derivable regions are refreshed by a **deterministic** extractor (the planned `npm run docs:contracts:extract`, from Fastify endpoints / exported TS signatures). There is **no per-PR CI or AI freshness gate**; Feature 5's `npm run docs:contracts:check` is an opt-in, advisory local check that never blocks a PR, slice, or merge. This convention follows March's autonomous-component posture in [`docs/vision.md`](docs/vision.md) and [`docs/operating-philosophy.md`](docs/operating-philosophy.md), and is defined by Feature 6 of the contract-documentation track — see [`docs/rfcs/2026-002-layered-testing-framework/02-subsystem-contract-documentation-track.features.md`](docs/rfcs/2026-002-layered-testing-framework/02-subsystem-contract-documentation-track.features.md).
- Keep generated `dist/` out of commits unless the release process asks for it.
- Use `npm run` scripts for verification. Do not invoke `npx vitest`, `npx tsup`, or ad hoc equivalents.
- Be aware that git-heavy tests may need permissions outside the default sandbox because they create temporary repositories and linked worktrees.
- **Keep observability in lock-step with the dispatch machinery.** When you add a lifecycle action or a new dispatch path, emit a span for it; when you add a failure mode, emit an *errored* span so it surfaces in traces; when a new process joins a trace, reuse the deterministic id helpers (kept byte-for-byte identical across `src/observability/trace-ids.ts`, `src/legate/init.ts`, and `src/observability/in-spawn-emitter.ts`). **Each slice is one trace** keyed by its id: a service-side span that observes or acts on a slice (Herald's `herald.pr.*` via `src/observability/herald-trace.ts`, brood teardown, Castra ops) nests on the deterministic slice id as a **child** rather than starting its own root, so `legate.dispatch` stays the originator. Debugging a stuck task is reading that one trace for the absent/errored/wrong-attribute leg — and a trace that can't locate the stall is itself a telemetry gap to close. New metrics/labels go in `src/observability/spawn-metrics.ts` (spawns) or `src/observability/hatchery-metrics.ts` (the Hatchery service) — low-cardinality only, never per-spawn/slice ids or concrete request paths; new logs go through the pino logger in `src/observability/logger.ts`; then update `docker/grafana/dashboards/` to match. The full guide is [`docs/Observability.md`](docs/Observability.md).

## Code Review Rules

For automated reviewers. Path-scoped detail lives in `.github/instructions/`,
review procedures in `.github/skills/`, and
[`docs/reviewer-instructions.md`](docs/reviewer-instructions.md) explains the
layout. A reviewer that cannot load a skill on demand is given both for the
paths they cover. The rules that matter most:

- **Review against the plan.** Most pull requests implement one slice of one
  `.tasks.md` file. Read that slice before commenting. Do not request work a
  later slice or an open `SD-NNN` row covers; if merging this slice alone
  leaves `main` broken, say so once as a merge-ordering risk.
- **Failures are clean exits** ([rule 3](docs/operating-philosophy.md#3-failures-are-clean-exits-not-hangs)).
  Flag a call with no timeout, an error swallowed into exit 0, a 404 treated
  as a completed teardown, or a JSON contract broken on failure.
- **What moves together.** A new Herald event type updates the union,
  reducer, and `POST /events` validator. A new dispatch path or failure mode
  emits a span or errored span. A changed public surface updates the
  subsystem's `contract.md`. A changed `src/templates/skills/` source updates
  the committed `.claude/skills/march.*` variant.
- **Teardown removes exactly what was registered**, never a blanket
  `git worktree prune`.
- **Test files open with a JSDoc tag block** (`@l0`–`@l3`,
  `@deterministic`/`@stochastic`, `@ci`/`@scheduled`) at the narrowest true
  scope.
- **Stand-ins are produced or recorded.** A test input standing in for
  another component's output is produced by running it, or is a recorded
  artifact with stated provenance; a hand-typed one is a finding (detail in
  `.github/instructions/tests.instructions.md`).
- **Planning artifacts are checked against the source.** A route, field, or
  file a spec names must exist as described.
- **Do not flag** pre-existing bugs in moved code, auto permission mode for
  sessions, the lack of a contract-freshness CI gate, or the Smithy snapshot
  under `.claude/commands/`, `.agents/`, and `.codex/`.
- **The title and description are part of the review.** The title says what
  the change does: `<verb>: <goal>` for a Smithy-pipeline pull request. The
  description says in prose what changed and why. Flag once a title that is
  only an id, a branch name, or a placeholder such as `Review spawn <id>`, and
  a description that only lists machine metadata (ids, digests, touched
  paths). You cannot review such a pull request against its plan.
- **Begin a comment with "Steering question:"** when it asks for a choice
  only a person can make, and leave it as a question.
- **Detailed procedures.** For `src/` changes, read
  `.github/instructions/runtime-source.instructions.md` and
  `.github/skills/march-review-runtime/SKILL.md`. For `.rfc.md`,
  `.features.md`, `.spec.md`, or `.tasks.md` files, read
  `.github/instructions/smithy.planning-artifacts.instructions.md` and
  `.github/skills/smithy-review-planning/SKILL.md`.

## Verification

Run these after structural or runtime changes:

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

`npm run lint` (ESLint, `eslint.config.mjs`) fails only on violations that are
not in the baseline `eslint-suppressions.json`. Fix a new violation instead of
adding it to the baseline; after fixing a baselined one, run
`npm run lint:prune` and commit the smaller baseline.

For CLI-entrypoint changes, also spot-check:

```bash
node dist/cli.js version
node dist/cli.js help
node dist/cli.js spawn
node dist/cli.js legate init --help
```
