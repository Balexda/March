/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it, vi } from "vitest";
import {
  HeraldClient,
  HeraldClientError,
  HeraldUnavailableError,
  heraldConfigured,
  resolveHeraldUrl,
} from "./client.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("resolveHeraldUrl / heraldConfigured", () => {
  it("prefers MARCH_HERALD_URL and strips trailing slash", () => {
    expect(resolveHeraldUrl({ MARCH_HERALD_URL: "http://herald:9000/" } as NodeJS.ProcessEnv)).toBe("http://herald:9000");
  });
  it("falls back to the deterministic localhost port", () => {
    expect(resolveHeraldUrl({} as NodeJS.ProcessEnv)).toMatch(/^http:\/\/localhost:\d+$/);
  });
  it("heraldConfigured reflects MARCH_HERALD_URL presence", () => {
    expect(heraldConfigured({ MARCH_HERALD_URL: "http://h" } as NodeJS.ProcessEnv)).toBe(true);
    expect(heraldConfigured({} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("HeraldClient", () => {
  it("events() GETs /events?after= and returns the page", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(200, { events: [{ seq: 3 }], lastSeq: 3 }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch });
    const page = await client.events({ after: 2, limit: 50 });
    expect(page.lastSeq).toBe(3);
    expect(fetchImpl.mock.calls[0][0]).toBe("http://herald/events?after=2&limit=50");
  });

  it("append() sends the operator bearer from MARCH_LEGATE_OPERATOR_TOKEN, and none when unset (#593)", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(201, { seq: 1 }));
    const armed = new HeraldClient({
      baseUrl: "http://herald",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: { MARCH_LEGATE_OPERATOR_TOKEN: " op-tok " } as NodeJS.ProcessEnv,
    });
    await armed.append({ type: "slice.merge.requested", profile: "p", sliceId: "s", prNumber: 1 });
    const open = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch, env: {} as NodeJS.ProcessEnv });
    await open.append({ type: "heartbeat", profile: "p" });
    const headers = fetchImpl.mock.calls.map((c) => (c[1] as RequestInit).headers as Record<string, string>);
    expect(headers[0].authorization).toBe("Bearer op-tok");
    expect(headers[1].authorization).toBeUndefined();
  });

  it("append() POSTs /events with source=legate and returns the stored event", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(201, { seq: 7, type: "slice.archived" }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch });
    const ev = await client.append({ type: "slice.archived", sliceId: "s1" });
    expect(ev.seq).toBe(7);
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toMatchObject({ source: "legate", type: "slice.archived", sliceId: "s1" });
  });

  it("state() and delta() hit the right paths", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(200, { from: 1, to: 3, events: [], seq: 3 }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.state(5);
    expect(fetchImpl.mock.calls[0][0]).toBe("http://herald/state?at=5");
    await client.delta(1, 3);
    expect(fetchImpl.mock.calls[1][0]).toBe("http://herald/state/delta?from=1&to=3");
  });

  it("reads a profile-scoped integration result and preserves unavailable reads as errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, { outcome: null }))
      .mockResolvedValueOnce(jsonResponse(503, { error: "Brood integration outcome unavailable." }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl });
    await expect(client.integrationOutcome("slice/1", "profile 2")).resolves.toBeNull();
    expect(fetchImpl.mock.calls[0][0]).toBe("http://herald/state/integration/slice%2F1?profile=profile+2");
    await expect(client.integrationOutcome("slice/1")).rejects.toThrow("Brood integration outcome unavailable.");
  });

  it("stewardReview() and stewardPublished() POST the typed results and surface Herald's refusal", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(201, { seq: 4, type: "slice.steward.review" }))
      .mockResolvedValueOnce(jsonResponse(201, { seq: 5, type: "slice.steward.published" }))
      .mockResolvedValueOnce(jsonResponse(404, { error: 'No slice "s9" in profile "march".' }))
      .mockResolvedValueOnce(jsonResponse(409, { error: "The review verdict for this slice is steering." }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl });
    const review = { profile: "march", sliceId: "s1", verdict: "passed" as const, summary: "ok" };
    const published = {
      profile: "march", sliceId: "s1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1", draft: true, needsSteering: true,
    };
    expect((await client.stewardReview(review)).seq).toBe(4);
    expect((await client.stewardPublished(published)).seq).toBe(5);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      "http://herald/steward-report/review", "http://herald/steward-report/published",
    ]);
    expect(JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))).toEqual(review);
    expect(JSON.parse(String((fetchImpl.mock.calls[1][1] as RequestInit).body))).toEqual(published);
    await expect(client.stewardReview({ ...review, sliceId: "s9" })).rejects.toThrow('No slice "s9" in profile "march".');
    await expect(client.stewardPublished({ ...published, draft: false }))
      .rejects.toThrow("The review verdict for this slice is steering.");
  });

  it("stewardReview() and stewardPublished() send the attempt and reject a 201 that is not the stored event", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(201, { seq: 4, type: "slice.steward.review", attemptId: "attempt-1" }))
      .mockResolvedValueOnce(new Response("", { status: 201 }))
      .mockResolvedValueOnce(jsonResponse(201, { seq: 5, type: "slice.steward.review" }))
      .mockResolvedValueOnce(jsonResponse(201, { type: "slice.steward.published" }))
      .mockResolvedValueOnce(jsonResponse(201, { seq: "6", type: "slice.steward.published" }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl });
    const review = { profile: "march", sliceId: "s1", attemptId: "attempt-1", verdict: "passed" as const };
    const published = {
      profile: "march", sliceId: "s1", attemptId: "attempt-1", prNumber: 12, url: "https://github.com/acme/widgets/pull/12",
      headSha: "a".repeat(40), headBranch: "smithy/forge/s1",
    };
    expect((await client.stewardReview(review)).seq).toBe(4);
    expect(JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))).toEqual(review);
    // An empty body from an intermediary.
    await expect(client.stewardReview(review)).rejects.toThrow(
      "herald POST /steward-report/review answered 201 without the stored slice.steward.review event.");
    // Another event's acknowledgement, a missing seq, and a seq that is not a number.
    const invalid = "herald POST /steward-report/published answered 201 without the stored slice.steward.published event.";
    await expect(client.stewardPublished(published)).rejects.toThrow(invalid);
    await expect(client.stewardPublished(published)).rejects.toThrow(invalid);
    await expect(client.stewardPublished(published)).rejects.toThrow(invalid);
    expect(JSON.parse(String((fetchImpl.mock.calls[4][1] as RequestInit).body))).toEqual(published);
  });

  it("propagates the traceparent header when provided", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(200, { events: [], lastSeq: 0 }));
    const client = new HeraldClient({
      baseUrl: "http://herald",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      traceparent: "00-abc-def-01",
    });
    await client.events();
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).traceparent).toBe("00-abc-def-01");
  });

  it("adminEvent() POSTs /admin/events with the Bearer token and returns the seqs", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(200, { seq: 11, auditSeq: 12 }));
    const client = new HeraldClient({
      baseUrl: "http://herald",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      adminToken: "s3cret",
    });
    const result = await client.adminEvent({
      profile: "march",
      event: { type: "slice.steward.attached", sliceId: "s1", sessionId: "sess-1" },
      operator: "op",
      note: "why",
    });
    expect(result).toEqual({ seq: 11, auditSeq: 12 });
    expect(fetchImpl.mock.calls[0][0]).toBe("http://herald/admin/events");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
  });

  it("adminEvent() reads the token from MARCH_HERALD_ADMIN_TOKEN, else errors", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(200, { seq: 1, auditSeq: 2 }));
    const fromEnv = new HeraldClient({
      baseUrl: "http://herald",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: { MARCH_HERALD_ADMIN_TOKEN: "envtok" } as NodeJS.ProcessEnv,
    });
    await fromEnv.adminEvent({ profile: "march", event: { type: "heartbeat" }, operator: "op", note: "n" });
    expect(((fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>).authorization).toBe(
      "Bearer envtok",
    );

    const noToken = new HeraldClient({
      baseUrl: "http://herald",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: {} as NodeJS.ProcessEnv,
    });
    await expect(
      noToken.adminEvent({ profile: "march", event: { type: "heartbeat" }, operator: "op", note: "n" }),
    ).rejects.toBeInstanceOf(HeraldClientError);
  });

  it("raises HeraldUnavailableError on a connection failure", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => {
      throw new TypeError("fetch failed");
    });
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(client.events()).rejects.toBeInstanceOf(HeraldUnavailableError);
  });

  it("raises HeraldClientError on a non-2xx response", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => jsonResponse(500, { error: "boom" }));
    const client = new HeraldClient({ baseUrl: "http://herald", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(client.state()).rejects.toBeInstanceOf(HeraldClientError);
  });
});
