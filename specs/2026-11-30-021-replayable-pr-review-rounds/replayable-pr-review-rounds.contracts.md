# Contracts: Replayable PR Review Rounds

**Source**: [Feature specification](replayable-pr-review-rounds.spec.md)

## Interfaces
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### PR Review History Observation

| Item | Contract |
|---|---|
| Provider / consumer | Herald's GitHub observer → Herald event stream and fold. |
| Input | All review pages for the observed PR, including reviewer identity, verdict, reviewed commit and submission ordering. Apply the existing March self-review exclusions. |
| Output | Additive history evidence on `slice.pr.changed`, associated with a concrete PR and carrying enough ordering information to select each pair's latest decisive verdict. Preserve existing review snapshot fields for current consumers. |
| Change detection | New or changed per-head evidence can produce an observation event even when the latest per-reviewer landing verdict stays the same. |
| Failure and compatibility | Follow the current observation error and completeness signals. An unfinished or inconsistent page walk cannot advance the round projection. Legacy events without history remain valid. |

### Per-PR Round Projection

| Item | Contract |
|---|---|
| Provider / consumer | Herald fold → consumers of the folded PR state. |
| Input | Ordered `slice.pr.changed` events and reviewer eligibility reproducible from durable inputs. Replay must be independent of current GitHub state and subsequent edits to live profile configuration. |
| Output | `reviewRounds`, `changeRequestRounds` and `peakChangeRequestRounds`, as non-negative integer counts per PR. With no eligible evidence they read as zero. |
| Replay | Full replay and incremental folding of the same event sequence yield the same evidence, counts and peak. A saved fold retains the state needed to continue replay. |
| Batch semantics | Select effective verdicts across the complete observation before updating the peak. A request and subsequent approval on the same head in the same observation leave the peak unchanged if there are no other new change-requesting rounds. |

## Events / Hooks
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

Use the existing `slice.pr.changed` event type. The per-head evidence is additive and optional for legacy observations.

## Integration Boundaries
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| Boundary | Owner |
|---|---|
| Paged GitHub review reads and PR observation | Herald observer |
| Durable event replay and round counts | Herald fold |
| Existing merge decisions | Legate, with its current review snapshot inputs |
