/**
 * @l1 @deterministic @ci
 */
import { SpanStatusCode } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { foldEvents, reduce, emptySystemState, type HeraldEvent } from "../herald/events.js";
import { diffObserved } from "../herald/observe/diff.js";
import { traceFindingParse } from "../herald/observe/severity-trace.js";
import { getPrReviewRoundCounts } from "../herald/review-rounds.js";
import type { LoopMeta } from "../legate/loop/meta.js";
import type { LoopState } from "../legate/loop/state/types.js";
import { initOtel } from "../observability/otel.js";
import { spanIdForDispatch, traceIdForDispatch } from "../observability/trace-ids.js";

// vi.mock is hoisted; close over a mutable handle so each test can route
// execFile(command,args,…) output. sense-io's execText is the only execFile user.
const childProcessMock = { execFile: vi.fn() };
vi.mock("node:child_process", async () => {
  const { spawnViaExecFile } = await import("../testing/spawn-via-exec-file.js");
  return { execFile: childProcessMock.execFile, spawn: spawnViaExecFile(childProcessMock.execFile) };
});

// Import under test AFTER vi.mock so the stub is applied to its imports.
const { buildSenseIo, createSenseIo, gitHubAuthConfigArgs, summarizeReviews } = await import("./sense-io.js");
// The two consumers of the sensed `conversation_comments` (the comment-fix
// dispatch and the owes_comments merge blocker), for the end-to-end Codex case.
const { validateEvent } = await import("../herald/service/routes.js");
const { assess } = await import("../legate/loop/handlers/babysit.js");
const { mergeBlocker } = await import("../legate/loop/pure/slice.js");

/** Route execFile by command+args to canned stdout. */
function routeExec(router: (cmd: string, args: string[]) => string): void {
  childProcessMock.execFile.mockImplementation(
    (cmd: string, args: string[], opts: unknown, cb?: unknown) => {
      const callback = (typeof opts === "function" ? opts : cb) as (
        e: unknown,
        out: string,
        err: string,
      ) => void;
      try {
        callback(null, router(cmd, args), "");
      } catch (err) {
        callback(err, "", String((err as Error).message));
      }
    },
  );
}

function fakeCastra(over: Partial<Record<string, unknown>> = {}): any {
  return {
    listSessions: async () => [],
    sessionOutput: async () => "",
    sendPrompt: async () => {},
    ...over,
  };
}

function meta(over: Partial<LoopMeta> = {}): LoopMeta {
  return {
    profile: "default",
    worker_group: "legate-workers",
    repo: { name: "march", path: "/repo" },
    legate_state_path: "/nonexistent/state.json",
    ...over,
  } as unknown as LoopMeta;
}

afterEach(() => {
  childProcessMock.execFile.mockReset();
});

describe("buildSenseIo → SenseDeps", () => {
  it("exposes the full SenseDeps contract", () => {
    const deps = buildSenseIo({ meta: meta(), castra: fakeCastra() });
    expect(deps.meta).toBeDefined();
    expect(typeof deps.now()).toBe("string");
    for (const key of [
      "listSessions",
      "readSmithyStatus",
      "queryPr",
      "discoverPr",
      "sessionOutput",
    ] as const) {
      expect(typeof (deps as unknown as Record<string, unknown>)[key]).toBe("function");
    }
    // The default-branch sync is Herald-owned (#300) and no longer part of the
    // injected SenseDeps — only the raw bundle (`createSenseIo`) exposes it.
    expect((deps as unknown as Record<string, unknown>).syncDefaultBranch).toBeUndefined();
  });

  it("omits warn when not provided and includes it when provided", () => {
    expect(buildSenseIo({ meta: meta(), castra: fakeCastra() }).warn).toBeUndefined();
    const warn = vi.fn();
    expect(buildSenseIo({ meta: meta(), castra: fakeCastra(), warn }).warn).toBe(warn);
  });
});

describe("listSessions", () => {
  it("maps Castra sessions to the agent-deck-shaped objects the loop consumes", async () => {
    const io = createSenseIo({
      meta: meta(),
      castra: fakeCastra({
        listSessions: async () => [
          {
            sessionId: "s1",
            title: "slice-a",
            group: "legate-workers",
            status: "running",
            branch: "feature/a",
            worktreePath: "/wt/a",
            createdAt: "2026-05-20T00:00:00Z",
          },
        ],
      }),
    });
    const sessions = await io.listSessions();
    expect(sessions).toEqual([
      {
        id: "s1",
        title: "slice-a",
        name: "slice-a",
        group: "legate-workers",
        status: "running",
        branch: "feature/a",
        worktree_path: "/wt/a",
        created_at: "2026-05-20T00:00:00Z",
      },
    ]);
  });

  it("returns {error} when Castra throws (so summarizeWorkers reports unavailable)", async () => {
    const io = createSenseIo({
      meta: meta(),
      castra: fakeCastra({
        listSessions: async () => {
          throw new Error("castra down");
        },
      }),
    });
    expect(await io.listSessions()).toEqual({ error: "castra down" });
  });
});

describe("captureRecentSessionOutput", () => {
  it("returns trimmed output and {output:'',error} on failure", async () => {
    const ok = createSenseIo({
      meta: meta(),
      castra: fakeCastra({ sessionOutput: async () => "  hello world  \n" }),
    });
    expect(await ok.captureRecentSessionOutput("s1")).toEqual({ output: "hello world" });

    const bad = createSenseIo({
      meta: meta(),
      castra: fakeCastra({
        sessionOutput: async () => {
          throw new Error("nope");
        },
      }),
    });
    expect(await bad.captureRecentSessionOutput("s1")).toEqual({ output: "", error: "nope" });
  });
});

