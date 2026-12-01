# Data Model: Severity-Aware Finding Observation
<!-- applicability: code-shaped features only -->

## Entities
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

```mermaid
erDiagram
    PR_SNAPSHOT ||--o| FINDING_EVIDENCE : carries
    FINDING_EVIDENCE ||--o{ FINDING_OBSERVATION : includes
```

### 1) PR finding evidence (`pr.finding_evidence`)

| Field | Type | Required | Meaning |
|-------|------|----------|---------|
| `complete` | boolean | Yes | Successful traversal with usable identity and state for all returned threads. A bounded, failed, or inconsistent traversal yields `false`. |
| `threads` | finding observation array | Yes | At most one entry per thread ID, in deterministic order. |

### 2) Finding observation

| Field | Type | Required | Meaning |
|-------|------|----------|---------|
| `thread_id` | string | Yes | Stable forge review-thread ID. The existing unresolved-thread `id` remains the opening comment database ID. |
| `reviewer` | string or null | Yes | Opening actor's login as observed, or null when unavailable. |
| `classification` | `bot`, `unclassified` | Yes | `bot` requires positive actor evidence. Human or unavailable actor evidence uses `unclassified`. |
| `severity` | `critical`, `major`, `minor`, `nit`, `unknown` | For bot findings | Absent for `unclassified`. |
| `origin_sha` | string or null | Yes | Original commit of the opening finding, or null if unavailable. |
| `raised_on_approved_head` | boolean or null | Yes | Approval standing on the origin SHA immediately before the finding was raised, or null if evidence cannot establish it. |
| `resolved` | boolean | Yes | Current forge resolution state. |
| `outdated` | boolean | Yes | Current forge outdated state. |

## Relationships
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

| Relationship | Cardinality | Constraint |
|--------------|-------------|------------|
| PR snapshot → finding evidence | 1 → 0..1 | Optional for historical and unsuccessful observations. |
| Finding evidence → findings | 1 → 0..N | Scoped to the PR in the observation. |
| Finding → approval evidence | N → 0..N | Match origin SHA and review submissions strictly before finding creation. |

## State Transitions
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended -->

| Observation | Evidence represented |
|-------------|----------------------|
| First sighting | Either resolution state and either outdated state are valid. |
| Later sighting | Same thread ID, with current independent resolution and outdated flags. |
| Older event or failed observation | Missing evidence stays absent. Partial reads carry incomplete evidence when available. |
| Origin approval evaluation | `true` if an approval was in force at that time, using each reviewer's latest decisive verdict on the origin SHA as of that time. `false` requires sufficient evidence of no such approval. Missing or ambiguous history, time, or SHA yields `null` when the standing cannot be established. |

## Identity & Uniqueness
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: recommended -->

- The downstream key is the PR identity plus `thread_id`. Path, line, body, reply, current head, and state changes preserve thread identity.
- `origin_sha` uses original commit evidence. The current PR head and reply commits supply no fallback.
