import type { OperatorAttribution } from "./herald.js";

/**
 * Fire-and-forget appends that still reach Herald in the order they were sent,
 * per profile. Each append waits for the profile's previous one to settle, so a
 * `slice.recovery.dispatched` can never be sequenced after the `slice.dispatched`
 * the loop sent after it (#774). Callers can await acknowledgement or let the
 * queue absorb a failure. Each request carries the client's timeout, so a
 * stuck append cannot stall the queue for good.
 */
export function createOrderedAppender<T>(
  append: (profile: string, event: any, attribution?: OperatorAttribution) => Promise<T>,
): (profile: string, event: any, options?: { reportFailure?: boolean; attribution?: OperatorAttribution }) => Promise<T | undefined> {
  const tails = new Map<string, Promise<void>>();
  return (profile, event, options) => {
    const next = (tails.get(profile) ?? Promise.resolve())
      .then(() => append(profile, event, options?.attribution));
    const settled = next.catch(() => undefined);
    tails.set(profile, settled.then(() => undefined));
    return options?.reportFailure ? next : settled;
  };
}
