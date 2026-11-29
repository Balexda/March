/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { formatParkedListing } from "./hatchery-parked.js";

describe("formatParkedListing", () => {
  const body = {
    ok: true as const,
    at: "2026-11-29T07:00:00.000Z",
    profiles: {
      smithy: { total: 221, dirty: 20, clean: 190, missing: 11, foreign: 0, unknown: 0 },
      march: { total: 242, dirty: 22, clean: 218, missing: 1, foreign: 0, unknown: 1 },
    },
    parked: [
      { spawnId: "20260705-6bd828", sliceId: "x-us4-s2-forge", profile: "march", failureClass: "legacy:steward_send:castra_error",
        legacy: true, parkedAt: "2026-07-05T00:00:00.000Z", stage: "steward_send", parkedWorktreePath: "/wt/x-parked", parkedBranch: "parked/x",
        worktree: "dirty" as const },
    ],
  };

  it("prints one summary line per profile, sorted, with the dirty count", () => {
    const out = formatParkedListing(body);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^PROFILE\s+TOTAL\s+DIRTY\s+CLEAN\s+MISSING\s+OTHER$/);
    expect(lines[1]).toMatch(/^march\s+242\s+22\s+218\s+1\s+1$/);
    expect(lines[2]).toMatch(/^smithy\s+221\s+20\s+190\s+11\s+0$/);
    expect(out).not.toContain("20260705-6bd828");
  });

  it("lists the matching parks and their worktree paths when asked", () => {
    const out = formatParkedListing(body, { rows: true });
    expect(out).toContain("20260705-6bd828  march  dirty  x-us4-s2-forge  legacy:steward_send:castra_error");
    expect(out).toContain("    /wt/x-parked");
  });

  it("says so when nothing is parked", () => {
    expect(formatParkedListing({ ok: true, at: "t", profiles: {}, parked: [] })).toBe("No parked spawns.\n");
  });
});
