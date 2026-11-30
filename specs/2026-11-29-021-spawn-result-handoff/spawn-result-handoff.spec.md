# Feature Specification: Spawn Result Handoff

**Spec Folder**: `2026-11-29-021-spawn-result-handoff`\
**Branch**: `2026-11-29-021-spawn-result-handoff`\
**Created**: 2026-11-29\
**Status**: Draft\
**Input**: Feature description: replace the reading of a spawn worker's verdict and patch from its standard output with a typed result that the worker leaves at a designated location and Hatchery retrieves from the stopped container, as [RFC 2026-001](../../docs/rfcs/2026-001-march-orchestration-platform/march-orchestration-platform.rfc.md) specifies for Milestone 1\
**Source Feature Map**: [Feature 7](../../docs/rfcs/2026-001-march-orchestration-platform/01-spawn.features.md#feature-7-spawn-result-handoff) — Spawn Result Handoff

## Clarifications
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Session 2026-11-29

- Terms used in this spec. The **worker** is the agent CLI plus March's scaffold, the wrapper that prepares git and runs the agent inside the spawn container. The **worker result** is the typed record the scaffold writes when the agent ends. **Retrieval** is Hatchery copying the worker result out of the stopped container. **Extraction** keeps its Feature 5 meaning: validating the patch and recording the extraction result. The **transcript** is the container's standard output.
- The RFC already chose this design: output goes to a designated location in the sandbox and is taken from the stopped container. The live path reads standard output instead. This feature closes that gap, and the handoff uses no outbound call from the worker.
- [Critical Assumption] Hatchery supplies the scaffold when it creates the container, so the writer and the reader of a worker result always come from the same Hatchery build. The feature needs no fallback to the old output lines and no reading of both forms.
- [Critical Assumption] The scaffold writes the worker result as the same container user as the agent, so an agent can forge it. The security control is the trust requirement in FR-011: every field is untrusted, and no claim in the result lets a worker cause more than it can cause today.
- [Critical Assumption] Hatchery, the legate and Herald are upgraded together when the new launch-failure class ships. An older legate treats a class it cannot parse as an unclassified failure and keeps retrying. An older Herald rejects the escalation event that carries it.
- [Critical Assumption] The result location is defined by properties that hold under today's container settings and under the Feature 4 settings. Feature 4's read-only root and no-network settings are specified and not yet live, and this spec assumes neither. Feature 4 still has an open question about which paths stay writable under a read-only root. The properties here require its answer not to back the workspace or the result location with a memory filesystem.
- The move away from standard output happens in two steps. From User Story 1, Hatchery reads no verdict from the transcript. The patch marker line is still read until User Story 2 lands.
- Path safety gains one rule here: a patch that creates a symbolic link resolving outside the worktree is rejected. The other Feature 5 path rules do not change.
- `agent_declined` is derived only from the `no_changes` outcome. Every other launch-failure class keeps its current trigger and retry policy.
- The container's exit code keeps today's values and becomes evidence only. In-container telemetry and the legacy dispatch command still read it.
- Feature 5's extraction result and patch records keep their shape and are still written only when a worker produced a patch. Brood's teardown archive is unchanged.
- Feature 5's unbuilt User Story 2 slice is closed by supersession in the same change that adds this spec. Its envelope-parsing premise was retired by commit-based capture, and what remained of it is owned here.
- The bound on a patch's size at retrieval is 16 MiB, decided by the operator on 2026-11-29 (SD-001, resolved). It equals the buffer the transcript read uses today, so no patch the live path accepts today is newly rejected for its size.
- A patch that is not valid UTF-8 is rejected from User Story 2, decided by the operator on 2026-11-29 (FR-025). The extraction result stores the patch as text, and that text is what is applied. Today such a patch is decoded with a replacement character for each invalid byte, so it either fails to apply or applies content the worker did not write. This is the one case where User Story 2 rejects a patch the live path accepts today.
- Brood's bound on a stored patch rises from 1 MiB to the same 16 MiB, decided by the operator on 2026-11-29 (FR-024). The 1 MiB bound sits on Brood's registry API. The handoff reads the extraction result from Hatchery's own spawn record, which applies no size limit, and nothing on the live spawn path sends an extraction result to Brood today. So the old bound never blocked a spawn, and raising it changes no live spawn. It removes the mismatch for the first producer that sends one.
- No engraved decisions, invariants or principles exist at the user or repo level, and no project level is in play.

## Artifact Hierarchy
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

