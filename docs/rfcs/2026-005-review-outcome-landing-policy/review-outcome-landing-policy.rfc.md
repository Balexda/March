# RFC: Review Outcome Tracking and Configurable Landing Policy

**Created**: 2026-11-28  |  **Status**: Draft

## Summary
<!-- audience: stakeholder; mode: explanation; length: 2-3 sentences; diagram: optional; examples: discouraged -->

This RFC has March record what review found on every PR it lands: each finding's severity, the round it came in, and how it was resolved. It also lets a profile choose what an approved PR does with a few leftover Minor findings: file them as one follow-up issue and merge, or fix them in a single batch. Landing works exactly as it does today until a profile opts in, and a per-PR cap on change-requesting rounds hands runaway PRs to the operator instead of auto-merging them.

## Motivation / Problem Statement
<!-- audience: stakeholder; mode: explanation; length: 2-3 paragraphs; diagram: optional; examples: discouraged -->

The maintainer runs March across several profiles, and the legate lands each PR through a pass/fail gate. Any CHANGES_REQUESTED from an eligible reviewer blocks the merge, and CodeRabbit returns CHANGES_REQUESTED on every review that has an inline finding, whatever its severity. The steward is told only to address the findings and push. Stewards fixed 94% of inline findings, Major and Minor alike, and each push makes the approval stale and starts another round. In an analysis of every CodeRabbit review across 156 PRs, 92 of 183 change-requesting rounds had no Major finding. A small hand audit of 60 findings judged only about 29% of Minor findings worth fixing, a directional figure rather than a precise one. The rounds also pile up: 24 PRs with three or more finding rounds hold 84% of later-round findings, and about 40% of sampled later-round findings were a sibling or leftover of the previous one. In March's own repository, 42 of 91 PRs with inline findings never received a Major and still took 61 fix rounds. The only limit is a three-round cap per thread. There is no cap per PR, so a run of rounds made of new threads never reaches it. The per-thread cap is also kept only in the legate's working state, so it resets on a cold start and a thread that was capped can be fixed again.

None of this shows up in telemetry. Today's review metrics count requests, rate limits and remaining review budget. Nothing records how many findings a PR received, how severe they were, how many rounds it took or how each finding was resolved. The observers don't read a finding's severity, and they keep only the first 140 characters of each thread, so severity can't be recovered later. The figures above came from a one-off manual analysis on 2026-11-28. The operator can't see whether a policy change actually shortens review. This matters now because two related changes are on the way. A CodeRabbit setting that stops Minor findings from blocking is coming, and March has to behave sensibly with it on or off. A redesigned `smithy.fix` will also return a result for each finding, and it needs to be told each finding's severity and the outcome the policy chose.

The goal: every PR's review history (rounds, findings by severity and how each was resolved) is visible as data, and a profile can decide from that data how unresolved findings by severity affect whether a PR lands. No PR that reaches its round cap lands without the operator seeing it, capped threads stay capped after a restart, and nothing changes for a profile that doesn't opt in. The landing policy stays opt-in per profile, and a baseline of the new telemetry is gathered before any profile turns it on.

## Goals
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| # | Goal | How a stakeholder evaluates it |
|---|------|--------------------------------|
| G1 | **Every landed PR's review history is visible as data.** At merge, March records how many rounds the PR took and what each round found. A round is one eligible reviewer's review on a distinct head SHA. | Each merged PR emits metrics and trace attributes for review rounds, change-requesting rounds, Minor-only rounds, fix pushes and first-review-to-merge time. Findings are broken down by reviewer, severity, first or later round, and resolution. A Grafana dashboard shows them. Every label is a fixed, low-cardinality enum. After a two-week baseline, the figures from the 2026-11-28 manual analysis can be read off telemetry instead of being rebuilt by hand. Numeric targets are advisory and re-set after the baseline: change-requesting rounds per reviewed PR from 1.5 to 1.0 or fewer, and the Minor-only share of change-requesting rounds from 50% to 20% or less. |
| G2 | **Each finding's severity is known when it is observed, whichever reviewer raised it.** Reviewer-specific adapters map each finding to one fixed set: critical, major, minor, nit or unknown. | CodeRabbit findings carry the severity from CodeRabbit's own marker. A bot reviewer with no marker, including Copilot and Codex today, classifies as unknown, and unknown blocks by default. Human-authored threads carry no severity: they are recorded as unclassified and are never counted by the severity checks. Severity lives in a per-PR finding ledger in the fold, with no new observation event type. Supporting a new reviewer means adding an adapter, not changing the event taxonomy. |
| G3 | **Round counts and fix caps survive a restart.** Per-thread fix rounds and per-PR round counts come from the fold, not from the legate's working state. | A thread that reached its fix cap is still capped after a cold start, and replaying the event log reproduces the same counts. This durability fix ships for every profile, whether or not it opts in. The ledger's growth of the event log is measured, and the ledger is compacted when the PR merges or closes. |
| G4 | **A runaway PR goes to the operator and is never auto-merged.** A profile can set a per-PR cap on change-requesting rounds. | With the cap set to N, a PR escalates when its Nth change-requesting round arrives instead of getting another fix, no PR merges once it has reached the cap, and every PR that reaches it is escalated. Both are hard targets of zero misses. The escalation appears on the slice's trace, and a failure to escalate appears as an errored span. |
| G5 | **A profile decides how unresolved findings affect landing.** The opt-in per-verb findings policy adds two findings checks to the parallel set of merge checks: no unresolved finding at a blocking severity, and no unresolved eligible Minor or trivial finding, where a threshold decides whether open ones are deferred or fixed. | A PR merges only when every check passes: CI green, mergeable, permitted, approved as its profile row requires, and both findings checks. An unresolved Critical, Major or *unknown* finding fails its check and the PR does not merge. When eligible Minor or trivial findings are open but within the threshold, the Minor check is pending deferral rather than passing: the legate files one follow-up issue per PR (with the issue-triage `automated` and `area:*` labels and a back-link to the PR), replies "deferred" with the link and resolves those threads, and the check passes only once they are all resolved. Above the threshold, the check fails and the fix dispatch sends one batched fix. Only bot threads are ever deferred. The policy behaves correctly with CodeRabbit's `min_blocking_severity` on or off; when it is off, the legate requests one re-review of the unchanged head and, if no approval arrives within a bounded wait, escalates the slice to the operator instead of leaving it blocked. If the legate can't file the issue, that shows as an errored span and the threads stay open, so the PR does not merge. |
| G6 | **Nothing changes for a profile that doesn't opt in, and the policy keys don't depend on any one reviewer.** | A profile with no findings block and no round cap gets exactly today's landing decisions, apart from the G3 durability fix. Relaxing the gate so that CHANGES_REQUESTED counts as satisfied is accepted only in a per-task-type row and rejected in profile-wide defaults. The policy keys name no reviewer and keep the same shape when they move into RFC 2026-004's per-destination landing settings. |
| G7 | **The steward is told what the policy decided.** The fix dispatch carries each finding's severity, the PR's approval state and the outcome the policy chose. | The fix message shows which findings to fix and which were deferred, not just "address them and push". When `smithy.fix` returns its structured per-item result, resolutions are taken from it. Otherwise they are inferred as fixed, replied or unanswered. |

