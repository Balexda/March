/**
 * @l1 @deterministic @ci
 *
 * Worker endings through the real scaffold and stopped-container reader.
 * The stand-in Docker CLI executes the scaffold, preserves the transcript
 * streams separately, and serves the result as a tar stream after wait.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Span } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSpawnRecordExtractionResult } from "../brood/spawn-record.js";
import { getActiveOtel, initOtel } from "../observability/otel.js";
import { codexBackend } from "../spawn/backends.js";
import { MAX_PATCH_TEXT_BYTES } from "../shared/patch-limit.js";
import { readSpawnWorkerPatch, readSpawnWorkerResult } from "../spawn/container-launch.js";
import { WORKER_RESULT_DIR } from "../spawn/worker-result.js";
import { canRunSpawnScaffold, installFakeDocker, type FakeDocker } from "../testing/fake-docker.js";

const { removeSpawnWorktreeSpy, steward } = vi.hoisted(() => ({
  removeSpawnWorktreeSpy: vi.fn(),
  steward: { path: "/wt/ad-xyz" },
}));

vi.mock("../brood/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brood/worktree.js")>();
  return { ...actual, removeSpawnWorktree: removeSpawnWorktreeSpy };
});

vi.mock("../castra/client.js", () => {
  class CastraClientError extends Error {}
  class CastraClient {}
  const createCastraClientFromEnv = () => ({
    launchSession: vi.fn(async (req: { title: string; group?: string; branch: string }) => ({
      sessionId: "ad-xyz",
      title: req.title,
      group: req.group ?? "g",
      branch: req.branch,
      worktreePath: steward.path,
    })),
    removeSession: vi.fn(async () => ({ removed: true })),
    sendPrompt: vi.fn(async () => {}),
  });
  return { CastraClient, CastraClientError, createCastraClientFromEnv };
});

vi.mock("../spawn/snapshot.js", () => {
  class SnapshotError extends Error {}
  return { SnapshotError, createBuildContext: vi.fn(() => ({ contextPath: "/ctx", cleanup: vi.fn() })) };
});

// The image build is skipped; the real launch code still needs the module's naming helpers.
vi.mock("../spawn/snapshot-build.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../spawn/snapshot-build.js")>();
  return {
    ...actual,
    writeSpawnDockerfile: vi.fn(() => "/ctx/Dockerfile"),
    buildSpawnImage: vi.fn(() => "march-spawn-img:latest"),
    removeSpawnImage: vi.fn(),
  };
});

// `../spawn/container-launch.js` is deliberately NOT mocked.
import { launchFailureOf, NO_COMMIT_LINE } from "./launch-failure.js";
import { SPAWN_CONFIG } from "./spawn-config.js";
import { hatcherySpawnLogDir, runHatcherySpawn } from "./spawn-handoff.js";

const DECLINE_MESSAGE = "Slice 1 is blocked on SD-001 and SD-006. The tree is clean and no commit was made.";
const codexEvent = (event: unknown) => `printf '%s\\n' '${JSON.stringify(event)}'`;
const agentMessage = (text: string) => codexEvent({ type: "item.completed", item: { type: "agent_message", text } });

/** Reads its task, finds the gate unresolved, and changes nothing. */
const DECLINING_AGENT = [
  "cat > /dev/null",
  agentMessage(DECLINE_MESSAGE),
  codexEvent({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  "echo 'codex: session closed' >&2",
].join("\n");

// A real codex run whose login had expired (spawn 20260603-39888a, from the
// march.debug skill's recorded Hatchery logs; also replayed by
// src/legate/loop/launch-failure-classes.integration.test.ts).
const RECORDED_EXPIRED_LOGIN = fs.readFileSync(path.resolve(
  import.meta.dirname,
  "../templates/skills/march.debug/scripts/fixtures/hatchery-logs/hatchery-spawns/20260603-39888a/spawn-output.log",
), "utf-8").trimEnd();

let docker: FakeDocker | undefined;
let home: string;

function useAgent(script: string, afterStop?: string): void {
  docker = installFakeDocker({ agent: { name: "codex", script }, afterStop });
  for (const [name, value] of Object.entries(docker.env)) vi.stubEnv(name, value);
  // The codex backend's credential mount must be a readable directory.
  vi.stubEnv("CODEX_HOME", path.join(docker.root, "march", "codex-auth"));
}

/** Run one forge spawn to its failure and return the rejection. */
async function spawnFailure(): Promise<Error> {
  try {
    await spawnForge();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the spawn to fail");
}

function spawnForge(repoPath = "/repo") {
  return runHatcherySpawn({
    repoPath,
    prompt: "forge slice 1",
    backend: codexBackend,
    agentDeckProfile: "march",
    branch: "smithy/forge/us3-s1",
    taskType: "forge",
    profile: "test",
    homeDir: home,
  });
}

function spawnEvidenceDir(): string {
  const root = hatcherySpawnLogDir("", home);
  const ids = fs.readdirSync(root);
  expect(ids).toHaveLength(1);
  return hatcherySpawnLogDir(ids[0]!, home);
}

function spawnOutputLog(): string {
  return fs.readFileSync(path.join(spawnEvidenceDir(), "spawn-output.log"), "utf-8");
}

function expectResultEvidence(status: string, containerExitCode: number): void {
  const dir = spawnEvidenceDir();
  expect(fs.readdirSync(dir).filter((name) => name.startsWith("worker-result.json"))).toEqual(["worker-result.json"]);
  const evidence = JSON.parse(fs.readFileSync(path.join(dir, "worker-result.json"), "utf8"));
  expect(evidence).toEqual({
    spawnId: path.basename(dir),
    status,
    containerExitCode,
    retrievedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    ...(status === "retrieved" ? {
      result: JSON.parse(fs.readFileSync(path.join(docker!.root, WORKER_RESULT_DIR, "result.json"), "utf8")),
    } : { diagnostic: expect.stringMatching(/^.{1,128}$/) }),
  });
  if (status !== "retrieved") expect(evidence.diagnostic).not.toContain("private runtime output");
}

/** Every span the real tracer starts from now on. */
function captureSpans(): Span[] {
  const tracer = getActiveOtel().getTracer();
  const created: Span[] = [];
  const real = tracer.startSpan.bind(tracer);
  vi.spyOn(tracer, "startSpan").mockImplementation((...args: Parameters<typeof real>) => {
    const span = real(...args) as Span;
    created.push(span);
    return span;
  });
  return created;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-declined-"));
  vi.stubEnv("MARCH_BROOD_URL", ""); // no launch-time Brood registration
  vi.stubEnv("MARCH_HATCHERY_PARK_FAILED", "");
  // The in-container span emitter runs on the host here; give it nowhere to post.
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
  vi.stubEnv("TRACEPARENT", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  initOtel({});
  docker?.cleanup();
  docker = undefined;
  steward.path = "/wt/ad-xyz";
  fs.rmSync(home, { recursive: true, force: true });
});

const PATCH_SENTINEL = "__MARCH_PATCH_B64__";

describe.skipIf(!canRunSpawnScaffold).each([
  { label: "bare entrypoint", telemetry: false },
  { label: "telemetry-wrapped entrypoint", telemetry: true },
])("a declined forge through the real capture path ($label)", ({ telemetry }) => {
  // Telemetry on is the production shape: the entrypoint is wrapped by the
  // span emitter. The collector address is a closed port, so nothing is sent.
  const spans = (): Span[] => {
    if (!telemetry) return [];
    initOtel({ MARCH_OTEL: "1", MARCH_OTEL_ENDPOINT: "http://127.0.0.1:9" });
    return captureSpans();
  };

  it("classifies a worker that makes no commit as agent_declined, held until the plan changes", async () => {
    useAgent(DECLINING_AGENT);
    const created = spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 3 \(agent_declined\); manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({
      class: "agent_declined",
      retry: "until_input_changes",
      reason: "agent_declined",
      evidence: { agentMessage: DECLINE_MESSAGE },
    });
    // The persisted log an operator reads names the reason for the exit. It
    // stays the container's stdout: the agent's stderr is not mixed into the
    // text the JSON-line parsers and the evidence extractor read.
    expect(spawnOutputLog().split("\n")).toContain(NO_COMMIT_LINE);
    expect(spawnOutputLog()).not.toContain("codex: session closed");
    expectResultEvidence("retrieved", 3);
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes).toMatchObject({
        "march.failure_class": "agent_declined",
        "march.retry_policy": "until_input_changes",
        "march.failure_stage": "container_run",
      });
    }
  });

  it("keeps worker_exit for an agent that itself exits 3, even when its output quotes the marker", async () => {
    // A forge of March's own source can print the marker text inside an event
    // (a `grep` of the scaffold). That is the agent's output, not the
    // scaffold's verdict, and the scaffold passes the agent's exit code on.
    useAgent([
      "cat > /dev/null",
      agentMessage("grep found: echo \"" + NO_COMMIT_LINE + "\""),
      "echo '" + NO_COMMIT_LINE + "'",
      "exit 3",
    ].join("\n"));
    const created = spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 3 \(worker_exit\); manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({ class: "worker_exit", retry: "auto", reason: "worker_exit" });
    expectResultEvidence("retrieved", 3);
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes).toMatchObject({ "march.failure_class": "worker_exit", "march.retry_policy": "auto" });
    }
  });

  it("keeps worker_exit for a worker whose changes could not be committed", async () => {
    // No commit was made, but the tree is not clean: a commit hook rejected
    // the scaffold's capture commit. The agent did not decline, so the spawn
    // is retried, not held.
    useAgent([
      "cat > /dev/null",
      "echo change > change.txt",
      "printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit",
      agentMessage("Implemented slice 1."),
    ].join("\n"));
    spans();

    const err = await spawnFailure();

    expect(err.message).toMatch(/exited 4 \(worker_exit\); manager prompt was not sent/);
    expect(launchFailureOf(err)).toEqual({ class: "worker_exit", retry: "auto", reason: "worker_exit" });
    expect(spawnOutputLog()).not.toContain(NO_COMMIT_LINE);
    expectResultEvidence("retrieved", 4);
  });

  it("keeps the agent's own failure class when a failed turn also leaves the tree clean", async () => {
    // An expired credential makes codex exit 0 with nothing changed, so the
    // scaffold still reports a no-op. The recognized failure wins.
    useAgent([
      "cat > /dev/null",
      codexEvent({ type: "error", message: "Your access token could not be refreshed because your refresh token was already used." }),
      codexEvent({ type: "turn.failed", error: { message: "refresh token was already used" } }),
    ].join("\n"));
    spans();

    const err = await spawnFailure();

    expect(launchFailureOf(err)).toEqual({ class: "auth", retry: "auto", reason: "auth" });
    expectResultEvidence("retrieved", 3);
  });

  it.each([
    { signal: "TERM", failure: "worker_exit", outcome: "agent_failed" },
    { signal: "KILL", failure: "result_missing", outcome: undefined },
  ])("classifies a $signal during the agent run", async ({ signal, failure, outcome }) => {
    useAgent(`trap 'exit 0' TERM\nkill -${signal} "$PPID"\nwhile [ "${signal}" = TERM ]; do sleep 1; done`);
    const created = spans();
    const err = await spawnFailure();
    const resultPath = path.join(docker!.root, WORKER_RESULT_DIR, "result.json");

    expect(launchFailureOf(err)).toEqual({
      class: failure, retry: "auto", reason: outcome ? "worker_exit" : "result_absent",
    });
    expect(spawnOutputLog()).not.toContain(PATCH_SENTINEL);
    expectResultEvidence(outcome ? "retrieved" : "absent", outcome ? 143 : 137);
    if (outcome) {
      expect(JSON.parse(fs.readFileSync(resultPath, "utf8"))).toMatchObject({ outcome, stoppedBySignal: true, agentExitCode: 0 });
    } else {
      expect(fs.existsSync(resultPath)).toBe(false);
    }
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes["march.spawn_outcome"]).toBe(outcome);
      expect(root.attributes).toMatchObject({
        "march.failure_class": failure, "march.retry_policy": "auto", "march.failure_stage": "container_run",
      });
      expect(root.status.code).toBe(2);
    }
  });

  const patchFile = `"$root${WORKER_RESULT_DIR}/patch.diff"`;
  const resultJson = `"$root${WORKER_RESULT_DIR}/result.json"`;
  const refreshMetadata = [
    `size=$(wc -c < ${patchFile}); hash=$(sha256sum < ${patchFile} | cut -d ' ' -f 1)`,
    `sed -i 's/"byteLength":[0-9]*/"byteLength":'$size'/; s/"sha256":"[^"]*"/"sha256":"'$hash'"/' ${resultJson}`,
  ].join("\n");
  it.each([
    ["patch_missing", `rm ${patchFile}; echo '__MARCH_PATCH_B64__:Y29ycnVwdA==' > "$root/stdout"`],
    ["patch_empty", `: > ${patchFile}`],
    ["patch_not_regular_file", `mv ${patchFile} "$root/saved"; ln -s "$root/saved" ${patchFile}`],
    ["patch_not_regular_file", `rm ${patchFile}; mkdir ${patchFile}`],
    ["patch_oversized", `truncate -s 16777217 ${patchFile}`],
    ["patch_mismatch", `printf x >> ${patchFile}`],
    ["patch_mismatch", `sed -i 's/"sha256":"[^"]*"/"sha256":"${"0".repeat(64)}"/' ${resultJson}`],
    ["patch_not_utf8", `printf '\\377' >> ${patchFile}\n${refreshMetadata}`],
    ["patch_extraction_failed", ""],
  ])("records %s for a rejected worker patch (%s)", async (reason, afterStop) => {
    useAgent(reason === "patch_extraction_failed"
      ? "ln -s ../outside escape; git add escape; git commit -qm change"
      : "echo change > change.txt; git add change.txt; git commit -qm change", afterStop);
    const created = spans();
    expect(launchFailureOf(await spawnFailure())).toMatchObject({ class: "extraction_rejected", retry: "auto", reason });
    expectResultEvidence("retrieved", 0);
    const [spawnId] = fs.readdirSync(path.join(home, ".march", "logs", "hatchery-spawns"));
    expect(readSpawnRecordExtractionResult(spawnId, home)).toMatchObject({
      status: "failed", failureReason: reason,
    });
    if (telemetry) {
      const root = created.find((span) => span.name === "hatchery.spawn")!;
      expect(root.attributes).toMatchObject({
        "march.spawn_outcome": "patch_produced", "march.failure_class": "extraction_rejected",
        "march.retry_policy": "auto", "march.failure_stage": "patch_extract", "march.failure_reason": reason,
      });
      expect(root.status.code).toBe(2);
    }
  });

  it("applies the exact scaffold file despite a transcript marker and a different exit status", async () => {
    useAgent("echo change > change.txt; mkdir dir; ln -s ../change.txt dir/link; git add -A; git commit -qm change", [
      'echo 3 > "$root/exit-code"',
      "echo '__MARCH_PATCH_B64__:Y29ycnVwdA==' > \"$root/stdout\"",
    ].join("\n"));
    const repo = path.join(home, "repo");
    steward.path = path.join(home, "steward");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "-qm", "base", "--allow-empty"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-qb", "feature/smithy/forge/us3-s1", steward.path]);
    const created = spans();
    const result = await spawnForge(repo);

    expect(result.exitCode).toBe(3);
    expectResultEvidence("retrieved", 3);
    expect(result.application.status).toBe("applied");
    expect(fs.readFileSync(path.join(steward.path, "change.txt"), "utf8")).toBe("change\n");
    expect(fs.readlinkSync(path.join(steward.path, "dir/link"))).toBe("../change.txt");
    const bytes = fs.readFileSync(path.join(docker!.root, WORKER_RESULT_DIR, "patch.diff"));
    expect(fs.readFileSync(result.artifacts.patchPath)).toEqual(bytes);
    expect(readSpawnRecordExtractionResult(result.spawnId, home)).toMatchObject({
      status: "succeeded", patch: { patchText: bytes.toString("utf8") },
    });
    expect(JSON.parse(fs.readFileSync(result.artifacts.metadataPath, "utf8")).workerPatch.sha256)
      .toBe(createHash("sha256").update(bytes).digest("hex"));
    if (telemetry) {
      expect(created.find((span) => span.name === "hatchery.spawn")!.attributes["march.spawn_outcome"]).toBe("patch_produced");
    }
  });

  const resultDir = `"$root${WORKER_RESULT_DIR}"`;
  const resultFile = `${resultDir}/result.json`;
  it.each([
    ["absent", `rm ${resultFile}`],
    ["malformed", `printf '{private invalid payload' > ${resultFile}`],
    ["malformed", `sed -i 's/^./{"extra":[[[[[]]]]],/' ${resultFile}`],
    ["unsupported_version", `sed -i 's/"schemaVersion":1/"schemaVersion":2/' ${resultFile}`],
    ["oversized", `truncate -s 65537 ${resultFile}`],
    ["not_regular_file", `mv ${resultFile} "$root/saved"; ln -s "$root/saved" ${resultFile}`],
    ["not_regular_file", `mv ${resultDir} "$root/saved"; ln -s "$root/saved" ${resultDir}`],
    ["not_regular_file", `rm ${resultFile}; mkfifo ${resultFile}`],
    ["inconsistent", `sed -i 's/"agentExitCode":0/"agentExitCode":3/' ${resultFile}`],
    ["inconsistent", `touch ${resultDir}/patch.diff`],
  ])("reports %s after tampering with the scaffold result (%s)", async (status, afterStop) => {
    useAgent(DECLINING_AGENT, afterStop);
    expect(launchFailureOf(await spawnFailure())).toEqual({
      class: "result_missing", retry: "auto", reason: `result_${status}`,
    });
    expectResultEvidence(status!, 3);
    expect(fs.readFileSync(path.join(spawnEvidenceDir(), "worker-result.json"), "utf8"))
      .not.toContain("private invalid payload");
  });

  it.each([
    { command: DECLINING_AGENT, failure: "docker_error" },
    { command: ["cat > /dev/null", "cat <<'RECORDED'", RECORDED_EXPIRED_LOGIN, "RECORDED"].join("\n"), failure: "auth" },
  ])("reports $failure when the runtime archive command fails", async ({ command, failure }) => {
    useAgent(command, `printf '#!/bin/sh\\necho private runtime output >&2\\nexit 5\\n' > "$root/bin/tar"; chmod +x "$root/bin/tar"`);
    expect(launchFailureOf(await spawnFailure())).toEqual({ class: failure, retry: "auto", reason: failure });
    expectResultEvidence("runtime_error", 3);
  });

  it("reports an evidence write error as a traced persistence failure", async () => {
    useAgent(DECLINING_AGENT);
    const created = spans();
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (String(target).endsWith("/worker-result.json")) throw new Error("evidence write denied");
      rename(source, target);
    });

    expect(launchFailureOf(await spawnFailure())).toEqual({
      class: "persistence", retry: "auto", reason: "persistence",
    });
    expect(fs.readdirSync(spawnEvidenceDir())).toEqual([]);
    if (telemetry) {
      expect(created.find((span) => span.name === "spawn.result.persist")?.status.code).toBe(2);
      expect(created.find((span) => span.name === "hatchery.spawn")?.attributes["march.failure_class"])
        .toBe("persistence");
    }
  });

  it("keeps the retrieval record when the stopped container transcript cannot be read", async () => {
    useAgent(DECLINING_AGENT, 'rm "$root/stdout"');
    expect(launchFailureOf(await spawnFailure())).toMatchObject({ class: "docker_error" });
    expectResultEvidence("retrieved", 3);
  });

  it("writes no result evidence when the container wait times out", async () => {
    useAgent(DECLINING_AGENT);
    const cli = path.join(docker!.root, "bin", "docker");
    const script = fs.readFileSync(cli, "utf8");
    fs.writeFileSync(cli, script.replace("  wait)\n", "  wait)\n    exec sleep 30\n"));
    const { timeoutSeconds } = SPAWN_CONFIG;
    Object.defineProperty(SPAWN_CONFIG, "timeoutSeconds", { value: 0.1 });
    try {
      expect(launchFailureOf(await spawnFailure())).toMatchObject({ class: "timeout" });
      expect(fs.existsSync(hatcherySpawnLogDir("", home))).toBe(false);
    } finally {
      Object.defineProperty(SPAWN_CONFIG, "timeoutSeconds", { value: timeoutSeconds });
    }
  });

  it("copies a stopped-container patch at the exact size limit", async () => {
    useAgent(DECLINING_AGENT);
    fs.writeFileSync(path.join(docker!.root, "waited"), "");
    const dir = path.join(docker!.root, WORKER_RESULT_DIR);
    fs.mkdirSync(dir);
    const bytes = Buffer.alloc(MAX_PATCH_TEXT_BYTES, "x");
    fs.writeFileSync(path.join(dir, "patch.diff"), bytes);
    const entry = await readSpawnWorkerPatch("fake-container");
    expect(entry.kind === "entry" && entry.bytes?.equals(bytes)).toBe(true);
  });

  it("kills a hung result copy at the retrieval deadline", async () => {
    useAgent(DECLINING_AGENT);
    fs.writeFileSync(path.join(docker!.root, "waited"), "");
    fs.mkdirSync(path.join(docker!.root, WORKER_RESULT_DIR));
    fs.writeFileSync(path.join(docker!.root, "bin", "tar"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = readSpawnWorkerResult("fake-container");
      const rejection = expect(result).rejects.toThrow("Docker worker result copy timed out");
      await vi.advanceTimersByTimeAsync(15_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });
});
