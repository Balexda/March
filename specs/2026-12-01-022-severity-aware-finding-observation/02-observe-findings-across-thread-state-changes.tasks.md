# Tasks: Observe Findings Across Thread State Changes

**Source**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.spec.md` — User Story 2
**Data Model**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.data-model.md`
**Contracts**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.contracts.md`
**Story Number**: 02

---

## Slice 1: Publish Finding Evidence in PR Observations
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Deliver all-state thread evidence to consumers of Herald's PR observation events.

**Justification**: Ship evidence collection, event publication, and telemetry together so the slice delivers a usable feed with verifiable coverage and legacy compatibility.

**Addresses**: FR-002–FR-004, Herald and telemetry documentation in FR-005, AS 2.1–2.6, SC-002–SC-003.

### Tasks

- [x] **Collect bounded thread and origin evidence**

  Extend PR detail observation in `src/observe` using the [PR Observation contract](severity-aware-finding-observation.contracts.md#pr-observation) and the [data model](severity-aware-finding-observation.data-model.md). Reuse the US1 opening-comment adapter and existing repository-scoped access. Cover AS 2.1–2.3 and AS 2.6.

  _Acceptance criteria:_
  - Collect all thread states with stable, deduplicated identities and deterministic ordering. Preserve the legacy unresolved sampling and response rules.
  - Bound pagination and represent unavailable or inconsistent pages and unusable identity or state as incomplete evidence. Preserve the existing failure path for unsuccessful PR detail reads.
  - Evaluate approval standing from decisive reviews on the opening comment's original commit strictly before creation. Keep each available origin field when the other is unknown.

- [x] **Publish additive evidence through Herald**

  Carry findings through Herald's snapshot comparison and existing `slice.pr.changed` event. Update the [Herald contract](../../docs/subsystems/herald/contract.md) and cover AS 2.1, AS 2.2, AS 2.5, AS 2.6, and SC-002.

  _Acceptance criteria:_
  - An evidence-only change triggers the existing event. Older events remain readable, and the payload distinguishes absent, incomplete, and complete empty evidence.
  - A provenance-recorded observation sequence covers a first-seen resolved finding and an outdated unresolved finding. Compare legacy thread IDs, thread count, and needs-response count against the same baseline observation.
  - The event type set and the landing and fix inputs retain their existing behavior.

- [x] **Trace finding severity parsing**

  Instrument severity parsing on the Herald observation path using the existing Herald span helper. Document the span in the [observability guide](../../docs/Observability.md) and cover AS 2.4 and SC-003.

  _Acceptance criteria:_
  - The documented `herald.pr.severity_parse` span is visible in local `otel-lgtm` on the deterministic slice trace with the `legate.dispatch` parent span ID.
  - A parse execution failure ends the span in error and surfaces through the bounded observation path.
  - Expected classification fallbacks complete without a span error.

**PR Outcome**: Herald's existing PR event carries finding evidence with coverage and origin information, including threads first observed after resolution.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions
<!-- audience: builder; mode: reference; length: one table row per question; diagram: optional; examples: discouraged -->

_None — no open implementation questions._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Publish Finding Evidence in PR Observations | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| [US1 — Capture Reviewer Severity](01-capture-reviewer-severity.tasks.md) | depends on | Reuse the classification supplied by the opening-comment adapter. |
