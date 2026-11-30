/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { checkHatcheryReadiness } from "./hatchery-readiness.js";
import type { DoctorContext, HatcheryReadyzAnswer } from "../context.js";

const backend = (dispatch: boolean) => ({
  ready: true, dispatch, image: { name: "img", present: true }, toolchain_images: {},
  credential: { present: true, missing: [] }, problems: [],
});

const body = (canaryBackends: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  ready: true, state: "ok", docker: true, daemon: { ok: true, server_version: "28.0.0", error: null },
  castra: true, github: { ok: true, source: "tessera", reason: null },
  spawns: { consecutive_failures: 0 }, dispatch_backend: "codex",
  backends: { codex: backend(true), "claude-code": backend(false) },
  canary: { enabled: true, interval_seconds: 21600, running: false, backends: canaryBackends },
  reasons: [], ...over,
});

const result = (ok: boolean, cls: string | null) => ({
  ok, class: cls, reason: ok ? "passed" : "A credential is missing or was rejected (Tessera, or the agent's login).",
  finished_at: "2026-11-29T12:00:00.000Z", last_success_at: null,
});

const run = async (b: unknown) =>
  (await checkHatcheryReadiness({ profiles: [], hatchery: { readyz: async () => ({ answered: true, status: 200, body: b }) as HatcheryReadyzAnswer } } as unknown as DoctorContext)).findings;

describe("doctor: hatchery-readiness reads the canary", () => {
  it("a passing canary adds nothing", async () => {
    const findings = await run(body({ codex: result(true, null) }));
    expect(findings).toEqual([expect.objectContaining({ severity: "pass" })]);
  });

  it("a failed dispatch-backend canary fails the check, with the fix for its class", async () => {
    const findings = await run(body({ codex: result(false, "auth") }, {
      state: "degraded", reasons: ["the codex canary failed (auth): A credential is missing or was rejected (Tessera, or the agent's login)."],
    }));
    expect(findings).toEqual([expect.objectContaining({
      title: "canary codex", severity: "fail",
      detail: expect.stringContaining("the codex canary spawn failed (auth)"),
      remedy: expect.stringContaining("codex login"),
    })]);
  });

  it("another backend's failed canary is a warning", async () => {
    const findings = await run(body({ codex: result(true, null), "claude-code": result(false, "docker_error") }));
    expect(findings.map((f) => [f.title, f.severity])).toEqual([["Hatchery", "pass"], ["canary claude-code", "warn"]]);
  });

  it("a stale canary is a warning named from the readiness reason", async () => {
    const findings = await run(body({}, { state: "degraded", reasons: ["the codex canary has not passed in 13h"] }));
    expect(findings).toEqual([
      expect.objectContaining({ title: "Hatchery", severity: "pass" }),
      expect.objectContaining({ title: "canary", severity: "warn", detail: "the codex canary has not passed in 13h", remedy: "march hatchery canary" }),
    ]);
  });
});
