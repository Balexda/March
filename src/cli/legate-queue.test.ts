/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { formatQueue } from "./legate-queue.js";

describe("formatQueue (#592 march legate queue)", () => {
  const body = {
    ok: true,
    profile: "march",
    last_tick_at: "2026-11-19T00:00:00.000Z",
    smithy_ok: true,
    queue: { dispatchable: 0, blocked: 3, total: 9 },
    checkout: { ok: true, defaultBranch: "main", head: "03d9486abcdef0123", behind: 0, at: "2026-11-19T00:00:00.000Z" },
    items: [
      {
        path: "specs/x/02-spawn.tasks.md",
        rowId: "S1",
        command: "smithy.forge",
        sliceId: "x-us2-s1-forge",
        decision: "archived_closed",
        heldBy: { sliceId: "x-us2-s1-forge", matchedOn: "id", prNumber: 333 },
      },
      { path: "specs/y.tasks.md", rowId: "S2", command: "smithy.forge", sliceId: "y-forge", decision: "spawn_cap" },
    ],
  };

  it("lists each row's decision, holder and the release hint", () => {
    const out = formatQueue(body);
    expect(out).toContain("march: dispatchable=0 blocked=3 total=9");
    expect(out).toContain("checkout: main @ 03d9486abcde, 0 behind, synced");
    expect(out).toMatch(/archived_closed\s+02-spawn\.tasks\.md#S1 forge\s+x-us2-s1-forge\s+held by x-us2-s1-forge PR #333/);
    expect(out).toMatch(/spawn_cap\s+y\.tasks\.md#S2 forge\s+y-forge/);
    expect(out).toContain("march legate requeue <held-by slice> --profile march");
  });

  it("prints each row's reason and groups blocked rows by what they wait on (queue waitsOn)", () => {
    const out = formatQueue({
      ...body,
      queue: { ...body.queue, stalledFrontier: 1, blockedOnStalled: 2 },
      items: [
        {
          ...body.items[0],
          node: "specs/x/02-spawn.tasks.md#S1",
          reason: "PR #333 closed unmerged (x-us2-s1-forge). To retry: march legate requeue x-us2-s1-forge --profile march",
          stalled: true,
        },
        { path: "docs/r.rfc.md", rowId: "M4", command: null, sliceId: null, node: "docs/r.rfc.md#M4", decision: "not_actionable", reason: "needs authoring", stalled: true },
      ],
      blocked: [
        { node: "specs/x/x.spec.md#US3", stalled: true, waitsOn: [{ node: "specs/x/02-spawn.tasks.md#S1", decision: "archived_closed", stalled: true }] },
        { node: "docs/r.rfc.md#M5", stalled: true, waitsOn: [{ node: "specs/x/02-spawn.tasks.md#S1", decision: "archived_closed", stalled: true }] },
        { node: "docs/q.rfc.md#M2", stalled: false, waitsOn: [] },
      ],
    });
    expect(out).toContain("stalled=1 (2 blocked rows behind them)");
    expect(out).toContain("STALLED: PR #333 closed unmerged");
    expect(out).toMatch(/not_actionable\s+r\.rfc\.md#M4/);
    expect(out).toContain("2 wait on 02-spawn.tasks.md#S1 (archived_closed, stalled): x.spec.md#US3, r.rfc.md#M5");
    expect(out).toContain("1 with no pending frontier dependency: q.rfc.md#M2");
    expect(out).not.toContain("<held-by slice>");
  });

  it("still says what blocked rows wait on when the frontier has no rows", () => {
    const out = formatQueue({
      ...body,
      items: [],
      blocked: [{ node: "docs/q.rfc.md#M2", stalled: false, waitsOn: [] }],
    });
    expect(out).toContain("no dependency-free plan rows.");
    expect(out).toContain("1 with no pending frontier dependency: q.rfc.md#M2");
  });

  it("reports an unreadable smithy and an unknown checkout", () => {
    const out = formatQueue({ ok: true, by_profile: { smithy: { smithy_ok: false, checkout: null, items: [] } } });
    expect(out).toContain("checkout: unknown");
    expect(out).toContain("smithy status could not be read");
  });

  it("shows a failed sync", () => {
    const out = formatQueue({ ...body, checkout: { ok: false, defaultBranch: "main", head: "abc", behind: 4, error: "fetch failed" } });
    expect(out).toContain("4 behind, sync FAILED: fetch failed");
  });
});
