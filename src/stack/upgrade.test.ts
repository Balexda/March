/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import { CASTRA_TOKEN_ENV } from "../castra/config.js";
import { MARCH_SERVICES } from "./services.js";
import { formatUpgradeWait, stackUpgrade, upgradeSucceeded } from "./upgrade.js";
import type { ServiceStatus, StackStatus } from "./status.js";
import type { ResolvedToken } from "./up.js";

const locateAll = (b: string) => `/repo/docker/${b}`;
const stubToken: ResolvedToken = { token: "tok-123", source: "file" };

/** Record every docker invocation so order + flags can be asserted. */
function recorder() {
  const calls: { args: string[]; token?: string }[] = [];
  const run = (_file: string, args: string[], env?: NodeJS.ProcessEnv) => {
    calls.push({ args, token: env?.[CASTRA_TOKEN_ENV] });
  };
  return { calls, run };
}

describe("stackUpgrade — recreate", () => {
  it("force-recreates every service in dependency order, never building", async () => {
    const { calls, run } = recorder();

    const result = await stackUpgrade({
      run,
      locate: locateAll,
      resolveToken: () => stubToken,
    });

    expect(result.services.map((s) => s.service)).toEqual(
      MARCH_SERVICES.map((s) => s.name),
    );
    expect(result.services.every((s) => s.outcome === "upgraded")).toBe(true);

    // Every call is a force-recreate that never builds; nothing is a `docker build`.
    expect(calls.every((c) => c.args[0] === "compose")).toBe(true);
    expect(calls.some((c) => c.args.includes("build"))).toBe(false);
    expect(calls.every((c) => c.args.includes("--force-recreate"))).toBe(true);
    expect(calls.every((c) => c.args.includes("--no-build"))).toBe(true);

    // One recreate per service, walked in declared (dependency) order, each
    // carrying the shared token.
    expect(calls).toHaveLength(MARCH_SERVICES.length);
    const order = calls.map(
      (c) => c.args[c.args.indexOf("-f") + 1].match(/docker\/(.+)\.docker-compose/)![1],
    );
    expect(order).toEqual(MARCH_SERVICES.map((s) => s.name));
    expect(calls.every((c) => c.token === "tok-123")).toBe(true);
  });
});

