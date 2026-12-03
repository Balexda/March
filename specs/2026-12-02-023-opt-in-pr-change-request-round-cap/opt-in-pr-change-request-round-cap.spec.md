# Feature Specification: Opt-In PR Change-Request Round Cap

**Spec Folder**: `2026-12-02-023-opt-in-pr-change-request-round-cap`
**Branch**: `feature/smithy/mark/review-outcome-landing-policy-m1-f3`
**Created**: 2026-12-02
**Status**: Draft
**Input**: [Review Outcome Tracking and Configurable Landing Policy, G4 and G6](../../docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md)
**Source Feature Map**: [Durable Rounds and Per-PR Round Cap](../../docs/rfcs/2026-005-review-outcome-landing-policy/01-durable-rounds-and-per-pr-round-cap.features.md) — Feature 3

## Clarifications
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

- RFC SD-002 defines the current count using the latest decisive verdict for each eligible reviewer and reviewed head. The cap consumes the observed historical peak supplied by [F1](../2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.spec.md).
- Clearing the policy field removes the configured threshold. Clearing a recorded escalation is a separate, explicit operator action for one PR.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing
<!-- audience: builder+ai-input; mode: reference; length: short; diagram: optional -->

### User Story 1: Configure a PR Round Cap Per Verb (Priority: P1)

As an operator, I want to set a cap on an individual merge-policy row so that I can opt a verb into bounded change-request rounds.

**Why this priority** — Operators need a scoped, reversible configuration before the loop can enforce it.

**Independent Test** — Round-trip a cap through the profile CLI and Herald, then clear the field and inspect the effective policy again. Submit invalid policies directly to Herald as well as through the CLI.

**Acceptance Scenarios**

1. **Given** a profile without a cap, **when** the operator sets a positive integer on one verb, **then** both human and JSON policy views show the effective value on that verb and other rows retain their settings.
2. **Given** a capped row with other overrides, **when** the operator clears its cap, **then** the value is unset and the remaining overrides are preserved.
3. **Given** a non-positive, fractional, or nonnumeric value, or a cap in profile-wide defaults, **when** the policy is submitted, **then** the write fails and the saved policy is preserved.

### User Story 2: Hold an Exhausted PR for Operator Review (Priority: P1)

As an operator, I want a PR at its cap to wait for my decision so that a late approval or a service restart cannot silently bypass the review budget.

**Why this priority** — The PR can otherwise land after the configured threshold without the operator seeing the escalation.

**Independent Test** — Replay a PR sample against seeded capped and uncapped policies, with successful and failing escalation writes. Compare live and rebuilt decisions at each threshold and clear.

**Acceptance Scenarios**

1. **Given** a cap of N, **when** an observation first makes the PR's peak reach or exceed N, **then** Legate raises needs-operator with reason `review-rounds-exhausted` and blocks automatic merge even when the current head is approved or another check is already blocking.
2. **Given** that escalation fails to record, **when** a later observation sees a same-head approval and Legate evaluates again, including after a cold start, **then** the merge remains blocked by the peak and the escalation is retried. The failed attempt appears as an errored child span on the slice's deterministic trace.
3. **Given** a change request superseded by a same-head approval before any observation sees it and no earlier exhaustion, **when** that history folds, **then** it contributes no increase to the peak and causes neither escalation nor a cap block.
4. **Given** a recorded cap escalation, **when** the operator clears it, **then** the clear records the PR's current peak and releases the cap gate across restart. The PR can merge once its other checks pass, including when earlier heads still contribute change-requesting rounds. Only a subsequent increase above the cleared peak that meets the configured cap re-arms the gate.
5. **Given** an uncapped profile and no prior cap hold, **when** the sample is replayed against existing landing behavior, **then** the only permitted differences are F2's thread-budget durability and bounded legacy-history differences.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Configure a PR Round Cap Per Verb | — | specs/2026-12-02-023-opt-in-pr-change-request-round-cap/01-configure-a-pr-round-cap-per-verb.tasks.md |
| US2 | Hold an Exhausted PR for Operator Review | US1 | specs/2026-12-02-023-opt-in-pr-change-request-round-cap/02-hold-an-exhausted-pr-for-operator-review.tasks.md |

## Requirements
<!-- audience: builder+ai-input; mode: reference; length: short; diagram: optional -->

### Functional Requirements

- **FR-001 (US1)** — Herald MUST accept `maxChangeRequestRounds` only as an optional positive integer on a per-verb merge-policy row. CLI edits and profile writes MUST validate the same policy. The field is unset by default.
- **FR-002 (US1)** — `march profile merge-policy` MUST set, show and clear the cap per verb. Field-level edits MUST preserve unrelated policy settings.
- **FR-003 (US2)** — Legate MUST independently enforce the cap on every automatic merge evaluation for the active PR. Evaluate the folded peak against the effective cap and the latest operator-cleared peak, even when other checks fail or the head is approved.
- **FR-004 (US2)** — At exhaustion, Legate MUST durably escalate with reason `review-rounds-exhausted`. A failed escalation MUST leave the cap blocking and eligible for retry on later ticks. A recorded hold MUST await an operator clear. Each attempt MUST emit a child span on the slice's deterministic trace and mark failures as errors. This follows the [March vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md).
- **FR-005 (US2)** — An explicit operator clear MUST durably acknowledge the peak at the clear for the same PR. Legate MUST restore that acknowledgment on replay and keep evaluating all other landing checks.
- **FR-006 (US1, US2)** — Implementation MUST update the [Herald contract](../../docs/subsystems/herald/contract.md), [Legate contract](../../docs/subsystems/legate/contract.md), and escalation tracing in [Observability](../../docs/Observability.md).

### Key Entities

- **Per-verb cap** — optional merge-policy threshold.
- **PR round peak** — F1's replayable historical count.
- **Cap hold and operator acknowledgment** — the recorded escalation and the peak released by an explicit clear for that PR.

## Assumptions
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

- F1 supplies the PR projection. F2 provides the known thread-budget compatibility differences and is independent of cap enforcement.
- The gate controls automatic landing. The existing explicit operator merge lever retains its behavior.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

_None — no specification debt was recorded._

## Out of Scope
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

- Finding severity, findings dispositions, thread-budget changes, dashboards and baseline reporting.

## Success Criteria
<!-- audience: reviewer; mode: reference; length: short; diagram: optional -->

- **SC-001** — The CLI round-trips and clears a row cap, and invalid caps receive no saved policy update.
- **SC-002** — The replayed sample has zero missed escalations at threshold after a successful write opportunity and zero automatic merges while exhausted without a clear. Include a failed escalation followed by same-head approval, approval before observation, a clear with earlier change-requesting rounds, and a later peak increase.
- **SC-003** — The uncapped sample has zero unexplained landing differences after accounting for F2's preserved post-change thread budgets and the one-time loss of pre-change thread counts.
- **SC-004** — The trace shows a child span for each escalation attempt and error status on failed attempts. Both subsystem contracts and the observability guide explain the new surfaces.
