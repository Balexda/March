# Contracts: Opt-In PR Change-Request Round Cap

**Source**: [Feature Specification](opt-in-pr-change-request-round-cap.spec.md)

## Interfaces
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| Boundary | Input | Output and failure behavior |
|----------|-------|-----------------------------|
| `march profile merge-policy set` and `show` | Profile, a verb for field-level edits, and either a positive integer or an explicit field clear | Set or remove only the cap on the selected row. Show the effective cap in human and JSON output. Invalid or conflicting edits fail with a diagnostic and preserve saved policy. Retain the existing JSON replacement and whole-policy clear behaviors. |
| Herald `POST /profiles` and shared policy validation | An optional `mergePolicy.byTaskType[verb].maxChangeRequestRounds` | Persist and resolve a valid cap only for its verb. Reject non-positive, fractional or nonnumeric values and profile-wide cap defaults with the existing invalid-policy response and no saved update. Legacy policies remain valid with the field omitted. |
| F1 projection to Legate | Active slice's repository and PR number, F1 folded round counts | Use `getPrReviewRoundCounts` and its `peakChangeRequestRounds`. The historical peak remains available after a same-head approval. A PR without observed round evidence starts at zero. |
| Legate automatic merge and escalation | Effective verb policy, active PR peak, recorded hold and cleared peak | Exhaustion blocks before any automatic merge side effect, and is evaluated even when another gate fails. Record one needs-operator escalation per outstanding hold. A failed append blocks the merge and stays eligible for retry. The explicit operator merge lever keeps its existing checks. |
| Operator clear to Herald fold and Legate | Explicit operator action targeting the active PR's cap escalation | Record a durable clear associated with that PR and its peak at the clear. Invalid, stale or failed clears leave the hold unchanged. Legate resumes through ordinary landing checks after observing the clear. |
| Legate escalation tracing | Slice ID, cap reason and escalation attempt outcome | Emit a child span on the deterministic slice trace. Record the failure with error status on a failed attempt. |

## Events and Integration Boundaries
<!-- audience: builder+ai-input; mode: reference; length: short; diagram: optional -->

- Use the existing `slice.escalated` transition for the cap reason. Preserve the PR association and the operator clear across replay. Define the clear in the event union, ingress validation and reducer together. An ordinary stage change or recovery event is insufficient evidence of an operator clear.
- The policy seams are `src/cli/merge-policy.ts`, the command registration in `src/cli/program.ts` and `src/herald/profiles/merge-policy.ts`. Legate owns the automatic decision and action in the loop. Herald owns the event history and projection.
- Update the Herald and Legate subsystem contracts with the validation, fold and gate behavior. Document the escalation span and failure status in `docs/Observability.md`.
