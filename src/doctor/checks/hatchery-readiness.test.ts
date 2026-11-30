/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { checkHatcheryReadiness } from "./hatchery-readiness.js";
import type { DoctorContext, HatcheryReadyzAnswer } from "../context.js";
import type { ProfileRecord } from "../../herald/profiles/types.js";

const backend = (over: Record<string, unknown> = {}) => ({
  ready: true, dispatch: false,
  image: { name: "march-spawn-codex:latest", present: true },
  toolchain_images: { jvm: { name: "march-spawn-codex-jvm:latest", present: false } },
  credential: { present: true, missing: [] }, problems: [],
  ...over,
});

const okBody = (over: Record<string, unknown> = {}) => ({
  ready: true, state: "ok", docker: true, daemon: { ok: true, server_version: "28.0.0", error: null },
  castra: true, github: { ok: true, source: "tessera", reason: null },
  spawns: { consecutive_failures: 0 }, dispatch_backend: "codex",
  backends: {
    codex: backend({ dispatch: true }),
    "claude-code": backend({ image: { name: "march-spawn-claude:latest", present: true } }),
  },
  reasons: [], ...over,
});

function ctx(answer: HatcheryReadyzAnswer, profiles: Partial<ProfileRecord>[] = []): DoctorContext {
  return { profiles, hatchery: { readyz: async () => answer } } as unknown as DoctorContext;
}

const run = async (answer: HatcheryReadyzAnswer, profiles?: Partial<ProfileRecord>[]) =>
  (await checkHatcheryReadiness(ctx(answer, profiles))).findings;

describe("doctor: hatchery-readiness", () => {
  it("passes when Hatchery is ready", async () => {
    const findings = await run({ answered: true, status: 200, body: okBody() });
    expect(findings).toEqual([expect.objectContaining({ severity: "pass", detail: expect.stringContaining("codex spawns can start") })]);
  });

  it("fails when Hatchery does not answer", async () => {
    const findings = await run({ answered: false, error: "ECONNREFUSED at http://localhost:8080" });
    expect(findings).toEqual([expect.objectContaining({ severity: "fail", detail: expect.stringContaining("ECONNREFUSED") })]);
  });

  it("fails on a body without a readiness state (an older Hatchery)", async () => {
    const findings = await run({ answered: true, status: 200, body: { status: "ok" } });
    expect(findings[0]).toMatchObject({ severity: "fail", remedy: "march upgrade --service hatchery" });
  });

  it("names the image to build when the dispatch backend's image is missing", async () => {
    const body = okBody({
      state: "down", ready: false,
      backends: { codex: backend({ dispatch: true, ready: false, image: { name: "march-spawn-codex:latest", present: false } }) },
    });
    const findings = await run({ answered: true, status: 503, body });
    expect(findings).toEqual([expect.objectContaining({
      title: "backend codex", severity: "fail", remedy: expect.stringContaining("npm run build:spawn-codex-image"),
    })]);
  });

  it("names the login to renew when the dispatch backend's credential is missing", async () => {
    const body = okBody({
      state: "down", ready: false,
      backends: { codex: backend({ dispatch: true, ready: false, credential: { present: false, missing: ["Codex credential directory"] } }) },
    });
    const findings = await run({ answered: true, status: 503, body });
    expect(findings).toEqual([expect.objectContaining({
      severity: "fail", detail: "agent credential missing: Codex credential directory", remedy: expect.stringContaining("codex login"),
    })]);
  });

  it("only warns for a backend the legate does not dispatch", async () => {
    const body = okBody({
      backends: {
        codex: backend({ dispatch: true }),
        "claude-code": backend({ ready: false, credential: { present: false, missing: ["ANTHROPIC_API_KEY"] } }),
      },
    });
    const findings = await run({ answered: true, status: 200, body });
    expect(findings.map((f) => [f.title, f.severity])).toEqual([["Hatchery", "pass"], ["backend claude-code", "warn"]]);
    expect(findings[1]!.remedy).toContain("ANTHROPIC_API_KEY");
  });

  it("fails a profile that pins a toolchain whose image is not built", async () => {
    const findings = await run({ answered: true, status: 200, body: okBody() }, [{ profile: "jvm-repo", toolchain: "jvm" }, { profile: "web", toolchain: "auto" }]);
    expect(findings).toContainEqual(expect.objectContaining({
      title: "jvm-repo", severity: "fail", remedy: expect.stringContaining("npm run build:spawn-codex-jvm-image"),
    }));
    expect(findings.some((f) => f.title === "web")).toBe(false);
  });

  it("fails on a daemon, Castra or GitHub outage, each with its fix", async () => {
    const body = okBody({
      state: "down", ready: false, docker: false, daemon: { ok: false, server_version: null, error: "timeout" },
      castra: false, github: { ok: false, source: "none", reason: "tessera:unconfigured" },
    });
    const findings = await run({ answered: true, status: 503, body });
    expect(findings.map((f) => [f.title, f.severity])).toEqual([["docker", "fail"], ["castra", "fail"], ["github", "fail"]]);
    expect(findings[0]!.detail).toContain("timeout");
    expect(findings[2]!.remedy).toContain("march tessera provision");
  });

  it("never reads a degraded state as a plain pass: unexplained reasons become warnings", async () => {
    const body = okBody({ state: "degraded", reasons: ["could not list local images, so the codex spawn image is unverified"] });
    const findings = await run({ answered: true, status: 200, body });
    expect(findings.map((f) => f.severity)).toEqual(["pass", "warn"]);
    expect(findings[1]!.detail).toContain("could not list local images");
  });
});
