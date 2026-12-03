# Tasks: Configure a PR Round Cap Per Verb

**Source**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.spec.md` — User Story 1
**Data Model**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.data-model.md`
**Contracts**: `specs/2026-12-02-023-opt-in-pr-change-request-round-cap/opt-in-pr-change-request-round-cap.contracts.md`
**Story Number**: 01

## Slice 1: Configure the Cap Through the Profile CLI and Herald
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Let operators set, inspect and clear the PR round cap for one verb.

**Justification**: Shared policy validation and CLI edits ship together so operators can round-trip a valid cap through Herald.

**Addresses**: FR-001, FR-002, the Herald policy portion of FR-006, AS 1.1–1.3, SC-001.

### Tasks

- [ ] **Validate and resolve the per-verb cap**

  Extend the shared Herald merge-policy model, validation and resolution in `src/herald/profiles/merge-policy.ts`. Preserve the existing profile write path in `src/herald/profiles/routes.ts` and cover AS 1.1 and AS 1.3.

  _Acceptance criteria:_
  - A valid positive integer persists through `POST /profiles` and profile readback. The effective value resolves only for its normalized verb. Legacy policies and built-in rows start with the cap unset.
  - Direct profile writes reject non-positive, fractional and nonnumeric values, including numeric strings, and reject caps in profile-wide defaults. Each invalid write uses the existing invalid-policy response and preserves the saved policy.

- [ ] **Expose cap edits and effective values in the CLI**

  Extend the existing commands in `src/cli/program.ts` and the edit and display helpers in `src/cli/merge-policy.ts`. Exercise the CLI-to-Herald round trip for AS 1.1–1.3 and document the field, validation and CLI syntax in `docs/subsystems/herald/contract.md` per FR-006.

  _Acceptance criteria:_
  - Setting a cap requires a verb. Human and JSON views show the effective cap on the selected verb. An explicit field clear removes the cap from that verb and both views reflect its absence.
  - Setting and clearing preserve other overrides on that row, other verbs and unrelated profile policy settings. Existing JSON replacement and whole-policy clear retain their behavior.
  - The CLI uses the shared validation rules for both field edits and JSON policy writes. Missing verbs, invalid values and conflicting cap edits fail with a diagnostic and leave the saved policy intact. Cover set combined with field clear and either field edit combined with JSON replacement or whole-policy clear.

**PR Outcome**: Operators can manage a persisted cap for a single verb through the existing profile policy interface.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional -->

_None — no specification debt was recorded._

## Open Implementation Questions
<!-- audience: builder; mode: reference; length: one table row per question; diagram: optional -->

_None — no open implementation questions._

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Configure the Cap Through the Profile CLI and Herald | — | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| User Story 2 | depended upon by | Legate consumes the effective cap. US2 owns enforcement, operator acknowledgment, and the related Herald, Legate and observability documentation. |

### Cross-Repo Notes

None — single repo.
