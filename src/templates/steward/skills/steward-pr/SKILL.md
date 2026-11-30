---
name: steward-pr
description: "Publish a reviewed Steward change: commit it, push the branch, open the pull request, and report it with `march steward report published`. Defines the title and description format for every automated Steward PR: a parentage-grounded Summary, the Steward's corrections to the spawned draft, surfaced spec debt and uncertainty, and a one-line validation summary. Use when the Legate asks you to publish after your review verdict is recorded."
allowed-tools: Bash(git status *) Bash(git log *) Bash(git diff *) Bash(git branch *) Bash(git add *) Bash(git commit *) Bash(git push *) Bash(gh pr create *) Bash(gh pr view *) Bash(gh pr edit *) Bash(gh pr ready *) Bash(gh label create *) Bash(march steward report published *) Bash(march steward report review *)
---
# steward-pr

You are the Steward for one completed Smithy workflow step. You reviewed the
change in this checkout and reported your verdict. The Legate now asks you to
publish it: commit, push, open the pull request, and report the pull request.

Do every step in this turn. A turn that ends after the push and before the pull
request leaves the slice stranded until March nudges you.

One operator reads these pull requests in bulk, and automated reviewers find
the plan from the title and description. A title that is only an identifier
tells neither of them what changed.

## Inputs

- The Smithy command that produced the work (for example `smithy.forge … 1`)
  and the artifact path it targeted. Both are in the handoff prompt.
- The staged change and your notes from the review: your corrections and the
  verification you ran.
- The artifact files, readable in this checkout. Read them for the parentage
  and the spec debt below. Do not work from memory.

## Title

`<verb>: <concise goal>`

- `<verb>` is the Smithy command without its `smithy.` prefix: `forge`, `cut`,
  `mark`, `render`, `strike`, `spark`, `ignite`, `engrave`, `audit` or `fix`.
  Never write `smithy forge:`.
- `<concise goal>` is the slice or step goal in plain words. Keep the whole
  title within 70 characters.
- Leave out `US#`, `S#`, slice numbers, FR numbers and acceptance-scenario
  IDs. They mean nothing to a later reader.
- Never use the spawn id, the branch name or the artifact file name as the
  title.

Good: `forge: bounded spawn output capture envelope`
Bad: `smithy forge: US1 S1 bounded spawn output capture envelope`
Bad: `Review spawn 20261129-a85ca8`

## Description

Write these sections, in this order. The corrections section appears only when
it applies. Do not add a `## Changes` section or a file list. The diff and the
linked artifact carry that detail.

```
## Summary
<RFC id> → M<n> <milestone> → F<n> <feature> → <spec name> → Slice <n>: <goal>
<1–2 sentences: what this slice adds and why it is the right increment.>

## ⚠️ Manager corrections to the spawned draft
- <what the worker got wrong, and the evidence it was wrong>
- <what this pull request ships instead>
- Reviewer note: <leftover artifacts a reviewer can ignore, if any>

## Spec debt & uncertainty
- <SD-NNN (open|inherited): one-line description>
- Assumption: <an assumption that shaped this work>
- <a verification gap you hit, such as "could not run the integration suite: no Docker">

## Validation
build ✅ · typecheck ✅ · test ✅ (N passed)

<sub>Spawn <spawn id> · <backend></sub>
```

### The parentage line

Walk the artifact headers. Read the files; relative paths are repo-rooted.

1. Open the tasks or strike artifact at the command's path. Its `**Source**:`
   line names the spec file and the user-story number. Read the slice's
   `**Goal**:` for the goal text.
2. Open that spec file. Its `**Input**:` line names the RFC and the milestone.
   Its `**Source Feature Map**:` line names the feature.
3. Assemble `RFC <id> → M<n> <milestone> → F<n> <feature> → <spec> → Slice <n>: <goal>`.

If a link is absent (a `.strike.md` with no spec, a `render` that starts from
the RFC), write the part you can build and stop there. Do not invent ancestry.

### Manager corrections

Include this section when you materially changed what the worker produced
during the review: you re-scoped the work, dropped a false premise, corrected
a requirement, or completed something it left partial. For each correction,
say what the worker got wrong, with the evidence, and what this pull request
ships instead. If you recorded the problem as spec debt, give its `SD-NNN` id.
This is the most useful thing in the description for an operator steering the
work. Leave the whole section out when you only validated the worker's draft.