RFC → Milestone → Feature → User Story → Slice → Tasks

## User Scenarios & Testing *(mandatory)*
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: optional -->

### User Story 1: Classify the Worker Ending from a Typed Result (Priority: P1)

As an operator who relies on the legate, I want Hatchery to classify how a worker ended from a typed result the worker hands off, so that a decline is held until its inputs change and a real failure is retried, whatever text the worker printed.

**Why this priority** — On 2026-11-29 a forge worker declined on purpose and was re-dispatched in a loop, because its verdict was a sentence on a stream Hatchery did not read. The fix that shipped ("spawn: report a no-commit worker on stdout so Hatchery classifies agent_declined", PR #759) moved the sentence to the stream Hatchery reads. The verdict still shares a stream with untrusted agent output and an exit code with the agent, and every launch-failure decision depends on it.

**Independent Test** — Run the real scaffold in a container and Hatchery's real retrieval, once with a stand-in container runtime and once with a real one, for each ending: a decline, a committed change, an agent that exits 3, changes left uncommitted, a graceful stop, and a hard kill. Check the class, the retry policy and the spawn's trace for each.

**Acceptance Scenarios**

1. **Given** a forge worker that declines and leaves a clean tree, **When** its container stops, **Then** the worker result states `no_changes` and Hatchery reports `agent_declined` with retry `until_input_changes`, carrying the same evidence as today.
2. **Given** a worker that commits a change, **When** its container stops, **Then** the worker result states `patch_produced` with the diff's size and digest, Hatchery takes the patch from the transcript's marker line, and extraction proceeds as today. A missing or corrupt marker is reported as `extraction_rejected`, as today.
3. **Given** an agent that exits with code 3 of its own accord, **When** its container stops, **Then** the worker result states `agent_failed` with agent exit code 3 and Hatchery reports `worker_exit` with retry `auto`.
4. **Given** an agent that left changes the scaffold could not commit, **When** its container stops, **Then** the worker result states `uncommitted_changes` and Hatchery reports `worker_exit` with retry `auto`.
5. **Given** a worker that receives a graceful stop while the agent runs, **When** its container stops, **Then** the worker result states `agent_failed` with the stopped-by-signal flag set, Hatchery reports `worker_exit` unless the agent CLI reported a failure of its own first (scenario 8), and no patch is handed off.
6. **Given** a container killed before the scaffold finished, with nothing written to the result location by the agent and no failure reported by the agent CLI, **When** Hatchery retrieves the result, **Then** it finds none and reports `result_missing` with retry `auto` and reason `result_absent`, and the spawn's trace shows an errored span with that class.
7. **Given** a result that is malformed, of an unknown version, over the size bound, not a regular file, or self-contradictory, **When** Hatchery retrieves it, **Then** it reports `result_missing` with the matching reason and reads no more than the bound.
8. **Given** a transcript in which the agent CLI reports a failure of its own, such as an authentication failure or a rate limit, **When** a worker result also exists, **Then** the class that failure has today is reported, whatever the worker result states. This holds over every ending in scenarios 1 to 7, including a result that is absent or unusable.
9. **Given** a transcript that contains the old no-commit sentence on a line by itself and a worker result that states `agent_failed`, **When** Hatchery classifies the spawn, **Then** the class follows the worker result.
10. **Given** a wait that times out, **When** Hatchery handles the spawn, **Then** it reports `timeout` as it does today. A container runtime failure during retrieval, other than the result being absent, is reported as `docker_error`.

### User Story 2: Hand Off the Patch as a File (Priority: P1)

As an operator and security reviewer, I want the worker's patch to arrive as a file beside the worker result, so that nothing March applies is parsed out of text the agent controls and the transcript is only a transcript.

**Why this priority** — The patch is the one thing a spawn exists to deliver, and today it is an encoded line in the same stream as the agent's own output. Moving it completes the handoff the RFC describes and removes the last control data from the transcript.

**Independent Test** — Run a worker that commits a change through the real scaffold and the real retrieval on both runtimes. Check that the applied patch is byte-identical to the worker's diff, that the saved transcript holds no patch, and that each tampered or missing patch case is rejected. Send Brood one extraction result whose patch text is just under 16 MiB and full of newlines and quotes, and one whose patch text is just over 16 MiB, and check that the first is stored and returned and the second is refused.

**Acceptance Scenarios**

1. **Given** a worker result that states `patch_produced`, **When** Hatchery retrieves it, **Then** the patch file is read, matches the recorded size and digest, passes the existing path-safety checks, and is applied and recorded as an extraction result as today.
2. **Given** a consistent `patch_produced` result whose patch file is missing, empty, not a regular file, over the size bound, not valid UTF-8, or different in size or digest from the result, **When** Hatchery retrieves it, **Then** it reports `extraction_rejected`, records a failed extraction result naming the cause, and applies nothing.
3. **Given** a patch that creates a symbolic link whose target resolves outside the worktree, **When** Hatchery checks the patch, **Then** the patch is rejected like any other unsafe path.
4. **Given** a transcript that contains a line shaped like the old patch marker, **When** Hatchery handles the spawn, **Then** the line has no effect and no patch is taken from the transcript.
5. **Given** any spawn after this story, **When** its transcript is saved, **Then** the saved transcript contains no encoded copy of the patch.
6. **Given** a transcript in which the agent CLI reports an authentication failure, a rate limit or token usage, **When** Hatchery handles the spawn, **Then** each is detected as it is today.
7. **Given** an extraction result whose patch text is larger than 1 MiB and no larger than 16 MiB, **When** it is sent to Brood's registry in a request whose other content fits in 4 MiB, read back from the registry, or archived at teardown, **Then** Brood accepts, returns and archives it as it does a smaller one, whatever JSON escaping adds to the patch text in the request. A patch text over 16 MiB is refused, as one over 1 MiB is today.

### User Story 3: Keep the Worker Result with the Spawn Evidence (Priority: P2)

As an operator debugging a launch failure, I want the retrieved worker result kept with the spawn's other evidence, so that I can see what the worker reported without re-running it.

**Why this priority** — Classification works without it. It shortens diagnosis once the first two stories have moved the verdict and the patch out of the transcript, which is where an operator looks today.

**Independent Test** — Run one spawn per ending and one failed retrieval, then inspect the spawn's saved evidence and a parked container.

**Acceptance Scenarios**

1. **Given** a spawn whose result was retrieved, **When** the spawn ends, whatever the outcome, **Then** the worker result is saved with the spawn's evidence beside the transcript.
2. **Given** a spawn whose retrieval did not succeed, **When** the spawn ends, **Then** a bounded diagnostic stating the retrieval status and the container's exit code is saved in its place.
3. **Given** a failed spawn that is parked for diagnosis, **When** an operator inspects the parked container, **Then** the result location still holds what the worker wrote.
4. **Given** a spawn that Brood tears down, **When** the archive is written, **Then** it contains what it contains today and nothing is read from the container's result location.

### Edge Cases

- A stop arrives after the agent has ended and before the scaffold finishes. The scaffold either completes its result or leaves none, and a missing one is reported as `result_missing`.
- A wait timeout removes the container before anything can be retrieved. The class stays `timeout`, and no worker result is saved.
- An agent writes to the result location while it runs. The scaffold clears the location after the agent ends and writes the worker result last, so what Hatchery reads was written after the agent exited. A container killed before the scaffold clears the location still holds whatever the agent wrote there. Hatchery reads that as it reads any worker result, and the trust requirement bounds it (FR-011).
- A process the agent left running rewrites the patch after the scaffold wrote it. The size and digest check rejects the patch. A rewritten result is bounded by the trust requirement.
- The result location holds a symbolic link, a directory or a device. Retrieval reports it as not a regular file and never follows a link to a path on the host.
- A patch file sits beside a result whose outcome is not `patch_produced`. The result is self-contradictory and is reported as `result_missing`.
- A result states `patch_produced` with a non-zero agent exit code or the stopped-by-signal flag. The result is self-contradictory.
- A container created by an earlier Hatchery build, such as one parked before the upgrade, holds no worker result. It reads as `result_missing`, and its transcript is not consulted for a verdict.
- A legate or Herald older than Hatchery receives the new class. The legate keeps retrying the slice as an unclassified failure, and Herald rejects the escalation event. This is why the three are upgraded together.
- Hatchery restarts while a spawn runs. The job is lost as it is today and nothing is retrieved.
- A worker changes a file whose content is not valid UTF-8, so its patch is not valid UTF-8. From User Story 2 the patch is rejected with reason `patch_not_utf8` and nothing is applied. Until then it travels on the marker line and is decoded with replacement characters, as it is today.
- Brood is rolled back to a build from before this change while its registry holds a patch text over 1 MiB. The older build reads that row as having no extraction result, and the teardown archive carries its existing warning that the result is unavailable.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| US1 | Classify the Worker Ending from a Typed Result | — | specs/2026-11-29-021-spawn-result-handoff/01-classify-the-worker-ending-from-a-typed-result.tasks.md |
| US2 | Hand Off the Patch as a File | US1 | specs/2026-11-29-021-spawn-result-handoff/02-hand-off-the-patch-as-a-file.tasks.md |
| US3 | Keep the Worker Result with the Spawn Evidence | US1 | specs/2026-11-29-021-spawn-result-handoff/03-keep-the-worker-result-with-the-spawn-evidence.tasks.md |

## Requirements *(mandatory)*
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

### Functional Requirements

- **FR-001** (US1) — When the agent process ends, the worker writes one versioned worker result to a designated location in its container. The result states one outcome from a closed set (`patch_produced`, `no_changes`, `uncommitted_changes`, `agent_failed`), the agent's own exit code, whether the worker was stopped by a signal, and the scaffold's own base and head commits. Its shape is final from this story, including the patch's size and digest. Until User Story 2 the size and digest are recorded and not checked, and the patch bytes still come from the transcript's marker line.
- **FR-002** (US1) — The result location can be read from a stopped container, is not memory-backed, bind-mounted or on a named volume, and persists the same way the worker's workspace does. These properties hold under today's container settings and under Feature 4's. The Spawn contract records the path that is chosen.
- **FR-003** (US1) — Hatchery retrieves the worker result only after the container has stopped, only from the stopped container, and before the container is removed or parked. Retrieval needs no network attachment, and the handoff needs no outbound call from the worker. The opt-in in-container telemetry span is unchanged.
- **FR-004** (US1) — Hatchery treats every field of the worker result as untrusted. It bounds the size and nesting depth of the result and the time retrieval may take, rejects anything at the location that is not a regular file, never follows a link, and rejects an unknown version and a result whose fields contradict each other.
- **FR-005** (US1) — Hatchery derives the launch-failure class from the outcome through one mapping, which is the only place a class is derived from a worker result: `no_changes` gives `agent_declined` with retry `until_input_changes`, and `uncommitted_changes` and `agent_failed` give `worker_exit` with retry `auto`. Every other class keeps its current trigger and retry policy.
- **FR-006** (US1) — A worker result that is absent or unusable is reported as the new class `result_missing` with retry `auto`. It is never folded into `agent_declined`, `worker_exit` or `extraction_rejected`. Its reason is one of a fixed set: `result_absent`, `result_malformed`, `result_unsupported_version`, `result_oversized`, `result_not_regular_file`, `result_inconsistent`.
- **FR-007** (US1) — A failure the agent CLI reports in its own events in the transcript, such as an authentication failure, a rate limit or a failed turn, keeps the class it has today and takes precedence over the mapping. A wait timeout keeps `timeout`. A container runtime failure during retrieval, other than absence, is `docker_error`. The order is: wait timeout, then the agent CLI's own failure, then `docker_error`, then the mapping. Every class this spec states for a worker ending, in its scenarios, its edge cases, FR-006 and FR-008, is the class when no earlier condition in this order decided it.
- **FR-008** (US1) — A worker stopped gracefully while the agent runs writes a result that states `agent_failed` with the stopped-by-signal flag, and never hands off a patch. A worker killed before the scaffold finishes leaves no result from the scaffold and, when no earlier condition in FR-007's order decided the class, is reported as `result_missing`. The one exception is a result the agent itself wrote to the location before the kill, which is read as any untrusted result and bounded by FR-011.
- **FR-009** (US1) — The container's exit code keeps today's values. It is evidence only and never decides the class when a usable worker result exists.
- **FR-010** (US1) — From this story on, Hatchery reads no verdict from the transcript. Text in the transcript cannot change the class, apart from the agent CLI's own events named in FR-007 and, until User Story 2, the patch marker line. The worker may still print notes for a human reader, and none of them is a contract.
- **FR-011** (US1) — No claim in a worker result lets a worker cause anything it cannot cause today. A forged `no_changes` holds the slice as a forged decline does today, and a forged patch passes the same checks as an honest one. Size and digest are integrity checks, not trust controls.
- **FR-012** (US1) — `result_missing` joins the launch-failure vocabulary that Hatchery, the legate and Herald share, in the same change, with `auto` as its default retry policy. The three are upgraded together, because this feature cannot change how an older legate or Herald treats a class it does not know.
- **FR-013** (US1, US2) — Telemetry stays in step. The spawn's span carries the failure class, retry policy and failure stage as it does today, plus the outcome as a low-cardinality attribute. `result_missing` and a rejected patch each produce an errored span. Reasons come from the fixed sets in FR-006 and FR-016. The worker's entrypoint keeps the form that in-container telemetry wraps.
- **FR-014** (US2) — When the outcome is `patch_produced`, the patch is a file beside the worker result. Hatchery reads the patch from that file and checks its actual bytes against the size and digest in the result.
- **FR-015** (US2) — Hatchery enforces a bound of 16 MiB on the patch's actual size and never reads past it. The bound equals the buffer the transcript read uses today, so no patch the live path accepts today is newly rejected for its size.
- **FR-016** (US2) — A patch-side failure on a consistent result is reported as `extraction_rejected` and recorded as a failed extraction result, with a reason carried on both the launch failure and the extraction result, from a fixed set: `patch_missing`, `patch_empty`, `patch_not_regular_file`, `patch_oversized`, `patch_mismatch`, `patch_not_utf8`. Nothing is applied.
- **FR-017** (US2) — A patch that creates a symbolic link whose target resolves outside the worktree is rejected, along with the absolute-path and parent-directory cases rejected today.
- **FR-018** (US2) — The worker no longer prints the patch marker, and Hatchery reads no patch from the transcript. The saved transcript contains no encoded patch. The transcript is used as evidence and by the agent CLI event readers, and for nothing else.
- **FR-019** (US2) — Feature 5's extraction result and patch records keep their shape, gain only the reasons in FR-016, and are written only when the outcome is `patch_produced`.
- **FR-020** (US3) — For every spawn whose result was retrieved, Hatchery saves the worker result with the spawn's evidence. When retrieval did not succeed, it saves a bounded diagnostic with the retrieval status and the container's exit code. Retrieval copies and leaves the result location intact.
- **FR-021** (US3) — The feature adds no path to Brood's teardown archive. The archive keeps its current source, the extraction result held in the registry.
- **FR-022** (US1, US2) — The legacy `march spawn dispatch` command keeps its exit status and its echo of the transcript.
- **FR-023** (US1, US2) — The Spawn and Hatchery subsystem contracts change in the same change as the behavior they describe: the handoff payload, the exit-code statements, the error modes and the launch-failure class list. Brood's subsystem contract changes with FR-024, in the bound it states for the patch text.
- **FR-024** (US2) — Brood's bound on the patch text of an extraction result rises from 1 MiB to 16 MiB, the value in FR-015, measured in UTF-8 as it is today. The one bound applies wherever Brood's check is used: on a request that registers or updates a session, on a read of a stored row, at the teardown archive, and in every other reader that shares the check. The request body limit on the two routes that accept an extraction result, session registration and session update, is 100 MiB. JSON escaping can make a patch text up to six times larger in the request, which is 96 MiB at the bound, and 4 MiB is left for the result's other fields and the rest of the request. So a request is never refused for the size of a patch text within the bound. It is refused for its size only when everything else in it exceeds 4 MiB. Those other fields gain no bound of their own here. A patch text over the bound is refused as it is today. Nothing else in Brood changes.
- **FR-025** (US2) — A patch whose bytes are not valid UTF-8 is rejected with the reason `patch_not_utf8` (FR-016). The text an extraction result stores for an accepted patch is the patch file's bytes, unchanged, and that text is what is applied. So every patch that is applied is byte-identical to the worker's diff, and a patch that could only be stored changed is never applied.

### Key Entities

- **Worker result** — The typed, versioned record of how a worker ended, written by the scaffold and read by Hatchery.
- **Worker patch** — The patch file beside the worker result, present only when a patch was produced.
- **Result retrieval** — Hatchery's own record of what it found at the result location and when.
- **Outcome-to-class mapping** — The single table that turns an outcome or a retrieval status into a launch-failure class and retry policy.
- **Launch failure** — The existing structured failure the legate acts on. It gains the class `result_missing`.
- **Extraction result** — The existing Feature 5 record of a validated or rejected patch. Its shape does not change. Brood's bound on its patch text rises to 16 MiB.

## Assumptions
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- The scaffold survives a graceful stop long enough to write a worker result, as it does today when it forwards the signal to the agent and waits. Only a hard kill or an out-of-memory kill stops the scaffold from writing one.
- The base and head commits in a worker result are local to the container, because the scaffold creates its own base commit. Hatchery cannot compare them with a commit it knows, so they serve self-consistency checks and diagnosis only. They are never copied into a launch failure's evidence, whose base commit stays the host commit the worker's snapshot was taken from.
- Nothing outside March's own code reads the patch marker or the no-commit sentence, so removing them breaks no outside consumer.
- A spawn that reached container stop without a wait timeout still has its container when Hatchery retrieves, because removal and parking happen after retrieval.
- Feature 5's extraction result carries its failure reason as free text, so the reasons in FR-016 need no change to the shape of Brood's record.
- Brood's bound on a stored patch guards its registry against an oversized row and an oversized request. The new values still do both: 16 MiB for a row and 100 MiB for a request are fixed bounds, and Brood's API is published only on localhost and on the stack's own network.
- The stories can be tested against a real container runtime with the same disposable-runtime approach the decline fix used. A standing real-runtime test lane is separate work.
- [Critical Assumption] The stories of this spec are built by spawn workers that run on the path the feature changes. A story that merges broken, once deployed, turns every spawn into `result_missing`, including the spawn that would fix it. Rolling Hatchery back to the previous build restores the previous handoff.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

| ID | Title | Source Category | Impact | Confidence | Origin |
|----|-------|-----------------|--------|------------|--------|

### Resolved

#### SD-001 — Patch size bound at retrieval

**Question:** What is the bound on a patch's actual size at retrieval? The choice was between 1 MiB, which matches the limit Brood's registry applies to a stored patch, and a bound near today's effective ceiling of about 12 MiB, which is set by the transcript read buffer.

**Answer:** Resolved 2026-11-29 by the operator: 16 MiB. Larger patches must stay allowed. Patches over 1 MiB succeed on the live path today, and the lower bound would have newly rejected them. 16 MiB is the size of the transcript read buffer, so every patch that fits today still fits. FR-015 carries the value. The same day the operator decided that Brood's 1 MiB limit rises to the same value, so the two bounds no longer differ. FR-024 carries that change.

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- Deriving the result on the trusted side, with Hatchery working out the outcome and the patch from the stopped container's files itself.
- Changing the container's exit code values now that the verdict has its own channel.
- Making the legacy `march spawn dispatch` command retrieve and save the worker result.
- Giving Brood's teardown archive a record for endings that produce no extraction result.
- Sending the extraction result from Hatchery to Brood's registry. Nothing on the live spawn path sends one today, and this feature adds no such traffic.
- Delivering a change to a file that is not valid UTF-8 text. Its patch is rejected from User Story 2 (FR-025). Carrying such a patch byte for byte needs a patch record that is not text, which is a change to Feature 5's records and to Brood.
- Rolling out Feature 4's read-only root and no-network settings.
- A standing real-runtime Hatchery test lane, and saving the worker's standard error as its own artifact.
- One event schema across agent backends (issue #137, "Unify spawn output format across backends via transformer layer"), and any change to how the agent CLI's own failure and token-usage events are read.
- A network callback from the worker to Hatchery.
- Rewording the RFC's appendices, which already allow a designated file.

## Success Criteria *(mandatory)*
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Measurable Outcomes

- **SC-001** — A replay of the 2026-11-29 incident, a forge worker that declines, yields `agent_declined` with retry `until_input_changes` when no verdict text appears on any output stream, with the real scaffold in a real container.
- **SC-002** — Each worker ending in the mapping yields exactly one class. An agent's own exit code of 3 or 4 never yields `agent_declined`.
- **SC-003** — After User Story 2, no text an agent writes to its output changes the class or the applied patch, apart from the agent CLI's own failure events.
- **SC-004** — A spawn whose scaffold never finished, whose agent wrote no result of its own, and whose class no earlier condition in FR-007's order decided, is reported as `result_missing`, and telemetry tells it apart from a decline, a worker exit and a rejected patch.
- **SC-005** — After User Story 2, every applied patch is byte-identical to the worker's diff, and the saved transcript contains no patch. A patch that cannot be applied byte-identically is rejected and never applied changed.
- **SC-006** — For every spawn that reached container stop without a wait timeout, the spawn's evidence holds either the worker result or a retrieval diagnostic.
- **SC-007** — The Spawn and Hatchery contracts, Feature 4's handoff statement and Feature 5's records describe one handoff, and none states that a verdict or a patch is read from standard output.
- **SC-008** — After User Story 2, one bound of 16 MiB applies to a patch from retrieval to Brood's registry. Brood stores and returns a patch text of any size up to that bound, and no check on that path refuses a patch for its size below it.
