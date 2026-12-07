import { validThreadFixAttribution, validThreadFixPr } from "../thread-fix-budget.js";
import { validReviewHistorySnapshot } from "../review-rounds.js";
import type { FastifyInstance } from "fastify";
import { isExpectDiscard } from "../../shared/branch-discard.js";
import { isFinderAvailable, isOnPath } from "../../shared/deps.js";
import { bearerMatches } from "../../shared/bearer.js";
import {
  outcomeFromStatus,
  recordHeraldRequest,
} from "../../observability/herald-metrics.js";
import { startHeraldSpan } from "../../observability/herald-trace.js";
import {
  recordHeraldAdminEvent,
  recordStewardReport,
  recordStewardResult,
  stewardReportClassification,
} from "../../observability/herald-metrics.js";
import { createCastraClientFromEnv } from "../../castra/client.js";
import { BroodClient } from "../../brood/service/client.js";
import { parseIntegrationOutcome } from "../../brood/service/integration.js";
import { parseLaunchFailure } from "../../hatchery/launch-failure.js";
import { selfBotLogin } from "../profiles/merge-policy.js";
import { reviewWaitMs } from "../profiles/review-config.js";
import type { ProfileStore } from "../profiles/store.js";
import { projectReviewStates } from "./state-projection.js";
import { buildInfo } from "../../shared/build-info.js";
import type { AppendAttribution, EventStore } from "./store.js";
import {
  activeReviewCap, reviewCapTargetMatches, REVIEW_ROUNDS_EXHAUSTED, emptySystemState, REVIEW_BACKOFF_CAUSES, REVIEW_REQUEST_REASONS, sliceBranchVariants, stewardAttemptSuperseded,
  STEWARD_QUESTION_CHARS, STEWARD_QUESTION_LIMIT, STEWARD_REVIEW_VERDICTS, STEWARD_SUMMARY_CHARS,
  type AppendEventInput, type EventType, type OperatorSliceAction, type SliceState, type StewardReviewVerdict,
} from "../events.js";
import { NEEDS_STEERING_LABEL } from "../../shared/steering.js";
import { resolveOriginRepo, sameGitHubRepo } from "../../shared/github-remote.js";

/** Snapshot of the server's last observe tick, surfaced on `/status`. */
export interface ObserveStatus {
  /** Epoch ms of the last completed observe tick (null before the first). */
  readonly lastObserveAtMs: number | null;
  /** Wall-clock ms of the last observe tick. */
  readonly lastObserveDurationMs: number | null;
  /** Per-profile default-branch sync attempt/success times (#592), in memory. */
  readonly syncByProfile?: Readonly<Record<string, { lastFetchAt: string | null; lastSuccessAt: string | null }>>;
}

export interface RoutesOptions {
  readonly store: EventStore;
  readonly profileStore?: ProfileStore;
  /** Returns the latest observe-status snapshot (server-owned, in-memory). */
  readonly getObserveStatus?: () => ObserveStatus;
  /**
   * Env source for the break-glass admin token (#265). Defaults to
   * `process.env`; injectable so tests toggle the gate without mutating the
   * process environment.
   */
  readonly env?: NodeJS.ProcessEnv;
  readonly brood?: Pick<BroodClient, "readIntegrationAttempt">;
  /**
   * The GitHub repository (`owner/name`) a profile works in, or null when it
   * cannot be resolved. Defaults to the `origin` remote of the registered
   * profile's checkout, the same rule observation uses
   * (`src/shared/github-remote.ts`). Injectable for tests.
   */
  readonly profileRepository?: (profile: string) => Promise<string | null>;
}

/** Env var gating the break-glass `POST /admin/events` endpoint (#265). */
export const HERALD_ADMIN_TOKEN_ENV = "MARCH_HERALD_ADMIN_TOKEN";

/** The Legate operator token (#593). When set on Herald too, `POST /events`
 *  requires it as a bearer for the protected transition types below. */
export const OPERATOR_TOKEN_ENV = "MARCH_LEGATE_OPERATOR_TOKEN";

/**
 * Operator requests and Legate transitions that require the operator bearer
 * when configured. The Legate client sends the token on each append.
 */
export const OPERATOR_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "slice.review-cap.acknowledged",
  "slice.merge.requested",
  "slice.relaunch.requested",
  "slice.requeue.requested",
  "slice.recovery.requested",
  "slice.integration.failed",
  "dispatch.paused",
  "dispatch.resumed",
  "legate.tick.requested",
]);

/**
 * The typed Steward results and the route that takes each. They decide what
 * the Legate does next (prompt publication, hold a slice, treat a steering
 * hold as confirmed), so the generic `POST /events` append refuses them: only
 * the dedicated routes, which check a result against the slice, and the
 * operator's `POST /admin/events` may record one.
 */
export const STEWARD_RESULT_ROUTES: Readonly<Record<string, string>> = {
  "slice.steward.review": "/steward-report/review",
  "slice.steward.published": "/steward-report/published",
};

/** A dispatch attempt id, as Hatchery accepts it on `POST /spawns`. */
const STEWARD_ATTEMPT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Extract a `Bearer <token>` value from an Authorization header, or null. */
function bearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

const DEFAULT_EVENTS_LIMIT = 100;
const MAX_EVENTS_LIMIT = 1000;

const EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "heartbeat",
  "state.error",
  "state.ok",
  "review.requested",
  "review.backoff",
  "slice.pr.changed",
  "slice.output.changed",
  "session.changed",
  "workers.changed",
  "smithy.queue.changed",
  "repo.sync.changed",
  "slice.dispatched",
  "slice.integration.failed",
  "slice.steward.attached",
  "slice.stage.changed",
  "slice.archived",
  "slice.recovery.dispatched",
  "slice.recovery.requested",
  "steward.relaunched",
  "slice.escalated",
  "slice.review-cap.acknowledged",
  "slice.steward.review",
  "slice.steward.published",
  "slice.requeue.requested",
  "slice.requeue.refused",
  "retry.counted",
  "slice.merge.requested",
  "slice.relaunch.requested",
  "slice.operator.refused",
  "legate.tick.requested",
  "dispatch.paused",
  "dispatch.resumed",
]);

/** Slice-keyed event types that require a non-empty `sliceId`. */
const SLICE_TYPES: ReadonlySet<string> = new Set([
  "review.requested",
  "slice.pr.changed",
  "slice.output.changed",
  "slice.dispatched",
  "slice.integration.failed",
  "slice.steward.attached",
  "slice.stage.changed",
  "slice.archived",
  "slice.recovery.dispatched",
  "slice.recovery.requested",
  "steward.relaunched",
  "slice.escalated",
  "slice.review-cap.acknowledged",
  "slice.steward.review",
  "slice.steward.published",
  "slice.requeue.requested",
  "slice.requeue.refused",
  "slice.merge.requested",
  "slice.relaunch.requested",
  "slice.operator.refused",
]);

