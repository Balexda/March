/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { canaryRunPassed, formatCanaryRun, upgradeCanaryStep } from "./hatchery-canary.js";
import type { CanaryRun } from "../hatchery/service/canary-runner.js";
import type { CanaryResult } from "../hatchery/canary.js";

const r = (backend: string, over: Partial<CanaryResult> = {}): CanaryResult => ({
  backend, ok: true, class: null, reason: "passed", detail: null, exitCode: 0, stage: null, spawnId: "canary-x",
  startedAt: "", finishedAt: "", durationMs: 41_600, ...over,
});
const run = (results: CanaryResult[]): CanaryRun => ({ id: "1", trigger: "demand", backends: results.map((x) => x.backend), startedAt: "", finishedAt: "", results });

describe("formatCanaryRun", () => {
  it("prints one line per passing backend and PASSED", () => {
    expect(formatCanaryRun(run([r("codex")]))).toEqual(["✓ canary codex: passed in 42s", "Canary: PASSED"]);
    expect(canaryRunPassed(run([r("codex")]))).toBe(true);
  });

  it("prints the class, stage, fixed reason and detail of a failure", () => {
    const failed = r("codex", { ok: false, class: "extraction_rejected", stage: "container_run", reason: "Spawn output did not yield an eligible patch.", detail: "canary_line_missing" });
    expect(formatCanaryRun(run([failed]))).toEqual([
      "✗ canary codex: failed (extraction_rejected, at container_run) after 42s",
      "    Spawn output did not yield an eligible patch.",
      "    the patch did not carry the canary line",
      "Canary: FAILED (march logs hatchery; re-run with march hatchery canary)",
    ]);
    expect(canaryRunPassed(run([r("claude-code"), failed]))).toBe(false);
  });

  it("an empty run did not pass", () => {
    expect(canaryRunPassed(run([]))).toBe(false);
  });
});

describe("upgradeCanaryStep", () => {
  const ready = { services: [{ service: "castra", ready: true }, { service: "hatchery", ready: true }] };
  const never = async (): Promise<CanaryRun> => { throw new Error("must not run"); };

  it("runs once Hatchery was recreated and is ready, and a failure fails the upgrade", async () => {
    const ok = await upgradeCanaryStep(ready, { enabled: true, run: async () => run([r("codex")]) });
    expect(ok).toEqual({ lines: ["✓ canary codex: passed in 42s", "Canary: PASSED"], failed: false });
    const bad = await upgradeCanaryStep(ready, { enabled: true, run: async () => run([r("codex", { ok: false, class: "auth" })]) });
    expect(bad.failed).toBe(true);
  });

  it("an unreachable canary route fails the upgrade with its message", async () => {
    const res = await upgradeCanaryStep(ready, { enabled: true, run: async () => { throw new Error("POST /canary is 404"); } });
    expect(res).toEqual({ lines: ["✗ canary: POST /canary is 404"], failed: true });
  });

  it("is skipped with --no-canary, when Hatchery was not recreated, or is not ready", async () => {
    expect(await upgradeCanaryStep(ready, { enabled: false, run: never })).toEqual({ lines: [], failed: false });
    expect(await upgradeCanaryStep({ services: [{ service: "legate", ready: true }] }, { enabled: true, run: never })).toEqual({ lines: [], failed: false });
    expect(await upgradeCanaryStep(undefined, { enabled: true, run: never })).toEqual({ lines: [], failed: false });
    expect(await upgradeCanaryStep({ services: [{ service: "hatchery", ready: false }] }, { enabled: true, run: never }))
      .toEqual({ lines: ["- canary: skipped, Hatchery is not ready"], failed: false });
  });
});
