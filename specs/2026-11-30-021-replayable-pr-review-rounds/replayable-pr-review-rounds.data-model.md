# Data Model: Replayable PR Review Rounds

**Source**: [Feature specification](replayable-pr-review-rounds.spec.md)

## Entities
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

| Entity | Field | Meaning |
|---|---|---|
| Per-head review verdict | Reviewer identity | Normalized login and human or bot kind. Distinct actor kinds remain separate. |
| Per-head review verdict | Review head SHA | Commit attached to the submitted review. Evidence without a usable SHA cannot identify a round. |
| Per-head review verdict | Verdict | `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED`. |
| Per-head review verdict | Submission order | Stable ordering from the review source, including a deterministic tie-break when submission times match. |
| PR round projection | PR identity | Repository and PR number. |
| PR round projection | Verdict history | Accumulated evidence sufficient to restore the latest decisive verdict for each reviewer and head. |
| PR round projection | `reviewRounds` | Number of distinct eligible reviewer and head pairs with a decisive verdict. |
| PR round projection | `changeRequestRounds` | Number of those pairs whose latest decisive verdict requests changes. |
| PR round projection | `peakChangeRequestRounds` | Largest projected `changeRequestRounds` so far, starting at zero. |

## Relationships
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

One PR projection holds evidence for many reviewer and head pairs. A newer verdict replaces the effective verdict for its pair while earlier heads retain their own verdicts.

## State Transitions
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

| Input | Effect |
|---|---|
| First complete observation | Add evidence, derive both counts, and update the peak once for the batch. |
| Later complete observation | Union evidence with prior observations, retain the latest verdict per pair, then recompute both counts and update the peak. |
| Repeated evidence or older verdict | Keep the effective verdict for the pair and avoid a duplicate round. |
| Legacy, skipped, failed or incomplete observation | Preserve existing round state. |
| Merge or close | Retain the PR's projection. |

## Identity & Uniqueness
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

A round is unique by repository, PR number, normalized login, actor kind and review head SHA. Repeated observations of that key can revise its classification. The key identifies the same round throughout replay.
