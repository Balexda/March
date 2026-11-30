/**
 * The "steering required" PR signal (launch-failure recovery plan, step 1).
 *
 * A planning PR (a `cut`, `render`, `mark`, …) whose artifacts gate a slice on an
 * open, unresolved decision ("slice 1 must not be forged until SD-001 is
 * resolved") must not auto-merge until a human answers. The steward reports that
 * case as a `steering` review verdict (`march steward report review`) and, when
 * the legate asks it to publish, opens the PR as a draft with
 * {@link NEEDS_STEERING_LABEL}; Herald observes the label as
 * `pr.needs_steering`; the legate's merge gate refuses `pr-auto-merge` while it
 * is set, whatever the profile's merge policy. Removing the label re-arms it.
 * The verdict holds the merge by itself until Herald has recorded that the hold
 * was applied (see {@link steeringUnconfirmed}).
 *
 * The legate's owned-label reconciler (`legate/loop/pure/pr-labels.ts`) never
 * touches this label: only the steward (after applying the human's answer) or a
 * human removes it.
 */

export const NEEDS_STEERING_LABEL = "march:needs-steering";

export const NEEDS_STEERING_LABEL_SPEC = {
  color: "fbca04",
  description: "A steering decision is open — March will not auto-merge this PR until a human answers",
} as const;

/** Smithy verbs whose output is a plan rather than code. Their stewards check for
 *  slice gates on unresolved decisions before reporting. */
export const PLANNING_VERBS = ["cut", "render", "mark", "strike", "ignite"] as const;

/** Does a `gh pr view --json labels` value carry the steering label? */
export function labelsNeedSteering(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => {
    const name = typeof label === "string" ? label : (label as { name?: unknown } | null)?.name;
    return typeof name === "string" && name.toLowerCase() === NEEDS_STEERING_LABEL;
  });
}

/** Is this observed PR snapshot held for a steering decision? */
export function prNeedsSteering(pr: unknown): boolean {
  return (pr as { needs_steering?: unknown } | null | undefined)?.needs_steering === true;
}

/**
 * Does a `steering` review verdict still hold the pull request on its own?
 *
 * The label is what the Steward or a human removes to release the hold, so the
 * label can only decide once the hold is known to have been applied. Herald
 * records that on the Steward's published result (`steeringHeld`: the pull
 * request was a draft carrying the label when it was reported). Until then the
 * verdict itself holds the merge, so a Steward that skipped the draft, the label
 * or the report cannot let the pull request through. A newer verdict that is not
 * `steering` ends the hold too.
 */
export function steeringUnconfirmed(
  slice: { stewardReview?: { verdict?: string }; stewardPublished?: { steeringHeld?: boolean } } | null | undefined,
): boolean {
  return slice?.stewardReview?.verdict === "steering" && slice.stewardPublished?.steeringHeld !== true;
}

/**
 * The observed PR snapshot with an unconfirmed steering hold applied: the merge
 * gate and the blocker gauge read `needs_steering`, and `steering_unconfirmed`
 * says the hold comes from the verdict, not from the label.
 */
export function withUnconfirmedSteeringHold<T>(pr: T): T {
  if (!pr || typeof pr !== "object" || !(pr as { number?: unknown }).number || prNeedsSteering(pr)) return pr;
  return { ...pr, needs_steering: true, steering_unconfirmed: true };
}

export type PlanningVerb = (typeof PLANNING_VERBS)[number];