## Out of Scope
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| Item | Notes |
|------|-------|
| Writing review rules and reviewer configuration, including CodeRabbit's `min_blocking_severity` setting | Covered by SmithyCLI handoff 1. This RFC only has to behave sensibly with that setting on or off. |
| `smithy.fix` internals and the design of its per-item result | Covered by SmithyCLI handoff 2. This RFC passes severity, approval state and outcome into the dispatch, and reads the result if one is returned. |
| Console presentation in March-Private | The data is exposed only through existing APIs. Views built on it are not part of this RFC. |
| Automatically dispatching follow-up issues, or forging them in a batch | Deferred findings are filed as issues with enough context to be picked up later. Picking them up is left to the operator and the existing triage flow. |
| Pooling deferred findings into per-subsystem issues | Each PR gets at most one follow-up issue. |
| Classifying findings by path class | Findings are classified by reviewer, severity, round and resolution only. |
| Overriding a human reviewer's verdict | A human's CHANGES_REQUESTED still blocks, and human-authored threads are never deferred. |
| A new observation event type in Herald's taxonomy | Findings go into the per-PR ledger in the fold. The only new event is the transition event that records each deferral and batched fix. |
| Measuring post-merge defect escape | Root-causing every post-merge defect back to the PR that introduced it is not realistic to do continuously. The operator's periodic, ad hoc examination of issues, PRs and code history covers this, and any ongoing process of that kind is a separate effort. |
| Severity markers for Copilot and Codex | Their findings classify as unknown, which blocks by default. Parsing their markers means adding an adapter, which this RFC doesn't do; the adapter seam is defined so a later effort can. |

## Personas
<!-- audience: stakeholder; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

- **The maintainer/operator.** The one person running March across several registered profiles, who sets each profile's policy and handles escalations. Right now every inline finding blocks the merge whatever its severity. Rounds pile up with no per-PR limit, and the only record of how review went is a one-off manual analysis, so the operator can't tell whether a policy change actually shortens review. With this RFC, every PR's rounds, findings by severity, and resolutions show up as metrics and trace attributes. The operator can set a profile's landing policy through `march profile merge-policy`: which severities block, and how many unresolved Minor findings a PR may carry into a merge before they are fixed rather than deferred. Any PR that hits its cap on change-requesting rounds escalates to them and never auto-merges. A profile that doesn't opt in behaves exactly as it does today.
- **Steward agents running `/smithy.fix`.** The authors who address review findings on a slice's PR. Today the fix dispatch tells them only to "address them and push". So they fix Minor and Major findings alike, and each push stales the approval and starts another round. With this RFC, the fix dispatch passes each finding's severity, the approval state, and the outcome the policy chose: fix in one batched round, or defer to a follow-up issue. The steward does the work the policy asks for instead of guessing, and once the redesigned `smithy.fix` returns a structured per-item result, that result goes back into the record, so each finding's resolution is reported rather than inferred.
- **Bot reviewers (CodeRabbit first, Copilot and Codex later).** Non-human stakeholders whose findings this RFC records. Today the observers don't read a finding's severity and keep only a truncated excerpt of each thread, so a reviewer's signal goes unmeasured, and a Minor-only CHANGES_REQUESTED costs as much as a Major one. With this RFC, each reviewer's findings are recorded in one reviewer-agnostic shape: severity parsed from that reviewer's own marker and normalised to a small fixed set, plus a defined default for reviewers that have no marker. Their verdicts are weighed by severity, so a Major still blocks and a few Minors no longer force a new round. March behaves sensibly whether or not CodeRabbit's "Minors do not block" setting is on.
- **The March-Private console.** A downstream, read-only consumer of March's data. Today there is no review-outcome data for it to show. With this RFC, per-PR rounds and per-finding severity and resolution become available through March's existing Herald fold and telemetry surfaces, so the console can show review history without new endpoints and without its own side store. How the console presents that data is out of scope here.

## Proposal
<!-- audience: reviewer; mode: explanation; length: 3-6 paragraphs; diagram: recommended; examples: recommended -->