/** The operator slice levers `slice.operator.refused` may name (#593). */
const OPERATOR_SLICE_ACTIONS: readonly OperatorSliceAction[] = ["merge", "relaunch"];

/** Transition event types whose schema carries an optional steward `sessionId`. */
const SESSION_ID_TYPES: ReadonlySet<string> = new Set([
  "slice.dispatched",
  "slice.stage.changed",
  "steward.relaunched",
]);

/** Parse a non-negative integer query param; returns `fallback` when absent. */
function parseNonNegInt(raw: unknown, fallback: number): number | null {
  if (raw === undefined || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

export type EventValidation =
  | { readonly ok: true; readonly input: AppendEventInput; readonly attribution?: AppendAttribution }
  | { readonly ok: false; readonly error: string };

/** Bounds on the operator attribution carried by `POST /events` (#593). */
export const MAX_ATTRIBUTION_OPERATOR = 128;
export const MAX_ATTRIBUTION_NOTE = 1000;

/**
 * Parse the optional `attribution: {operator?, note?}` object on a `POST /events`
 * body (#593). Nested (not top-level) so it can never collide with an event-body
 * field of the same name (e.g. `slice.requeue.requested.operator`). Returns the
 * parsed attribution (undefined when absent/empty) or an error string.
 */
function parseAttribution(raw: unknown): { attribution?: AppendAttribution } | { error: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "attribution must be an object." };
  const { operator, note } = raw as Record<string, unknown>;
  if (operator !== undefined && (typeof operator !== "string" || operator.length > MAX_ATTRIBUTION_OPERATOR)) {
    return { error: `attribution.operator must be a string of at most ${MAX_ATTRIBUTION_OPERATOR} characters.` };
  }
  if (note !== undefined && (typeof note !== "string" || note.length > MAX_ATTRIBUTION_NOTE)) {
    return { error: `attribution.note must be a string of at most ${MAX_ATTRIBUTION_NOTE} characters.` };
  }
  const op = typeof operator === "string" ? operator.trim() : "";
  const nt = typeof note === "string" ? note.trim() : "";
  if (!op && !nt) return {};
  return { attribution: { ...(op ? { operator: op } : {}), ...(nt ? { note: nt } : {}) } };
}

type Parsed<T> = { readonly value: T } | { readonly error: string };

/** The fields of a `slice.steward.review`, trimmed. */
export interface StewardReviewFields {
  /** The dispatch attempt the reporting Steward was launched for, when it knows it. */
  attemptId?: string;
  verdict: StewardReviewVerdict;
  summary?: string;
  questions?: string[];
}

/** The fields of a `slice.steward.published`, with `headSha` in lowercase. */
export interface StewardPublishedFields {
  /** The dispatch attempt the reporting Steward was launched for, when it knows it. */
  attemptId?: string;
  prNumber: number;
  url: string;
  headSha: string;
  headBranch: string;
  baseBranch?: string;
  draft?: boolean;
  steeringHeld?: boolean;
}

/** The optional `attemptId` of a typed Steward result. */
function parseStewardAttempt(body: Record<string, unknown>): Parsed<{ attemptId?: string }> {
  const { attemptId } = body;
  if (attemptId === undefined) return { value: {} };
  if (typeof attemptId !== "string" || !STEWARD_ATTEMPT_ID.test(attemptId)) {
    return { error: "attemptId must be 1 to 128 letters, digits, underscores or hyphens." };
  }
  return { value: { attemptId } };
}

/**
 * The one definition of a valid review result. `POST /steward-report/review`
 * and the `slice.steward.review` case of {@link validateEvent} both use it.
 */
export function parseStewardReview(body: Record<string, unknown>): Parsed<StewardReviewFields> {
  const attempt = parseStewardAttempt(body);
  if ("error" in attempt) return attempt;
  const verdict = STEWARD_REVIEW_VERDICTS.find((value) => value === body.verdict);
  if (!verdict) return { error: `A review result requires verdict ${STEWARD_REVIEW_VERDICTS.join("|")}.` };
  const questions = body.questions ?? [];
  if (!Array.isArray(questions) || questions.length > STEWARD_QUESTION_LIMIT ||
    questions.some((question) => typeof question !== "string" || question.trim().length === 0 ||
      question.length > STEWARD_QUESTION_CHARS)) {
    return { error: `questions must be at most ${STEWARD_QUESTION_LIMIT} non-empty strings of at most ${STEWARD_QUESTION_CHARS} characters.` };
  }
  if (verdict === "steering" && questions.length === 0) {
    return { error: "A steering verdict requires at least one question." };
  }
  if (body.summary !== undefined && (typeof body.summary !== "string" || body.summary.length > STEWARD_SUMMARY_CHARS)) {
    return { error: `summary must be a string of at most ${STEWARD_SUMMARY_CHARS} characters.` };
  }
  const summary = typeof body.summary === "string" ? body.summary.trim() : "";
  if (verdict === "failed" && !summary) {
    return { error: "A failed verdict requires a summary of what must be corrected." };
  }
  return {
    value: {
      ...attempt.value,
      verdict,
      ...(summary && { summary }),
      ...(questions.length > 0 && { questions: questions.map((question: string) => question.trim()) }),
    },
  };
}

/**
 * The one definition of a valid published result. `POST
 * /steward-report/published` and the `slice.steward.published` case of
 * {@link validateEvent} both use it. The route derives `steeringHeld` itself
 * and ignores the parsed one; an event appended directly may carry it.
 */
export function parseStewardPublished(body: Record<string, unknown>): Parsed<StewardPublishedFields> {
  const attempt = parseStewardAttempt(body);
  if ("error" in attempt) return attempt;
  const { prNumber, url, headSha, headBranch, baseBranch, draft, steeringHeld } = body;
  const pullUrl = typeof url === "string" ? /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/.exec(url) : null;
  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
    typeof url !== "string" || !pullUrl || Number(pullUrl[1]) !== prNumber) {
    return { error: "A published result requires a positive prNumber and the matching https://github.com/<owner>/<repo>/pull/<number> url." };
  }
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha)) {
    return { error: "A published result requires headSha, the 40-character commit the pull request head points at." };
  }
  const branchName = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 255 && !/[\u0000- \u007f]/.test(value);
  if (!branchName(headBranch) || (baseBranch !== undefined && !branchName(baseBranch))) {
    return { error: "A published result requires headBranch, and baseBranch when given, as branch names." };
  }
  if (draft !== undefined && typeof draft !== "boolean") return { error: "draft must be a boolean." };
  if (steeringHeld !== undefined && typeof steeringHeld !== "boolean") {
    return { error: "steeringHeld must be a boolean." };
  }
  return {
    value: {
      ...attempt.value,
      prNumber,
      url,
      headSha: headSha.toLowerCase(),
      headBranch,
      ...(baseBranch !== undefined && { baseBranch }),
      ...(draft !== undefined && { draft }),
      ...(steeringHeld !== undefined && { steeringHeld }),
    },
  };
}

