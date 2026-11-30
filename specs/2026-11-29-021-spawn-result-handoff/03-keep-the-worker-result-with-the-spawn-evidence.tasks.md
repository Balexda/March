# Tasks: Keep the Worker Result with the Spawn Evidence

**Source**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.spec.md` — User Story 3\
**Data Model**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.data-model.md`\
**Contracts**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.contracts.md`\
**Story Number**: 03

## Slice 1: Persist worker result evidence in Hatchery
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Give operators a durable record of what Hatchery retrieved from the stopped container beside the spawn transcript.

**Justification**: Saving evidence at the retrieval boundary lets operators diagnose an ending after container cleanup without rerunning the spawn. This follows [March's vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md#3-failures-are-clean-exits-not-hangs).

**Addresses**: FR-020, FR-021, AS 3.1–AS 3.4, and SC-006.

### Tasks

- [ ] **Save the retrieval record beside the spawn transcript**

  Use the stopped-container retrieval in Hatchery to persist the ResultRetrieval record described in the data model. Cover AS 3.1 and AS 3.2.

  _Acceptance criteria_

  - Save exactly one evidence record per spawn that reaches container stop without a wait timeout. Persist it after retrieval and before outcome-specific processing or container cleanup so success, agent CLI failures, and later extraction or handoff failures all retain it.
  - Include the Hatchery-owned spawn ID, retrieval timestamp, and container exit code. Save the validated result on success and a bounded diagnostic with the actual retrieval status on failure, including runtime errors. Keep raw invalid payloads and runtime output out of the record. Align the data model's status list with the existing runtime-error status.
  - Cover every worker outcome, unusable results, and a retrieval runtime failure. Exercise the case where an agent CLI failure takes precedence and confirm that a wait timeout produces no worker result evidence.
  - Record the evidence location, shape, and save failure behavior in the Hatchery contract. Use Hatchery's persistence failure handling and tracing for evidence write failures.

- [ ] **Preserve container and archive evidence at cleanup**

  Keep retrieval a copy from the stopped container and keep the new evidence file in Hatchery's artifact directory. Cover AS 3.3 and AS 3.4.

  _Acceptance criteria_

  - Verify through a disposable real runtime that the designated result location of a parked failed spawn still holds the worker-written bytes.
  - Verify that Brood's teardown archive still uses its existing inputs, including registry extraction data, and neither reads the container result location nor adds the Hatchery evidence file to the archive.

**PR Outcome**: An operator can inspect a validated worker result or a bounded retrieval diagnostic beside the transcript after the spawn ends.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions

_None — no open implementation questions._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Persist worker result evidence in Hatchery | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| US1 — Classify the Worker Ending from a Typed Result | depends on | Uses the stopped-container retrieval result and the existing worker outcome schema. |