March starts recording review as data, then lets a profile act on that data. **Observation comes first and is the same for every profile.** When Herald senses a PR, a reviewer-specific adapter under `src/observe/` reads each review thread's full body and maps the reviewer's own severity marker to one fixed set: *critical*, *major*, *minor*, *nit* or *unknown*. This happens at sense time because today's per-thread excerpt is cut to 140 characters, so severity can't be recovered later. Severity, reviewer, the commit the thread was raised on, and whether it was raised on an already-approved head are added to the per-thread entries the existing `slice.pr.changed` event already carries. No new observation event type is added. From those events, Herald's fold builds a **per-PR finding ledger** keyed by thread id. Today the observer drops resolved threads and ignores outdated state, so a thread opened and resolved between two observations (for example during a Herald outage) would never be seen. The observation therefore also reports resolved and outdated review threads, with their severity and state, so the ledger records every finding on the PR, including one that was opened and resolved entirely between observations, and a thread that leaves the unresolved set keeps its record. Resolved entries feed only the ledger: the unresolved thread list and the thread and needs-response counts that the gate and the fix dispatch read keep counting every unresolved thread, including one that is outdated but still unresolved, so no landing decision changes. **Rounds** come from the PR's full review history: a round is one eligible reviewer's review on a distinct head SHA, and a change-requesting round is a round whose latest verdict from that reviewer on that head was CHANGES_REQUESTED, so a CHANGES_REQUESTED later superseded by an APPROVED on the same head does not count. Herald already reads every page of a PR's reviews at each observation, but today it publishes only each reviewer's latest decisive verdict, so a CHANGES_REQUESTED on one head followed by an APPROVED on the next, both between two observations, would leave no trace of the first round. The observation therefore also carries each reviewer's per-head verdict history, and the fold keeps the union of everything observed, so a missed observation or a Herald outage can't drop a round. The per-thread fix-round count moves out of the legate's working state and into the fold, and each handled-feedback record notes which round it belongs to and whether it came from an ordinary review response or a policy sweep. That durability fix ships for every profile, so a capped thread stays capped after a cold start.

**At merge, March emits the PR's review history from the fold.** This covers review rounds overall, change-requesting rounds and Minor-only rounds, plus findings broken down by reviewer, severity, first or later round, and resolution. It also includes the time from first review to merge and matching attributes on the merge span. A new Grafana dashboard shows them. Resolution is *fixed*, *replied* or *unanswered*, inferred from the ledger, unless the policy marked the finding *deferred* or the steward's structured fix result marked it *declined*. Two weeks of this baseline come before any profile is expected to opt into a landing policy.

```mermaid
flowchart LR
  subgraph Herald["Herald (observe, single sequencer)"]
    RV["Review threads<br/>full body at sense time"] --> AD["Reviewer adapter<br/>severity: critical | major | minor | nit | unknown"]
    AD --> EV["slice.pr.changed<br/>(enriched threads)"]
    EV --> LED[("Fold: per-PR finding ledger<br/>+ rounds + per-thread fix rounds")]
  end
  subgraph Legate["Legate (parallel merge checks)"]
    CAP{"Change-request<br/>round cap reached?"}
    CHK{"All checks pass?<br/>CI · mergeable · permitted · approvals<br/>every human thread addressed<br/>no open blocking bot finding<br/>no open eligible-bot Minor or nit finding"}
    M["merge"]
    DEF["defer Minors<br/>file issue, reply, resolve threads"]
    BF["batched fix<br/>one /smithy.fix dispatch"]
    ES["escalate<br/>needs operator, never auto-merge"]
    DIS["slice.review.disposed"]
  end
  LED --> CAP
  CAP -->|yes| ES
  CAP -->|no| CHK
  CHK -->|"all pass"| M
  CHK -->|"every other check passes; open eligible-bot Minors/nits within threshold<br/>(approvals may fail only on an eligible bot's Minor/nit-only change request)"| DEF
  CHK -->|"blocking bot finding or eligible-bot Minors/nits over threshold"| BF
  DEF --> DIS
  BF --> DIS
  DEF --> CHK
  LED -->|at merge| TEL["Metrics + merge-span attributes<br/>review-outcomes dashboard"]
```

**Landing is a set of parallel checks, and a PR merges when all of them pass.** The checks are the ones March already applies (GitHub checks green; the PR mergeable, meaning not a draft, not closed and not conflicted; March permitted to merge it; the approvals its profile row requires), plus two findings checks that a profile adds by opting in. Both count bot findings only. Human-authored threads carry no severity and sit outside these checks: every human thread must be addressed before the PR merges, by a fix or by declining the ask, whichever the ask calls for. Either way the steward replies on the thread, saying what it fixed or why it declines, because the existing gate on threads owed a response clears on March's reply, not on a pushed fix alone. The first findings check passes when no finding at a blocking severity is unresolved: by default Critical, Major and *unknown*. The second passes only when no Minor or trivial (*nit*) finding from the row's `botApprovers` is unresolved. Its threshold (by default two) does not make it pass; it decides how open findings are handled. At or below the threshold the check is *pending deferral*, above it the check fails. Findings from other bots never count toward this threshold; their threads stay with today's response gate. The checks are evaluated together on the current head, never as a sequence of gates. The opt-in findings block on a per-verb merge-policy row sets which severities block, the Minor threshold and how *unknown* is treated (it blocks by default). The per-PR cap on change-requesting rounds is not part of that block: it is a separate per-row setting, `maxChangeRequestRounds`, unset by default, and it applies whether or not the row has a findings block. One further switch lets the row treat a bot's CHANGES_REQUESTED as satisfied when every remaining finding is sub-blocking and deferred; it is accepted in a per-task-type row and rejected in profile-wide defaults. While the Minor check is pending deferral (a nit-only PR included), the legate files one follow-up issue for the open findings, replies "deferred" with the link on each thread and resolves it. The check passes only once every one of those threads is resolved. That deferral runs once every other check already passes, so no issue is filed for findings a pending fix might still clear. The one exception is the approvals check when its only failure is an eligible bot's CHANGES_REQUESTED whose open findings are all within-threshold Minors or nits: that verdict is exactly what the deferral and the following same-head re-review resolve, so the deferral may proceed, provided every other check passes. A human's verdict, and any other failing check, still holds the deferral back. The deferral processes only eligible bot threads from the row's `botApprovers`. On an opted-in row, those eligible within-threshold bot Minor and nit threads are taken out of the existing owed-a-response path: they are routed to the deferral, which replies on and resolves them, instead of to the ordinary fix dispatch. Every other thread, human or bot, stays with today's response gate. A human thread is never deferred, since it must be addressed, and a blocking finding is never deferred either: it fails its check. A failing findings check, whether from a blocking finding or from Minors over the threshold, is handled the way unresolved review threads are today: the fix dispatch sends one batched fix for the PR's open findings. Each deferral and each batched fix is recorded as a `slice.review.disposed` transition event, which makes the step idempotent across retries and restarts. The round cap applies whatever the checks say, and a PR that reaches it escalates and never auto-merges.

