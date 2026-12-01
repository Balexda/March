# Contracts: Severity-Aware Finding Observation
<!-- applicability: code-shaped features only -->

## Interfaces
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

### Reviewer Severity Adapter

| Boundary | Contract |
|----------|----------|
| Input | Full opening comment body and opening actor identity and kind. |
| Output | The shared classification and severity fields in the [data model](severity-aware-finding-observation.data-model.md). |
| Routing | Reuse existing bot identity recognition, including CodeRabbit login variants. Apply a reviewer adapter only to its own bot's opening comments. |
| Fallback | Unmarked bots, unsupported bot reviewers, and unrecognised or ambiguous bot markers yield `unknown`. Human or unavailable actor evidence yields `unclassified` with severity absent. |
| Extension | Document how to register a reviewer adapter under [observation source](../../src/observe), map its original markers to the fixed taxonomy, and verify it with a recorded sample. Adapters share the event and reducer cases. |

```text
classifyOpeningComment(actor, fullBody) → finding classification and optional severity
```

### PR Observation

| Condition | Result |
|-----------|--------|
| PR detail read completes | Publish complete finding evidence with current state flags, including an empty thread array for a PR with zero threads. |
| A thread page is unavailable, out of bounds, inconsistent, or contains unusable thread identity or state | Mark the enrichment incomplete when evidence is available. Retain the existing observation failure behavior for unsuccessful PR detail reads. |
| Original commit or historical approval evidence is insufficient | Use the corresponding nullable origin fields. Preserve independently available evidence. |
| Parse execution fails | Record an errored span and surface the failure through the bounded observation path. |

## Events / Hooks
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

| Surface | Trigger | Contract |
|---------|---------|----------|
| `slice.pr.changed` | The existing Herald snapshot diff detects a changed PR payload, including finding-evidence changes. | Existing envelope with additive `pr.finding_evidence`. Keep `pr.unresolved_threads`, `pr.thread_count`, and `pr.needs_response_count` on their existing rules, including current sampling and handling of outdated unresolved threads. Older events with the field absent remain valid. |
| `herald.pr.severity_parse` (proposed) | Herald classifies the opening comments for a slice observation. | Child span on that slice's deterministic trace. Verify the trace ID and parent span ID in `otel-lgtm`. |

## Integration Boundaries
<!-- audience: builder; mode: reference; length: tables only; diagram: optional; examples: required -->

| Boundary | Direction | Contract |
|----------|-----------|----------|
| Forge PR detail → observer | Inbound | Read review-thread pages independently of resolution, full opening comments, origin commits, and review history using the existing repository-scoped observation access. Full bodies are transient and the existing excerpt limit still applies. |
| Observer → Herald event log | Outbound | Use the existing [PR snapshot diff](../../src/herald/observe/diff.ts) and [event union](../../src/herald/events.ts). Include the enrichment in snapshot equality and document it in the [Herald contract](../../docs/subsystems/herald/contract.md). |
| Evidence → Feature 2 | Outbound | The later ledger consumer reads the additive evidence, including resolved entries and incomplete coverage. Existing fix and landing inputs continue using the legacy view. |
| Herald → telemetry | Outbound | Use the [Herald trace helper](../../src/observability/herald-trace.ts) and document the new child span in the [observability guide](../../docs/Observability.md). |
