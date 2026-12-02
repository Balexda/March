/**
 * Plain-text rendering of a finished canary run for `march hatchery canary` and
 * `march upgrade`: one line per backend, with the class and its fixed text when
 * it failed. Pure, so it is unit-testable without a running Hatchery.
 */
import type { CanaryRun } from "../hatchery/service/canary-runner.js";

const DETAIL_TEXT: Readonly<Record<string, string>> = {
  credential_missing: "the backend's agent credential is not present in Hatchery",
  canary_line_missing: "the patch did not carry the canary line",
  worker_crashed: "the canary's worker thread ended before reporting",
};

/** True when every backend in the run passed (an empty run did not pass). */
export function canaryRunPassed(run: CanaryRun): boolean {
  return run.results.length > 0 && run.results.every((r) => r.ok);
}

export function formatCanaryRun(run: CanaryRun): string[] {
  const lines: string[] = [];
  for (const r of run.results) {
    const seconds = Math.max(0, Math.round(r.durationMs / 1000));
    if (r.ok) {
      lines.push(`✓ canary ${r.backend}: passed in ${seconds}s`);
      continue;
    }
    lines.push(`✗ canary ${r.backend}: failed (${r.class ?? "other"}${r.stage ? `, at ${r.stage}` : ""}) after ${seconds}s`);
    lines.push(`    ${r.reason}`);
    if (r.detail) lines.push(`    ${DETAIL_TEXT[r.detail] ?? r.detail}`);
  }
  if (run.results.length === 0) lines.push("✗ canary: no backend ran");
  lines.push(canaryRunPassed(run) ? "Canary: PASSED" : "Canary: FAILED (march logs hatchery; re-run with march hatchery canary)");
  return lines;
}

/**
 * The canary step of `march upgrade`: when Hatchery was recreated and is ready,
 * run one canary and report it; a failure fails the upgrade. Skipped (and not a
 * failure) when Hatchery was not recreated or the operator passed `--no-canary`;
 * a Hatchery that is not ready already fails the upgrade.
 */
export async function upgradeCanaryStep(
  wait: { readonly services: readonly { readonly service: string; readonly ready: boolean }[] } | undefined,
  opts: { readonly enabled: boolean; readonly run: () => Promise<CanaryRun> },
): Promise<{ readonly lines: string[]; readonly failed: boolean }> {
  const hatchery = wait?.services.find((s) => s.service === "hatchery");
  if (!opts.enabled || !hatchery) return { lines: [], failed: false };
  if (!hatchery.ready) return { lines: ["- canary: skipped, Hatchery is not ready"], failed: false };
  try {
    const run = await opts.run();
    return { lines: formatCanaryRun(run), failed: !canaryRunPassed(run) };
  } catch (err) {
    return { lines: [`✗ canary: ${err instanceof Error ? err.message : String(err)}`], failed: true };
  }
}