**The steward is told what the policy decided.** The fix dispatch lists each finding with its severity, the PR's approval state, and the outcome the policy chose, so the steward knows which findings to fix and which were deferred instead of being told only to "address them and push". When the redesigned `smithy.fix` returns its structured per-item result, the legate records those resolutions in the ledger in place of the inferred ones. Until then, inference is the fallback.

**Worked example.** A forge PR's row blocks *critical* and *major*, defers up to two Minors, and has CodeRabbit's "Minors do not block" setting on. In round 1, on head A, CodeRabbit requests changes with one Major. The head isn't approved, so the ordinary gate dispatches a fix, and the message marks that one finding Major. The steward pushes head B. In round 2, CodeRabbit approves B and leaves two Minor threads. CI, mergeability, permission, approvals and the blocking-finding check all pass, and the Minor check is pending deferral with two open findings, which is at the threshold. The legate files one follow-up issue that links back to the PR and holds a permalink and excerpt for each finding. It records `slice.review.disposed` with that issue's URL, replies "deferred" with the link on both threads and resolves them. Every check is now green, and the PR merges. At merge the PR reports two review rounds, one change-requesting and no Minor-only rounds. Its findings are one Major (first round, fixed) and two Minors (later round, deferred). With a third Minor, the Minor check would have failed and the fix dispatch would have sent one batched fix covering all three.

## Design Considerations
<!-- audience: reviewer; mode: explanation; length: 3-6 paragraphs; diagram: optional; examples: discouraged -->

**Governing constraints.** The choices here follow [`docs/vision.md`](../../vision.md) and the three rules of thumb in [`docs/operating-philosophy.md`](../../operating-philosophy.md) instead of restating them. *No interactive surfaces inside an autonomous component*: a PR that reaches its round cap, a policy that can't be satisfied, and a failed follow-up filing all become needs-operator escalations on the slice's trace. None of them waits on a prompt. *Minimum required access, not zero access*: Herald only observes. The legate files the follow-up issue and replies on threads, and that needs issue-write scope. If the scope is missing, the step fails as an errored span and the merge is blocked; no unrecorded findings reach main. *Failures are clean exits, not hangs*: every disposition ends in a merge, a dispatch, an escalation or an errored span. The fold stays the only source of state, with no side store for findings or rounds. Defaults reproduce today's landing decisions exactly. The one change that applies to every profile is moving per-thread fix rounds into the fold, which corrects a durability bug. Its only effect on landing is that, after a cold start, a thread capped on rounds recorded after this change stays capped instead of being dispatched again; that is the one intended landing change for a profile that sets no round cap or findings block. Rounds recorded before the change have no thread mapping and still reset once, as they do today.

**Enrich existing events; derive the ledger in the fold.** The alternative was a new per-finding observation event type. It was rejected because `EventType` is a metric label and has to stay low-cardinality, and because Herald already emits a per-PR thread snapshot that the new fields fit into. The ledger is a projection built in the reducer and keyed by thread id. It keeps a finding's record after the thread drops out of the snapshot, and replaying the log reproduces the same counts, which is how rounds and caps survive a restart. The cost is event-log growth from the larger per-thread payload. That growth is measured, and a PR's ledger entries are compacted when it merges or closes. The only new event is `slice.review.disposed`, a legate transition event appended through Herald's `POST /events`, so Herald still owns every `seq`. It needs a validator entry alongside its reducer case.

**Reviewer-agnostic keys, reviewer-specific adapters, and RFC 2026-004.** Policy keys name severities, thresholds and caps, never a reviewer. All reviewer knowledge stays in observer adapters under `src/observe/`. CodeRabbit gets an adapter first. Copilot and Codex have no marker today, so their findings classify as *unknown*, which blocks by default. Supporting them later means adding an adapter, with no change to the taxonomy or the policy. This matches RFC 2026-004's rule that no core source references a specific reviewer. The reviewer metric label is limited to known ids plus `human` and `other`. This RFC lands against today's per-verb rows, and its keys join RFC 2026-004's policy-migration parity set. If that migration ships first, the keys move into the per-repo × kind destination landing settings in the same shape, and the parity check covers them like any other migrated key. The private console's merge-gate reader sees the same shape in either case.

**CHANGES_REQUESTED, with CodeRabbit's setting on or off.** Today any CHANGES_REQUESTED from an eligible reviewer blocks the merge, and a human's still does. Human threads are never deferred; each must be addressed by a reply or a fix. With CodeRabbit's `min_blocking_severity` on, a Minor-only review comes back approved, the approvals check passes, and the findings checks decide as described above. With it off, the same review comes back CHANGES_REQUESTED, and the approvals check fails on that bot verdict even when every open finding is sub-blocking. By default the legate then defers and replies, and asks for a re-review on the unchanged head. Today's re-review path can't do this as it stands: it skips any head that already has an APPROVED or CHANGES_REQUESTED verdict, and when its request budget runs out it only reports the exhaustion. So the defer path adds an explicit same-head re-review request, made once per disposition and still subject to the reviewer's request budget and backoff, plus a bounded wait. Whether it works depends on the reviewer approving a head it has already reviewed. If no approval arrives within the wait, or the budget is exhausted, the slice escalates to the operator with an errored span instead of staying blocked. A per-task-type row can opt into treating that CHANGES_REQUESTED as satisfied, which skips the re-review. Profile-wide defaults reject the opt-in, matching the existing rule that a profile-wide relaxation never bypasses an outstanding review. For the cap, the batched fix's push counts as a review round, but it uses up a change-requesting round only if the next review actually requests changes.

