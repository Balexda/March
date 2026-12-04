# Reviewer severity adapters

1. Use `isBotActor` to establish positive bot evidence from the opening actor's
   GitHub type or reserved `[bot]` suffix. Add the reviewer's verified normalized
   login to the identity table used by `reviewerIdForBot` in
   [review-bot-comments.ts](review-bot-comments.ts), then register its parser
   under that reviewer ID in `severityAdapters` in
   [finding-severity.ts](finding-severity.ts). The parser receives the full
   opening body before preview projection. Replies supply neither input.
2. Match the reviewer's documented marker format and map it to `critical`,
   `major`, `minor`, or `nit`. Return `unknown` when the marker is missing,
   unrecognized, or ambiguous. The dispatcher also returns `unknown` for
   unsupported bots and returns `unclassified` with severity absent when
   the opening actor is human or bot evidence is unavailable.
3. Record original opening comments for each supported marker. Include the
   permalink, capture date, tool and version, and any projection or edits.
   Exercise the full-body observation seam with a marker beyond the
   140-character preview and test the fallback cases.
   [CodeRabbit recordings](../../tests/fixtures/coderabbit-severity/README.md)
4. Use the shared `classification` and `severity` fields. Findings use the
   existing `slice.pr.changed` event and reducer cases for every reviewer.
