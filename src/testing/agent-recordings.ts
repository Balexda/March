import fs from "node:fs";
import path from "node:path";

/**
 * Real agent CLI output, recorded from spawns and checked in, for tests of the
 * code that reads it. Provenance (spawn id, date, CLI version, what an excerpt
 * dropped) is in `tests/fixtures/agent-output/README.md`. A test that needs a
 * shape no recording has keeps a typed case and says so; it does not add a
 * hand-written file here.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export const AGENT_RECORDINGS = {
  /** codex, 2026-06-03: refresh-token lapse, `error` then `turn.failed`, exit 0. */
  codexAuthRefreshTokenUsed:
    "src/templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/20260603-726cd5/spawn-output.log",
  /** codex, 2026-06-05: a clean run that commits, with `turn.completed` usage. */
  codexCommit: "tests/fixtures/agent-output/codex/20260605-d2a9f9-commit.log",
  /** codex, 2026-11-18 (excerpt): transient reconnect `error` events, then `turn.completed`. */
  codexReconnectThenComplete:
    "tests/fixtures/agent-output/codex/20261118-548e02-reconnect-then-complete.excerpt.log",
  /** claude-code 2.1.163, 2026-11-29: `--output-format json` result with no credential. */
  claudeNotLoggedIn: "tests/fixtures/agent-output/claude-code/2.1.163-not-logged-in.log",
} as const;

export type AgentRecording = keyof typeof AGENT_RECORDINGS;

export function agentRecordingPath(name: AgentRecording): string {
  return path.join(REPO_ROOT, AGENT_RECORDINGS[name]);
}

export function readAgentRecording(name: AgentRecording): string {
  return fs.readFileSync(agentRecordingPath(name), "utf8");
}
