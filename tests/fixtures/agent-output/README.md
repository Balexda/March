# Recorded agent output

Real output from the agent CLIs that a spawn runs, kept so tests of the code
that reads it (`classifyAgentFailure` and `parseTokenUsage` in
`src/observability/agent-output.ts`, `lastAgentMessage` in
`src/hatchery/launch-failure.ts`) run against what the CLI actually printed
instead of what a test author remembered. Tests load them through
`src/testing/agent-recordings.ts`.

Rules:

- **Recorded, never typed.** A file here is what the CLI wrote to stdout, as
  Hatchery captured it into a spawn's `spawn-output.log`. If you need a shape
  that no recording has, record one; until then, keep the typed case in the
  test and say it is typed.
- **An excerpt says so.** A file whose name contains `.excerpt.` keeps some
  lines of a recording verbatim and drops the rest. The table says which.
- **Provenance is stated** below: where it came from, when, and the CLI
  version.
- **Checked before it is tracked.** The repository is public. Each file was
  checked for tokens, home paths, email addresses and private repository
  content before it was added.
- **Versions drift.** These recordings are tied to the versions below, not to
  the current pins (`CODEX_VERSION` in `docker/spawn-codex.Dockerfile`,
  `CLAUDE_CODE_VERSION` in `docker/spawn-claude.Dockerfile`). When a CLI
  changes its output, re-record and review the diff.

| File | Agent CLI | Recorded | Source | What it shows |
| --- | --- | --- | --- | --- |
| `codex/20260605-d2a9f9-commit.log` | codex; the repo pinned `0.136.0` that day, the image's actual version was not recorded | 2026-06-05 | Hatchery spawn `20260605-d2a9f9`, the whole `spawn-output.log`. A throwaway test repository (two toy files). | A clean run: agent messages, commands, a commit, `turn.completed` with token usage, the patch line. |
| `codex/20261118-548e02-reconnect-then-complete.excerpt.log` | codex; the repo pinned `0.169.0` that day | 2026-11-18 | Hatchery spawn `20261118-548e02`, a `/smithy.cut` of a March spec. Excerpt: lines 1–2, 6–17 and 43 of 45, verbatim. Dropped: agent messages, commands and the patch, which carry repository content. | Transient `error` events ("Reconnecting... N/5", "waiting for network") and one `item.completed` error, followed by `turn.completed`. The turn succeeded and the run committed a patch. |
| `claude-code/2.1.163-not-logged-in.log` | claude-code `2.1.163` (the pinned `march-spawn-claude:latest` image) | 2026-11-29 | `docker run --rm --network none march-spawn-claude:latest`, running the backend's command (`claude -p … --output-format json --dangerously-skip-permissions --bare --no-session-persistence`) with no `ANTHROPIC_API_KEY`. No API call was made. Exit code 1. | claude's `--output-format json` result object for an auth failure: `is_error: true`, `result: "Not logged in · Please run /login"`. |

Recordings that live elsewhere and are read in place (not copied):

| File | Agent CLI | Recorded | Source | What it shows |
| --- | --- | --- | --- | --- |
| `src/templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/20260603-726cd5/spawn-output.log` | codex; the repo pinned `0.136.0` that day | 2026-06-03 | Hatchery spawn `20260603-726cd5`. The two sibling fixtures (`39888a`, `8da6e7`) are byte-identical copies of this one, so they carry `726cd5`'s `thread_id`, not their own. | The codex refresh-token lapse: `error` then `turn.failed`, exit 0. |

Still to record (tests keep a typed case, marked as typed):

- codex rate limit (no spawn on record has hit one).
- codex timeout.
- claude-code success, decline, rate limit and API error. These need a real
  call with an API key.
