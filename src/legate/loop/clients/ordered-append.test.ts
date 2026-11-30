/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import { createOrderedAppender } from "./ordered-append.js";

describe("createOrderedAppender (#774)", () => {
  it("sends one profile's events in order even when an earlier append is slower", async () => {
    const received: string[] = [];
    const delays: Record<string, number> = { "slice.recovery.dispatched": 30, "slice.dispatched": 0 };
    const send = createOrderedAppender(async (profile, event) => {
      await new Promise((r) => setTimeout(r, delays[event.type] ?? 0));
      received.push(`${profile}:${event.type}`);
    });
    void send("march", { type: "retry.counted" });
    void send("march", { type: "slice.recovery.dispatched" });
    await send("march", { type: "slice.dispatched" });
    expect(received).toEqual(["march:retry.counted", "march:slice.recovery.dispatched", "march:slice.dispatched"]);
  });

  it("a failed append does not hold back the next, and profiles do not wait on each other", async () => {
    const received: string[] = [];
    const send = createOrderedAppender(async (profile, event) => {
      if (event.type === "boom") throw new Error("herald down");
      if (profile === "slow") await new Promise((r) => setTimeout(r, 30));
      received.push(`${profile}:${event.type}`);
    });
    const slow = send("slow", { type: "a" });
    await expect(send("march", { type: "boom" })).resolves.toBeUndefined();
    await send("march", { type: "b" });
    expect(received).toEqual(["march:b"]);
    await slow;
    expect(received).toEqual(["march:b", "slow:a"]);
  });
});
