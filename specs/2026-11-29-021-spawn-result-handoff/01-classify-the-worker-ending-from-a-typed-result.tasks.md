# Tasks: Classify the Worker Ending from a Typed Result

**Source**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.spec.md` — User Story 1\
**Data Model**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.data-model.md`\
**Contracts**: `specs/2026-11-29-021-spawn-result-handoff/spawn-result-handoff.contracts.md`\
**Story Number**: 01

## Slice 1: Switch Hatchery classification to the typed worker result
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Classify worker endings from the stopped container's typed result while preserving the current patch extraction path.

**Justification**: Ship the scaffold, reader, and shared failure vocabulary together so every deployment that expects the result can produce it and interpret its failure classes. Bounded retrieval follows [March's vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md#3-failures-are-clean-exits-not-hangs).

**Addresses**: FR-001–FR-013, FR-022, and FR-023 within US1. Covers AS 1.1–AS 1.10.

### Tasks

- [x] **Write the versioned worker result from the scaffold**

  Update the scaffold in `src/spawn/backends.ts` to clear the handoff location after the agent ends and write the final result last. Cover AS 1.1–AS 1.6.

  _Acceptance criteria_

  - The result location remains readable after stop under today's settings and Feature 4's constraints.
  - The result records the agent exit code, stop flag, scaffold commits, and patch metadata from the same diff bytes the marker carries.
  - Graceful stop during the agent run produces no patch. A hard kill before scaffold completion leaves no scaffold result.
  - Preserve container exit codes, the entrypoint form for in-container telemetry, and legacy dispatch's transcript echo and exit status.

- [x] **Retrieve and validate the result after container stop**

  Add retrieval at the wait and cleanup boundary in `src/hatchery/spawn-handoff.ts`, using the runtime seam in `src/spawn/container-launch.ts` as needed. Cover AS 1.6, AS 1.7, and AS 1.10.

  _Acceptance criteria_

  - Retrieve only after a successful wait and before container removal or parking. The copy needs no network and leaves the source intact.
  - Accept only regular files without following links. Enforce the 64 KiB byte limit before reading past it, the depth-4 limit, and the 15-second retrieval deadline.
  - Apply the schema and consistency rules and distinguish all six unusable-result statuses from runtime errors. Exercise these boundaries through the runtime seam.

- [x] **Classify worker endings and report their failure evidence**

  Replace exit-code and transcript verdict classification in `src/hatchery/spawn-handoff.ts` with one outcome mapping. Update the shared vocabulary in `src/hatchery/launch-failure.ts` and verify the Legate and Herald consumers. Cover AS 1.1–AS 1.10.

  _Acceptance criteria_

  - Apply wait timeout, agent CLI failure, retrieval runtime error, and result mapping in that order. Preserve decline evidence, including the host snapshot base where recorded, and keep forged results within today's effects.
  - Carry `result_missing`, retry `auto`, and the six fixed result reasons through the shared failure envelope. Emit the validated outcome and errored failure spans with class, retry, and stage. Update dispatch reasons and matching Grafana panels.
  - Route only `patch_produced` to existing marker extraction and safety checks. Preserve extraction rejection for missing or corrupt markers. Record patch metadata without verifying it against the patch in US1.
  - Update the Spawn and Hatchery contracts with the location, payload, exit semantics, and failure modes. Run the independent story test through the real scaffold and Hatchery retrieval against a stand-in runtime and a disposable real runtime.

**PR Outcome**: Hatchery distinguishes a clean decline, a worker failure, and a missing or invalid result while continuing to extract successful patches from the transcript marker.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions

| ID | Question | Slice | Settled By | Origin |
|----|----------|-------|------------|--------|
| IQ-001 | Which stopped-container copy path enforces regular-file and byte bounds before reading the payload? | S1 | testing | local |

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Switch Hatchery classification to the typed worker result | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| US2 — Hand Off the Patch as a File | depended upon by | Reuses the result metadata and switches the source of patch bytes. |
| US3 — Keep the Worker Result with the Spawn Evidence | depended upon by | Persists the retrieval result or bounded diagnostic. |
