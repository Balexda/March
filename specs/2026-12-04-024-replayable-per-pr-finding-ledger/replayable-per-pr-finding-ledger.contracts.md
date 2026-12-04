# Contracts: Replayable Per-PR Finding Ledger
<!-- applicability: code-shaped features only -->

## Interfaces
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

| Boundary | Contract |
|----------|----------|
| Input | Existing `slice.pr.changed` with repository and PR number, PR state, and optional [Feature 1 thread enrichment](../2026-12-01-022-severity-aware-finding-observation/severity-aware-finding-observation.contracts.md). |
| Output | Herald's [fold](../../src/herald/events.ts) exposes finding evidence scoped to the identified PR through the existing projection. A PR with no usable findings has no finding evidence. |
| Invalid or unavailable evidence | No update from unusable enrichment or unidentified, errored, or skipped PR observations. Valid entries in incomplete evidence still fold individually. Historical payloads remain readable. |
| Determinism | The ordered event stream supplies all inputs. Replay requires no forge reads, current configuration, or wall clock. |

A thread first seen as resolved enters the ledger immediately. If a later merge observation omits that thread, the compacted record still carries its severity, reviewer, and available attribution and resolution evidence.

## Events / Hooks
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

| Existing input | Projection behavior |
|----------------|---------------------|
| `slice.pr.changed` for an active PR | Apply usable thread observations by ID and retain findings absent from the snapshot. |
| `slice.pr.changed` for a `MERGED` or `CLOSED` PR | Apply that observation first, then compact. Keep the event log intact for replay and storage measurement. |

## Integration Boundaries
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

| Boundary | Contract |
|----------|----------|
| Observer → Herald | Reuse the Feature 1 enrichment. Retain explicit response evidence from recorded observations where available. Carry bounded reply evidence on the existing event with stable thread identity, including for already-resolved threads. A March-authored or PR-author reply qualifies as an observed response. Report absence only when the relevant comments and author identities were read completely. Historical omission and inconclusive reads mean unavailable evidence. |
| Herald → Milestone 3 | Supply reviewer, original severity or unclassified status, originating review-round inputs, and evidence from which reporting can infer `fixed`, `replied`, or `unanswered`. Preserve explicit resolution, outdated state, and observed reply evidence through compaction. Defer the precise inference and label mapping to the reporting feature. |
| Herald → existing landing path | The enriched observation and new projection leave existing unresolved-thread and approval inputs intact. The no-policy replay compares decisions through the existing Legate landing path. |
| Herald → contract documentation | Document projected identity, compatibility, and both terminal states in the [Herald subsystem contract](../../docs/subsystems/herald/contract.md) when the runtime surface lands. |