describe("summarizeReviews", () => {
  it("counts a human approval, excludes bots", () => {
    expect(
      summarizeReviews([
        { state: "APPROVED", submittedAt: "2026-05-20T01:00:00Z", author: { login: "alice", __typename: "User" } },
        { state: "APPROVED", submittedAt: "2026-05-20T02:00:00Z", author: { login: "copilot", __typename: "Bot" } },
        { state: "APPROVED", submittedAt: "2026-05-20T03:00:00Z", author: { login: "dependabot[bot]", __typename: "User" } },
      ]),
    ).toEqual({ human_approval_count: 1, changes_requested_count: 0, bot_approval_count: 2 });
  });

  it("counts bot approvals separately, never as human ones", () => {
    expect(
      summarizeReviews([
        { state: "APPROVED", submittedAt: "2026-05-20T01:00:00Z", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" } },
      ]),
    ).toEqual({ human_approval_count: 0, changes_requested_count: 0, bot_approval_count: 1 });
  });

  it("a dismissed or superseded bot approval does not count; a later bot comment does not hide one", () => {
    const bot = { login: "copilot-pull-request-reviewer", __typename: "Bot" };
    expect(
      summarizeReviews([{ state: "DISMISSED", submittedAt: "2026-05-20T01:00:00Z", author: bot }]).bot_approval_count,
    ).toBe(0);
    expect(
      summarizeReviews([
        { state: "APPROVED", submittedAt: "2026-05-20T01:00:00Z", author: bot },
        { state: "CHANGES_REQUESTED", submittedAt: "2026-05-20T02:00:00Z", author: bot },
      ]),
    ).toEqual({ human_approval_count: 0, changes_requested_count: 0, bot_approval_count: 0 });
    expect(
      summarizeReviews([
        { state: "APPROVED", submittedAt: "2026-05-20T01:00:00Z", author: bot },
        { state: "COMMENTED", submittedAt: "2026-05-20T02:00:00Z", author: bot },
      ]).bot_approval_count,
    ).toBe(1);
  });

  it("uses each human's latest non-COMMENTED review (approval supersedes earlier CR)", () => {
    expect(
      summarizeReviews([
        { state: "CHANGES_REQUESTED", submittedAt: "2026-05-20T01:00:00Z", author: { login: "bob", __typename: "User" } },
        { state: "COMMENTED", submittedAt: "2026-05-20T02:00:00Z", author: { login: "bob", __typename: "User" } },
        { state: "APPROVED", submittedAt: "2026-05-20T03:00:00Z", author: { login: "bob", __typename: "User" } },
      ]),
    ).toEqual({ human_approval_count: 1, changes_requested_count: 0, bot_approval_count: 0 });
  });

  it("counts an outstanding changes-requested", () => {
    expect(
      summarizeReviews([
        { state: "APPROVED", submittedAt: "2026-05-20T01:00:00Z", author: { login: "alice", __typename: "User" } },
        { state: "CHANGES_REQUESTED", submittedAt: "2026-05-20T02:00:00Z", author: { login: "bob", __typename: "User" } },
      ]),
    ).toEqual({ human_approval_count: 1, changes_requested_count: 1, bot_approval_count: 0 });
  });

  it("handles empty / non-array input", () => {
    expect(summarizeReviews([])).toEqual({ human_approval_count: 0, changes_requested_count: 0, bot_approval_count: 0 });
    expect(summarizeReviews(undefined)).toEqual({ human_approval_count: 0, changes_requested_count: 0, bot_approval_count: 0 });
  });
});

describe("queryPrForBabysit", () => {
  it("parses the steering label from the same gh pr view call into needs_steering", async () => {
    const viewArgs: string[][] = [];
    let labels: unknown = [{ name: "march:opened" }, { name: "march:needs-steering" }];
    routeExec((_cmd, args) => {
      if (args.includes("graphql")) {
        return JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "abc", mergeStateStatus: "CLEAN",
          reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } } });
      }
      if (args[0] === "pr" && args[1] === "view") viewArgs.push(args);
      return JSON.stringify({ number: 620, url: "https://github.com/octo/march/pull/620", state: "OPEN",
        mergeable: "MERGEABLE", headRefName: "feature/smithy/cut/x", title: "cut: x", author: { login: "me" },
        statusCheckRollup: [], labels });
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const state = { repo: { path: "/repo", owner_with_name: "octo/march" } };

    expect(await io.queryPrForBabysit({ pr: { number: 620 } }, state)).toMatchObject({ number: 620, needs_steering: true });
    // One gh pr view per snapshot: labels ride the existing --json field list.
    expect(viewArgs).toHaveLength(1);
    expect(viewArgs[0][viewArgs[0].indexOf("--json") + 1].split(",")).toContain("labels");

    labels = [{ name: "march:opened" }];
    expect(await io.queryPrForBabysit({ pr: { number: 620 } }, state)).toMatchObject({ needs_steering: false });
    labels = undefined;
    expect(await io.queryPrForBabysit({ pr: { number: 620 } }, state)).toMatchObject({ needs_steering: false });
  });

  it("assembles the babysit PR shape from gh pr view + review-thread graphql", async () => {
    routeExec((_cmd, args) => {
      if (args.includes("graphql")) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: "abc123",
                mergeStateStatus: "BLOCKED",
                reviews: {
                  nodes: [
                    { state: "APPROVED", submittedAt: "2026-05-20T04:00:00Z", author: { login: "alice", __typename: "User" } },
                  ],
                },
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: false,
                      comments: {
                        nodes: [
                          {
                            databaseId: 11,
                            body: "please fix",
                            path: "a.ts",
                            line: 3,
                            author: { login: "reviewer" },
                            createdAt: "2026-05-20T01:00:00Z",
                          },
                        ],
                      },
                    },
                    { isResolved: true, comments: { nodes: [] } },
                  ],
                },
              },
            },
          },
        });
      }
      // gh pr view
      return JSON.stringify({
        number: 42,
        url: "https://github.com/octo/march/pull/42",
        state: "OPEN",
        mergeable: "MERGEABLE",
        reviewDecision: "CHANGES_REQUESTED",
        headRefName: "feature/a",
        title: "Add a",
        author: { login: "me" },
        statusCheckRollup: [
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "lint", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "http://ci/lint" },
        ],
      });
    });

    const io = createSenseIo({
      meta: meta(),
      castra: fakeCastra(),
    });
    const pr = await io.queryPrForBabysit(
      { pr: { number: 42 } },
      { repo: { path: "/repo", owner_with_name: "octo/march" } },
    );
    expect(pr).toMatchObject({
      number: 42,
      state: "OPEN",
      head_branch: "feature/a",
      head_sha: "abc123",
      merge_state_status: "blocked",
      review_decision: "CHANGES_REQUESTED",
      checks: "FAIL",
      thread_count: 1,
      needs_response_count: 1,
      human_approval_count: 1,
      changes_requested_count: 0,
    });
    expect(pr.failed_checks).toEqual([{ name: "lint", url: "http://ci/lint" }]);
    expect(pr.unresolved_threads[0]).toMatchObject({
      author: "reviewer",
      needs_response: true,
      body_preview: "please fix",
      // #224: every comment's databaseId, for comment-id-based review-fix dedup.
      comment_ids: [11],
    });
  });

  it("captures conversation (non-thread) comments with the :eyes: ack flag", async () => {
    routeExec((_cmd, args) => {
      if (args.includes("graphql")) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: "abc",
                mergeStateStatus: "CLEAN",
                reviews: { nodes: [] },
                comments: {
                  nodes: [
                    {
                      databaseId: 101,
                      body: "We should modify the spec and pull back from this behavior.",
                      createdAt: "2026-06-09T07:00:30Z",
                      url: "https://github.com/octo/march/pull/5#issuecomment-101",
                      author: { login: "reviewer", __typename: "User" },
                      reactionGroups: [{ content: "THUMBS_UP", viewerHasReacted: false }],
                    },
                    {
                      databaseId: 102,
                      body: "already handled",
                      createdAt: "2026-06-09T08:00:00Z",
                      url: "https://github.com/octo/march/pull/5#issuecomment-102",
                      author: { login: "reviewer", __typename: "User" },
                      reactionGroups: [{ content: "EYES", viewerHasReacted: true }],
                    },
                  ],
                },
                reviewThreads: { nodes: [] },
              },
            },
          },
        });
      }
      return JSON.stringify({ number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "b", title: "t", author: { login: "me" }, statusCheckRollup: [] });
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const pr = await io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
    expect(pr.conversation_comments).toEqual([
      { id: 101, author: "reviewer", author_type: "User", body_preview: "We should modify the spec and pull back from this behavior.", truncated: false, url: "https://github.com/octo/march/pull/5#issuecomment-101", created_at: "2026-06-09T07:00:30Z", reacted_eyes: false },
      { id: 102, author: "reviewer", author_type: "User", body_preview: "already handled", truncated: false, url: "https://github.com/octo/march/pull/5#issuecomment-102", created_at: "2026-06-09T08:00:00Z", reacted_eyes: true },
    ]);
    // No Codex review-summary comment on this PR → no review state to report.
    expect(pr.codex_review).toBeNull();
  });

  it("samples the NEWEST conversation comments (last:50) and flags an over-length body as truncated", async () => {
    const longBody = "x".repeat(400);
    let graphqlArgs: string[] = [];
    routeExec((_cmd, args) => {
      if (args.includes("graphql")) {
        graphqlArgs = args;
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: "abc",
                mergeStateStatus: "CLEAN",
                reviews: { nodes: [] },
                comments: { nodes: [{ databaseId: 7, body: longBody, createdAt: "2026-06-09T09:00:00Z", url: "u7", author: { login: "rev", __typename: "User" }, reactionGroups: [] }] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        });
      }
      return JSON.stringify({ number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "b", title: "t", author: { login: "me" }, statusCheckRollup: [] });
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const pr = await io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
    // The graphql query asks for the newest page, not the oldest.
    expect(graphqlArgs.some((a) => a.includes("comments(last: 50)"))).toBe(true);
    expect(pr.conversation_comments[0]).toMatchObject({ id: 7, truncated: true, url: "u7" });
    expect(pr.conversation_comments[0].body_preview).toHaveLength(280);
  });

  describe("review pagination", () => {
    const fixture = (name: string) =>
      readFileSync(new URL(`../../tests/fixtures/github-review-pages/${name}`, import.meta.url), "utf8");
    // Review nodes start from a node recorded from GitHub (tests/fixtures/github-review-pages);
    // each case names the fields it changes and keeps the recorded fullDatabaseId.
    const recordedNode = JSON.parse(fixture("pr-719-page-1.json")).data.repository.pullRequest.reviews.nodes[0];
    const review = (state: string, at: string, oid: string | null, login: string, type = "User") => ({
      ...structuredClone(recordedNode),
      state, submittedAt: at, commit: oid === null ? null : { oid }, author: { login, __typename: type },
    });
    const firstPage = (hasNextPage: boolean) => ({
      data: { repository: { pullRequest: {
        headRefOid: "head1",
        mergeStateStatus: "CLEAN",
        reviews: {
          pageInfo: { hasNextPage, endCursor: hasNextPage ? "c1" : null },
          nodes: [review("COMMENTED", "2026-11-16T09:00:00Z", "head1", "someone")],
        },
        comments: { nodes: [] },
        reviewThreads: { nodes: [] },
      } } },
    });
    const secondPage = (headRefOid: string) => ({
      data: { repository: { pullRequest: {
        headRefOid,
        reviews: {
          pageInfo: { hasNextPage: false, endCursor: "c2" },
          nodes: [
            review("APPROVED", "2026-11-16T10:00:00Z", "head1", "coderabbitai", "Bot"),
            review("APPROVED", "2026-11-16T10:05:00Z", "head1", "alice"),
          ],
        },
      } } },
    });
    const prSummary = JSON.stringify({ number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "b", title: "t", author: { login: "me" }, statusCheckRollup: [] });
    const query = (page2: () => string, page1 = firstPage(true)) => {
      const graphqlCalls: string[][] = [];
      routeExec((_cmd, args) => {
        if (!args.includes("graphql")) return prSummary;
        graphqlCalls.push(args);
        return args.some((a) => a === "cursor=c1") ? page2() : JSON.stringify(page1);
      });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra(), env: {} });
      return { graphqlCalls, pr: io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } }) };
    };

    describe("recorded GitHub review pages (tests/fixtures/github-review-pages)", () => {
      const recorded = {
        summary: fixture("pr-719-summary.json"),
        page1: JSON.parse(fixture("pr-719-page-1.json")),
        page2: JSON.parse(fixture("pr-719-page-2.json")),
        args: [1, 2].map((n) => JSON.parse(fixture(`pr-719-page-${n}.args.json`)) as string[]),
      };
      const CHANGES_ON_A = "6040323663";
      const APPROVED_ON_B = "6040463816";

      // The finding connection, recorded through the real observer with a
      // finding page size of 1 (see the fixture README).
      const findings = {
        page1: JSON.parse(fixture("pr-719-findings-page-1.json")),
        page2: JSON.parse(fixture("pr-719-findings-page-2.json")),
        args: [1, 2].map((n) => JSON.parse(fixture(`pr-719-findings-page-${n}.args.json`)) as string[]),
      };
      const recordedFindings = findings.page1.data.repository.pullRequest.findingThreads;
      const recordedFollowUp = findings.page2.data.repository.pullRequest.reviewThreads;
      const THREAD_CURSOR: string = recordedFindings.pageInfo.endCursor;
      const OUTDATED = "PRRT_kwDORw6i9867Y3U7"; // Page 1; legacy comment 4680893426.
      const RESOLVED = "PRRT_kwDORw6i9867Y3U-"; // Page 2; legacy comment 4680893436.
      const origin = "4e63f7fa059fd9445594a493ae703f3c59de34e3";

      /** Run the real observer against the recorded responses; `edit` names any derived variant. */
      const observe = async (opts: {
        failPage2?: boolean;
        page1?: unknown;
        edit?: (page1: any) => void;
        threadPage?: () => unknown;
        traceParse?: typeof traceFindingParse;
      } = {}) => {
        const page1 = structuredClone(opts.page1 ?? recorded.page1);
        opts.edit?.(page1);
        const sent: string[][] = [];
        routeExec((_cmd, args) => {
          if (!args.includes("graphql")) return recorded.summary;
          sent.push(args);
          if (!args.some((arg) => arg.startsWith("cursor="))) return JSON.stringify(page1);
          if (args.includes(`cursor=${THREAD_CURSOR}`)) return JSON.stringify(opts.threadPage?.());
          if (opts.failPage2) throw new Error("recorded page unavailable");
          return JSON.stringify(recorded.page2);
        });
        const io = createSenseIo({ meta: meta(), castra: fakeCastra(), env: {}, traceFindingParse: opts.traceParse });
        const pr = await io.queryPrForBabysit({ id: "test-forge", pr: { number: 719 } }, { repo: { path: "/repo", owner_with_name: "Balexda/March" } });
        return { pr, sent };
      };

      it("retains the recorded queries with additive finding fields and the production page size", async () => {
        const { sent } = await observe();
        expect(sent).toHaveLength(2);
        sent.forEach((args, i) => {
          expect(args.map((arg) => arg
            .replace("reviews(first: 100", "reviews(first: 2")
            .replace(/      findingThreads: reviewThreads\(first: 100\) \{[\s\S]*?^      \}\n/gm, ""),
          )).toEqual(recorded.args[i]);
        });
      });

      it("carries a thread's source review ID without using the current head", async () => {
        // Both recorded threads came from the change request on head A and are
        // resolved. The only derived edit reopens the first one.
        const { pr } = await observe({ edit: (page) => {
          page.data.repository.pullRequest.reviewThreads.nodes[0].isResolved = false;
        } });
        const thread = recorded.page1.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0];
        expect(thread.pullRequestReview.fullDatabaseId).toBe(CHANGES_ON_A);
        const source = recorded.page1.data.repository.pullRequest.reviews.nodes
          .find((review: any) => review.fullDatabaseId === CHANGES_ON_A);
        expect(source.commit.oid).not.toBe(recorded.page1.data.repository.pullRequest.headRefOid);
        expect(pr.unresolved_threads).toEqual([expect.objectContaining({ id: thread.databaseId, source_review_id: Number(CHANGES_ON_A) })]);
      });

      it("produces the reopened-thread slice.pr.changed body the thread budget tests consume", async () => {
        const { pr } = await observe({ edit: (page) => {
          page.data.repository.pullRequest.reviewThreads.nodes[0].isResolved = false;
        } });
        const loop = {
          perSlice: { "test-forge": { pr } }, sessions: [],
          mergePolicy: { byTaskType: { forge: { botApprovers: ["coderabbitai"] } } },
        } as unknown as LoopState;
        const reopened = JSON.parse(fixture("pr-719-reopened-thread-slice-pr-changed.json"));
        expect(diffObserved(emptySystemState(), loop)).toEqual([{
          ...reopened,
          pr: { ...reopened.pr, finding_evidence: { complete: false, threads: [] } },
        }]);
      });

      it("preserves replay of the recorded event and signals missing finding coverage in a new event", async () => {
        const { pr } = await observe();
        const loop = {
          perSlice: { "test-forge": { pr } }, sessions: [],
          mergePolicy: { byTaskType: { forge: { botApprovers: ["coderabbitai"] } } },
        } as unknown as LoopState;
        const legacy = JSON.parse(fixture("pr-719-slice-pr-changed.json"));
        expect(foldEvents([{ ...legacy, source: "herald", ts: "2026-12-01T00:00:00Z", seq: 1 }])
          .slices["test-forge"].pr).not.toHaveProperty("finding_evidence");
        expect(diffObserved(emptySystemState(), loop)).toEqual([{
          ...legacy,
          pr: { ...legacy.pr, finding_evidence: { complete: false, threads: [] } },
        }]);
      });

      it("matches the recorded finding queries apart from the finding page size", async () => {
        const { pr, sent } = await observe({ page1: findings.page1, threadPage: () => findings.page2 });
        // The finding recording predates the legacy connection's review link,
        // which is additive; the review-page recordings above carry it.
        const recordedSize = (args: string[]) => args.map((arg) => arg
          .replace("findingThreads: reviewThreads(first: 100)", "findingThreads: reviewThreads(first: 1)")
          .replace("reviewThreads(first: 100, after: $cursor)", "reviewThreads(first: 1, after: $cursor)")
          .replace(/^ *pullRequestReview \{ fullDatabaseId \}\n/m, ""));
        expect(sent.map(recordedSize)).toEqual(findings.args);
        expect(pr.finding_evidence).toEqual({ complete: true, threads: [RESOLVED, OUTDATED].map((thread_id) => ({
          thread_id, reviewer: "coderabbitai", classification: "bot", severity: "minor",
          origin_sha: origin, raised_on_approved_head: false, resolved: true, outdated: true,
        })) });
      });

      // See the fixture README for the fields deliberately varied to model a
      // finding resolved between polls. The recording has both threads resolved.
      const unresolvedOutdated = () => ({ ...structuredClone(recordedFindings.nodes[0]), isResolved: false });
      const resolvedFinding = () => structuredClone(recordedFollowUp.nodes[0]);
      const withFindings = (hasNextPage: boolean) => (page: any) => {
        const pr = page.data.repository.pullRequest;
        pr.reviewThreads.nodes[0].isResolved = false;
        if (!hasNextPage) pr.reviewThreads.nodes.splice(1, 1);
        pr.findingThreads = {
          ...structuredClone(recordedFindings),
          nodes: [unresolvedOutdated()],
          ...(hasNextPage ? {} : { totalCount: 1, pageInfo: { ...recordedFindings.pageInfo, hasNextPage: false } }),
        };
      };
      const followUp = (nodes: unknown[], hasNextPage = false) => {
        const page = structuredClone(findings.page2);
        const threads = page.data.repository.pullRequest.reviewThreads;
        threads.nodes = nodes;
        threads.pageInfo.hasNextPage = hasNextPage;
        if (hasNextPage) threads.pageInfo.endCursor = THREAD_CURSOR;
        return page;
      };

      it("publishes a first-seen resolved finding while retaining the outdated legacy response input", async () => {
        const { pr: before } = await observe({ edit: withFindings(false) });
        const { pr: after, sent } = await observe({
          edit: withFindings(true),
          threadPage: () => followUp([unresolvedOutdated(), resolvedFinding()]),
        });
        expect(sent.find((args) => args.includes(`cursor=${THREAD_CURSOR}`))?.join(" ")).toContain(
          "reviewThreads(first: 100, after: $cursor)",
        );
        const loop = (pr: unknown) => ({
          perSlice: { "test-forge": { pr } }, sessions: [],
          mergePolicy: { byTaskType: { forge: { botApprovers: ["coderabbitai"] } } },
        }) as unknown as LoopState;
        const [baseline] = diffObserved(emptySystemState(), loop(before));
        const prior = foldEvents([{ ...baseline, source: "herald", ts: "2026-12-01T00:00:00Z", seq: 1 } as HeraldEvent]);
        const [change] = diffObserved(prior, loop(after));
        expect(change).toMatchObject({
          type: "slice.pr.changed",
          pr: {
            finding_evidence: { complete: true, threads: [
              { thread_id: RESOLVED, reviewer: "coderabbitai", classification: "bot", severity: "minor",
                origin_sha: origin, raised_on_approved_head: false, resolved: true, outdated: true },
              { thread_id: OUTDATED, origin_sha: origin, resolved: false, outdated: true },
            ] },
            unresolved_threads: [{ id: 4680893426, needs_response: false }],
            thread_count: 1,
            needs_response_count: 0,
          },
        });
        const { finding_evidence: evidence, ...legacyAfter } = after;
        expect(evidence).not.toEqual(before.finding_evidence);
        const { finding_evidence: baselineEvidence, ...legacyBefore } = before;
        expect(baselineEvidence.threads).toHaveLength(1);
        expect(legacyAfter).toEqual(legacyBefore);
        reduce(prior, { ...change, source: "herald", ts: "2026-12-01T00:00:01Z", seq: 2 } as HeraldEvent);
        expect(diffObserved(prior, loop(after))).toEqual([]);
      });

      it.each(["unavailable", "repeated cursor", "invalid state", "different head"] as const)(
        "retains partial evidence on %s",
        async (problem) => {
          const threadPage = () => {
            if (problem === "unavailable") throw new Error("follow-up unavailable");
            const page = followUp(problem === "invalid state" ? [{ ...resolvedFinding(), isOutdated: null }] : [unresolvedOutdated()],
              problem === "repeated cursor");
            if (problem === "different head") page.data.repository.pullRequest.headRefOid = "moved";
            return page;
          };
          const { pr, sent } = await observe({ edit: withFindings(true), threadPage });
          expect(sent.filter((args) => args.includes(`cursor=${THREAD_CURSOR}`))).toHaveLength(1);
          expect(pr.finding_evidence).toMatchObject({ complete: false, threads: [{ thread_id: OUTDATED }] });
          expect(pr.unresolved_threads).toMatchObject([{ id: 4680893426 }]);
        },
      );

      it("distinguishes a complete empty finding connection", async () => {
        const { pr } = await observe({ edit: (page) => {
          page.data.repository.pullRequest.findingThreads = { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } };
        } });
        expect(pr.finding_evidence).toEqual({ complete: true, threads: [] });
      });

      it("uses only the last decisive review per reviewer on the original head before creation", async () => {
        const { pr } = await observe({
          edit: (page) => {
            withFindings(false)(page);
            const details = page.data.repository.pullRequest;
            const change = details.reviews.nodes[0];
            details.reviews.nodes.push(
              { ...change, state: "APPROVED", submittedAt: "2026-11-24T13:46:50Z" },
              { ...change, submittedAt: "2026-11-24T13:46:51Z" }, // At creation, excluded.
            );
          },
        });
        expect(pr.finding_evidence.threads[0]).toMatchObject({ origin_sha: origin, raised_on_approved_head: true });
        const { pr: partial } = await observe({ edit: withFindings(false), failPage2: true });
        expect(partial.finding_evidence.threads[0]).toMatchObject({ origin_sha: origin, raised_on_approved_head: null });
      });

      it("traces normal fallbacks and propagates a parse exception through the detail read", async () => {
        const tracer = initOtel({ MARCH_OTEL: "1" }).getTracer();
        const start = tracer.startSpan.bind(tracer);
        const spans: Span[] = [];
        const spy = vi.spyOn(tracer, "startSpan").mockImplementation((...args) => {
          const span = start(...args) as Span;
          spans.push(span);
          return span;
        });
        try {
          const observeBody = (body: unknown) => observe({
            traceParse: traceFindingParse,
            edit: (page) => {
              withFindings(false)(page);
              page.data.repository.pullRequest.findingThreads.nodes[0].comments.nodes[0].body = body;
            },
          });
          const { pr } = await observeBody("");
          expect(pr.finding_evidence.threads[0]).toMatchObject({ classification: "bot", severity: "unknown" });
          await expect(observeBody({ toString: null })).rejects.toThrow(TypeError);
          expect(spans.map((span) => span.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
          for (const span of spans) {
            expect(span.ended).toBe(true);
            expect(span.name).toBe("herald.pr.severity_parse");
            expect(span.spanContext().traceId).toBe(traceIdForDispatch("test-forge"));
            expect(span.parentSpanContext?.spanId).toBe(spanIdForDispatch("test-forge"));
          }
        } finally {
          spy.mockRestore();
          initOtel({});
        }
      });

      it("keeps the legacy unresolved thread preview and shape for a recorded severity header", async () => {
        const { pr } = await observe({
          edit: (page) => {
            page.data.repository.pullRequest.reviewThreads.nodes[0].isResolved = false;
          },
        });
        const first = recorded.page1.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0];
        expect(first.body.indexOf(" Minor**")).toBeGreaterThan(139);
        expect(pr.thread_count).toBe(1);
        expect(pr.unresolved_threads[0]).toMatchObject({
          id: first.databaseId,
          body_preview: first.body.slice(0, 140),
        });
        expect(pr.unresolved_threads[0]).not.toHaveProperty("classification");
        expect(pr.unresolved_threads[0]).not.toHaveProperty("severity");
        expect(pr.unresolved_threads[0]).not.toHaveProperty("body");
      });

      it("recovers cross-page review rounds identically in live folding and replay", async () => {
        const live = emptySystemState();
        const events: HeraldEvent[] = [];
        let botApprovers = ["coderabbitai"];
        const append = (pr: unknown) => {
          const loop = {
            perSlice: { "test-forge": { pr } },
            sessions: [],
            mergePolicy: { byTaskType: { forge: { botApprovers } } },
          } as unknown as LoopState;
          const bodies = diffObserved(live, loop);
          for (const body of bodies) {
            expect(validateEvent({ ...body }).ok).toBe(true);
            const event = { ...body, id: String(events.length), seq: events.length + 1, ts: "2026-12-01T00:00:00Z", profile: "test", source: "herald" } as HeraldEvent;
            events.push(event);
            reduce(live, event);
          }
          expect(diffObserved(live, loop)).toEqual([]);
          return bodies.length;
        };
        const counts = () => getPrReviewRoundCounts(live.prReviewRounds, "balexda/march", 719);

        // A legacy snapshot without history creates no round evidence.
        append({ number: 719, state: "OPEN", reviews_complete: true });
        expect(counts()).toEqual({ reviewRounds: 0, changeRequestRounds: 0, peakChangeRequestRounds: 0 });

        // A failed second page leaves the walk incomplete, so it cannot advance the rounds.
        const partial = await observe({ failPage2: true });
        expect(partial.pr.reviews_complete).toBe(false);
        append(partial.pr);
        expect(counts()).toEqual({ reviewRounds: 0, changeRequestRounds: 0, peakChangeRequestRounds: 0 });

        // The complete walk recovers the change request (page 1) and the approval (page 2).
        const { pr } = await observe();
        expect(pr.reviews_complete).toBe(true);
        expect(pr.review_repository).toBe("balexda/march");
        expect(pr.review_excluded_logins).toEqual(["march-bot"]);
        expect(pr.review_history).toEqual([
          { login: "coderabbitai", author_kind: "bot", state: "CHANGES_REQUESTED", commit_sha: "4e63f7fa059fd9445594a493ae703f3c59de34e3", submitted_at: "2026-11-24T13:46:52Z", review_id: Number(CHANGES_ON_A) },
          { login: "coderabbitai", author_kind: "bot", state: "APPROVED", commit_sha: "28b345ed98cf8c5b8201acc19eff7491abf35b7e", submitted_at: "2026-11-24T13:55:04Z", review_id: Number(APPROVED_ON_B) },
        ]);
        expect(append(pr)).toBe(1);
        expect(counts()).toEqual({ reviewRounds: 2, changeRequestRounds: 1, peakChangeRequestRounds: 1 });

        // Repeats, failed and skipped reads, and the merge all preserve the rounds.
        expect(append((await observe()).pr)).toBe(0);
        append({ ...pr, error: "query failed" });
        append({ ...pr, skipped: "unavailable" });
        append({ ...pr, state: "MERGED" });
        expect(counts()).toEqual({ reviewRounds: 2, changeRequestRounds: 1, peakChangeRequestRounds: 1 });

        // A later profile edit cannot revise replay of the recorded events.
        botApprovers = [];
        expect(foldEvents(events).prReviewRounds).toEqual(live.prReviewRounds);
        for (let split = 1; split < events.length; split++) {
          const saved = JSON.parse(JSON.stringify(foldEvents(events.slice(0, split))));
          expect(foldEvents(events.slice(split), saved).prReviewRounds).toEqual(live.prReviewRounds);
        }
      });

      // The variants below edit one named field of a recorded review node, to reach
      // cases PR #719 does not contain.
      const nodes = (page: any) => page.data.repository.pullRequest.reviews.nodes as any[];
      const node = (page: any, id: string) => nodes(page).find((review) => review.fullDatabaseId === id);

      it("emits a history-only change while the landing evidence stays the same", async () => {
        const before = await observe({ edit: (page) => { node(page, CHANGES_ON_A).state = "COMMENTED"; } });
        const after = await observe();
        const { review_history: beforeHistory, ...beforeLanding } = before.pr;
        const { review_history: afterHistory, ...afterLanding } = after.pr;
        expect(afterLanding).toEqual(beforeLanding);
        expect(afterHistory).not.toEqual(beforeHistory);
        const prev = emptySystemState();
        const loop = (pr: unknown) => ({ perSlice: { "test-forge": { pr } }, sessions: [] }) as unknown as LoopState;
        for (const body of diffObserved(prev, loop(before.pr))) reduce(prev, { ...body, seq: 1, id: "1", ts: "t", profile: "p", source: "herald" } as HeraldEvent);
        expect(diffObserved(prev, loop(after.pr)).map((body) => body.type)).toEqual(["slice.pr.changed"]);
      });

      it("excludes March's own reviews, keeps a missing head as null, and drops unordered history", async () => {
        const self = await observe({ edit: (page) => { node(page, CHANGES_ON_A).author = { login: "March-Bot", __typename: "Bot" }; } });
        expect(self.pr.review_history.map((entry: { review_id: number }) => entry.review_id)).toEqual([Number(APPROVED_ON_B)]);

        const headless = await observe({ edit: (page) => { node(page, CHANGES_ON_A).commit = null; } });
        expect(headless.pr.review_history[0]).toMatchObject({ review_id: Number(CHANGES_ON_A), commit_sha: null });

        const unordered = await observe({ edit: (page) => { node(page, CHANGES_ON_A).fullDatabaseId = null; } });
        expect(unordered.pr.reviews_complete).toBe(true);
        expect(unordered.pr.review_history).toBeUndefined();
      });
    });

    it("follows the review cursor so later pages count toward the gate evidence", async () => {
      const { graphqlCalls, pr } = query(() => JSON.stringify(secondPage("head1")));
      const result = await pr;
      expect(graphqlCalls).toHaveLength(2);
      // The ambient gh path bounds every review GraphQL call.
      const graphqlOpts = childProcessMock.execFile.mock.calls
        .filter((call: any[]) => (call[1] as string[]).includes("graphql"))
        .map((call: any[]) => call[2]);
      expect(graphqlOpts).toHaveLength(2);
      for (const opts of graphqlOpts) expect(opts).toMatchObject({ timeout: 30_000, killSignal: "SIGKILL" });
      expect(graphqlCalls[1].some((a) => a.includes("reviews(first: 100, after: $cursor)"))).toBe(true);
      expect(result.human_approval_count).toBe(1);
      expect(result.reviews_complete).toBe(true);
      expect(result.coderabbit).toMatchObject({ decision: "APPROVED", decision_commit_sha: "head1", decision_is_bot: true });
      expect(result.reviews).toEqual([
        { login: "alice", author_kind: "human", state: "APPROVED", commit_sha: "head1", submitted_at: "2026-11-16T10:05:00Z" },
        { login: "coderabbitai", author_kind: "bot", state: "APPROVED", commit_sha: "head1", submitted_at: "2026-11-16T10:00:00Z" },
        { login: "someone", author_kind: "human", state: "COMMENTED", commit_sha: "head1", submitted_at: "2026-11-16T09:00:00Z" },
      ]);
    });

    it("keeps human and bot verdicts distinct by normalized login and excludes March's bot", async () => {
      const { pr } = query(() => {
        const result = secondPage("head1");
        result.data.repository.pullRequest.reviews.nodes = [
          review("APPROVED", "2026-11-16T10:00:00Z", "head1", "Reviewer", "Bot"),
          review("CHANGES_REQUESTED", "2026-11-16T11:00:00Z", "old", "reviewer[BOT]"),
          review("COMMENTED", "2026-11-16T12:00:00Z", "head1", "REVIEWER", "Bot"),
          review("APPROVED", "2026-11-16T10:00:00Z", "head1", "reviewer"),
          review("APPROVED", "2026-11-16T10:00:00Z", "head1", "ALICE"),
          review("DISMISSED", "2026-11-16T11:00:00Z", "head1", "alice"),
          review("APPROVED", "2026-11-16T10:00:00Z", "head1", "MARCH-BOT", "Bot"),
          review("APPROVED", "2026-11-16T12:00:00Z", null, "copilot"),
          review("PENDING", "2026-11-16T12:00:00Z", "head1", "pending"),
        ];
        return JSON.stringify(result);
      });
      const result = await pr;
      expect(result.reviews).toEqual([
        { login: "alice", author_kind: "human", state: "DISMISSED", commit_sha: "head1", submitted_at: "2026-11-16T11:00:00Z" },
        { login: "copilot", author_kind: "human", state: "APPROVED", commit_sha: null, submitted_at: "2026-11-16T12:00:00Z" },
        { login: "reviewer", author_kind: "bot", state: "CHANGES_REQUESTED", commit_sha: "old", submitted_at: "2026-11-16T11:00:00Z" },
        { login: "reviewer", author_kind: "human", state: "APPROVED", commit_sha: "head1", submitted_at: "2026-11-16T10:00:00Z" },
        { login: "someone", author_kind: "human", state: "COMMENTED", commit_sha: "head1", submitted_at: "2026-11-16T09:00:00Z" },
      ]);
    });

    it("keeps verified Copilot review times even when a different-head verdict takes precedence", async () => {
      const head = "a".repeat(40);
      const oldHead = "b".repeat(40);
      const login = "copilot-pull-request-reviewer";
      const { pr } = query(() => {
        const result = secondPage("head1");
        result.data.repository.pullRequest.reviews.nodes = [
          review("APPROVED", "2026-11-16T10:00:00Z", oldHead, login, "Bot"),
          review("COMMENTED", "2026-11-16T11:00:00Z", head, login + "[bot]"),
          review("COMMENTED", "2026-11-16T12:00:00Z", head, login),
        ];
        return JSON.stringify(result);
      });
      expect(await pr).toMatchObject({
        copilot_review_times: { [oldHead]: "2026-11-16T10:00:00Z", [head]: "2026-11-16T11:00:00Z" },
        reviews: expect.arrayContaining([expect.objectContaining({
          login, author_kind: "bot", state: "APPROVED", commit_sha: oldHead,
        })]),
      });
    });

    it("marks evidence incomplete when a changes-requested review has no author", async () => {
      const { pr } = query(() => {
        const result = secondPage("head1");
        result.data.repository.pullRequest.reviews.nodes = [
          review("APPROVED", "2026-11-16T10:00:00Z", "head1", "alice"),
          { state: "CHANGES_REQUESTED", submittedAt: "2026-11-16T11:00:00Z", commit: { oid: "head1" }, author: null } as any,
        ];
        return JSON.stringify(result);
      });
      expect((await pr).reviews_complete).toBe(false);
    });

    it("ignores an approval with no author without marking evidence incomplete", async () => {
      const { pr } = query(() => {
        const result = secondPage("head1");
        result.data.repository.pullRequest.reviews.nodes = [
          { state: "APPROVED", submittedAt: "2026-11-16T11:00:00Z", commit: { oid: "head1" }, author: null } as any,
          { state: "PENDING", submittedAt: null, commit: { oid: "head1" }, author: null } as any,
        ];
        return JSON.stringify(result);
      });
      const result = await pr;
      expect(result.reviews_complete).toBe(true);
      expect(result.reviews.map((r: any) => r.login)).toEqual(["someone"]);
    });

    it("walks past five pages to reach a late verdict", async () => {
      let calls = 0;
      routeExec((_cmd, args) => {
        if (!args.includes("graphql")) return prSummary;
        calls++;
        const cursorArg = args.find((a) => a.startsWith("cursor="));
        if (!cursorArg) return JSON.stringify(firstPage(true));
        const n = Number(cursorArg.slice("cursor=c".length));
        if (n < 7) {
          return JSON.stringify({ data: { repository: { pullRequest: {
            headRefOid: "head1",
            reviews: { pageInfo: { hasNextPage: true, endCursor: `c${n + 1}` }, nodes: [] },
          } } } });
        }
        return JSON.stringify(secondPage("head1"));
      });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
      const result = await io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
      expect(calls).toBe(8);
      expect(result.reviews_complete).toBe(true);
      expect(result.coderabbit?.decision_is_bot).toBe(true);
    });

    it("stops on a repeated cursor and marks the evidence incomplete", async () => {
      routeExec((_cmd, args) => {
        if (!args.includes("graphql")) return prSummary;
        if (!args.some((a) => a.startsWith("cursor="))) return JSON.stringify(firstPage(true));
        return JSON.stringify({ data: { repository: { pullRequest: {
          headRefOid: "head1",
          reviews: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] },
        } } } });
      });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
      const result = await io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
      expect(result.reviews_complete).toBe(false);
    });

    it("keeps evidence incomplete when a final page has no review list", async () => {
      const { pr } = query(() => JSON.stringify({ data: { repository: { pullRequest: {
        headRefOid: "head1",
        reviews: { pageInfo: { hasNextPage: false }, nodes: null },
      } } } }));
      expect((await pr).reviews_complete).toBe(false);
    });

    it("withholds decision_is_bot when the head moves between pages", async () => {
      const { pr } = query(() => JSON.stringify(secondPage("head2")));
      const result = await pr;
      expect(result.coderabbit?.decision_is_bot).toBeUndefined();
    });

    it("withholds decision_is_bot when a follow-up page fails", async () => {
      const { pr } = query(() => { throw new Error("HTTP 502"); });
      const result = await pr;
      expect(result.head_sha).toBe("head1");
      expect(result.coderabbit?.decision_is_bot).toBeUndefined();
      expect(result.reviews_complete).toBe(false);
    });
  });

  it("reports CodeRabbit's standing for the re-review request", async () => {
    routeExec((_cmd, args) => {
      if (args.includes("graphql")) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: "d8e383e",
                mergeStateStatus: "BLOCKED",
                reviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    { state: "CHANGES_REQUESTED", submittedAt: "2026-11-16T09:37:00Z", commit: { oid: "441db76" }, author: { login: "coderabbitai", __typename: "Bot" } },
                  ],
                },
                comments: { nodes: [{ databaseId: 9, body: "@coderabbitai review", createdAt: "2026-11-16T09:29:00Z", url: "u9", author: { login: "me", __typename: "User" }, reactionGroups: [] }] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        });
      }
      return JSON.stringify({ number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "b", title: "t", author: { login: "me" }, statusCheckRollup: [] });
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const pr = await io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
    expect(pr.coderabbit).toEqual({
      decision: "CHANGES_REQUESTED",
      decision_commit_sha: "441db76",
      decision_is_bot: true,
      decision_at: "2026-11-16T09:37:00Z",
      last_review_commit_sha: "441db76",
      last_request_at: "2026-11-16T09:29:00Z",
      last_request_sha: null,
    });
    // A bot's CHANGES_REQUESTED is still not a human changes-requested gate.
    expect(pr.changes_requested_count).toBe(0);
  });

  describe("reviewer conversation comments", () => {
    const CODEX = { login: "chatgpt-codex-connector", __typename: "Bot" };
    const REVIEWER = { login: "reviewer", __typename: "User" };

    /** Codex's review-summary comment body: the two leading HTML comments (summary
     *  marker, then the `v1` state), then its human-readable status. */
    const codexSummary = (codeReview: Record<string, unknown>): string =>
      [
        "<!-- codex-pull-request-review-summary -->",
        `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: codeReview,
          security_review: { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null },
        })} -->`,
        "",
        "<details>",
        "<summary><strong>Codex Review Summary</strong>: ✅ Completed</summary>",
        "</details>",
      ].join("\n");
    const completed = (sha: string) => ({ commit_sha: sha, has_any_findings: false, has_unresolved_findings: false, status: "completed" });

    const comment = (id: number, author: unknown, body: string) => ({
      databaseId: id,
      body,
      createdAt: "2026-11-15T18:53:24Z",
      url: `u${id}`,
      author,
      reactionGroups: [],
    });

    /** Sense PR #5 with the given conversation-comment nodes. */
    async function sensePr(commentNodes: unknown[], threadNodes: unknown[] = []): Promise<any> {
      routeExec((_cmd, args) => {
        if (args.includes("graphql")) {
          return JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: "f277786",
                  mergeStateStatus: "CLEAN",
                  reviews: { nodes: [] },
                  comments: { nodes: commentNodes },
                  reviewThreads: { nodes: threadNodes },
                },
              },
            },
          });
        }
        return JSON.stringify({ number: 5, url: "u", state: "OPEN", mergeable: "MERGEABLE", headRefName: "b", title: "t", author: { login: "me" }, statusCheckRollup: [] });
      });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
      return io.queryPrForBabysit({ pr: { number: 5 } }, { repo: { path: "/repo", owner_with_name: "octo/march" } });
    }

    it("drops it from conversation_comments and surfaces its state as codex_review", async () => {
      const pr = await sensePr([
        comment(201, CODEX, codexSummary(completed("f277786"))),
        comment(202, REVIEWER, "please reconsider the spec"),
        // A real finding Codex posts as a comment carries no summary marker → kept.
        comment(203, CODEX, "Codex found an issue: the retry budget is never reset."),
      ]);
      expect(pr.conversation_comments.map((c: any) => c.id)).toEqual([202, 203]);
      expect(pr.codex_review).toEqual({ commit_sha: "f277786", status: "completed", has_unresolved_findings: false });
    });

    it("matches on the marker for the drop, but reads state only from a bot-authored summary", async () => {
      // A commenter pasting the markers cannot forge the per-commit review signal:
      // their comment is dropped like any summary, and Codex's own state stands.
      const forged = await sensePr([
        comment(201, CODEX, codexSummary({ commit_sha: "f277786", has_any_findings: true, has_unresolved_findings: true, status: "completed" })),
        comment(202, REVIEWER, codexSummary(completed("f277786"))),
        comment(203, { login: "other[bot]", __typename: "Bot" }, codexSummary(completed("f277786"))),
      ]);
      expect(forged.conversation_comments).toEqual([]);
      expect(forged.codex_review).toEqual({ commit_sha: "f277786", status: "completed", has_unresolved_findings: true });

      // With no bot-authored summary at all there is no state to trust.
      const humanOnly = await sensePr([comment(202, REVIEWER, codexSummary(completed("f277786")))]);
      expect(humanOnly.conversation_comments).toEqual([]);
      expect(humanOnly.codex_review).toBeNull();
    });

    it("keeps reviewer chatter out of fix and merge decisions while retaining human and inline feedback", async () => {
      // The sensed PR, fed through the real consumers of `conversation_comments`.
      const babysit = (pr: unknown): string[] => {
        const state: LoopState = {
          ts: "2026-11-15T19:00:00Z",
          statePresent: true,
          stateError: null,
          raw: { slices: {}, repo: { default_branch: "main" } },
          slices: { s: { worker_session_id: "w", stage: "pr-open", pr: { number: 5 }, pr_open_at: "2026-11-15T18:00:00Z" } },
          archived: {},
          repoPath: "/repo",
          workerGroup: "legate-workers",
          sessions: [{ id: "w", group: "legate-workers", status: "idle" }],
          sessionsById: new Map(),
          workers: { waiting: 0, running: 0, idle: 1, error: 0, stopped: 0, other: 0 },
          smithy: { ok: true, ready: [], queue: { dispatchable: 0, blocked: 0, total: 0 } },
          perSlice: { s: { recentOutput: { output: "" }, pr } },
        };
        return assess(state).map((d) => d.kind);
      };

      const rabbit = { login: "coderabbitai[bot]", __typename: "Bot" };
      const marker = "<!-- coderabbit-ai-generated:v1 -->";
      const progress = "> Currently processing new changes in this PR.";
      const rateLimit = "> ## Rate limit exceeded\n> Please wait **6 minutes and 43 seconds**.";
      const pause = "> ## Reviews paused";
      const chatter = [
        comment(201, CODEX, codexSummary(completed("f277786"))),
        comment(202, rabbit, marker + "\nWalkthrough"),
        comment(203, rabbit, marker + "\n" + " ".repeat(300) + "\n" + progress),
        comment(204, rabbit, marker + "\n" + rateLimit),
        comment(205, rabbit, marker + "\n" + pause),
        comment(206, REVIEWER, "[march-bot] @coderabbitai review"),
        comment(207, REVIEWER, marker + "\n" + progress),
        comment(208, { login: "unrelated[bot]", __typename: "Bot" }, marker + "\n" + rateLimit),
        comment(209, { login: "coderabbitai", __typename: "User" }, marker + "\n" + pause),
      ];
      const statusOnly = await sensePr(chatter);
      expect(statusOnly.conversation_comments).toEqual([]);
      const created_at = chatter[0].createdAt;
      expect(statusOnly.reviewer_notices).toEqual([
        { reviewer: "codex", kind: "status", created_at },
        { reviewer: "coderabbit", kind: "status", created_at },
        { reviewer: "coderabbit", kind: "in_progress", created_at },
        { reviewer: "coderabbit", kind: "rate_limited", created_at, comment_id: 204, reset_at: "2026-11-15T19:00:07.000Z" },
        { reviewer: "coderabbit", kind: "paused", created_at, comment_id: 205 },
      ]);
      expect(babysit(statusOnly)).not.toContain("comment-fix");
      expect(mergeBlocker({}, statusOnly)).toBe("none");

      const withFeedback = await sensePr([
        ...chatter,
        comment(210, REVIEWER, "Please reconsider the spec.\n" + marker + "\n[march-bot] @coderabbitai review"),
      ]);
      expect(withFeedback.conversation_comments.map((c: any) => c.id)).toEqual([210]);
      expect(babysit(withFeedback)).toContain("comment-fix");
      expect(mergeBlocker({}, withFeedback)).toBe("owes_comments");

      const withThread = await sensePr(chatter, [{
        isResolved: false,
        comments: { nodes: [{ ...comment(211, rabbit, marker + "\nFix this line"), path: "src/app.ts", line: 12 }] },
      }]);
      expect(withThread.unresolved_threads).toMatchObject([{ id: 211, needs_response: true }]);
      expect(mergeBlocker({}, withThread)).toBe("owes_review_threads");
    });
    it("drops CodeRabbit's generated comments and review-bot commands, but keeps a mid-comment mention", async () => {
      const CODERABBIT = { login: "coderabbitai", __typename: "Bot" };
      const rabbit = (rest: string) => `<!-- coderabbit-ai-generated:v1 -->\n\n${rest}`;
      const pr = await sensePr([
        comment(301, REVIEWER, "@coderabbitai review\n\n<!-- march-coderabbit-request:f277786 -->"),
        comment(302, CODERABBIT, rabbit("<!-- This is an auto-generated comment: summarize by coderabbit.ai -->")),
        comment(303, CODERABBIT, rabbit("<!-- This is an auto-generated reply by CodeRabbit -->\nReview triggered.")),
        comment(304, REVIEWER, "@codex review"),
        // Genuine feedback that mentions the bot further down is still feedback.
        comment(305, REVIEWER, "The cache key is wrong — @coderabbitai flagged it too."),
      ]);
      expect(pr.conversation_comments.map((c: any) => c.id)).toEqual([305]);
      expect(pr.coderabbit.last_request_sha).toBe("f277786");
    });
  });

  it("skips when the slice has no PR number", async () => {
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const pr = await io.queryPrForBabysit({}, { repo: { owner_with_name: "octo/march" } });
    expect(pr).toEqual({ skipped: true, reason: "missing_pr_number" });
    expect(childProcessMock.execFile).not.toHaveBeenCalled();
  });
});

