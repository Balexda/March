# Data Model: Opt-In PR Change-Request Round Cap

**Source**: [Feature Specification](opt-in-pr-change-request-round-cap.spec.md)

## Entities
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| Entity | Identity | Fields and rules |
|--------|----------|------------------|
| Per-verb cap | Profile and normalized verb | Optional positive integer `maxChangeRequestRounds` on the effective verb row. Absence means no configured threshold. |
| PR round peak | Repository and PR number | F1's `peakChangeRequestRounds` is the greatest observed current count. It starts at zero and never decreases. |
| Cap hold and operator acknowledgment | Slice and active PR identity | Durable needs-operator reason `review-rounds-exhausted` and most recent operator-cleared peak, if any. The acknowledgment records the peak at the clear's position in the event stream. |

## Relationships and State Transitions
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| Condition or transition | Result |
|-------------------------|--------|
| Recorded cap hold awaiting operator clear | Automatic merge is blocked. An approval, policy edit or unrelated stage change cannot clear the recorded hold. |
| No outstanding hold, cap configured, peak ≥ cap, and either no cleared peak or peak > cleared peak | Automatic merge is blocked and a cap escalation is due. |
| Escalation write fails | The durable PR peak still drives the gate. Re-evaluate and retry on later ticks. |
| Escalation write succeeds | Record the hold for this PR. Repeated evaluations of the same hold do not create additional escalations. |
| Operator clear folds | Release the hold and retain the peak at the clear. Equality with that peak passes the cap gate. All other checks still apply. |
| No applicable hold and no threshold breach | The cap check passes. An unset cap adds no threshold check. |

## Identity and Replay
<!-- audience: builder+ai-input; mode: reference; length: short; diagram: optional -->

A new head on the same PR preserves its cap history. A replacement PR on the same slice uses its own peak and acknowledgment. A stale or duplicate clear cannot release a later hold. Live folding, full replay and saved-fold replay with a tail must agree. Legacy fold data without cap acknowledgments starts with no acknowledged peak.
