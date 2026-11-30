# Spawn Contract

This contract defines the Spawn-owned dispatch, execution, terminal output,
validated handoff, cleanup, and externally visible failure boundary. It is
documentation-only: Hatchery, Brood, Castra, and Steward are named here only as
integration boundaries, and their HTTP routes, lifecycle authority,
session-hosting details, and role interfaces remain owned by their own
contracts.

## Public Interface

<!-- BEGIN AUTOGEN -->
<!-- END AUTOGEN -->

Spawn accepts work from the operator-facing `march spawn` command and from the
Hatchery-managed spawn path. Both callers provide a prompt and repository
context. The prompt is the work instruction written into the spawn container.
Repository context includes the repository path and the worktree, base branch,
or dispatch branch needed to snapshot and execute the task in an isolated
workspace.

Caller-supplied dispatch metadata includes:

- `backend`: the selected `SpawnBackend` name and its launch contract.
- `profile`: the deployment profile used solely for telemetry tagging — the
  Legate deployment's profile, not the agent-deck session profile. The distinct
  `agentDeckProfile` field carries the Castra/agent-deck session context and is
  not the same value.
- `branch`: the dispatch or manager branch that correlates worktree, session,
  and downstream handoff state.
- `taskType`, `taskName`, and `title`: task identity fields suitable for
  operator diagnostics and trace attributes.
- `toolchain`: the optional per-profile worker toolchain override. `auto` or
  undefined infers the toolchain from the repository, while an explicit value
  (e.g. `node`, `jvm`) forces the toolchain layer image. Spawn resolves the
  spawn's base image as a function of the backend agent and this value, so
  non-node repositories can build in-container.
- `sliceId`: the Smithy slice correlation key; when present, Spawn uses it as
  the deterministic trace key so service-side observations for that slice can
  nest under the same trace.

Spawn allocates its own execution identity rather than accepting it from the
caller:

- `spawnId`: generated internally by `runHatcherySpawn` and used as Spawn's
  execution identity for container, image, worktree, branch, output artifact,
  lifecycle, and trace correlation. It is not a caller-supplied input.

The exported TypeScript surface is split between Spawn's execution primitives
and the Hatchery dispatch entrypoint that composes them:

- `SpawnBackend`, backend registry helpers, and credential-mount helpers define
  the backend launch surface. They select the agent image, required
  environment, credential mounts, network egress allowlist, and backend
  entrypoint command.
- Snapshot and image helpers create a Docker build context from the managed
  worktree, resolve the toolchain layer image for the selected backend and
  `toolchain` override, write the spawn Dockerfile, build the tagged spawn image,
  and remove the image during cleanup.
- Container launch helpers create, start, wait for, log, and remove the spawn
  container. They expose typed launch input and wait-result shapes plus bounded
  launch diagnostics. Managed callers can pass a remaining time budget to image
  build and container create, copy, start, and wait. Container wait uses the
  smaller of the caller budget and the configured spawn limit. Stage 4 launch validates the fully composed Docker argv
  against the selected backend's declared credential mounts before container
  creation, rejecting undeclared host bind mounts as `LaunchError`s per the F4
  US5 contract in
  `specs/2026-05-12-004-spawn-sandbox-security/spawn-sandbox-security.contracts.md`.
  Hatchery treats that validator error as a launch failure: the SpawnRecord is
  marked failed when one exists, no spawn container is created, and existing
  snapshot image, manager session, worktree, and branch artifacts enter the same
  rollback path as other Stage 4 launch failures. That path has two modes, and
  the validator inherits whichever one the deployment selected: destructive
  reverse-order cleanup by default, or forensic parking when
  `MARCH_HATCHERY_PARK_FAILED` is non-empty and a manager session exists.
  Parking keeps the worker container and snapshot image and renames the manager
  worktree and branch aside rather than deleting them, freeing the canonical
  names for re-dispatch and writing a manifest under
  `~/.march/hatchery/parked/<spawn-id>.json`.
- Output extraction helpers capture bounded terminal backend output and parse
  bounded JSON through the recorded backend name. The parser surface supports
  Claude Code and Codex adapters and returns an unvalidated candidate patch or a
  bounded parser diagnostic; it does not validate paths, persist extraction
  state, apply patches, or launch Steward integration.
- `runHatcherySpawn(input: HatcherySpawnOptions)` is the exported dispatch
  composition used by Hatchery. It accepts the required prompt, repository path,
  and backend plus optional deployment profile, agent-deck session profile,
  branch, task identity, toolchain override, and slice correlation fields, then
  returns a `HatcherySpawnResult` only after a terminal successful spawn output
  has been extracted, validated as a patch, and handed to the manager session.