describe("discoverPrForSlice (branch-based lookup)", () => {
  // Regression for issue #178 bug 1: the candidate filter awaits the async
  // prMatchesSliceBranch. Before the fix it filtered on the raw Promise (always
  // truthy), so every open PR "matched" and the newest one was adopted —
  // including a PR on the wrong branch.
  it("does NOT adopt a newer PR on the wrong branch; picks the branch match", async () => {
    let viewedNumber: string | undefined;
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("list")) {
        // Wrong-branch PR is NEWER — if the predicate isn't awaited it would
        // win the createdAt sort and be (incorrectly) adopted.
        return JSON.stringify([
          {
            number: 99,
            url: "https://github.com/octo/march/pull/99",
            state: "OPEN",
            headRefName: "feature/wrong",
            title: "Unrelated",
            createdAt: "2026-05-20T10:00:00Z",
          },
          {
            number: 42,
            url: "https://github.com/octo/march/pull/42",
            state: "OPEN",
            headRefName: "feature/right",
            title: "Ours",
            createdAt: "2026-05-20T01:00:00Z",
          },
        ]);
      }
      if (cmd === "gh" && args.includes("view")) {
        viewedNumber = args[2];
        return JSON.stringify({
          number: Number(viewedNumber),
          url: "https://github.com/octo/march/pull/" + viewedNumber,
          state: "OPEN",
          mergeable: "MERGEABLE",
          headRefName: "feature/right",
          title: "Ours",
          author: { login: "me" },
          statusCheckRollup: [],
        });
      }
      if (args.includes("graphql")) {
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      }
      return "";
    });

    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const slice = { branch: "feature/right" };
    const state = { repo: { path: "/repo", owner_with_name: "octo/march" } };
    const pr = await io.discoverPrForSlice(slice, state, "sess-1");

    expect(pr).not.toBeNull();
    expect(pr.number).toBe(42);
    expect(pr.head_branch).toBe("feature/right");
    expect(viewedNumber).toBe("42"); // never hydrated the wrong-branch PR #99
  });

  it("returns null when no candidate matches the slice branch", async () => {
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("list")) {
        return JSON.stringify([
          {
            number: 99,
            url: "https://github.com/octo/march/pull/99",
            state: "OPEN",
            headRefName: "feature/wrong",
            title: "Unrelated",
            createdAt: "2026-05-20T10:00:00Z",
          },
        ]);
      }
      return "";
    });

    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const pr = await io.discoverPrForSlice(
      { branch: "feature/right" },
      { repo: { path: "/repo", owner_with_name: "octo/march" } },
      "sess-2",
    );
    expect(pr).toBeNull();
  });
});

