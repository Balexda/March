# Feature Map: Finding Observation and Per-PR Finding Ledger

**Source RFC**: `docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md`
**Milestone**: 2 — Finding Observation and Per-PR Finding Ledger
**Created**: 2026-11-30

## Features
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Feature 1: Severity-Aware Finding Observation

```yaml
kind: backend
```

**Description**: Herald observes finding severity and origin in `src/observe/` and carries them on the existing `slice.pr.changed` event. The observation includes resolved and outdated threads, including threads opened and resolved between observations.

**User-Facing Value**: A finding carries the reviewer's original severity even when its marker falls beyond the excerpt or the thread is already resolved when Herald next observes it.

**Scope Boundaries**:

- Includes a CodeRabbit adapter that reads the full opening comment before the 140-character excerpt cut and maps the marker to `critical`, `major`, `minor`, `nit`, or `unknown`. Verify every classification against CodeRabbit's markers on a recorded sample. Bots without a recognised marker, including Copilot and Codex, classify as `unknown`. Human threads are `unclassified`, carry no severity, and are excluded from severity checks. Document how to add a reviewer adapter while reusing the taxonomy and reducer event cases.
- Includes enriching thread entries with stable identity, severity classification, reviewer, origin commit, whether the origin head was already approved when the finding was raised, and resolved and outdated status. Resolved entries feed only the ledger. Preserve the unresolved list, thread count, and needs-response count, including outdated threads that remain unresolved. Keep the `EventType` set unchanged and document the enriched event in `docs/subsystems/herald/contract.md`.
- Includes documenting Herald's severity-parse span in `docs/Observability.md` and verifying in `otel-lgtm` that it is a child on the slice's deterministic trace and never a root.
- Excludes ledger projection, merge-time metrics, and landing policy.

### Feature 2: Replayable Per-PR Finding Ledger

```yaml
kind: backend
```

**Description**: Herald folds enriched `slice.pr.changed` observations in `src/herald/events.ts` into a per-PR finding ledger keyed by thread ID. The ledger retains finding records when threads leave the live snapshot and compacts them on merge or close.

**User-Facing Value**: Finding history survives gaps in observation and cold starts, with the evidence needed for merge-time reporting retained after the PR ends.

**Scope Boundaries**:

- Includes folding resolved and outdated entries, retaining original severity when a thread changes state or disappears from the snapshot, and recording threads first seen already resolved after a gap or outage. Verify that replay produces the same ledger as live folding and that older log entries without enrichment remain replayable. Document the projection in `docs/subsystems/herald/contract.md`.
- Includes deterministic compaction on observed merge or close to the evidence Milestone 3 needs for merge-time reporting, including reviewer, severity, round attribution, and resolution inference. Verify replay parity through both terminal states. Measure and report the per-PR event-log byte increase from enriched thread payloads against the same PR sample without enrichment. Measure append-log growth separately from projected ledger size.
- Includes verifying on a replayed PR sample that the observation and projection preserve landing decisions with no policy configured.
- Excludes round accounting and caps, metric emission and dashboards, and finding dispositions.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| F1 | Severity-Aware Finding Observation | — | specs/2026-12-01-022-severity-aware-finding-observation/ |
| F2 | Replayable Per-PR Finding Ledger | F1 | specs/2026-12-04-024-replayable-per-pr-finding-ledger/ |

F2 consumes the enriched thread entries defined by F1.

## Cross-Milestone Dependencies
<!-- audience: reviewer; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| Dependency | Direction | Notes |
|------------|-----------|-------|
| Milestone 3: Review Outcome Telemetry and Baseline | depended upon by | Uses retained finding evidence for merge-time reporting. |
| Milestone 4: Opt-In Severity Landing Policy | depended upon by | Reads open finding severity and thread state for landing checks and dispositions. |
| Milestone 5: Structured Fix Result | depended upon by | Uses ledger finding IDs to record structured resolutions. |