Spawn's output handoff boundary is the validated patch artifact produced from
terminal successful backend output. Raw backend logs are not a public handoff
payload.

### Cross-Contract Ownership Boundaries

| Provider boundary | Provider contract | Spawn relationship | Ownership rule |
|-------------------|-------------------|--------------------|----------------|
| Hatchery | `docs/subsystems/hatchery/contract.md` | Hatchery submits or manages spawn work by invoking the Spawn dispatch composition. | Spawn owns execution lifecycle, terminal output, validation, and handoff promises; Hatchery owns its dispatch service surface. |
| Brood | `docs/subsystems/brood/contract.md` (future) | Spawn records or is observed through lifecycle and cleanup-state evidence. | Spawn owns the lifecycle promises it must satisfy; Brood owns lifecycle authority and cleanup-state persistence. |
| Castra | `docs/subsystems/castra/contract.md` (future) | Spawn reaches hosted downstream session context through the Hatchery-managed handoff path. | Spawn owns validated output eligibility; Castra owns hosted-session behavior. |
| Steward | `docs/subsystems/steward/contract.md` | Steward is the downstream consumer for validated handoff eligibility after Spawn output passes validation. | Spawn owns raw-output extraction and validation; the Steward contract owns Steward-specific role behavior after handoff. |

These references are owner pointers for future freshness mapping. They do not
define Hatchery, Brood, or Castra service routes, Castra adapter behavior, or
Steward-specific public interface details.

## Invariants

- Accepted work has a prompt, repository context, a resolved backend, and a
  spawn identity before execution-specific artifacts are created.
- Spawn records enough metadata to correlate accepted work with backend,
  profile, branch, task identity, spawn identity, and slice identity when those
  fields are supplied.
- Execution either launches and waits for the backend container or fails before
  launch with a clean diagnostic.
- Legacy dispatch takes its exit status from the backend container. Hatchery
  waits for the container to stop and captures its logs and worker result
  before extraction.
- Terminal failure means launch, runtime, timeout, output, validation, handoff,
  or cleanup behavior produced an externally visible diagnostic or lifecycle
  failure record instead of blocking for operator input.
- Brood is the lifecycle record authority for managed session and cleanup state.
  Spawn behavior is observed through Brood-managed session records, spawn
  records, steward links, terminal states, and cleanup attempts rather than by
  reverse-engineering transient CLI control flow.
- Output extraction in Hatchery runs for a validated `patch_produced` after
  the container stops and agent CLI failure checks pass.
- Raw backend output is untrusted until validated. The accepted handoff payload
  is the exact UTF-8 git diff read from the stopped container, checked against
  the declared byte length and SHA-256 and validated for safe paths and links.
- Backend JSON envelope parsing is selected from the recorded backend name,
  never by probing output contents. Parser output is a candidate only until the
  later validation boundary accepts or rejects it.
- Missing, malformed, ambiguous, unsafe, failed, or no-op output prevents
  Steward handoff.
- The shell entrypoint clears `/march/.march-worker-result` after the agent ends
  and publishes `result.json` last by renaming a temporary file. This directory
  lives on the container filesystem like the workspace, stays readable after
  stop, and must stay writable with the workspace under Feature 4. It uses no
  tmpfs, bind mount, or volume.
- Result schema version 1 carries `outcome` (`patch_produced`, `no_changes`,
  `uncommitted_changes`, or `agent_failed`), the integer `agentExitCode`, the
  boolean `stoppedBySignal`, the container-local `scaffoldBaseCommit` and
  `scaffoldHeadCommit`, and an optional string `diagnostic`. Only
  `patch_produced` carries `patch` with the `byteLength` and `sha256` of the
  diff written to `patch.diff` before publication. Every field is untrusted.
  Other outcomes leave no patch. Hatchery copies only regular files, without
  following links, before removal or parking. The patch copy is capped at
  16 MiB and 15 seconds. Stdout carries the transcript and agent CLI events.
- Container exit status remains evidence for Hatchery, and legacy dispatch
  echoes stdout and uses the exit status as before. The scaffold exits 0
  after a patch, 3 for a clean tree with the same commit, and 4 for changes it
  could not commit with the same commit. An agent's nonzero status passes through.
  A graceful stop while the agent runs records `agent_failed` with
  `stoppedBySignal` true, produces no patch, and exits 143 if the agent exited
  0. A hard kill before publication leaves no scaffold result.
