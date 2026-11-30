import { dispatchBranch, dispatchSliceId } from "./dispatch-id.js";
import { findArchiveBlocker, findLiveBlocker, type DispatchDecisionKind, type DispatchDecisionRow } from "./slice.js";
import {
  DISPATCH_COMMANDS,
  frontierDependencies,
  layer0Frontier,
  layer1Nodes,
  readyNodeCandidates,
  recordGraphNodeId,
  type FrontierNode,
} from "./smithy-graph.js";

/**
 * What the stalled frontier waits on (`GET /queue` `waitsOn`). Pure: reads the
 * smithy graph the tick already loaded, the working state, and the tick's
 * classified rows. No smithy, gh or git call.
 *
 * The dispatch rows say why each actionable layer-0 node did or did not
 * dispatch. This module adds three things to them:
 *
 *  - each row's graph `node`, a one-line `reason` that names the operator's
 *    lever, and `stalled` (no engine path will ever move it);
 *  - the layer-0 nodes dispatch skips, as frontier rows of their own:
 *    `stalled_partial_merge` (smithy marks the slice in progress and its PR
 *    merged with tasks left) and `not_actionable` (a container with no child
 *    artifact and no `next_action`);
 *  - for every layer-1 node (the `queue.blocked` count), the frontier rows it
 *    waits on.
 */

/** Why a frontier row will not move on its own. Bounded; the console groups by it. */
export const STALL_CAUSES = ["slice_id_collision", "closed_unmerged", "archived", "partial_merge", "not_actionable"] as const;
export type StallCause = (typeof STALL_CAUSES)[number];

/** A dispatch row annotated with its graph node and the reason it waits. */
export interface FrontierRow extends Omit<DispatchDecisionRow, "sliceId" | "branch"> {
  /** The slice id; null for a `not_actionable` node, which has no dispatch item. */
  readonly sliceId: string | null;
  readonly branch: string | null;
  /** The smithy graph node (`<artifact>#<row>`), or null without a graph. */
  readonly node: string | null;
  readonly title?: string | null;
  /** One line: what it waits on, and the operator's lever when there is one. */
  readonly reason: string;
  /** True when no engine path will ever move it: it needs an operator decision. */
  readonly stalled: boolean;
  readonly cause?: StallCause;
}

/** One frontier node a blocked row waits on. */
export interface WaitsOnEntry {
  readonly node: string;
  readonly sliceId: string | null;
  readonly decision: DispatchDecisionKind;
  readonly reason: string;
  readonly stalled: boolean;
  readonly cause?: StallCause;
  readonly prNumber?: number | null;
}

/** A layer-1 node (one dependency wave away) and what it waits on. */
export interface BlockedRow {
  readonly node: string;
  readonly path: string | null;
  readonly rowId: string | null;
  readonly title: string | null;
  readonly waitsOn: readonly WaitsOnEntry[];
  /** True when any node it waits on is stalled, so it will not unblock on its own. */
  readonly stalled: boolean;
}

export interface QueueFrontier {
  /** The tick's dispatch rows, annotated, then the skipped layer-0 nodes. */
  readonly items: FrontierRow[];
  readonly blocked: BlockedRow[];
  /** Frontier rows that no engine path will move. */
  readonly stalledFrontier: number;
  /** Layer-1 rows waiting on at least one stalled frontier row. */
  readonly blockedOnStalled: number;
}

const requeue = (sliceId: string, profile: string, merged: boolean): string =>
  `march legate requeue ${sliceId} --profile ${profile}${merged ? " --release-merged" : ""}`;

function prLabel(n: number | null | undefined): string {
  return typeof n === "number" ? `PR #${n}` : "its PR";
}

