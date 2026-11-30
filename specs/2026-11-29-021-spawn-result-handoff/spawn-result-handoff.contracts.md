# Contracts: Spawn Result Handoff
<!-- applicability: code-shaped features only -->

**Source RFC**: [RFC 2026-001](../../docs/rfcs/2026-001-march-orchestration-platform/march-orchestration-platform.rfc.md)\
**Source Feature Map**: [Feature 7](../../docs/rfcs/2026-001-march-orchestration-platform/01-spawn.features.md#feature-7-spawn-result-handoff)

## Interfaces
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required; applicability: code-shaped features only -->

### Worker result handoff

| Aspect | Contract |
|--------|----------|
| Purpose | The worker states how it ended, and hands off its patch, without using the transcript. |
| Provider | The scaffold, supplied by Hatchery when it creates the container. |
| Consumer | Hatchery's retrieval. |

Signature. The location's path is chosen when the feature is built and recorded in the Spawn subsystem contract. The two file names are fixed.

```text
<result location>/
  patch.diff     WorkerPatch. Written first. Only when the outcome is patch_produced. From User Story 2.
  result.json    WorkerResult. Written last.
```

```ts
interface WorkerResult {
  schemaVersion: 1;
  outcome: "patch_produced" | "no_changes" | "uncommitted_changes" | "agent_failed";
  agentExitCode: number;
  stoppedBySignal: boolean;
  scaffoldBaseCommit: string;
  scaffoldHeadCommit: string;
  patch?: { byteLength: number; sha256: string };
  diagnostic?: string;
}
```

| Rule | Contract |
|------|----------|
| Location properties | Readable from a stopped container. Not memory-backed, not a bind mount, not a named volume. Persists the same way the workspace does, so a later change to the container's filesystem settings keeps both writable together. |
| Write order | After the agent ends, the scaffold clears the location, writes the patch when there is one, then writes the result. A result the scaffold wrote means the scaffold finished. Presence alone proves nothing, because the agent can write to the location too (spec FR-011). |
| Graceful stop | A stop received while the agent runs still yields a result: `agent_failed` with `stoppedBySignal` true, and no patch. A stop received after the agent has ended may leave no result. |
| Entrypoint form | The entrypoint stays a shell command with one script argument, the form in-container telemetry wraps. |
| Transcript | The scaffold prints no patch marker from User Story 2. Any note it prints for a human reader is not a contract. |

| Error condition | What Hatchery sees |
|-----------------|--------------------|
| Hard kill or out-of-memory kill before the result is written | No result from the scaffold. Retrieval status `absent`, unless the agent itself wrote a result to the location before the kill. Hatchery reads that one as any untrusted result (spec FR-011). |
| The scaffold fails after writing the patch and before writing the result | A patch with no result. Retrieval status `absent`. |

### Result retrieval

| Aspect | Contract |
|--------|----------|
| Purpose | Copy the worker result, and the patch when one was produced, out of the stopped container and validate them. |
| Provider | Hatchery. |
| Consumers | Hatchery's classification, Feature 5 extraction, and the spawn's saved evidence. |

| Input | Contract |
|-------|----------|
| Container | Stopped. Retrieval runs after the wait returns and before the container is removed or parked. |
| Network | None needed. |
| Result size bound | 64 KiB. |
| Result nesting bound | Depth 4. A valid result has depth 2. |
| Time bound | 15 seconds for each file, the bound the transcript read uses today. |
| Patch size bound | 16 MiB, enforced on actual bytes (spec FR-015). |

| Output | Contract |
|--------|----------|
| ResultRetrieval | One per spawn, with one status from the closed set in the data model. |
| Host effect | Only bounded regular files reach the host. A link is never followed. Nothing in the container is changed or removed. |

| Error condition | Status or class |
|-----------------|-----------------|
| No result at the location | `absent` → `result_missing`, reason `result_absent` |
| Not valid JSON, a missing or wrongly typed field, an unknown outcome, or nesting over the bound | `malformed` → `result_missing`, reason `result_malformed` |
| `schemaVersion` is not `1` | `unsupported_version` → `result_missing`, reason `result_unsupported_version` |
| The result is larger than the bound | `oversized` → `result_missing`, reason `result_oversized`. Nothing past the bound is read. |
| The result's path is a link, a directory or a device | `not_regular_file` → `result_missing`, reason `result_not_regular_file` |
| The fields break a consistency rule, or a patch sits beside an outcome that is not `patch_produced` | `inconsistent` → `result_missing`, reason `result_inconsistent` |
| The container runtime fails for a reason other than absence | `docker_error` |
| The wait timed out and the container is gone | `timeout`. Retrieval is not attempted. |

### Outcome classification

| Aspect | Contract |
|--------|----------|
| Purpose | Turn a retrieval into the launch failure the legate acts on. |
| Provider | Hatchery, on the job's `error.failure`. |
| Consumers | The legate and Herald, through the shared launch-failure vocabulary. |

| Input | Output |
|-------|--------|
| `no_changes` | `{ class: "agent_declined", retry: "until_input_changes" }` with today's evidence: the bounded last agent message and the plan artifact hashes |
| `uncommitted_changes` | `{ class: "worker_exit", retry: "auto" }` |
| `agent_failed` | `{ class: "worker_exit", retry: "auto" }` |
| `patch_produced` | No failure. The spawn continues to extraction. |
| Status other than `retrieved` | `{ class: "result_missing", retry: "auto", reason: "result_<status>" }` |

| Rule | Contract |
|------|----------|
| Precedence | A failure the agent CLI reported in its own events in the transcript keeps the class it has today (`auth`, `rate_limit`, `timeout` or `worker_exit`) and wins over the table, whatever the outcome. The full order is: wait timeout, then the agent CLI's own failure, then `docker_error`, then the table. |
| Exit code | The container's exit code never decides the class when the status is `retrieved`. |
| Shared vocabulary | `result_missing` is added to the class list and the default retry policy in the same change, and the legate and Herald ship with it. |
| Unrecognized class | This feature does not change older readers. A legate that cannot parse a class treats the failure as unclassified and keeps retrying. A Herald that cannot parse it rejects the escalation event. |

```json
{ "class": "result_missing", "retry": "auto", "reason": "result_absent" }
```

### Patch handoff to extraction

| Aspect | Contract |
|--------|----------|
| Purpose | Give Feature 5 the patch it validates and records. |
| Provider | Hatchery's retrieval, from User Story 2. |
| Consumer | Feature 5 extraction and the steps after it. |

| Check | Failure reason | Result |
|-------|----------------|--------|
| The patch file exists | `patch_missing` | `extraction_rejected`, failed extraction result |
| The patch file is a regular file | `patch_not_regular_file` | `extraction_rejected`, failed extraction result |
| The patch is not empty | `patch_empty` | `extraction_rejected`, failed extraction result |
| The patch is within the size bound | `patch_oversized` | `extraction_rejected`, failed extraction result. Nothing past the bound is read. |
| Actual size and digest equal `patch.byteLength` and `patch.sha256` | `patch_mismatch` | `extraction_rejected`, failed extraction result |
| The patch's bytes are valid UTF-8 | `patch_not_utf8` | `extraction_rejected`, failed extraction result |
| The container runtime can copy the patch. A file that is absent counts as `patch_missing`, not as a runtime failure. | none | `docker_error`. No extraction result is written. |
| No path is absolute or leaves the worktree, and no symbolic link the patch creates resolves outside it | `patch_extraction_failed`, the reason an unsafe path has today | `extraction_rejected`, failed extraction result |

The extraction result keeps its shape. It is written only when the outcome is `patch_produced`. A decline or an agent failure writes none, as today. The text it stores for an accepted patch is the patch file's bytes, unchanged, and that text is what is applied (spec FR-025).

### Brood patch text bound

| Aspect | Contract |
|--------|----------|
| Purpose | Let Brood hold any patch the retrieval accepts, so one bound applies from the worker to the registry (spec FR-024). |
| Provider | Brood, from User Story 2. |
| Consumers | Any producer that sends an extraction result to Brood, the teardown archive, and every reader that shares Brood's check. |

| Aspect | Today | From User Story 2 |
|--------|-------|-------------------|
| Bound on `patch.patchText` | 1 MiB in UTF-8 | 16 MiB in UTF-8 |
| Request body limit on session registration and session update, the two routes that accept an extraction result | The server default of 1 MiB | 100 MiB. JSON escaping can make a patch text up to six times larger in the request, 96 MiB at the bound, and 4 MiB is left for the result's other fields and the rest of the request. A request is never refused for the size of a patch text within the bound. It is refused for its size only when everything else in it exceeds 4 MiB. Those other fields gain no bound of their own. |
| Where the bound applies | A request that registers or updates a session, a read of a stored row, the teardown archive | Unchanged |
| A patch text over the bound | The request is refused as an invalid extraction result. A stored row reads as having no extraction result. | Unchanged |
| Record shape, routes and archive sources | — | Unchanged |

Retrieval measures the patch file's bytes, and Brood measures the stored text in UTF-8. An accepted patch is valid UTF-8 and is stored unchanged (spec FR-025), so the two measures are equal and Brood can hold every patch the retrieval accepts. A patch that is not valid UTF-8 is rejected before an extraction result with a patch is written, so it never reaches Brood.

```json
{ "error": "invalid extractionResult." }
```

### Container exit code

| Value | Meaning | Status in this feature |
|-------|---------|------------------------|
| `0` | The scaffold finished and a patch was produced | Unchanged. Evidence only. |
| The agent's own code | The agent exited non-zero | Unchanged. Evidence only. |
| `3` | The scaffold found no commit and a clean tree, or the agent exited 3 | Unchanged. The worker result tells the two apart. |
| `4` | The scaffold found changes it could not commit, or the agent exited 4 | Unchanged. The worker result tells the two apart. |
| `143` | The worker was stopped gracefully | Unchanged. Evidence only. |

In-container telemetry and the legacy `march spawn dispatch` command keep reading the exit code.

### Transcript

| Reader | Reads | Status in this feature |
|--------|-------|------------------------|
| Agent CLI event readers | Authentication failure, rate limit, failed turn, token usage, last agent message | Unchanged. |
| Verdict classifier | The no-commit sentence | Removed in User Story 1. |
| Patch extractor | The patch marker line | Removed in User Story 2. |
| Operator | The saved transcript | Unchanged, without the encoded patch from User Story 2. |

## Events / Hooks
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required; applicability: code-shaped features only -->

| Signal | Trigger | Payload |
|--------|---------|---------|
| `march.spawn_outcome` on the `hatchery.spawn` span | Retrieval status is `retrieved` | One of the four outcomes. Absent otherwise. |
| `march.failure_class`, `march.retry_policy`, `march.failure_stage` on the `hatchery.spawn` span | Any failed spawn | As today: the class and retry policy that the classification contract selected. They are `result_missing` and `auto` when retrieval did not succeed and no earlier condition in the precedence order decided the class. The span is errored. |
| `march.failure_class` on the `hatchery.spawn` span | A patch check fails | `extraction_rejected`, at the patch-extraction failure stage as today. The span is errored. |
| `reason` label on `march_hatchery_dispatches_total` | A failed dispatch | Gains the six `result_*` reasons and the six `patch_*` reasons. The set is fixed. |
| Launch failure on the job and the slice's escalation event | A failed spawn | The class and retry from the classification contract. |

```text
hatchery.spawn  status=ERROR
  march.failure_class = result_missing
  march.retry_policy  = auto
  march.failure_stage = <unchanged>
```

Any dashboard panel that breaks spawns down by failure class gains `result_missing` in the same change.

## Integration Boundaries
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required; applicability: code-shaped features only -->

| Boundary | Direction | Contract | Failure mode |
|----------|-----------|----------|--------------|
| Scaffold ↔ result location | Worker writes | One result, and one patch when produced, written after the agent ends | No result is read as `result_missing`. |
| Hatchery ↔ stopped container | Hatchery reads | Bounded copy of regular files after the wait | Absence and bad content give `result_missing`. A runtime failure gives `docker_error`. |
| Hatchery ↔ legate and Herald | Hatchery reports | Launch failure with the shared class list | An older legate keeps retrying as an unclassified failure, and an older Herald rejects the escalation event. The three are upgraded together. |
| Feature 7 ↔ Feature 5 | Patch flows downstream | Retrieved patch bytes, then Feature 5 validation and recording | A failed check gives `extraction_rejected` and a failed extraction result. |
| Hatchery ↔ Brood | No new traffic | The archive keeps sourcing the extraction result from the registry. No archive path is added, which meets the lifecycle-teardown rule that a new output path must update the archive contract. Brood's bound on the patch text rises to 16 MiB (spec FR-024). | None added. A patch text over the bound is refused as today. |
| Hatchery ↔ telemetry | Hatchery emits | Attributes and reasons from fixed sets | A missing attribute is a defect in the same change. |
| Legacy dispatch command ↔ container | Command reads | Exit code and transcript, unchanged | Unchanged. |
| Feature 7 ↔ Feature 4 | Constraint on Feature 4 | Feature 4's open question about writable paths under a read-only root must not be answered by backing the workspace or the result location with a memory filesystem. | A result on a memory filesystem cannot be read after the container stops, and every spawn reads as `result_missing`. |

Feature 4's output-manipulation contract was written around a JSON envelope on standard output. It maps to this feature as follows.

| Feature 4 requirement | Met here by |
|-----------------------|-------------|
| 1. All spawn output is untrusted | Every field of the worker result and the patch is untrusted (spec FR-004, FR-011). |
| 2. Validate JSON structure with size and depth limits | The result's size, nesting and field checks in result retrieval. |
| 3. Patches touch only files in the worktree | Feature 5's path checks plus the symbolic-link rule (spec FR-017). |
| 4. Apply patches to the spawn's branch only | Unchanged. Owned by Features 5 and 6. |
| 5. Reject malformed JSON without crashing | Each retrieval status is a clean, classified outcome. |

Documents that change with the code, and documents that do not:

| Document | Change |
|----------|--------|
| `docs/subsystems/spawn/contract.md` | The handoff payload, the statement that the entrypoint reports its outcome on standard output, the exit-code statements, the result location's path, and the error-mode rows for output parsing and validation. |
| `docs/subsystems/hatchery/contract.md` | The launch-failure class list, the classification rule that names exit 3 and the no-commit sentence, and the unstated mapping for exit 4. |
| `docs/subsystems/brood/contract.md` | The bound it states for `patchText`, from 1 MiB to 16 MiB in UTF-8 (spec FR-024). Nothing else. |
| `specs/2026-05-12-004-spawn-sandbox-security/spawn-sandbox-security.contracts.md` | Its handoff sentence is corrected in the change that adds this spec. |
| `specs/2026-05-21-005-spawn-output-extraction/` | A dated clarification and the closing of its User Story 2 slice, in the change that adds this spec. |
