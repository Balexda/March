# Handoff: Step 1, raise steering questions at cut time

You are implementing **step 1** of
[`plan.md`](plan.md) (read it first; it has the full incident, root causes and
principles). Steps 2 and 3 are separate sessions. Stay inside this scope.

## The problem in one paragraph

`cut` PRs auto-merge on `march` (`mergePolicy.byTaskType.cut.approval: false`
in Herald's profile registry). That is deliberate: a cut turns user stories into
detailed AI task lists, and that is not where steering decisions are made. But
on 2026-11-19 cut PR **#620** ("cut: Keep Credentials Only in Tessera") wrote a
task file that says *"Slice 1 must not be forged until SD-001 and SD-006 are
both resolved"*. SD-001 is a real design fork (where provider secrets live, with
security consequences). The steward knew; its own PR body says *"Slice 1 is
gated on resolving it."* It filed the question as spec debt and finished, and
the legate auto-merged it. Eight days later the forge for that slice had been
started 57 times, with the agent correctly declining each time. **The cut that
declares a gate on an unresolved decision is the change that must not merge
until a human answers.** The steward should have raised a request for human
involvement at that moment.

## Goal

A cut (and, by the same mechanism, any planning verb) whose artifacts gate a
slice on an open, unresolved decision:

1. **asks the human** at cut time: each steering question, its options, and
   which slices it blocks
2. **cannot be auto-merged** while the question is open, through a check in
   the legate's merge gate that does not depend on the steward choosing to ask
3. **re-arms normally** once the human has answered: the steward applies the
   answer to the spec or task file, removing the gate, and the PR merges under
   the usual cut policy

Spec debt without a gate must **not** trigger any of this. Agents are expected
to build through ordinary debt. Only an explicit "slice N can't be built until
X is decided" counts.

## What exists today (verified 2026-11-27, `main` at `0f389364`)

