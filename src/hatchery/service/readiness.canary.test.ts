/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import {
  CANARY_STALE_INTERVALS,
  deriveReadiness,
  SpawnWindow,
  type BackendReadiness,
  type CanaryReadinessInput,
} from "./readiness.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ready: BackendReadiness = {
  ready: true, dispatch: true, image: { name: "img", present: true }, toolchain_images: {},
  credential: { present: true, missing: [] }, problems: [],
};
const base = {
  daemon: { ok: true, server_version: "28.0.0", error: null },
  castra: true,
  github: { ok: true, source: "tessera" as const, reason: null },
  spawns: new SpawnWindow().snapshot(),
  dispatchBackend: "codex",
  backends: { codex: ready, "claude-code": { ...ready, dispatch: false } },
  now: NOW,
};

function canary(overrides: Partial<CanaryReadinessInput> = {}): CanaryReadinessInput {
  return {
    enabled: true, interval_seconds: 6 * 3600, running: null, latest: {}, last_success_at: {},
    booted_at: iso(NOW - HOUR), ...overrides,
  };
}

const passed = (at: number) => ({ ok: true, class: null, reason: "passed", finishedAt: iso(at) });
const failed = (cls: string, at: number) => ({ ok: false, class: cls, reason: "A credential is missing or was rejected.", finishedAt: iso(at) });

describe("the canary in /readyz", () => {
  it("a recent pass leaves readiness ok and reports the result", () => {
    const r = deriveReadiness({
      ...base,
      canary: canary({ latest: { codex: passed(NOW - HOUR) }, last_success_at: { codex: iso(NOW - HOUR) } }),
    });
    expect(r.state).toBe("ok");
    expect(r.reasons).toEqual([]);
    expect(r.canary?.backends.codex).toMatchObject({ ok: true, class: null, last_success_at: iso(NOW - HOUR) });
  });

  it("a failed dispatch-backend canary is degraded, never down, with a reason naming the class", () => {
    const r = deriveReadiness({
      ...base,
      canary: canary({ latest: { codex: failed("auth", NOW - HOUR) }, last_success_at: { codex: iso(NOW - 3 * HOUR) } }),
    });
    expect(r).toMatchObject({ ready: true, state: "degraded" });
    expect(r.reasons).toEqual(["the codex canary failed (auth): A credential is missing or was rejected."]);
  });

  it("a canary that has not passed for two intervals is degraded", () => {
    const interval = 6 * 3600;
    const lastPass = NOW - (CANARY_STALE_INTERVALS * interval * 1000 + HOUR);
    const r = deriveReadiness({
      ...base,
      canary: canary({ interval_seconds: interval, latest: { codex: passed(lastPass) }, last_success_at: { codex: iso(lastPass) } }),
    });
    expect(r.state).toBe("degraded");
    expect(r.reasons).toEqual(["the codex canary has not passed in 13h"]);
  });

  it("no canary yet is fine until two intervals after boot, then degraded", () => {
    expect(deriveReadiness({ ...base, canary: canary({ booted_at: iso(NOW - HOUR) }) }).state).toBe("ok");
    const r = deriveReadiness({ ...base, canary: canary({ booted_at: iso(NOW - 13 * HOUR) }) });
    expect(r.state).toBe("degraded");
    expect(r.reasons).toEqual(["no codex canary has passed since Hatchery started 13h ago"]);
  });

  it("with the timer off, only a failed canary counts, never staleness", () => {
    const old = canary({ enabled: false, interval_seconds: 0, booted_at: iso(NOW - 100 * HOUR) });
    expect(deriveReadiness({ ...base, canary: old }).state).toBe("ok");
    expect(deriveReadiness({ ...base, canary: { ...old, latest: { codex: failed("docker_error", NOW) } } }).state).toBe("degraded");
  });

  it("another backend's failed canary is reported but does not change the state", () => {
    const r = deriveReadiness({
      ...base,
      canary: canary({ latest: { codex: passed(NOW), "claude-code": failed("auth", NOW) }, last_success_at: { codex: iso(NOW) } }),
    });
    expect(r.state).toBe("ok");
    expect(r.canary?.backends["claude-code"]).toMatchObject({ ok: false, class: "auth" });
  });

  it("a failed canary does not lift a down state", () => {
    const r = deriveReadiness({ ...base, castra: false, canary: canary({ latest: { codex: failed("auth", NOW) } }) });
    expect(r.state).toBe("down");
  });

  it("without a canary runner the body has no canary field", () => {
    expect(deriveReadiness(base).canary).toBeUndefined();
  });
});
