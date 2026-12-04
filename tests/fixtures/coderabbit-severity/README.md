# Recorded CodeRabbit opening comments

`opening-comments.json` records public GitHub inline review comments retrieved
on 2026-12-04 using Node.js v22.23.5 `fetch` and GitHub REST API version
`2022-11-28`. Each entry gives its request endpoint and permalink. The
selection includes only parent comments (GitHub omits
`in_reply_to_id` on the opening comment). The complete Markdown body is
verbatim. The `node` field projects REST's `id`, `user.login`, `user.type`,
`body`, `created_at`, `path`, and `line` to the observer's GraphQL field
names. The codepair #549 entry was retrieved on 2026-12-04 with
`gh api` against the same REST version.

The expected severity records CodeRabbit's visible label. The emoji headers
carry Critical, Major, Minor, and Trivial (a Nitpick); yorkie-team/codepair
#549 adds the Refactor suggestion header kind with Major. The newer March #796
icon header carries Major beyond character 140. March #719 in the sibling
`github-review-pages` recording also has icon headers for Minor.