describe("discoverPrForSlice escalated-slice floor skip (#173)", () => {
  // An escalated slice's last_action is the escalation timestamp; the open PR it
  // must adopt was opened during an EARLIER dispatch, so it predates last_action.
  // discoverPrForSlice skips the prDiscoverySince floor for escalated slices so
  // Herald can observe that PR (the legate then adopts from the fold). The floor
  // still applies to the implementing/babysit discovery path.
  const routeBranchPr = (created: string) =>
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("list")) {
        return JSON.stringify([
          { number: 42, url: "https://github.com/octo/march/pull/42", state: "OPEN", headRefName: "feature/right", title: "Ours", createdAt: created },
        ]);
      }
      if (cmd === "gh" && args.includes("view")) {
        return JSON.stringify({
          number: 42,
          url: "https://github.com/octo/march/pull/42",
          state: "OPEN",
          mergeable: "MERGEABLE",
          headRefName: "feature/right",
          title: "Ours",
          author: { login: "me" },
          statusCheckRollup: [],
        });
      }
      if (args.includes("graphql")) {
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      }
      return "";
    });

  const state = () => ({ repo: { path: "/repo", owner_with_name: "octo/march" } });
  const PR_CREATED = "2026-05-20T01:00:00Z"; // BEFORE the slice's last_action below
  const LAST_ACTION = "2026-05-25T00:00:00Z";

  it("finds the branch's open PR for an escalated slice even though it predates last_action", async () => {
    routeBranchPr(PR_CREATED);
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const slice = { branch: "feature/right", last_action: LAST_ACTION, stage: "escalated" };
    const pr = await io.discoverPrForSlice(slice, state(), "sess-x");
    expect(pr).not.toBeNull();
    expect(pr.number).toBe(42);
    expect(pr.head_branch).toBe("feature/right");
  });

  it("still floors candidates by last_action for a non-escalated (implementing) slice", async () => {
    routeBranchPr(PR_CREATED);
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const slice = { branch: "feature/right", last_action: LAST_ACTION, stage: "implementing" };
    // The since floor excludes the older PR — original behavior preserved.
    expect(await io.discoverPrForSlice(slice, state(), "sess-x")).toBeNull();
  });

  it("returns null for an escalated slice when no open PR matches its branch", async () => {
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("list")) {
        return JSON.stringify([
          { number: 99, url: "https://github.com/octo/march/pull/99", state: "OPEN", headRefName: "feature/wrong", title: "Unrelated", createdAt: PR_CREATED },
        ]);
      }
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const slice = { branch: "feature/right", last_action: LAST_ACTION, stage: "escalated" };
    expect(await io.discoverPrForSlice(slice, state(), "sess-x")).toBeNull();
  });
});

