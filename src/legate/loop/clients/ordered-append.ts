/**
 * Fire-and-forget appends that still reach Herald in the order they were sent,
 * per profile. Each append waits for the profile's previous one to settle, so a
 * `slice.recovery.dispatched` can never be sequenced after the `slice.dispatched`
 * the loop sent after it (#774). A failed append is dropped, as before, and does
 * not hold the next one back; each request carries the client's timeout, so a
 * stuck append cannot stall the queue for good.
 */
export function createOrderedAppender(
  append: (profile: string, event: any) => Promise<unknown>,
): (profile: string, event: any) => Promise<void> {
  const tails = new Map<string, Promise<void>>();
  return (profile, event) => {
    const next = (tails.get(profile) ?? Promise.resolve())
      .then(() => append(profile, event))
      .then(
        () => undefined,
        () => undefined,
      );
    tails.set(profile, next);
    return next;
  };
}
