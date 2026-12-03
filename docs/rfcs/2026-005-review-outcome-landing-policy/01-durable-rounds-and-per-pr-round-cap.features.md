# Feature Map: Durable Rounds and Per-PR Round Cap

**Source RFC**: `docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md`
**Milestone**: 1 — Durable Rounds and Per-PR Round Cap
**Created**: 2026-11-29

## Features
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Feature 1: Replayable PR Review Rounds

```yaml
kind: backend
```

**Description**: Herald observes each reviewer's verdict history by head SHA from the full paged review list and carries it on `slice.pr.changed`. The fold derives per-PR `reviewRounds` and `changeRequestRounds` from the accumulated history, plus `peakChangeRequestRounds`, the highest `changeRequestRounds` any observation has produced.

**User-Facing Value**: Review counts agree across live operation and event replay, including reviews submitted between observations or during a Herald outage.

**Scope Boundaries**:

- Includes one round per eligible reviewer and distinct head SHA, classified by that reviewer's latest decisive verdict on the head. Re-reviewing the same head adds no round, and an approval superseding a change request on that head removes it from the change-requesting count. A change request on one head followed by approval on another still contributes one change-requesting round when both arrive between observations. `peakChangeRequestRounds` never decreases, so a later same-head approval lowers `changeRequestRounds` but not the peak; a change request superseded before any observation sees it never raises the peak. Include replay coverage and document the observation and projection in `docs/subsystems/herald/contract.md`.
- Excludes per-thread fix budgets, cap enforcement, finding severity, and merge-time metrics.

### Feature 2: Restart-Safe Thread Fix Caps

```yaml
kind: backend
```

**Description**: Legate uses the fold's per-thread `review_fix_rounds` for every profile. Durable `handledFeedback` records identify the review thread, the associated round, and the origin of the response, either ordinary review response or policy sweep.

**User-Facing Value**: A thread that used its three fix rounds before a Legate cold start stays capped when the loop resumes.

**Scope Boundaries**:

- Includes adding the thread id to new `handledFeedback` records, replaying them to reproduce per-thread counts, restoring those counts on cold start, and preserving replay of existing feedback records. Records written before this change carry only comment ids and a dispatch key, with no thread mapping, so they replay as before but contribute no per-thread rounds. After the first cold start, every thread with dispatches recorded before this change loses those rounds: a thread dispatched only before the change starts from zero, and a thread with mixed history keeps only its post-change rounds (two legacy dispatches plus one new one restore one round, so a thread that had reached the three-round cap can receive up to two more dispatches). That one-time loss is bounded to threads with pre-change dispatches and is an expected difference, not a replay failure. Replay must reproduce the exact live per-thread count only for threads whose dispatches were all recorded after this change. Check uncapped-profile landing decisions against a replayed PR sample, with two expected differences: an exhausted thread budget stays enforced after cold start for threads dispatched entirely after this change, and threads with pre-change dispatches may receive extra dispatches up to the loss described above. Document changed feedback and fold contracts in `docs/subsystems/herald/contract.md` and `docs/subsystems/legate/contract.md`.
- Excludes per-PR cap enforcement and dispatching policy sweeps.

### Feature 3: Opt-In PR Change-Request Round Cap

```yaml
kind: backend
```

**Description**: Operators can set, show, and clear `maxChangeRequestRounds` on a per-verb merge-policy row through `march profile merge-policy`. The cap is unset by default, and the merge-policy validator used by `POST /profiles` rejects non-positive values.

**User-Facing Value**: A PR reaches needs-operator on its Nth change-requesting round when its policy sets a cap of N. It cannot auto-merge after reaching the cap, including when the current head is approved, until an operator clears the escalation.

**Scope Boundaries**:

- Includes escalation with reason `review-rounds-exhausted`, a child span under the slice's deterministic trace ID, and an errored span when escalation fails. The cap is reached when F1's `peakChangeRequestRounds` is at or above it. The peak uses the latest-verdict count (RFC SD-002) but never decreases, so exhaustion is durable in the fold independently of whether the escalation succeeded: a failed escalation followed by a same-head approval still leaves the PR exhausted, the merge check keeps blocking, and the escalation is retried on later ticks. A change request superseded by a same-head approval before any observation sees it never raises the peak, so it produces no escalation and no block. Only an operator clears the escalation. The clear is recorded in the fold with the peak at that moment and releases the cap: the cap check then passes, and the PR merges once every other check passes, while the peak stays at the cleared value, even though earlier change requests on other heads still count. The cap re-escalates only when a new change-requesting round raises the peak above the cleared value. Use a replayed PR sample to verify zero missed escalations, zero auto-merges after exhaustion without an operator clear (including after a failed escalation and a later same-head approval), and landing parity for profiles with an unset cap apart from the thread durability fix in F2. Update the Herald and Legate subsystem contracts and document the escalation span in `docs/Observability.md`.
- Excludes severity-dependent checks, findings dispositions, and dashboard or baseline work.

Escalation follows the [March vision](../../vision.md) and [operating philosophy](../../operating-philosophy.md).

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| F1 | Replayable PR Review Rounds | — | specs/2026-11-30-021-replayable-pr-review-rounds/ |
| F2 | Restart-Safe Thread Fix Caps | F1 | specs/2026-12-01-022-restart-safe-thread-fix-caps/ |
| F3 | Opt-In PR Change-Request Round Cap | F1 | specs/2026-12-02-023-opt-in-pr-change-request-round-cap/ |

F2 uses F1's round identity for feedback attribution. F3 uses F1's change-requesting count and can proceed independently of F2.

## Cross-Milestone Dependencies
<!-- audience: reviewer; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| Dependency | Direction | Notes |
|------------|-----------|-------|
| Milestone 3: Review Outcome Telemetry and Baseline | depended upon by | Uses the replayable round counts for merge-time reporting. |
| Milestone 4: Opt-In Severity Landing Policy | depended upon by | Builds on the per-row cap and durable feedback attribution to bound repeated fixes. |
