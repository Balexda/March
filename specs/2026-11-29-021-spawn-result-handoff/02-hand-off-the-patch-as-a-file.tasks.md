# Tasks: Hand Off the Patch as a File

**Source**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.spec.md` — User Story 2\
**Data Model**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.data-model.md`\
**Contracts**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.contracts.md`\
**Story Number**: 02

## Slice 1: Switch patch handoff from the transcript to a bounded file
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Apply the exact worker diff from the stopped container and preserve it through Brood storage and teardown.

**Justification**: Ship the scaffold and reader together so they agree on where the patch lives. Raise Brood's limit in the same slice so it can store every patch Hatchery accepts. Bounded retrieval follows [March's vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md#3-failures-are-clean-exits-not-hangs).

**Addresses**: FR-013–FR-019 and FR-022–FR-025 within US2. Covers AS 2.1–AS 2.7 and the US2 portions of SC-003, SC-005, SC-007, and SC-008.

### Tasks

- [ ] **Write the worker diff beside the result**

  Update the scaffold in `src/spawn/backends.ts` for AS 2.1 and AS 2.5.

  _Acceptance criteria_

  - Clear the handoff location after the agent ends. For a patch-producing outcome, write the exact diff to the contracted file and derive size and digest from those bytes before publishing the result last. Other outcomes leave no patch.
  - Remove the scaffold's encoded patch marker. Preserve container exit semantics, the telemetry-wrapped entrypoint, and legacy dispatch's transcript echo and exit status.

- [ ] **Validate and apply the stopped-container patch**

  Extend retrieval in `src/spawn/container-launch.ts` and extraction in `src/hatchery/spawn-handoff.ts`. Cover AS 2.1–AS 2.6 through the real scaffold and retrieval on the stand-in and disposable real runtimes.

  _Acceptance criteria_

  - Retrieve regular files before removal or parking, within 15 seconds, without following links or reading past 16 MiB. Verify actual size and SHA-256, require valid UTF-8, and preserve exact bytes through recording and application.
  - Record every FR-016 rejection reason on the launch failure and failed extraction result. Reject unsafe paths and links resolving outside the worktree with the existing reason. Apply nothing on rejection.
  - Preserve FR-007 precedence, token-usage detection, and result consistency checks. Only an eligible patch-producing outcome reaches extraction. Transcript markers have no effect.
  - Preserve Feature 5 record shapes and report rejected patches on errored spans with class, retry, stage, outcome, and bounded reason. Align the Spawn and Hatchery contracts and the Feature 4 and 5 handoff descriptions.

- [ ] **Carry the full patch bound through Brood**

  Update Brood's shared extraction validation and registration and update routes for AS 2.7.

  _Acceptance criteria_

  - Enforce the same 16 MiB UTF-8 patch text bound on registration, update, stored-row reads, teardown archives, and every other reader of the shared check.
  - Set a 100 MiB request body limit on both extraction-bearing routes, leaving 4 MiB for surrounding content at worst-case JSON escaping. Preserve existing validation for other fields.
  - Verify accepted, heavily escaped patch text through registration, update, readback, and archive, and refusal above the patch text bound. Update Brood's contract with the limits.

**PR Outcome**: Hatchery applies the validated worker diff and Brood preserves it. The transcript supplies evidence, agent CLI events, and usage.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions

| ID | Question | Slice | Settled By | Origin |
|----|----------|-------|------------|--------|
| IQ-001 | Where can extraction resolve link targets against the destination before applying any changes? | S1 | building | local |

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Switch patch handoff from the transcript to a bounded file | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| US1 — Classify the Worker Ending from a Typed Result | depends on | Reuses the scaffold's patch metadata, stopped-container retrieval, and outcome mapping. |
