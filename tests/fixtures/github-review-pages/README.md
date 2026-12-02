# Recorded GitHub review pages

Offline cassettes of the GitHub responses the PR observer in
`src/observe/sense-io.ts` reads. `src/observe/sense-io.test.ts` routes them
through the real observer to check review-round recovery across pages.

## Provenance

- **Source:** public pull request
  [Balexda/March#719](https://github.com/Balexda/March/pull/719). CodeRabbit
  requested changes on head `4e63f7fa` and approved head `28b345ed`.
- **Captured:** 2026-12-01 (UTC), with `gh` 2.92.0 against `api.github.com`.
  Page 1 was re-recorded the same day with the same `gh` version, after the
  observer added `pullRequestReview { fullDatabaseId }` to review-thread
  comments. The arguments in `pr-719-page-1.args.json` were sent unchanged to
  the real `gh`. The response matched the earlier recording except for the new
  field, and page 2 came back byte-identical. Both recorded threads link to the
  change request on head `4e63f7fa` (review `6040323663`).
- **How:** a one-off harness ran `createSenseIo().queryPrForBabysit` with
  `node:child_process` forwarded to the real `gh`. It saved each response next
  to the exact arguments sent (`*.args.json`).
- **Page size:** the observer requests `reviews(first: 100 …)`. The recording
  ran with `first: 2`, so the four reviews span two pages: the change request
  is on page 1 and the approval on page 2. The recording predates the
  additive finding connection. The test checks that the rest of the live
  query still matches apart from the review page size.
- **Finding connection:** captured on 2026-12-04 (UTC) with `gh` 2.92.0 by
  the same harness, which shrank the observer's `findingThreads` page and its
  `reviewThreads(… after: $cursor)` follow-up to `first: 1`. The two threads
  therefore span two pages. On that date both threads were resolved and
  outdated. The test checks that the live finding queries match apart from
  the finding page size.

| File | Command |
| --- | --- |
| `pr-719-summary.json` | `gh pr view 719 --json …` (`author.name` redacted) |
| `pr-719-page-1.json` | First observer GraphQL query, review page 1 |
| `pr-719-page-2.json` | Follow-up review page, `cursor` = page 1's `endCursor` |
| `pr-719-findings-page-1.json` | First observer GraphQL query as of 2026-12-04, finding page 1 (`PRRT_kwDORw6i9867Y3U7`) |
| `pr-719-findings-page-2.json` | Follow-up finding page, `cursor` = finding page 1's `endCursor` (`PRRT_kwDORw6i9867Y3U-`) |
| `pr-719-slice-pr-changed.json` | Produced, not fetched: the `slice.pr.changed` body the observer and `diffObserved` emit from the pages above, with the forge allowlist `["coderabbitai"]` |
| `pr-719-reopened-thread-slice-pr-changed.json` | Produced, not fetched: the same `slice.pr.changed` body after setting `isResolved = false` on page 1's first review thread, the only edit. The thread keeps its recorded `pullRequestReview` link to review 6040323663 |

`src/observe/sense-io.test.ts` checks the observer against the legacy fields in
`pr-719-slice-pr-changed.json`. `src/herald/review-rounds.test.ts` derives its
fold cases from that event and names each field it changes. The same test
checks the observer against the legacy fields in
`pr-719-reopened-thread-slice-pr-changed.json`. The Legate babysit and relaunch
tests take their thread, its comment ids and its source review from that
snapshot.

Refreshing these files is its own reviewed change.

The finding observation sequence in `src/observe/sense-io.test.ts` splices
the recorded finding pages into the review recordings above. Thread
`PRRT_kwDORw6i9867Y3U7` opens with legacy comment 4680893426, and
`PRRT_kwDORw6i9867Y3U-` opens with legacy comment 4680893436. The test varies
only these fields to model a finding resolved between polls:

- `…U7` and its legacy comment are made unresolved in both polls, so the
  thread is outdated and unresolved.
- The baseline poll omits `…U-` from both connections and has a finding
  `totalCount` of 1 with no next page.
- The next poll serves the recorded follow-up page, where `…U-` is first seen
  in its recorded resolved state. One case repeats `…U7` on that page to
  exercise deduplication.

The failure cases vary the follow-up page's head, cursor, or thread state.
