# Herald Contract

## Public Interface

<!-- BEGIN AUTOGEN -->
<!-- END AUTOGEN -->

The published `@balexda/march/modules/v0` authoring contract defines the producer
and destination observe facets that Herald is planned to call. Herald does not
load or invoke work modules yet. See the
[work module authoring reference](../legate/contract.md#work-module-authoring).

Herald observes each registered profile and appends changes to its event log.
The profile checkout's local GitHub `origin` identifies the repository before
Herald makes GitHub requests. Herald requests a repository-scoped Tessera
`app/read` entitlement for repository metadata, PR details, review data and the
open-PR cursor. Branch discovery matches same-repository heads regardless of who
opened the PR. Herald uses the Tessera app login and the legacy `[march-bot]`
reply prefix to distinguish March's replies from external feedback. It excludes
March's conversation comments and reviews from feedback, and an inline thread
whose latest reply is from March has no response due. The existing CodeRabbit
standing records `decision_is_bot: true` when the review list is complete and
GitHub identifies the decisive review's author as a bot.

PR snapshots in `slice.pr.changed` can include `finding_evidence` with
`complete` and `threads`. Threads are sorted by stable GitHub thread ID and
include `thread_id`, `reviewer`, `classification`, bot `severity`, `origin_sha`,
`raised_on_approved_head`, `resolved`, and `outdated`. The approval field
describes the latest decisive reviews on the original commit strictly before
the opening comment. Unknown origin fields are independently nullable.
A successful empty traversal has `complete: true` and an empty list. An
unavailable, incomplete, or inconsistent traversal has `complete: false` and
retains usable entries. Historical events and unsuccessful detail reads can
omit the field. Evidence changes alone can emit the event.
`unresolved_threads`, `thread_count`, and `needs_response_count` continue to
use the first 100 threads and first 50 comments per thread, with outdated
unresolved threads included in the same response calculation.

PR snapshots in `slice.pr.changed` include a `reviews` array with one entry
per reviewer identity. A human and a bot with matching normalized logins have
separate entries. Each entry includes `login` (lowercase with the
`[bot]` suffix removed), `author_kind` (`human` or `bot`), `state`
(`APPROVED`, `CHANGES_REQUESTED`, `DISMISSED` or `COMMENTED`),
`commit_sha` (string or null) and `submitted_at` (ISO-8601). A comment
cannot supersede an approval, a request for changes or a dismissal.
Herald classifies authors from GitHub's actor type and login without consulting
the verb's allowlist. The Tessera app and the login configured by
`MARCH_SELF_BOT_LOGIN` are excluded. The existing aggregate counts and
CodeRabbit standing are still recorded. The PR snapshot includes `is_draft` and
GitHub timestamps of raw CodeRabbit reviews and sampled March triggers, grouped
by head. `copilot_review_times` carries the latest verified Copilot review timestamp per head for request eligibility and pacing. `reviews_complete: false` marks partial evidence from an unfinished
review page walk. The snapshot also carries `needs_steering`, true when the PR has the
`march:needs-steering` label. It is read from the same `gh pr view` call, and a
label change bumps `updatedAt`, so the change cursor sees it. Herald refreshes
older snapshots that lack review verdicts, draft status or `needs_steering` on
the next observation.

A PR snapshot can also carry `review_history` with all attributable decisive
verdicts from the paged review read after the same March self-review exclusions.
Each entry has the reviewer identity, a lowercase `commit_sha` or null,
`state` (`APPROVED`, `CHANGES_REQUESTED` or `DISMISSED`), and
`submitted_at` with GitHub's numeric `review_id` as the equal-time tie-break.
A history-only change can emit a `slice.pr.changed` event. On emission Herald
records the repository as `review_repository` (lowercase owner/name), the
slice verb's effective bot allowlist as `review_bot_approvers`, and the March
logins the observer excluded as `review_excluded_logins`. Replay uses the
recorded allowlist and exclusions, never the replay environment, and the fold
drops any verdict by an excluded login. Herald's observer is the only writer
of `slice.pr.changed`: `POST /events` refuses it with HTTP 403. An operator
correction through `POST /admin/events` with malformed history or round
metadata gets HTTP 422. Legacy snapshots can omit these fields.

`GET /state` exposes the optional `prReviewRounds` map in current and
historical folds. With `?all=1`, each profile has its own map under
`byProfile`. The map key is `JSON.stringify([lowercaseOwnerAndName, prNumber])`.
Only a successful, concrete observation with `reviews_complete: true`, valid
history and the recorded repository, allowlist and exclusions advances the
projection.
Legacy, skipped, failed and incomplete reads preserve existing evidence.
A decisive review missing identity or ordering data leaves the history absent
while the existing landing evidence keeps its own completeness signal.
A verdict without a head cannot identify a round. The latest decisive verdict
per reviewer identity and head wins, and a dismissal can update the same
review ID. Merging or closing a PR preserves its projection.

Each complete observation applies its recorded allowlist to the accumulated
verdicts. Humans and allowlisted bots that passed the March self-review
exclusions are eligible. A later allowlist can change the current counts
while the historical peak is retained.

- `reviewRounds` counts eligible reviewer and head pairs with a decisive verdict.
- `changeRequestRounds` counts those pairs whose latest verdict requests changes.
- `peakChangeRequestRounds` is the largest `changeRequestRounds` value after
  a complete observation. Herald applies the whole observation before updating
  the peak.

The `getPrReviewRoundCounts` accessor defaults all three counts to zero
before eligible evidence. Saved folds carry
the effective verdicts and counts so replay can resume without contacting
GitHub or resolving live profile policy. See the
[March vision](../../vision.md) and [operating philosophy](../../operating-philosophy.md).

A Legate `slice.stage.changed` event may include `handledFeedback` with a
`kind` of `inline` or `conversation` and an array of string `commentIds`.
An optional string `dispatchKey` names the fix dispatch that handled them, and
an optional string `headSha` records the PR head it was sent against. The fold
accumulates the IDs per slice and kind, and keeps the latest dispatch (kind,
key, event time and head SHA), for Legate to restore on restart.

Delivered inline feedback may also carry `handledFeedback.threadFix` with
`pr: { repository, number }`, `deliveryId`, `origin` (`ordinary-review-response`
or `policy-sweep`), and a nonempty list of distinct `threads`. Each thread
has a `threadId`, a positive fix-round `ordinal` and, when the source review
establishes it, `reviewRound: { reviewer, reviewedHead }`. A stage transition
without handled feedback can carry `threadFixReset: { repository, number }` for
an all-clear. Legate sends it on the `pr-open` transition, and on a retry at the
slice's current stage.
Malformed payloads are rejected by `POST /events`.

The profile fold exposes the active slice's `threadFixBudget` (PR identity
and per-thread counts). Each distinct delivery for the active PR adds one
round per thread. All-clear and PR replacement empty the budget. The saved
fold keeps delivery identities across resets and replacements so duplicates
cannot restore spent rounds. Legacy feedback still restores comment IDs and
dispatch context and contributes zero rounds.

