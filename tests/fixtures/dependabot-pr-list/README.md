# Recorded Dependabot PR list

A cassette of the `gh pr list` response that `listDependabotPrs` in
`src/legate/loop/runtime.ts` reads for the dependency-update merger.
`src/legate/loop/review-cap.integration.test.ts` feeds it to the merger, so
the review-cap gate is exercised through the repository-qualified match on
the response's `url`.

## Provenance

- **Source:** public repository [Balexda/March](https://github.com/Balexda/March),
  Dependabot PRs #789 and #655.
- **Captured:** 2026-12-03 (UTC), with `gh` 2.92.0 against `api.github.com`.
- **Command:** `gh pr list --author app/dependabot --state merged --limit 2
  --json number,title,url,isDraft,author,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,files,labels`.
  The `--json` field list is the production one. Production lists
  `--state open --limit 50`, but no Dependabot PR was open when this was
  captured, so it records two merged ones. This is the only difference from
  the production command.
- **Edits:** none. GitHub reports `mergeable` and `mergeStateStatus` as
  `UNKNOWN` for merged PRs. The test overrides those two fields and `number`
  to stand the PRs in as open, mergeable bumps, and it names each override.

| File | Command |
| --- | --- |
| `merged-prs.json` | The command above, saved verbatim |

Refreshing this file is its own reviewed change.
