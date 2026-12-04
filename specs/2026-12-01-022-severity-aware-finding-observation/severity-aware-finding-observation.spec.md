# Feature Specification: Severity-Aware Finding Observation

**Spec Folder**: `2026-12-01-022-severity-aware-finding-observation`
**Branch**: `feature/smithy/mark/review-outcome-landing-policy-m2-f1`
**Created**: 2026-12-01
**Status**: Draft
**Input**: [Review Outcome and Landing Policy RFC](../../docs/rfcs/2026-005-review-outcome-landing-policy/review-outcome-landing-policy.rfc.md), G2 and Milestone 2
**Source Feature Map**: [Finding Observation and Per-PR Finding Ledger](../../docs/rfcs/2026-005-review-outcome-landing-policy/02-finding-observation-and-per-pr-finding-ledger.features.md) — Feature 1: Severity-Aware Finding Observation

## Clarifications
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Session 2026-12-01

- Use the opening comment as the source of reviewer, marker, and finding origin. Approval attribution describes the origin commit at the time the finding was raised and is independent of the profile's landing rules.
- Carry findings separately from the legacy unresolved-thread fields so the existing fix and landing inputs preserve their semantics and IDs.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: optional -->

### User Story 1: Capture Reviewer Severity (Priority: P1)

As a maintainer, I want the finding to carry the severity its reviewer assigned so that it remains available when the excerpt omits the marker.

**Why this priority** — The finding feed depends on a consistent severity vocabulary across reviewers.

**Independent Test** — Run classification over a provenance-recorded sample of original CodeRabbit opening comments and compare every result against the marker recorded by the reviewer.

**Acceptance Scenarios**

1. **Given** recorded CodeRabbit opening comments covering each supported marker class, including a marker beyond the 140-character excerpt, **when** Herald observes them, **then** every severity matches its recorded marker and the excerpt retains its existing limit.
2. **Given** an opening comment from an unmarked bot, including Copilot or Codex, or an unrecognised CodeRabbit marker, **when** Herald classifies it, **then** it carries `unknown`. **Given** a human opening comment, even one quoting a bot marker, **then** it carries `unclassified` with no severity and is ineligible for severity checks.
3. **Given** a new reviewer with a documented marker format, **when** a builder follows the adapter extension documentation, **then** that reviewer can use the shared taxonomy and existing reducer event cases.

### User Story 2: Observe Findings Across Thread State Changes (Priority: P1)

As a maintainer, I want Herald to observe resolved and outdated findings so that review evidence reaches the event log even when I miss the open state.

**Why this priority** — The next feature needs this evidence to build a durable ledger.

**Independent Test** — Replay a recorded PR observation sequence through the observer, including a thread opened and resolved between observations, and inspect the event and legacy fields. Check the emitted parse span in the local telemetry stack.

**Acceptance Scenarios**

1. **Given** a thread first observed already resolved, **when** Herald observes the PR, **then** the existing `slice.pr.changed` payload includes the thread's stable identity, classification, reviewer, origin commit, approval-at-origin evidence, and resolved and outdated flags for the ledger consumer.
2. **Given** an outdated unresolved thread and a resolved thread, **when** Herald builds the PR snapshot, **then** the outdated unresolved thread still participates in the unresolved list, thread count, and existing needs-response calculation. The resolved thread is available only as ledger evidence.
3. **Given** a finding on an older head and a later approval or head change, **when** Herald observes the finding, **then** origin and approval attribution refer to the original head and creation time. Missing evidence is represented explicitly.
4. **Given** an observation on a known slice with telemetry enabled, **when** the observation parses finding severity, **then** inspection in `otel-lgtm` shows the documented Herald parse span as a child on the deterministic slice trace with a parent span ID.
5. **Given** an event log written before enrichment, **when** Herald reads it, **then** its events remain readable and absent enrichment is distinguishable from a complete empty observation.
6. **Given** a PR with multiple thread pages or a missing follow-up page, **when** Herald observes it, **then** it includes the later pages on a complete read and marks partial evidence incomplete on failure, with the legacy unresolved view preserved.

### Edge Cases

- Replies can contain severity markers or a later commit. The opening comment remains the classification and origin source.
- A thread may be both resolved and outdated. Its two flags are independent.
- A PR can exceed one thread page. Failed or inconsistent pagination must surface as incomplete evidence.
- Duplicate IDs across pages identify the same thread. A missing stable ID cannot produce a finding entry.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Capture Reviewer Severity | — | specs/2026-12-01-022-severity-aware-finding-observation/01-capture-reviewer-severity.tasks.md |
| US2 | Observe Findings Across Thread State Changes | US1 | specs/2026-12-01-022-severity-aware-finding-observation/02-observe-findings-across-thread-state-changes.tasks.md |

## Requirements
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Functional Requirements

- **FR-001** The observer MUST classify the full opening comment before truncation. The CodeRabbit adapter MUST map recognised markers to the shared bot severity taxonomy. Unmarked or unrecognised bot findings MUST use `unknown`, and human threads MUST use `unclassified` with severity absent.
- **FR-002** The observer MUST publish finding entries for open, resolved, and outdated threads via the existing PR observation event, including threads first seen resolved. It MUST preserve the stable thread ID and publish origin and state evidence as defined in the data model.
- **FR-003** Herald MUST preserve the membership, IDs, response rules, and counts of the existing unresolved view. Enriched evidence MUST leave the `EventType` set and existing landing and fix inputs intact.
- **FR-004** Observation MUST use bounded reads and surface incomplete evidence without treating it as a complete empty result. The Herald severity-parse span MUST attach as a child to the slice's deterministic trace. Actual parse failures MUST surface on an errored span. Expected fallback classification is a normal result.
- **FR-005** Implementation MUST document the reviewer-adapter extension seam, update the Herald subsystem contract for the enriched event, and describe the severity-parse span in the observability guide.

### Key Entities

- **Finding observation** — The evidence for one review thread at sense time.
- **PR finding evidence** — The thread entries and coverage status accompanying a PR snapshot.

## Assumptions
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Feature 2 consumes the evidence. This feature records observations using the existing Herald append path.
- Observation uses the existing repository-scoped read access and runs without operator interaction, with bounded failure handling. [March vision](../../docs/vision.md) · [Operating philosophy](../../docs/operating-philosophy.md)

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_None — no specification debt was recorded._

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Per-PR finding ledger projection, replay parity of that projection, and terminal compaction.
- Round accounting, merge-time metrics, and landing policy or disposition changes.

## Success Criteria
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Measurable Outcomes

- **SC-001** Every finding in the recorded CodeRabbit sample matches its original marker, with evidence for each classification and for a marker past the excerpt boundary.
- **SC-002** A first-seen resolved thread and an outdated unresolved thread both appear in the enriched event. Legacy unresolved IDs, thread count, and needs-response count match the baseline observation of the same PR.
- **SC-003** A local `otel-lgtm` trace records the severity-parse span under the deterministic trace ID of the slice and shows the deterministic parent span ID used by `legate.dispatch`.