function annotate(row: DispatchDecisionRow, node: any, nodeId: string | null, profile: string): FrontierRow {
  const held = row.heldBy;
  const holder = held?.sliceId ?? row.sliceId;
  // A merged archive holding a row smithy still marks not started: the merged
  // PR did other work (a slice-id collision). Without the node, don't claim it.
  const notStarted = Boolean(node) && String(node?.status ?? "").toLowerCase() === "not-started";
  const base = { ...row, node: nodeId, title: node?.row?.title ?? null };
  const say = (reason: string, stalled = false, cause?: StallCause): FrontierRow => ({
    ...base,
    reason,
    stalled,
    ...(cause ? { cause } : {}),
  });
  switch (row.decision) {
    case "dispatch":
      return say("selected for dispatch this tick");
    case "spawn_cap":
      return say("ready; waits for a free spawn slot");
    case "paused":
      return say("ready; dispatch is paused by an operator");
    case "in_flight": {
      const stage = held?.stage ? ` (${held.stage}${held.escalatedReason ? `: ${held.escalatedReason}` : ""})` : "";
      return say(`in flight: slice ${holder}${stage}`);
    }
    case "recovery_due":
      return say("re-dispatching its failed launch this tick");
    case "recovery_backoff":
      return say(`its launch failed; the engine retries by itself${row.retryAt ? ` at ${row.retryAt}` : ""}`);
    case "held_operator":
      return say("its launch failure needs your decision (see /escalations)");
    case "held_until_input_changes":
      return say("the agent declined; it re-dispatches once the plan changes, or on Retry now (see /escalations)");
    case "held_adopt":
      return say("an open PR on its branch waits to be adopted");
    case "archived_merged":
      if (notStarted && held?.matchedOn === "action_key") {
        // The archive did this row's own work. The checkout may not show the
        // merge yet, so don't call it a collision or offer the release first.
        return say(
          `merged ${prLabel(held?.prNumber)} (${holder}) did this row's work, but the checkout still lists it as not started. ` +
            `Check that the work merged; only if it did not, release it: ${requeue(holder, profile, true)}`,
          true,
          "archived",
        );
      }
      if (notStarted) {
        return say(
          `slice id collision: ${holder} is held by merged ${prLabel(held?.prNumber)}, which did other work. ` +
            `Release it: ${requeue(holder, profile, true)}`,
          true,
          "slice_id_collision",
        );
      }
      return say(`held by merged ${prLabel(held?.prNumber)} (${holder}). Release it: ${requeue(holder, profile, true)}`, true, "archived");
    case "archived_closed":
      return say(
        `${prLabel(held?.prNumber)} closed unmerged (${holder}). To retry: ${requeue(holder, profile, false)}`,
        true,
        "closed_unmerged",
      );
    case "archived_other":
      return say(`held by archived slice ${holder}, which ended without a merged or closed PR; an operator decision`, true, "archived");
    default:
      return say(String(row.decision));
  }
}

/** A frontier row for a layer-0 node dispatch skips. */
function skippedRow(state: any, f: FrontierNode): FrontierRow {
  const rid = String(f.node?.row?.id ?? "");
  const base = {
    path: typeof f.node?.record_path === "string" ? f.node.record_path : null,
    rowId: rid || null,
    command: typeof f.item?.next_action?.command === "string" ? f.item.next_action.command : null,
    arguments: Array.isArray(f.item?.next_action?.arguments) ? f.item.next_action.arguments : [],
    node: f.id,
    title: f.node?.row?.title ?? null,
  };
  if (f.skipped === "in_progress" && f.item) {
    const sliceId = dispatchSliceId(f.item);
    const branch = dispatchBranch(f.item);
    const live = findLiveBlocker(state, f.item, sliceId);
    const liveSlice = live ? state?.slices?.[live.sliceId] : null;
    const liveMerged = Boolean(liveSlice && (liveSlice.stage === "merged" || liveSlice.pr?.state === "MERGED"));
    if (live && !liveMerged) {
      const stage = live.stage ? ` (${live.stage}${live.escalatedReason ? `: ${live.escalatedReason}` : ""})` : "";
      return { ...base, sliceId, branch, decision: "in_flight", heldBy: { ...live }, reason: `in flight: slice ${live.sliceId}${stage}`, stalled: false };
    }
    const archived = live && liveMerged ? null : findArchiveBlocker(state, f.item, sliceId);
    if (liveMerged || archived?.terminal === "MERGED") {
      const prNumber = archived ? archived.prNumber : typeof liveSlice?.pr?.number === "number" ? liveSlice.pr.number : null;
      const heldBy = archived ? { ...archived } : { ...live!, prNumber };
      return {
        ...base,
        sliceId,
        branch,
        decision: "stalled_partial_merge",
        heldBy,
        reason:
          `partial merge: ${prLabel(prNumber)} merged with tasks left, and smithy marks the slice in progress. ` +
          "No engine path resumes a partial merge (removed in #144); an operator decision",
        stalled: true,
        cause: "partial_merge",
      };
    }
    return {
      ...base,
      sliceId,
      branch,
      decision: "stalled_partial_merge",
      ...(archived ? { heldBy: { ...archived } } : {}),
      reason:
        "smithy marks the slice in progress, but no live slice or merged PR covers it. " +
        "No engine path resumes started work; an operator decision",
      stalled: true,
      cause: "partial_merge",
    };
  }
  return notActionableRow(base, rid, null);
}

/** The node a record's single `next_action` targets, when it is not `nodeId`. */
function recordNextTarget(status: any, f: FrontierNode): { target: string; action: string } | null {
  const recordPath = String(f.node?.record_path || "");
  const records = Array.isArray(status?.records) ? status.records : [];
  const record = records.find((r: any) => r?.path === recordPath && !r?.virtual);
  const command = String(record?.next_action?.command || "");
  if (!record || !(DISPATCH_COMMANDS as readonly string[]).includes(command)) return null;
  const target = recordGraphNodeId(record);
  if (!target || target === f.id) return null;
  const args = Array.isArray(record.next_action.arguments) ? record.next_action.arguments : [];
  return { target, action: `${command} ${args.map(String).slice(1).join(" ")}`.trim() };
}

type RowBase = Pick<FrontierRow, "path" | "rowId" | "command" | "arguments" | "node" | "title">;

/** A container smithy will not act on: either it waits behind its record's one
 *  `next_action` (stalled only if that target is), or nothing targets it at all. */