/** Why Herald refuses a published result whose steering hold is not in place. */
function steeringNotHeld(prNumber: number): string {
  return `The review verdict for this slice is steering, so pull request #${prNumber} must be a draft that carries the ` +
    `${NEEDS_STEERING_LABEL} label before it is reported. Convert it with \`gh pr ready ${prNumber} --undo\`, add the label with ` +
    `\`gh pr edit ${prNumber} --add-label ${NEEDS_STEERING_LABEL}\`, then run \`march steward report published\` again.`;
}

/** Why Herald refuses a result from a Steward whose dispatch was replaced. */
function attemptSuperseded(sliceId: string): string {
  return `This Steward's dispatch was superseded: slice "${sliceId.slice(0, 200)}" is on a newer dispatch with its own Steward. ` +
    "Nothing was recorded. Stop work in this checkout and end your reply with a plain statement that the dispatch was superseded, not with a NEED: line.";
}

/** Why Herald refuses a published result for a pull request in another repository. */
function foreignRepository(url: string, repository: string, profile: string): string {
  return `Pull request ${url} is not in ${repository}, the repository profile "${profile.slice(0, 100)}" works in. ` +
    "Nothing was recorded. Report the pull request opened in this checkout's origin repository.";
}

/** Why Herald refuses a published result for a branch the slice does not own. */
function foreignBranch(prNumber: number, headBranch: string, sliceId: string, branch: string): string {
  return `Pull request #${prNumber} is from branch "${headBranch}", but slice "${sliceId.slice(0, 200)}" was dispatched on ` +
    `"${branch}". Nothing was recorded. Report the pull request opened from this checkout's branch.`;
}

function isUtcTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

/**
 * Validate a `POST /events` body against the shared taxonomy. A known `type`
 * (+ its required key) is enforced; the rest of the body is carried through as
 * the event payload. `source` is FORCED to `"legate"` — `POST /events` is the
 * legate write-path, and Herald's own observation events are appended by the
 * observer directly to the store (never over HTTP), so a client must not be able
 * to spoof Herald-authored observation events.
 *
 * An optional `attribution: {operator?, note?}` (#593) names the operator who
 * asked for this transition; it is stripped from the payload and returned
 * separately so the store stamps it on the envelope (never folded).
 */
