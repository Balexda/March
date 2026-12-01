# Tasks: Recover Review Rounds From PR History

**Source**: `specs/2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.spec.md` — User Story 1
**Data Model**: `specs/2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.data-model.md`
**Contracts**: `specs/2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.contracts.md`
**Story Number**: 01

---

## Slice 1: Observe and Replay PR Review Rounds
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Recover per-PR review round counts and their peak from complete review observations during live operation and replay.

**Justification**: Land the observation and fold together so the first deployment produces and consumes the evidence needed to recover rounds across an outage.

**Addresses**: FR-001–FR-005, AS 1.1–1.5, SC-001–SC-003.

### Tasks

- [x] **Carry per-head verdicts through PR observation**

  Extend the paged review read in `src/observe/sense-io.ts` and the snapshot change detection in `src/herald/observe/diff.ts` to publish the history on `slice.pr.changed`. Keep the raw history policy-free after applying the existing March self-review exclusions.

  _Acceptance criteria:_
  - A complete read includes decisive reviews across all pages with normalized actor identity and head SHA, submission time, and a stable review-ID tie-break.
  - History-only changes can emit an event even when the existing landing fields are identical. Landing evidence and the existing failure and completeness signals retain their behavior.
  - The event contract accepts legacy snapshots without history. A paged observation fixture covers the evidence used by AS 1.1.

- [x] **Fold review rounds from durable PR evidence**

  Extend the Herald fold in `src/herald/events.ts` to accumulate evidence by repository, PR, reviewer identity and head. Use the landing reviewer eligibility rule with durable inputs so replay is independent of live profile edits. Document the evidence, completeness rule, and all three counters in `docs/subsystems/herald/contract.md`.

  _Acceptance criteria:_
  - Only a complete observation for a concrete PR advances its round state. A missing head supplies no round identity, and a delayed older verdict cannot replace a newer verdict.
  - The latest decisive verdict determines each eligible pair's classification. Compute `reviewRounds` and `changeRequestRounds` after applying the whole batch, then update `peakChangeRequestRounds` once.
  - Legacy, skipped, failed and incomplete observations preserve accumulated rounds. Terminal PR observations retain the projection, and PR identities remain isolated.
  - AS 1.1–1.5 agree across live folding, cold replay and replay resumed from a saved fold. Include equal-time ordering and replay after a profile edit. Existing landing-evidence regression checks pass.

**PR Outcome**: Herald exposes all three counts from its fold, including after an observation gap or restart.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions
<!-- audience: builder; mode: reference; length: one table row per question; diagram: optional; examples: discouraged -->

| ID | Question | Slice | Settled By | Origin |
|----|----------|-------|------------|--------|
| IQ-001 | Which existing durable slice data can reproduce the verb's reviewer eligibility, and what must the event preserve? | S1 | reading code | local |

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Observe and Replay PR Review Rounds | — | — |

### Cross-Story Dependencies

None — this story is self-contained.

### Cross-Repo Notes

None — single repo.
