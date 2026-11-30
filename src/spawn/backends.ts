import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NO_COMMIT_LINE } from "../hatchery/launch-failure.js";
import { WORKER_RESULT_DIR } from "./worker-result.js";

/**
 * In-container working directory declared by the generated spawn Dockerfile.
 * Backend entrypoints use this rather than relying on the image default.
 */
export const CONTAINER_WORKDIR = "/march/workspace";

/**
 * Sentinel prefix the deterministic spawn wrapper prints on a single stdout
 * line, followed by the base64-encoded `git diff <base>..HEAD`. Printed last
 * (after the agent exits) so it is contiguous and immune to any diff content —
 * no marker collision. `extractPatchFromSpawnOutput` decodes this instead of
 * scraping the agent's free-text message (which truncated on large patches and
 * produced the "corrupt patch" failure this scaffold removes).
 */
export const PATCH_SENTINEL = "__MARCH_PATCH_B64__";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap a backend's *agent command* in the deterministic git scaffold so the
 * worker produces its patch from a real container-local git repo rather than
 * hand-rendering a diff as text. The snapshot ships a flat file tree with no
 * `.git`, so the wrapper creates one, captures a base commit, runs the agent
 * (which now makes the change AND commits it), and emits the diff:
 *
 *   1. `git init` + a fixed identity, then commit the snapshot as the base.
 *   2. run the agent command in its own process group, forwarding SIGTERM/
 *      SIGINT to it (graceful stop); preserve its exit code.
 *   3. if the agent failed (non-zero), exit with its code — no patch.
 *   4. if `HEAD == base` but the tree is dirty, capture the uncommitted work so
 *      nothing is lost; if `HEAD == base` and the tree is clean, fail clearly
 *      (a real no-op): print the `NO_COMMIT_LINE` on stdout and exit 3. If
 *      that capture commit failed and the changes are still there, exit 4
 *      without the line: the worker failed, it did not decline.
 *   5. print `__MARCH_PATCH_B64__:<base64 of git diff base..HEAD>` last.
 *
 * Both outcomes (4's no-op line, 5's sentinel) are reported on STDOUT, each on
 * its own line. Stdout is the only stream Hatchery reads back from the
 * container; stderr is for a person running `docker logs`.
 *
 * `.gitignore` ships as a tracked file, so `git add -A` already excludes
 * `node_modules/`, `dist/`, etc. Both backends compose through this so the
 * scaffold lives in exactly one place.
 */
