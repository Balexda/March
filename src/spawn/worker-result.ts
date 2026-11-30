export const WORKER_RESULT_DIR = "/march/.march-worker-result";
export const WORKER_PATCH_NAME = "patch.diff";
export const PATCH_FAILURE_REASONS = [
  "patch_missing", "patch_empty", "patch_not_regular_file",
  "patch_oversized", "patch_mismatch", "patch_not_utf8",
] as const;
export type PatchFailureReason = (typeof PATCH_FAILURE_REASONS)[number];

export const WORKER_RESULT_MAX_BYTES = 64 * 1024;
/** The retrieval deadline for every copy of one worker result. */
export const WORKER_RESULT_TIMEOUT_MS = 15_000;

const OUTCOMES = ["patch_produced", "no_changes", "uncommitted_changes", "agent_failed"] as const;

export interface WorkerResult {
  readonly schemaVersion: 1;
  readonly outcome: (typeof OUTCOMES)[number];
  readonly agentExitCode: number;
  readonly stoppedBySignal: boolean;
  readonly scaffoldBaseCommit: string;
  readonly scaffoldHeadCommit: string;
  readonly patch?: { readonly byteLength: number; readonly sha256: string };
  readonly diagnostic?: string;
}

export const RESULT_FAILURE_REASONS = {
  absent: "result_absent",
  malformed: "result_malformed",
  unsupported_version: "result_unsupported_version",
  oversized: "result_oversized",
  not_regular_file: "result_not_regular_file",
  inconsistent: "result_inconsistent",
} as const;

export type ResultRetrieval =
  | { readonly status: keyof typeof RESULT_FAILURE_REASONS }
  | { readonly status: "retrieved"; readonly result: WorkerResult };

function withinDepth(value: unknown, remaining: number): boolean {
  if (!value || typeof value !== "object") return true;
  return remaining > 0 && Object.values(value).every((child) => withinDepth(child, remaining - 1));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseWorkerResult(bytes: Buffer): ResultRetrieval {
  if (bytes.length > WORKER_RESULT_MAX_BYTES) return { status: "oversized" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { status: "malformed" };
  }
  if (!isObject(value) || !withinDepth(value, 4) || !Number.isInteger(value.schemaVersion)) {
    return { status: "malformed" };
  }
  if (value.schemaVersion !== 1) return { status: "unsupported_version" };

  const { agentExitCode, stoppedBySignal, scaffoldBaseCommit, scaffoldHeadCommit, patch, diagnostic } = value;
  const outcome = OUTCOMES.find((known) => known === value.outcome);
  if (!outcome ||
      typeof agentExitCode !== "number" || !Number.isInteger(agentExitCode) ||
      typeof stoppedBySignal !== "boolean" ||
      typeof scaffoldBaseCommit !== "string" || typeof scaffoldHeadCommit !== "string" ||
      (diagnostic !== undefined && typeof diagnostic !== "string")) {
    return { status: "malformed" };
  }
  let metadata: WorkerResult["patch"];
  if (patch !== undefined) {
    if (!isObject(patch) || typeof patch.byteLength !== "number" ||
        !Number.isSafeInteger(patch.byteLength) || patch.byteLength < 0 ||
        typeof patch.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(patch.sha256)) {
      return { status: "malformed" };
    }
    metadata = { byteLength: patch.byteLength, sha256: patch.sha256 };
  }
  const committed = scaffoldHeadCommit !== scaffoldBaseCommit;
  const produced = outcome === "patch_produced";
  if ((patch !== undefined) !== produced ||
      (outcome === "agent_failed"
        ? agentExitCode === 0 && !stoppedBySignal
        : agentExitCode !== 0 || stoppedBySignal || produced !== committed)) {
    return { status: "inconsistent" };
  }
  return {
    status: "retrieved",
    result: {
      schemaVersion: 1, outcome, agentExitCode, stoppedBySignal, scaffoldBaseCommit, scaffoldHeadCommit,
      ...(metadata && { patch: metadata }),
      ...(diagnostic !== undefined && { diagnostic }),
    },
  };
}