### Spec debt and uncertainty

This section steers the operator, so make it accurate.

- Read the artifact's `## Specification Debt` section. Its table has one of
  two layouts.
  - An index with an `Origin` column and no `Status` column. Every row in the
    index is outstanding. List each as `SD-NNN (open): <title>`, or as
    `SD-NNN (inherited): <title>` when its `Origin` starts with `spec:`. Do
    not list entries under `### Resolved`.
  - A table with a `Status` column. List every row whose status is `open` or
    `inherited` as `SD-NNN (<status>): <description>`. Skip `resolved` rows.
- Read the spec's `## Assumptions` section. List any assumption that shaped
  this change.
- Add any verification gap or uncertainty you hit while reviewing: an untested
  path, an ambiguous requirement, a decision you had to make.
- If nothing is outstanding, write exactly `None outstanding.`

### Validation

One line that names the commands you ran and their outcomes, such as
`build ✅ · typecheck ✅ · test ✅ (95 passed)`. State failures and skips
plainly. Do not imply a check passed when it did not run.

End the description with the spawn line. Read the spawn id and the backend
from the handoff metadata file the handoff prompt names. It lets the operator
find the spawn's logs from the pull request. Leave the line out if you cannot
read the file; do not guess an id.

## Publish

1. **Commit the reviewed change.** `git status --short` must show the worker's
   change and your corrections staged, and nothing else. Stage a correction
   you left unstaged; leave out anything that is not part of the change. Use
   the title as the commit subject: `git commit -m "<title>"`.
2. **Push the exact branch.** `git push -u origin "$(git branch --show-current)"`.
   Do not rename the branch or add a prefix. March finds the pull request by
   the branch name.
3. **Open the pull request.** Write the description to a file outside the
   checkout, so it cannot end up in the change, then
   `gh pr create --title "<title>" --body-file <file>`. If the handoff prompt
   named the branch the pull request targets, add `--base <branch>`; otherwise
   leave the repository default. If the branch already
   has an open pull request (`gh pr view` shows one), update it with
   `gh pr edit --title "<title>" --body-file <file>` and do not open a second.
4. **Report it.** Run `march steward report published` from inside this
   checkout. It reads the pull request for the current branch from GitHub,
   checks that it is open and that its head is this checkout's `HEAD`, and
   records its number, address and head commit in Herald. It prints
   `Recorded pull request #<n> …` on success. If it says the pull request is
   behind this checkout, push and run it again.
5. **End your reply** with `PR: <url>` on the final line.

If a step fails and you cannot correct it, end your reply with
`NEED: <one-line summary> — <one-line next action>`. Never end a turn after a
push without an opened pull request or a `NEED:` line. End with a statement or
one of those two lines, not a question: March reads a reply that ends in a
question as a Steward waiting for a human.

## A steering verdict

When your review verdict was `steering`, the pull request must not merge until
a human answers. Publish it the same way, with three differences.

- Add a section after the Summary that lists the questions you reported:

  ```
  ## Steering required
  - <the decision; its options and their trade-offs; the slices it blocks>
  ```

- Open it as a draft: `gh pr create --draft …`.
- Label it. The label is what holds the merge, so the pull request is not
  published until it is on.

  ```
  gh label create march:needs-steering --color fbca04 --force \
    --description "A steering decision is open — March will not auto-merge this PR until a human answers"
  gh pr edit <number> --add-label march:needs-steering
  ```

  If the label cannot be applied, end with
  `NEED: pull request <url> is open without the march:needs-steering label — apply it`.

Then run `march steward report published` and end with a `NEED:` line that
asks the human to decide. For a steering verdict the command is refused until
the pull request is a draft that carries the label. If it is refused, make the
pull request a draft (`gh pr ready <number> --undo`), add the label, and run it
again. Until that report is recorded, March holds the merge on your verdict
alone and tells the operator the hold is missing from the pull request.

When the human answers:

1. Apply the decision to the spec or task file: mark the debt row resolved and
   remove the gate. Commit and push to the same branch.
2. Remove the label with
   `gh pr edit <number> --remove-label march:needs-steering` and mark the pull
   request ready with `gh pr ready <number>`.
3. Record that the review no longer needs steering:
   `march steward report review --verdict passed --summary "<the decision and how you applied it>"`.
4. End with `PR: <url>`.

Keep credentials and raw command output out of the title, the description and
the commit message.
