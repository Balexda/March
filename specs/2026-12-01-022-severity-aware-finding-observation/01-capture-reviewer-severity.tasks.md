# Tasks: Capture Reviewer Severity

**Source**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.spec.md` — User Story 1
**Data Model**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.data-model.md`
**Contracts**: `specs/2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.contracts.md`
**Story Number**: 01

---

## Slice 1: Classify Opening Review Comments
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Produce a finding classification from the full opening comment at the PR observation boundary.

**Justification**: Ship reviewer routing, marker interpretation, and recorded-sample coverage together so observation can classify findings before projecting their excerpts.

**Addresses**: FR-001, adapter extension in FR-005, AS 1.1–1.3, SC-001.

### Tasks

- [x] **Classify findings during PR observation**

  In `src/observe`, reuse bot identity recognition and apply the CodeRabbit severity adapter to full opening comments before preview projection. Make the classification available to US2 at the observation boundary and preserve the legacy unresolved view. Cover AS 1.1 and AS 1.2.

  _Acceptance criteria:_
  - Only positive bot actor evidence permits bot classification. CodeRabbit login variants route to the same adapter. Human or unavailable actor evidence produces `unclassified` with severity absent, even if the body contains a marker.
  - Recognized CodeRabbit markers map to `critical`, `major`, `minor`, or `nit` according to recorded evidence. Missing, unrecognized, or ambiguous markers and unsupported bot reviewers yield `unknown`. Replies supply neither the actor nor the marker.
  - Observation tests agree with provenance-recorded original CodeRabbit opening comments for every supported marker class, including a marker beyond the excerpt boundary. Verify fallback cases and the existing 140-character preview limit. Full bodies remain transient.

- [x] **Document how to add reviewer severity adapters**

  Document the registration and verification steps next to the observation source. Cover AS 1.3.

  _Acceptance criteria:_
  - The guide explains how to route a verified reviewer identity, map the reviewer's documented markers to the shared taxonomy, apply the fallback rules, and verify the mapping with provenance-recorded opening comments.
  - A new adapter uses the shared classification and severity fields with the existing event and reducer cases.

**PR Outcome**: Review observation can classify opening comments using the shared taxonomy, and contributors can extend that behavior through a documented adapter.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Open Implementation Questions
<!-- audience: builder; mode: reference; length: one table row per question; diagram: optional; examples: discouraged -->

| ID | Question | Slice | Settled By | Origin |
|----|----------|-------|------------|--------|
| IQ-001 | Which CodeRabbit marker forms are evidenced by recorded opening comments for each supported severity? | S1 | testing | local |

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: recommended; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Classify Opening Review Comments | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| US2 — Observe Findings Across Thread State Changes | depended upon by | US2 uses the classification for all-state thread evidence and owns pagination, origin attribution, event publication, and parse-span telemetry. |

### Cross-Repo Notes

All work is in March.
