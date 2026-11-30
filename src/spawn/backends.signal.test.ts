/**
 * @l1 @deterministic @ci
 *
 * Runs the real git-scaffolded spawn entrypoint under `sh` with a fake agent on
 * PATH, to prove that Brood's graceful stop (`docker kill --signal SIGTERM` on
 * the container's main process, which is this `sh`) reaches the agent, both
 * bare and inside the telemetry wrapper.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IN_SPAWN_EMITTER_PATH, wrapEntrypointWithEmitter } from "../observability/in-spawn-emitter.js";
import { isAgentDeclined, NO_COMMIT_LINE } from "../hatchery/launch-failure.js";
import { claudeCodeBackend, codexBackend, CONTAINER_WORKDIR } from "./backends.js";
import { WORKER_RESULT_DIR } from "./worker-result.js";

const hasSetsid = spawnSync("sh", ["-c", "command -v setsid"]).status === 0;
interface Started {
  readonly root: string;
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
const started: Started[] = [];

// A regression could leave the wrapper and the agent's separate process group
// running, so kill both and wait for the wrapper before removing the files.
afterEach(async () => {
  for (const run of started.splice(0)) {
    await reap(run);
    fs.rmSync(run.root, { recursive: true, force: true });
  }
});

/**
 * Kill every process of one run, found by its unique `MARCH_TEST_ROOT` in
 * `/proc/<pid>/environ` (inherited across `setsid`), so cleanup does not
 * depend on the agent publishing its pid. Published pid files are a fallback
 * where `/proc` is unavailable.
 */
async function reap({ root, child, exited }: Started): Promise<void> {
  const pids = new Set(runPids(root));
  for (const name of ["agent.pid", "grandchild.pid"]) {
    const pid = readPid(path.join(root, name));
    if (pid !== undefined) pids.add(pid);
  }
  for (const pid of pids) {
    const pgid = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    if (Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== processGroup()) signal(-pgid);
    signal(pid);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exited;
}

function runPids(root: string): number[] {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  // Environment bytes are the UTF-8 the child was given, so compare bytes.
  const marker = Buffer.from(`\0MARCH_TEST_ROOT=${root}\0`, "utf8");
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const environ = Buffer.concat([Buffer.from([0]), fs.readFileSync(`/proc/${entry}/environ`)]);
      if (environ.includes(marker)) pids.push(Number(entry));
    } catch {
      // Exited or not readable.
    }
  }
  return pids;
}

function processGroup(): number {
  return Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim());
}

