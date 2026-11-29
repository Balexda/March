/**
 * One remediation per escalated slice (launch-failure recovery plan, step 3).
 *
 * The console used to derive its own actions for an escalation: a port of the
 * recovery ladder ("no PR → Start over") plus a Requeue button beside it. The
 * operator saw two buttons and could not tell which one applied or what either
 * one destroyed. The engine now chooses: {@link remediationFor} maps the folded
 * slice and its structured {@link LaunchFailure} to exactly ONE action, with
 * server-owned copy (`title`, `explanation`) whose wording follows what the
 * action actually discards. `GET /escalations` serves it; the console renders it
 * and never decides which action applies.
 *
 * PURE: no I/O. It reads only the warm working state (`raw`) — the slice, its
 * folded launch failure, any unpushed work a refused requeue or rung 3 recorded
 * (`unpushed_work`), and the dispatch-recovery backoff window. It never parses
 * the free-text `last_action_note`.
 */
import type { LaunchFailure, LaunchFailureEvidence } from "../../../hatchery/launch-failure.js";
import { parseLaunchFailure } from "../../../hatchery/launch-failure.js";
import { backoffUntil } from "./self-heal-pacer.js";
import { DISPATCH_RECOVERY_DOMAIN, launchRetryPolicy } from "./slice.js";
import { managerWorkspace } from "./session.js";

/** The bounded remediation vocabulary. Also a span attribute (`march.remediation`). */
export const REMEDIATION_ACTIONS = ["requeue", "retry_now", "respond", "relaunch", "recover", "none"] as const;
export type RemediationAction = (typeof REMEDIATION_ACTIONS)[number];

/** What a destructive remediation discards. Present iff `destructive`. */
export interface RemediationDiscards {
  readonly branch?: string;
  readonly worktreePath?: string;
  /** Bounded list of the unpushed commit SHAs (first {@link MAX_EVIDENCE_COMMITS}). */
  readonly commits?: readonly string[];
  /** Total unpushed commits (may exceed `commits.length`). */
  readonly commitCount?: number;
  readonly filesTouched?: number;
  /** Only when the action closes a PR. */
  readonly pr?: number;
}

/**
 * The discard set the operator confirms, echoed verbatim on
 * `POST /slices/:id/requeue` as `expectDiscard`. `headSha` is the newest
 * unpushed commit the operator agreed to lose, or null for "nothing". The
 * requeue handler refuses when the branch's unpushed head no longer matches.
 */
export interface ExpectDiscard {
  readonly branch: string;
  readonly headSha: string | null;
  /** How many unpushed commits the operator agreed to lose, when known. */
  readonly commitCount?: number;
}

export interface Remediation {
  readonly action: RemediationAction;
  readonly destructive: boolean;
  /** The button label (or, for `none`, a heading). */
  readonly title: string;
  /** One or two sentences: what is wrong and what the action does. */
  readonly explanation: string;
  readonly discards?: RemediationDiscards;
  /** Present for `requeue`: the confirmation to send back with the request. */
  readonly expectDiscard?: ExpectDiscard;
  /** ISO time of the next automatic attempt (action `none`, auto-retry classes). */
  readonly nextAttemptAt?: string;
}

/**
 * Unpushed work recorded on a warm slice by a refused requeue or a refused rung
 * 3 (the git read the pure remediation cannot do itself). Warm-only: a cold
 * start forgets it, and the next refusal records it again.
 */
export interface UnpushedWork {
  readonly branch: string;
  readonly worktreePath?: string;
  readonly commits: readonly string[];
  readonly commitCount: number;
  readonly touchedFileCount?: number;
  readonly at: string;
}

const SHORT = 8;
const short = (sha: string) => sha.slice(0, SHORT);

/** The slice's unpushed-work record, when a refusal stored a well-formed one. */
export function unpushedWorkOf(slice: any): UnpushedWork | undefined {
  const w = slice?.unpushed_work;
  if (!w || typeof w !== "object" || typeof w.branch !== "string" || !w.branch) return undefined;
  if (!Array.isArray(w.commits) || !Number.isInteger(w.commitCount) || w.commitCount <= 0) return undefined;
  return w as UnpushedWork;
}

/** The open PR the slice carries (fold observation first, then the warm record). */
function openPrOf(slice: any, observedPr?: any): number | null {
  const pr = observedPr && !observedPr.skipped && observedPr.number ? observedPr : slice?.pr;
  const n = pr?.number;
  if (typeof n !== "number" || !(n > 0)) return null;
  const state = typeof pr?.state === "string" ? pr.state.toUpperCase() : null;
  return state === "MERGED" || state === "CLOSED" ? null : n;
}

