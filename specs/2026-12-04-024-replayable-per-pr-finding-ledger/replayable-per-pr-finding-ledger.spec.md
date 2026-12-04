# Feature Specification: Replayable Per-PR Finding Ledger

**Spec Folder**: `2026-12-04-024-replayable-per-pr-finding-ledger`
**Branch**: `feature/smithy/mark/review-outcome-landing-policy-m2-f2`
**Created**: 2026-12-04
**Status**: Draft
**Input**: RFC 2026-005, Milestone 2
**Source Feature Map**: `docs/rfcs/2026-005-review-outcome-landing-policy/02-finding-observation-and-per-pr-finding-ledger.features.md` — Feature 2: Replayable Per-PR Finding Ledger

## Clarifications
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Session 2026-12-04

- A missing thread supplies no evidence of resolution. A usable entry from an incomplete traversal can still update that thread.
- Compact the projected ledger after applying the terminal observation. The append log remains the replay source.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing *(mandatory)*
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### User Story 1: Recover finding history after interruption (Priority: P1)

As a March operator, I want the same finding history before and after a Herald restart so gaps in observation do not erase review evidence.

**Why this priority**: Terminal reporting depends on a durable history.

**Independent Test**: Fold recorded PR observations live and replay the same serialized events from empty state. Compare the finding projection at each checkpoint, including recovery through the normal Herald snapshot-plus-tail path.

1. Given an observed bot finding, when it becomes outdated, is resolved, or disappears from later snapshots, then its original classification and severity remain and its state changes only on explicit evidence.
2. Given an observation gap, when a previously unseen thread first appears already resolved, then it enters the ledger with its original severity and observed flags.
3. Given a sequence with historical, partial, and complete observations interleaved across PRs, when it is replayed, then the ledger matches the live fold, legacy entries remain replayable, and each repository and PR number has independent history.

### User Story 2: Retain reporting evidence when a PR ends (Priority: P1)

As a review-outcome reporting consumer, I want compact evidence after a PR ends so I can account for its findings by reviewer, severity, round, and resolution.

**Why this priority**: Merge-time reporting reads the projection after the merge is observed.

**Independent Test**: Run an open-to-merged sequence and an open-to-closed sequence through live folding and cold replay.

1. Given either terminal transition, when its observation includes new or changed threads, then those entries are applied before compaction, all findings remain represented with reporting evidence, and live approval-at-origin detail is omitted.
2. Given repeated terminal observations or a terminal observation with PR identity but no finding enrichment, when folded and replayed, then compaction is deterministic and the available evidence remains accessible.
3. Given a closed PR that reopens, when concrete observations resume for the same PR, then the fold resumes updates against retained finding identities and preserves original severity.

### User Story 3: Verify default landing compatibility and storage cost (Priority: P1)

As a March operator, I want evidence that recording findings preserves no-policy landing decisions and a measurement of the extra storage per PR.

**Why this priority**: Recording is enabled independently of any landing policy.

**Independent Test**: Replay the same recorded PR history with and without enrichment under the same no-policy configuration. The [PR 719 recording](../../tests/fixtures/github-review-pages/README.md) is available as an input to the normal observer.

1. Given matching replays with no findings policy and no configured round cap, when the existing landing decision is evaluated at corresponding observations, then the decisions match.
2. Given the same two serialized replays, when storage is measured, then the report gives the append-log byte totals and delta per PR, plus the projected ledger size before and after compaction as separate figures.

### Edge Cases

- Error, skipped, and numberless observations supply no finding or terminal evidence. A stale observation ignored by the existing reducer for a recovered slice cannot update the ledger.
- Incomplete coverage and explicit `resolved: false` are distinct. Outdated threads can still be unresolved and remain in the existing gate inputs.
- Missing origin or reply evidence can limit reporting attribution. A later head and thread disappearance supply no substitute evidence.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Recover finding history after interruption | — | — |
| US2 | Retain reporting evidence when a PR ends | US1 | — |
| US3 | Verify default landing compatibility and storage cost | US2 | — |

## Requirements *(mandatory)*
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Functional Requirements

- **FR-001** (US1): Herald MUST fold usable Feature 1 `pr.finding_evidence` from existing `slice.pr.changed` events into a ledger keyed by repository, PR number, and stable thread ID. The event taxonomy MUST stay unchanged.
- **FR-002** (US1): Herald MUST keep the original reviewer classification and severity, retain absent findings, and apply explicitly observed resolution and outdated state independently. It MUST accept pre-enrichment log entries and derive the same projection from the same ordered events during live folding, full replay, and snapshot-plus-tail recovery. A saved snapshot without the new projection must yield to log replay when it could otherwise hide previously recorded evidence.
- **FR-003** (US2): Herald MUST apply observed finding evidence before compacting on `MERGED` or `CLOSED`. Compaction MUST retain identity, reviewer, classification and severity, attribution to the originating review round when available, and evidence for inferred `fixed`, `replied`, or `unanswered`. Cold replay MUST produce identical compact state for both terminal outcomes.
- **FR-004** (US3): With no policy configured, the projection MUST preserve the existing landing decision path and its unresolved-thread list, thread count, and needs-response count. Verify this on replay of a recorded PR sample.
- **FR-005** (US2, US3): Report serialized append-log bytes per PR with and without enriched thread payloads using the same sample, event sequence, and encoding. Report projected ledger bytes before and after terminal compaction separately, with sample provenance and the measurement procedure.
- **FR-006** (US1, US2): Document the implemented projection, replay compatibility, and terminal evidence in the [Herald subsystem contract](../../docs/subsystems/herald/contract.md).
- **FR-007** (US2): Preserve directly attributable reply evidence under the stable thread ID, including for threads first observed resolved. Distinguish a confirmed reply, its absence on a complete read, and unavailable evidence. Earlier events without reply evidence MUST remain readable.

### Key Entities

- **PR finding ledger** — Derived evidence for one repository and PR number.
- **Finding record** — Stable original finding evidence plus the latest explicit thread state.
- **Compacted finding record** — The retained subset needed for attribution, resolution inference, and identity after a terminal observation.

## Assumptions
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Feature 1 supplies stable thread identity and origin evidence. Feature 2 preserves attribution inputs so round accounting can remain independently owned by Milestone 1.
- Herald reconstructs the ledger unattended from already recorded evidence, consistent with the [March vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md#1-no-interactive-surfaces-inside-an-autonomous-component).

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Reviewer severity parsing, review-round accounting and caps, metric emission and dashboards, opt-in landing policy, finding dispositions, and structured fix results.

## Success Criteria *(mandatory)*
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Measurable Outcomes

- **SC-001**: Live folding and cold replay agree at active, merged, and closed checkpoints, including fixtures with legacy events and first sightings of resolved threads.
- **SC-002**: Each compacted finding retains the evidence needed by Milestone 3. The recorded sample has zero no-policy landing decision differences.
- **SC-003**: The sample report identifies the append-log byte delta per PR and separately quantifies projected ledger storage before and after compaction.