describe("discoverPrForSlice with a Steward-reported pull request", () => {
  // The Steward reports the PR it opened (`slice.steward.published`); the
  // observer carries it as `steward_published` and reads that PR by number.
  const BRANCH = "feature/smithy/forge/x";
  const state = () => ({ repo: { path: "/repo", owner_with_name: "octo/march" } });
  const report = (over: Record<string, unknown> = {}) => ({
    prNumber: 42, url: "https://github.com/octo/march/pull/42", headSha: "a".repeat(40), headBranch: BRANCH, ...over,
  });
  /** Each test gets its own slice id: settled reads are remembered per profile. */
  let sliceSeq = 0;
  const reported = (over: Record<string, unknown> = {}) => ({
    id: `reported-${++sliceSeq}`, branch: "smithy/forge/x", stage: "implementing", steward_published: report(), ...over,
  });

  /** Routes gh for one open PR on `headRefName`; returns the GitHub calls made, in order. */
  function routePr(options: { headRefName?: string; viewFails?: () => boolean; isCrossRepository?: boolean } = {}): string[] {
    const calls: string[] = [];
    routeExec((cmd, args) => {
      if (cmd !== "gh") return cmd === "git" && args.includes("get-url") ? "https://github.com/octo/march.git\n" : "";
      const headRefName = options.headRefName ?? BRANCH;
      if (args.includes("list")) {
        calls.push("list");
        return JSON.stringify([{
          number: 42, url: "https://github.com/octo/march/pull/42", state: "OPEN", headRefName,
          title: "forge: x", createdAt: "2026-05-20T01:00:00Z", isCrossRepository: false,
        }]);
      }
      if (args.includes("view")) {
        calls.push("view:" + args[2]);
        if (options.viewFails?.()) throw new Error("HTTP 502");
        return JSON.stringify({
          number: Number(args[2]), url: "https://github.com/octo/march/pull/" + args[2], state: "OPEN",
          mergeable: "MERGEABLE", headRefName, title: "forge: x", author: { login: "me" }, statusCheckRollup: [],
          ...(options.isCrossRepository !== undefined && { isCrossRepository: options.isCrossRepository }),
        });
      }
      if (args.includes("graphql")) {
        calls.push("threads");
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      }
      return "";
    });
    return calls;
  }

  it("reads the reported PR by number: no session scrape, no branch listing, fewer GitHub calls", async () => {
    const sessionOutput = vi.fn(async () => "PR: https://github.com/octo/march/pull/42");
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput }) });

    const byNumber = routePr();
    const pr = await io.discoverPrForSlice(reported(), state(), "sess-1");
    expect(pr).toMatchObject({ number: 42, head_branch: BRANCH, state: "OPEN" });
    expect(byNumber).toEqual(["view:42", "threads"]);
    expect(sessionOutput).not.toHaveBeenCalled();
    // The ambient gh path bounds the detail read: a `gh pr view` that never
    // returned would hold discovery, and the read limit only counts a rejection.
    const viewOpts = childProcessMock.execFile.mock.calls
      .filter((call: any[]) => call[0] === "gh" && (call[1] as string[]).includes("view"))
      .map((call: any[]) => call[2]);
    expect(viewOpts.length).toBeGreaterThan(0);
    for (const opts of viewOpts) expect(opts).toMatchObject({ timeout: 30_000, killSignal: "SIGKILL" });

    // The same slice without a report: one listing more, before the same detail read.
    const byBranch = routePr();
    const noReport = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    await noReport.discoverPrForSlice(reported({ steward_published: undefined }), state(), "sess-1");
    expect(byBranch).toEqual(["list", "view:42", "threads"]);
    expect(byNumber.length).toBeLessThan(byBranch.length);
  });

  it("ignores a report whose head branch is not the slice's, at no extra GitHub call", async () => {
    const calls = routePr();
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    const slice = reported({ steward_published: report({ prNumber: 99, headBranch: "feature/someone-else" }) });
    const pr = await io.discoverPrForSlice(slice, state(), "sess-1");
    // PR #99 is never read; discovery by branch finds the slice's own PR as before.
    expect(pr).toMatchObject({ number: 42 });
    expect(calls).toEqual(["list", "view:42", "threads"]);
  });

  it.each([
    ["a report without a usable number", { prNumber: 0 }],
    ["a report without a head branch", { headBranch: "" }],
  ])("falls back to discovery by branch for %s", async (_name, over) => {
    const calls = routePr();
    const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    await io.discoverPrForSlice(reported({ steward_published: report(over) }), state(), "sess-1");
    expect(calls).toEqual(["list", "view:42", "threads"]);
  });

  it("never adopts a PR whose head differs from the report, and reads it by number only once", async () => {
    // GitHub says PR #42's head is another branch than the Steward reported.
    const calls = routePr({ headRefName: "feature/other" });
    const slice = reported();
    const io = () => createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });

    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toBeNull();
    expect(calls).toEqual(["view:42", "threads"]); // no branch listing on the same tick

    // Later ticks (Herald rebuilds the bundle each tick) go back to discovery by
    // branch and never read the mismatching number again.
    calls.length = 0;
    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toBeNull();
    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toBeNull();
    expect(calls).toEqual(["list", "list"]);
  });

  it("retries a failed by-number read on later ticks, then gives up to discovery by branch", async () => {
    let failing = true;
    const calls = routePr({ viewFails: () => failing });
    const slice = reported();
    const io = () => createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });

    // Three ticks fail: one GitHub call each, and no branch listing beside it.
    for (let tick = 0; tick < 3; tick++) expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toBeNull();
    expect(calls).toEqual(["view:42", "view:42", "view:42"]);

    // From then on the report is set aside and discovery by branch runs.
    calls.length = 0;
    failing = false;
    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toMatchObject({ number: 42 });
    expect(calls).toEqual(["list", "view:42", "threads"]);
  });

  it("a read that fails once and then succeeds adopts the PR", async () => {
    let failing = true;
    const calls = routePr({ viewFails: () => failing });
    const slice = reported();
    const io = () => createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }) });
    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toBeNull();
    failing = false;
    expect(await io().discoverPrForSlice(slice, state(), "sess-1")).toMatchObject({ number: 42 });
    expect(calls).toEqual(["view:42", "view:42", "threads"]);
  });

  describe("on the Tessera path", () => {
    const tessera = () => ({
      issueGitHubToken: vi.fn(async () => ({ token: "ghs_test", identity: "march-bot", source: "tessera", expiresAt: "2099-01-01T00:00:00Z" })),
    }) as any;

    it("reads the reported PR by number instead of listing each branch variant", async () => {
      const calls = routePr({ isCrossRepository: false });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }), tessera: tessera() });
      const pr = await io.discoverPrForSlice(reported(), state(), "sess-1");
      expect(pr).toMatchObject({ number: 42, head_branch: BRANCH });
      expect(calls).toEqual(["view:42", "threads"]);

      // Without the report: one listing per branch variant, then the detail read.
      calls.length = 0;
      const noReport = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }), tessera: tessera() });
      await noReport.discoverPrForSlice(reported({ steward_published: undefined }), state(), "sess-1");
      expect(calls).toEqual(["list", "list", "view:42", "threads"]);
    });

    it("ignores a report whose URL is in another repository", async () => {
      const calls = routePr({ isCrossRepository: false });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }), tessera: tessera() });
      const slice = reported({ steward_published: report({ url: "https://github.com/fork/march/pull/42" }) });
      await io.discoverPrForSlice(slice, state(), "sess-1");
      expect(calls).toEqual(["list", "list", "view:42", "threads"]);
    });

    it("never adopts a reported PR that comes from a fork", async () => {
      const calls = routePr({ isCrossRepository: true });
      const io = createSenseIo({ meta: meta(), castra: fakeCastra({ sessionOutput: async () => "" }), tessera: tessera() });
      expect(await io.discoverPrForSlice(reported(), state(), "sess-1")).toBeNull();
      expect(calls).toEqual(["view:42"]);
    });
  });
});

