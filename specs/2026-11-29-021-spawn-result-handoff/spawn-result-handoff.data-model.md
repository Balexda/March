# Data Model: Spawn Result Handoff
<!-- applicability: code-shaped features only -->

**Source RFC**: [RFC 2026-001](../../docs/rfcs/2026-001-march-orchestration-platform/march-orchestration-platform.rfc.md)\
**Source Feature Map**: [Feature 7](../../docs/rfcs/2026-001-march-orchestration-platform/01-spawn.features.md#feature-7-spawn-result-handoff)

## Entities
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended; applicability: code-shaped features only -->

```mermaid
erDiagram
  WORKER_RESULT ||--o| WORKER_PATCH : "states size and digest of"
  RESULT_RETRIEVAL ||--o| WORKER_RESULT : "holds when retrieved"
  RESULT_RETRIEVAL }o--|| OUTCOME_CLASS_MAPPING : "classified by"
  OUTCOME_CLASS_MAPPING ||--o| LAUNCH_FAILURE : "yields on failure"
  WORKER_PATCH ||--o| EXTRACTION_RESULT : "validated into"
```

### 1. WorkerResult

Owned by the Spawn subsystem. Written by the scaffold as one JSON document, read by Hatchery. Every field is untrusted.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `schemaVersion` | integer | yes | `1` for this feature. Any other value gives retrieval status `unsupported_version`. |
| `outcome` | `patch_produced` \| `no_changes` \| `uncommitted_changes` \| `agent_failed` | yes | Closed set. An unknown value gives `malformed`. |
| `agentExitCode` | integer | yes | The agent process's own exit code, separate from the container's. |
| `stoppedBySignal` | boolean | yes | True when the scaffold received a stop signal while the agent ran. |
| `scaffoldBaseCommit` | string | yes | The scaffold's own base commit. Local to the container. Never copied into `LaunchFailureEvidence.baseCommit`, which stays the host commit the snapshot was taken from. |
| `scaffoldHeadCommit` | string | yes | The commit at the end of the run. Equal to `scaffoldBaseCommit` when nothing was committed. |
| `patch` | `{ byteLength: integer, sha256: string }` | only when `outcome` is `patch_produced` | Size and SHA-256 digest of the WorkerPatch bytes. Integrity checks, not trust controls. |
| `diagnostic` | string, bounded | no | Free text for a human reader. Never used for classification. |

Consistency rules. A result that breaks one gives retrieval status `inconsistent`.

| `outcome` | `agentExitCode` | `stoppedBySignal` | `scaffoldHeadCommit` | `patch` |
|-----------|-----------------|-------------------|--------------|---------|
| `patch_produced` | `0` | `false` | differs from `scaffoldBaseCommit` | present |
| `no_changes` | `0` | `false` | equals `scaffoldBaseCommit` | absent |
| `uncommitted_changes` | `0` | `false` | equals `scaffoldBaseCommit` | absent |
| `agent_failed` | non-zero, or any value when stopped | `true`, or `false` with a non-zero exit code | any | absent |

```json
{
  "schemaVersion": 1,
  "outcome": "patch_produced",
  "agentExitCode": 0,
  "stoppedBySignal": false,
  "scaffoldBaseCommit": "3f1c9e0a7b2d4c5e6f708192a3b4c5d6e7f80910",
  "scaffoldHeadCommit": "9ab27c41d0e3f5a6b7c8d9e0f1a2b3c4d5e6f708",
  "patch": { "byteLength": 18234, "sha256": "5d41402abc4b2a76b9719d911017c592ae2f1c0b9d3e4f5a6b7c8d9e0f1a2b3c" }
}
```

```json
{
  "schemaVersion": 1,
  "outcome": "no_changes",
  "agentExitCode": 0,
  "stoppedBySignal": false,
  "scaffoldBaseCommit": "3f1c9e0a7b2d4c5e6f708192a3b4c5d6e7f80910",
  "scaffoldHeadCommit": "3f1c9e0a7b2d4c5e6f708192a3b4c5d6e7f80910"
}
```

### 2. WorkerPatch

Owned by the Spawn subsystem. A file beside the WorkerResult. It has no fields.

| Property | Value |
|----------|-------|
| Content | The worker's diff from `scaffoldBaseCommit` to `scaffoldHeadCommit`, as git produced it, with no encoding added. |
| Presence | Present only when `outcome` is `patch_produced`. From User Story 2. Until then the patch bytes travel on the transcript's marker line. |
| Size | Bounded at 16 MiB on actual bytes (spec FR-015). The size the result claims is not trusted. |
| Encoding | Valid UTF-8. A patch that is not is rejected, because the extraction result stores the patch as text and that text is what is applied (spec FR-025). |
| Digest | SHA-256 of the actual bytes, compared with `patch.sha256`. |
| Trust | Untrusted. It passes Feature 5's path-safety checks before anything is applied. |

### 3. ResultRetrieval

Owned by Hatchery. Created once per spawn that reached container stop without a wait timeout. Saved with the spawn's evidence from User Story 3.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `spawnId` | string | yes | Stamped by Hatchery from the container it read. Never taken from the result. |
| `status` | `retrieved` \| `absent` \| `malformed` \| `unsupported_version` \| `oversized` \| `not_regular_file` \| `inconsistent` \| `runtime_error` | yes | Closed set. |
| `containerExitCode` | integer | yes | Evidence only. |
| `result` | WorkerResult | only when `status` is `retrieved` | The validated result. |
| `diagnostic` | string, bounded | only when `status` is not `retrieved` | What was found. Never unbounded raw content. |
| `retrievedAt` | timestamp | yes | Hatchery's clock. |

```json
{
  "spawnId": "spawn-7c2e",
  "status": "absent",
  "containerExitCode": 137,
  "diagnostic": "no worker result at the result location",
  "retrievedAt": "2026-11-29T18:04:11Z"
}
```

### 4. OutcomeClassMapping

Owned by Hatchery. The only place a launch-failure class is derived from a worker result.

| Input | Class | Retry | Reason |
|-------|-------|-------|--------|
| `status` is `retrieved`, `outcome` is `no_changes` | `agent_declined` | `until_input_changes` | as today |
| `status` is `retrieved`, `outcome` is `uncommitted_changes` | `worker_exit` | `auto` | as today |
| `status` is `retrieved`, `outcome` is `agent_failed` | `worker_exit` | `auto` | as today |
| `status` is `retrieved`, `outcome` is `patch_produced` | none, the spawn continues to extraction | | |
| `status` is `absent` | `result_missing` | `auto` | `result_absent` |
| `status` is `malformed` | `result_missing` | `auto` | `result_malformed` |
| `status` is `unsupported_version` | `result_missing` | `auto` | `result_unsupported_version` |
| `status` is `oversized` | `result_missing` | `auto` | `result_oversized` |
| `status` is `not_regular_file` | `result_missing` | `auto` | `result_not_regular_file` |
| `status` is `inconsistent` | `result_missing` | `auto` | `result_inconsistent` |

Conditions decided before the mapping is consulted:

| Order | Condition | Class |
|-------|-----------|-------|
| 1 | The wait timed out and the container was removed | `timeout` |
| 2 | The agent CLI reported a failure of its own in the transcript | The class that failure has today: `auth`, `rate_limit`, `timeout` or `worker_exit` |
| 3 | The container runtime failed during retrieval, other than absence | `docker_error` |
| 4 | Otherwise | the mapping above |

### 5. Entities Referenced and Not Owned

| Entity | Owner | Change in this feature |
|--------|-------|------------------------|
| `LaunchFailure` | Hatchery, shared with the legate and Herald | Gains the class `result_missing`, default retry `auto`, and the six `result_*` reasons. Under `extraction_rejected` its `reason` also takes the six `patch_*` reasons. |
| `ExtractionResult` | Feature 5, stored by Brood | Shape unchanged. Its free-text failure reason, which is `patch_extraction_failed` for every rejection today, also takes `patch_missing`, `patch_empty`, `patch_not_regular_file`, `patch_oversized`, `patch_mismatch`, `patch_not_utf8`. Written only when `outcome` is `patch_produced`. |
| `SpawnPatch` | Feature 5 | Shape unchanged. Brood's bound on `patchText` rises from 1 MiB to 16 MiB in UTF-8 (spec FR-024). Its digest, computed by Hatchery, stays the one downstream steps use. |
| `SpawnOutputEnvelope` | Feature 5 | Transcript and diagnostics only. It is not the source of a patch. |

## Relationships
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended; applicability: code-shaped features only -->

```mermaid
flowchart LR
  S[Scaffold] -->|writes last| R[WorkerResult]
  S -->|writes first| P[WorkerPatch]
  R -->|size and digest| P
  H[Hatchery retrieval] -->|copies from stopped container| R
  H -->|copies when patch_produced| P
  H --> T[ResultRetrieval]
  T --> M[OutcomeClassMapping]
  M -->|failure| L[LaunchFailure]
  M -->|patch_produced| X[Feature 5 extraction]
  P --> X
  X --> E[ExtractionResult]
```

| From | To | Cardinality | Rule |
|------|----|-------------|------|
| Spawn container | WorkerResult | one to zero or one | A container holds at most one result. The scaffold leaves none when it never finished. |
| WorkerResult | WorkerPatch | one to zero or one | From User Story 2, a usable result states `patch_produced` exactly when the scaffold wrote a patch. Before it there is no patch file. |
| Spawn | ResultRetrieval | one to zero or one | None when the wait timed out. |
| ResultRetrieval | LaunchFailure | one to zero or one | Through the mapping. None when `outcome` is `patch_produced`. |
| Retrieved `patch_produced` result | ExtractionResult | one to one | When no earlier condition decided the class, the spawn ends as a succeeded or failed extraction result, including when the patch file is missing. |

## State Transitions
<!-- audience: builder; mode: reference; length: tables only; diagram: required; examples: recommended; applicability: code-shaped features only -->

```mermaid
flowchart TD
  A[Agent ends] --> B[Scaffold clears the result location]
  B --> C[Scaffold writes the patch, when there is one]
  C --> D[Scaffold writes the worker result]
  D --> E[Container stops]
  K[Hard kill before the scaffold finishes] --> E
  E --> W{Wait timed out?}
  W -->|yes| TO[timeout, nothing retrieved]
  W -->|no| F[Hatchery retrieves]
  F --> G{Retrieval status}
  G -->|retrieved| M[Mapping by outcome]
  G -->|any other| RM[result_missing]
  M -->|patch_produced| X[Patch checks, then extraction]
  M -->|other outcomes| LF[agent_declined or worker_exit]
  X -->|patch check fails| ER[extraction_rejected]
```

| Transition | Trigger | Effect |
|------------|---------|--------|
| Running → result written | The agent process ends, or a graceful stop arrives while the agent runs | The scaffold clears the location, writes the patch if any, then the result. |
| Running → no result | Hard kill, out-of-memory kill, or a stop that ends the scaffold after the agent has ended | The scaffold wrote no result. The location is empty or partial, or holds only what the agent itself wrote there, which Hatchery reads as any untrusted result (spec FR-011). |
| Stopped → retrieved | Hatchery reads a valid, consistent result within bounds | Status `retrieved`. The outcome goes to the mapping. |
| Stopped → not retrieved | Absent, malformed, unknown version, oversized, not a regular file, or inconsistent | The matching status. Class `result_missing`, unless an earlier condition in the order above decided the class. |
| Retrieved → extraction | `outcome` is `patch_produced` and the patch passes size, digest and type checks | Feature 5 validation and recording proceed as today. |
| Retrieved → rejected patch | A patch check fails | Class `extraction_rejected` and a failed extraction result. |

## Identity & Uniqueness
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: recommended; applicability: code-shaped features only -->

| Entity | Identity | Uniqueness |
|--------|----------|------------|
| WorkerResult | The container it was read from. It carries no identifier of its own. | One fixed name at one fixed location per container. |
| WorkerPatch | The container it was read from. | One fixed name beside the result. |
| ResultRetrieval | `spawnId` | One per spawn. A spawn is retrieved once. |
| Saved copies | `spawnId` | One worker result or one retrieval diagnostic in the spawn's evidence. |

A worker result cannot be addressed after its container is removed. The saved copy in the spawn's evidence is then the only one.
