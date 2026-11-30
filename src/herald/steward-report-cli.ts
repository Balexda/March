import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stewardSessionFilePath } from "../castra/steward-skills.js";
import { ERROR, SUCCESS, USAGE_ERROR } from "../shared/exit-codes.js";
import { githubRepoFromRemote, sameGitHubRepo } from "../shared/github-remote.js";
import { labelsNeedSteering } from "../shared/steering.js";
import {
  STEWARD_QUESTION_CHARS,
  STEWARD_QUESTION_LIMIT,
  STEWARD_REVIEW_VERDICTS,
  STEWARD_SUMMARY_CHARS,
} from "./events.js";
import { HeraldClient } from "./service/client.js";

/**
 * `march steward report` — how a Steward skill sends a typed result to Herald.
 *
 * The Steward runs the command in its checkout. The slice, profile, Herald
 * address and dispatch attempt come from the session record Castra wrote when
 * it launched the Steward, so the Steward passes none of them. Herald refuses a
 * result whose attempt is no longer the slice's current dispatch. A result that
 * cannot be sent fails with a reason on stderr and a non-zero exit, so the
 * Steward sees it.
 */

const REVIEW_USAGE =
  `Usage: march steward report review --verdict <${STEWARD_REVIEW_VERDICTS.join("|")}> [--summary <text>] [--question <text>]...\n`;
const PUBLISHED_USAGE = "Usage: march steward report published [--pr <number|url>]\n";

/** Longest a `gh` or `git` call may run before the report gives up. */
const COMMAND_TIMEOUT_MS = 60_000;
const HERALD_TIMEOUT_MS = 15_000;

export interface StewardReportDeps {
  /** The Steward's working directory (default: the process's). */
  readonly cwd?: string;
  /** Runs a command in `cwd` and resolves to its stdout. */
  readonly run?: (file: string, args: readonly string[], cwd: string) => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

interface StewardSession {
  readonly profile: string;
  readonly sliceId: string;
  readonly heraldUrl: string;
  /** The dispatch attempt the Steward was launched for. Absent from a record
   *  written before Castra carried it; Herald then accepts the result unbound. */
  readonly attemptId?: string;
}

/** A dispatch attempt id, as Herald accepts it on a typed result. */
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function runCommand(file: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim().split("\n").slice(-3).join(" ")));
      else resolve(stdout);
    });
  });
}

function readSession(file: string): StewardSession | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
  const { profile, sliceId, heraldUrl, attemptId } = (value ?? {}) as Record<string, unknown>;
  if (typeof profile !== "string" || !profile || typeof sliceId !== "string" || !sliceId ||
      typeof heraldUrl !== "string" || !/^https?:\/\//.test(heraldUrl)) return undefined;
  return {
    profile, sliceId, heraldUrl,
    ...(typeof attemptId === "string" && ATTEMPT_ID.test(attemptId) && { attemptId }),
  };
}

/**
 * The session record for the checkout that contains `cwd`. Only the checkout's
 * own root is tried (as Git names it, then as given): a record belonging to a
 * parent directory describes a different Steward and is never used.
 */
async function stewardSession(cwd: string, run: NonNullable<StewardReportDeps["run"]>): Promise<StewardSession | undefined> {
  const roots: string[] = [];
  try {
    const top = (await run("git", ["rev-parse", "--show-toplevel"], cwd)).trim();
    if (top) roots.push(top);
  } catch {
    // Not a Git checkout, or Git is unavailable: the directory itself is the only candidate.
  }
  roots.push(path.resolve(cwd));
  for (const root of new Set(roots)) {
    const session = readSession(stewardSessionFilePath(root));
    if (session) return session;
  }
  return undefined;
}

function context(deps: StewardReportDeps) {
  return {
    cwd: deps.cwd ?? process.cwd(),
    run: deps.run ?? runCommand,
    out: deps.stdout ?? ((text: string) => void process.stdout.write(text)),
    err: deps.stderr ?? ((text: string) => void process.stderr.write(text)),
  };
}

const NO_SESSION =
  "This checkout has no March steward session record, so there is no slice to report for. Nothing was sent.\n";

function failure(error: unknown): string {
  return `The result was not recorded: ${error instanceof Error ? error.message : String(error)}\n`;
}

/** `march steward report review`: the verdict of the Steward's review. */
export async function runStewardReportReview(
  opts: { verdict?: string; summary?: string; question?: readonly string[] },
  deps: StewardReportDeps = {},
): Promise<number> {
  const { cwd, run, out, err } = context(deps);
  const verdict = STEWARD_REVIEW_VERDICTS.find((value) => value === opts.verdict);
  const summary = opts.summary?.trim();
  const questions = (opts.question ?? []).map((question) => question.trim()).filter(Boolean);
  const usage = (problem: string): number => {
    err(`${problem}\n${REVIEW_USAGE}`);
    return USAGE_ERROR;
  };
  if (!verdict) return usage(`--verdict must be one of ${STEWARD_REVIEW_VERDICTS.join(", ")}.`);
  if (verdict === "steering" && questions.length === 0) {
    return usage("A steering verdict needs --question for each decision a human must make.");
  }
  if (verdict === "failed" && !summary) {
    return usage("A failed verdict needs --summary saying what must be corrected.");
  }
  if (summary && summary.length > STEWARD_SUMMARY_CHARS) {
    return usage(`--summary is ${summary.length} characters; the limit is ${STEWARD_SUMMARY_CHARS}.`);
  }
  if (questions.length > STEWARD_QUESTION_LIMIT || questions.some((question) => question.length > STEWARD_QUESTION_CHARS)) {
    return usage(`Give at most ${STEWARD_QUESTION_LIMIT} questions of at most ${STEWARD_QUESTION_CHARS} characters each.`);
  }

  const session = await stewardSession(cwd, run);
  if (!session) {
    err(NO_SESSION);
    return ERROR;
  }
  try {
    const event = await new HeraldClient({ baseUrl: session.heraldUrl, fetchImpl: deps.fetchImpl, timeoutMs: HERALD_TIMEOUT_MS })
      .stewardReview({
        profile: session.profile,
        sliceId: session.sliceId,
        ...(session.attemptId && { attemptId: session.attemptId }),
        verdict,
        ...(summary && { summary }),
        ...(questions.length > 0 && { questions }),
      });
    out(`Recorded review verdict "${verdict}" for slice ${session.sliceId} (event ${event.seq}).\n`);
    return SUCCESS;
  } catch (error) {
    err(failure(error));
    return ERROR;
  }
}