/** "1 unpushed commit (`ada24ade`; 13 files)" / "3 unpushed commits (`a`, `b`, …; 7 files)". */
function describeCommits(d: RemediationDiscards): string {
  const count = d.commitCount ?? d.commits?.length ?? 0;
  const listed = (d.commits ?? []).slice(0, 3).map((c) => "`" + short(c) + "`");
  const more = count > listed.length && listed.length > 0 ? ", …" : "";
  const files = typeof d.filesTouched === "number" ? "; " + d.filesTouched + (d.filesTouched === 1 ? " file" : " files") : "";
  const inner = listed.length || files ? " (" + listed.join(", ") + more + files + ")" : "";
  return (count > 0 ? String(count) : "its") + " unpushed " + (count === 1 ? "commit" : "commits") + inner;
}

/** The destructive "Discard and requeue" remediation for a known set of unpushed work. */
function discardAndRequeue(input: {
  branch: string;
  worktreePath?: string;
  commits: readonly string[];
  commitCount?: number;
  filesTouched?: number;
  lead: string;
}): Remediation {
  const discards: RemediationDiscards = {
    branch: input.branch,
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    ...(input.commits.length ? { commits: [...input.commits] } : {}),
    ...(typeof input.commitCount === "number" ? { commitCount: input.commitCount } : {}),
    ...(typeof input.filesTouched === "number" ? { filesTouched: input.filesTouched } : {}),
  };
  return {
    action: "requeue",
    destructive: true,
    title: "Discard and requeue",
    explanation: input.lead + " Discard and requeue deletes branch `" + input.branch + "` and " + describeCommits(discards)
      + ", then starts the plan item again.",
    discards,
    // An unknown commit list confirms "nothing": the handler then refuses and
    // records the real list, so the remediation corrects itself.
    expectDiscard: {
      branch: input.branch,
      headSha: input.commits[0] ?? null,
      ...(input.commits.length && typeof input.commitCount === "number" ? { commitCount: input.commitCount } : {}),
    },
  };
}

/** The open-PR collision hold: the engine adopts the PR; nothing to press. */
function adoptHold(e: LaunchFailureEvidence, branch: string): Remediation {
  const prs = e.prNumbers?.length ? e.prNumbers.map((n) => "#" + n).join(", ") : "";
  return {
    action: "none",
    destructive: false,
    title: "Adopting the open PR",
    explanation: "An open PR" + (prs ? " (" + prs + ")" : "") + " already owns branch `" + (e.branch ?? branch)
      + "`; the engine adopts it on the next observation.",
  };
}

/** Plain, non-destructive Requeue for a no-PR slice with nothing known to lose. */
function plainRequeue(branch: string, lead: string): Remediation {
  return {
    action: "requeue",
    destructive: false,
    title: "Requeue",
    explanation: lead + " Requeue clears its workspace and starts the plan item again; nothing is known to be lost"
      + " (if the branch turns out to hold unpushed commits, the engine refuses and shows them instead).",
    expectDiscard: { branch, headSha: null },
  };
}

/** Operator copy for a stack-wide credential failure (the spawn breaker's fix). */
function credentialInstruction(failure: LaunchFailure): string {
  switch (failure.reason) {
    case "tessera:unconfigured":
    case "tessera:provider_unconfigured":
      return "Launches fail because Tessera has no credential configured for this repo. Configure it in Tessera; the engine resumes launches by itself once a spawn succeeds.";
    case "tessera:repo_not_installed":
      return "Launches fail because the GitHub App is not installed on this repo. Install it; the engine resumes launches by itself.";
    case "tessera:policy_denied":
      return "Launches fail because Tessera's policy denies this repo's credential. Fix the policy; the engine resumes launches by itself.";
    default:
      return "Launches fail on credentials (" + failure.reason + "). Fix the credential (Tessera, or the agent's login); the engine resumes launches by itself once a spawn succeeds.";
  }
}

/** Human class label for the auto-retry copy. */
function classPhrase(cls: string): string {
  return cls.replace(/_/g, " ");
}

export interface RemediationInput {
  readonly sliceId: string;
  readonly slice: any;
  /** The warm working state (for the dispatch-recovery backoff window). */
  readonly raw?: any;
  /** Herald's fresher PR observation for the slice, when the caller has it. */
  readonly observedPr?: any;
  /** Tick epoch ms; a `nextAttemptAt` in the past reads as "on the next tick". */
  readonly nowMs?: number;
}

/**
 * Pure: the ONE remediation for an escalated slice, or null for a slice that is
 * not escalated. See the mapping table in the step-3 handoff; this is its code.
 */
