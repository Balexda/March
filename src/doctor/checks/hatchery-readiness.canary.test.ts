/**
 * @l0 @deterministic @ci
 *
 * Every `/readyz` body here is produced by the service's own pure
 * `deriveReadiness`, the function the route returns, fed a canary runner status
 * whose results carry the canary's own fixed reasons. A change to the payload or
 * the reason wording reaches these tests.
 */
import { describe, expect, it } from "vitest";
import { checkHatcheryReadiness } from "./hatchery-readiness.js";
import type { DoctorContext, HatcheryReadyzAnswer } from "../context.js";
import {
  deriveReadiness,
  SpawnWindow,
  type BackendReadiness,
  type CanaryReadinessInput,
} from "../../hatchery/service/readiness.js";
import { canaryReason } from "../../hatchery/canary.js";
import type { LaunchFailureClass } from "../../hatchery/launch-failure.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const ready: BackendReadiness = {
  ready: true, dispatch: true, image: { name: "img", present: true }, toolchain_images: {},
  credential: { present: true, missing: [] }, problems: [],
};

const result = (cls: LaunchFailureClass | null, at: number) => ({
  ok: cls === null, class: cls, reason: canaryReason(cls), finishedAt: iso(at),
});

/** The route's body for a canary runner status, as JSON on the wire. */
function body(canary: Partial<CanaryReadinessInput>): unknown {
  const status: CanaryReadinessInput = {
    enabled: true, interval_seconds: 6 * 3600, running: null, latest: {}, last_success_at: {},
    booted_at: iso(NOW - HOUR), ...canary,
  };
  return JSON.parse(JSON.stringify(deriveReadiness({
    daemon: { ok: true, server_version: "28.0.0", error: null },
    castra: true,
    github: { ok: true, source: "tessera", reason: null },
    spawns: new SpawnWindow().snapshot(),
    dispatchBackend: "codex",
    backends: { codex: ready, "claude-code": { ...ready, dispatch: false } },
    canary: status,
    now: NOW,
  })));
}

const run = async (b: unknown) =>
  (await checkHatcheryReadiness({ profiles: [], hatchery: { readyz: async () => ({ answered: true, status: 200, body: b }) as HatcheryReadyzAnswer } } as unknown as DoctorContext)).findings;

describe("doctor: hatchery-readiness reads the canary", () => {
  it("a passing canary adds nothing", async () => {
    const findings = await run(body({ latest: { codex: result(null, NOW - HOUR) }, last_success_at: { codex: iso(NOW - HOUR) } }));
    expect(findings).toEqual([expect.objectContaining({ severity: "pass" })]);
  });

  it("a failed dispatch-backend canary fails the check, with the fix for its class", async () => {
    const findings = await run(body({ latest: { codex: result("auth", NOW - HOUR) } }));
    expect(findings).toEqual([expect.objectContaining({
      title: "canary codex", severity: "fail",
      detail: expect.stringContaining("the codex canary spawn failed (auth)"),
      remedy: expect.stringContaining("codex login"),
    })]);
  });

  it("another backend's failed canary is a warning", async () => {
    const findings = await run(body({
      latest: { codex: result(null, NOW - HOUR), "claude-code": result("docker_error", NOW - HOUR) },
      last_success_at: { codex: iso(NOW - HOUR) },
    }));
    expect(findings.map((f) => [f.title, f.severity])).toEqual([["Hatchery", "pass"], ["canary claude-code", "warn"]]);
  });

  it("a stale canary is a warning named from the readiness reason", async () => {
    const findings = await run(body({
      latest: { codex: result(null, NOW - 13 * HOUR) }, last_success_at: { codex: iso(NOW - 13 * HOUR) },
    }));
    expect(findings).toEqual([
      expect.objectContaining({ title: "Hatchery", severity: "pass" }),
      expect.objectContaining({ title: "canary", severity: "warn", detail: "the codex canary has not passed in 13h", remedy: "march hatchery canary" }),
    ]);
  });
});