- Terminal log capture (`readSpawnContainerLogs`) returns the container's
  stdout only. A caller can ask the same `docker logs` read to save the
  container's stderr to a file (`stderrPath`), best-effort and cut to its last
  1 MiB, only so an operator can read it; the returned stdout is unchanged,
  and no consumer parses or classifies the saved text.
- Validated handoff eligibility only states that Spawn produced an eligible
  patch for the downstream manager or Steward boundary. Steward-specific role
  inputs, review behavior, and PR workflow remain outside this contract.
- Cleanup is best-effort and observable. Container, image, branch, worktree, and
  manager-session cleanup attempts do not mask the original terminal outcome.
- Trace correlation follows the slice identity when available and otherwise the
  spawn identity. This contract records the expected correlation relationship
  without introducing new metrics, spans, labels, or runtime instrumentation.

## Error Modes

| Error mode | Externally visible outcome |
|------------|----------------------------|
| Missing required input | Dispatch is rejected with a clean diagnostic identifying the absent prompt, repository context, or backend selection. |
| Invalid backend metadata | Dispatch fails before launch with a diagnostic naming the unsupported backend or missing backend requirements. |
| Invalid profile metadata | Dispatch fails or is tagged as unknown/default according to the caller boundary; tests can assert a bounded diagnostic rather than an interactive prompt. |
| Missing repository context | Dispatch fails before snapshot or manager launch with a diagnostic that the repository path or worktree context is unavailable. |
| Dependency readiness failure | Missing git, Docker, backend credential, profile, Brood, Castra, or other required readiness is reported as a dependency diagnostic before unbounded work starts when that dependency is required for the path. Best-effort registrations remain nonblocking when their owning boundary defines them that way. |
| Image or build failure | The spawn reaches a failed dispatch outcome, build diagnostics are surfaced, and cleanup of image, worktree, branch, or related artifacts is attempted. |
| Container launch failure | Launch fails with a bounded diagnostic, any partially created container is removed best-effort, lifecycle evidence is retained, and no output extraction or handoff occurs. |
| Undeclared bind mount in launch argv | Launch is rejected before Docker creates the spawn container and flows through the normal launch rollback path. The SpawnRecord is marked failed with the validator diagnostic when the dispatch path has already created one; snapshot image, manager session, worktree, and branch cleanup are attempted in reverse order, except under the `MARCH_HATCHERY_PARK_FAILED` parking mode, which keeps the snapshot image and renames the worktree and branch aside for forensics instead. The diagnostic names the offending mount flag, explains that only backend-declared credential mounts are permitted, and lists the selected backend's declared mounts or reports none. Non-bind `--mount` types (named volumes and any other non-bind type) are rejected unconditionally. Only the Docker flag section is inspected — scanning stops at the image token. |
| Backend runtime failure | Legacy dispatch uses the nonzero status. Hatchery uses recognized agent CLI failures followed by the stopped worker result. |
| Worker result unavailable | Hatchery distinguishes absence, malformed JSON or schema, unsupported version, oversized payload, non-regular file, inconsistent fields, and runtime copy failure. Only a validated `patch_produced` is eligible for patch retrieval. |
| Timeout | The wait is bounded, the container is force-removed best-effort, the spawn is marked failed or surfaced as a launch/runtime diagnostic, and execution does not hang. |
| Output capture failure | Failure to read terminal logs is reported as an output diagnostic; extraction and handoff do not proceed. |
| Output parser failure | Unsupported backend names, malformed backend JSON, absent patch fields, or ambiguous candidate patch fields are reported with bounded diagnostics and do not produce a validated patch or handoff. |
| Validation failure | Missing, empty, non-regular, oversized, mismatched, or non-UTF-8 patch files, and invalid, unsafe, or no-op diffs all produce diagnostics and a no-handoff outcome. |
| Handoff failure | A validated patch that cannot be applied or sent to the manager boundary records the failure stage, preserves artifacts for diagnosis, attempts rollback cleanup, and does not claim successful handoff. |
| Cleanup failure | Dispatch rollback uses best-effort container removal so it preserves the original dispatch failure. Cleanup diagnostics remain observable through lifecycle evidence, logs, records, or rollback warnings and do not mask the original terminal success or failure. |

All Spawn failures exit cleanly or surface events, records, logs, or bounded
diagnostics. Spawn does not ask an autonomous component for interactive recovery
input that it cannot receive.