A `slice.dispatched` transition can carry an `attemptId` and an absolute
`stewardDeadline` in ISO UTC format with milliseconds. The fold retains both
for restart recovery. Legate records a successful Brood handoff through a matching
`slice.stage.changed` transition with the attempt, spawn, branch, session, and
worktree identifiers. Replay ignores a handoff for a superseded attempt.
Each applied `slice.stage.changed` to `implementing` sets the slice's
`implementingAt` to the event's time. Other stage changes leave it. A
`slice.dispatched` that starts a new attempt (its `attemptId` differs from the
slice's, or it carries none) and a `slice.recovery.dispatched` clear it. Legate
restores its stranded-Steward clock from it after a restart.
Legate appends `slice.integration.failed` with the
`sliceId`, `attemptId` and typed failure `outcome` after Brood returns a
durable failure or fences an attempt without an outcome. When the attempt
matches the current dispatch, the fold stores `integrationFailure`
and moves the slice to `escalated` with reason `hatchery_dispatch_failed`.
The failure has a null spawn ID when no spawn was linked or reported.
`POST /events` validates the outcome with Brood's parser, so its
`failureReason` is one of Brood's stable reasons, `spawn_failed` included.

A Steward skill reports typed results with `march steward report` (see the
[Steward contract](../steward/contract.md#march-steward-report)). Herald
validates each, appends it and folds it onto the slice. Legate acts on the
fold.

| Route | Body | Event | Fold field |
|-------|------|-------|------------|
| `POST /steward-report/review` | `profile`, `sliceId`, optional `attemptId`, `verdict` (`passed`, `unavailable`, `failed` or `steering`), optional `summary` (at most 2000 characters; required for `failed`), optional `questions` (at most 10 strings of at most 600 characters; at least one for `steering`) | `slice.steward.review` | `stewardReview`: `verdict`, `summary`, `questions`, `at` |
| `POST /steward-report/published` | `profile`, `sliceId`, optional `attemptId`, `prNumber`, `url` (`https://github.com/<owner>/<repo>/pull/<number>`, matching `prNumber`), `headSha` (40 hex characters), `headBranch`, optional `baseBranch`, optional `draft`, optional `needsSteering` (the pull request carries the `march:needs-steering` label) | `slice.steward.published` | `stewardPublished`: `prNumber`, `url`, `headSha` (lowercase), `headBranch`, `baseBranch`, `draft`, `steeringHeld`, `at` |

`at` is the event's time. Both routes return 201 with the stored event. They
return 400 for an invalid body, 404 when the profile's fold has no such slice,
and 409 when the slice was recovered; nothing is appended in those cases.
Neither route requires a token, like `POST /steward-report`.

`attemptId` binds a result to the dispatch that launched the reporting Steward.
It is 1 to 128 letters, digits, underscores or hyphens, read by `march steward
report` from the session record Castra wrote at launch, and stored on the
event. When the result carries one, the slice's fold has one, and they differ,
both routes return 409 and append nothing: the slice was dispatched again and
the Steward was superseded. The error says so and tells the Steward to stop. A
result with no `attemptId` (a session record written before it was carried) is
accepted, and so is any result for a slice whose fold has no `attemptId`. On
replay the fold applies the same rule and ignores a superseded result.

A `slice.recovery.dispatched` replaces the dispatch before the new attempt is
recorded, and the old `attemptId` stays in the fold until the
`slice.dispatched` that follows. Over that gap the fold marks the slice
`awaitingDispatch`, and both routes return the same 409 for every result,
with or without an `attemptId`: whoever reports then was launched by the
dispatch that recovery replaced. The next `slice.dispatched`, a
`slice.steward.attached` or a `steward.relaunched` clears the mark. The fold ignores such a result on
replay too.

Recovery only re-dispatches an escalated slice. A `slice.recovery.dispatched`
that finds the slice no longer escalated, with a job recorded, arrived after the
`slice.dispatched` it announced, and the fold ignores it (#774): applying it
would leave `awaitingDispatch` set for good. The Legate also sends each
profile's transition events one at a time, in the order the loop emits them, so
Herald sequences them in that order.

`POST /steward-report/published` returns 409, and appends nothing, when the
pull request's address is not in the profile's repository: the `origin` remote
of the registered profile's checkout (`src/shared/github-remote.ts`, the rule
observation uses), compared without regard to case. A pull request is its
owner, repository and number, and discovery reads the reported number in the
profile's repository only. The check is skipped when that repository cannot
be resolved (an unregistered profile, or a checkout with no GitHub `origin`).
The lookup is the route's only wait. The slice is read again after it, so a
recovery that lands during the lookup refuses the result like any other.

`POST /steward-report/published` also returns 409, and appends nothing, when
`headBranch` is not one of the slice's own branches: the fold's `branch` for
the slice or its `feature/` twin (`x` and `feature/x`), as pull request
discovery matches them. The check is skipped when the fold has no branch for
the slice.

A `steering` verdict means the pull request must not merge until a human
answers, and the hold is a draft that carries the `march:needs-steering`
label. When the slice's `stewardReview.verdict` is `steering`,
`POST /steward-report/published` returns 409 unless `draft` and
`needsSteering` are both `true`. The error tells the Steward to convert the
pull request to a draft, add the label and report again. Nothing is appended.
An accepted report stores `steeringHeld: true`. Once the fold holds
`stewardPublished.steeringHeld` for a pull request, later reports for that
same pull request (the same `prNumber` and the same address, compared without
regard to case) are accepted whatever it carries, and
keep `steeringHeld: true`: the label alone decides the hold from then on, so a
report after the human answered and the label came off is not refused. A
report for any other pull request must show the hold itself. For any other
verdict, or none, the event has no `steeringHeld`. `needsSteering` is never
stored.

A new `slice.steward.review` clears `stewardPublished.steeringHeld`, whatever
its verdict: a new verdict is a new decision, and a hold confirmed for an
earlier one does not cover it. After a second `steering` verdict the published
report is refused again until the pull request is a labelled draft.

`POST /events` refuses `slice.steward.review` and `slice.steward.published`
with 403, and the error names the report route and `POST /admin/events`. The
generic append cannot check a result against the slice, and these results
decide what Legate does next. `POST /admin/events` accepts both under the same
payload rules and stores the same trimmed and lowercased form. There the event
carries `steeringHeld` itself (an optional boolean), and the route's attempt,
branch and steering checks do not run; the fold still ignores an event whose
`attemptId` is not the slice's. With the admin token set, an operator can
append a corrective `slice.steward.review` through `POST /admin/events`, for
example a `passed` verdict that releases a slice held for a failed review.
`slice.steward.report` is still written only by `POST /steward-report`.

On replay the fold ignores either event for a slice it does not hold or has
tombstoned, so a report never creates a slice. A later result replaces the
earlier one. A `steward.relaunched` keeps both fields, because they describe
the work and not the session. A `slice.dispatched` that starts a new attempt
(its `attemptId` differs from the slice's, or it carries none) and a
`slice.recovery.dispatched` clear both; a `slice.dispatched` that repeats the
slice's current `attemptId` keeps them.

Each accepted result from a `/steward-report/*` route adds one to
`march.herald.steward_results`, labelled `kind` (`review` or `published`),
`outcome` (the verdict, or `published`) and `profile`, and emits a
`herald.steward.review` or `herald.steward.published` span on the slice's
trace. The review span is errored for a `failed` verdict. A refused result
counts with `outcome` `refused` under its `kind` and emits an errored span of
the same name that carries `march.steward.refusal`: `superseded_attempt` or
`recovered_slice` (either route), `foreign_repository`, `foreign_branch` or
`steering_not_held` (published only; the last also carries
`march.steward.verdict` `steering`). A result refused with 400 or 404, or on
`POST /events`, is not counted. Every series of a registered profile (each
verdict, `published`, and `refused` under both kinds) is published at 0 on the
first observe tick that lists the profile, so `increase()` sees its first
result.

A `slice.escalated` transition may carry a `failure` (the Hatchery launch-failure
`{ class, retry, reason, evidence? }`, see the Hatchery contract). `POST /events`
rejects an unknown class or retry policy and stores only the bounded evidence
fields. The fold keeps it as the slice's `escalationFailure`. An escalation with a
reason but no failure clears it, as do a fresh `slice.dispatched`, a
`slice.recovery.requested`, and a `slice.stage.changed` to any stage other than
`escalated`. Events without `failure` fold as before.
It may also carry `retryAt`, the ISO time of the legate's next automatic
re-dispatch; `POST /events` rejects a value that is not a timestamp. The fold
keeps it as `escalationRetryAt` and clears it with `escalationFailure`; an
escalation without `retryAt` clears it too.
A new attempt clears the prior fallback. When `MARCH_LEGATE_OPERATOR_TOKEN`
is set, this failure transition requires the bearer token.

`GET /state/integration/:sliceId?profile=<profile>` returns
`{ outcome: PrIntegrationResult | null }` for the slice's current attempt.
The profile defaults to Herald's default profile. Herald reads the outcome
through Brood's attempt lookup and returns it when present. Once Brood
confirms that no outcome exists, Herald uses the folded failure, if any.
A `null` outcome means there is no terminal result. When the Brood read
fails, Herald returns `503`. The `HeraldClient.integrationOutcome` method
exposes this read to consumers. Historical `/state?at=` reads use the event
log and snapshots.

Herald synchronizes every active profile's default branch before each
observation (#601; there is no switch, and removing the profile is how to stop
it). Herald fetches and pulls over HTTPS with the same repository entitlement
and requires a fast-forward.

Each sync produces a checkout status (#592): `ok`, `defaultBranch`, local
`head`, `originHead` (`refs/remotes/origin/<default>`), `behind` and `ahead`
(commits between them after the fetch), an `error` on failure, and `at`. On a
failed sync the position fields are the last-known local values from a no-fetch
read, or null. Herald appends `repo.sync.changed { sync }` only when `ok`,
`defaultBranch`, `head`, `originHead`, `behind` or `ahead` differ from the
fold, so a steady checkout adds no events; the fold keeps it as
`SystemState.repoSync`, and Legate serves it as `checkout` on `/queue` and
`/status`. Herald's `GET /status` adds `by_profile[p].sync`: the folded status
plus in-memory `last_fetch_at` (last attempt) and `last_success_at`, which reset
when Herald restarts.

Herald's `GET /healthz` returns `{ status: "ok", build }` and `GET /status` includes `build` with `service: "herald"` and `started_at` set when the module loads. All successful `/healthz` and `/status` responses also carry a `build` object (C-BUILD): `service`, `version` (package version) and `started_at` (RFC3339 UTC, seconds) are always strings; `describe`, `commit` and `built_at` come from the image env `MARCH_GIT_DESCRIBE`/`MARCH_GIT_SHA`/`MARCH_BUILD_TIME` (set at build time by `scripts/build-args.sh`) and are `null`, never `""`, when unset or empty. `commit` is a lowercase 40-hex SHA and `built_at` an RFC3339 UTC (`Z`) timestamp with in-range fields (no leap second); a value that doesn't match is reported as `null`. `describe` is passed through as a free-form string (normally `git describe --tags --long --dirty --always` output). `buildInfo` in `src/shared/build-info.ts` builds it.

Herald reads these settings:

| Variable | Meaning |
|----------|---------|
| `MARCH_TESSERA_URL` | Tessera base URL. |
| `MARCH_BROOD_URL` | Brood base URL for attempt lookups. Compose defaults to `http://brood:9748`. |
| `MARCH_TESSERA_CLIENT_KEY_FILE` | File holding Herald's own Tessera client key (takes precedence over `MARCH_TESSERA_CLIENT_KEY`). The compose file defaults it to `~/.march/tessera/keys/herald.key`, which `march tessera provision` writes; `MARCH_HERALD_TESSERA_CLIENT_KEY_FILE` overrides the path. Compose forwards no `GH_TOKEN`/`GITHUB_TOKEN` and sets no fallback. |

### Profile merge policy

`POST /profiles` validates the optional `mergePolicy` before replacing the saved
policy. `GET /profiles/:profile` returns the normalized policy. The existing
`defaults` and `byTaskType` requirement objects accept `botApprovers`, a list of
1–10 logins stored in lowercase with the `[bot]` suffix removed. Herald rejects
the login configured by `MARCH_SELF_BOT_LOGIN`, which defaults to `march-bot`.
An invalid write leaves the saved policy intact. An invalid stored policy
falls back to Legate's built-in table.

A `POST /profiles` that changes the saved policy (compared without regard to
key order) appends `profile.merge_policy.changed` with the `previous` and new
`mergePolicy` (null when unset) under that profile. A plain re-registration
that omits or repeats the policy appends nothing. The optional
`attribution: {operator?, note?}` on the request is stamped on that event. The
reducer ignores the event: the registry remains the policy's source of truth.

`reviewRequests.byTaskType.<verb>.reviewers` accepts CodeRabbit (mode
`comment-trigger` by default or `auto`) and Copilot (no mode). An empty list
disables requests for the verb. The existing `dependencyUpdates` and
`codeRabbit` settings remain part of the wire format.

Use `march profile merge-policy show <profile> [--json]` to inspect effective
values and their provenance. Pass `--task-type <verb>` to
`march profile merge-policy set <profile>` with `--bot-approver` or
`--no-bot-approver` to edit bot logins. Use `--review-request` or
`--no-review-request` to edit reviewers.

Each `mergePolicy.byTaskType.<verb>` row accepts an optional positive integer
`maxChangeRequestRounds`. Herald rejects numeric strings, fractional or
non-positive values, and the field under `defaults`. Built-in and legacy rows
have no cap unless configured for that verb.

Use `march profile merge-policy set <profile> --task-type <verb>
--max-change-request-rounds <count>` to set a cap, or use
`--clear-max-change-request-rounds` with `--task-type <verb>` to remove it.
These edits preserve other settings and reject combinations with each other,
`--json`, or `--clear`. Both policy views show the effective cap for each verb. A row
enrolls a custom verb in the profile `defaults` and its reviewer requests, so
when a cap creates a custom verb's first row, the command also writes the
fail-closed `approval`, `changesRequested` and `botApproval` values the verb
already had. Setting the cap then relaxes nothing.

## Invariants

- Each GitHub CLI invocation receives an isolated, initially empty
  configuration directory and a child-only credential. The credential never
  appears in command arguments or the parent environment.
- Git network operations disable credential helpers, SSH, hooks, redirects and
  interactive prompts. They pin TLS verification and the system trust anchors,
  so checkout-local configuration cannot weaken the credentialed request.
- An identically named fork branch never becomes a slice's PR.
- A confirmed GitHub 401 allows one request with a refreshed credential.

This follows the [March vision](../../vision.md) and
[operating philosophy](../../operating-philosophy.md).

## Error Modes

- A typed Tessera failure records an errored span and ends that profile's tick
  before any observation events are appended. Herald continues with the next
  profile.
- A missing or non-GitHub `origin` fails the profile's GitHub reads with the
  typed `github_repo_unavailable` error. A rewritten effective remote URL fails
  with `github_remote_rewritten`, and a missing system CA bundle fails with
  `github_tls_unavailable`. All three fail before any credential is sent.
- A sync failure that is not a Tessera failure is logged, and the tick observes
  the local checkout.

## PR review cap projection

`POST /events` accepts `slice.escalated` with reason `review-rounds-exhausted` and `reviewCapPr: {repository, prNumber}`. It returns 409 if the target differs from the active open PR, a hold already exists, or the peak has already been acknowledged. A successful append creates the hold at the event's sequence.

The operator event `slice.review-cap.acknowledged` carries `sliceId`, `repository`, `prNumber`, `escalationSeq`, and operator attribution. Herald checks the operator bearer when configured and checks the active PR and outstanding sequence in the same synchronous operation as the append. A stale or duplicate acknowledgment returns 409. The reducer records the peak at the acknowledgment's stream position. The break-glass append route directs acknowledgments through `POST /events` so they receive the same target validation.

The `GET /state` projection includes per-slice `reviewCaps`, keyed by repository and PR number. Each entry holds `escalationSeq` while the hold is outstanding and `acknowledgedPeak` once an acknowledgment exists. Head changes use the same entry. A replacement PR uses its own entry. Stage changes and recovery preserve this history, including through snapshot replay. Legacy state without an entry starts without an acknowledgment.

## Operator attribution

When `MARCH_LEGATE_OPERATOR_TOKEN` is set on Herald (the same value Legate
uses), `POST /events` requires `Authorization: Bearer <token>` (constant-time
compare, read per request) for the event types that ask Legate to act:
`slice.merge.requested`, `slice.relaunch.requested`, `slice.requeue.requested`,
`slice.recovery.requested`, `slice.review-cap.acknowledged`, `dispatch.paused`, `dispatch.resumed` and
`legate.tick.requested`. Without it they return 401. Merge-now skips the review
and CI gates, so a caller that can reach Herald must not be able to bypass
Legate's operator gate by writing the request directly. Every other event type
stays open, and so do these when the token is unset. Legate's Herald client sends
the bearer on every append.

`POST /events` accepts an optional `attribution: {operator?, note?}` object
(operator at most 128 characters, note at most 1000) on any event (#593).
Herald strips it from the payload and stamps `operator`/`note` on the event
envelope without the `admin` flag. The fields come back on `GET /events` and
are absent on the loop's own events. The request is nested so a client can send
it beside an event-body field of the same name. The stored payload keeps the body
field, but the returned event is flat, so an envelope `operator` replaces a body
`operator` there. This affects only `slice.requeue.requested`, whose body
`operator` (from #605) predates attribution: its folded
`requeueRequested.operator` is therefore the envelope value whenever attribution
is present. Legate fills both from the same operator input. The reducer reads no
other attribution field. Legate uses attribution for every operator lever it
relays.

The operator levers add these event types:

| Event | Fold effect |
|-------|-------------|
| `slice.merge.requested {sliceId, prNumber, reason?}` | Sets the slice's `mergeRequested`. A `merged` stage change or a `merge` refusal clears it. |
| `slice.relaunch.requested {sliceId, reason?}` | Sets `relaunchRequested`. A `steward.relaunched` whose `requestSeq` is at or after the request's `seq`, or a `relaunch` refusal, clears it. An automatic relaunch (`steward.relaunched` without `requestSeq`) leaves it pending. |
| `slice.operator.refused {sliceId, action, reason, requestSeq?}` | `action` is `merge` or `relaunch`. With `requestSeq`, clears that lever's pending request only if its `seq` is at most `requestSeq`, so a newer request filed while the refused attempt ran stays pending. Without `requestSeq` (legacy events) it clears the pending request unconditionally. |
| `dispatch.paused {reason?}` / `dispatch.resumed {reason?}` | Sets or clears the profile's `dispatchPaused` (`seq`, `ts`, `reason`). |
| `legate.tick.requested {reason?}` | None (history only). |

`slice.requeue.requested` (#588) also accepts an optional `expectDiscard:
{branch, headSha}` (launch-failure recovery step 3): the discard set the operator
confirmed, a non-empty branch of at most 256 characters and a 7–64 character hex
commit SHA or `null` ("nothing to lose"); any other shape or extra key is
rejected. The fold copies it onto the pending `requeueRequested`. Legate refuses
the requeue (`slice.requeue.refused`) when the branch's unpushed head no longer
matches it.

## Dispatch action key

`POST /events` accepts optional `command` (non-empty string), `arguments` (array
of strings) and `artifactPath` (non-empty string) on Legate's `slice.dispatched`
and `slice.recovery.dispatched` transitions, and rejects them when mistyped. The
fold stores each field on the slice when present. An event without them leaves a
known key alone, and a rung-3 `slice.recovery.requested` drops it with the rest
of the slice. Legate restores the key on a cold start to match sibling plan rows
exactly (#653).

## Review request intents

`POST /events` accepts Legate's `review.requested` transition with a profile,
slice ID, positive PR number, reviewer (`coderabbit` or `copilot`), 40-hex
`headSha`, UTC `at`, and a reason (`initial`, `stale_approval`,
`stale_changes_requested`, or `timeout_retry`). Each append folds into the owning
profile's `reviewRequests` history returned by `GET /state`. Repeated attempts
remain separate records. Legate uses `GET /state?all=1` and the global event
stream to recover the UTC daily budget across profiles.

## Reviewer back-off

`POST /events` accepts Legate's `review.backoff` transition with a profile,
reviewer (`coderabbit` or `copilot`), UTC deadline `until`, nonnegative integer
`attempts`, and cause `http_429`, `rate_limited_comment`, `paused_comment`,
`post_failed`, or `reset`. Only a reset has zero attempts. Optional `signalAt`
(UTC) and `noticeId` preserve the observation time and notice identity for replay.
The profile identifies the observer. The cross-profile projection
(`GET /state?all=1`) keeps the latest event by stream sequence per reviewer
in `reviewBackoffs`, processed notice IDs in `reviewNoticeIds`, the latest
reset signal time per reviewer in `reviewResetBoundaries` (a reset's `signalAt`,
or the optional `resetObservedAt` that Legate adds when it repeats an active
throttle to record a fresh review that arrived too late to clear it), and the latest
intent per reviewer in `latestReviewRequests`. A later throttle record does not
clear the reset boundary. Legate ignores notices created at or before it. A log without back-off events
has no active reviewer back-off.

## Review state projection

`GET /state` adds `slices[<sliceId>].reviewState` for every slice with a
tracked PR, including the per-profile and `?all=1` views. The field is derived
from the slice verb and its owning profile's registered merge policy, the
observed PR, the profile's request history, and the account-wide reviewer
back-off. It is a read projection field and is never recorded in an event or
stored in a PR snapshot.

In precedence order, the values are `changes_requested`, `approved_by_bot`,
`rate_limited`, `in_progress`, `requested`, and `none`. A PR without a head
SHA reports `none`. A legacy snapshot without per-review verdicts reports
`changes_requested` from its blocker count or verified CodeRabbit blocker, and
never reports a bot approval. `MARCH_REVIEW_WAIT_MINUTES` sets the request and progress
window and defaults to 30 minutes. The latest projection uses the current
clock. A projection at `?at=<seq>` uses only the event history through that
sequence and evaluates deadlines at the resulting fold's timestamp, using
the currently registered policy.

`march herald state` keeps its summary line and adds a table with the slice,
PR number, and review state for each tracked PR in the default profile.
`--json` returns the projection with the `reviewState` field, and `--at`
selects a historical projection in either format.