function composeGitScaffoldedEntrypoint(
  agentCommand: string,
  options: { readonly prelude?: string } = {},
): readonly string[] {
  // No stop may be swallowed between setsid and the agent starting, so the
  // agent is always exec'd: it keeps the setsid pid and leads its group. A
  // stop before the exec ends the inner shell (default handling) and one
  // after reaches the agent, whose own status is what the wait sees. A
  // prelude (e.g. a credential copy) is chained with `&&` ahead of the exec;
  // a stop during it kills the prelude command and the inner shell alike.
  //
  // The inner shell must NOT trap TERM. A child forked by a trapping dash
  // still carries the shell's catching handler until it resets its traps on
  // the way to exec; a group-wide TERM landing in that window is recorded in
  // a shell flag the exec then discards, so the agent starts having never
  // seen the stop while the shell defers its own trap until the agent exits
  // — a stop that hangs until the hard kill.
  const agentScript = options.prelude === undefined
    ? `exec ${agentCommand}`
    : `${options.prelude} && exec ${agentCommand}`;
  const script = [
    `cd ${CONTAINER_WORKDIR}`,
    `git init -q`,
    `git config user.email "spawn@march.local"`,
    `git config user.name "March Spawn"`,
    `git add -A`,
    `git commit -q -m spawn-base --allow-empty >/dev/null 2>&1 || true`,
    `__march_base=$(git rev-parse HEAD)`,
    // The container's main process is this `sh`, which does not pass signals
    // on to its children. Run the agent in its own session/process group and
    // forward SIGTERM/SIGINT to that whole group so Brood's graceful stop
    // (`docker kill --signal SIGTERM`) reaches the agent. `kill -s TERM -- -PGID`
    // is the form dash (the bookworm image `sh`) accepts.
    `__march_agent=`,
    `__march_term=`,
    `__march_sigs=0`,
    `# The group exists only once setsid has run, so a stop that arrives earlier`,
    `# is retried (up to ~5s) until the group can be signaled or the pid is gone.`,
    `__march_stop_agent() { __march_try=0; while ! kill -s TERM -- "-$__march_agent" 2>/dev/null; do __march_try=$((__march_try + 1)); if [ "$__march_try" -ge 100 ] || ! kill -0 "$__march_agent" 2>/dev/null; then return 0; fi; sleep 0.05; done; }`,
    `trap '__march_term=1; __march_sigs=$((__march_sigs + 1)); [ -n "$__march_agent" ] && __march_stop_agent' TERM INT`,
    `setsid sh -c ${shellQuote(agentScript)} &`,
    `__march_agent=$!`,
    `if [ -n "$__march_term" ]; then __march_stop_agent; fi`,
    `# A trapped signal interrupts wait with 128+n, so a wait during which the`,
    `# trap ran and that returned >128 is retried. dash keeps a reaped child's`,
    `# status retrievable; 127 on a retry means the earlier status was final.`,
    `__march_rc=; while :; do __march_seen=$__march_sigs; __march_next=0; wait "$__march_agent" || __march_next=$?; if [ "$__march_next" -eq 127 ] && [ -n "$__march_rc" ]; then break; fi; __march_rc=$__march_next; if [ "$__march_seen" = "$__march_sigs" ] || [ "$__march_rc" -le 128 ]; then break; fi; done`,
    `trap - TERM INT`,
    `__march_result=${shellQuote(WORKER_RESULT_DIR)}`,
    `rm -rf -- "$__march_result" && mkdir -- "$__march_result" || exit 1`,
    `__march_write_result() {`,
    `  printf '{"schemaVersion":1,"outcome":"%s","agentExitCode":%s,"stoppedBySignal":%s,"scaffoldBaseCommit":"%s","scaffoldHeadCommit":"%s"%s}\\n' "$1" "$__march_rc" "$__march_stopped" "$__march_base" "$__march_head" "\${2:-}" > "$__march_result/.result.tmp" && mv -T -- "$__march_result/.result.tmp" "$__march_result/result.json"`,
    `}`,
    `__march_stopped=false; if [ -n "$__march_term" ]; then __march_stopped=true; fi`,
    `if [ "$__march_stopped" = true ] || [ "$__march_rc" -ne 0 ]; then`,
    `  __march_head=$(git rev-parse --verify HEAD) || __march_head=$__march_base`,
    `  __march_write_result agent_failed`,
    `  if [ "$__march_rc" -eq 0 ]; then exit 143; fi`,
    `  exit "$__march_rc"`,
    `fi`,
    `# Capture any edits the agent left uncommitted — even if it ALSO made a`,
    `# commit (e.g. it committed the main change, then ticked a tasks.md box or`,
    `# ran a formatter without amending). Running this unconditionally keeps`,
    `# those trailing edits in the diff instead of silently dropping them.`,
    `if [ -n "$(git status --porcelain)" ]; then`,
    `  git add -A && git commit -q -m "spawn: capture uncommitted changes"`,
    `fi`,
    `__march_head=$(git rev-parse HEAD)`,
    `if [ "$__march_head" = "$__march_base" ]; then`,
    `  if __march_dirty=$(git status --porcelain) && [ -z "$__march_dirty" ]; then`,
    `    printf '\\n%s\\n' ${shellQuote(NO_COMMIT_LINE)}`,
    `    __march_write_result no_changes`,
    `    exit 3`,
    `  fi`,
    `  printf '\\n%s\\n' 'march-spawn: worker left changes that could not be committed'`,
    `  __march_write_result uncommitted_changes`,
    `  exit 4`,
    `fi`,
    `__march_diff="$__march_result/.diff.tmp"`,
    `git diff "$__march_base".."$__march_head" > "$__march_diff" || exit 1`,
    `__march_bytes=$(wc -c < "$__march_diff") || exit 1`,
    `__march_hash=$(sha256sum < "$__march_diff") || exit 1`,
    `__march_patch=$(base64 -w0 < "$__march_diff") || exit 1`,
    `rm -- "$__march_diff" || exit 1`,
    `__march_patch_metadata=$(printf ',"patch":{"byteLength":%s,"sha256":"%s"}' "$__march_bytes" "\${__march_hash%% *}")`,
    `# Lead with a newline so the sentinel always starts its own line even when`,
    `# the agent's final stdout did not end in one (otherwise the '^...' anchor`,
    `# in extractPatchFromSpawnOutput would miss it).`,
    `printf '\\n%s:%s\\n' '${PATCH_SENTINEL}' "$__march_patch"`,
    `__march_write_result patch_produced "$__march_patch_metadata"`,
  ].join("\n");
  return ["sh", "-c", script];
}

export interface BackendCredentialMount {
  readonly name: string;
  readonly hostPath: string;
  readonly containerPath: string;
  readonly readOnly: boolean;
  readonly env: Readonly<Record<string, string>>;
}

export interface BackendCredentialMountSpec {
  readonly name: string;
  readonly containerPath: string;
  readonly readOnly: boolean;
  readonly resolveHostPath: (env: NodeJS.ProcessEnv) => string;
  readonly env: Readonly<Record<string, string>>;
}

export interface SpawnBackend {
  readonly name: string;
  readonly baseImage: string;
  readonly requiredEnvVars: readonly string[];
  readonly credentialMounts: readonly BackendCredentialMountSpec[];
  buildEntrypoint(promptFilePath: string): readonly string[];
  readonly allowedEgressHosts: readonly string[];
}

export const claudeCodeBackend: SpawnBackend = {
  name: "claude-code",
  baseImage: "march-spawn-claude:latest",
  requiredEnvVars: ["ANTHROPIC_API_KEY"],
  credentialMounts: [],
  buildEntrypoint(promptFilePath: string): readonly string[] {
    return composeGitScaffoldedEntrypoint(
      `claude -p "$(cat ${promptFilePath})" --output-format json --dangerously-skip-permissions --bare --no-session-persistence`,
    );
  },
  allowedEgressHosts: ["api.anthropic.com"],
};

