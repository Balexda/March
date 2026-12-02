# Feature Specification: Restart-Safe Thread Fix Caps

**Spec Folder**: `2026-12-01-022-restart-safe-thread-fix-caps`
**Branch**: `feature/smithy/mark/review-outcome-landing-policy-m1-f2`
**Created**: 2026-12-01
**Status**: Draft
**Input**: [Review Outcome Tracking and Configurable Landing Policy, G3 and G6](../../docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md)
**Source Feature Map**: [Durable Rounds and Per-PR Round Cap](../../docs/rfcs/2026-005-review-outcome-landing-policy/01-durable-rounds-and-per-pr-round-cap.features.md) — Feature 2

## Clarifications
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Session 2026-12-01

- The existing all-clear reset and explicit operator resend retain their behavior. The fold preserves the reset across restart and counts the resend when recorded.
- A fix round measures a delivered dispatch per thread. Its associated PR review round uses the [F1 reviewer and reviewed-head identity](../2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.data-model.md) where the source review establishes that association.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: optional -->

### User Story 1: Preserve Thread Fix Budgets Across Restart (Priority: P1)

As an operator, I want Legate to resume each thread's fix budget after a cold start so that a thread that exhausted its budget still follows the existing exhaustion path.

**Why this priority**: The three-round limit must work across cold starts for every profile, including those using the default landing policy.

**Independent Test**: Capture feedback and stage transitions from the normal dispatch paths, fold those events live, then rebuild Legate from full replay and from a saved fold with a replayed tail. Compare counts and run the same landing and dispatch inputs through each state.

**Acceptance Scenarios**:

1. **Given** an unresolved thread with three recorded post-change fix rounds in the current budget, **when** Legate starts cold and sees new feedback on it, **then** the fold restores three rounds and Legate follows its existing exhaustion path without another automatic fix. A thread below three remains eligible under the existing rules.
2. **Given** a successful inline dispatch covering several threads, **when** its attribution is recorded and replayed, **then** each distinct thread gains one round and retains its associated round and response origin. Replaying a duplicate record, re-nudging a dispatch, handling a conversation comment, or failing to deliver adds zero rounds. A separately delivered and recorded operator resend adds one round even when its comments were seen before.
3. **Given** one thread with only legacy dispatches and another with two legacy dispatches and one post-change dispatch, **when** Legate starts cold, **then** the counts restore to zero and one respectively. Legacy events retain seen-comment and dispatch-context behavior. In the mixed case, a thread previously at three can receive up to two further automatic dispatches before exhausting the restored budget. A subsequent cold start restores the accumulated post-change rounds.
4. **Given** an all-clear transition that resets the budget or a replacement PR on the same slice, **when** Legate resumes from either replay path, **then** the old rounds do not count against the new budget. Another PR or profile never contributes rounds to the active thread.
5. **Given** a replayed PR sample under profiles with neither a PR cap nor a findings policy, **when** the old loop's landing and dispatch decisions are compared with the new loop's decisions, **then** the only differences are those attributable to durable post-change counts after cold start and the bounded one-time loss on threads with legacy dispatches. Include fully post-change, mixed, legacy-only, and unaffected histories.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Preserve Thread Fix Budgets Across Restart | — | specs/2026-12-01-022-restart-safe-thread-fix-caps/01-preserve-thread-fix-budgets-across-restart.tasks.md |

## Requirements
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Functional Requirements

- **FR-001 (US1)** — Each new handled inline fix record MUST identify the PR and each handled thread, its fix-round ordinal, the associated F1 review round where known, and its origin as an ordinary review response or policy sweep. Existing conversation feedback retains its behavior.
- **FR-002 (US1)** — Herald MUST project `review_fix_rounds` from recorded distinct dispatches and budget resets. Full replay, saved-fold replay, and live folding MUST agree for threads whose dispatches were all recorded after the change. Legacy records MUST still restore their existing feedback state and contribute zero thread rounds.
- **FR-003 (US1)** — Legate MUST use the fold's thread budget for every profile and restore it before making cold-start decisions. Preserve the three-round limit, the all-clear reset, the explicit operator resend, and the existing exhaustion path. This recovery runs autonomously under the [March vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md).
- **FR-004 (US1)** — Compare uncapped-profile landing and fix decisions against a replayed PR sample and verify the two compatibility differences in scenario 5. Update the [Herald contract](../../docs/subsystems/herald/contract.md) and [Legate contract](../../docs/subsystems/legate/contract.md) when implementing the changed feedback and fold surfaces.

### Key Entities

- **Handled inline fix attribution** — the durable association between a delivered dispatch, each thread it handled, and that thread's round and response origin.
- **Thread fix budget** — the fold's per-thread count for the active PR and budget.

## Assumptions
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- The durability guarantee begins once Herald records the event. Delivery and event append are separate operations.
- Some inline feedback has no eligible decisive review round in F1. Its delivered dispatch still consumes a thread fix round.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Per-PR cap enforcement, policy sweep dispatch, finding severity and landing-policy changes.

## Success Criteria
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- **SC-001** — Live folding, full replay and saved-fold replay match for all fully post-change thread histories in the sample. Capped threads stay capped and the mixed-history count restores to one.
- **SC-002** — The uncapped-profile replay comparison has zero unexplained landing or dispatch differences.
- **SC-003** — Both subsystem contracts describe the enriched feedback, the projected budget and the legacy replay behavior.
