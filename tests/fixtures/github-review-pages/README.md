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
  is on page 1 and the approval on page 2. This is the only difference from
  the production query, and the test asserts it.

| File | Command |
| --- | --- |
| `pr-719-summary.json` | `gh pr view 719 --json …` (`author.name` redacted) |
| `pr-719-page-1.json` | First observer GraphQL query, review page 1 |
| `pr-719-page-2.json` | Follow-up review page, `cursor` = page 1's `endCursor` |
| `pr-719-slice-pr-changed.json` | Produced, not fetched: the `slice.pr.changed` body the observer and `diffObserved` emit from the pages above, with the forge allowlist `["coderabbitai"]` |

`src/observe/sense-io.test.ts` asserts the observer still produces
`pr-719-slice-pr-changed.json`, and `src/herald/review-rounds.test.ts` derives
its fold cases from it, naming each field it changes.

Refreshing these files is its own reviewed change.
