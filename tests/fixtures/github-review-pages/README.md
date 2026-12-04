# Recorded GitHub review pages

Offline cassettes of the GitHub responses the PR observer in
`src/observe/sense-io.ts` reads. `src/observe/sense-io.test.ts` routes them
through the real observer to check review-round recovery across pages.

## Provenance

- **Source:** public pull request
  [Balexda/March#719](https://github.com/Balexda/March/pull/719). CodeRabbit
  requested changes on head `4e63f7fa` and approved head `28b345ed`.
- **Captured:** 2026-12-01 (UTC), with `gh` 2.92.0 against `api.github.com`.
- **How:** a one-off harness ran `createSenseIo().queryPrForBabysit` with
  `node:child_process` forwarded to the real `gh`. It saved each response next
  to the exact arguments sent (`*.args.json`).
- **Page size:** the observer requests `reviews(first: 100 …)`. The recording
  ran with `first: 2`, so the four reviews span two pages: the change request
  is on page 1 and the approval on page 2. The recording predates the
  additive finding connection. The test checks that the rest of the live
  query still matches apart from the review page size.

| File | Command |
| --- | --- |
| `pr-719-summary.json` | `gh pr view 719 --json …` (`author.name` redacted) |
| `pr-719-page-1.json` | First observer GraphQL query, review page 1 |
| `pr-719-page-2.json` | Follow-up review page, `cursor` = page 1's `endCursor` |
| `pr-719-slice-pr-changed.json` | Produced, not fetched: the `slice.pr.changed` body the observer and `diffObserved` emit from the pages above, with the forge allowlist `["coderabbitai"]` |

`src/observe/sense-io.test.ts` checks the observer against the legacy fields in
`pr-719-slice-pr-changed.json`. `src/herald/review-rounds.test.ts` derives its
fold cases from that event and names each field it changes.

Refreshing these files is its own reviewed change.

The finding observation sequence in `src/observe/sense-io.test.ts` replays
these recordings with two derived thread pages. It uses the recorded opening
bodies, actors, and creation timestamps. Both openings' original commit was
verified on 2026-12-04 with Node.js v22.23.5 `fetch` against GitHub REST API
version `2022-11-28`, at
[`pulls/comments/4680893426`](https://api.github.com/repos/Balexda/March/pulls/comments/4680893426)
and [`pulls/comments/4680893436`](https://api.github.com/repos/Balexda/March/pulls/comments/4680893436).
The fixture test assigns deterministic stand-in GraphQL thread IDs and puts
the second thread into the outdated, unresolved state in both polls. The
baseline omits the first thread. The next poll
introduces it in its recorded resolved state on page two and repeats the
second thread to exercise deduplication. The legacy sample has the same
unresolved comment in both polls.