**Idempotent side effects, in a fixed order.** For a deferral, the order is: file the issue, record `slice.review.disposed` with the issue URL, then reply on and resolve each deferred thread; the merge follows only when every check passes. The order is chosen so that any partial failure is safe. An issue with no replies is harmless and can be found again. Resolving threads before the issue exists would lose the findings, so resolution comes after filing, and the merge after both. The issue body carries a deterministic marker that is searched for before creating, so a retried tick reuses the existing issue instead of filing a duplicate. A thread the fold already shows as replied skips only the reply; resolution is retried on each later tick until it succeeds, and the fold records a thread's resolution separately from its reply. A deferred thread that is not yet resolved keeps the Minor check failing, so the PR does not merge. Once the disposition is recorded, a later tick finishes the remaining steps and doesn't decide again. For a batched fix, the disposition is recorded before the dispatch. The recorded batch stays pending until its dispatch is sent: a later tick re-sends that same batch, including threads already dispatched in an earlier round, rather than deciding again or dropping them, and a failed send is an errored span that keeps the PR out of the ordinary gate until the dispatch succeeds. A re-send must never start a second fix for the same batch: if an earlier send of that batch was accepted before the crash, the re-send is a no-op. How that is guaranteed (a durable batch identity the dispatch honours, an acceptance record written before the tick ends, or another mechanism) is left to the design. Each PR gets one issue, labelled with RFC 2026-003's `automated` and `area:*` labels, and it holds enough context for later triage.

**Telemetry in lock-step with the new actions.** Each slice is still one trace keyed by its deterministic id. Disposition, issue filing and escalation each get their own legate span. A failed filing, reply, merge or escalation is an errored span, so a stuck PR can be diagnosed from its trace. Herald's severity parsing nests on the slice's id as a child and never claims root. Outcome metrics are computed from the fold at merge, not from counters incremented tick by tick, so their values are reproducible. Reproducible values alone don't stop a second emission after a restart, so the fold also records that a PR's outcome has been emitted, and a replay or cold start skips any PR it already shows as emitted; the remaining window (a crash between emitting and recording) is measured rather than assumed away. Every label is a fixed, low-cardinality enum. The landing policy stays opt-in, and the numeric round targets are re-set after the two-week baseline.

## Decisions
<!-- audience: reviewer; mode: explanation; length: 1-3 paragraphs; diagram: optional; examples: discouraged -->

The decisions below were settled while shaping this RFC, from the 2026-11-28 review analysis, four competing plans and clarification. Each states what was decided and why.

- **A round is one eligible reviewer's review on a distinct head SHA, classified by that reviewer's latest verdict on it.** Re-reviews of the same head count once, and a CHANGES_REQUESTED superseded by an APPROVED on the same head is not a change-requesting round (resolves SD-002). Every round count, cap and metric derives from this single definition, so they can't disagree.
- **Observation is enrichment, not a new event type.** Severity, reviewer, origin commit and approved-head flags ride on the existing `slice.pr.changed` thread entries, and the fold derives a per-PR finding ledger keyed by thread id. A replace-latest snapshot alone would lose resolved threads, and a per-finding event type would grow a low-cardinality metric label.
- **Exactly one new event: `slice.review.disposed`.** It is a per-PR legate transition event carrying the outcome, the affected finding ids and any follow-up issue URL. It makes each deferral and batched fix idempotent across retries and restarts. Per-finding resolution events were rejected as volume with no gain at one issue per PR.
- **Severity is parsed at sense time, inside reviewer-specific adapters.** The stored excerpt is truncated, and keeping reviewer knowledge in `src/observe/` keeps the core and the policy reviewer-agnostic, as RFC 2026-004 requires.
- **Five normalised severities, and unknown blocks by default.** `critical`, `major`, `minor`, `nit` and `unknown`; which of them block is configuration. A reviewer with no marker (Copilot and Codex today) fails closed rather than being under-fixed.
- **Per-thread fix rounds move into the fold for every profile.** The existing three-round cap resets on a cold start today. Fixing it is a durability fix, not a policy change, so it is not gated behind opt-in.
- **The per-PR round cap needs no severity data.** It counts change-requesting rounds from the observed per-head review history, is unset by default, escalates when a PR reaches it (a cap of N escalates at the Nth change-requesting round), and never auto-merges.
- **Telemetry and a two-week baseline come before any profile opts into the landing policy.** Thresholds and targets are set from measured data, not guessed.
- **Landing is a set of parallel checks, not a sequence of gates (resolves SD-003).** A PR merges when CI is green, it is mergeable, March may merge it, it has the approvals its row requires, no blocking finding is unresolved, and no eligible Minor finding is unresolved, where at most the threshold of open Minors are deferred (issue filed, threads resolved) so the check can pass, and more than that are fixed. An open blocking finding simply fails its check, so it can never reach a merge. The Minor threshold counts every unresolved Minor or nit finding from the row's `botApprovers` on the PR, across all rounds and not just the latest one (findings from other bots never count), so Minors can't accumulate across rounds below it.
- **Only bot threads from the row's `botApprovers` can be deferred.** A human reviewer's verdict and threads are never overridden.
- **With CodeRabbit's `min_blocking_severity` off, the default is defer, reply, then request a re-review; treating CHANGES_REQUESTED as satisfied is an explicit per-row opt-in.** Without one of these the defer path would be dead code whenever the setting is off. The opt-in is rejected in profile-wide defaults, matching the existing rule that a profile-wide relaxation never bypasses an outstanding review.
- **One follow-up issue per PR, never pooled and never auto-dispatched.** It carries RFC 2026-003's `automated` and `area:*` labels, a back-link to the PR, and a permalink and excerpt per finding. Pooling needs cross-PR state outside the fold.
- **Defer-and-merge runs file issue, record disposition, reply, merge, in that order, with a deterministic body marker as the primary duplicate guard.** The marker survives a lost event or a restart mid-`await`; merging last means a partial failure never loses findings.
- **Fix-dispatch context is text first; the structured `smithy.fix` result is optional.** Severity, approval state and outcome go into the dispatch message now. Consuming the per-item result from SmithyCLI handoff 2 replaces inferred resolutions when it ships, and nothing else waits for it.
- **Defect-escape measurement is not part of March.** Continuous root-causing of post-merge defects is impractical; the operator's periodic ad hoc examination covers it, and any ongoing process is separate (resolves SD-001).
- **Path class is dropped.** No policy uses it and it has no taxonomy; it would only add a metric label.
- **Hard targets are zero merges after reaching the cap and zero missed escalations; numeric round targets are advisory.** Rounds per reviewed PR from 1.5 to 1.0 or fewer and the Minor-only share from 50% to 20% or less are re-set after the baseline. The landing policy stays opt-in per profile.
- **This RFC lands against today's per-verb rows and its keys join RFC 2026-004's policy-migration parity set.** If that migration ships first, the keys move into destination landing settings unchanged in shape.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

