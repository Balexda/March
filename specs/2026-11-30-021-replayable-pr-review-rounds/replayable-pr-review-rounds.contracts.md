# Contracts: Replayable PR Review Rounds

**Source**: [Feature specification](replayable-pr-review-rounds.spec.md)

## Interfaces
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### PR Review History Observation

| Item | Contract |
|---|---|
| Provider / consumer | Herald's GitHub observer → Herald event stream and fold. |
| Input | All review pages for the observed PR, including reviewer identity, verdict, reviewed commit and submission ordering. Apply the existing March self-review exclusions. |
| Output | The optional `review_history` field on the `slice.pr.changed` PR snapshot, beside the existing landing evidence, for a concrete PR. See [Per-head review history fields](#per-head-review-history-fields). Existing snapshot fields, including `reviews` (latest verdict per reviewer), keep their current shape for current consumers. |
| Change detection | New or changed per-head evidence can produce an observation event even when the latest per-reviewer landing verdict stays the same. |
| Failure and compatibility | Follow the current observation error signal and the existing `reviews_complete` completeness signal. When `reviews_complete` is not `true`, the observation cannot advance the round projection. Legacy events without `review_history` remain valid. |

#### Per-head review history fields

`review_history` is an array with one entry per decisive review the observer read. Each field carries the [data model](replayable-pr-review-rounds.data-model.md)'s per-head review verdict.

| Field | Type | Description |
|-------|------|-------------|
| `login` | string | Reviewer identity login, normalized as in `reviews`. |
| `author_kind` | `"human"` \| `"bot"` | Reviewer identity actor kind. |
| `commit_sha` | string \| null | Review head SHA, lowercase. `null` supplies no round identity. |
| `state` | `"APPROVED"` \| `"CHANGES_REQUESTED"` \| `"DISMISSED"` | Verdict. |
| `submitted_at` | RFC 3339 | Submission order: primary key. |
| `review_id` | integer | Submission order: GitHub's review id, the tie-break when `submitted_at` values match. |
| `reviews_complete` (existing snapshot field) | boolean | Completeness signal the fold uses. Only `true` lets the projection advance. |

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