function signal(target: number): void {
  try {
    process.kill(target, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function emittedStatus(root: string): string | undefined {
  try {
    return fs.readFileSync(path.join(root, "emitted-rc"), "utf8");
  } catch {
    return undefined;
  }
}

function readPid(file: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

interface SetupOptions {
  readonly telemetry?: boolean;
  /** Directory name prefix under the OS temp dir (e.g. non-ASCII). */
  readonly prefix?: string;
  /** Delay before the real `setsid` runs, widening the pre-group window. */
  readonly setsidDelay?: number;
  /**
   * Which backend's entrypoint to run. `codex` has a prelude (a credential
   * copy chained before the agent), with its credential paths moved under
   * the test root.
   */
  readonly backend?: "claude" | "codex";
}

const realSetsid = spawnSync("sh", ["-c", "command -v setsid"], { encoding: "utf8" }).stdout.trim();

function setup(agentScript: string, options: SetupOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? "march-spawn-signal-"));
  const workspace = path.join(root, "workspace");
  const bin = path.join(root, "bin");
  fs.mkdirSync(workspace);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(workspace, "README.md"), "base\n");
  fs.writeFileSync(path.join(root, "prompt.txt"), "do the thing\n");
  const agentName = options.backend === "codex" ? "codex" : "claude";
  fs.writeFileSync(path.join(bin, agentName), `#!/bin/sh\n${agentScript}\n`, { mode: 0o755 });
  if (options.setsidDelay !== undefined) {
    fs.writeFileSync(
      path.join(bin, "setsid"),
      `#!/bin/sh\necho > "$MARCH_TEST_ROOT/setsid.waiting"\nsleep ${options.setsidDelay}\nexec '${realSetsid}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  let [, , script] = (options.backend === "codex" ? codexBackend : claudeCodeBackend)
    .buildEntrypoint(path.join(root, "prompt.txt"));
  if (options.backend === "codex") {
    fs.mkdirSync(path.join(root, "codex-auth"));
    fs.mkdirSync(path.join(root, "codex-home"));
    script = script
      .replaceAll("/march/codex-auth", path.join(root, "codex-auth"))
      .replaceAll("/march/codex-home", path.join(root, "codex-home"));
  }
  const scaffold = ["sh", "-c", script.replace(`cd ${CONTAINER_WORKDIR}`, `cd '${workspace}'`).replace(WORKER_RESULT_DIR, path.join(root, ".march-worker-result"))];
  const [shell, flag, wrapped] = options.telemetry ? wrapEntrypointWithEmitter(scaffold) : scaffold;
  // Record the status the wrapper hands to the span emitter instead of running it.
  const command = wrapped.replace(
    `node ${IN_SPAWN_EMITTER_PATH}`,
    `sh -c 'printf %s "$2" > "$MARCH_TEST_ROOT/emitted-rc"' emit`,
  );
  const child = spawn(shell, [flag, command], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      MARCH_TEST_ROOT: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", () => {});
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  const run: Started = { root, child, exited };
  started.push(run);
  return { root, child, exited, run, stdout: () => stdout };
}

// Pid files are published by rename, so a present file holds a complete pid.
async function waitForPid(file: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const pid = Number(fs.readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) return pid;
      throw new Error(`invalid pid in ${file}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// An exited agent orphaned by its wrapper stays visible as a zombie until init
// reaps it, so poll for disappearance instead of sampling once.
async function goneWithin(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

const PATCH_SENTINEL = "__MARCH_PATCH_B64__";

describe.skipIf(!hasSetsid).each([
  { label: "bare", telemetry: false },
  { label: "telemetry-wrapped", telemetry: true },
])("git-scaffolded spawn entrypoint signal handling ($label)", ({ telemetry }) => {
  it("forwards SIGTERM to the agent and exits without emitting a patch", async () => {
    const { root, child, exited, stdout } = setup([
      `trap 'echo agent-got-term; exit 0' TERM`,
      `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry });
    const agentPid = await waitForPid(path.join(root, "agent.pid"));

    child.kill("SIGTERM");
    const result = await exited;

    expect(result).toEqual({ code: 143, signal: null });
    expect(stdout()).toContain("agent-got-term");
    expect(stdout()).not.toContain(PATCH_SENTINEL);
    expect(await goneWithin(agentPid)).toBe(true);
    expect(emittedStatus(root)).toBe(telemetry ? "143" : undefined);
  }, 20_000);

  it("keeps the agent's own exit status after a stop", async () => {
    const { root, child, exited } = setup([
      `trap 'exit 42' TERM`,
      `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry });
    await waitForPid(path.join(root, "agent.pid"));

    child.kill("SIGTERM");

    expect(await exited).toEqual({ code: 42, signal: null });
    expect(emittedStatus(root)).toBe(telemetry ? "42" : undefined);
  }, 20_000);

  it("waits through a second stop while the agent finishes shutting down", async () => {
    const { root, child, exited } = setup([
      `trap 'stopping=1' TERM`,
      `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`,
      `while [ -z "$stopping" ]; do sleep 0.05; done`,
      `echo stopping > "$MARCH_TEST_ROOT/stopping.tmp" && mv "$MARCH_TEST_ROOT/stopping.tmp" "$MARCH_TEST_ROOT/agent.stopping"`,
      `i=0; while [ "$i" -lt 10 ]; do sleep 0.05; i=$((i + 1)); done`,
      `echo done > "$MARCH_TEST_ROOT/agent.done"`,
      `exit 42`,
    ].join("\n"), { telemetry });
    await waitForPid(path.join(root, "agent.pid"));

    child.kill("SIGTERM");
    await waitForFile(path.join(root, "agent.stopping"));
    child.kill("SIGTERM");

    expect(await exited).toEqual({ code: 42, signal: null });
    expect(fs.existsSync(path.join(root, "agent.done"))).toBe(true);
    expect(emittedStatus(root)).toBe(telemetry ? "42" : undefined);
  }, 20_000);

  it("delivers a stop that arrives before the agent's process group exists", async () => {
    const { root, child, exited } = setup([
      `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry, setsidDelay: 0.5 });
    await waitForFile(path.join(root, "setsid.waiting"));

    child.kill("SIGTERM");
    const result = await Promise.race([
      exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 8_000)),
    ]);

    expect(result).toEqual({ code: 143, signal: null });
    // The stop may land before the agent starts; either way nothing survives.
    const agentPid = readPid(path.join(root, "agent.pid"));
    if (agentPid !== undefined) expect(await goneWithin(agentPid)).toBe(true);
    expect(runPids(root)).toEqual([]);
  }, 20_000);

  it("stops an agent with default SIGTERM handling and its descendants", async () => {
    const { root, child, exited } = setup([
      `sleep 30 & echo $! > "$MARCH_TEST_ROOT/grandchild.tmp" && mv "$MARCH_TEST_ROOT/grandchild.tmp" "$MARCH_TEST_ROOT/grandchild.pid"`,
      `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`,
      `wait`,
    ].join("\n"), { telemetry });
    const agentPid = await waitForPid(path.join(root, "agent.pid"));
    const grandchildPid = await waitForPid(path.join(root, "grandchild.pid"));

    child.kill("SIGTERM");
    const result = await exited;

    expect(result.code).not.toBe(0);
    expect(await goneWithin(agentPid)).toBe(true);
    expect(await goneWithin(grandchildPid)).toBe(true);
  }, 20_000);

  it("still emits the patch when the agent finishes normally", async () => {
    const { root, exited, stdout } = setup([
      `echo change > change.txt`,
      `git add change.txt && git commit -q -m change`,
    ].join("\n"), { telemetry });

    expect(await exited).toEqual({ code: 0, signal: null });
    expect(fs.readFileSync(path.join(root, ".march-worker-result/patch.diff"), "utf8")).toContain("+change\n");
    expect(stdout()).not.toContain(PATCH_SENTINEL);
    expect(emittedStatus(root)).toBe(telemetry ? "0" : undefined);
  }, 20_000);

  // Hatchery reads back only the container's stdout, so the no-op verdict it
  // classifies as `agent_declined` has to be there, as a line of its own.
  it("reports an agent that changed nothing on stdout, on its own line, and exits 3", async () => {
    // No trailing newline on the agent's last output.
    const { root, exited, stdout } = setup(`printf '{"result":"nothing to do"}'`, { telemetry });

    expect(await exited).toEqual({ code: 3, signal: null });
    expect(stdout().split("\n")).toContain(NO_COMMIT_LINE);
    expect(stdout()).not.toContain(PATCH_SENTINEL);
    expect(isAgentDeclined(3, stdout())).toBe(true);
    expect(emittedStatus(root)).toBe(telemetry ? "3" : undefined);
  }, 20_000);

  // The no-op verdict holds a slice until its plan changes. Work the scaffold
  // could not commit is a failed worker, which is retried.
  it("does not report a no-op when the agent's changes could not be committed", async () => {
    // A commit hook (as an install step can add) rejects the capture commit.
    const { root, exited, stdout } = setup([
      `echo change > change.txt`,
      `printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit`,
    ].join("\n"), { telemetry });

    expect(await exited).toEqual({ code: 4, signal: null });
    expect(stdout()).not.toContain(NO_COMMIT_LINE);
    expect(stdout()).not.toContain(PATCH_SENTINEL);
    expect(stdout()).toContain("march-spawn: worker left changes that could not be committed");
    expect(emittedStatus(root)).toBe(telemetry ? "4" : undefined);
  }, 20_000);
});

describe.skipIf(!hasSetsid).each([
  { label: "bare", telemetry: false },
  { label: "telemetry-wrapped", telemetry: true },
])("codex prelude entrypoint signal handling ($label)", ({ telemetry }) => {
  const publishPid = `echo $$ > "$MARCH_TEST_ROOT/agent.tmp" && mv "$MARCH_TEST_ROOT/agent.tmp" "$MARCH_TEST_ROOT/agent.pid"`;

  // A shell left between the group and the agent would have to trap TERM to
  // keep the agent's status, and a child forked by a trapping dash can lose a
  // group-wide TERM that lands before its exec: the stop then hangs. Leading
  // the group proves the agent was exec'd in place of that shell.
  it("runs the codex agent as the leader of the signaled process group", async () => {
    const { root } = setup([
      publishPid,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry, backend: "codex" });
    const agentPid = await waitForPid(path.join(root, "agent.pid"));

    const pgid = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(agentPid)], { encoding: "utf8" }).stdout.trim());
    expect(pgid).toBe(agentPid);
    // Only the agent and at most its own transient `sleep` share the group.
    // `ps` lists the members, so this holds where `/proc` is unavailable.
    const members = spawnSync("ps", ["-eo", "pid=,pgid=,ppid="], { encoding: "utf8" }).stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([, group]) => group === agentPid);
    expect(members.map(([pid]) => pid)).toContain(agentPid);
    for (const [pid, , ppid] of members) {
      if (pid !== agentPid) expect(ppid).toBe(agentPid);
    }
  }, 20_000);

  it("reports a codex agent killed during the stop as 137, not a graceful 143", async () => {
    const { root, child, exited } = setup([
      `trap 'sleep 0.1; kill -9 $$' TERM`,
      publishPid,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry, backend: "codex" });
    await waitForPid(path.join(root, "agent.pid"));

    child.kill("SIGTERM");

    expect(await exited).toEqual({ code: 137, signal: null });
    if (telemetry) expect(emittedStatus(root)).toBe("137");
  }, 20_000);

  it("keeps the codex agent's own exit status after a stop", async () => {
    const { root, child, exited } = setup([
      `trap 'exit 42' TERM`,
      publishPid,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry, backend: "codex" });
    await waitForPid(path.join(root, "agent.pid"));

    child.kill("SIGTERM");

    expect(await exited).toEqual({ code: 42, signal: null });
  }, 20_000);

  it("delivers a stop that arrives before the codex process group exists", async () => {
    const { root, child, exited } = setup([
      publishPid,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { telemetry, backend: "codex", setsidDelay: 0.5 });
    await waitForFile(path.join(root, "setsid.waiting"));

    child.kill("SIGTERM");
    const result = await Promise.race([
      exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 8_000)),
    ]);

    // Codex may or may not have started when the retried stop lands; either
    // way the stop takes effect and nothing survives.
    expect(result).toEqual({ code: 143, signal: null });
    expect(runPids(root)).toEqual([]);
  }, 20_000);
});

describe.skipIf(!hasSetsid || !fs.existsSync("/proc/self/environ"))("signal test cleanup", () => {
  it.each([
    { label: "ASCII", prefix: "march-spawn-signal-" },
    { label: "non-ASCII", prefix: "march-spawn-signal-é-" },
  ])("reaps an agent that never publishes its pid ($label root)", async ({ prefix }) => {
    const { root, run } = setup([
      `echo started > "$MARCH_TEST_ROOT/agent.started"`,
      `while :; do sleep 0.05; done`,
    ].join("\n"), { prefix });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(path.join(root, "agent.started"))) {
      if (Date.now() >= deadline) throw new Error("agent did not start");
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(readPid(path.join(root, "agent.pid"))).toBeUndefined();
    const before = runPids(root);
    expect(before.length).toBeGreaterThan(1);

    await reap(run);

    for (const pid of before) expect(await goneWithin(pid)).toBe(true);
    expect(runPids(root)).toEqual([]);
  }, 20_000);
});