function notActionableRow(from: RowBase, rid: string, behind: { target: string; action: string; stalled: boolean } | null): FrontierRow {
  const label = rid || "this row";
  const base: RowBase = {
    path: from.path,
    rowId: from.rowId,
    command: from.command,
    arguments: from.arguments,
    node: from.node,
    title: from.title,
  };
  if (behind) {
    const file = behind.target.split("/").pop();
    return {
      ...base,
      sliceId: null,
      branch: null,
      decision: "not_actionable",
      reason:
        `smithy surfaces one next_action per file, and this file's is ${behind.action} (${file}); ` +
        `${label} waits until that lands` + (behind.stalled ? ", and that work is stalled" : ""),
      stalled: behind.stalled,
      ...(behind.stalled ? { cause: "not_actionable" as const } : {}),
    };
  }
  return {
    ...base,
    sliceId: null,
    branch: null,
    decision: "not_actionable",
    reason: `${label} has no child artifact and no next_action, so nothing can dispatch it; it needs authoring`,
    stalled: true,
    cause: "not_actionable",
  };
}

/**
 * Build the `/queue` frontier from the tick's classified rows. `rows` must be
 * the `classifyReady` output for `ready` (same order; the handler may have
 * rewritten decisions to `spawn_cap` or `paused`). Without a graph the rows are
 * annotated with no node and nothing else is added.
 */
export function buildQueueFrontier(
  state: any,
  status: any,
  ready: readonly any[],
  rows: readonly DispatchDecisionRow[],
  profile: string,
): QueueFrontier {
  const frontier = layer0Frontier(status);
  const nodes = status?.graph?.nodes && typeof status.graph.nodes === "object" ? status.graph.nodes : {};
  const layer0 = new Set(frontier.map((f) => f.id));
  const items: FrontierRow[] = [];
  const byNode = new Map<string, FrontierRow>();
  rows.forEach((row, i) => {
    const nodeId = readyNodeCandidates(ready[i]).find((id) => layer0.has(id)) ?? null;
    const annotated = annotate(row, nodeId ? nodes[nodeId] : null, nodeId, profile);
    items.push(annotated);
    if (nodeId && !byNode.has(nodeId)) byNode.set(nodeId, annotated);
  });
  for (const f of frontier) {
    if (f.skipped !== "in_progress" || byNode.has(f.id)) continue;
    const row = skippedRow(state, f);
    items.push(row);
    byNode.set(f.id, row);
  }
  // A container is stalled when the work its record's next_action points at is:
  // that target itself on the frontier, or the frontier rows it waits on. Other
  // containers are resolved on demand, so the order they appear in does not
  // matter, and a container its own target waits on (a cycle) is stalled.
  const containers = new Map(frontier.filter((f) => f.skipped === "not_actionable" && !byNode.has(f.id)).map((f) => [f.id, f]));
  const resolving = new Set<string>();
  const resolveContainer = (f: FrontierNode): FrontierRow => {
    const done = byNode.get(f.id);
    if (done) return done;
    resolving.add(f.id);
    const next = recordNextTarget(status, f);
    const base = skippedRow(state, f);
    const row = next ? notActionableRow(base, String(f.node?.row?.id ?? ""), { ...next, stalled: targetStalled(next.target) }) : base;
    resolving.delete(f.id);
    items.push(row);
    byNode.set(f.id, row);
    return row;
  };
  const nodeStalled = (id: string): boolean => {
    if (resolving.has(id)) return true;
    const known = byNode.get(id);
    if (known) return known.stalled;
    const container = containers.get(id);
    return container ? resolveContainer(container).stalled : false;
  };
  const targetStalled = (target: string): boolean => {
    if (byNode.has(target) || containers.has(target) || resolving.has(target)) return nodeStalled(target);
    return frontierDependencies(status, target).some(nodeStalled);
  };
  for (const f of containers.values()) resolveContainer(f);
  const blocked: BlockedRow[] = layer1Nodes(status).map((n) => {
    const waitsOn = frontierDependencies(status, n.id).map((id): WaitsOnEntry => {
      const r = byNode.get(id);
      if (!r) return { node: id, sliceId: null, decision: "not_actionable", reason: "not on the served frontier", stalled: true, cause: "not_actionable" };
      return {
        node: id,
        sliceId: r.sliceId,
        decision: r.decision,
        reason: r.reason,
        stalled: r.stalled,
        ...(r.cause ? { cause: r.cause } : {}),
        ...(r.heldBy && "prNumber" in r.heldBy ? { prNumber: r.heldBy.prNumber ?? null } : {}),
      };
    });
    const rid = String(n.node?.row?.id ?? "");
    return {
      node: n.id,
      path: typeof n.node?.record_path === "string" ? n.node.record_path : null,
      rowId: rid || null,
      title: n.node?.row?.title ?? null,
      waitsOn,
      stalled: waitsOn.some((w) => w.stalled),
    };
  });
  return {
    items,
    blocked,
    stalledFrontier: items.filter((r) => r.stalled).length,
    blockedOnStalled: blocked.filter((b) => b.stalled).length,
  };
}