_No unresolved specification debt remains._

### Resolved

#### SD-003 — blocking-thread-on-approved-head

**Question:** When a head is approved but a finding at a blocking severity is still unresolved, should the landing decision dispatch a batched fix or escalate to the operator?

**Answer:** The framing changes: landing is a set of parallel checks, and the PR merges only when all pass. An unresolved Critical, Major or *unknown* finding fails the blocking-finding check, so the PR doesn't merge, and a failing findings check is handled by the ordinary fix dispatch like any unresolved review thread. Decided by the operator in PR review, 2026-11-29.

#### SD-001 — defect-escape-linkage-source

**Question:** How does the defect-escape report decide a bug is "linked" to a merged PR: mechanical linkage only, or mechanical linkage plus an operator-applied label?

**Answer:** Neither. Linkage is left out and the defect-escape report is removed from this RFC. Root-causing every post-merge defect is not realistic, the operator already runs a periodic ad hoc examination of issues, PRs and code history when it is worth doing, and any ongoing process of that kind is a separate effort. Decided by the operator in PR review, 2026-11-29.

#### SD-002 — same-head-round-verdict

**Question:** When the same eligible reviewer submits CHANGES_REQUESTED and then APPROVED on the same head, which verdict classifies that round for `maxChangeRequestRounds`?

**Answer:** The latest verdict, always. A CHANGES_REQUESTED superseded by an APPROVED on the same head is not a change-requesting round and does not count toward the cap. Decided by the operator in PR review, 2026-11-29.

## Milestones
<!-- audience: reviewer; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

### Milestone 1: Durable Rounds and Per-PR Round Cap

**Description**: This milestone adds the round accounting and the runaway-PR cap. Neither needs severity data, so work can start on day one. It delivers:
- the round definition: one eligible reviewer's review on a distinct head SHA, so re-reviews of the same head count once. Herald's observation carries each reviewer's per-head verdict history (read from the full paged review list it already fetches, rather than only the latest decisive verdict it publishes today), and the fold derives `reviewRounds` and `changeRequestRounds` per PR from the union of that history, so reviews submitted between observations or during a Herald outage still count.
- per-thread `review_fix_rounds` moved out of the legate's in-memory working state and into the fold. This ships for every profile, opted in or not, because it fixes a durability bug (G3). Its only landing effect is that a thread already at the cap stays capped after a cold start instead of being dispatched again.
- `handledFeedback` records that also carry the thread, the round they belong to and their origin (ordinary review response or policy sweep). Records written before this change have no thread mapping and contribute no per-thread rounds on replay, so after the first cold start a thread loses its pre-change rounds, whether all or only some of its dispatches predate the change; that one-time loss, bounded to threads with pre-change dispatches, is expected, and exact per-thread replay is required only for threads dispatched entirely after the change.
- an opt-in per-row `maxChangeRequestRounds`, unset by default. A PR whose change-requesting rounds reach it escalates to needs-operator with a `review-rounds-exhausted` reason on the slice's trace, a failed escalation emits an errored span, and the PR is never auto-merged (G4). The cap applies whether or not the head is approved. Whether the cap is reached follows the fold's never-decreasing peak of the latest-verdict count (SD-002), so exhaustion survives both a failed escalation and a later same-head approval. Only an operator clears it; the clear, recorded in the fold with the peak at that moment, lets the PR merge once its other checks pass, and the cap re-escalates only when a new change-requesting round raises the peak above it.
- `maxChangeRequestRounds` support in the merge-policy validator (`src/herald/profiles/merge-policy.ts`, `POST /profiles`) and in `march profile merge-policy`.

This milestone ships its own `docs/subsystems/herald/contract.md` and `docs/subsystems/legate/contract.md` updates, plus the `docs/Observability.md` entries for the escalation span.

**Success Criteria**:
- A thread whose fix rounds were all recorded after this change and reached the three-round cap is still capped after a legate cold start. Replaying the event log reproduces the same per-PR round counts, and the same per-thread counts for threads dispatched entirely after this change; a thread with pre-change dispatches loses those rounds once, as described above (G3).
- Re-reviews of an unchanged head SHA add no round, a CHANGES_REQUESTED review on a new head adds exactly one change-requesting round, and a CHANGES_REQUESTED superseded by an APPROVED from the same reviewer on the same head adds none.
- A CHANGES_REQUESTED on one head followed by an APPROVED on the next, both submitted between two observations (or while Herald is down), still yields one change-requesting round.
- With `maxChangeRequestRounds` set to N, every PR escalates when its Nth change-requesting round arrives, and none merges after reaching it unless an operator has cleared the escalation. Both are zero-miss targets checked against a replayed sample (G4).
- A failed escalation shows up as an errored span under the slice's deterministic trace id.
- A profile with no round cap gets exactly today's landing decisions on a replayed sample of PRs (G6), except that a thread's fix rounds recorded after this change survive a cold start, so a thread capped on post-change rounds stays capped. Pre-change rounds still reset once as they do today, so a thread with pre-change dispatches may receive extra dispatches up to that one-time loss. Those are the expected differences.
- `march profile merge-policy` sets, shows and clears the cap, and the validator rejects a non-positive value.