describe("stackUpgrade — --service", () => {
  it("upgrades only the named service", async () => {
    const { calls, run } = recorder();
    const result = await stackUpgrade({
      service: "herald",
      run,
      locate: locateAll,
      resolveToken: () => stubToken,
    });
    expect(result.services.map((s) => s.service)).toEqual(["herald"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.join(" ")).toContain("herald");
  });

  it("reports an unknown service without touching anything or resolving a token", async () => {
    const run = vi.fn();
    const resolveToken = vi.fn(() => stubToken);
    const result = await stackUpgrade({
      service: "nope",
      run,
      locate: locateAll,
      resolveToken,
    });
    expect(result.unknownService).toBe("nope");
    expect(result.services).toEqual([]);
    expect(result.token).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    // Unknown service is rejected before the token is resolved/persisted.
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it("refuses a single-service upgrade when only a freshly generated token exists", async () => {
    const run = vi.fn();
    const result = await stackUpgrade({
      service: "castra",
      run,
      locate: locateAll,
      // No shared token to reuse — resolver had to mint one.
      resolveToken: () => ({ token: "fresh", source: "generated" }),
    });
    expect(result.partialUpgradeTokenError).toContain("castra");
    expect(result.partialUpgradeTokenError).toContain(CASTRA_TOKEN_ENV);
    expect(result.services).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("allows a single-service upgrade when a shared token already exists", async () => {
    const { calls, run } = recorder();
    const result = await stackUpgrade({
      service: "castra",
      run,
      locate: locateAll,
      // source "file"/"env" means a shared token is already in play.
      resolveToken: () => stubToken,
    });
    expect(result.partialUpgradeTokenError).toBeUndefined();
    expect(result.services.map((s) => s.service)).toEqual(["castra"]);
    expect(calls.every((c) => c.token === "tok-123")).toBe(true);
  });
});

describe("stackUpgrade — failure handling", () => {
  it("reports a recreate failure and keeps going", async () => {
    const run = (_file: string, args: string[]) => {
      if (
        args.includes("/repo/docker/brood.docker-compose.yml") &&
        args.includes("--force-recreate")
      ) {
        throw new Error("port in use");
      }
    };

    const result = await stackUpgrade({
      run,
      locate: locateAll,
      resolveToken: () => stubToken,
    });

    const brood = result.services.find((s) => s.service === "brood");
    expect(brood?.outcome).toBe("failed");
    expect(brood?.detail).toContain("port in use");
    // The other services still upgraded.
    expect(
      result.services.filter((s) => s.outcome === "upgraded"),
    ).toHaveLength(MARCH_SERVICES.length - 1);
  });

  it("fails a service whose compose file cannot be located", async () => {
    const { run } = recorder();
    const result = await stackUpgrade({
      run,
      locate: () => null,
      resolveToken: () => stubToken,
    });
    expect(result.services.every((s) => s.outcome === "failed")).toBe(true);
    expect(result.services[1].detail).toContain("could not locate");
  });
});


describe("stackUpgrade — waits for the stack to be ready", () => {
  const svc = (service: string, over: Partial<ServiceStatus> = {}): ServiceStatus => ({
    service, port: 1, container: "running", reachable: "ok", token: "n/a", healthy: true, issues: [], ...over,
  });
  /** A fake clock the injected sleep advances, so the bound is exercised without real time. */
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  }
  const recreate = { run: () => {}, locate: locateAll, resolveToken: () => stubToken };

  it("fails the upgrade when a service never becomes ready, after the bound", async () => {
    const c = clock();
    let reads = 0;
    const status = async (): Promise<StackStatus> => {
      reads++;
      const services = MARCH_SERVICES.map((s) => s.name === "hatchery"
        ? svc("hatchery", { healthy: false, readiness: "down", issues: ["not ready: dispatch backend codex cannot start: spawn image march-spawn-codex:latest is not built"] })
        : svc(s.name, { build: { version: "0.3.7", commit: "a".repeat(40), built_at: null } }));
      return { services, healthy: false };
    };
    const result = await stackUpgrade({ ...recreate, wait: { timeoutMs: 10_000, intervalMs: 2_000, status, ...c } });

    expect(result.services.every((s) => s.outcome === "upgraded")).toBe(true);
    expect(upgradeSucceeded(result)).toBe(false);
    expect(result.wait!.waitedMs).toBe(10_000);
    expect(reads).toBe(6); // t = 0, 2, 4, 6, 8, 10 s
    const hatchery = result.wait!.services.find((s) => s.service === "hatchery")!;
    expect(hatchery).toMatchObject({ ready: false, readiness: "down" });
    const text = formatUpgradeWait(result.wait!).join("\n");
    expect(text).toContain("✗ hatchery: not ready after 10s");
    expect(text).toContain("spawn image march-spawn-codex:latest is not built");
    expect(text).toContain("✓ legate: ready (v0.3.7, aaaaaaaa)");
    expect(text).toContain("Stack: NOT READY (1 of");
  });

  it("succeeds as soon as every recreated service is ready, reporting degraded ones", async () => {
    const c = clock();
    let reads = 0;
    const status = async (): Promise<StackStatus> => {
      reads++;
      // Hatchery is still starting on the first read, then ready but degraded.
      const services = MARCH_SERVICES.map((s) => s.name !== "hatchery" ? svc(s.name)
        : reads === 1 ? svc("hatchery", { healthy: false, reachable: "unreachable", issues: ["not reachable on port 8080"] })
        : svc("hatchery", { readiness: "degraded", issues: ["degraded: the last 2 spawns failed (worker_exit)"] }));
      return { services, healthy: true };
    };
    const result = await stackUpgrade({ ...recreate, wait: { timeoutMs: 60_000, status, ...c } });
    expect(upgradeSucceeded(result)).toBe(true);
    expect(reads).toBe(2);
    expect(formatUpgradeWait(result.wait!).join("\n")).toContain("! hatchery: ready, degraded");
  });

  it("bounds each read's docker inspections by the remaining budget (sync calls cannot be interrupted)", async () => {
    const c = clock();
    const seen: (number | undefined)[] = [];
    const status = async (o: { dockerTimeoutMs?: number }): Promise<StackStatus> => {
      seen.push(o.dockerTimeoutMs);
      await c.sleep(4_000); // a slow read eats budget
      return { services: [svc("hatchery", { healthy: false })], healthy: false };
    };
    const result = await stackUpgrade({ ...recreate, service: "hatchery", wait: { timeoutMs: 10_000, intervalMs: 1_000, status, ...c } });
    expect(upgradeSucceeded(result)).toBe(false);
    expect(seen[0]).toBe(Math.floor(10_000 / (2 * MARCH_SERVICES.length)));
    // Later reads get smaller shares, never below the 250 ms floor.
    expect(seen.every((t, i) => i === 0 || t! <= seen[i - 1]!)).toBe(true);
    expect(Math.min(...(seen as number[]))).toBeGreaterThanOrEqual(250);
  });

  it("waits only for the services it recreated, and a 0 bound checks once", async () => {
    const c = clock();
    const status = vi.fn(async (): Promise<StackStatus> => ({
      services: [svc("hatchery"), svc("legate", { healthy: false, issues: ["container is stopped"] })], healthy: false,
    }));
    const result = await stackUpgrade({
      ...recreate, service: "hatchery", wait: { timeoutMs: 0, status, ...c },
    });
    expect(status).toHaveBeenCalledTimes(1);
    expect(result.wait!.services.map((s) => s.service)).toEqual(["hatchery"]);
    expect(upgradeSucceeded(result)).toBe(true);
  });

  it("does not wait for a service whose recreate failed; the failure alone fails the upgrade", async () => {
    const c = clock();
    const status = vi.fn(async (): Promise<StackStatus> => ({ services: [], healthy: false }));
    const result = await stackUpgrade({
      ...recreate, service: "hatchery", run: () => { throw new Error("no such image"); }, wait: { status, ...c },
    });
    expect(result.wait!.services).toEqual([]);
    expect(status).not.toHaveBeenCalled();
    expect(upgradeSucceeded(result)).toBe(false);
  });
});