/**
 * `march steward report published`: the pull request the Steward opened. The
 * facts are read from GitHub here, and the pull request must be open, come
 * from this checkout's branch and have its head at this checkout's HEAD, so a
 * report cannot name work that is not pushed or a pull request another branch
 * opened. A `--pr` address must be in the checkout's own repository. Its draft
 * state and steering label go to Herald too, which refuses the report for a
 * `steering` verdict until both are in place.
 */
export async function runStewardReportPublished(
  opts: { pr?: string },
  deps: StewardReportDeps = {},
): Promise<number> {
  const { cwd, run, out, err } = context(deps);
  const pr = opts.pr?.trim();
  if (opts.pr !== undefined && !/^(?:\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/.test(pr ?? "")) {
    err(`--pr must be a pull request number or its https://github.com/<owner>/<repo>/pull/<number> address.\n${PUBLISHED_USAGE}`);
    return USAGE_ERROR;
  }
  const session = await stewardSession(cwd, run);
  if (!session) {
    err(NO_SESSION);
    return ERROR;
  }

  // A `--pr` address names its repository, so it can name the wrong one. The
  // check is skipped when the origin is not a GitHub remote this can parse.
  const addressed = pr ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(pr)?.[1] : undefined;
  if (addressed) {
    const origin = githubRepoFromRemote(
      await run("git", ["config", "--local", "--get", "remote.origin.url"], cwd).catch(() => ""),
    );
    if (origin && !sameGitHubRepo(origin, addressed)) {
      err(`${pr} is in ${addressed}, but this checkout's origin is ${origin}. ` +
        "Report the pull request opened from this checkout. Nothing was sent.\n");
      return ERROR;
    }
  }

  let pull: Record<string, unknown>;
  let head: string;
  try {
    const fields = "number,url,headRefOid,headRefName,baseRefName,isDraft,state,labels";
    pull = JSON.parse(await run("gh", ["pr", "view", ...(pr ? [pr] : []), "--json", fields], cwd)) as Record<string, unknown>;
    head = (await run("git", ["rev-parse", "HEAD"], cwd)).trim();
  } catch (error) {
    err(`Could not read the pull request for this checkout: ${error instanceof Error ? error.message : String(error)}\n` +
      "Open the pull request first, then run this again. Nothing was sent.\n");
    return ERROR;
  }
  const { number, url, headRefOid, headRefName, baseRefName, isDraft, state, labels } = pull;
  if (typeof number !== "number" || typeof url !== "string" || typeof headRefOid !== "string" || typeof headRefName !== "string") {
    err("GitHub returned an incomplete pull request. Nothing was sent.\n");
    return ERROR;
  }
  if (state !== "OPEN") {
    err(`Pull request #${number} is ${String(state).toLowerCase()}, not open. Nothing was sent.\n`);
    return ERROR;
  }
  // Two branches can point at the same commit, so the head check below does
  // not prove the pull request is this checkout's. Herald checks the branch
  // against the slice too; an unreadable or detached branch is left to it.
  const branch = (await run("git", ["branch", "--show-current"], cwd).catch(() => "")).trim();
  if (branch && headRefName !== branch) {
    err(`Pull request #${number} is from branch "${headRefName}", but this checkout is on "${branch}". ` +
      "Report the pull request opened from this checkout. Nothing was sent.\n");
    return ERROR;
  }
  if (headRefOid.toLowerCase() !== head.toLowerCase()) {
    err(`Pull request #${number} is at ${headRefOid.slice(0, 12)} but this checkout is at ${head.slice(0, 12)}. ` +
      "Push the branch, then run this again. Nothing was sent.\n");
    return ERROR;
  }
  try {
    await new HeraldClient({ baseUrl: session.heraldUrl, fetchImpl: deps.fetchImpl, timeoutMs: HERALD_TIMEOUT_MS })
      .stewardPublished({
        profile: session.profile,
        sliceId: session.sliceId,
        ...(session.attemptId && { attemptId: session.attemptId }),
        prNumber: number,
        url,
        headSha: headRefOid,
        headBranch: headRefName,
        ...(typeof baseRefName === "string" && baseRefName && { baseBranch: baseRefName }),
        ...(typeof isDraft === "boolean" && { draft: isDraft }),
        needsSteering: labelsNeedSteering(labels),
      });
    out(`Recorded pull request #${number} (${url}) at ${headRefOid.slice(0, 12)} for slice ${session.sliceId}.\n`);
    return SUCCESS;
  } catch (error) {
    err(failure(error));
    return ERROR;
  }
}
