# Tasks: Hold an Exhausted PR for Operator Review

**Source**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.spec.md` — User Story 2
**Data Model**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.data-model.md`
**Contracts**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.contracts.md`
**Story Number**: 02

## Slice 1: Enforce and Acknowledge the PR Round Cap
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Hold an exhausted PR until the operator acknowledges its observed review-round peak.

**Justification**: Ship the gate, durable hold and operator clear together so operators can release a hold as soon as it can block landing.

**Addresses**: FR-003–FR-005, the enforcement and acknowledgment portion of FR-006, AS 2.1–2.5, SC-002–SC-004.

### Tasks

- [x] **Fold PR-scoped holds and acknowledgments in Herald**

  Extend `slice.escalated` and add the explicit clear to the event union, ingress validator and reducer in `src/herald/events.ts` and `src/herald/service/routes.ts`. Use F1's `getPrReviewRoundCounts` for AS 2.4.

  _Acceptance criteria:_
  - A clear targets the active PR and its specific outstanding escalation and acknowledges the peak at the clear's stream position. Herald authorizes the operator clear and validates the target atomically with append. Invalid, stale and duplicate clears cannot release an outstanding hold.
  - The same PR retains its cap history across head changes. A replacement PR uses its own state. Approval, policy edits and unrelated stage or recovery transitions cannot release a hold.
  - Live folding, full replay and saved-fold replay with a tail agree. Legacy folds start with no acknowledged peak. Update the Herald contract for the event ingress and projection.

- [x] **Gate automatic landing and record exhaustion**

  Read the active PR’s peak and hold in `src/legate/loop/state/sense.ts`. Apply the gate in `src/legate/loop/handlers/babysit.ts` before other landing blockers. Observe the append outcome for AS 2.1–2.3 and AS 2.5.

  _Acceptance criteria:_
  - Every automated path that could merge the tracked PR honors the cap. Unrelated dependency updates keep their existing policy. An eligible breach records one needs-operator escalation per outstanding hold, even if the append response is lost. A failed append leaves the gate blocking and eligible for retry.
  - Each attempt emits a deterministic slice child span with the cap reason and outcome. Failed attempts have error status. Document the gate in the Legate contract and the spans in the observability guide.
  - Replay verifies AS 2.1–2.5 and SC-002–SC-004, including both warm and rebuilt decisions and the uncapped baseline with only the allowed F2 and bounded legacy-history differences.

- [x] **Expose an explicit cap acknowledgment to the operator**

  Follow the Legate operator-action pattern in `src/legate/loop/runtime.ts` and its service and CLI wiring for AS 2.4. Report success after Herald records the applicable clear.

  _Acceptance criteria:_
  - Operators can identify and acknowledge the active PR's outstanding escalation. Invalid or stale targets and failed writes preserve the hold, including when the target changes before the write is processed.
  - After observing the clear, Legate resumes ordinary landing checks across restart. The gate re-arms only when a subsequent peak exceeds the acknowledged peak and meets the configured cap. Verify acknowledgment and re-arm through both boundaries, including a cold start without a steward session. Clear or replacement releases cap-specific stage state while preserving independent holds.
  - The explicit operator merge lever retains its existing checks. Document the acknowledgment inputs, success and refusal behavior in the Legate contract.

**PR Outcome**: Exhausted PRs wait for operator acknowledgment through late approvals and restarts. Acknowledged PRs can land through ordinary automatic checks.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional -->

_None — no specification debt was recorded._

## Open Implementation Questions
<!-- audience: reviewer; mode: reference; length: one table row per question; diagram: optional -->

_None — no open implementation questions._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Enforce and Acknowledge the PR Round Cap | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| User Story 1 | depends on | Supplies the validated effective per-verb cap. |

### Cross-Repo Notes

None — single repo.
