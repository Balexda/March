# Data Model: Restart-Safe Thread Fix Caps

**Source**: [Feature specification](restart-safe-thread-fix-caps.spec.md)

## Entities
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

| Entity | Identity and fields | Invariants |
|---|---|---|
| Handled inline fix attribution | Concrete repository and PR, slice, stable delivery identity, origin (`ordinary-review-response` or `policy-sweep`), and a set of thread entries. Each entry carries a thread ID, positive fix-round ordinal within its budget, and an associated F1 reviewer and reviewed head when known. Existing comment IDs, dispatch key and optional dispatch head remain available. | One entry per thread per delivery. The identity stays the same on append retry and differs for each separately delivered operator resend. A dispatch head alone cannot identify the source review round. |
| Thread fix budget | Profile stream, slice, concrete PR, active budget and thread ID. Count defaults to zero. The saved fold retains enough information to resume counting and deduplicating later records. | Each distinct recorded dispatch adds one per attributed thread. The ordinal is independent of the F1 review-round counts. |

## State Transitions
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: optional -->

| Input | Effect on active budget |
|---|---|
| First attributed record for a delivery | Increment each listed thread once. |
| Duplicate record for a delivery | Leave counts unchanged, including if the active budget has since reset. |
| Legacy inline feedback or conversation feedback | Apply existing feedback bookkeeping. Add no thread rounds. |
| Existing Legate all-clear reset or replacement PR | Start an empty budget for the applicable PR. |
| Cold start | Restore folded counts. Legacy contributions are absent, including in mixed histories. A later cold start preserves all post-change contributions in the active budget. |
