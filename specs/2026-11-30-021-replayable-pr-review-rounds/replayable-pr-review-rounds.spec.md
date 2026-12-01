# Feature Specification: Replayable PR Review Rounds

**Spec Folder**: `2026-11-30-021-replayable-pr-review-rounds`
**Branch**: `feature/smithy/mark/review-outcome-landing-policy-m1-f1`
**Created**: 2026-11-30
**Status**: Draft
**Input**: [Review Outcome Tracking and Configurable Landing Policy, G3 and Milestone 1](../../docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md)
**Source Feature Map**: [Durable Rounds and Per-PR Round Cap](../../docs/rfcs/2026-005-review-outcome-landing-policy/01-durable-rounds-and-per-pr-round-cap.features.md) — Feature 1: Replayable PR Review Rounds

## Clarifications
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Session 2026-11-30

- RFC SD-002 settles same-head classification. Each reviewer and head pair takes its latest decisive verdict.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: optional -->

### User Story 1: Recover Review Rounds From PR History (Priority: P1)

As an operator, I want Herald to recover each PR's review rounds after a gap in observation or a restart so that I can rely on the same counts during live operation and replay.

**Why this priority**: The round cap and merge-time reporting both depend on the same replayable counts.

**Independent Test**: Feed a paged review fixture through PR observation, append the resulting events, then compare the live projection with a cold replay of the log and a replay resumed from a saved fold.

1. **Given** an eligible reviewer requests changes on head A and approves head B between observations or during an outage, **when** Herald next reads the complete review list with those reviews on different pages, **then** the PR shows two review rounds, one change-requesting round and a peak of one.
2. **Given** an observed change request, **when** that reviewer requests changes again on the same head and later approves it, **then** the repeat adds no round, and the approval leaves the PR at one review round, zero change-requesting rounds and a peak of one.
3. **Given** the same reviewer requests changes and approves the same head before either review is observed, **when** Herald reads both in a single observation, **then** the PR shows one review round and both change-requesting counts are zero.
4. **Given** two eligible reviewers submit decisive verdicts on the same head, **when** Herald observes them alongside a comment-only review and a verdict from an ineligible reviewer, **then** the fold counts one round for each eligible reviewer with a decisive verdict.
5. **Given** a log containing legacy snapshots, complete observations, repeats, and failed or incomplete observations, **when** Herald replays it, **then** it reproduces each PR's live round counts and peak. Legacy snapshots alone create zero round evidence, and one PR's history never contributes to another PR.

### Edge Cases

- A delayed older verdict leaves the newer verdict in force. A missing review head supplies no round identity.
- A concrete merge or close retains the counts and peak for the PR. A skipped or failed observation preserves the accumulated history.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Recover Review Rounds From PR History | — | specs/2026-11-30-021-replayable-pr-review-rounds/01-recover-review-rounds-from-pr-history.tasks.md |

## Requirements
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Functional Requirements

- **FR-001 (US1)** — Herald MUST derive per-reviewer, per-head verdict evidence from all pages of the PR review list and carry it on the existing `slice.pr.changed` event alongside the existing landing evidence. Changes to round evidence alone MUST be observable.
- **FR-002 (US1)** — The fold MUST accumulate evidence by repository and PR, reviewer identity and review head SHA. `reviewRounds` counts one per eligible reviewer and distinct head with a decisive verdict. `changeRequestRounds` counts the subset whose latest decisive verdict for that head is `CHANGES_REQUESTED`. Eligibility and verdict ordering MUST be reproducible on replay.
- **FR-003 (US1)** — After applying each observation as a unit, the fold MUST update `peakChangeRequestRounds` to the maximum of its previous value and the resulting `changeRequestRounds`. A superseded verdict within one observation cannot raise the peak by itself.
- **FR-004 (US1)** — The fold MUST preserve accumulated evidence through legacy, failed, skipped and incomplete observations. Replaying old events MUST continue to restore the existing PR state. Complete later observations can recover older reviews still present in GitHub's history.
- **FR-005 (US1)** — The implementation MUST document the observation and projection in the [Herald contract](../../docs/subsystems/herald/contract.md).

### Key Entities

- **Per-head review verdict** — a reviewer's decisive evidence for the commit they reviewed.
- **PR round projection** — accumulated verdict evidence and the current and peak counts for one PR.

## Assumptions
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Eligibility follows the existing landing reviewer set for the slice: external humans and bots allowlisted for its verb. Herald's raw evidence remains policy-free.
- A dismissal is decisive and leaves the round classified as non-change-requesting. Commented and pending reviews do not classify a round.
- An incomplete page walk leaves the round projection pending until a complete observation. This prevents a partial list from raising the peak before Herald can evaluate possible superseding verdicts.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Per-thread fix budgets, per-PR cap enforcement, finding severity and merge-time metrics.
- Changes to landing decisions. This feature adds durable evidence through the existing observation path, following the [March vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md).

## Success Criteria
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Measurable Outcomes

- **SC-001** — All acceptance fixtures produce identical per-PR counts and peaks in live folding, full replay and resumed replay.
- **SC-002** — The paged fixture recovers both cross-head rounds across the observation gap. The same-head fixtures distinguish a change request observed before approval from one superseded before observation.
- **SC-003** — The existing landing-evidence behavior passes its regression checks, and the Herald contract describes the new evidence and all three counters.