describe("syncDefaultBranch (Herald-owned, via the raw bundle — #300)", () => {
  it("fetches/switches/pulls the known default branch and returns the result", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("rev-parse")) return "deadbeef\n";
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const result = await io.syncDefaultBranch({ repo: { path: "/repo", default_branch: "main" } });
    expect(result).toMatchObject({ default_branch: "main", synced: true, head: "deadbeef" });
    const joined = calls.map((c) => c.join(" "));
    expect(joined).toContain("git fetch origin main");
    expect(joined).toContain("git switch main");
    expect(joined).toContain("git pull --ff-only origin main");
  });

  it("resolves a non-`main` default (e.g. master) via origin/HEAD when none is known", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("symbolic-ref")) return "origin/master\n";
      if (args.includes("rev-parse")) return "cafe\n";
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const result = await io.syncDefaultBranch({ repo: { path: "/repo" } });
    expect(result).toMatchObject({ default_branch: "master", synced: true });
    const joined = calls.map((c) => c.join(" "));
    expect(joined).toContain("git fetch origin master");
    expect(joined).toContain("git pull --ff-only origin master");
  });

  it("rewrites SSH remotes to token-auth HTTPS on the network ops when a token is set (#301)", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("rev-parse")) return "deadbeef\n";
      return "";
    });
    // env-injected token → the fetch/pull carry the insteadOf rewrite; the local
    // `switch` does not need auth.
    const io = createSenseIo({ meta: meta(), castra: fakeCastra(), env: { GH_TOKEN: "ghs_abc" } as NodeJS.ProcessEnv });
    await io.syncDefaultBranch({ repo: { path: "/repo", default_branch: "main" } });
    const fetch = calls.find((c) => c.includes("fetch"))!;
    const pull = calls.find((c) => c.includes("pull"))!;
    const sw = calls.find((c) => c.includes("switch"))!;
    const rewrite = "url.https://x-access-token:ghs_abc@github.com/.insteadOf=git@github.com:";
    expect(fetch).toContain(rewrite);
    expect(pull).toContain(rewrite);
    // The rewrite precedes the subcommand (it is a top-level `git -c` flag).
    expect(fetch.indexOf("-c")).toBeLessThan(fetch.indexOf("fetch"));
    expect(sw).not.toContain(rewrite);
  });

  it("emits no rewrite when no token is set (falls back to the remote as-is)", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("rev-parse")) return "deadbeef\n";
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra(), env: {} as NodeJS.ProcessEnv });
    await io.syncDefaultBranch({ repo: { path: "/repo", default_branch: "main" } });
    const fetch = calls.find((c) => c.includes("fetch"))!;
    expect(fetch).toEqual(["git", "fetch", "origin", "main"]);
  });
});

