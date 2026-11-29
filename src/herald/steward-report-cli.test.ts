/**
 * @l1 @deterministic @ci
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordStewardSession } from "../castra/steward-skills.js";
import { registerRoutes } from "./service/routes.js";
import { sqliteAvailable } from "./service/sqlite.js";
import { EventStore } from "./service/store.js";
import { runStewardReportPublished, runStewardReportReview, type StewardReportDeps } from "./steward-report-cli.js";

const HERALD = "http://herald.test";
const head = "d".repeat(40);
const pull = {
  number: 12, url: "https://github.com/acme/widgets/pull/12", headRefOid: head, headRefName: "smithy/forge/s1",
  baseRefName: "main", isDraft: false, state: "OPEN",
};

describe("march steward report", () => {
  const previous = process.env.MARCH_STEWARD_SKILLS_DIR;
  let root: string;
  let worktree: string;
  let out: string;
  let err: string;
  let requests: { url: string; body: any }[];
  let commands: string[];

  /** A Steward in `worktree`: Git names the checkout root, `gh` returns `pr`, Herald answers `status`. */
  function steward(over: { pr?: unknown; localHead?: string; status?: number; reply?: unknown; cwd?: string; git?: boolean } = {}): StewardReportDeps {
    return {
      cwd: over.cwd ?? worktree,
      stdout: (text) => { out += text; },
      stderr: (text) => { err += text; },
      run: async (file, args) => {
        commands.push([file, ...args].join(" "));
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") {
          if (over.git === false) throw new Error("not a git repository");
          return worktree + "\n";
        }
        if (file === "git") return (over.localHead ?? head) + "\n";
        if (over.pr instanceof Error) throw over.pr;
        return JSON.stringify(over.pr ?? pull);
      },
      fetchImpl: (async (url: string, init: RequestInit) => {
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify(over.reply ?? { seq: 41 }), { status: over.status ?? 201 });
      }) as unknown as typeof fetch,
    };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-report-"));
    worktree = path.join(root, "worktrees", "feature-s1");
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    process.env.MARCH_STEWARD_SKILLS_DIR = path.join(root, "steward");
    recordStewardSession({ worktreePath: worktree, profile: "march", sliceId: "s1", heraldUrl: HERALD });
    out = "";
    err = "";
    requests = [];
    commands = [];
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.MARCH_STEWARD_SKILLS_DIR;
    else process.env.MARCH_STEWARD_SKILLS_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("sends the review verdict for the slice the checkout belongs to", async () => {
    const code = await runStewardReportReview(
      { verdict: "steering", summary: "  Gated on SD-001. ", question: [" A or B? ", ""] },
      steward({ cwd: path.join(worktree, "src") }),
    );
    expect(code).toBe(0);
    expect(requests).toEqual([{
      url: `${HERALD}/steward-report/review`,
      body: { profile: "march", sliceId: "s1", verdict: "steering", summary: "Gated on SD-001.", questions: ["A or B?"] },
    }]);
    expect(out).toBe('Recorded review verdict "steering" for slice s1 (event 41).\n');
    expect(err).toBe("");
  });

  it("finds the session from the directory itself when Git cannot name the checkout", async () => {
    expect(await runStewardReportReview({ verdict: "passed" }, steward({ git: false }))).toBe(0);
    expect(requests[0].body).toEqual({ profile: "march", sliceId: "s1", verdict: "passed" });
  });

  it.each([
    ["no verdict", {}, "--verdict must be one of"],
    ["an unknown verdict", { verdict: "approved" }, "--verdict must be one of"],
    ["steering without a question", { verdict: "steering", question: ["  "] }, "needs --question"],
    ["failed without a summary", { verdict: "failed", summary: " " }, "needs --summary"],
    ["a summary over the limit", { verdict: "passed", summary: "x".repeat(2001) }, "the limit is 2000"],
    ["too many questions", { verdict: "steering", question: Array.from({ length: 11 }, (_, i) => `q${i}`) }, "at most 10 questions"],
  ])("rejects %s as a usage error and sends nothing", async (_name, opts, message) => {
    expect(await runStewardReportReview(opts, steward())).toBe(2);
    expect(err).toContain(message);
    expect(err).toContain("Usage: march steward report review");
    expect(requests).toEqual([]);
  });

  it("refuses to report from a checkout with no session record, and never borrows a parent's", async () => {
    const nested = path.join(worktree, "nested-checkout");
    fs.mkdirSync(nested);
    const deps = steward({ cwd: nested, git: false });
    expect(await runStewardReportReview({ verdict: "passed" }, deps)).toBe(1);
    expect(await runStewardReportPublished({}, deps)).toBe(1);
    expect(err).toContain("no March steward session record");
    expect(requests).toEqual([]);
  });

  it("reports Herald's reason when Herald refuses or cannot be reached", async () => {
    const refused = steward({ status: 409, reply: { error: "The slice was recovered. This result no longer applies to it." } });
    expect(await runStewardReportReview({ verdict: "passed" }, refused)).toBe(1);
    expect(err).toBe("The result was not recorded: The slice was recovered. This result no longer applies to it.\n");

    err = "";
    const down = { ...steward(), fetchImpl: (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch };
    expect(await runStewardReportReview({ verdict: "passed" }, down)).toBe(1);
    expect(err).toContain(`Could not reach the herald service at ${HERALD}`);
    expect(out).toBe("");
  });

  it("reads the pull request from GitHub and sends its number, address and head", async () => {
    expect(await runStewardReportPublished({}, steward({ pr: { ...pull, isDraft: true } }))).toBe(0);
    expect(commands).toContain("gh pr view --json number,url,headRefOid,headRefName,baseRefName,isDraft,state,labels");
    expect(requests).toEqual([{
      url: `${HERALD}/steward-report/published`,
      body: {
        profile: "march", sliceId: "s1", prNumber: 12, url: pull.url, headSha: head,
        headBranch: "smithy/forge/s1", baseBranch: "main", draft: true, needsSteering: false,
      },
    }]);
    expect(out).toBe(`Recorded pull request #12 (${pull.url}) at ${head.slice(0, 12)} for slice s1.\n`);
  });

  it("tells Herald whether the pull request carries the steering label", async () => {
    const labelled = { ...pull, isDraft: true, labels: [{ name: "march:opened" }, { name: "march:needs-steering" }] };
    expect(await runStewardReportPublished({}, steward({ pr: labelled }))).toBe(0);
    expect(requests[0].body).toMatchObject({ draft: true, needsSteering: true });

    requests = [];
    expect(await runStewardReportPublished({}, steward({ pr: { ...pull, labels: [{ name: "march:opened" }] } }))).toBe(0);
    expect(requests[0].body).toMatchObject({ draft: false, needsSteering: false });
  });

  it("prints Herald's instruction when a steering verdict's pull request is not held", async () => {
    const refusal = "The review verdict for this slice is steering, so pull request #12 must be a draft that carries the " +
      "march:needs-steering label before it is reported.";
    expect(await runStewardReportPublished({}, steward({ status: 409, reply: { error: refusal } }))).toBe(1);
    expect(err).toBe(`The result was not recorded: ${refusal}\n`);
    expect(out).toBe("");
  });

  it("looks up the pull request it is given", async () => {
    expect(await runStewardReportPublished({ pr: pull.url }, steward())).toBe(0);
    expect(commands).toContain(`gh pr view ${pull.url} --json number,url,headRefOid,headRefName,baseRefName,isDraft,state,labels`);
    expect(await runStewardReportPublished({ pr: "12; rm -rf ." }, steward())).toBe(2);
    expect(err).toContain("--pr must be a pull request number");
  });

  it.each([
    ["no pull request exists", { pr: new Error("no pull requests found for branch") }, "Open the pull request first"],
    ["the pull request is merged", { pr: { ...pull, state: "MERGED" } }, "Pull request #12 is merged, not open"],
    ["the pull request is behind the checkout", { localHead: "e".repeat(40) }, "Push the branch, then run this again"],
    ["GitHub returns an incomplete pull request", { pr: { number: 12 } }, "incomplete pull request"],
  ])("sends nothing when %s", async (_name, over, message) => {
    expect(await runStewardReportPublished({}, steward(over))).toBe(1);
    expect(err).toContain(message);
    expect(err).toContain("Nothing was sent.");
    expect(requests).toEqual([]);
  });

  it.skipIf(!sqliteAvailable)("lands both results in Herald's fold", async () => {
    const store = new EventStore({ dbPath: ":memory:" });
    const app = Fastify();
    await registerRoutes(app, { store });
    try {
      store.append({ type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "job-1" } as any);
      const viaHerald = {
        ...steward(),
        fetchImpl: (async (url: string, init: RequestInit) => {
          const res = await app.inject({
            method: "POST", url: url.slice(HERALD.length), payload: JSON.parse(String(init.body)),
          });
          return new Response(res.body, { status: res.statusCode });
        }) as unknown as typeof fetch,
      };
      expect(await runStewardReportReview({ verdict: "passed", summary: "Checked the diff; tests pass." }, viaHerald)).toBe(0);
      expect(await runStewardReportPublished({}, viaHerald)).toBe(0);
      const slice = store.projectionFor("march").slices.s1;
      expect(slice.stewardReview).toMatchObject({ verdict: "passed", summary: "Checked the diff; tests pass." });
      expect(slice.stewardPublished).toMatchObject({ prNumber: 12, headSha: head, headBranch: "smithy/forge/s1", draft: false });
    } finally {
      await app.close();
      store.close();
    }
  });

  it.skipIf(!sqliteAvailable)("is refused for a steering verdict until the pull request is a labelled draft", async () => {
    const store = new EventStore({ dbPath: ":memory:" });
    const app = Fastify();
    await registerRoutes(app, { store });
    try {
      store.append({ type: "slice.dispatched", source: "legate", profile: "march", sliceId: "s1", jobId: "job-1" } as any);
      const viaHerald = (pr: unknown): StewardReportDeps => ({
        ...steward({ pr }),
        fetchImpl: (async (url: string, init: RequestInit) => {
          const res = await app.inject({
            method: "POST", url: url.slice(HERALD.length), payload: JSON.parse(String(init.body)),
          });
          return new Response(res.body, { status: res.statusCode });
        }) as unknown as typeof fetch,
      });
      expect(await runStewardReportReview({ verdict: "steering", question: ["A or B?"] }, viaHerald(pull))).toBe(0);

      expect(await runStewardReportPublished({}, viaHerald(pull))).toBe(1);
      expect(err).toContain("The result was not recorded: The review verdict for this slice is steering");
      expect(err).toContain("gh pr ready 12 --undo");
      expect(store.projectionFor("march").slices.s1.stewardPublished).toBeUndefined();

      const held = { ...pull, isDraft: true, labels: [{ name: "march:needs-steering" }] };
      expect(await runStewardReportPublished({}, viaHerald(held))).toBe(0);
      expect(store.projectionFor("march").slices.s1.stewardPublished).toMatchObject({ draft: true, steeringHeld: true });
    } finally {
      await app.close();
      store.close();
    }
  });
});
