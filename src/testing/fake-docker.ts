import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnBackend } from "../spawn/backends.js";
import {
  copyPromptToContainer,
  createSpawnContainer,
  readSpawnContainerLogs,
  startSpawnContainer,
  waitForSpawnContainer,
} from "../spawn/container-launch.js";

/**
 * Test shim: a `docker` executable that RUNS a container's entrypoint, so a
 * test can drive the production launch + capture code (`createSpawnContainer`
 * … `waitForSpawnContainer`, `readSpawnContainerLogs`) with the real
 * `execFileSync` and the real spawn scaffold instead of a canned log string.
 *
 * The one Docker behavior it models is the one a canned string hides: a
 * non-TTY container's stdout and stderr are recorded as SEPARATE streams, and
 * `docker logs` replays each on its own descriptor. Whatever the entrypoint
 * writes to stderr is therefore absent from a stdout-only read, exactly as in
 * production.
 *
 * Supported: `create` (keeps the trailing `sh -c <script>`), `cp` (into the
 * fake filesystem), `start` (runs the entrypoint to completion), `wait`,
 * `logs`, and `rm`. In-container `/march/...` paths are remapped under
 * {@link FakeDocker.root}. Anything else exits 64.
 */
export interface FakeDocker {
  /** Holds the fake container filesystem (`march/`), the fakes (`bin/`), and the run state. */
  readonly root: string;
  /** The snapshot workspace the entrypoint runs in (`/march/workspace` in a real container). */
  readonly workspace: string;
  /** Apply to `process.env` for the code under test: the fakes lead `PATH`, and git ignores host config. */
  readonly env: Readonly<Record<string, string>>;
  cleanup(): void;
}

export interface FakeDockerInput {
  /** The agent CLI the backend's entrypoint invokes, and the shell body it runs. */
  readonly agent: { readonly name: "codex" | "claude"; readonly script: string };
  /** Optional shell body after the entrypoint stops, for tampering fixtures. */
  readonly afterStop?: string;
}

/** The scaffold needs `setsid`, `git`, and `sha256sum`; skip where one is missing. */
export const canRunSpawnScaffold =
  spawnSync("sh", ["-c", "command -v setsid && command -v git && command -v sha256sum"]).status === 0;

function fakeDockerScript(root: string, afterStop = ""): string {
  return `#!/bin/sh
set -eu
root='${root}'
cmd="\${1:-}"
[ "$#" -gt 0 ] && shift
case "$cmd" in
  create)
    # docker create [flags] <image> sh -c <script>: the script is the last argument.
    for arg in "$@"; do script="$arg"; done
    printf '%s\\n' "$script" | sed "s|/march/|$root/march/|g" > "$root/entrypoint.sh"
    echo fake-container
    ;;
  cp)
    if [ "$2" = - ]; then
      test -f "$root/waited"
      source="$root\${1#*:}"
      if [ ! -e "$source" ] && [ ! -L "$source" ]; then
        echo "Error response from daemon: Could not find the file \${1#*:} in container \${1%%:*}" >&2
        exit 1
      fi
      exec tar --format=ustar -C "$(dirname "$source")" -cf - -- "$(basename "$source")"
    fi
    cp "$1" "$root\${2#*:}"
    ;;
  start)
    # Stdout and stderr are recorded apart, as the daemon does for a non-TTY container.
    rc=0
    sh "$root/entrypoint.sh" > "$root/stdout" 2> "$root/stderr" || rc=$?
    echo "$rc" > "$root/exit-code"
    ${afterStop}
    ;;
  wait)
    touch "$root/waited"
    cat "$root/exit-code"
    ;;
  logs)
    # Each recorded stream is replayed on its own descriptor.
    cat "$root/stdout"
    cat "$root/stderr" >&2
    ;;
  rm)
    ;;
  *)
    echo "fake docker: unsupported command: $cmd" >&2
    exit 64
    ;;
esac
`;
}

export function installFakeDocker(input: FakeDockerInput): FakeDocker {
  // The path is spliced into shell and sed text, so keep to a plain temp dir.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "march-fake-docker-")));
  if (/['|&\\\s]/.test(root)) {
    fs.rmSync(root, { recursive: true, force: true });
    throw new Error(`fake docker needs a temp dir without quotes, spaces, or sed metacharacters: ${root}`);
  }
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "march", "workspace");
  for (const dir of [bin, workspace, path.join(root, "march", "codex-auth"), path.join(root, "march", "codex-home")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // The snapshot ships a flat file tree with no `.git`; the scaffold creates one.
  fs.writeFileSync(path.join(workspace, "README.md"), "snapshot\n");
  fs.writeFileSync(path.join(bin, "docker"), fakeDockerScript(root, input.afterStop), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, input.agent.name), `#!/bin/sh\n${input.agent.script}\n`, { mode: 0o755 });
  return {
    root,
    workspace,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Run one worker to completion and read it back the way Hatchery does: the
 * backend's real entrypoint in the fake container, then the production
 * create → copy prompt → start → wait → read-logs calls in that order. Returns
 * the two inputs Hatchery classifies a worker exit from.
 */
export function captureSpawnRun(input: {
  readonly backend: SpawnBackend;
  /** Shell body of the agent CLI the backend invokes. */
  readonly agentScript: string;
  readonly prompt?: string;
}): { readonly exitCode: number; readonly logs: string } {
  const name = input.backend.name === "codex" ? "codex" : "claude";
  const docker = installFakeDocker({ agent: { name, script: input.agentScript } });
  const saved = Object.keys(docker.env).map((key) => [key, process.env[key]] as const);
  try {
    // Every call below is synchronous, so the swapped environment cannot leak.
    Object.assign(process.env, docker.env);
    const containerId = createSpawnContainer({ spawnId: "20261129-10d3b8", backend: input.backend });
    copyPromptToContainer(containerId, input.prompt ?? "forge slice 1");
    startSpawnContainer(containerId);
    const { exitCode } = waitForSpawnContainer(containerId);
    return { exitCode, logs: readSpawnContainerLogs(containerId) };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    docker.cleanup();
  }
}