describe("checkout position (#592)", () => {
  it("syncDefaultBranch reports origin head and commits behind/ahead after the fetch", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("--verify")) return "0123abcd\n";
      if (args.includes("rev-parse")) return "deadbeef\n";
      if (args.includes("rev-list")) return "1\t4\n";
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const result = await io.syncDefaultBranch({ repo: { path: "/repo", default_branch: "main" } });
    expect(result).toMatchObject({ head: "deadbeef", origin_head: "0123abcd", ahead: 1, behind: 4 });
    expect(calls.map((c) => c.join(" "))).toContain("git rev-list --left-right --count HEAD...refs/remotes/origin/main");
  });

  it("checkoutStatus reads HEAD and position without fetching, nulls when unreadable", async () => {
    const calls: string[][] = [];
    routeExec((cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes("symbolic-ref")) return "origin/master\n";
      if (args.includes("--verify")) throw new Error("no such ref");
      if (args.includes("rev-parse")) return "cafe\n";
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const status = await io.checkoutStatus({ repo: { path: "/repo" } });
    expect(status).toEqual({ default_branch: "master", head: "cafe", origin_head: null, behind: null, ahead: null });
    expect(calls.some((c) => c.includes("fetch") || c.includes("pull"))).toBe(false);
  });
});

describe("gitHubAuthConfigArgs (#301)", () => {
  it("emits accumulating insteadOf rewrites for both SSH remote forms when a token is set", () => {
    const args = gitHubAuthConfigArgs({ GH_TOKEN: "tok" } as NodeJS.ProcessEnv);
    expect(args).toEqual([
      "-c",
      "url.https://x-access-token:tok@github.com/.insteadOf=git@github.com:",
      "-c",
      "url.https://x-access-token:tok@github.com/.insteadOf=ssh://git@github.com/",
    ]);
  });

  it("prefers GH_TOKEN over GITHUB_TOKEN, and trims", () => {
    const args = gitHubAuthConfigArgs({ GH_TOKEN: " a ", GITHUB_TOKEN: "b" } as NodeJS.ProcessEnv);
    expect(args[1]).toContain("x-access-token:a@github.com");
  });

  it("falls back to GITHUB_TOKEN when GH_TOKEN is absent", () => {
    const args = gitHubAuthConfigArgs({ GITHUB_TOKEN: "b" } as NodeJS.ProcessEnv);
    expect(args[1]).toContain("x-access-token:b@github.com");
  });

  it("returns [] when neither token is set", () => {
    expect(gitHubAuthConfigArgs({} as NodeJS.ProcessEnv)).toEqual([]);
  });
});