export const codexBackend: SpawnBackend = {
  name: "codex",
  baseImage: "march-spawn-codex:latest",
  requiredEnvVars: [],
  credentialMounts: [
    {
      name: "Codex credential directory",
      containerPath: "/march/codex-auth",
      readOnly: true,
      resolveHostPath(env: NodeJS.ProcessEnv): string {
        return env.CODEX_HOME && env.CODEX_HOME.length > 0
          ? env.CODEX_HOME
          : path.join(env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir(), ".codex");
      },
      env: {
        CODEX_HOME: "/march/codex-home",
      },
    },
  ],
  buildEntrypoint(promptFilePath: string): readonly string[] {
    // The credential-mount copy runs as a prelude; codex itself is exec'd.
    // `--skip-git-repo-check` is now harmless (the scaffold creates a real
    // repo) but left in so the codex command is unchanged.
    return composeGitScaffoldedEntrypoint(
      `codex exec --json --ephemeral --ignore-rules --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --cd ${CONTAINER_WORKDIR} - < ${promptFilePath}`,
      { prelude: `cp -R /march/codex-auth/. /march/codex-home/ && chmod -R u+rwX /march/codex-home` },
    );
  },
  allowedEgressHosts: ["chatgpt.com"],
};

const BACKENDS: Readonly<Record<string, SpawnBackend>> = {
  [claudeCodeBackend.name]: claudeCodeBackend,
  [codexBackend.name]: codexBackend,
};

export const defaultBackendName = claudeCodeBackend.name;

/**
 * The backend the legate puts on every dispatch it sends to Hatchery. It is a
 * constant, not a per-profile setting, so Hatchery's `/readyz` treats this
 * backend as the one that must be able to start (no image or credential means
 * no dispatch can start: `down`). Other backends are reachable only from an
 * operator's `march hatchery spawn --backend`, and are reported per backend.
 */
export const LEGATE_DISPATCH_BACKEND = codexBackend.name;

export function listBackends(): readonly string[] {
  return Object.keys(BACKENDS);
}

export function getBackend(name: string): SpawnBackend | undefined {
  return BACKENDS[name];
}

export type BackendSelectionSource = "default" | "flag" | "env";

export interface ResolveBackendSelectionInput {
  readonly flagValue?: string;
  readonly envValue?: string;
}

export interface ResolveBackendSelectionResult {
  readonly requestedName: string;
  readonly source: BackendSelectionSource;
  readonly backend?: SpawnBackend;
}

export function resolveBackendSelection(
  input: ResolveBackendSelectionInput,
): ResolveBackendSelectionResult {
  const flagValue = input.flagValue?.trim();
  if (flagValue) {
    return {
      requestedName: flagValue,
      source: "flag",
      backend: getBackend(flagValue),
    };
  }

  const envValue = input.envValue?.trim();
  if (envValue) {
    return {
      requestedName: envValue,
      source: "env",
      backend: getBackend(envValue),
    };
  }

  return {
    requestedName: defaultBackendName,
    source: "default",
    backend: getBackend(defaultBackendName),
  };
}

export function resolveCredentialMounts(
  backend: SpawnBackend,
  env: NodeJS.ProcessEnv = process.env,
): readonly BackendCredentialMount[] {
  return backend.credentialMounts.map((mount) => ({
    name: mount.name,
    hostPath: mount.resolveHostPath(env),
    containerPath: mount.containerPath,
    readOnly: mount.readOnly,
    env: mount.env,
  }));
}

export function missingRequiredEnvVars(
  backend: SpawnBackend,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  return backend.requiredEnvVars.filter((envVar) => !env[envVar]);
}

export function missingCredentialMounts(
  backend: SpawnBackend,
  env: NodeJS.ProcessEnv = process.env,
): readonly BackendCredentialMount[] {
  return resolveCredentialMounts(backend, env).filter(
    (mount) => !isReadableDirectory(mount.hostPath),
  );
}

export function formatMissingBackendAuthError(
  backend: SpawnBackend,
  missingEnvVars: readonly string[],
  missingMounts: readonly BackendCredentialMount[],
): string {
  const requirements = [
    ...backend.requiredEnvVars,
    ...backend.credentialMounts.map((mount) => mount.name),
  ];
  const missing = [
    ...missingEnvVars,
    ...missingMounts.map((mount) => mount.name),
  ];
  const remedy =
    missingEnvVars.length > 0 && missingMounts.length > 0
      ? "Set the variable(s), make the credential mount(s) readable, and re-run."
      : missingMounts.length > 0
        ? "Make the credential mount(s) readable and re-run."
        : "Set the variable(s) and re-run.";

  return `Backend "${backend.name}" requires ${requirements.join(", ")}: missing ${missing.join(", ")}. ${remedy}`;
}

function isReadableDirectory(hostPath: string): boolean {
  try {
    const stat = fs.statSync(hostPath);
    if (!stat.isDirectory()) return false;
    fs.accessSync(hostPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
