/**
 * Plain-text rendering of Hatchery's `GET /parked` body for
 * `march hatchery parked`: per profile, how many parked failed spawns there are
 * and what their kept worktrees hold. `dirty` parks hold uncommitted changes (an
 * applied worker patch nobody committed); the parking cap never removes them and
 * nothing recovers them, so this listing is where they are seen. Pure, so it is
 * unit-testable without a running Hatchery.
 */
import type { ParkedListing } from "../hatchery/service/client.js";

export function formatParkedListing(body: ParkedListing, options: { readonly rows?: boolean } = {}): string {
  const lines: string[] = [];
  const profiles = Object.keys(body.profiles ?? {}).sort();
  if (profiles.length === 0) return "No parked spawns.\n";
  lines.push("PROFILE".padEnd(12) + "TOTAL".padStart(6) + "DIRTY".padStart(7) + "CLEAN".padStart(7) + "MISSING".padStart(9) + "OTHER".padStart(7));
  for (const p of profiles) {
    const s = body.profiles[p];
    lines.push(p.padEnd(12) + String(s.total).padStart(6) + String(s.dirty).padStart(7) + String(s.clean).padStart(7)
      + String(s.missing).padStart(9) + String(s.foreign + s.unknown).padStart(7));
  }
  if (options.rows) {
    lines.push("");
    if (body.parked.length === 0) lines.push("(no matching parks)");
    for (const r of body.parked) {
      lines.push(`${r.spawnId}  ${r.profile}  ${r.worktree}  ${r.sliceId}  ${r.failureClass}  ${r.parkedAt}`);
      if (r.parkedWorktreePath) lines.push(`    ${r.parkedWorktreePath}`);
    }
  }
  lines.push("", `as of ${body.at}`);
  return lines.join("\n") + "\n";
}
