# Data Model: Replayable Per-PR Finding Ledger
<!-- applicability: code-shaped features only -->

## Entities
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

```mermaid
erDiagram
    PULL_REQUEST ||--o| FINDING_LEDGER : owns
    FINDING_LEDGER ||--o{ FINDING_RECORD : retains
```

| Entity | Identity | Evidence |
|--------|----------|----------|
| PR finding ledger | Normalized repository and PR number | Thread-indexed records and observed PR lifecycle state. |
| Finding record | Ledger identity plus Feature 1 `thread_id` | Original reviewer and classification, severity for bots, origin SHA and approval-at-origin evidence, latest explicit resolved and outdated flags, and reply evidence (observed, absent on a complete read, or unavailable). |
| Compacted finding record | Same key | Reviewer and classification, original severity where applicable, origin/round attribution inputs, and the minimum explicit state and response evidence needed for resolution inference and subsequent updates. |

## Relationships
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

| Relationship | Constraint |
|--------------|------------|
| Finding observation → finding record | Incorporate a usable per-thread observation even when overall coverage is incomplete. |
| Finding record → review round | Attribute via opening reviewer and origin SHA against the existing per-PR review evidence. Leave attribution unavailable when evidence cannot identify a round. Calculation of round counts and eligibility stays with Milestone 1. |
| Finding record → compacted finding record | Preserve a stable reference per finding. Discard the live approval-at-origin field after a terminal observation. If a closed PR reopens, that field can be populated again from explicit origin evidence. |

## State Transitions
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

| Input | Result |
|-------|--------|
| Usable first sighting | Record the finding regardless of thread flags. Preserve absent severity for unclassified entries and explicit `unknown` severity for unmarked bots. |
| Usable later sighting | Keep the original classification and severity. Update explicit thread state and retain positive reply evidence. Available immutable origin facts can fill previously missing origin fields. |
| Missing entry or enrichment | Keep existing finding evidence. A valid terminal snapshot can still compact the ledger. |
| Concrete merge or close | Fold any final thread evidence, then retain only the compacted records. Reapplying a terminal observation must preserve equivalent evidence. |
| Concrete reopening of a closed PR | Resume updates against the retained identities. A later terminal transition compacts again. |
| Observation after a merge | Keep the terminal representation. Later evidence for the same merged PR can enrich compact records without returning the ledger to active form. |

## Identity & Uniqueness
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: recommended -->

- Use the same repository and PR number identity as Herald's round projection. Thread identity is the stable forge thread ID from Feature 1 and is independent of snapshot membership, line movement, and the opening comment database ID.
- Resolution and outdated are independent flags. Terminal compaction preserves original reporting dimensions and the evidence behind inference even when the thread is absent from the last snapshot.