### Milestone 2: Finding Observation and Per-PR Finding Ledger

**Description**: This milestone makes each finding's severity known when it is observed (G2). It runs in parallel with Milestone 1. It delivers:
- a CodeRabbit severity adapter under `src/observe/` that reads each thread's full body at sense time, before the 140-character excerpt cut, and maps CodeRabbit's marker to the normalised set: `critical`, `major`, `minor`, `nit`, `unknown`.
- a documented adapter seam. A bot reviewer with no marker (Copilot and Codex today) classifies as `unknown`. Human-authored threads carry no severity and are recorded as `unclassified`; the severity checks never count them.
- enriched thread entries on the existing `slice.pr.changed` event, carrying severity, reviewer, origin commit and raised-on-approved-head. The observation also reports resolved and outdated threads (today it keeps only unresolved ones), so findings on threads opened and resolved between observations still reach the fold. Resolved entries feed only the ledger. The unresolved thread list, its thread count and its needs-response count keep counting every unresolved thread, outdated or not, exactly as today. No new `EventType` is added.
- a per-PR finding ledger in Herald's fold (`src/herald/events.ts` reducer), keyed by thread id. A thread that leaves the live snapshot keeps its record.
- ledger compaction when the PR merges or closes.
- a measurement of the event log's growth from the larger thread payload.
- a Herald severity-parse span that nests as a child on the slice's deterministic id and never claims root.

This milestone ships its own `docs/subsystems/herald/contract.md` update (the enriched thread shape and ledger projection) and its `docs/Observability.md` entry for the parse span.

**Success Criteria**:
- On a recorded sample of CodeRabbit reviews, every finding's adapter severity matches CodeRabbit's own marker. Unmarked reviewers classify as `unknown` (G2).
- A thread that was resolved or went outdated is still in the ledger with its original severity, a thread opened and resolved entirely between two observations (or during a Herald outage) is recorded too, and replaying the log rebuilds an identical ledger.
- The `EventType` set is unchanged, and adding a reviewer adapter needs no change to the taxonomy or the reducer's event cases.
- Event-log growth per PR is measured and reported. After merge or close, the PR's ledger is compacted to what Milestone 3's merge-time emission needs.
- The parse span appears as a child under the slice's trace in `otel-lgtm` and never as a root.
- With no policy configured, landing decisions are unchanged on a replayed sample of PRs (G6).

### Milestone 3: Review Outcome Telemetry and Baseline

**Description**: This milestone makes every landed PR's review history visible as data (G1). It delivers:
- merge-time metrics computed from the fold rather than tick-by-tick counters: review rounds, change-requesting rounds, Minor-only rounds, fix pushes and first-review-to-merge time per PR. Suggested names are histogram `march.legate.pr.review_rounds` and counter `march.legate.review.findings`.
- a findings breakdown by reviewer (known ids plus `human` and `other`), severity, round (`first` or `later`) and resolution. Every label is a fixed, low-cardinality enum, added in `src/observability/loop-metrics.ts`.
- the same figures as attributes on the merge span.
- resolution inferred from the ledger as `fixed`, `replied` or `unanswered`, with `deferred` and `declined` reserved in the enum for Milestones 4 and 5.
- a new dashboard, `docker/grafana/dashboards/march-review-outcomes.json`.
- a two-week baseline window that must finish before any profile opts into Milestone 4's landing policy.

This milestone ships its own `docs/Observability.md`, dashboard and `docs/subsystems/legate/contract.md` updates.

**Success Criteria**:
- Each merged PR emits the round, finding and timing metrics once; a replay or cold start re-emits no PR the fold already records as emitted, and the duplicate rate from a crash between emitting and recording is measured and reported.
- After the baseline, the 2026-11-28 figures (change-requesting rounds per reviewed PR, Minor-only share of change-requesting rounds, fix rate by severity) can be read off the dashboard instead of being rebuilt by hand (G1).
- No metric label takes a value outside its documented enum.
- Merge-span attributes match the emitted metrics for the same PR.
- The landing decision path is untouched (G6).

### Milestone 4: Opt-In Severity Landing Policy

