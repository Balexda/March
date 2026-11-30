/**
 * Plain-text rendering of the legate's `GET /queue` body for
 * `march legate queue` (#592): one line per ready plan row, saying why it did or
 * did not dispatch on the last tick and which slice holds it back. Pure, so it
 * is unit-testable without a running legate.
 */

interface QueueRow {
  path?: string | null;
  rowId?: string | null;
  command?: string | null;
  sliceId?: string | null;
  decision?: string;
  heldBy?: { sliceId?: string; matchedOn?: string; prNumber?: number | null; stage?: string | null } | null;
  retryAt?: string;
  node?: string | null;
  reason?: string;
  stalled?: boolean;
}

interface WaitsOn {
  node?: string;
  decision?: string;
  reason?: string;
  stalled?: boolean;
}

interface BlockedRow {
  node?: string;
  waitsOn?: WaitsOn[];
  stalled?: boolean;
}

interface CheckoutStatus {
  ok?: boolean;
  defaultBranch?: string | null;
  head?: string | null;
  behind?: number | null;
  error?: string | null;
  at?: string | null;
}

interface ProfileQueue {
  last_tick_at?: string | null;
  smithy_ok?: boolean | null;
  queue?: { dispatchable?: number; blocked?: number; total?: number; stalledFrontier?: number; blockedOnStalled?: number };
  items?: QueueRow[];
  blocked?: BlockedRow[];
  checkout?: CheckoutStatus | null;
}

/** The decisions an operator can act on with `march legate requeue`. */
const RELEASABLE = new Set(["archived_closed", "archived_merged"]);

const nodeLabel = (node: string | undefined | null): string => (node ?? "").split("/").pop() || "(unknown)";

function rowLabel(row: QueueRow): string {
  if (!row.command && row.node) return nodeLabel(row.node);
  const file = (row.path ?? "").split("/").pop() || "(unknown)";
  const verb = (row.command ?? "").replace(/^smithy\./, "") || "?";
  return `${file}${row.rowId ? `#${row.rowId}` : ""} ${verb}`;
}

function heldByLabel(row: QueueRow): string {
  const h = row.heldBy;
  if (!h?.sliceId) return "";
  const pr = typeof h.prNumber === "number" ? ` PR #${h.prNumber}` : "";
  const stage = h.stage ? ` (${h.stage})` : "";
  const via = h.matchedOn && h.matchedOn !== "id" ? ` via ${h.matchedOn}` : "";
  return `held by ${h.sliceId}${pr}${stage}${via}`;
}

function checkoutLine(c: CheckoutStatus | null | undefined): string {
  if (!c) return "checkout: unknown (no sync recorded yet)";
  const head = c.head ? c.head.slice(0, 12) : "?";
  const behind = typeof c.behind === "number" ? `${c.behind} behind` : "behind ?";
  const state = c.ok === false ? `sync FAILED${c.error ? `: ${c.error}` : ""}` : "synced";
  return `checkout: ${c.defaultBranch ?? "?"} @ ${head}, ${behind}, ${state}${c.at ? ` (${c.at})` : ""}`;
}

/** Render one profile's queue as text lines. */
export function formatProfileQueue(profile: string, q: ProfileQueue): string[] {
  const lines: string[] = [];
  const queue = q.queue ?? {};
  const stalled =
    typeof queue.stalledFrontier === "number"
      ? ` stalled=${queue.stalledFrontier} (${queue.blockedOnStalled ?? 0} blocked rows behind them)`
      : "";
  lines.push(
    `${profile}: dispatchable=${queue.dispatchable ?? 0} blocked=${queue.blocked ?? 0} total=${queue.total ?? 0}${stalled}` +
      (q.last_tick_at ? ` (last tick ${q.last_tick_at})` : " (no tick yet)"),
  );
  lines.push(`  ${checkoutLine(q.checkout)}`);
  if (q.smithy_ok === false) {
    lines.push("  smithy status could not be read on the last tick — no per-item decisions.");
    return lines;
  }
  const items = q.items ?? [];
  if (items.length === 0) {
    lines.push("  no dependency-free plan rows.");
    lines.push(...blockedLines(q.blocked));
    return lines;
  }
  const width = Math.max(...items.map((r) => (r.decision ?? "").length));
  for (const row of items) {
    const parts = [(row.decision ?? "?").padEnd(width), rowLabel(row), row.sliceId ?? ""];
    const held = heldByLabel(row);
    if (held) parts.push(held);
    if (row.retryAt) parts.push(`retry at ${row.retryAt}`);
    lines.push(`  ${parts.join("  ")}`);
    if (row.reason) lines.push(`  ${" ".repeat(width)}  ${row.stalled ? "STALLED: " : ""}${row.reason}`);
  }
  lines.push(...blockedLines(q.blocked));
  // An engine with reasons names each lever on its row; an older one gets the hint.
  if (!items.some((r) => typeof r.reason === "string") && items.some((r) => RELEASABLE.has(r.decision ?? ""))) {
    lines.push(
      `  release an archived hold: march legate requeue <held-by slice> --profile ${profile}` +
        " (add --release-merged for an archived_merged hold)",
    );
  }
  return lines;
}

/** Group the layer-1 rows by the frontier node they wait on. */
function blockedLines(blocked: BlockedRow[] | undefined): string[] {
  if (!Array.isArray(blocked) || blocked.length === 0) return [];
  const groups = new Map<string, { entry: WaitsOn; rows: string[] }>();
  for (const row of blocked) {
    for (const w of row.waitsOn ?? []) {
      const key = w.node ?? "?";
      const g = groups.get(key) ?? { entry: w, rows: [] };
      g.rows.push(nodeLabel(row.node));
      groups.set(key, g);
    }
  }
  const lines = ["  blocked rows, by what they wait on:"];
  for (const [node, g] of groups) {
    lines.push(`    ${g.rows.length} wait on ${nodeLabel(node)} (${g.entry.decision ?? "?"}${g.entry.stalled ? ", stalled" : ""}): ${g.rows.join(", ")}`);
  }
  const free = blocked.filter((b) => (b.waitsOn ?? []).length === 0).map((b) => nodeLabel(b.node));
  if (free.length > 0) lines.push(`    ${free.length} with no pending frontier dependency: ${free.join(", ")}`);
  return lines;
}

/** Render a `/queue` body (one profile, or every profile under `by_profile`). */
export function formatQueue(body: any): string {
  if (body && typeof body.profile === "string") return formatProfileQueue(body.profile, body).join("\n");
  const byProfile = body?.by_profile && typeof body.by_profile === "object" ? body.by_profile : {};
  const profiles = Object.keys(byProfile);
  if (profiles.length === 0) return "No profiles have ticked yet.";
  return profiles.map((p) => formatProfileQueue(p, byProfile[p]).join("\n")).join("\n\n");
}
