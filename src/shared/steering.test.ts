/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { prNeedsSteering, steeringUnconfirmed, withUnconfirmedSteeringHold } from "./steering.js";

describe("an unconfirmed steering hold", () => {
  it("lasts from the steering verdict until Herald records the hold as applied", () => {
    expect(steeringUnconfirmed({ stewardReview: { verdict: "steering" } })).toBe(true);
    expect(steeringUnconfirmed({ stewardReview: { verdict: "steering" }, stewardPublished: {} })).toBe(true);
    expect(steeringUnconfirmed({ stewardReview: { verdict: "steering" }, stewardPublished: { steeringHeld: false } })).toBe(true);
    expect(steeringUnconfirmed({ stewardReview: { verdict: "steering" }, stewardPublished: { steeringHeld: true } })).toBe(false);
  });

  it("does not apply to any other verdict or to a slice with no verdict", () => {
    for (const verdict of ["passed", "unavailable", "failed"]) {
      expect(steeringUnconfirmed({ stewardReview: { verdict } })).toBe(false);
    }
    expect(steeringUnconfirmed({})).toBe(false);
    expect(steeringUnconfirmed(undefined)).toBe(false);
  });

  it("marks an observed pull request as held, and says the hold is the verdict's", () => {
    const pr = { number: 5, state: "OPEN", needs_steering: false };
    const held = withUnconfirmedSteeringHold(pr);
    expect(held).toEqual({ number: 5, state: "OPEN", needs_steering: true, steering_unconfirmed: true });
    expect(prNeedsSteering(held)).toBe(true);
    expect(pr.needs_steering).toBe(false); // the folded snapshot is not mutated
  });

  it("leaves alone a snapshot the label already holds, and anything that is not a pull request", () => {
    const labelled = { number: 5, needs_steering: true };
    expect(withUnconfirmedSteeringHold(labelled)).toBe(labelled);
    const skipped = { skipped: true };
    expect(withUnconfirmedSteeringHold(skipped)).toBe(skipped);
    expect(withUnconfirmedSteeringHold(null)).toBeNull();
    expect(withUnconfirmedSteeringHold({ error: "gh failed" })).toEqual({ error: "gh failed" });
  });
});