export function validateEvent(rawBody: Record<string, unknown>): EventValidation {
  const { attribution: rawAttribution, ...body } = rawBody;
  const parsedAttribution = parseAttribution(rawAttribution);
  if ("error" in parsedAttribution) return { ok: false, error: parsedAttribution.error };
  const type = body.type;
  if (typeof type !== "string" || !EVENT_TYPES.has(type as EventType)) {
    return { ok: false, error: `unknown event type "${String(type)}".` };
  }
  if (SLICE_TYPES.has(type) && (typeof body.sliceId !== "string" || body.sliceId.length === 0)) {
    return { ok: false, error: `event "${type}" requires a non-empty sliceId.` };
  }
  if (type === "slice.pr.changed" && !validReviewHistorySnapshot(body.pr)) {
    return { ok: false, error: 'event "slice.pr.changed" has invalid review history or round metadata.' };
  }
  if (type === "slice.dispatched" || type === "slice.integration.failed") {
    const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    if ((body.attemptId !== undefined || type === "slice.integration.failed") && !nonEmpty(body.attemptId)) {
      return { ok: false, error: `event "${type}" requires a non-empty attemptId when tracking integration.` };
    }
    if (type === "slice.dispatched") {
      if (body.jobId !== undefined && !nonEmpty(body.jobId)) {
        return { ok: false, error: 'event "slice.dispatched" jobId must be a non-empty string.' };
      }
      if (body.attemptId !== undefined || body.stewardDeadline !== undefined) {
        const deadline = body.stewardDeadline;
        if (body.attemptId === undefined || typeof deadline !== "string" ||
            !Number.isFinite(Date.parse(deadline)) || new Date(deadline).toISOString() !== deadline) {
          return { ok: false, error: 'event "slice.dispatched" integration requires an attemptId and UTC stewardDeadline.' };
        }
      }
    } else {
      const outcome = parseIntegrationOutcome(body.outcome);
      if (outcome?.status !== "failed") {
        return { ok: false, error: 'event "slice.integration.failed" requires a valid integration failure outcome.' };
      }
      body.outcome = outcome;
    }
  }
  const capEscalation = type === "slice.escalated" && body.reason === REVIEW_ROUNDS_EXHAUSTED;
  if (capEscalation || type === "slice.review-cap.acknowledged") {
    const target = capEscalation ? body.reviewCapPr as Record<string, unknown> | undefined : body;
    if (typeof target?.repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(target.repository) ||
        typeof target.prNumber !== "number" || !Number.isSafeInteger(target.prNumber) || target.prNumber < 1 ||
        (type === "slice.review-cap.acknowledged" &&
          (typeof body.escalationSeq !== "number" || !Number.isSafeInteger(body.escalationSeq) || body.escalationSeq < 1))) {
      return { ok: false, error: "invalid review cap PR or escalation sequence." };
    }
    if (body.profile !== undefined && (typeof body.profile !== "string" || !body.profile.trim())) {
      return { ok: false, error: "review cap profile must be a non-empty string." };
    }
    if (capEscalation) body.reviewCapPr = { repository: target.repository, prNumber: target.prNumber };
    // Herald assigns the identity so a successful response represents this
    // write and the escalation sequence refers to its real stream position.
    delete body.id;
    delete body.seq;
  }
  // A launch-failure class on an escalation (step 2) must be a known class and
  // policy with bounded evidence; normalize it so only the bounded copy is stored.
  if (type === "slice.escalated" && body.failure !== undefined) {
    const failure = parseLaunchFailure(body.failure);
    if (!failure) {
      return { ok: false, error: 'event "slice.escalated" failure must be a known launch-failure class and retry policy.' };
    }
    body.failure = failure;
  }
  if (type === "slice.escalated" && body.retryAt !== undefined) {
    if (typeof body.retryAt !== "string" || !Number.isFinite(Date.parse(body.retryAt))) {
      return { ok: false, error: 'event "slice.escalated" retryAt must be an ISO timestamp.' };
    }
  }
  // Transition events carry the steward sessionId so Herald's fold learns the
  // slice→session link PR discovery is gated on (#210). It is optional, but when
  // present it must be a non-empty (non-whitespace) string across every type that
  // supports it — an empty/garbage id would otherwise fold into slice.sessionId
  // and corrupt discovery downstream.
  if (SESSION_ID_TYPES.has(type) && body.sessionId !== undefined) {
    if (typeof body.sessionId !== "string" || body.sessionId.trim().length === 0) {
      return { ok: false, error: `event "${type}" sessionId must be a non-empty string.` };
    }
  }
  // slice.steward.attached (#213) is the Hatchery push: sessionId is MANDATORY
  // (it is the whole point of the event), so require it rather than treating it as
  // optional like the SESSION_ID_TYPES transitions above.
  if (type === "slice.steward.attached" && (typeof body.sessionId !== "string" || body.sessionId.trim().length === 0)) {
    return { ok: false, error: `event "slice.steward.attached" requires a non-empty sessionId.` };
  }
  if (type === "slice.stage.changed") {
    if (body.threadFixReset !== undefined &&
        (body.handledFeedback !== undefined || !validThreadFixPr(body.threadFixReset))) {
      return { ok: false, error: "threadFixReset requires a repository and PR number on a transition without handled feedback." };
    }
    for (const key of ["attemptId", "branch", "worktreePath", "spawnId"]) {
      const value = body[key];
      if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
        return { ok: false, error: `event "slice.stage.changed" ${key} must be a non-empty string.` };
      }
    }
  }
  if (type === "slice.stage.changed" && body.handledFeedback !== undefined) {
    const feedback = body.handledFeedback as
      { kind?: unknown; commentIds?: unknown; dispatchKey?: unknown; headSha?: unknown; threadFix?: unknown } | null;
    const optionalString = (value: unknown) => value === undefined || typeof value === "string";
    if (!feedback || (feedback.kind !== "inline" && feedback.kind !== "conversation")
      || !Array.isArray(feedback.commentIds)
      || !feedback.commentIds.every((id) => typeof id === "string" && id.trim().length > 0)
      || !optionalString(feedback.dispatchKey) || !optionalString(feedback.headSha)) {
      return { ok: false, error: "handledFeedback requires an inline or conversation kind, an array of comment IDs and optional string dispatchKey and headSha." };
    }
    if (feedback.threadFix !== undefined && (feedback.kind !== "inline" || !validThreadFixAttribution(feedback.threadFix))) {
      return { ok: false, error: "threadFix requires inline feedback with a PR, delivery identity, origin and distinct thread ordinals." };
    }
  }
  if (type === "repo.sync.changed") {
    const sync = body.sync as Record<string, unknown> | undefined;
    const nullableString = (v: unknown) => v === null || typeof v === "string";
    const nullableCount = (v: unknown) => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
    if (!sync || typeof sync !== "object" || typeof sync.ok !== "boolean" || typeof sync.at !== "string" ||
        !nullableString(sync.defaultBranch) || !nullableString(sync.head) || !nullableString(sync.originHead) ||
        !nullableCount(sync.behind) || !nullableCount(sync.ahead) ||
        (sync.error !== undefined && typeof sync.error !== "string")) {
      return { ok: false, error: `event "repo.sync.changed" requires a sync status { ok, at, defaultBranch, head, originHead, behind, ahead }.` };
    }
  }
  if (type === "session.changed") {
    const session = body.session as { id?: unknown } | undefined;
    if (!session || typeof session.id !== "string" || session.id.length === 0) {
      return { ok: false, error: `event "session.changed" requires session.id.` };
    }
  }
  // Durable worktree path (#412) carried by slice.dispatched / slice.steward.attached
  // / steward.relaunched. Optional, but when present it must be a non-empty
  // (non-whitespace) string — an empty/garbage value would fold into
  // slice.worktreePath and send the relaunch handler to a bogus path.
  if (body.worktreePath !== undefined) {
    if (typeof body.worktreePath !== "string" || body.worktreePath.trim().length === 0) {
      return { ok: false, error: `event "${type}" worktreePath must be a non-empty string.` };
    }
  }
  // The slice action key (#653) on slice.dispatched / slice.recovery.dispatched.
  // Optional (pre-#653 legates omit it), but typed when present — it folds into
  // slice.command/arguments/artifactPath, which the legate's dedup matchers key on.
  if (type === "slice.dispatched" || type === "slice.recovery.dispatched") {
    if (body.command !== undefined && (typeof body.command !== "string" || body.command.trim().length === 0)) {
      return { ok: false, error: `event "${type}" command must be a non-empty string.` };
    }
    if (body.arguments !== undefined &&
        (!Array.isArray(body.arguments) || !body.arguments.every((arg) => typeof arg === "string"))) {
      return { ok: false, error: `event "${type}" arguments must be an array of strings.` };
    }
    if (body.artifactPath !== undefined &&
        (typeof body.artifactPath !== "string" || body.artifactPath.trim().length === 0)) {
      return { ok: false, error: `event "${type}" artifactPath must be a non-empty string.` };
    }
  }
  // Graduated-recovery rung (#412) on slice.recovery.requested: optional, but when
  // present it selects the reducer branch, so it must be an integer in {0,1,2,3}
  // (3 = the last-resort tombstone-and-redispatch; 0-2 = the gentle rungs).
  if (type === "slice.recovery.requested" && body.rung !== undefined) {
    if (typeof body.rung !== "number" || !Number.isInteger(body.rung) || body.rung < 0 || body.rung > 3) {
      return { ok: false, error: `event "slice.recovery.requested" rung must be an integer in {0,1,2,3}.` };
    }
  }
  // Operator requeue (#588/#593): optional fields, but typed when present —
  // `closePr` gates closing a PR, so it must be a real boolean, never truthy junk.
  if (type === "slice.requeue.requested" && body.closePr !== undefined && typeof body.closePr !== "boolean") {
    return { ok: false, error: `event "slice.requeue.requested" closePr must be a boolean.` };
  }
  if (type === "slice.requeue.requested" && body.releaseMerged !== undefined && typeof body.releaseMerged !== "boolean") {
    return { ok: false, error: `event "slice.requeue.requested" releaseMerged must be a boolean.` };
  }
  // The confirmed discard set (launch-failure recovery step 3): a bounded branch
  // name and a full or abbreviated commit SHA, or null for "nothing to lose".
  if (type === "slice.requeue.requested" && body.expectDiscard !== undefined) {
    if (!isExpectDiscard(body.expectDiscard)) {
      return { ok: false, error: `event "slice.requeue.requested" expectDiscard must be {branch: string, headSha: sha | null, commitCount?: integer}.` };
    }
  }
  if (type === "slice.requeue.requested" || type === "slice.requeue.refused") {
    for (const field of type === "slice.requeue.requested" ? ["operator", "reason"] : ["reason"]) {
      if (body[field] !== undefined && typeof body[field] !== "string") {
        return { ok: false, error: `event "${type}" ${field} must be a string.` };
      }
    }
  }
  if (type === "slice.merge.requested" &&
      (typeof body.prNumber !== "number" || !Number.isSafeInteger(body.prNumber) || body.prNumber < 1)) {
    return { ok: false, error: `event "slice.merge.requested" requires a positive integer prNumber.` };
  }
  if (type === "steward.relaunched" && body.requestSeq !== undefined &&
      (typeof body.requestSeq !== "number" || !Number.isSafeInteger(body.requestSeq))) {
    return { ok: false, error: `event "steward.relaunched" requestSeq must be an integer.` };
  }
  if (type === "slice.operator.refused" &&
      (!OPERATOR_SLICE_ACTIONS.includes(body.action as OperatorSliceAction) || typeof body.reason !== "string" ||
        (body.requestSeq !== undefined && (typeof body.requestSeq !== "number" || !Number.isSafeInteger(body.requestSeq))))) {
    return { ok: false, error: `event "slice.operator.refused" requires action (${OPERATOR_SLICE_ACTIONS.join("|")}), a string reason and an optional integer requestSeq.` };
  }
  if ((type === "legate.tick.requested" || type === "dispatch.paused" || type === "dispatch.resumed") &&
      body.reason !== undefined && typeof body.reason !== "string") {
    return { ok: false, error: `event "${type}" reason must be a string.` };
  }
  if (type === "review.backoff") {
    const { reviewer, until, attempts, cause, signalAt, noticeId, resetObservedAt } = body;
    if ((reviewer !== "coderabbit" && reviewer !== "copilot") ||
        !isUtcTimestamp(until) || typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 ||
        !REVIEW_BACKOFF_CAUSES.some((candidate) => candidate === cause) || (cause === "reset") !== (attempts === 0) ||
        (signalAt !== undefined && !isUtcTimestamp(signalAt)) ||
        (resetObservedAt !== undefined && (!isUtcTimestamp(resetObservedAt) || cause === "reset")) ||
        (noticeId !== undefined && (typeof noticeId !== "string" || !noticeId.trim() || noticeId.length > 512))) {
      return { ok: false, error: "invalid reviewer back-off record." };
    }
  }
  if (type === "review.requested") {
    const { pr, reviewer, headSha, at, reason } = body;
    if (typeof body.sliceId !== "string" || !body.sliceId.trim() ||
        typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1 ||
        (reviewer !== "coderabbit" && reviewer !== "copilot") ||
        typeof headSha !== "string" || !/^[a-f0-9]{40}$/i.test(headSha) ||
        !isUtcTimestamp(at) ||
        !REVIEW_REQUEST_REASONS.some((candidate) => candidate === reason)) {
      return { ok: false, error: "invalid review request PR, reviewer, headSha, UTC timestamp or reason." };
    }
  }
  // The typed Steward results follow the same payload rules as the
  // `/steward-report/*` routes, and are stored in the same normalized form.
  if (type === "slice.steward.review" || type === "slice.steward.published") {
    const parsed = type === "slice.steward.review" ? parseStewardReview(body) : parseStewardPublished(body);
    if ("error" in parsed) return { ok: false, error: `event "${type}": ${parsed.error}` };
    for (const key of ["attemptId", "summary", "questions", "baseBranch", "draft", "steeringHeld"]) delete body[key];
    Object.assign(body, parsed.value);
  }
  return {
    ok: true,
    input: { ...(body as object), source: "legate" } as AppendEventInput,
    ...(parsedAttribution.attribution ? { attribution: parsedAttribution.attribution } : {}),
  };
}