describe("listOpenPrs (open-PR change-cursor probe)", () => {
  it("builds the number→{updatedAt,headRefName} index from one graphql call", async () => {
    let graphqlArgs: string[] | undefined;
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("graphql")) {
        graphqlArgs = args;
        return JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  { number: 7, updatedAt: "T2", headRefName: "feature/a" },
                  { number: 9, updatedAt: "T1", headRefName: "feature/b" },
                ],
              },
            },
          },
        });
      }
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const result = await io.listOpenPrs({ repo: { owner_with_name: "octo/march" } });
    expect(result instanceof Map).toBe(true);
    const map = result as Map<number, { updatedAt: string; headRefName: string }>;
    expect(map.get(7)).toEqual({ updatedAt: "T2", headRefName: "feature/a" });
    expect(map.get(9)).toEqual({ updatedAt: "T1", headRefName: "feature/b" });
    // The owner/name are passed as graphql variables, split from owner_with_name.
    expect(graphqlArgs).toEqual(expect.arrayContaining(["owner=octo", "name=march"]));
  });

  it("returns {error} (never throws) when the repo owner can't be resolved", async () => {
    routeExec((cmd, args) => (cmd === "gh" && args.includes("repo") ? "" : "")); // empty nameWithOwner
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    expect(await io.listOpenPrs({ repo: { path: "/repo" } })).toEqual({ error: "repo owner unavailable" });
  });

  it("returns {error} when the probe query fails (so the caller degrades, not strands)", async () => {
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("graphql")) throw new Error("HTTP 403: rate limit exceeded");
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    const result = await io.listOpenPrs({ repo: { owner_with_name: "octo/march" } });
    expect(result).toMatchObject({ error: expect.stringContaining("rate limit") });
  });
});

describe("repoOwner caching (#gh-over-usage)", () => {
  it("runs no PR query (no `gh pr view` / `gh pr list` fallback) on an owner mismatch", async () => {
    const prCalls: string[][] = [];
    routeExec((cmd, args) => {
      if (cmd === "git" && args.includes("remote.origin.url")) return "https://github.com/octo/march\n";
      if (cmd === "gh" && args[0] === "pr") prCalls.push(args);
      return "[]";
    });
    const state = { repo: { path: "/repo", owner_with_name: "other/march" } };
    const io = createSenseIo({
      meta: meta(),
      castra: fakeCastra({ sessionOutput: async () => "opened https://github.com/other/march/pull/9" }),
      warn: () => {},
    });
    expect(await io.queryPrForBabysit({ pr: { number: 9 } }, state)).toMatchObject({ skipped: true, reason: "repo_owner_mismatch" });
    expect(await io.discoverPrForSlice({ branch: "feature/x" }, state, "sess-1")).toBeNull();
    const ioNoUrl = createSenseIo({ meta: meta(), castra: fakeCastra(), warn: () => {} });
    expect(await ioNoUrl.discoverPrForSlice({ branch: "feature/x" }, state, "sess-1")).toBeNull();
    expect(prCalls).toEqual([]);
  });

  it("observes the origin repo, not gh's default remote, so observation matches Legate mutations", async () => {
    let repoViews = 0;
    const prArgs: string[][] = [];
    routeExec((cmd, args) => {
      if (cmd === "git" && args.includes("remote.origin.url")) return "git@github.com:octo/march.git\n";
      if (cmd === "gh" && args.includes("repo")) { repoViews++; return "upstream/march"; }
      if (cmd === "gh" && args.includes("pr")) {
        prArgs.push(args);
        return JSON.stringify({ number: 7, state: "OPEN", headRefName: "b", author: { login: "me" }, statusCheckRollup: [] });
      }
      if (args.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    await io.queryPrForBabysit({ pr: { number: 7 } }, { repo: { path: "/repo" } });
    expect(repoViews).toBe(0);
    expect(prArgs[0]).toEqual(expect.arrayContaining(["-R", "octo/march"]));
  });

  it("refuses to observe when a configured owner_with_name disagrees with origin", async () => {
    const warnings: string[] = [];
    routeExec((cmd, args) => (cmd === "git" && args.includes("remote.origin.url") ? "https://github.com/octo/march\n" : ""));
    const io = createSenseIo({ meta: meta(), castra: fakeCastra(), warn: m => warnings.push(m) });
    expect(await io.listOpenPrs({ repo: { path: "/repo", owner_with_name: "other/march" } }))
      .toEqual({ error: "repo owner unavailable" });
    expect(warnings.join("\n")).toMatch(/repo owner mismatch/);
  });

  it("resolves the owner via gh ONCE and reuses it across PR queries (no per-slice gh repo view)", async () => {
    let repoViews = 0;
    routeExec((cmd, args) => {
      if (cmd === "gh" && args.includes("repo") && args.includes("view")) {
        repoViews++;
        return "octo/march";
      }
      if (cmd === "gh" && args.includes("pr") && args.includes("view")) {
        return JSON.stringify({
          number: Number(args[2]),
          state: "OPEN",
          headRefName: "b",
          author: { login: "me" },
          statusCheckRollup: [],
        });
      }
      if (args.includes("graphql")) {
        return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      }
      return "";
    });
    const io = createSenseIo({ meta: meta(), castra: fakeCastra() });
    // No owner_with_name in state → the owner must be resolved via `gh repo view`.
    const state = { repo: { path: "/repo" } };
    await io.queryPrForBabysit({ pr: { number: 7 } }, state);
    await io.queryPrForBabysit({ pr: { number: 8 } }, state);
    expect(repoViews).toBe(1);
  });
});
