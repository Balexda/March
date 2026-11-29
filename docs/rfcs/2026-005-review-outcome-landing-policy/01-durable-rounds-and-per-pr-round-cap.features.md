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

**Description**: Herald observes each reviewer's verdict history by head SHA from the full paged review list and carries it on `slice.pr.changed`. The fold derives per-PR `reviewRounds` and `changeRequestRounds` from the accumulated history.

**User-Facing Value**: Review counts agree across live operation and event replay, including reviews submitted between observations or during a Herald outage.

**Scope Boundaries**:

- Includes one round per eligible reviewer and distinct head SHA, classified by that reviewer's latest decisive verdict on the head. Re-reviewing the same head adds no round, and an approval superseding a change request on that head removes it from the change-requesting count. A change request on one head followed by approval on another still contributes one change-requesting round when both arrive between observations. Include replay coverage and document the observation and projection in `docs/subsystems/herald/contract.md`.
- Excludes per-thread fix budgets, cap enforcement, finding severity, and merge-time metrics.

### Feature 2: Restart-Safe Thread Fix Caps

```yaml
kind: backend
```

**Description**: Legate uses the fold's per-thread `review_fix_rounds` for every profile. Durable `handledFeedback` records identify the review thread, the associated round, and the origin of the response, either ordinary review response or policy sweep.

**User-Facing Value**: A thread that used its three fix rounds before a Legate cold start stays capped when the loop resumes.

**Scope Boundaries**:

- Includes adding the thread id to new `handledFeedback` records, replaying them to reproduce per-thread counts, restoring those counts on cold start, and preserving replay of existing feedback records. Records written before this change carry only comment ids and a dispatch key, with no thread mapping, so they replay as before but contribute no per-thread rounds. A thread whose dispatches were all recorded before this change therefore starts from zero recorded rounds after its first cold start. That one-time reset is bounded to those threads and is an expected difference, not a replay failure. Check uncapped-profile landing decisions against a replayed PR sample, with continued enforcement of the exhausted thread budget after cold start as the sole expected difference for threads dispatched after this change. Document changed feedback and fold contracts in `docs/subsystems/herald/contract.md` and `docs/subsystems/legate/contract.md`.
- Excludes per-PR cap enforcement and dispatching policy sweeps.

### Feature 3: Opt-In PR Change-Request Round Cap

```yaml
kind: backend
```

**Description**: Operators can set, show, and clear `maxChangeRequestRounds` on a per-verb merge-policy row through `march profile merge-policy`. The cap is unset by default, and the merge-policy validator used by `POST /profiles` rejects non-positive values.

**User-Facing Value**: A PR reaches needs-operator on its Nth change-requesting round when its policy sets a cap of N. It cannot auto-merge after reaching the cap, including when the current head is approved, until an operator clears the escalation.

**Scope Boundaries**:

- Includes escalation with reason `review-rounds-exhausted`, a child span under the slice's deterministic trace ID, and an errored span when escalation fails. F1's latest-verdict count decides whether the cap is reached (RFC SD-002). Once the escalation is recorded in the fold, that durable record keeps the PR at needs-operator and out of auto-merge even if a later same-head approval brings the count back below the cap; only an operator clears it. Until the escalation is recorded, including when it fails, the merge check blocks while the count is at or above the cap. A change request superseded by a same-head approval before any observation sees the count reach the cap never counts, so it produces no escalation and no block. Use a replayed PR sample to verify zero missed escalations, zero auto-merges after exhaustion, and landing parity for profiles with an unset cap apart from the thread durability fix in F2. Update the Herald and Legate subsystem contracts and document the escalation span in `docs/Observability.md`.
- Excludes severity-dependent checks, findings dispositions, and dashboard or baseline work.

Escalation follows the [March vision](../../vision.md) and [operating philosophy](../../operating-philosophy.md).

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| F1 | Replayable PR Review Rounds | — | — |
| F2 | Restart-Safe Thread Fix Caps | F1 | — |
| F3 | Opt-In PR Change-Request Round Cap | F1 | — |

F2 uses F1's round identity for feedback attribution. F3 uses F1's change-requesting count and can proceed independently of F2.

## Cross-Milestone Dependencies
<!-- audience: reviewer; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| Dependency | Direction | Notes |
|------------|-----------|-------|
| Milestone 3: Review Outcome Telemetry and Baseline | depended upon by | Uses the replayable round counts for merge-time reporting. |
| Milestone 4: Opt-In Severity Landing Policy | depended upon by | Builds on the per-row cap and durable feedback attribution to bound repeated fixes. |
