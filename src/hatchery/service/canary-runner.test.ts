/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { CANARY_STARTUP_DELAY_MS, CanaryRunner, canaryBackends } from "./canary-runner.js";
import type { CanaryResult } from "../canary.js";
import type { CanaryWorkerRequest } from "./types.js";

function result(backend: string, ok: boolean, at = "2026-11-29T12:00:00.000Z"): CanaryResult {
  return {
    backend, ok, class: ok ? null : "auth", reason: ok ? "passed" : "A credential is missing or was rejected.",
    detail: null, exitCode: 0, stage: ok ? null : "container_run", spawnId: "canary-x",
    startedAt: at, finishedAt: at, durationMs: 1,
  };
}

/** An executor whose runs finish only when the test releases them. */
function gatedExecutor(outcomes: Record<string, boolean>) {
  const calls: CanaryWorkerRequest[] = [];
  let release: (() => void) | undefined;
  let gate = new Promise<void>((r) => (release = r));
  return {
    calls,
    release: () => {
      release?.();
      gate = new Promise<void>((r) => (release = r));
    },
    executor: async (req: CanaryWorkerRequest) => {
      calls.push(req);
      await gate;
      return result(req.backend, outcomes[req.backend] ?? true);
    },
  };
}

describe("CanaryRunner", () => {
  it("runs each backend in turn, never two at once, and keeps the latest result and last success", async () => {
    const gated = gatedExecutor({ codex: true, "claude-code": false });
    const runner = new CanaryRunner({ executor: gated.executor, intervalSeconds: 0, timeoutSeconds: 30 });
    const started = runner.start("demand", ["codex", "claude-code"]);
    await Promise.resolve();
    expect(gated.calls.map((c) => c.backend)).toEqual(["codex"]);
    expect(gated.calls[0]!.timeoutMs).toBe(30_000);
    gated.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(gated.calls.map((c) => c.backend)).toEqual(["codex", "claude-code"]);
    gated.release();
    const run = await started.done;
    expect(run.results.map((r) => [r.backend, r.ok])).toEqual([["codex", true], ["claude-code", false]]);
    const status = runner.status();
    expect(status.running).toBeNull();
    expect(status.last_run?.id).toBe(run.id);
    expect(Object.keys(status.latest).sort()).toEqual(["claude-code", "codex"]);
    expect(status.last_success_at).toEqual({ codex: "2026-11-29T12:00:00.000Z" });
  });

  it("a request while a run is going joins it when that run covers the backends asked for", async () => {
    const gated = gatedExecutor({});
    const runner = new CanaryRunner({ executor: gated.executor, intervalSeconds: 0 });
    const first = runner.start("demand", ["codex", "claude-code"]);
    const second = runner.start("timer", ["claude-code"]);
    expect(second.joined).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    gated.release();
    await new Promise((r) => setTimeout(r, 0));
    gated.release();
    await first.done;
    expect(gated.calls.map((c) => c.backend)).toEqual(["codex", "claude-code"]);
  });

  it("a request for a backend the running run does not cover runs right after it, for that backend", async () => {
    const gated = gatedExecutor({ codex: true, "claude-code": false });
    const runner = new CanaryRunner({ executor: gated.executor, intervalSeconds: 0 });
    const first = runner.start("demand", ["claude-code"]);
    const second = runner.start("demand", ["codex"]);
    expect(second.joined).toBe(false);
    expect(second.run.id).not.toBe(first.run.id);
    // Never two at once: codex waits for the claude-code run.
    await Promise.resolve();
    expect(gated.calls.map((c) => c.backend)).toEqual(["claude-code"]);
    gated.release();
    await first.done;
    await new Promise((r) => setTimeout(r, 0));
    expect(gated.calls.map((c) => c.backend)).toEqual(["claude-code", "codex"]);
    gated.release();
    const run = await second.done;
    expect(run.results.map((r) => [r.backend, r.ok])).toEqual([["codex", true]]);
    expect(runner.status()).toMatchObject({ running: null, last_run: { id: second.run.id } });
  });

  it("a demand run for some backends does not postpone the timer's run", async () => {
    let now = Date.parse("2026-11-29T00:00:00Z");
    const env = { CODEX_HOME: "/nonexistent" } as NodeJS.ProcessEnv;
    const runner = new CanaryRunner({ executor: async (r) => result(r.backend, true), intervalSeconds: 3600, now: () => now, env });
    now += CANARY_STARTUP_DELAY_MS;
    await runner.start("timer").done;
    now += 3000_000;
    // A claude-code-only check just before the interval ends.
    await runner.start("demand", ["claude-code"]).done;
    now += 600_000;
    expect(runner.due()).toBe(true);
  });

  it("defaults to the backends with a credential, else the dispatch backend", () => {
    const none = { PATH: "/usr/bin" };
    expect(canaryBackends(none)).not.toContain("claude-code");
    const runner = new CanaryRunner({ executor: async (r) => result(r.backend, true), intervalSeconds: 0, env: none });
    const run = runner.start("demand").run;
    expect(run.backends.length).toBeGreaterThan(0);
  });

  it("is due after the startup delay, then once per interval, and never with the timer off", async () => {
    let now = Date.parse("2026-11-29T00:00:00Z");
    const runner = new CanaryRunner({ executor: async (r) => result(r.backend, true), intervalSeconds: 3600, now: () => now });
    expect(runner.due()).toBe(false);
    now += CANARY_STARTUP_DELAY_MS;
    expect(runner.due()).toBe(true);
    await runner.start("timer", ["codex"]).done;
    expect(runner.due()).toBe(false);
    now += 3600_000;
    expect(runner.due()).toBe(true);
    const off = new CanaryRunner({ executor: async (r) => result(r.backend, true), intervalSeconds: 0, now: () => now + 10 * 3600_000 });
    expect(off.due()).toBe(false);
    expect(off.status().enabled).toBe(false);
  });

  it("reads the interval and timeout from the environment", () => {
    const runner = new CanaryRunner({
      executor: async (r) => result(r.backend, true),
      env: { MARCH_HATCHERY_CANARY_INTERVAL_SECONDS: "0", MARCH_HATCHERY_CANARY_TIMEOUT_SECONDS: "120" },
    });
    expect(runner.intervalSeconds).toBe(0);
    expect(runner.timeoutSeconds).toBe(120);
    expect(new CanaryRunner({ executor: async (r) => result(r.backend, true), env: {} }).intervalSeconds).toBe(21600);
  });
});