export function remediationFor(input: RemediationInput): Remediation | null {
  const { sliceId, slice, raw } = input;
  if (!slice || typeof slice !== "object" || slice.stage !== "escalated") return null;
  const reason = typeof slice.escalated_reason === "string" ? slice.escalated_reason : "";
  const branch = managerWorkspace(slice, "").branch;
  const unpushed = unpushedWorkOf(slice);

  if (reason === "steward_awaiting_input") {
    return {
      action: "respond",
      destructive: false,
      title: "Answer the agent",
      explanation: "The agent is waiting on your answer. Answer it (or mark it read); recovery is refused while the question is pending.",
    };
  }

  // The Steward's own review failed and no PR exists yet. The change is applied
  // in its checkout but not committed, so a requeue would discard it. The way
  // forward that keeps it is to correct it with the agent; nothing is offered.
  if (reason === "steward_review_failed" && openPrOf(slice, input.observedPr) === null) {
    return {
      action: "none",
      destructive: false,
      title: "Correct it with the agent",
      explanation: "The agent reviewed this change and reported a problem it could not fix. The change is in its"
        + " workspace, not yet committed. Tell the agent what to change in its session; the engine opens the pull"
        + " request once the agent reports a passing review.",
    };
  }

  // An open-PR collision hold: the engine adopts the PR, so nothing is offered,
  // and never a discard over the branch the PR owns.
  if (reason === "hatchery_dispatch_failed" && launchRetryPolicy(slice) === "adopt") {
    const held = parseLaunchFailure(slice.launch_failure);
    if (held) return adoptHold(held.evidence ?? {}, branch);
  }

  // A refusal recorded unpushed work on the branch: whatever else is wrong, the
  // only way forward that does not keep it is to discard it, and that must say so.
  if (unpushed && openPrOf(slice, input.observedPr) === null) {
    return discardAndRequeue({
      branch: unpushed.branch,
      worktreePath: unpushed.worktreePath,
      commits: unpushed.commits,
      commitCount: unpushed.commitCount,
      filesTouched: unpushed.touchedFileCount,
      lead: "Branch `" + unpushed.branch + "` holds work that was never pushed.",
    });
  }

  if (reason === "hatchery_dispatch_failed") {
    const failure = parseLaunchFailure(slice.launch_failure);
    const e: LaunchFailureEvidence = failure?.evidence ?? {};
    const policy = launchRetryPolicy(slice);

    if (failure && policy === "operator") {
      return discardAndRequeue({
        branch: e.branch ?? branch,
        worktreePath: e.worktreePath,
        commits: e.commits ?? [],
        commitCount: e.commitCount,
        filesTouched: e.touchedFileCount,
        lead: "The launch collided with branch `" + (e.branch ?? branch) + "`, which holds work that was never pushed; the engine will not retry over it.",
      });
    }
    if (failure && policy === "until_input_changes") {
      const paths = (e.artifacts ?? []).map((a) => "`" + a.path + "`");
      const watched = paths.length ? paths.join(" or ") : "the task file or its parent spec";
      return {
        action: "retry_now",
        destructive: false,
        title: "Retry now",
        explanation: "The agent declined to build this. It re-arms by itself when " + watched
          + " changes on the default branch; Retry now dispatches it once anyway.",
      };
    }
    if (failure?.class === "auth") {
      return { action: "none", destructive: false, title: "Fix the credential", explanation: credentialInstruction(failure) };
    }
    // `auto` (outages, worker variance, `other`) — and a pre-#752 escalation with
    // no folded class, which the loop also retries with backoff (fail-open).
    const until = backoffUntil(raw, DISPATCH_RECOVERY_DOMAIN, sliceId);
    const nextAttemptAt = until > 0 ? new Date(until).toISOString() : undefined;
    const due = until > 0 && Number.isFinite(input.nowMs) && (input.nowMs as number) >= until;
    return {
      action: "none",
      destructive: false,
      title: "Retrying automatically",
      explanation: "The launch failed" + (failure ? " (" + classPhrase(failure.class) + ")" : "")
        + "; the engine retries by itself" + (nextAttemptAt && !due ? ". Next attempt at " + nextAttemptAt + "." : " on an upcoming tick."),
      ...(nextAttemptAt ? { nextAttemptAt } : {}),
    };
  }

  // A steward-side escalation (stuck, judgement, ...).
  const pr = openPrOf(slice, input.observedPr);
  if (pr !== null) {
    return {
      action: "recover",
      destructive: false,
      title: "Restart agent",
      explanation: "The agent on PR #" + pr + " needs a restart. This re-attaches a fresh agent to the existing branch and PR; nothing is discarded.",
    };
  }
  if (!branch) {
    const worktreePath = typeof slice.worktree_path === "string" ? slice.worktree_path : "";
    if (worktreePath) {
      // A workspace with no branch to check: the engine cannot say what it holds,
      // so the requeue that removes it is destructive and says so.
      return {
        action: "requeue",
        destructive: true,
        title: "Discard and requeue",
        explanation: "This work has no PR and no branch the engine can check. Discard and requeue deletes the workspace `"
          + worktreePath + "`, with anything in it that was never pushed, then starts the plan item again.",
        discards: { worktreePath },
      };
    }
    return {
      action: "requeue",
      destructive: false,
      title: "Requeue",
      explanation: "This work has no PR. Requeue starts the plan item again; nothing is known to be lost.",
    };
  }
  return plainRequeue(branch, "This work has no PR to restart an agent on.");
}