export async function registerRoutes(
  app: FastifyInstance,
  opts: RoutesOptions,
): Promise<void> {
  const { store } = opts;
  const env = opts.env ?? process.env;
  const brood = opts.brood ?? new BroodClient({ env, timeoutMs: 5_000 });
  const waitMs = reviewWaitMs(env, (message) => app.log.warn(message));
  const selfLogin = selfBotLogin(env);
  const getObserveStatus =
    opts.getObserveStatus ??
    ((): ObserveStatus => ({ lastObserveAtMs: null, lastObserveDurationMs: null }));

  // Record every request keyed by route TEMPLATE (not the concrete path) to
  // keep metric cardinality bounded — the same rule the other services use.
  // Requests are spanned SPARINGLY (the high-frequency GET /events drain and
  // health polls would otherwise drown the traces): only mutations (POST) and
  // 5xx failures get a span — the cases worth seeing in a debug trace. Read
  // volume is left to the RED metrics above. The span is synthesized at response
  // time with the real duration, nesting under any inbound traceparent.
  app.addHook("onResponse", async (request, reply) => {
    const status = reply.statusCode;
    if (request.method === "POST" || status >= 500) {
      const tp = request.headers["traceparent"];
      const traceparent = Array.isArray(tp) ? tp[0] : tp;
      startHeraldSpan({
        name: "herald.request",
        traceparent,
        startTimeMs: Date.now() - reply.elapsedTime,
        attributes: {
          "http.method": request.method,
          "http.route": request.routeOptions.url ?? "unknown",
          "http.status_code": status,
        },
      }).end({ error: status >= 500 });
    }
    recordHeraldRequest({
      route: request.routeOptions.url ?? "unknown",
      method: request.method,
      outcome: outcomeFromStatus(reply.statusCode),
      durationSeconds: reply.elapsedTime / 1000,
    });
  });

  app.get("/healthz", async () => ({ status: "ok", build: buildInfo("herald") }));

  app.get("/readyz", async (_request, reply) => {
    const finder = isFinderAvailable();
    // Herald needs git + gh + smithy on PATH to observe the world; Castra
    // (sessions/output) is probed best-effort and does not gate readiness.
    const git = finder && isOnPath("git");
    const gh = finder && isOnPath("gh");
    const smithy = finder && isOnPath("smithy");
    const castra = await createCastraClientFromEnv().reachable();
    const ready = git && gh && smithy;
    reply.code(ready ? 200 : 503);
    return { ready, git, gh, smithy, castra };
  });

  // The inbox: events strictly after a cursor. The legate drains this.
  app.get("/events", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const after = parseNonNegInt(query.after, 0);
    if (after === null) {
      reply.code(400);
      return { error: "after must be a non-negative integer." };
    }
    let limit = parseNonNegInt(query.limit, DEFAULT_EVENTS_LIMIT);
    if (limit === null || limit === 0) {
      reply.code(400);
      return { error: "limit must be a positive integer." };
    }
    if (limit > MAX_EVENTS_LIMIT) limit = MAX_EVENTS_LIMIT;
    // The legate drains the whole multiplexed stream (one cursor); `?profile=`
    // is an operator/debug filter only.
    const profile =
      typeof query.profile === "string" && query.profile.length > 0 ? query.profile : undefined;
    const events = store.readAfter(after, limit, profile);
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : after;
    return { events, lastSeq };
  });

  // The legate's write path (PR2): append a transition event; Herald assigns seq.
  app.post("/events", async (request, reply) => {
    // A typed Steward result is not a Legate transition, and this path cannot
    // check one against the slice. Refuse it and name the paths that can.
    const requestedType = (request.body as { type?: unknown } | null)?.type;
    const resultRoute = typeof requestedType === "string" && Object.hasOwn(STEWARD_RESULT_ROUTES, requestedType)
      ? STEWARD_RESULT_ROUTES[requestedType] : undefined;
    if (resultRoute) {
      reply.code(403);
      return {
        error: `event "${String(requestedType)}" is not accepted on POST /events. A Steward reports it with POST ${resultRoute}; ` +
          "an operator correction goes through POST /admin/events.",
      };
    }
    // Herald's observer is the only writer of PR observations; the fold counts
    // review rounds from them, so a posted one could forge round evidence.
    if (requestedType === "slice.pr.changed") {
      reply.code(403);
      return {
        error: 'event "slice.pr.changed" is not accepted on POST /events. Herald\'s observer records it; ' +
          "an operator correction goes through POST /admin/events.",
      };
    }
    const validation = validateEvent((request.body ?? {}) as Record<string, unknown>);
    if (!validation.ok) {
      reply.code(400);
      return { error: validation.error };
    }
    // Protected transitions need the operator bearer when the token is set.
    // Read per request, like the admin gate, so it tracks the live env.
    const operatorToken = env[OPERATOR_TOKEN_ENV]?.trim();
    if (operatorToken && OPERATOR_REQUEST_TYPES.has(String(validation.input.type))) {
      if (!bearerMatches(request.headers["authorization"], operatorToken)) {
        reply.code(401);
        return { error: `event "${String(validation.input.type)}" requires the operator bearer token.` };
      }
    }
    const input = validation.input;
    if (input.type === "slice.review-cap.acknowledged" ||
        (input.type === "slice.escalated" && input.reason === REVIEW_ROUNDS_EXHAUSTED)) {
      if (input.type === "slice.review-cap.acknowledged" && !validation.attribution?.operator) {
        reply.code(400);
        return { error: "review cap acknowledgment requires operator attribution." };
      }
      // Read and append synchronously in Herald's owning EventStore.
      const sys = store.projectionFor(input.profile || store.defaultProfile);
      const cap = activeReviewCap(sys, Object.hasOwn(sys.slices, input.sliceId) ? sys.slices[input.sliceId] : undefined);
      const target = input.type === "slice.review-cap.acknowledged" ? input : input.reviewCapPr;
      if (!target || !cap || !reviewCapTargetMatches(cap, target) || (
        input.type === "slice.review-cap.acknowledged"
          ? cap.escalationSeq !== input.escalationSeq
          : cap.escalationSeq !== undefined || cap.peak <= (cap.acknowledgedPeak ?? 0)
      )) {
        reply.code(409);
        return { error: "review cap target is stale or has no applicable escalation." };
      }
    }
    const event = store.append(validation.input, undefined, validation.attribution);
    if (event.type === "slice.integration.failed") {
      startHeraldSpan({
        name: "herald.integration.failed",
        dispatchKey: event.sliceId,
        attributes: { "march.integration.failure_reason": event.outcome.failureReason },
      }).end({ error: true });
    }
    reply.code(201);
    return event;
  });

  // Steward self-report write path (#steward-self-report): the steward's hook (or
  // the legate-agent, pushing a classified result) POSTs its own state here. Herald
  // only RECORDS it as a `slice.steward.report` event — the legate acts on the fold.
  // Distinct from POST /events (which forces legate transition events) so an
  // external reporter has a small, purpose-shaped body.
  app.post("/steward-report", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const profile = typeof body.profile === "string" ? body.profile : "";
    const sliceId = typeof body.sliceId === "string" ? body.sliceId : "";
    if (profile.length === 0 || sliceId.length === 0) {
      reply.code(400);
      return { error: "steward-report requires non-empty profile and sliceId." };
    }
    if (typeof body.classified !== "boolean") {
      reply.code(400);
      return { error: "steward-report requires a boolean `classified`." };
    }
    const status = body.status;
    if (status !== undefined && status !== "awaiting_input" && status !== "reported" && status !== "working") {
      reply.code(400);
      return { error: `steward-report status must be awaiting_input|reported|working (got "${String(status)}").` };
    }
    const event = store.append({
      type: "slice.steward.report",
      source: "legate",
      profile,
      sliceId,
      classified: body.classified,
      ...(status !== undefined ? { status: status as "awaiting_input" | "reported" | "working" } : {}),
      ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
    } as AppendEventInput);
    // Track report volume + the heuristic-vs-legate-agent split (#371): a rising
    // `unclassified` share means the cheap hook heuristics are missing cases and
    // pushing the expensive legate-agent harder — the heuristic-health monitor.
    recordStewardReport({
      profile,
      classification: stewardReportClassification(
        body.classified,
        typeof status === "string" ? status : undefined,
      ),
    });
    reply.code(201);
    return event;
  });

  // Typed results from a steward skill (`march steward report review|published`).
  // The skill sends them itself, so nothing is inferred from the Steward's
  // prose. Herald validates and records; the Legate acts on the fold. A report
  // the fold cannot place is refused, not recorded, so the skill sees it fail.
  const profileRepository = opts.profileRepository ?? (async (profile: string) => {
    const repoPath = opts.profileStore?.get(profile)?.repoPath;
    return repoPath ? resolveOriginRepo(repoPath) : null;
  });
  const stewardResultTarget = (body: Record<string, unknown>, kind: "review" | "published"):
    { profile: string; sliceId: string; slice: SliceState } | { status: number; error: string } => {
    const profile = typeof body.profile === "string" ? body.profile : "";
    const sliceId = typeof body.sliceId === "string" ? body.sliceId : "";
    if (profile.length === 0 || sliceId.length === 0) {
      return { status: 400, error: "A steward result requires non-empty profile and sliceId." };
    }
    const slices = store.projectionFor(profile).slices;
    const slice = Object.hasOwn(slices, sliceId) ? slices[sliceId] : undefined;
    if (!slice) return { status: 404, error: `No slice "${sliceId.slice(0, 200)}" in profile "${profile.slice(0, 100)}".` };
    if (slice.recovered) {
      // A refusal the fold can place is a failure leg of that slice's trace.
      recordStewardResult({ profile, kind, outcome: "refused" });
      startHeraldSpan({
        name: `herald.steward.${kind}`,
        dispatchKey: sliceId,
        attributes: { "march.steward.refusal": "recovered_slice" },
      }).end({ error: true });
      return { status: 409, error: "The slice was recovered. This result no longer applies to it." };
    }
    return { profile, sliceId, slice };
  };

  app.post("/steward-report/review", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const target = stewardResultTarget(body, "review");
    if ("error" in target) {
      reply.code(target.status);
      return { error: target.error };
    }
    const parsed = parseStewardReview(body);
    if ("error" in parsed) {
      reply.code(400);
      return { error: parsed.error };
    }
    const { verdict } = parsed.value;
    if (stewardAttemptSuperseded(target.slice, parsed.value.attemptId)) {
      recordStewardResult({ profile: target.profile, kind: "review", outcome: "refused" });
      startHeraldSpan({
        name: "herald.steward.review",
        dispatchKey: target.sliceId,
        attributes: { "march.steward.verdict": verdict, "march.steward.refusal": "superseded_attempt" },
      }).end({ error: true });
      reply.code(409);
      return { error: attemptSuperseded(target.sliceId) };
    }
    const event = store.append({
      type: "slice.steward.review",
      source: "legate",
      profile: target.profile,
      sliceId: target.sliceId,
      ...parsed.value,
    } as AppendEventInput);
    recordStewardResult({ profile: target.profile, kind: "review", outcome: verdict });
    // A verdict the Steward could not resolve is the errored leg of the slice's trace.
    startHeraldSpan({
      name: "herald.steward.review",
      dispatchKey: target.sliceId,
      attributes: { "march.steward.verdict": verdict },
    }).end({ error: verdict === "failed" });
    reply.code(201);
    return event;
  });

  app.post("/steward-report/published", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const placed = stewardResultTarget(body, "published");
    if ("error" in placed) {
      reply.code(placed.status);
      return { error: placed.error };
    }
    const parsed = parseStewardPublished(body);
    if ("error" in parsed) {
      reply.code(400);
      return { error: parsed.error };
    }
    if (body.needsSteering !== undefined && typeof body.needsSteering !== "boolean") {
      reply.code(400);
      return { error: "needsSteering must be a boolean." };
    }
    // The Steward never states `steeringHeld`; Herald derives it below.
    const pull = { ...parsed.value };
    delete pull.steeringHeld;
    const spanAttributes = {
      "march.pr_number": pull.prNumber, "march.commit_sha": pull.headSha, "march.branch": pull.headBranch,
    };
    // The one await of this handler, taken before any check against the slice.
    // The fold can move while it is pending (a recovery can replace the
    // dispatch), so the slice is read again afterwards and every check below,
    // through to the append, runs on that reading without yielding.
    const repository = await profileRepository(placed.profile);
    const target = stewardResultTarget(body, "published");
    if ("error" in target) {
      reply.code(target.status);
      return { error: target.error };
    }
    const refuse = (refusal: string, error: string, attributes: Record<string, string> = {}) => {
      recordStewardResult({ profile: target.profile, kind: "published", outcome: "refused" });
      startHeraldSpan({
        name: "herald.steward.published",
        dispatchKey: target.sliceId,
        attributes: { ...spanAttributes, ...attributes, "march.steward.refusal": refusal },
      }).end({ error: true });
      reply.code(409);
      return { error };
    };
    if (stewardAttemptSuperseded(target.slice, pull.attemptId)) {
      return refuse("superseded_attempt", attemptSuperseded(target.sliceId));
    }
    // A pull request is owner, repository and number. Discovery reads the
    // reported number in the profile's own repository, so a report from any
    // other repository names a different pull request. Unchecked when the
    // profile's repository cannot be resolved; the parser has already held the
    // address to `https://github.com/<owner>/<repo>/pull/<number>`.
    const reported = pull.url.slice("https://github.com/".length).split("/").slice(0, 2).join("/");
    if (repository && !sameGitHubRepo(repository, reported)) {
      return refuse("foreign_repository", foreignRepository(pull.url, repository, target.profile));
    }
    // The Legate adopts the reported number, so the pull request must come
    // from the slice's own branch. Unchecked when the fold has no branch for
    // the slice; discovery then applies its own branch check before adopting.
    const ownBranches = sliceBranchVariants(target.slice.branch);
    if (ownBranches.size > 0 && !ownBranches.has(pull.headBranch)) {
      return refuse("foreign_branch", foreignBranch(pull.prNumber, pull.headBranch, target.sliceId, String(target.slice.branch)));
    }
    // A steering verdict means the pull request must not merge until a human
    // answers. The hold is a draft carrying the steering label, and nothing
    // else checks the Steward put it there, so refuse the report until it has.
    // Once a held report for this pull request is on the fold the label alone
    // decides: a later report for the same pull request, after the human
    // answered and the label came off, is accepted. Any other pull request
    // must show the hold itself. "The same" is the whole identity: a number
    // repeats across repositories, so the address (owner, repository, number)
    // must match too.
    const steering = target.slice.stewardReview?.verdict === "steering";
    const prior = target.slice.stewardPublished;
    const alreadyHeld = prior?.steeringHeld === true && prior.prNumber === pull.prNumber &&
      prior.url.toLowerCase() === pull.url.toLowerCase();
    const held = steering && (alreadyHeld || (pull.draft === true && body.needsSteering === true));
    if (steering && !held) {
      return refuse("steering_not_held", steeringNotHeld(pull.prNumber), { "march.steward.verdict": "steering" });
    }
    const event = store.append({
      type: "slice.steward.published",
      source: "legate",
      profile: target.profile,
      sliceId: target.sliceId,
      ...pull,
      ...(held && { steeringHeld: true }),
    } as AppendEventInput);
    recordStewardResult({ profile: target.profile, kind: "published", outcome: "published" });
    startHeraldSpan({ name: "herald.steward.published", dispatchKey: target.sliceId, attributes: spanAttributes }).end();
    reply.code(201);
    return event;
  });

  // Break-glass operator endpoint (#265): author a corrective event into the
  // fold through the normal pipeline (validated, sequenced, audited) instead of
  // hand-editing the sqlite log or growing dead auto-heal code in the legate.
  //
  // The token (MARCH_HERALD_ADMIN_TOKEN) is read PER REQUEST so the gate tracks
  // the live env: UNSET → the route 404s (invisible by default — prod leaves it
  // unset); SET but the Bearer is missing/wrong → 401. Read at request time so a
  // single long-lived server can be armed and disarmed without a restart.
  app.post("/admin/events", async (request, reply) => {
    const expected = env[HERALD_ADMIN_TOKEN_ENV]?.trim();
    if (!expected) {
      reply.code(404);
      return { error: "not found" };
    }
    if (bearerToken(request.headers["authorization"]) !== expected) {
      reply.code(401);
      return { error: "invalid or missing admin bearer token." };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const profile = typeof body.profile === "string" ? body.profile.trim() : "";
    const operator = typeof body.operator === "string" ? body.operator.trim() : "";
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!profile) {
      reply.code(422);
      return { error: "profile is required." };
    }
    if (!operator) {
      reply.code(422);
      return { error: "operator is required." };
    }
    if (!note) {
      reply.code(422);
      return { error: "note is required." };
    }
    // Reuse the SAME union validator POST /events uses — reducer-safe by
    // construction; an operator cannot author an out-of-taxonomy event (the
    // forensic admin.event.appended type is intentionally absent from the
    // validator's accepted set, so it can't be posted here either).
    const validation = validateEvent((body.event ?? {}) as Record<string, unknown>);
    if (!validation.ok) {
      reply.code(422);
      return { error: validation.error };
    }
    if (validation.input.type === "slice.review-cap.acknowledged") {
      reply.code(422);
      return { error: "use POST /events to acknowledge the active PR review cap." };
    }
    // Stamp the corrective event with the audit attributes (admin/operator/note)
    // and the operator-chosen profile; it folds by its own type, identically to a
    // normal append.
    const appended = store.append({ ...validation.input, profile }, { operator, note });
    // Pair it with a forensic audit row so the log is self-describing even to
    // tooling that only reads events and never inspects the audit columns.
    const auditRow = store.append({
      type: "admin.event.appended",
      appendedSeq: appended.seq,
      operator,
      note,
      source: "legate",
      profile,
    });
    recordHeraldAdminEvent(appended.type);
    request.log.info(
      { operator, note, eventType: appended.type, profile, seq: appended.seq, auditSeq: auditRow.seq },
      "herald admin event appended",
    );
    reply.code(200);
    return { seq: appended.seq, auditSeq: auditRow.seq };
  });

  // The projection, or as-of a `seq`. `?profile=` → that profile's SystemState
  // (the legate's per-profile cold-start); `?all=1` → the full MultiProfileState;
  // bare → the default profile's SystemState (back-compat single-profile view).
  app.get("/state", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    let at: number | undefined;
    if (query.at !== undefined && query.at !== "") {
      const parsed = parseNonNegInt(query.at, 0);
      if (parsed === null) {
        reply.code(400);
        return { error: "at must be a non-negative integer." };
      }
      at = parsed;
    }
    const all = query.all === "1" || query.all === "true";
    const profile =
      typeof query.profile === "string" && query.profile.length > 0 ? query.profile : undefined;
    const fold = at !== undefined ? store.multiStateAt(at) : store.multiProjection();
    const now = at !== undefined ? new Date(fold.ts) : new Date();
    const project = (name: string) => projectReviewStates(
      Object.hasOwn(fold.byProfile, name) ? fold.byProfile[name] : emptySystemState(), fold.reviewBackoffs,
      opts.profileStore?.get(name, { includeRemoved: true })?.mergePolicy,
      selfLogin, waitMs, now,
    );
    if (all) {
      for (const name of Object.keys(fold.byProfile)) project(name);
      return fold;
    }
    return project(profile ?? store.defaultProfile);
  });

  app.get<{ Params: { sliceId: string }; Querystring: { profile?: string } }>(
    "/state/integration/:sliceId",
    async (request, reply) => {
      const { sliceId } = request.params;
      const requestedProfile = request.query.profile;
      const profile = typeof requestedProfile === "string" && requestedProfile.length > 0
        ? requestedProfile : store.defaultProfile;
      const state = store.projectionFor(profile);
      const slice = Object.hasOwn(state.slices, sliceId) ? state.slices[sliceId] : undefined;
      if (!slice?.attemptId) return { outcome: null };

      const span = startHeraldSpan({ name: "herald.integration.read", dispatchKey: sliceId });
      try {
        const attempt = await brood.readIntegrationAttempt(slice.attemptId);
        const outcome = attempt.outcome ?? slice.integrationFailure ?? null;
        span.end({ error: outcome?.status === "failed" });
        return { outcome };
      } catch {
        span.end({ error: true });
        reply.code(503);
        return { error: "Brood integration outcome unavailable." };
      }
    },
  );

  // The events that moved state from `from` to `to` (default `to` = latest).
  app.get("/state/delta", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const from = parseNonNegInt(query.from, 0);
    if (from === null) {
      reply.code(400);
      return { error: "from must be a non-negative integer." };
    }
    const to = parseNonNegInt(query.to, store.lastSeq());
    if (to === null) {
      reply.code(400);
      return { error: "to must be a non-negative integer." };
    }
    if (from > to) {
      reply.code(400);
      return { error: "from must be <= to." };
    }
    const profile =
      typeof query.profile === "string" && query.profile.length > 0 ? query.profile : undefined;
    const events = store.range(from, to);
    return { from, to, events: profile ? events.filter((e) => e.profile === profile) : events };
  });

  // Heartbeat/observe summary — mirrors the legate loop's GET /status, now with a
  // per-profile breakdown. Top-level workers/smithy reflect the default profile
  // (back-compat); `profiles`/`by_profile` cover the multi-profile deployment.
  app.get("/status", async () => {
    const multi = store.multiProjection();
    const def = store.projection();
    const observe = getObserveStatus();
    const nowMs = Date.now();
    const profiles = Object.keys(multi.byProfile).sort();
    const byProfile: Record<string, unknown> = {};
    let slicesObserved = 0;
    for (const p of profiles) {
      const s = multi.byProfile[p];
      const sliceCount = Object.keys(s.slices).length;
      slicesObserved += sliceCount;
      byProfile[p] = {
        slices_observed: sliceCount,
        workers: s.workers,
        smithy: s.smithy,
        state_present: s.statePresent,
        state_error: s.stateError,
        // #592: the fold's last-changed sync status plus the in-memory fetch times.
        sync: s.repoSync || observe.syncByProfile?.[p]
          ? {
              ...(s.repoSync ?? {}),
              last_fetch_at: observe.syncByProfile?.[p]?.lastFetchAt ?? null,
              last_success_at: observe.syncByProfile?.[p]?.lastSuccessAt ?? null,
            }
          : null,
      };
    }
    return {
      ok: true,
      last_observe_at: observe.lastObserveAtMs ? new Date(observe.lastObserveAtMs).toISOString() : null,
      last_observe_age_seconds: observe.lastObserveAtMs
        ? Math.round((nowMs - observe.lastObserveAtMs) / 1000)
        : null,
      last_observe_duration_ms: observe.lastObserveDurationMs,
      event_count: store.count(),
      last_seq: store.lastSeq(),
      profiles,
      by_profile: byProfile,
      slices_observed: slicesObserved,
      workers: def.workers,
      smithy: def.smithy,
      state_present: def.statePresent,
      state_error: def.stateError,
      build: buildInfo("herald"),
    };
  });
}