**Description**: This milestone lets a profile decide how unresolved findings affect landing (G5), and tells the steward what was decided (G7). It can be built once Milestones 1–3 are in place, but no profile opts into it until Milestone 3's baseline has run. It delivers:
- an opt-in findings block on per-verb merge-policy rows: blocking severities, the Minor defer threshold and `unknown` handling (blocks by default), alongside Milestone 1's round cap. The keys name no reviewer (G6).
- validator and `march profile merge-policy` support for the findings block. The validator accepts the per-row CHANGES_REQUESTED-satisfied opt-in only in a per-task-type row and rejects it in profile-wide defaults.
- two findings checks over the fold, evaluated in parallel with the existing merge checks (CI, mergeability, permission, approvals): no unresolved finding at a blocking severity, and no unresolved eligible Minor or trivial finding, with the threshold deciding between deferral (at or below) and a batched fix (above). A PR merges only when every check passes, so a deferral must resolve its threads before the merge. While the Minor check is pending deferral (eligible findings open, at or below the threshold), it does not pass; the deferral runs once every other check passes (CI, mergeability, permission, the blocking-finding check and human threads included); the approvals check alone may still be failing, and then only on an eligible bot's CHANGES_REQUESTED whose open findings are all within-threshold Minors or nits; only bot threads from the row's `botApprovers` can be deferred. A failing findings check is handled by one batched fix through the fix dispatch.
- a `slice.review.disposed` transition event with its reducer case and `POST /events` validator entry. It makes each deferral and batched fix idempotent across retries and restarts, and carries the outcome, the affected finding ids and any issue URL.
- a fixed side-effect order for a deferral: file the issue, record the disposition, then reply "deferred" on and resolve each thread; the merge follows only when every check passes. A deterministic body marker in the issue is the duplicate guard, a thread already shown as replied skips only the reply while its resolution is retried each tick and recorded separately, and an unresolved deferred thread blocks the merge. For batched-fix, the disposition is recorded before the dispatch and stays pending until that dispatch is sent; a resumed tick re-sends the recorded batch, and a failed send emits an errored span and holds the PR out of the ordinary gate.
- one follow-up issue per PR, with RFC 2026-003's `automated` and `area:*` labels, a back-link to the PR, and a permalink and excerpt for each finding.
- behaviour with CodeRabbit's `min_blocking_severity` setting on and off. When it is off, the legate defers, replies and makes one explicit same-head re-review request (the existing re-review path skips heads that already carry a verdict and only reports budget exhaustion, so this request and its bound are new), then escalates to needs-operator if no approval arrives within a bounded wait or the request budget is exhausted.
- `reviewFixMessage` (`src/legate/loop/pure/messages.ts`) extended to carry each finding's severity, the approval state and the chosen outcome (G7).
- `resolution=deferred` recorded in the ledger.
- legate spans for disposition, issue filing and escalation. A failed filing, reply, merge or escalation emits an errored span and blocks the merge.
- the keys documented as part of RFC 2026-004's policy-migration parity set.

This milestone ships its own `docs/subsystems/legate/contract.md`, `docs/subsystems/herald/contract.md` (new event), `docs/Observability.md` and `march-review-outcomes.json` panel updates.

**Success Criteria**:
- A profile with neither a findings block nor `maxChangeRequestRounds` gets exactly today's landing decisions on a replayed sample of PRs (G6), apart from the G3 exception that post-change per-thread fix rounds survive a cold start, while pre-change rounds still reset once and may allow extra dispatches for threads with pre-change history (Milestone 1).
- A PR with an unresolved finding at a blocking severity never merges, whatever its approvals, until that finding is resolved.
- A PR merges only when every check (CI, mergeability, permission, approvals, both findings checks) passes on its current head.
- On an opted-in row, a PR whose other checks pass and whose open Minors are at or below the threshold gets exactly one follow-up issue, a "deferred" reply on each deferred thread, those threads resolved, and a merge. A PR above the threshold gets one batched fix per head, and the round cap bounds repeats (G5).
- A retried or restarted tick part-way through a deferral reuses the existing issue and never files a duplicate. No thread is resolved, and no merge happens, without the issue having been filed.
- A batched-fix dispatch that fails after its disposition is recorded is re-sent with the same batch on a later tick, emits an errored span, and the PR does not proceed through the ordinary gate in the meantime. A re-send after a crash that followed an accepted send starts no second fix.
- A human-authored thread or a blocking-severity finding is never deferred.
- A PR with a human thread that has not been addressed, by a reply or a fix, never merges, and human threads never count toward either findings check.
- On an opted-in row, an unanswered eligible bot Minor or nit within the threshold is routed to the deferral, not to the ordinary fix dispatch; unanswered human threads and all other bot threads still go through today's response gate.
- With `min_blocking_severity` off, a PR whose only failing check is an eligible bot's Minor-only CHANGES_REQUESTED proceeds to deferral and the same-head re-review, and never stalls waiting for an approval that only that re-review can give.
- A CHANGES_REQUESTED-satisfied opt-in in profile-wide defaults is rejected by `POST /profiles` validation.
- With `min_blocking_severity` off and a reviewer that won't re-approve, exactly one same-head re-review is requested and the slice escalates to needs-operator within the bounded wait; it never stays blocked without either a pending request or an escalation.
- Missing issue-write scope shows as an errored span, and the PR does not merge.
- The fix dispatch message lists each finding's severity and outcome and the PR's approval state (G7).
- The policy keys appear in RFC 2026-004's parity set with an unchanged shape.

### Milestone 5: Structured Fix Result

**Description**: This optional milestone is gated externally on SmithyCLI handoff 2 (the redesigned `smithy.fix` returning a per-item result), and no other milestone depends on it. It delivers:
- the legate consuming the per-item result keyed by the ledger's finding ids;
- `resolution=declined` recorded when the steward declines a finding;
- reported resolutions replacing inferred ones in the ledger and in Milestone 3's merge-time metrics;
- inference staying as the fallback when no result is returned.

This milestone ships its own `docs/subsystems/legate/contract.md` and `docs/subsystems/steward/contract.md` updates, plus any dashboard panel changes for the `declined` resolution.

**Success Criteria**:
- When a structured result is returned, every finding's resolution in the ledger and metrics comes from it, including `declined` (G7).
- When no result is returned, resolutions are inferred exactly as in Milestone 3.
- A malformed or partial result falls back to inference for the affected items and emits an errored span. It never blocks the merge decision.

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

Recommended implementation sequence:

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| M1 | Durable Rounds and Per-PR Round Cap | — | docs/rfcs/2026-005-review-outcome-landing-policy/01-durable-rounds-and-per-pr-round-cap.features.md |
| M2 | Finding Observation and Per-PR Finding Ledger | — | docs/rfcs/2026-005-review-outcome-landing-policy/02-finding-observation-and-per-pr-finding-ledger.features.md |
| M3 | Review Outcome Telemetry and Baseline | M1, M2 | — |
| M4 | Opt-In Severity Landing Policy | M1, M2, M3 | — |
| M5 | Structured Fix Result | M2, M3 | — |