- **Cut pipeline (recent, #734/#737/#741):**
  - A Hatchery worker writes the cut.
  - Hatchery applies it to an integration branch, commits and pushes.
  - A **management (steward) session** reviews the published commit using the
    prompt from `buildManagerPrompt` (`src/hatchery/spawn-handoff.ts:952`) and
    reports through the `march-steward:steward-pr` skill
    (`src/templates/steward/skills/steward-pr/SKILL.md`). Hatchery opens or
    reuses the PR from that report.
  - The prompt already has an escalation verb: `NEED: <problem> — <next
    action>`. Find out exactly what Hatchery and the legate do with a `NEED:`
    from a cut steward today. Is the PR still opened? Does the slice escalate
    `steward_awaiting_input`? Is the PR then kept out of the merge gate?
    Trace it; don't assume.
- **Steward self-report:**
  - `src/templates/steward/hooks/steward-report.mjs` posts the steward's
    awaiting-input state to Herald.
  - The legate escalates `steward_awaiting_input`. Slices escalated this way
    never reach the merge gate (see `src/legate/loop/handlers/babysit.ts`).
  - Known weakness: this classifier has a high false-positive rate (see `~/.claude/projects/-home-jmbattista-Development-March/memory/project_escalated_steward_breakdown.md`). Don't make it the only gate.
- **Merge gate:**
  - `src/legate/loop/handlers/babysit.ts`, around lines 660–710: the
    all-clear checks, then `resolveMergeRequirements(state.mergePolicy,
    taskTypeForSlice(...))`, approval and changes-requested, then
    `merge_state_status === "clean"`, then emits `pr-auto-merge`.
  - Blocker vocabulary: `mergeBlocker()` in `src/legate/loop/pure/slice.ts:852`,
    plus `PR_BLOCKER_REASONS`. It is a metric label, so keep it
    low-cardinality.
- **PR observation:**
  - Herald's sense I/O, `src/observe/sense-io.ts`: `gh pr view --json <fields>`
    around line 694, plus a GraphQL call for `mergeStateStatus`.
  - It does **not** observe PR labels or body today. Adding `labels` to the
    existing field list costs no extra call. Check `~/.claude/projects/-home-jmbattista-Development-March/memory/project_gh_over_usage.md`: call count matters, per-call cost doesn't.
- **The wording of the gate is not a template.**
  - The "must not be forged until" prose was improvised by the cut agent. Only
    one task file in `March/specs` uses it.
  - Matching on that prose in the merge gate would be fragile. The structured
    fix belongs upstream in `smithy.cut` (out of scope, see below).

## Recommended design (validate against the code before building)

1. **Steward instructions.** In the manager prompt, for planning verbs (at
   least `cut`; check how the prompt knows the verb from `operatorPrompt` or
   the slice id suffix), and in the steward-pr skill:
   - Before reporting, check whether the change gates any slice on an
     unresolved decision.
   - If it does, don't report done. Raise a request for human involvement,
     listing each steering question, its options with trade-offs, and the
     slices it blocks.
   - Set the structured steering signal from item 2.
   - After the human answers, apply the decision (update the spec's debt row
     to resolved, remove the gate from the task file), clear the signal, and
     finish normally.
   - Make clear that ordinary spec debt is **not** a reason to escalate.
2. **Structured signal.**
   - Preferred: a PR label, e.g. `march:needs-steering`. It is visible to
     humans on GitHub and cheap for Herald to observe. Name it consistently
     with any existing March labels (`gh label list`).
   - The steward applies it, or Hatchery applies it when publishing a PR whose
     steward report carries the steering request. Choose based on where PR
     publication happens now, and keep the steward off GitHub writes if the
     current design forbids them (the prompt says "Do not call GitHub to
     publish it yourself").
3. **Herald** observes PR `labels` (or just a boolean derived from the
   steering label) on the existing PR snapshot. If the PR snapshot shape
   changes, update the event and fold types in `src/herald/events.ts`.
4. **Merge gate.**
   - `babysit` refuses `pr-auto-merge` while the signal is present, regardless
     of merge policy.
   - `mergeBlocker()` returns a new `needs_steering` reason. Add it to
     `PR_BLOCKER_REASONS` and pre-seed it.
   - The slice is counted as waiting on a human, not on the system (see how
     `waiting_on_approval` is mapped).
   - Removing the label re-arms the merge. Include it in the auto-merge dedup
     key so the re-arm actually fires.
5. **Observability.** Per `CLAUDE.md`, this is a new failure or hold mode:
   - the `pr_blocker{reason="needs_steering"}` gauge comes with the blocker
   - a span attribute or event on the babysit decision when a merge is held
     for steering
   - a Grafana panel row if the blocker panel enumerates reasons
6. **Docs.** Update the affected `docs/subsystems/<x>/contract.md` (legate,
   herald, steward, hatchery as touched) in the same change.

If tracing the code shows a better seam, for example `NEED:` from a cut steward
already producing a durable escalation that could carry the signal, use it.
Explain why in the PR.

## Tests (required; assert outcomes, not calls)

- **Merge gate:** a multi-tick coordinator test built like
  `src/legate/loop/recovery-ladder.integration.test.ts`. A `cut` slice with a
  clean, green, mergeable PR and `cut.approval: false`:
  - with the steering signal → never emits `pr-auto-merge` over N ticks, and
    reports `needs_steering`
  - signal removed → merges on the next tick
  - control: a cut PR with spec debt but no signal → merges as today
- **Herald:** the label is parsed from `gh` output into the snapshot, and the
  fold carries it.
- **Steward instructions:** a content test on the rendered manager prompt and
  skill for a cut. It requires escalating when a gate exists and says plain
  debt is not a reason to escalate.
- **The #620 case as a fixture:** a cut whose task file says a slice can't be
  forged until SD-001 is resolved ends up held, not merged.

## Out of scope (other steps or repos)

- Launch-failure classification and retry policy (step 2), the
  remediation/console work (step 3), and the two live stuck jobs. Don't touch
  them; they are the reproduction cases for steps 2 and 3.
- `smithy.cut` emitting gates as structured debt-table data. That lives in
  SmithyCli. Draft the issue text in your PR description under
  "Follow-ups"; don't file it without the operator's go-ahead.
- Changing the profile merge policies themselves.

## Verification and delivery

- `npm run typecheck`, `npm run build` and `npm test` all green. Use the `npm
  run` scripts only (see `AGENTS.md`).
- Branch from `origin/main`. One PR, titled in the repo's `<area>: <outcome>`
  style (e.g. `legate: hold cut PRs that need a steering decision`). The
  summary links this handoff and `plan.md`.
- Don't deploy to the live stack, and don't merge.
