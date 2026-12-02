# Contracts: Restart-Safe Thread Fix Caps

**Source**: [Feature specification](restart-safe-thread-fix-caps.spec.md)

## Interfaces
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: recommended -->

| Boundary | Input | Output and compatibility |
|---|---|---|
| Legate fix delivery → Herald `POST /events` | Existing `slice.stage.changed` with `handledFeedback`. After successful inline delivery, include the [attribution](restart-safe-thread-fix-caps.data-model.md#entities). Automated review fixes and recorded operator resends use the ordinary review response origin. | Herald sequences accepted events. Validate the attribution when present and reject malformed attribution through the existing validation error path. Old inline and conversation payloads remain valid. |
| Legate all-clear transition → Herald fold | The existing all-clear stage transition with an explicit budget reset signal for its PR. | The fold applies the same reset as the live loop. Other transitions to the same stage do not imply a reset. |
| Herald fold → Legate rehydration and cap check | Ordered feedback, reset and PR lifecycle evidence or a saved fold with its event tail. | The active PR's per-thread `review_fix_rounds`. Missing count defaults to zero. Preserve the existing seen-comment sets and last-feedback dispatch context. |
| Existing Legate dispatch decisions | Projected budget and current PR feedback. | An automatic fix can include eligible threads below three rounds. Exhausted threads follow the existing exhaustion path. An explicit operator resend preserves its override behavior and consumes a round when recorded. |

## Failure Behavior
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| Condition | Contract |
|---|---|
| Delivery fails or the resend is rejected as stale | No attributed round is recorded. Keep the existing failure handling. |
| Delivery succeeds and append fails | Surface the recording failure through the existing error path. Any append retry reuses the same delivery identity and does not send the fix again. Cold replay reflects the events Herald accepted. |
| F1 review-round association is unavailable | Record the fix ordinal and origin with the review-round association unknown. The dispatch still counts. |
