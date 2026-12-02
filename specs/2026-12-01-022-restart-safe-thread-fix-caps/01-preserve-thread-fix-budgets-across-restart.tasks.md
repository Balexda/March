# Tasks: Preserve Thread Fix Budgets Across Restart

**Source**: `specs/2026-12-01-022-restart-safe-thread-fix-caps/restart-safe-thread-fix-caps.spec.md` — User Story 1
**Data Model**: `specs/2026-12-01-022-restart-safe-thread-fix-caps/restart-safe-thread-fix-caps.data-model.md`
**Contracts**: `specs/2026-12-01-022-restart-safe-thread-fix-caps/restart-safe-thread-fix-caps.contracts.md`
**Story Number**: 01

---

## Slice 1: Persist and Restore Thread Fix Budgets
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Keep each PR's per-thread fix cap effective across Legate restarts.

**Justification**: Ship delivery attribution, budget projection and cap enforcement together so the first deployment records and uses the same budget.

**Addresses**: FR-001–FR-004, AS 1.1–1.5, SC-001–SC-003.

### Tasks

- [x] **Record delivered inline fixes and all-clear resets**

  Extend the Legate babysit and operator resend paths and the Herald event type and POST validation. Follow the attribution and reset contracts for AS 1.2 and 1.4.

  _Acceptance criteria:_
  - A successful inline delivery records its PR, a stable delivery identity, one entry per handled thread, each thread's fix ordinal and the response origin. Record the F1 reviewer and reviewed head when source evidence establishes the association and leave it unknown otherwise.
  - A separately delivered operator resend uses a fresh identity even when its comments were already seen. Failed delivery, stale resend, re-nudging and conversation feedback add no attribution. An append failure surfaces through the existing error path and any append retry reuses the delivery identity without resending the fix.
  - Herald accepts legacy feedback and rejects malformed attribution or reset payloads through the existing validation path. Legate emits the explicit PR-scoped reset at the existing all-clear transition.

- [x] **Project the active budget in Herald**

  Fold attributed feedback and resets with PR lifecycle events in Herald. Carry the counts and delivery deduplication through saved state and document the changed feedback and fold surfaces in `docs/subsystems/herald/contract.md`. Cover AS 1.2–1.4.

  _Acceptance criteria:_
  - Each distinct delivery adds one round per attributed thread. Duplicates add zero even after a reset. A stage transition without the explicit reset leaves the budget intact.
  - Explicit all-clear and replacement PRs start empty budgets. Feedback from another PR, slice or profile cannot affect the active budget.
  - Legacy events contribute zero rounds and retain seen-comment and last-feedback dispatch context. Live folding, full replay and saved-fold-plus-tail replay agree, including with mixed histories and duplicate deliveries across a reset.

- [x] **Apply the projected budget in Legate**

  Restore the active per-thread counts during Legate state hydration before dispatch decisions. Use the same projected budget during live operation and document the cap, reset, resend and legacy recovery behavior in `docs/subsystems/legate/contract.md`. Cover AS 1.1 and 1.3–1.5.

  _Acceptance criteria:_
  - Every profile uses the active PR budget. Missing counts start at zero. A thread at three rounds follows the existing exhaustion path, and a thread below three remains eligible under the existing rules. The explicit operator resend retains its override and consumes a round when recorded.
  - The mixed history in AS 1.3 restores one round and permits up to two further automatic fixes. A subsequent restart retains those additional recorded rounds.
  - A replayed PR sample compares prior and new landing and dispatch decisions for profiles with neither a PR cap nor a findings policy. Include fully post-change, mixed, legacy-only and unaffected histories and verify that all differences match AS 1.5.

**PR Outcome**: Legate continues enforcing the active PR's recorded thread fix budget after restart.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None recorded._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Persist and Restore Thread Fix Budgets | — | — |

### Cross-Story Dependencies

US1 depends on the reviewer and reviewed-head identity defined by [F1](../2026-11-30-021-replayable-pr-review-rounds/replayable-pr-review-rounds.spec.md).

### Cross-Repo Notes

All work is in March.
