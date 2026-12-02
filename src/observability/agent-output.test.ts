/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { readAgentRecording } from "../testing/agent-recordings.js";
import { classifyAgentFailure, parseTokenUsage } from "./agent-output.js";

// Recorded agent CLI output; provenance in tests/fixtures/agent-output/README.md.
// codex auth lapse: thread.started -> turn.started -> error -> turn.failed.
const AUTH_FAILURE_LOG = readAgentRecording("codexAuthRefreshTokenUsed");
// codex clean run that commits, ending in turn.completed with usage.
const SUCCESS_LOG = readAgentRecording("codexCommit");

describe("classifyAgentFailure", () => {
  it("classifies the recorded codex refresh-token lapse as auth", () => {
    expect(classifyAgentFailure(AUTH_FAILURE_LOG)).toBe("auth");
  });

  it("returns none for a recorded clean codex run", () => {
    expect(classifyAgentFailure(SUCCESS_LOG)).toBe("none");
  });

  it("returns none when codex reconnected and then completed the turn (recorded)", () => {
    // Before this, the transient "Reconnecting... N/5" error events made it
    // `other`, and Hatchery failed spawns that had committed their work.
    const log = readAgentRecording("codexReconnectThenComplete");
    expect(log).toContain('"message":"Reconnecting... 2/5');
    expect(classifyAgentFailure(log)).toBe("none");
  });

  it("still classifies a codex error that no completed turn follows", () => {
    const log = readAgentRecording("codexReconnectThenComplete")
      .split("\n")
      .filter((line) => !line.includes('"type":"turn.completed"'))
      .join("\n");
    expect(classifyAgentFailure(log)).toBe("other");
  });

  it("classifies the recorded claude-code not-logged-in result as auth", () => {
    expect(classifyAgentFailure(readAgentRecording("claudeNotLoggedIn"))).toBe("auth");
  });

  it("classifies a claude-code errored result by its HTTP status (typed: not recorded yet)", () => {
    expect(
      classifyAgentFailure('{"type":"result","is_error":true,"api_error_status":429,"result":"API Error"}'),
    ).toBe("rate_limit");
    expect(
      classifyAgentFailure('{"type":"result","is_error":true,"api_error_status":401,"result":"API Error"}'),
    ).toBe("auth");
    expect(classifyAgentFailure('{"type":"result","is_error":false,"result":"Done."}')).toBe("none");
  });

  it("classifies rate limits and timeouts (typed: no codex recording of either yet)", () => {
    expect(
      classifyAgentFailure('{"type":"error","message":"Rate limit exceeded (429), retry later"}'),
    ).toBe("rate_limit");
    expect(classifyAgentFailure('{"type":"turn.failed","error":{"message":"request timed out"}}')).toBe(
      "timeout",
    );
  });

  it("falls back to other for an unrecognized error", () => {
    expect(classifyAgentFailure('{"type":"error","message":"disk full"}')).toBe("other");
  });

  it("prefers a specific reason over a generic one regardless of order", () => {
    const log = [
      '{"type":"error","message":"something odd happened"}',
      '{"type":"turn.failed","error":{"message":"unauthorized: refresh token already used"}}',
    ].join("\n");
    expect(classifyAgentFailure(log)).toBe("auth");
  });

  it("tolerates >-prefixed and noise lines", () => {
    const log = ["  some plain log line", "  > " + AUTH_FAILURE_LOG.split("\n")[2]].join("\n");
    expect(classifyAgentFailure(log)).toBe("auth");
  });
});

describe("parseTokenUsage", () => {
  it("extracts usage from a recorded turn.completed", () => {
    expect(parseTokenUsage(SUCCESS_LOG)).toEqual({
      inputTokens: 69764,
      cachedInputTokens: 58624,
      outputTokens: 746,
      reasoningOutputTokens: 0,
    });
  });

  it("returns the LAST turn.completed when several are present", () => {
    const log = [
      '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":2,"reasoning_output_tokens":0}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":50,"output_tokens":20,"reasoning_output_tokens":5}}',
    ].join("\n");
    expect(parseTokenUsage(log)?.inputTokens).toBe(100);
  });

  it("returns undefined when no usage line is present", () => {
    expect(parseTokenUsage(AUTH_FAILURE_LOG)).toBeUndefined();
  });

  it("defaults missing sub-fields to 0", () => {
    expect(parseTokenUsage('{"type":"turn.completed","usage":{"input_tokens":42}}')).toEqual({
      inputTokens: 42,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
  });
});
