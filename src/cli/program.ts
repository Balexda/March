import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { Command, CommanderError, Option } from "commander";
import { ERROR, SUCCESS, USAGE_ERROR } from "../shared/exit-codes.js";
import {
  checkSpawnDependencies,
  isFinderAvailable,
  isOnPath,
} from "../shared/deps.js";
import {
  copyOtelEmitterToContainer,
  copyPromptToContainer,
  createSpawnContainer,
  launchSpawnContainer,
  LaunchError,
  readSpawnContainerLogs,
  removeSpawnContainer,
  startSpawnContainer,
  waitForSpawnContainer,
} from "../spawn/container-launch.js";
import {
  checkBridgeRequirements,
  initLegate,
  LegateError,
  type LegateInitResult,
} from "../legate/init.js";
import type { MergePolicy, MergeRequirements } from "../herald/profiles/merge-policy.js";
import { editVerbPolicy, showMergePolicy, type VerbPolicyEdits } from "./merge-policy.js";
import { DEFAULT_MANAGER_GROUP } from "../hatchery/spawn-handoff.js";
import { DEFAULT_LOOP_PORT, runLoop } from "../legate/loop/index.js";
import { legatePost, legateServiceBase, resolveOperator } from "./legate-client.js";
import {
  getParked,
  HatcheryClientError,
  resolveHatcheryUrl,
  runCanaryViaService,
  runSpawnViaService,
} from "../hatchery/service/client.js";
import { formatParkedListing } from "./hatchery-parked.js";
import { canaryRunPassed, formatCanaryRun, upgradeCanaryStep } from "./hatchery-canary.js";
import { PARKED_WORKTREE_STATES, type ParkedWorktreeState } from "../hatchery/parked.js";
import { runCastraServer } from "../castra/serve.js";
import { CASTRA_TOKEN_ENV } from "../castra/config.js";
import { CastraValidationError } from "../castra/types.js";
import { runTesseraServer } from "../tessera/serve.js";
import { runTesseraToken, writeTesseraTokenUsageError } from "../tessera/token-cli.js";
import { runTesseraGitCredential } from "../tessera/git-credential.js";
import { runStewardReportPublished, runStewardReportReview } from "../herald/steward-report-cli.js";
import { TesseraConfigError } from "../tessera/config.js";
import { runStatioServer } from "../statio/serve.js";
import { STATIO_TOKEN_ENV } from "../statio/config.js";
import { StatioValidationError } from "../statio/types.js";
import { initMarch, isMarchInstalled, InitError } from "../bootstrap/init.js";
import { stackDown } from "../stack/down.js";
import { stackUp, stackUpFailed } from "../stack/up.js";
import { formatUpgradeWait, stackUpgrade, upgradeSucceeded, UPGRADE_WAIT_TIMEOUT_MS } from "../stack/upgrade.js";
import { MARCH_SERVICES } from "../stack/services.js";
import { runLogs, LOG_SERVICES } from "../logs/logs.js";
import { createBuildContext, SnapshotError } from "../spawn/snapshot.js";
import {
  listBackends,
  formatMissingBackendAuthError,
  getBackend,
  missingCredentialMounts,
  missingRequiredEnvVars,
  resolveBackendSelection,
  type BackendSelectionSource,
} from "../spawn/backends.js";
import {
  buildSpawnImage,
  BuildError,
  removeSpawnImage,
  writeSpawnDockerfile,
} from "../spawn/snapshot-build.js";
import {
  markSpawnRecordFailed,
  markSpawnRecordRunning,
  markSpawnRecordStopped,
  removeSpawnRecord,
  SpawnRecordError,
  spawnOutputPath,
  updateSpawnRecordImageId,
  updateSpawnRecordPrompt,
  writeInitialSpawnRecord,
} from "../brood/spawn-record.js";
import { updateMarch, UpdateError } from "../bootstrap/update.js";
import { CLI_VERSION } from "../shared/version.js";
import {
  generateQuarantineIndex,
  parkQuarantinedTest,
  QuarantineError,
} from "../testing/quarantine.js";
import { startDispatchSpan } from "../observability/spawn-trace.js";
import { recordSpawnRun } from "../observability/spawn-metrics.js";
import { buildSpawnOtelContext } from "../observability/in-spawn-emitter.js";
import { initOtel } from "../observability/otel.js";
import {
  createSpawnWorktree,
  removeSpawnWorktree,
  SpawnWorktree,
  WorktreeError,
} from "../brood/worktree.js";

/**
 * Prompts the user for a yes/no confirmation on the given question.
 * Returns true if the user confirms (answers 'y' or 'yes'), false otherwise.
 */
function confirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes");
    });
  });
}

const program = new Command();

program
  .name("march")
  .version(CLI_VERSION)
  .option("--yes", "Skip confirmation prompts")
  .exitOverride()
  .addHelpCommand(false)
  .configureOutput({
    // Suppress Commander's own error output (e.g. "error: unknown command
    // 'foo'") because the !commandHandled fallthrough block handles
    // unrecognised-command messaging explicitly via process.stderr.write.
    writeErr: () => {},
  });

// Tracks whether a registered command handled the invocation. Required because
// process.exitCode (unlike process.exit()) does not terminate immediately, so
// the usage-output fallthrough block must be gated explicitly.
let commandHandled = false;

function backendSourceLabel(source: BackendSelectionSource): string {
  if (source === "flag") return "--backend flag";
  if (source === "env") return "MARCH_BACKEND env var";
  return "default backend";
}

function resolveHatcheryBackendSelection(input: {
  readonly flagValue?: string;
  readonly envValue?: string;
}): {
  readonly requestedName: string;
  readonly source: BackendSelectionSource;
  readonly backend?: ReturnType<typeof getBackend>;
} {
  const flagValue = input.flagValue?.trim();
  if (flagValue) {
    return { requestedName: flagValue, source: "flag", backend: getBackend(flagValue) };
  }

  const envValue = input.envValue?.trim();
  if (envValue) {
    return { requestedName: envValue, source: "env", backend: getBackend(envValue) };
  }

  return {
    requestedName: "codex",
    source: "default",
    backend: getBackend("codex"),
  };
}

/**
 * Shared profile-onboarding flow behind both `march init <profile>` and the
 * deprecated `march legate init`. Resolves the repo root (an explicit `repoArg`
 * when given, else the cwd's git toplevel), runs the agent-deck / docker / bridge
 * pre-flight, then renders the legate conductor template.
 *
 * What happens next depends on the skip flags, mirroring `initLegate`'s gating:
 * with the defaults it also runs `agent-deck conductor setup`, registers the
 * profile with Herald, and ensures the shared legate service; `--no-setup`
 * renders the template only (no conductor, no registration); `--no-loop` sets up
 * the conductor but skips the loop deployment **and** the Herald registration /
 * service-ensure step. Writes user-facing output and sets `process.exitCode`;
 * never throws for the expected failure modes.
 *
 * Returns the {@link LegateInitResult} on success (so the caller can inspect
 * whether registration actually happened), or `null` when an expected pre-flight
 * or setup failure short-circuited the flow (with `process.exitCode` already set).
 *
 * `invokedAs` is the command the operator typed, so pre-flight errors point them
 * back at the right command.
 */
async function runLegateOnboarding(input: {
  repoArg?: string;
  profile?: string;
  conductorName?: string;
  description?: string;
  workerGroup?: string;
  model?: string;
  effort?: string;
  toolchain?: string;
  priority?: number;
  heartbeatInterval?: string;
  setup?: boolean;
  processor?: boolean;
  loop?: boolean;
  bridgeCheck?: boolean;
  invokedAs: string;
}): Promise<LegateInitResult | null> {
  const loopDisabled = input.loop === false || input.processor === false;

  // 1. Resolve the repo root. Legate is per-repo, so this is mandatory. Three
  //    distinct failures need distinct messages — pointing the user at "run
  //    from inside a git repo" when `git` itself isn't installed sends them in
  //    the wrong direction. An explicit --repo is canonicalised through the
  //    same `git rev-parse` so it is validated as a real checkout too.
  if (!isFinderAvailable()) {
    process.stderr.write(
      "Cannot verify git is installed: path-search utility unavailable.\n",
    );
    process.exitCode = ERROR;
    return null;
  }
  if (!isOnPath("git")) {
    process.stderr.write(
      "git not found on PATH — required to detect the repository root.\n",
    );
    process.exitCode = ERROR;
    return null;
  }
  const repoCwd = input.repoArg ? input.repoArg : process.cwd();
  let repoRoot: string;
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: repoCwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const stderr = ((err as { stderr?: Buffer | string }).stderr ?? "")
      .toString()
      .trim();
    if (stderr.includes("not a git repository")) {
      process.stderr.write(
        input.repoArg
          ? `--repo "${input.repoArg}" is not inside a git repository.\n`
          : `Run \`${input.invokedAs}\` from inside a git repository (or pass --repo <path>).\n`,
      );
    } else {
      process.stderr.write(
        `Failed to detect the repository root: ${stderr || (err as Error).message}\n`,
      );
    }
    process.exitCode = ERROR;
    return null;
  }

  // 2. Verify agent-deck is on PATH when we'll actually invoke it.
  const willRunSetup = input.setup !== false;
  // The deterministic loop runs as a Hatchery-managed container — the only loop
  // runtime — so Docker is required whenever setup will launch it.
  const willLaunchLoopContainer = willRunSetup && !loopDisabled;
  if (willLaunchLoopContainer) {
    if (!isFinderAvailable()) {
      process.stderr.write(
        "Cannot verify Docker is installed: path-search utility unavailable.\n",
      );
      process.exitCode = ERROR;
      return null;
    }
    if (!isOnPath("docker")) {
      process.stderr.write(
        "Docker not found on PATH — required to launch the Legate loop service container (pass --no-loop or --no-setup to skip).\n",
      );
      process.exitCode = ERROR;
      return null;
    }
  }
  if (willRunSetup) {
    if (!isFinderAvailable()) {
      process.stderr.write(
        "Cannot verify agent-deck is installed: path-search utility unavailable.\n",
      );
      process.exitCode = ERROR;
      return null;
    }
    if (!isOnPath("agent-deck")) {
      process.stderr.write(
        "agent-deck not found on PATH — install it from https://github.com/asheshgoplani/agent-deck or pass --no-setup to render the template only.\n",
      );
      process.exitCode = ERROR;
      return null;
    }

    // 3. Bridge pre-flight: confirm python3 is recent enough to actually run
    //    agent-deck's conductor bridge daemon. Skipped under --no-bridge-check.
    if (input.bridgeCheck !== false) {
      const check = checkBridgeRequirements();
      if (!check.ok) {
        process.stderr.write(check.message + "\n");
        process.exitCode = ERROR;
        return null;
      }
    }
  }

  // 4. Render template + (optionally) run agent-deck conductor setup + register.
  try {
    const result = await initLegate({
      repoPath: repoRoot,
      profile: input.profile,
      conductorName: input.conductorName,
      description: input.description,
      workerGroup: input.workerGroup,
      model: input.model,
      effort: input.effort,
      toolchain: input.toolchain,
      priority: input.priority,
      heartbeatInterval: input.heartbeatInterval,
      runSetup: willRunSetup,
      loop: !loopDisabled,
      processor: !loopDisabled,
    });
    console.log(result.summary);
    process.exitCode = SUCCESS;
    return result;
  } catch (err) {
    if (err instanceof LegateError) {
      console.error(err.message);
      process.exitCode = ERROR;
      return null;
    }
    throw err;
  }
}

/**
 * Parse the shared `--toolchain` / `--priority` onboarding flags, validating
 * each. Returns the parsed values, or `null` after writing an error + setting
 * `process.exitCode` when a value is invalid.
 */
async function parseToolchainAndPriority(opts: {
  toolchain?: string;
  priority?: string;
}): Promise<{ toolchain?: string; priority?: number } | null> {
  const { isToolchainSelection, TOOLCHAIN_SELECTIONS } = await import(
    "../spawn/toolchain.js"
  );
  const toolchain = opts.toolchain?.trim();
  if (toolchain !== undefined && !isToolchainSelection(toolchain)) {
    process.stderr.write(
      `Invalid --toolchain "${opts.toolchain}": expected one of ${TOOLCHAIN_SELECTIONS.join(", ")}.\n`,
    );
    process.exitCode = USAGE_ERROR;
    return null;
  }
  let priority: number | undefined;
  if (opts.priority !== undefined) {
    const n = Number(opts.priority.trim());
    if (!Number.isInteger(n) || n < 0) {
      process.stderr.write(
        `Invalid --priority "${opts.priority}": expected a non-negative integer (0 = highest).\n`,
      );
      process.exitCode = USAGE_ERROR;
      return null;
    }
    priority = n;
  }
  return { toolchain, priority };
}

/**
 * Poll Herald's profile registry until it answers, or the deadline passes.
 * `march up`/`stackUp` only runs `docker compose up -d` (no `--wait`), so the
 * containers may be created but not yet serving when onboarding's best-effort
 * `POST /profiles` fires — which would otherwise let `march init` print success
 * without having registered the profile. A bounded readiness gate closes that
 * cold-start race; registration itself stays the authority on the final outcome.
 *
 * Returns true once `GET /profiles` succeeds, false on timeout.
 */
async function waitForHeraldReady(
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 1_000;
  const { ProfileClient } = await import("../herald/profiles/client.js");
  const client = new ProfileClient();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await client.list();
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

type BootstrapOutcome = "already" | "bootstrapped" | "failed";

/**
 * First-run global bootstrap for `march init`. When the CLI installation is not
 * yet bootstrapped on this host (no valid manifest), runs the one-time install
 * (writes `~/.march/march-manifest.json`, deploys base skills) before any
 * profile onboarding — so a fresh `npm i -g` only ever needs `march init`.
 * Idempotent: a no-op once installed. `initMarch` refuses to run over an
 * existing install, which is why this is gated on {@link isMarchInstalled}.
 *
 * On a bootstrap failure it writes the error and sets `process.exitCode`;
 * the caller short-circuits on `"failed"`.
 */
async function ensureCliBootstrapped(): Promise<BootstrapOutcome> {
  if (await isMarchInstalled()) return "already";
  try {
    const { summary, warnings } = await initMarch();
    console.log(summary);
    for (const warning of warnings) {
      process.stderr.write(warning + "\n");
    }
    return "bootstrapped";
  } catch (err) {
    if (err instanceof InitError) {
      console.error(err.message);
      process.exitCode = ERROR;
      return "failed";
    }
    throw err;
  }
}

// `march init [profile] --repo <path>` — the single entry point for standing up
// March. On first run it bootstraps the CLI installation itself (manifest + base
// skills); with a `<profile>` it then onboards that profile: ensures the full
// service stack is up (idempotent, the `march up` path), renders/sets up the
// profile's legate conductor, registers it with Herald, and ensures the shared
// legate service. Run with no profile to do just the first-run bootstrap.
// Supersedes the split `march legate init` + `march profile register`.
program
  .command("init [profile]")
  .description("Initialize March (first run) and, given a profile, onboard the repo with Herald")
  .option("--repo <path>", "Path to the repo checkout to onboard (default: current git repo)")
  .option("-g, --worker-group <group>", "Group for worker sessions (default: legate-workers)")
  .option(
    "-m, --model <model>",
    "Claude model alias or full ID for the Legate agent session (default: opus).",
  )
  .option(
    "--effort <level>",
    "Claude Code --effort level for the conductor session: low | medium | high | xhigh | max (default: medium).",
  )
  .option(
    "--toolchain <toolchain>",
    "Worker toolchain for this profile's spawns: auto (default) | node | jvm",
  )
  .option(
    "--priority <n>",
    "Dispatch priority (lower wins; 0 = highest / P0). Omit to leave unset.",
  )
  .option("-n, --conductor <name>", "Legate agent conductor name (default: <repo-slug>-legate-agent)")
  .option("-d, --description <description>", "Legate agent conductor description")
  .option(
    "-i, --heartbeat-interval <interval>",
    "Cadence at which the conductor's systemd heartbeat timer fires (e.g. 5min, 300s, 1h). Default: 5min.",
  )
  .option("--no-setup", "Render the template only; skip `agent-deck conductor setup`")
  .option("--no-loop", "Skip deploying the paired deterministic Legate loop service container")
  .option(
    "--no-bridge-check",
    "Skip the Python 3.9+ pre-flight check for the agent-deck conductor bridge daemon.",
  )
  .action(async (profile: string | undefined, opts: {
    repo?: string;
    workerGroup?: string;
    model?: string;
    effort?: string;
    toolchain?: string;
    priority?: string;
    conductor?: string;
    description?: string;
    heartbeatInterval?: string;
    setup?: boolean;
    loop?: boolean;
    bridgeCheck?: boolean;
  }) => {
    commandHandled = true;

    // First-run global bootstrap (manifest + base skills), folded in so a fresh
    // `npm i -g` only needs `march init`. No-op once installed.
    const bootstrap = await ensureCliBootstrapped();
    if (bootstrap === "failed") return;

    // No profile → first-run bootstrap only; nothing to onboard.
    if (!profile) {
      if (bootstrap === "already") {
        console.log("March is already initialized on this host.");
      }
      console.log(
        "To onboard a profile, run `march init <profile> --repo <path>`.",
      );
      process.exitCode = SUCCESS;
      return;
    }

    const parsed = await parseToolchainAndPriority({
      toolchain: opts.toolchain,
      priority: opts.priority,
    });
    if (parsed === null) return;

    // Onboarding only registers the profile / ensures services when BOTH setup
    // and the loop are enabled (mirrors `initLegate`'s gating). `--no-setup`
    // (render-only) and `--no-loop` (conductor-only) deliberately skip that work,
    // so bringing the whole stack up first would be pointless — and worse, would
    // force Docker + built images on those paths and abort before the skip flag
    // is honored. Only stand the stack up when it will actually be used.
    const willEnsureServices = opts.setup !== false && opts.loop !== false;

    if (willEnsureServices) {
      // 1. Ensure the full stack is up (idempotent — reconciles a healthy stack,
      //    aborts cleanly when images are missing). Reuses the `march up` path.
      try {
        const up = await stackUp();
        if (up.missingImages.length > 0) {
          process.stderr.write(
            "Cannot bring up the stack — these images are not built:\n",
          );
          for (const m of up.missingImages) {
            process.stderr.write(`  ${m.service}: ${m.image}\n`);
          }
          process.stderr.write(
            "Build them with `march upgrade` (or `npm run build:<service>-image`), then re-run `march init`.\n",
          );
          process.exitCode = ERROR;
          return;
        }
        let failed = false;
        for (const svc of up.services) {
          console.log(
            `${svc.service}: ${svc.outcome}${svc.detail ? ` (${svc.detail})` : ""}`,
          );
          if (svc.outcome === "failed") failed = true;
        }
        if (failed) {
          process.stderr.write(
            "One or more services failed to start; fix the above, then re-run `march init`.\n",
          );
          process.exitCode = ERROR;
          return;
        }
      } catch (err) {
        process.stderr.write(
          (err instanceof Error ? err.message : String(err)) + "\n",
        );
        process.exitCode = ERROR;
        return;
      }

      // `compose up -d` returns before Herald is necessarily serving, so wait
      // for the profile registry to answer before onboarding registers against
      // it — otherwise registration silently best-efforts and we'd report
      // success without a registered profile. Non-fatal on timeout: onboarding
      // still runs and the registration-outcome check below is the authority.
      const ready = await waitForHeraldReady();
      if (!ready) {
        process.stderr.write(
          "Herald did not become ready within 30s of stack bring-up; the profile registration may fail. " +
            "Re-run `march init` once the stack is healthy.\n",
        );
      }
    }

    // 2. Onboard the profile.
    const result = await runLegateOnboarding({
      repoArg: opts.repo,
      profile,
      conductorName: opts.conductor,
      description: opts.description,
      workerGroup: opts.workerGroup,
      model: opts.model,
      effort: opts.effort,
      toolchain: parsed.toolchain,
      priority: parsed.priority,
      heartbeatInterval: opts.heartbeatInterval,
      setup: opts.setup,
      loop: opts.loop,
      bridgeCheck: opts.bridgeCheck,
      invokedAs: "march init",
    });

    // When onboarding was supposed to register the profile, a best-effort
    // registration that didn't land must NOT report success — otherwise
    // `march init` exits 0 having brought the stack up but registered nothing.
    if (
      result !== null &&
      willEnsureServices &&
      !result.legateService?.registered
    ) {
      process.stderr.write(
        `Profile "${result.profile}" was not registered with Herald (see warnings above). ` +
          "The legate cannot drive it until registration succeeds — re-run `march init` once Herald is reachable.\n",
      );
      process.exitCode = ERROR;
    }
  });

/**
 * Run the CLI-version updater (the body shared by `march self update` and the
 * deprecated `march update` shim). Sets `process.exitCode`; never calls
 * `process.exit()` so buffered output flushes.
 */
async function runSelfUpdate(): Promise<void> {
  const yes = program.opts().yes as boolean | undefined;
  try {
    // When --yes is set, pass force=true on the first call so a downgrade
    // proceeds immediately without a detection roundtrip that would print
    // the "Pass --yes" warning before the update runs.
    const result = await updateMarch(undefined, yes ? true : undefined);

    if (result.downgrade) {
      // Downgrade detected and --yes was not set (force bypasses this branch).
      console.log(result.summary);
      for (const warning of result.warnings) {
        process.stderr.write(warning + "\n");
      }

      if (!process.stdin.isTTY) {
        // Non-interactive environment: instruct the user and exit 0 without
        // performing the downgrade.
        process.stderr.write(
          "Pass --yes to force the downgrade in non-interactive mode.\n",
        );
        process.exitCode = SUCCESS;
        return;
      }

      // Interactive TTY: ask for confirmation.
      const confirmed = await confirm(
        `Downgrade from v${result.summary.match(/v(\S+)/)?.[1] ?? "?"} to v${CLI_VERSION}?`,
      );
      if (!confirmed) {
        process.stderr.write("Downgrade cancelled.\n");
        process.exitCode = SUCCESS;
        return;
      }

      const forced = await updateMarch(undefined, true);
      console.log(forced.summary);
      for (const warning of forced.warnings) {
        process.stderr.write(warning + "\n");
      }
      process.exitCode = SUCCESS;
      return;
    }

    console.log(result.summary);
    for (const warning of result.warnings) {
      process.stderr.write(warning + "\n");
    }
    process.exitCode = SUCCESS;
  } catch (err) {
    if (err instanceof UpdateError) {
      console.error(err.message);
      process.exitCode = ERROR;
      return;
    }
    throw err;
  }
}

// `march self` — operate on the March CLI installation itself (the `self update`
// home for the CLI-version updater that used to be the top-level `march update`).
const self = program
  .command("self")
  .description("Manage the March CLI installation itself");

self
  .command("update")
  .description("Update the March installation to match the current CLI version")
  .action(async () => {
    commandHandled = true;
    await runSelfUpdate();
  });

// Deprecation shim: `march update` moved to `march self update` to free the
// `update`/`upgrade` collision (upgrade rebuilds the service containers). Warns
// and forwards for one release; remove the shim after that.
program
  .command("update")
  .description("Deprecated: use `march self update` (forwards for one release)")
  .action(async () => {
    commandHandled = true;
    process.stderr.write(
      "`march update` is deprecated and will be removed in a future release; use `march self update` instead.\n",
    );
    await runSelfUpdate();
  });

program
  .command("up")
  .description("Bring up the March service stack (in dependency order)")
  .action(async () => {
    commandHandled = true;
    try {
      const result = await stackUp();

      if (result.token.source === "generated") {
        console.log(
          `token: generated and persisted to ${result.token.persistedPath}`,
        );
      } else if (result.token.source === "file") {
        console.log(`token: reused from ${result.token.persistedPath}`);
      } else {
        console.log(`token: using ${CASTRA_TOKEN_ENV} from the environment`);
      }

      if (result.missingImages.length > 0) {
        process.stderr.write(
          "Cannot bring up the stack — these images are not built:\n",
        );
        for (const m of result.missingImages) {
          process.stderr.write(`  ${m.service}: ${m.image}\n`);
        }
        process.stderr.write(
          "Build them with `npm run build:images` (or `npm run build:<service>-image`), then re-run `march up`.\n",
        );
        process.exitCode = ERROR;
        return;
      }

      if (result.tmuxAnchor) {
        const a = result.tmuxAnchor;
        if (a.credentialScrubFailed) {
          // Steward panes could inherit ambient GitHub tokens: fail the command.
          process.stderr.write(`tmux anchor: failed (${a.detail})\n`);
        } else if (a.outcome === "failed") {
          console.log(
            `tmux anchor: failed${a.detail ? ` (${a.detail})` : ""} — sessions may spawn inside the castra container`,
          );
        } else {
          console.log(`host tmux server: ${a.outcome}`);
        }
      }

      for (const svc of result.services) {
        console.log(
          `${svc.service}: ${svc.outcome}${svc.detail ? ` (${svc.detail})` : ""}`,
        );
      }
      process.exitCode = stackUpFailed(result) ? ERROR : SUCCESS;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("down")
  .description("Stop the March service stack (inverse of bring-up)")
  .option("--volumes", "Also remove named volumes (registries, event log, telemetry)")
  .option("--drain", "Tear down in-flight Brood sessions before stopping services")
  .action(async (opts: { volumes?: boolean; drain?: boolean }) => {
    commandHandled = true;
    try {
      const result = await stackDown({ volumes: opts.volumes, drain: opts.drain });

      let failed = false;
      if (result.drain) {
        const { tornDown, failures, note } = result.drain;
        if (note) {
          // Brood unreachable — best-effort, non-fatal skip.
          process.stderr.write(`drain: ${note}\n`);
        } else {
          console.log(`drain: tore down ${tornDown.length} session(s)`);
        }
        for (const f of failures) {
          process.stderr.write(`drain: failed ${f.id} (${f.detail})\n`);
        }
        // A requested drain that left live resources behind is a failure, so
        // automation that asked for --drain doesn't read it as a clean off.
        if (failures.length > 0) failed = true;
      }

      for (const svc of result.services) {
        console.log(
          `${svc.service}: ${svc.outcome}${svc.detail ? ` (${svc.detail})` : ""}`,
        );
        if (svc.outcome === "failed") failed = true;
      }
      // A skipped service (compose file not found) is not a hard failure; a
      // failed `docker compose down` or an incomplete requested drain is.
      process.exitCode = failed ? ERROR : SUCCESS;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("upgrade")
  .description(
    "Recreate the service containers to adopt the latest local march-* images (state preserved; does not build)",
  )
  .option(
    "--service <name>",
    `Upgrade a single service (${MARCH_SERVICES.map((s) => s.name).join(", ")})`,
  )
  .option(
    "--wait-timeout <seconds>",
    `How long to wait for the recreated services to be healthy and ready (0 checks once; default ${UPGRADE_WAIT_TIMEOUT_MS / 1000})`,
  )
  .option("--no-canary", "Skip the canary spawn Hatchery runs once it is ready again")
  .action(async (opts: { service?: string; waitTimeout?: string; canary?: boolean }) => {
    commandHandled = true;
    try {
      let timeoutMs = UPGRADE_WAIT_TIMEOUT_MS;
      if (opts.waitTimeout !== undefined) {
        const seconds = Number(opts.waitTimeout);
        if (!Number.isFinite(seconds) || seconds < 0) {
          process.stderr.write(`--wait-timeout must be a number of seconds >= 0 (got "${opts.waitTimeout}").\n`);
          process.exitCode = USAGE_ERROR;
          return;
        }
        timeoutMs = Math.round(seconds * 1000);
      }
      const result = await stackUpgrade({ service: opts.service?.trim() || undefined, wait: { timeoutMs } });

      if (result.unknownService) {
        process.stderr.write(
          `Unknown service "${result.unknownService}". ` +
            `Known services: ${MARCH_SERVICES.map((s) => s.name).join(", ")}.\n`,
        );
        process.exitCode = USAGE_ERROR;
        return;
      }

      if (result.partialUpgradeTokenError) {
        process.stderr.write(result.partialUpgradeTokenError + "\n");
        process.exitCode = ERROR;
        return;
      }

      for (const svc of result.services) {
        if (svc.outcome === "upgraded") {
          console.log(`${svc.service}: upgraded (recreated container)`);
        } else {
          console.log(
            `${svc.service}: ${svc.outcome}${svc.detail ? ` — ${svc.detail}` : ""}`,
          );
        }
      }
      if (result.wait) {
        console.log("");
        for (const line of formatUpgradeWait(result.wait)) console.log(line);
      }
      // A recreated Hatchery that is ready runs one canary spawn per backend
      // with a credential: the one check that a worker actually runs.
      const canary = await upgradeCanaryStep(result.wait, { enabled: opts.canary !== false, run: () => runCanaryViaService() });
      if (canary.lines.length > 0) {
        console.log("");
        for (const line of canary.lines) console.log(line);
      }
      process.exitCode = upgradeSucceeded(result) && !canary.failed ? SUCCESS : ERROR;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("status")
  .description("Report stack health: per-service container state, HTTP reachability, and token wiring")
  .option("--json", "Print the status report as JSON")
  .action(async (opts: { json?: boolean }) => {
    commandHandled = true;
    try {
      const { stackStatus, formatStatusTable } = await import("../stack/status.js");
      const status = await stackStatus();
      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(formatStatusTable(status));
      }
      // Non-zero exit when the stack is not fully healthy — usable as a
      // pre-flight gate in scripts/CI.
      process.exitCode = status.healthy ? SUCCESS : ERROR;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("doctor")
  .description(
    "Read-only deep stack-consistency diagnostics: token wiring, session divergence, dispatch health, worktree hygiene, and branch-sync lag. Names the remedy per finding; never mutates. Exits non-zero on any failure.",
  )
  .option("--profile <profile>", "Scope the battery to a single registered profile")
  .option("--json", "Print the diagnostic report as JSON")
  .action(async (opts: { profile?: string; json?: boolean }) => {
    commandHandled = true;
    const { wireDoctorContext, runDoctor, formatReport } = await import("../doctor/index.js");
    try {
      const { context, setupFindings } = await wireDoctorContext({ profile: opts.profile });
      const report = await runDoctor(context, {
        profile: opts.profile,
        setupFindings,
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatReport(report));
      }
      // Non-zero exit on any failure so `march doctor` can gate automation.
      process.exitCode = report.ok ? SUCCESS : ERROR;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("logs [service]")
  .description(
    "Tail March service container logs (all services, or one of: " +
      LOG_SERVICES.map((s) => s.name).join(", ") +
      ")",
  )
  .option("-f, --follow", "Stream new log lines as they arrive")
  .option("--since <dur>", "Only show logs since a duration/timestamp (e.g. 10m, 1h)")
  .option("-n, --tail <N>", "Show at most the last N lines per service", "100")
  .option("--errors", "Show only error-level lines")
  .action(
    async (
      service: string | undefined,
      opts: {
        follow?: boolean;
        since?: string;
        tail?: string;
        errors?: boolean;
      },
    ) => {
      commandHandled = true;
      try {
        const result = await runLogs({
          service,
          follow: opts.follow,
          since: opts.since,
          tail: opts.tail,
          errors: opts.errors,
        });
        // Ctrl-C of a `--follow` stream is the normal way to stop a tail, even
        // though the killed `docker logs -f` children exit non-zero — treat it
        // as a clean exit. Otherwise, exit non-zero only when *every* requested
        // service failed to produce a stream (e.g. docker missing, or all
        // containers absent); a partial stack with some services down is normal
        // for `march logs`.
        const allFailed = result.services.every(
          (s) => s.exitCode !== null && s.exitCode !== 0,
        );
        process.exitCode = result.interrupted || !allFailed ? SUCCESS : ERROR;
      } catch (err) {
        process.stderr.write(
          (err instanceof Error ? err.message : String(err)) + "\n",
        );
        process.exitCode = USAGE_ERROR;
      }
    },
  );

program
  .command("version")
  .description("Display the installed CLI version")
  .action(() => {
    commandHandled = true;
    console.log(CLI_VERSION);
    process.exitCode = SUCCESS;
  });

program
  .command("sessions")
  .alias("ps")
  .description(
    "Unified in-flight view across Brood + Castra + Herald: every spawn/steward/slice in one table, with cross-service divergence (leak/orphan/stale) flagged inline. Resolves services via MARCH_BROOD_URL / CASTRA_URL / MARCH_HERALD_URL.",
  )
  .option("--profile <profile>", "Show only this profile's units of work")
  .option(
    "--state <state>",
    "Show only this state: dispatched | in-steward | waiting-on-approval | waiting-for-merge | errored | archived | unknown",
  )
  .option("--orphans", "Show only divergent rows (Castra-only / Brood-only / fold-only)")
  .option("--json", "Print the joined view as JSON")
  .action(async (opts: { profile?: string; state?: string; orphans?: boolean; json?: boolean }) => {
    commandHandled = true;
    const { runSessions } = await import("../sessions/command.js");
    const result = await runSessions({
      profile: opts.profile?.trim() || undefined,
      state: opts.state?.trim() || undefined,
      orphans: opts.orphans,
      json: opts.json,
    });
    if (result.exitCode === SUCCESS) {
      console.log(result.output);
    } else {
      process.stderr.write(result.output + "\n");
    }
    process.exitCode = result.exitCode;
  });

const quarantine = program
  .command("quarantine")
  .description("Route failing tests into the repository quarantine area");

function detectRepoRootForQuarantine(subcommand: string): string | undefined {
  if (!isOnPath("git")) {
    process.stderr.write(
      "git not found on PATH — required to detect the repository root.\n",
    );
    process.exitCode = ERROR;
    return undefined;
  }
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const stderr = ((err as { stderr?: Buffer | string }).stderr ?? "")
      .toString()
      .trim();
    if (stderr.includes("not a git repository")) {
      process.stderr.write(
        `Run \`march quarantine ${subcommand}\` from inside a git repository.\n`,
      );
    } else {
      process.stderr.write(
        `Failed to detect the repository root: ${stderr || (err as Error).message}\n`,
      );
    }
    process.exitCode = ERROR;
    return undefined;
  }
}

quarantine
  .command("park <testPath>")
  .description("Move a repo-relative *.test.ts file under tests/quarantine/")
  .action((testPath: string) => {
    commandHandled = true;
    const repoRoot = detectRepoRootForQuarantine("park");
    if (!repoRoot) {
      return;
    }
    try {
      const result = parkQuarantinedTest(testPath, { repoRoot });
      console.log(
        `Parked ${result.originPath} at ${result.quarantinedPath}.`,
      );
      if (result.indexWarning) {
        process.stderr.write(
          `Warning: ${result.indexWarning}\n` +
            "Run `march quarantine index` to regenerate the roster.\n",
        );
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      // Fail loudly: an unexpected (non-QuarantineError) throw here would
      // otherwise fall through dispatchCli's CommanderError-only catch with
      // commandHandled already set, producing a silent exit 0.
      const message =
        err instanceof QuarantineError
          ? err.message
          : `Failed to park test: ${(err as Error).message}`;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

quarantine
  .command("index")
  .description("Regenerate tests/quarantine/INDEX.md from parked tests")
  .action(() => {
    commandHandled = true;
    const repoRoot = detectRepoRootForQuarantine("index");
    if (!repoRoot) {
      return;
    }
    try {
      const result = generateQuarantineIndex({ repoRoot });
      console.log(
        `Generated ${result.indexPath} with ${result.entries.length} quarantined test(s).`,
      );
      process.exitCode = SUCCESS;
    } catch (err) {
      // Fail loudly: an unexpected (non-QuarantineError) throw here would
      // otherwise fall through dispatchCli's CommanderError-only catch with
      // commandHandled already set, producing a silent exit 0.
      const message =
        err instanceof QuarantineError
          ? err.message
          : `Failed to generate quarantine index: ${(err as Error).message}`;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

program
  .command("help [command]")
  .description("Display help for a command")
  .action((cmd?: string) => {
    commandHandled = true;
    if (cmd) {
      const found = program.commands.find((c) => c.name() === cmd);
      if (!found) {
        process.stderr.write(`error: unknown command '${cmd}'\n`);
        program.outputHelp();
        process.exitCode = USAGE_ERROR;
        return;
      }
      found.outputHelp();
      process.exitCode = SUCCESS;
    } else {
      program.outputHelp();
      process.exitCode = SUCCESS;
    }
  });

// Subcommand group with no own action. Commander then handles both
// `march legate` (no subcommand → emits help and throws `commander.help`)
// and `march legate <bad>` (→ throws `commander.unknownCommand` naming the
// actual unknown token, instead of `commander.excessArguments` blaming the
// parent group). Both are intercepted in the bottom-of-file catch so the
// user sees either help or a precise unknown-command message.
const legate = program
  .command("legate")
  .description("Manage Legate agents + the shared profile-agnostic Legate service");

legate
  .command("init")
  .description("Set up a Legate agent and register this repo's profile with the shared Legate service")
  .option("-p, --profile <profile>", "agent-deck profile (default: derived from repo basename)")
  .option("-n, --name <name>", "Legate agent conductor name (default: <repo-slug>-legate-agent)")
  .option("-d, --description <description>", "Legate agent conductor description")
  .option("-g, --worker-group <group>", "Group for worker sessions (default: legate-workers)")
  .option(
    "-m, --model <model>",
    "Claude model alias or full ID for the Legate agent session (default: opus — auto-mode classifier requires opus; effort is set separately so we don't pay full reasoning cost for orchestration).",
  )
  .option(
    "--effort <level>",
    "Claude Code --effort level for the conductor session: low | medium | high | xhigh | max (default: medium — orchestration is reasoning-light; high effort is reserved for the worker sessions doing real implementation).",
  )
  .option(
    "-i, --heartbeat-interval <interval>",
    "Cadence at which the conductor's systemd heartbeat timer fires. Accepts a subset of systemd time-span syntax: positive integer + single suffix (ns, us, ms, s, m, min, h, hr, d, w, y) — e.g. 5min, 10min, 300s, 1h, 500ms, 1w. Composite forms (1h 30min) are not supported. Default: 5min — agent-deck's own default is 15min, which is too slow for the Smithy plan→PR→fix loop. Validated everywhere; the systemd drop-in is only written on Linux/WSL2 (other platforms surface a warning and the operator pins the cadence manually).",
  )
  .option("--no-setup", "Render the template only; skip `agent-deck conductor setup`")
  .option(
    "--no-processor",
    "Deprecated alias for --no-loop",
  )
  .option(
    "--no-loop",
    "Skip deploying the paired deterministic Legate loop service container",
  )
  .option(
    "--no-bridge-check",
    "Skip the Python 3.9+ pre-flight check for the agent-deck conductor bridge daemon. Use only when you intend to drive the conductor manually with `agent-deck session send`.",
  )
  .action(async (opts: {
    profile?: string;
    name?: string;
    description?: string;
    workerGroup?: string;
    model?: string;
    effort?: string;
    heartbeatInterval?: string;
    setup?: boolean; // commander negates --no-setup into setup=false
    processor?: boolean; // commander negates --no-processor into processor=false
    loop?: boolean; // commander negates --no-loop into loop=false
    bridgeCheck?: boolean; // commander negates --no-bridge-check into bridgeCheck=false
  }) => {
    commandHandled = true;

    // Deprecated since the unified `march init <profile> --repo <path>` landed:
    // that command brings the stack up first, then runs this same onboarding.
    // Kept working (forwarding to the shared flow) for one release.
    process.stderr.write(
      "warning: `march legate init` is deprecated — use `march init <profile> --repo <path>` " +
        "(it brings the stack up first, then onboards the profile). This shim will be removed in a future release.\n",
    );

    await runLegateOnboarding({
      profile: opts.profile,
      conductorName: opts.name,
      description: opts.description,
      workerGroup: opts.workerGroup,
      model: opts.model,
      effort: opts.effort,
      heartbeatInterval: opts.heartbeatInterval,
      setup: opts.setup,
      processor: opts.processor,
      loop: opts.loop,
      bridgeCheck: opts.bridgeCheck,
      invokedAs: "march legate init",
    });
  });

legate
  .command("serve")
  .alias("loop") // back-compat: `march legate loop` (the pre-rename name / baked image startup)
  .description(
    "Run the profile-agnostic Legate as a long-running service driving every registered profile (used inside the managed container)",
  )
  .option(
    "--port <port>",
    `HTTP API port, bound to loopback (default: $MARCH_LEGATE_PORT or ${DEFAULT_LOOP_PORT})`,
  )
  .action(async (opts: { port?: string }) => {
    commandHandled = true;
    const port = opts.port ? Number(opts.port) : undefined;
    if (opts.port !== undefined && (!Number.isFinite(port) || (port as number) <= 0)) {
      console.error(`Invalid --port "${opts.port}": expected a positive integer.\n`);
      process.exitCode = ERROR;
      return;
    }
    try {
      await runLoop({ port });
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = ERROR;
    }
  });

/**
 * Resolve the profile that owns a slice for a legate operator verb: the explicit
 * `--profile`, else the sole registered profile. Writes the error and sets the
 * exit code (returning undefined) when none or several are registered.
 */
async function resolveSliceProfile(explicit: string | undefined, verb: string): Promise<string | undefined> {
  const named = explicit?.trim();
  if (named) return named;
  const { ProfileClient } = await import("../herald/profiles/client.js");
  const active = await new ProfileClient().list();
  if (active.length === 1) return active[0].profile;
  if (active.length === 0) {
    process.stderr.write(`No profiles are registered with Herald — nothing to ${verb}.\n`);
  } else {
    process.stderr.write(
      `Multiple profiles are registered (${active.map((p) => p.profile).join(", ")}); ` +
        "pass --profile <profile> to disambiguate which one owns the slice.\n",
    );
  }
  process.exitCode = ERROR;
  return undefined;
}

/** Options every `march legate <lever>` verb takes (#593). */
interface LeverOpts {
  profile?: string;
  operator?: string;
  reason?: string;
}

/** Add the shared `--profile` / `--operator` / `--reason` options to a lever verb. */
function leverOptions(cmd: Command, reasonHelp = "Why — recorded with the request in the event log."): Command {
  return cmd
    .option(
      "--profile <profile>",
      "Profile the slice belongs to (sliceIds are only unique within a profile). When omitted, the sole registered profile is used; required if more than one is registered.",
    )
    .option("--operator <name>", "Who is asking, for the event log (default: $MARCH_OPERATOR, else your OS username).")
    .option("--reason <text>", reasonHelp);
}

/** The `{operator, reason}` attribution body fields for a lever request. */
function leverAttribution(opts: LeverOpts): { operator?: string; reason?: string } {
  const operator = resolveOperator(opts.operator);
  const reason = opts.reason?.trim();
  return { ...(operator ? { operator } : {}), ...(reason ? { reason } : {}) };
}

/**
 * POST one operator lever to the running legate (#593). Prints the refusal (or
 * the unreachable hint) and sets the exit code on failure, returning undefined;
 * returns the parsed body on success.
 */
async function postLever<T>(route: string, body: Record<string, unknown>, verb: string): Promise<(T & { ok?: boolean; error?: string }) | undefined> {
  try {
    const res = await legatePost<T>(route, body);
    if (!res.ok) {
      process.stderr.write((res.body.error ?? `legate ${verb} failed (HTTP ${res.status}).`) + "\n");
      process.exitCode = ERROR;
      return undefined;
    }
    return res.body;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
    return undefined;
  }
}

/** Validate a lever's `<sliceId>` argument; writes the error when it is blank. */
function requireSliceId(sliceId: string, verb: string): string | undefined {
  const id = (sliceId ?? "").trim();
  if (id.length > 0) return id;
  process.stderr.write(`Provide a non-empty <sliceId> to ${verb}.\n`);
  process.exitCode = ERROR;
  return undefined;
}

leverOptions(
  legate
    .command("recover <sliceId>")
    .description(
      "Recover an escalated slice: ask the running legate to walk the graduated recovery ladder — least-destructive first (restart/relaunch in place), dropping + re-dispatching only as a last resort. Calls the legate's HTTP API (MARCH_LEGATE_URL).",
    ),
).action(async (sliceId: string, opts: LeverOpts) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "recover");
  if (!id) return;
  try {
    const profileName = await resolveSliceProfile(opts.profile, "recover");
    if (!profileName) return;
    const result = await postLever(`/slices/${encodeURIComponent(id)}/recover`, { profile: profileName, ...leverAttribution(opts) }, "recover");
    if (!result) return;
    console.log(
      `Requested recovery of ${id} (profile=${profileName}). ` +
        "The legate will walk the graduated recovery ladder on its next tick — " +
        "least-destructive first (restart/relaunch in place), dropping + re-dispatching only as a last resort.",
    );
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

leverOptions(
  legate
    .command("respond <sliceId>")
    .description(
      "Respond to a steward escalated as `steward_awaiting_input`: deliver an answer into its live session (--message), or just mark it read (--ack) to clear the false-positive escalation and hand the slice back to babysit handling (the /smithy.fix + merge path). Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
    )
    .option("--message <text>", "Answer to deliver into the live steward session (answer mode).")
    .option("--ack", "Mark read without an answer: clear the escalation back to babysit handling."),
).action(async (sliceId: string, opts: LeverOpts & { message?: string; ack?: boolean }) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "respond to");
  if (!id) return;
  const message = opts.message?.trim();
  if (message && opts.ack) {
    process.stderr.write("Provide exactly one of --message or --ack, not both.\n");
    process.exitCode = ERROR;
    return;
  }
  if (!message && !opts.ack) {
    process.stderr.write("Provide --message <text> to answer the steward, or --ack to mark it read.\n");
    process.exitCode = ERROR;
    return;
  }
  try {
    // Resolve the owning profile (sliceIds are unique only within a profile).
    const profileName = await resolveSliceProfile(opts.profile, "respond to");
    if (!profileName) return;
    const body = { profile: profileName, ...(message ? { message } : { ack: true }), ...leverAttribution(opts) };
    const result = await postLever<{ mode?: string; delivered?: boolean; cleared?: boolean; recoveryRequested?: boolean }>(
      `/escalations/${encodeURIComponent(id)}/respond`,
      body,
      "respond",
    );
    if (!result) return;
    const what = result.mode === "answer" ? `answer delivered=${result.delivered}` : "marked read";
    console.log(
      `Responded to ${id} (profile=${profileName}): ${what}, report cleared=${result.cleared}, ` +
        `recovery requested=${result.recoveryRequested}. The legate walks the graduated recovery ladder ` +
        "on its next tick — un-escalating the slice back to babysit's PR (fix + merge) handling.",
    );
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

leverOptions(
  legate
    .command("requeue <sliceId>")
    .description(
      "Discard a slice's current attempt and put its work back in the queue: tear down the steward session, worktree and branch, then let the legate re-dispatch the smithy item fresh. Works for any in-flight slice — including a steward that asked a question and then died, or one that went off the rails. Refuses a slice with an open PR unless --close-pr. Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
    )
    .option("--close-pr", "Also close the slice's open PR (required when it has one).")
    .option(
      "--release-merged",
      "Release an archived slice whose PR MERGED, so its plan row dispatches again. Use only when the merged PR did not do this row's work (an id collision).",
    ),
  "Why — recorded with the request and used as the PR-close comment.",
).action(async (sliceId: string, opts: LeverOpts & { closePr?: boolean; releaseMerged?: boolean }) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "requeue");
  if (!id) return;
  try {
    const profileName = await resolveSliceProfile(opts.profile, "requeue");
    if (!profileName) return;
    const body = {
      profile: profileName,
      closePr: opts.closePr === true,
      ...(opts.releaseMerged === true ? { releaseMerged: true } : {}),
      ...leverAttribution(opts),
    };
    const result = await postLever<{ closesPr?: number | null; releasesArchive?: string }>(`/slices/${encodeURIComponent(id)}/requeue`, body, "requeue");
    if (!result) return;
    console.log(
      result.releasesArchive
        ? `Release requested for archived ${result.releasesArchive} slice ${id} (profile=${profileName}). ` +
            "On its next tick the legate drops the archive's hold, and the plan row dispatches fresh."
        : `Requeue requested for ${id} (profile=${profileName})${result.closesPr ? `, closing PR #${result.closesPr}` : ""}. ` +
            "On its next tick the legate tears down the steward, worktree and branch, then re-dispatches the work fresh.",
    );
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

leverOptions(
  legate
    .command("merge <sliceId>")
    .description(
      "Merge a slice's open PR now (squash), bypassing the review/CI merge gates — the legate re-reads the PR and pins the merge to its current head SHA, refusing a closed or conflicting PR. Use instead of running `gh pr merge` by hand, so the merge is in the event log. Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
    ),
).action(async (sliceId: string, opts: LeverOpts) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "merge");
  if (!id) return;
  try {
    const profileName = await resolveSliceProfile(opts.profile, "merge");
    if (!profileName) return;
    const result = await postLever<{ prNumber?: number }>(`/slices/${encodeURIComponent(id)}/merge`, { profile: profileName, ...leverAttribution(opts) }, "merge");
    if (!result) return;
    console.log(
      `Merge requested for ${id} (profile=${profileName}, PR #${result.prNumber ?? "?"}). ` +
        "The legate merges it on the tick it just started; a refusal (closed, conflicting, head moved) is recorded as slice.operator.refused.",
    );
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

leverOptions(
  legate
    .command("relaunch <sliceId>")
    .description(
      "Replace a slice's steward: remove its session if it is still alive (the worktree is kept) and attach a fresh steward to the existing PR and branch, skipping the self-heal backoff. For a steward that is alive but wedged; use `requeue` to start a slice over. Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
    ),
).action(async (sliceId: string, opts: LeverOpts) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "relaunch");
  if (!id) return;
  try {
    const profileName = await resolveSliceProfile(opts.profile, "relaunch");
    if (!profileName) return;
    const result = await postLever<{ prNumber?: number }>(`/slices/${encodeURIComponent(id)}/relaunch`, { profile: profileName, ...leverAttribution(opts) }, "relaunch");
    if (!result) return;
    console.log(
      `Relaunch requested for ${id} (profile=${profileName}, PR #${result.prNumber ?? "?"}). ` +
        "The legate replaces the steward on the tick it just started; a failure is recorded as slice.operator.refused.",
    );
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

leverOptions(
  legate
    .command("resend-threads <sliceId>")
    .description(
      "Ask a slice's steward to address review threads again: delivers /smithy.fix for the given unresolved threads (all of them without --thread) straight into the live steward session, even ones the loop already counts as sent. Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
    )
    .option("--thread <id...>", "Review thread id(s) to re-send (default: every unresolved thread)."),
).action(async (sliceId: string, opts: LeverOpts & { thread?: string[] }) => {
  commandHandled = true;
  const id = requireSliceId(sliceId, "resend threads for");
  if (!id) return;
  try {
    const profileName = await resolveSliceProfile(opts.profile, "resend threads for");
    if (!profileName) return;
    const threadIds = (opts.thread ?? []).map((t) => t.trim());
    // A blank --thread must not fall through to "every unresolved thread".
    if (threadIds.some((t) => t.length === 0)) {
      process.stderr.write("--thread values must be non-empty (omit --thread to re-send every unresolved thread).\n");
      process.exitCode = ERROR;
      return;
    }
    const result = await postLever<{ threadIds?: string[] }>(
      `/slices/${encodeURIComponent(id)}/review-threads/resend`,
      { profile: profileName, ...(threadIds.length > 0 ? { threadIds } : {}), ...leverAttribution(opts) },
      "resend-threads",
    );
    if (!result) return;
    console.log(`Sent /smithy.fix for ${result.threadIds?.length ?? 0} review thread(s) to the steward of ${id} (profile=${profileName}): ${(result.threadIds ?? []).join(", ")}.`);
    process.exitCode = SUCCESS;
  } catch (err) {
    process.stderr.write((err as Error).message + "\n");
    process.exitCode = ERROR;
  }
});

/** Add the `--profile` / `--operator` / `--reason` options to a profile-level lever. */
function profileLeverOptions(cmd: Command): Command {
  return cmd
    .option("--profile <profile>", "Only this profile (default: every registered profile).")
    .option("--operator <name>", "Who is asking, for the event log (default: $MARCH_OPERATOR, else your OS username).")
    .option("--reason <text>", "Why — recorded with the request in the event log.");
}

/** Run one profile-level lever (#593) against the legate and print its outcome. */
async function runProfileLever(
  route: string,
  verb: string,
  opts: LeverOpts,
  done: (targets: string, result: { started?: boolean; note?: string }) => string,
): Promise<void> {
  const profileName = opts.profile?.trim();
  // An explicitly blank --profile (e.g. an unset "$PROFILE") must not widen the
  // lever to every profile; only an omitted --profile means all of them.
  if (opts.profile !== undefined && !profileName) {
    process.stderr.write("--profile must be non-empty (omit it to target every registered profile).\n");
    process.exitCode = ERROR;
    return;
  }
  const result = await postLever<{ targets?: string[]; started?: boolean; note?: string }>(
    route,
    { ...(profileName ? { profile: profileName } : {}), ...leverAttribution(opts) },
    verb,
  );
  if (!result) return;
  console.log(done((result.targets ?? []).join(", ") || "(none)", result));
  process.exitCode = SUCCESS;
}

profileLeverOptions(
  legate
    .command("tick")
    .description("Run a legate tick now instead of waiting for the interval. Refused while a tick is already in flight. Calls the running legate's HTTP API (MARCH_LEGATE_URL)."),
).action(async (opts: LeverOpts) => {
  commandHandled = true;
  await runProfileLever("/tick", "tick", opts, (targets, result) =>
    result.started === false
      ? `Tick request recorded for: ${targets}, but no tick started: ${result.note ?? "a tick was already in progress."}`
      : `Tick started (recorded for: ${targets}).`,
  );
});

profileLeverOptions(
  legate
    .command("pause")
    .description("Pause fresh dispatch: the legate launches no new work (in-flight spawns drain; relaunch, babysit, merge and recovery keep running) until `march legate resume`. Durable across restarts. Calls the running legate's HTTP API (MARCH_LEGATE_URL)."),
).action(async (opts: LeverOpts) => {
  commandHandled = true;
  await runProfileLever("/dispatch/pause", "pause", opts, (targets) => `Dispatch paused for: ${targets}. Resume with \`march legate resume\`.`);
});

profileLeverOptions(
  legate
    .command("resume")
    .description("Resume fresh dispatch after `march legate pause`. Calls the running legate's HTTP API (MARCH_LEGATE_URL)."),
).action(async (opts: LeverOpts) => {
  commandHandled = true;
  await runProfileLever("/dispatch/resume", "resume", opts, (targets) => `Dispatch resumed for: ${targets}.`);
});

legate
  .command("queue")
  .description(
    "Show why each dependency-free plan row did or did not dispatch on the legate's last tick (dispatch, spawn_cap, in_flight, recovery_*, archived_*), the slice holding it back, and the plan checkout's sync status. Calls the running legate's HTTP API (MARCH_LEGATE_URL).",
  )
  .option("--profile <profile>", "Show one profile. When omitted, every registered profile is shown.")
  .option("--json", "Print the raw GET /queue body.")
  .action(async (opts: { profile?: string; json?: boolean }) => {
    commandHandled = true;
    const base = legateServiceBase();
    const named = opts.profile?.trim();
    const url = `${base}/queue${named ? `?profile=${encodeURIComponent(named)}` : ""}`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      const error =
        `Could not reach the legate service at ${base}: ${(err as Error).message}. ` +
        "Is `march legate serve` up? Set MARCH_LEGATE_URL to override.";
      if (opts.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      else process.stderr.write(error + "\n");
      process.exitCode = ERROR;
      return;
    }
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !body?.ok) {
      const error = body?.error ?? `legate queue failed (HTTP ${res.status}).`;
      if (opts.json) console.log(JSON.stringify({ ...body, ok: false, error, status: res.status }, null, 2));
      else process.stderr.write(error + "\n");
      process.exitCode = ERROR;
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      const { formatQueue } = await import("./legate-queue.js");
      console.log(formatQueue(body));
    }
    process.exitCode = SUCCESS;
  });

// Profile registry — Herald is the source of truth for which profiles the single
// march-legate service drives. `march legate init` registers automatically; these
// verbs manage profiles directly (and are the clean seam for a future profile service).
const profile = program
  .command("profile")
  .description("Manage the profiles the shared Legate service drives (registered in Herald)");

profile
  .command("list")
  .description("List the profiles registered with Herald. Resolves Herald via MARCH_HERALD_URL.")
  .option("--all", "Include soft-removed profiles")
  .action(async (opts: { all?: boolean }) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError } = await import("../herald/service/client.js");
    try {
      const profiles = await new ProfileClient().list({ includeRemoved: Boolean(opts.all) });
      if (profiles.length === 0) {
        console.log("No profiles registered.");
      } else {
        for (const p of profiles) {
          const prio = typeof p.priority === "number" ? `P${p.priority}` : "P-";
          console.log(`${p.profile}\t${p.status}\t${prio}\t${p.repoPath}\t(${p.workerGroup})`);
        }
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      process.stderr.write(
        (err instanceof HeraldClientError ? err.message : (err as Error).message) + "\n",
      );
      process.exitCode = ERROR;
    }
  });

profile
  .command("register")
  .description("Register/upsert a profile with Herald. Resolves Herald via MARCH_HERALD_URL.")
  .requiredOption("-p, --profile <profile>", "Profile name")
  .requiredOption("--repo-path <path>", "Absolute path to the repo checkout")
  .option("--repo-name <name>", "Repo name (default: basename of --repo-path)")
  .option("-g, --worker-group <group>", "Worker session group", "legate-workers")
  .option("-n, --conductor <name>", "Paired legate-agent conductor name")
  .option(
    "--toolchain <toolchain>",
    "Worker toolchain for this profile's spawns: auto (default) | node | jvm",
  )
  .option(
    "--priority <n>",
    "Dispatch priority (lower wins; 0 = highest / P0). Omit to leave unset.",
  )
  .action(async (opts: {
    profile: string;
    repoPath: string;
    repoName?: string;
    workerGroup: string;
    conductor?: string;
    toolchain?: string;
    priority?: string;
  }) => {
    commandHandled = true;
    // Deprecated since the unified `march init <profile> --repo <path>` landed:
    // onboarding (stack-up + registration + conductor) now lives there. This
    // registration-only shim keeps working for one release.
    process.stderr.write(
      "warning: `march profile register` is deprecated — use `march init <profile> --repo <path>` " +
        "to onboard a profile (it also brings the stack up and sets up the conductor). " +
        "This shim will be removed in a future release.\n",
    );
    const { registerProfile } = await import("../legate/profile-register.js");
    const { isToolchainSelection, TOOLCHAIN_SELECTIONS } = await import(
      "../spawn/toolchain.js"
    );
    const pathMod = await import("node:path");
    // Trim so `--toolchain "jvm "` is accepted (mirrors the other trimmed inputs)
    // and no accidental whitespace is stored on the profile record.
    const toolchain = opts.toolchain?.trim();
    if (toolchain !== undefined && !isToolchainSelection(toolchain)) {
      process.stderr.write(
        `Invalid --toolchain "${opts.toolchain}": expected one of ${TOOLCHAIN_SELECTIONS.join(", ")}.\n`,
      );
      process.exitCode = ERROR;
      return;
    }
    let priority: number | undefined;
    if (opts.priority !== undefined) {
      const n = Number(opts.priority.trim());
      if (!Number.isInteger(n) || n < 0) {
        process.stderr.write(`Invalid --priority "${opts.priority}": expected a non-negative integer (0 = highest).\n`);
        process.exitCode = ERROR;
        return;
      }
      priority = n;
    }
    const result = await registerProfile({
      profile: opts.profile.trim(),
      repoPath: opts.repoPath,
      repoName: opts.repoName ?? pathMod.basename(opts.repoPath),
      workerGroup: opts.workerGroup,
      conductorName: opts.conductor,
      toolchain,
      priority,
    });
    if (result.record) {
      console.log(result.note);
      process.exitCode = SUCCESS;
    } else {
      process.stderr.write(result.note + "\n");
      process.exitCode = ERROR;
    }
  });

profile
  .command("remove <profile>")
  .description("Soft-remove a profile (the service stops driving it next tick). Resolves Herald via MARCH_HERALD_URL.")
  .action(async (profileName: string) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError, HeraldNotFoundError } = await import("../herald/service/client.js");
    try {
      const record = await new ProfileClient().remove(profileName.trim());
      console.log(`Removed profile "${record.profile}" (status=${record.status}).`);
      process.exitCode = SUCCESS;
    } catch (err) {
      if (err instanceof HeraldNotFoundError) {
        process.stderr.write(`Unknown profile "${profileName}".\n`);
      } else {
        process.stderr.write(
          (err instanceof HeraldClientError ? err.message : (err as Error).message) + "\n",
        );
      }
      process.exitCode = ERROR;
    }
  });

// Per-task-type merge policy on a profile. The legate service reads this live
// each tick, so changes take effect on the next tick — no re-init needed.
const mergePolicyCmd = profile
  .command("merge-policy")
  .description("Inspect/configure a profile's per-task-type merge requirements");

// These value options use separate storage for additions and removals.
function collectPolicyOption(flags: string, description: string): Option {
  const option = new Option(flags, description);
  option.negate = false;
  return option.argParser((value: string, previous: string[] = []) => [...previous, value]);
}

mergePolicyCmd
  .command("show <profile>")
  .description("Show a profile's merge policy. Resolves Herald via MARCH_HERALD_URL.")
  .option("--json", "Print effective policies keyed by verb as JSON")
  .action(async (profileName: string, opts: { json?: boolean }) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError } = await import("../herald/service/client.js");
    try {
      const record = await new ProfileClient().get(profileName.trim());
      if (!record) {
        const message = `Unknown profile "${profileName}".`;
        // JSON consumers get a parseable error on stdout; the exit stays nonzero.
        if (opts.json) console.log(JSON.stringify({ error: message }, null, 2));
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }
      showMergePolicy(record.mergePolicy, !!opts.json);
      process.exitCode = SUCCESS;
    } catch (err) {
      const message = err instanceof HeraldClientError ? err.message : (err as Error).message;
      if (opts.json) console.log(JSON.stringify({ error: message }, null, 2));
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

mergePolicyCmd
  .command("set <profile>")
  .description("Adjust merge requirements for a profile. Resolves Herald via MARCH_HERALD_URL.")
  .option("--task-type <verb>", "Apply the override to one smithy verb (e.g. cut); defaults apply only to profile-added verbs")
  .option("--no-approval", "Allow merge without an approving review")
  .option("--no-changes-requested", "Allow outstanding changes-requested reviews for this verb (use --task-type)")
  .option("--bot-approval", "Accept approval from a trusted bot with an eligible review on the PR head")
  .option("--no-bot-approval", "Require human approval when approval is enabled")
  .addOption(collectPolicyOption("--bot-approver <login>", "Add a trusted bot login (repeatable)"))
  .addOption(collectPolicyOption("--no-bot-approver <login>", "Remove a trusted bot login (repeatable)"))
  .addOption(collectPolicyOption("--review-request <reviewer[:mode]>", "Add or update a reviewer (repeatable)"))
  .addOption(collectPolicyOption("--no-review-request <reviewer>", "Remove a reviewer (repeatable)"))
  .option("--dependabot-auto-merge", "Auto-merge Dependabot PRs that only bump versions and pass CI (profile-wide; ignores --task-type)")
  .option("--no-dependabot-auto-merge", "Stop auto-merging Dependabot PRs")
  .option("--coderabbit-rereview", "Comment `@coderabbitai review` after the steward pushes past a CodeRabbit changes-requested review (profile-wide; ignores --task-type)")
  .option("--no-coderabbit-rereview", "Stop requesting CodeRabbit re-reviews")
  .option("--coderabbit-initial-review", "Comment `@coderabbitai review` on a slice PR CodeRabbit has not reviewed yet (profile-wide; ignores --task-type)")
  .option("--no-coderabbit-initial-review", "Stop requesting first CodeRabbit reviews")
  .option("--json <json>", "Replace the entire policy from a JSON string")
  .option("--clear", "Clear the profile policy and restore built-in defaults")
  .option("--operator <name>", "Who is making the change, for the event log (default: $MARCH_OPERATOR, else your OS username)")
  .option("--reason <text>", "Why — recorded with the profile.merge_policy.changed event")
  .action(async (profileName: string, opts: VerbPolicyEdits & {
    operator?: string;
    reason?: string;
    taskType?: string;
    approval: boolean;
    changesRequested: boolean;
    botApproval?: boolean;
    dependabotAutoMerge?: boolean;
    coderabbitRereview?: boolean;
    coderabbitInitialReview?: boolean;
    json?: string;
    clear?: boolean;
  }) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError } = await import("../herald/service/client.js");
    const { validateMergePolicy } = await import("../herald/profiles/merge-policy.js");
    try {
      const client = new ProfileClient();
      const existing = await client.get(profileName.trim());
      if (!existing) {
        process.stderr.write(`Unknown profile "${profileName}".\n`);
        process.exitCode = ERROR;
        return;
      }

      const taskType = opts.taskType?.trim().toLowerCase();
      const hasVerbEdits = !!(opts.botApprover || opts.noBotApprover || opts.reviewRequest || opts.noReviewRequest);
      if (hasVerbEdits && (!taskType || opts.clear || opts.json !== undefined)) {
        throw new Error("Bot approver and reviewer edits require --task-type and cannot be combined with --json or --clear.");
      }
      if (opts.changesRequested === false && !taskType && !opts.clear && opts.json === undefined) {
        throw new Error("--no-changes-requested requires --task-type.");
      }
      let policy: MergePolicy;
      if (opts.clear) {
        policy = {};
      } else if (opts.json !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(opts.json);
        } catch (err) {
          process.stderr.write(`--json is not valid JSON: ${(err as Error).message}\n`);
          process.exitCode = ERROR;
          return;
        }
        const validated = validateMergePolicy(parsed);
        if (!validated.ok) {
          process.stderr.write(`${validated.error}\n`);
          process.exitCode = ERROR;
          return;
        }
        policy = validated.policy;
      } else {
        // Build the override from the convenience flags. A negatable option is
        // only "set" when its value is false (the relax case).
        const override: { -readonly [K in keyof MergeRequirements]?: MergeRequirements[K] } = {};
        if (opts.approval === false) override.approval = false;
        if (opts.changesRequested === false) override.changesRequested = false;
        // Tri-state: undefined when neither --bot-approval nor --no-bot-approval
        // was passed, so an unrelated `set` leaves the stored value alone.
        if (opts.botApproval !== undefined) override.botApproval = opts.botApproval;
        if (
          !hasVerbEdits && Object.keys(override).length === 0 &&
          opts.dependabotAutoMerge === undefined &&
          opts.coderabbitRereview === undefined &&
          opts.coderabbitInitialReview === undefined
        ) {
          process.stderr.write(
            "Nothing to set — pass --no-approval, --no-changes-requested, --bot-approval, --bot-approver, --review-request, --dependabot-auto-merge, --coderabbit-rereview, --coderabbit-initial-review, --json, or --clear.\n",
          );
          process.exitCode = ERROR;
          return;
        }
        let merged: { -readonly [K in keyof MergePolicy]: MergePolicy[K] } = { ...existing.mergePolicy };
        if (opts.dependabotAutoMerge !== undefined) {
          merged.dependencyUpdates = { ...(merged.dependencyUpdates ?? {}), autoMerge: opts.dependabotAutoMerge };
        }
        if (opts.coderabbitRereview !== undefined) {
          merged.codeRabbit = { ...(merged.codeRabbit ?? {}), rereview: opts.coderabbitRereview };
        }
        if (opts.coderabbitInitialReview !== undefined) {
          merged.codeRabbit = { ...(merged.codeRabbit ?? {}), initialReview: opts.coderabbitInitialReview };
        }
        if (taskType && (hasVerbEdits || Object.keys(override).length > 0)) {
          merged = editVerbPolicy(merged, taskType, override, opts);
        } else if (Object.keys(override).length > 0) {
          merged.defaults = { ...merged.defaults, ...override };
        }
        const validated = validateMergePolicy(merged);
        if (!validated.ok) {
          process.stderr.write(`${validated.error}\n`);
          process.exitCode = ERROR;
          return;
        }
        policy = validated.policy;
      }

      const record = await client.register({
        profile: existing.profile,
        repoName: existing.repoName,
        repoPath: existing.repoPath,
        workerGroup: existing.workerGroup,
        conductorName: existing.conductorName,
        broodEndpoint: existing.broodEndpoint,
        marchCliPath: existing.marchCliPath,
        mode: existing.mode,
        mergePolicy: policy,
      }, {
        operator: resolveOperator(opts.operator),
        ...(opts.reason?.trim() ? { note: opts.reason.trim() } : {}),
      });
      console.log(`Updated merge policy for "${record.profile}":`);
      console.log(JSON.stringify(record.mergePolicy ?? {}, null, 2));
      process.exitCode = SUCCESS;
    } catch (err) {
      process.stderr.write(
        (err instanceof HeraldClientError ? err.message : (err as Error).message) + "\n",
      );
      process.exitCode = ERROR;
    }
  });

// Per-profile dispatch priority. The legate service reads this live each tick and
// allocates the shared spawn budget in priority order (lower wins), so changes
// take effect on the next tick — no re-init needed.
const priorityCmd = profile
  .command("priority")
  .description("Inspect/set a profile's dispatch priority (lower wins; 0 = highest / P0)");

priorityCmd
  .command("get <profile>")
  .description("Show a profile's dispatch priority. Resolves Herald via MARCH_HERALD_URL.")
  .action(async (profileName: string) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError } = await import("../herald/service/client.js");
    const { DEFAULT_PROFILE_PRIORITY } = await import("../herald/profiles/types.js");
    try {
      const existing = await new ProfileClient().get(profileName.trim());
      if (!existing) {
        process.stderr.write(`Unknown profile "${profileName}".\n`);
        process.exitCode = ERROR;
        return;
      }
      const label = typeof existing.priority === "number"
        ? String(existing.priority)
        : `${DEFAULT_PROFILE_PRIORITY} (default, unset)`;
      console.log(`${existing.profile}: priority ${label}`);
      process.exitCode = SUCCESS;
    } catch (err) {
      process.stderr.write(
        (err instanceof HeraldClientError ? err.message : (err as Error).message) + "\n",
      );
      process.exitCode = ERROR;
    }
  });

priorityCmd
  .command("set <profile> <priority>")
  .description("Set a profile's dispatch priority (0 = highest / P0; accepts 0/1/2 or P0/P1/P2). Resolves Herald via MARCH_HERALD_URL.")
  .action(async (profileName: string, priorityArg: string) => {
    commandHandled = true;
    const { ProfileClient } = await import("../herald/profiles/client.js");
    const { HeraldClientError } = await import("../herald/service/client.js");
    // Accept "P0"/"p2" as well as plain "0"/"2".
    const n = Number(String(priorityArg).trim().replace(/^[Pp]/, ""));
    if (!Number.isInteger(n) || n < 0) {
      process.stderr.write(
        `Invalid priority "${priorityArg}": expected a non-negative integer (0 = highest), e.g. 0, 1, 2 or P0, P1, P2.\n`,
      );
      process.exitCode = ERROR;
      return;
    }
    try {
      const client = new ProfileClient();
      const existing = await client.get(profileName.trim());
      if (!existing) {
        process.stderr.write(`Unknown profile "${profileName}".\n`);
        process.exitCode = ERROR;
        return;
      }
      const record = await client.register({
        profile: existing.profile,
        repoName: existing.repoName,
        repoPath: existing.repoPath,
        workerGroup: existing.workerGroup,
        conductorName: existing.conductorName,
        broodEndpoint: existing.broodEndpoint,
        marchCliPath: existing.marchCliPath,
        mode: existing.mode,
        mergePolicy: existing.mergePolicy,
        toolchain: existing.toolchain,
        priority: n,
      });
      console.log(`Set priority for "${record.profile}" to ${record.priority}.`);
      process.exitCode = SUCCESS;
    } catch (err) {
      process.stderr.write(
        (err instanceof HeraldClientError ? err.message : (err as Error).message) + "\n",
      );
      process.exitCode = ERROR;
    }
  });

const hatchery = program
  .command("hatchery")
  .description("Manage Hatchery container/profile workflows");

hatchery
  .command("spawn")
  .description("Run a one-shot spawn and hand its patch to an agent-deck manager")
  .option(
    "--backend <name>",
    `Backend for spawn execution (${listBackends().join(", ")}; default: codex)`,
  )
  .option("--prompt <prompt>", "Task prompt for the spawn; Hatchery injects patch-output instructions")
  .option(
    "--agent-deck-profile <profile>",
    "agent-deck profile for the manager session",
  )
  .option(
    "--profile <profile>",
    "deployment profile for telemetry tagging (set at `march legate init`); defaults to unknown",
  )
  .option(
    "--manager-group <group>",
    `agent-deck group for manager sessions (default: ${DEFAULT_MANAGER_GROUP})`,
  )
  .option("--name <name>", "agent-deck session name/title for the manager")
  .option("--title <title>", "Alias for --name")
  .option("--branch <branch>", "Branch/worktree name for the manager session")
  .option("--task-type <type>", "Task type (smithy verb) for telemetry tagging")
  .option("--task-name <name>", "Task name (work-item slug) for telemetry tagging")
  .option("--slice-id <id>", "Dispatch slice id; hashed into the telemetry trace id")
  .option(
    "--toolchain <toolchain>",
    "Worker toolchain: auto (default, detect from repo) | node | jvm",
  )
  .option("--json", "Print the Hatchery spawn result as JSON")
  .action(async (opts: {
    backend?: string;
    prompt?: string;
    agentDeckProfile?: string;
    profile?: string;
    managerGroup?: string;
    name?: string;
    title?: string;
    branch?: string;
    taskType?: string;
    taskName?: string;
    sliceId?: string;
    toolchain?: string;
    json?: boolean;
  }) => {
    commandHandled = true;

    // Thin client: validate the cheap, caller-side things here for fast usage
    // errors, then hand the work to the hatchery service. The agent-deck/docker
    // prechecks moved server-side (see GET /readyz). Only the repo root is
    // resolved here because only the caller knows its working repo; the same
    // path must be valid inside the service container (identical bind mount).
    const backendSelection = resolveHatcheryBackendSelection({
      flagValue: opts.backend,
      envValue: process.env.MARCH_BACKEND,
    });
    const selectedBackend = backendSelection.backend;
    if (!selectedBackend) {
      process.stderr.write(
        `Unknown backend "${backendSelection.requestedName}" from ${backendSourceLabel(backendSelection.source)}. Supported backends: ${listBackends().join(", ")}\n`,
      );
      process.exitCode = USAGE_ERROR;
      return;
    }

    const prompt = opts.prompt;
    if (!prompt || prompt.length === 0) {
      process.stderr.write(
        "march hatchery spawn requires --prompt <prompt>.\n",
      );
      process.exitCode = USAGE_ERROR;
      return;
    }

    // Trim so a stray-whitespace value isn't rejected and isn't forwarded to the
    // hatchery service in the request payload.
    const toolchain = opts.toolchain?.trim();
    if (toolchain !== undefined) {
      const { isToolchainSelection, TOOLCHAIN_SELECTIONS } = await import(
        "../spawn/toolchain.js"
      );
      if (!isToolchainSelection(toolchain)) {
        process.stderr.write(
          `Invalid --toolchain "${opts.toolchain}": expected one of ${TOOLCHAIN_SELECTIONS.join(", ")}.\n`,
        );
        process.exitCode = USAGE_ERROR;
        return;
      }
    }

    let repoRoot: string;
    try {
      repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        encoding: "utf-8",
      }).trim();
    } catch (err) {
      process.stderr.write(
        `Failed to detect repo root: ${(err as Error).message}\n`,
      );
      process.exitCode = ERROR;
      return;
    }

    try {
      const job = await runSpawnViaService({
        repoPath: repoRoot,
        prompt,
        backend: selectedBackend.name,
        agentDeckProfile: opts.agentDeckProfile,
        profile: opts.profile,
        managerGroup: opts.managerGroup,
        title: opts.name ?? opts.title,
        branch: opts.branch,
        taskType: opts.taskType,
        taskName: opts.taskName,
        sliceId: opts.sliceId,
        toolchain,
      });
      if (job.status === "succeeded" && job.result) {
        // stdout carries ONLY the result (the legate loop JSON.parses it).
        if (opts.json) {
          console.log(JSON.stringify(job.result, null, 2));
        } else {
          console.log(job.result.summary);
        }
        process.exitCode = SUCCESS;
      } else {
        process.stderr.write((job.error?.message ?? "Spawn job failed.") + "\n");
        process.exitCode = ERROR;
      }
    } catch (err) {
      const message =
        err instanceof HatcheryClientError ? err.message : (err as Error).message;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

hatchery
  .command("parked")
  .description("List parked failed spawns by profile; --dirty shows the parks holding uncommitted worker patches")
  .option("--profile <name>", "Only this profile")
  .option("--dirty", "List the parks whose worktree holds uncommitted changes")
  .option("--worktree <state>", `List parks in this worktree state (${PARKED_WORKTREE_STATES.join(", ")})`)
  .option("--json", "Print the raw GET /parked body")
  .action(async (opts: { profile?: string; dirty?: boolean; worktree?: string; json?: boolean }) => {
    commandHandled = true;
    const worktree = opts.dirty ? "dirty" : opts.worktree?.trim() || undefined;
    if (worktree !== undefined && !(PARKED_WORKTREE_STATES as readonly string[]).includes(worktree)) {
      const error = `--worktree must be one of ${PARKED_WORKTREE_STATES.join(", ")}.`;
      if (opts.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.stderr.write(error + "\n");
      process.exitCode = USAGE_ERROR;
      return;
    }
    try {
      const body = await getParked(resolveHatcheryUrl(), {
        profile: opts.profile?.trim() || undefined, worktree: worktree as ParkedWorktreeState | undefined,
      });
      process.stdout.write(opts.json ? JSON.stringify(body, null, 2) + "\n" : formatParkedListing(body, { rows: worktree !== undefined }));
      process.exitCode = SUCCESS;
    } catch (err) {
      const error = err instanceof HatcheryClientError ? err.message : (err as Error).message;
      if (opts.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.stderr.write(error + "\n");
      process.exitCode = ERROR;
    }
  });

hatchery
  .command("canary")
  .description(
    "Run the canary spawn: the worker half of a real spawn (image, container, agent, capture, classification, patch) on a throwaway repository, per backend with a credential. No steward, branch or PR. Exits non-zero when any backend fails.",
  )
  .option("--backend <name>", "Only this backend (runs even when its credential is missing, to report it)")
  .option("--timeout <seconds>", "How long to wait for the run to finish (default 900)")
  .option("--json", "Print the finished run as JSON")
  .action(async (opts: { backend?: string; timeout?: string; json?: boolean }) => {
    commandHandled = true;
    let timeoutMs: number | undefined;
    if (opts.timeout !== undefined) {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        process.stderr.write(`--timeout must be a number of seconds > 0 (got "${opts.timeout}").\n`);
        process.exitCode = USAGE_ERROR;
        return;
      }
      timeoutMs = Math.round(seconds * 1000);
    }
    try {
      const run = await runCanaryViaService({ backend: opts.backend?.trim() || undefined, timeoutMs });
      if (opts.json) console.log(JSON.stringify(run, null, 2));
      else for (const line of formatCanaryRun(run)) console.log(line);
      process.exitCode = canaryRunPassed(run) ? SUCCESS : ERROR;
    } catch (err) {
      const error = err instanceof HatcheryClientError ? err.message : (err as Error).message;
      if (opts.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.stderr.write(error + "\n");
      process.exitCode = err instanceof HatcheryClientError && err.status === 400 ? USAGE_ERROR : ERROR;
    }
  });

hatchery
  .command("serve")
  .description("Run the Hatchery service (HTTP API). Container entrypoint.")
  .option(
    "--port <port>",
    "Port to listen on (default: MARCH_HATCHERY_PORT or 8080)",
  )
  .option("--host <host>", "Bind host (default 0.0.0.0)")
  .action(async (opts: { port?: string; host?: string }) => {
    commandHandled = true;
    const { startServer } = await import("../hatchery/service/server.js");
    const port = opts.port ? Number(opts.port) : undefined;
    // Resolves only when the service shuts down (SIGTERM/SIGINT).
    await startServer({ port, host: opts.host });
    process.exitCode = SUCCESS;
  });

// Subcommand group with no own action — same pattern as `legate`/`hatchery`:
// bare `march castra` emits the group help and `march castra <bad>` reports the
// real unknown token. Both intercepted in the bottom-of-file catch.
const castra = program
  .command("castra")
  .description("Manage Castra — the interactive-sessions host fronting agent-deck over HTTP");

castra
  .command("serve")
  .description("Run the Castra HTTP service (binds loopback by default)")
  .option("--port <port>", "Port to listen on (default: deterministic 8800–9799)")
  .option("--host <host>", "Bind address (default: 127.0.0.1; the container binds 0.0.0.0)")
  .option("--token <token>", `Bearer token gating /v1/* (default: ${CASTRA_TOKEN_ENV} env var)`)
  .action(async (opts: { port?: string; host?: string; token?: string }) => {
    commandHandled = true;

    // Castra drives agent-deck directly, so it must be on PATH wherever serve runs.
    if (!isFinderAvailable()) {
      process.stderr.write(
        "Cannot verify agent-deck is installed: path-search utility unavailable.\n",
      );
      process.exitCode = ERROR;
      return;
    }
    if (!isOnPath("agent-deck")) {
      process.stderr.write(
        "agent-deck not found on PATH — required for `march castra serve`.\n",
      );
      process.exitCode = ERROR;
      return;
    }

    try {
      await runCastraServer({
        port: opts.port,
        host: opts.host,
        token: opts.token,
      });
      process.exitCode = SUCCESS;
    } catch (err) {
      if (err instanceof CastraValidationError) {
        process.stderr.write(err.message + "\n");
        process.exitCode = USAGE_ERROR;
        return;
      }
      throw err;
    }
  });

castra
  .command("recover")
  .description(
    "Restart errored sessions (e.g. after a host reboot) and answer Claude's " +
      "'Resume from summary' picker. Targets every errored session except the " +
      "conductor unless --group scopes it. Resolves Castra via CASTRA_URL.",
  )
  .requiredOption("--profile <profile>", "Profile whose errored sessions to recover")
  .option("--group <group>", "Only recover sessions in this group")
  .option(
    "--session <id>",
    "Recover only this session id (repeatable) — a controlled, targeted sweep; " +
      "an explicitly named `stopped` session is restarted too",
    (id: string, prev: string[]) => [...prev, id],
    [] as string[],
  )
  .option("--json", "Print the recovery report as JSON")
  .action(async (opts: { profile: string; group?: string; session: string[]; json?: boolean }) => {
    commandHandled = true;
    const { CastraClient, CastraClientError } = await import("../castra/client.js");
    try {
      const report = await new CastraClient().recoverSessions(
        opts.profile,
        opts.group,
        opts.session,
      );
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        for (const r of report.recovered) {
          const picker = r.pickerResolved ? " [resume-from-summary]" : "";
          const detail = r.error ? `: ${r.error}` : ` → ${r.finalStatus}`;
          console.log(`${r.outcome} ${r.sessionId} (${r.group}) "${r.title}"${picker}${detail}`);
        }
        const resolved = report.recovered.filter(
          (r) => r.outcome === "recovered" || r.outcome === "picker_resolved",
        ).length;
        console.log(
          `recovered ${resolved}/${report.recovered.length} errored session(s) for profile ${opts.profile}` +
            (opts.group ? ` in group ${opts.group}` : ""),
        );
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      const message =
        err instanceof CastraClientError ? err.message : (err as Error).message;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

// Run by a Steward's skills in its own checkout, not by an operator: the slice
// and the Herald address come from the session record Castra wrote at launch.
const stewardReport = program.command("steward")
  .description("Commands a March steward session runs")
  .command("report")
  .description("Send a typed result for this steward's slice to Herald");
stewardReport.command("review")
  .description("Report the verdict of the review of the applied change")
  .option("--verdict <verdict>", "passed, unavailable, failed or steering")
  .option("--summary <text>", "What was reviewed and what was found")
  .option(
    "--question <text>",
    "A decision a human must make, for a steering verdict (repeat for each)",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .allowExcessArguments(false)
  .action(async (opts: { verdict?: string; summary?: string; question: string[] }) => {
    commandHandled = true;
    process.exitCode = await runStewardReportReview(opts);
  });
stewardReport.command("published")
  .description("Report the open pull request for this checkout's branch")
  .option("--pr <number|url>", "The pull request, when it is not the current branch's")
  .allowExcessArguments(false)
  .action(async (opts: { pr?: string }) => {
    commandHandled = true;
    process.exitCode = await runStewardReportPublished(opts);
  });

const tessera = program.command("tessera").description("Manage Tessera credential entitlements");
tessera.command("token")
  .description("Print a repository-scoped GitHub App token")
  .requiredOption("--repo <owner/name>", "GitHub repository")
  .requiredOption("--access <read|write>", "Access level")
  .option("--identity <app>", "GitHub identity", "app")
  .option("--refresh", "Refresh a rejected entitlement")
  .option("--allow-migration-fallback", "Honor the explicit ambient-token migration setting")
  .allowExcessArguments(false)
  .exitOverride((error) => {
    if (error.exitCode !== 0) {
      commandHandled = true;
      writeTesseraTokenUsageError();
      process.exitCode = USAGE_ERROR;
    }
    throw error;
  })
  .action(async (opts: { repo: string; access: string; identity: string; refresh?: boolean; allowMigrationFallback?: boolean }) => {
    commandHandled = true;
    process.exitCode = await runTesseraToken(opts);
  });

tessera.command("git-credential <operation>")
  .description("Read a Git credential request (get, store or erase)")
  .allowExcessArguments(false)
  .action(async (operation: string) => {
    commandHandled = true;
    process.exitCode = await runTesseraGitCredential(operation);
  });

tessera.command("provision")
  .description(
    "Write ~/.march/tessera (client keys, policy, operator GitHub token) for Tessera and its consumers. " +
      "Repos default to the GitHub origins of the profiles registered with Herald (MARCH_HERALD_URL).",
  )
  .option("--repos <list>", "Comma-separated owner/name (or owner/*) the grants cover")
  .option("--from-gh", "Write ~/.march/tessera/github-token from `gh auth token`")
  .allowExcessArguments(false)
  .action(async (opts: { repos?: string; fromGh?: boolean }) => {
    commandHandled = true;
    const { provisionTessera, ghAuthToken, TesseraProvisionError, TESSERA_CLIENT_GRANTS } = await import("../tessera/provision.js");
    try {
      let repos: string[];
      if (opts.repos !== undefined) {
        repos = opts.repos.split(",");
      } else {
        const { ProfileClient } = await import("../herald/profiles/client.js");
        const { resolveHatcheryOrigin } = await import("../hatchery/github-read.js");
        let profiles;
        try {
          profiles = await new ProfileClient({ timeoutMs: 5_000 }).list();
        } catch {
          throw new TesseraProvisionError("Herald is not reachable to list profiles (MARCH_HERALD_URL); pass --repos owner/name[,…].");
        }
        repos = [];
        for (const p of profiles) {
          const origin = await resolveHatcheryOrigin(p.repoPath).catch(() => undefined);
          if (origin?.repo) repos.push(origin.repo);
          else process.stderr.write(`warning: profile ${p.profile} (${p.repoPath}) has no GitHub origin; skipped\n`);
        }
      }
      const result = provisionTessera({ repos, githubToken: opts.fromGh ? ghAuthToken() : undefined });
      console.log(`Tessera configuration: ${result.dir}`);
      console.log(`  repos: ${result.repos.join(", ")}`);
      for (const c of result.clients) {
        const grant = TESSERA_CLIENT_GRANTS.find((g) => g.client === c.client)!;
        console.log(`  ${c.client.padEnd(9)} ${grant.identities.join("+")}/${grant.maxAccess}  ${c.created ? "new key" : "key kept"}  ${c.keyPath}`);
      }
      console.log(`  steward key: ${result.stewardKeyPath}`);
      console.log(`  github-token: ${result.githubToken}${result.githubToken === "missing" ? " (rerun with --from-gh, or Tessera's github-app provider stays unconfigured)" : ""}`);
      process.exitCode = SUCCESS;
    } catch (err) {
      if (err instanceof TesseraProvisionError) {
        process.stderr.write(err.message + "\n");
        process.exitCode = USAGE_ERROR;
        return;
      }
      throw err;
    }
  });

tessera.command("serve")
  .description("Run the Tessera HTTP service (issuance requires authorization)")
  .option("--port <port>", "Listen port (default: MARCH_TESSERA_PORT or 9477)")
  .option("--host <host>", "Bind address (default: 127.0.0.1)")
  .action(async (opts: { port?: string; host?: string }) => {
    commandHandled = true;
    try {
      await runTesseraServer(opts);
      process.exitCode = SUCCESS;
    } catch (err) {
      if (err instanceof TesseraConfigError) {
        process.stderr.write(err.message + "\n");
        process.exitCode = USAGE_ERROR;
        return;
      }
      throw err;
    }
  });

const statio = program
  .command("statio")
  .description("Manage Statio - the forge gateway over HTTP");

statio
  .command("serve")
  .description("Run the Statio HTTP service (binds loopback by default)")
  .option("--port <port>", "Port to listen on (default: deterministic 8800-9799)")
  .option("--host <host>", "Bind address (default: 127.0.0.1; the container binds 0.0.0.0)")
  .option("--token <token>", `Bearer token gating /v1/* (default: ${STATIO_TOKEN_ENV} env var)`)
  .action(async (opts: { port?: string; host?: string; token?: string }) => {
    commandHandled = true;
    try {
      await runStatioServer({
        port: opts.port,
        host: opts.host,
        token: opts.token,
      });
      process.exitCode = SUCCESS;
    } catch (err) {
      if (err instanceof StatioValidationError) {
        process.stderr.write(err.message + "\n");
        process.exitCode = USAGE_ERROR;
        return;
      }
      throw err;
    }
  });

const brood = program
  .command("brood")
  .description("Manage Brood session lifecycle (state + teardown)");

brood
  .command("serve")
  .description("Run the Brood service (HTTP API). Container entrypoint.")
  .option(
    "--port <port>",
    "Port to listen on (default: MARCH_BROOD_PORT or the deterministic 8800–9799 port)",
  )
  .option("--host <host>", "Bind host (default 0.0.0.0)")
  .action(async (opts: { port?: string; host?: string }) => {
    commandHandled = true;
    const { startServer } = await import("../brood/service/server.js");
    const port = opts.port ? Number(opts.port) : undefined;
    // Resolves only when the service shuts down (SIGTERM/SIGINT).
    await startServer({ port, host: opts.host });
    process.exitCode = SUCCESS;
  });

brood
  .command("teardown <id>")
  .description(
    "Tear down a session via Brood and archive its evidence",
  )
  .option("--force", "Permit teardown of a created or running spawn and protected retries, with graceful stop by default")
  .option("--kill", "Skip graceful stop and force container removal after archiving (force admission still applies)")
  .option("--reason <reason>", "Record a cleanup reason on the session")
  .option(
    "--expect-branch <branch>",
    "Guard the delete: refuse unless this is the branch and its unpushed commits match --expect-head",
  )
  .option(
    "--expect-head <sha>",
    "With --expect-branch: the newest unpushed commit you agree to lose (omit = nothing unpushed)",
  )
  .option("--json", "Print the service result as JSON")
  .action(
    async (
      id: string,
      opts: {
        force?: boolean;
        kill?: boolean;
        reason?: string;
        expectBranch?: string;
        expectHead?: string;
        json?: boolean;
      },
    ) => {
      commandHandled = true;
      const { BroodClient, BroodClientError, BroodNotFoundError } = await import(
        "../brood/service/client.js"
      );
      if (opts.expectHead !== undefined && opts.expectBranch === undefined) {
        const message = "--expect-head requires --expect-branch";
        if (opts.json) console.log(JSON.stringify({ error: message }));
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }
      try {
        const result = await new BroodClient().teardown(id, {
          force: opts.force,
          kill: opts.kill,
          reason: opts.reason,
          ...(opts.expectBranch !== undefined
            ? { expectDiscard: { branch: opts.expectBranch, headSha: opts.expectHead ?? null } }
            : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify(result));
        } else {
          console.log(`${result.id}: ${result.status}`);
          for (const step of result.steps) {
            console.log(
              `${step.step}: ${step.outcome}${step.detail ? ` (${step.detail})` : ""}`,
            );
          }
          for (const warning of result.warnings) {
            process.stderr.write(`warning: ${warning}\n`);
          }
          if (result.refusal) {
            process.stderr.write(`refused (${result.refusal.reason}): ${result.refusal.detail}\n`);
          }
        }
        process.exitCode = result.status === "torndown" ? SUCCESS : ERROR;
      } catch (err) {
        if (err instanceof BroodNotFoundError) {
          // A 404 means Brood has no record of this session — NOT that cleanup
          // succeeded. Brood persists across restarts and returns a 200 no-op
          // for already-torndown sessions, so a 404 only happens when the
          // session was never registered (e.g. a missed registration during a
          // transient Brood outage). Exit non-zero so the caller (the legate
          // loop) defers and retries rather than archiving the slice over an
          // orphaned steward/container/worktree.
          const message = `Session "${id}" is not tracked by Brood; cannot confirm teardown.`;
          if (opts.json) console.log(JSON.stringify({ error: message }));
          process.stderr.write(message + "\n");
          process.exitCode = ERROR;
          return;
        }
        const message =
          err instanceof BroodClientError
            ? err.message
            : (err as Error).message;
        if (opts.json) console.log(JSON.stringify({ error: message }));
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
      }
    },
  );

brood
  .command("sweep")
  .description(
    "Reap leaked Castra stewards — orphans whose work is done (gated by MARCH_BROOD_ADMIN_TOKEN)",
  )
  .option("--json", "Print the sweep result as JSON")
  .action(async (opts: { json?: boolean }) => {
    commandHandled = true;
    const { BroodClient, BroodClientError } = await import(
      "../brood/service/client.js"
    );
    try {
      const result = await new BroodClient().sweep();
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const reaped of result.reaped) {
          console.log(
            `reaped ${reaped.sessionId} (${reaped.profile}) ${reaped.branch || "?"} [${reaped.reason}] ${reaped.worktreePath}`,
          );
        }
        for (const failure of result.failures) {
          process.stderr.write(
            `failed ${failure.sessionId} (${failure.profile}): ${failure.detail}\n`,
          );
        }
        console.log(
          `swept ${result.scannedProfiles.length} profile(s): ${result.reaped.length} reaped, ${result.skipped.length} left in place, ${result.failures.length} failed`,
        );
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      const message =
        err instanceof BroodClientError ? err.message : (err as Error).message;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

brood
  .command("list")
  .description("List tracked sessions from the Brood service")
  .option("--kind <kind>", "Filter by kind: spawn | steward | legate")
  .option("--status <status>", "Filter by status")
  .option("--json", "Print matching read views as JSON")
  .option("--reconcile", "Observe container liveness through Brood", false)
  .option("--no-reconcile", "Skip liveness observation (default)")
  .action(async (opts: {
    kind?: string;
    status?: string;
    json?: boolean;
    reconcile: boolean;
  }) => {
    commandHandled = true;
    const { BroodClient, BroodClientError } = await import(
      "../brood/service/client.js"
    );
    try {
      const views = await new BroodClient().listViews({
        kind: opts.kind,
        status: opts.status,
        reconcile: opts.reconcile,
      });
      if (opts.json) {
        console.log(JSON.stringify(views, null, 2));
      } else if (views.length === 0) {
        console.log("No sessions tracked.");
      } else {
        console.log("ID\tSTATUS\tAGE\tBRANCH\tCONTAINER\tATTENTION");
        for (const { record, age, needsAttention } of views) {
          console.log([
            record.id,
            record.status,
            age,
            record.branch ?? "",
            record.containerId ?? "",
            needsAttention ? "!" : "",
          ].join("\t"));
        }
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      const message =
        err instanceof BroodClientError ? err.message : (err as Error).message;
      // Keep JSON stdout parseable for scripts even on failure.
      if (opts.json) console.log(JSON.stringify({ error: message }, null, 2));
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

brood
  .command("sessions")
  .description("List live interactive names and tracked spawns")
  .allowExcessArguments(false)
  .action(async () => {
    commandHandled = true;
    const { showSessions } = await import("../brood/sessions.js");
    process.exitCode = (await showSessions()) ? SUCCESS : ERROR;
  });

brood
  .command("logs <id>")
  .description("Read logs for a tracked session from the Brood service")
  .action(async (id: string) => {
    commandHandled = true;
    try {
      const { BroodClient } = await import("../brood/service/client.js");
      const { content } = await new BroodClient().logs(id);
      process.stdout.write(content);
      process.exitCode = SUCCESS;
    } catch (err) {
      process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = ERROR;
    }
  });

const herald = program
  .command("herald")
  .description("Manage Herald system-state observation (heartbeat + event log)");

herald
  .command("serve")
  .description("Run the Herald service (HTTP API + observe loop). Container entrypoint.")
  .option(
    "--port <port>",
    "Port to listen on (default: MARCH_HERALD_PORT or the deterministic 8800–9799 port)",
  )
  .option("--host <host>", "Bind host (default 0.0.0.0)")
  .option("--meta <path>", "Path to the meta JSON (else MARCH_HERALD_META / MARCH_LEGATE_LOOP_META)")
  .action(async (opts: { port?: string; host?: string; meta?: string }) => {
    commandHandled = true;
    const { startServer } = await import("../herald/service/server.js");
    const port = opts.port ? Number(opts.port) : undefined;
    // Resolves only when the service shuts down (SIGTERM/SIGINT).
    await startServer({ port, host: opts.host, metaPath: opts.meta });
    process.exitCode = SUCCESS;
  });

herald
  .command("events")
  .description("Print events Herald has recorded (the inbox the legate drains)")
  .option("--after <seq>", "Only events after this sequence number", "0")
  .option("--limit <n>", "Max events to print", "100")
  .option("--json", "Print events as JSON")
  .action(async (opts: { after?: string; limit?: string; json?: boolean }) => {
    commandHandled = true;
    const { HeraldClient, HeraldClientError } = await import("../herald/service/client.js");
    try {
      const page = await new HeraldClient().events({
        after: Number(opts.after ?? 0),
        limit: Number(opts.limit ?? 100),
      });
      if (opts.json) {
        console.log(JSON.stringify(page.events, null, 2));
      } else if (page.events.length === 0) {
        console.log("No events.");
      } else {
        for (const e of page.events) {
          console.log(`${e.seq}\t${e.ts}\t${e.source}\t${e.type}`);
        }
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      const message = err instanceof HeraldClientError ? err.message : (err as Error).message;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

herald
  .command("state")
  .description("Print Herald's current observed-state projection")
  .option("--at <seq>", "Project state as of this sequence number")
  .option("--json", "Print the projection as JSON")
  .action(async (opts: { at?: string; json?: boolean }) => {
    commandHandled = true;
    const { HeraldClient, HeraldClientError } = await import("../herald/service/client.js");
    try {
      const state = await new HeraldClient().state(opts.at ? Number(opts.at) : undefined);
      if (opts.json) {
        console.log(JSON.stringify(state, null, 2));
      } else {
        console.log(
          `seq=${state.seq} slices=${Object.keys(state.slices).length} ` +
            `sessions=${Object.keys(state.sessions).length} ` +
            `smithy=${state.smithy.dispatchable}/${state.smithy.blocked}/${state.smithy.total} (dispatchable/blocked/total)`,
        );
        const tracked = Object.values(state.slices).filter((slice) => slice.reviewState !== undefined);
        if (tracked.length > 0) {
          console.log("SLICE\tPR\tREVIEW STATE");
          for (const slice of tracked) {
            const pr = slice.pr as { number: number };
            console.log(`${slice.sliceId}\t#${pr.number}\t${slice.reviewState}`);
          }
        }
      }
      process.exitCode = SUCCESS;
    } catch (err) {
      const message = err instanceof HeraldClientError ? err.message : (err as Error).message;
      process.stderr.write(message + "\n");
      process.exitCode = ERROR;
    }
  });

const heraldAdmin = herald
  .command("admin")
  .description(
    "Operator break-glass actions (gated by MARCH_HERALD_ADMIN_TOKEN; the endpoint 404s when unset)",
  );

heraldAdmin
  .command("event")
  .description("Author a corrective event into Herald's fold (validated, sequenced, audited)")
  .option("--profile <profile>", "Owning profile the event folds into")
  .option("--type <type>", "Event type (e.g. slice.steward.attached)")
  .option("--note <note>", "Audit note: why this corrective event is being authored")
  .option("--operator <name>", "Operator id for the audit trail (default: $USER)")
  .option("--slice-id <id>", "slice.steward.attached: the slice id")
  .option("--session-id <id>", "slice.steward.attached: the steward session id")
  .option("--worktree-path <path>", "slice.steward.attached: the worktree path")
  .option("--branch <branch>", "slice.steward.attached: the branch")
  .option("--yes", "Skip the confirmation prompt")
  .action(
    async (opts: {
      profile?: string;
      type?: string;
      note?: string;
      operator?: string;
      sliceId?: string;
      sessionId?: string;
      worktreePath?: string;
      branch?: string;
      yes?: boolean;
    }) => {
      commandHandled = true;
      const { HeraldClient, HeraldClientError } = await import("../herald/service/client.js");
      const { buildAdminEventBody } = await import("../herald/service/admin.js");
      try {
        const body = buildAdminEventBody({
          profile: opts.profile,
          type: opts.type,
          note: opts.note,
          operator: opts.operator ?? process.env.USER,
          sliceId: opts.sliceId,
          sessionId: opts.sessionId,
          worktreePath: opts.worktreePath,
          branch: opts.branch,
        });
        // Echo the exact JSON before sending — the operator confirms what folds.
        console.log(JSON.stringify(body, null, 2));
        const skipPrompt = opts.yes || program.opts().yes;
        if (!skipPrompt) {
          const ok = await confirm("Author this admin event into Herald's fold?");
          if (!ok) {
            process.stderr.write("Aborted.\n");
            process.exitCode = ERROR;
            return;
          }
        }
        const result = await new HeraldClient().adminEvent(body);
        console.log(`Appended seq=${result.seq} (audit seq=${result.auditSeq}).`);
        process.exitCode = SUCCESS;
      } catch (err) {
        const message = err instanceof HeraldClientError ? err.message : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
      }
    },
  );

program
  .command("spawn [subcommand]")
  .description("Spawn a new environment")
  .option(
    "--backend <name>",
    `Backend for spawn dispatch (${listBackends().join(", ")})`,
  )
  .option("--prompt <prompt>", "Prompt to run in the spawned backend")
  .option("--task-type <type>", "Task type for telemetry tagging")
  .option("--task-name <name>", "Task name for telemetry tagging")
  .option("--profile <profile>", "Deployment profile for telemetry tagging (default: unknown)")
  .allowUnknownOption()
  .action((subcommand?: string, options?: {
    backend?: string;
    prompt?: string;
    taskType?: string;
    taskName?: string;
    profile?: string;
  }) => {
    commandHandled = true;
    // Dispatch-only validation: only `march spawn dispatch` runs the full
    // dependency check (PATH search utility + git on PATH + docker on PATH +
    // cwd inside a git repo + base image accessible, per FR-003 and FR-004).
    // Bare `march spawn` and other subcommands skip the check so unrelated
    // spawn paths aren't forced through docker/repo/base-image validation.
    if (subcommand === "dispatch") {
      const backendSelection = resolveBackendSelection({
        flagValue: options?.backend,
        envValue: process.env.MARCH_BACKEND,
      });
      const selectedBackend = backendSelection.backend;
      if (!selectedBackend) {
        process.stderr.write(
          `Unknown backend "${backendSelection.requestedName}" from ${backendSourceLabel(backendSelection.source)}. Supported backends: ${listBackends().join(", ")}\n`,
        );
        process.exitCode = USAGE_ERROR;
        return;
      }

      const result = checkSpawnDependencies(selectedBackend.baseImage);
      if (!result.ok) {
        process.stderr.write(result.error + "\n");
        process.exitCode = ERROR;
        return;
      }

      const missingEnvVars = missingRequiredEnvVars(selectedBackend);
      const missingMounts = missingCredentialMounts(selectedBackend);
      if (missingEnvVars.length > 0 || missingMounts.length > 0) {
        process.stderr.write(
          formatMissingBackendAuthError(
            selectedBackend,
            missingEnvVars,
            missingMounts,
          ) + "\n",
        );
        process.exitCode = USAGE_ERROR;
        return;
      }

      const prompt = options?.prompt;
      if (!prompt || prompt.length === 0) {
        process.stderr.write(
          'march spawn dispatch requires --prompt <prompt> for the Codex lifecycle proof path.\n',
        );
        process.exitCode = USAGE_ERROR;
        return;
      }

      const taskType =
        options?.taskType?.trim() ||
        process.env.MARCH_TASK_TYPE?.trim() ||
        "unknown";
      const taskName =
        options?.taskName?.trim() ||
        process.env.MARCH_TASK_NAME?.trim() ||
        "unknown";
      // Profile is invoker-owned (no env fallback): a bare dispatch has no
      // Legate deployment profile, so it defaults to "unknown".
      const profile = options?.profile?.trim() || "unknown";

      // checkSpawnDependencies has already verified we're inside a git
      // repo; re-run `git rev-parse --show-toplevel` here to capture the
      // absolute repo root for the worktree + SpawnRecord modules.
      let repoRoot: string;
      try {
        repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
          encoding: "utf-8",
        }).trim();
      } catch (err) {
        process.stderr.write(
          `Failed to detect repo root: ${(err as Error).message}\n`,
        );
        process.exitCode = ERROR;
        return;
      }

      // Stage 2 (Worktree) — create branch + linked worktree. Failures
      // inside createSpawnWorktree self-roll-back before throwing;
      // failures at the subsequent SpawnRecord write roll back the
      // worktree + branch from the caller below.
      let worktree: SpawnWorktree;
      try {
        worktree = createSpawnWorktree(repoRoot);
      } catch (err) {
        const message =
          err instanceof WorktreeError ? err.message : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }

      const dispatchStartMs = Date.now();
      const dispatch = startDispatchSpan({
        traceKey: worktree.spawnId,
        rootName: "spawn.dispatch",
        attributes: {
          "march.profile": profile,
          "march.task.name": taskName,
          "march.task.type": taskType,
          "march.backend": selectedBackend.name,
          "march.spawn_id": worktree.spawnId,
        },
      });
      let dispatchExitCode: number | undefined;
      try {
      // Initial SpawnRecord write (FR-019, data-model `absent → created`).
      // On failure, roll back the branch + worktree so no residual state
      // survives the partial dispatch.
      try {
        writeInitialSpawnRecord({
          id: worktree.spawnId,
          repoPath: repoRoot,
          branch: worktree.branch,
          worktreePath: worktree.worktreePath,
          backend: selectedBackend.name,
        });
        updateSpawnRecordPrompt(worktree.spawnId, prompt);
      } catch (err) {
        removeSpawnRecord(worktree.spawnId);
        removeSpawnWorktree(repoRoot, worktree);
        const message =
          err instanceof SpawnRecordError
            ? err.message
            : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }

      // Stage 3 (Snapshot + Build) — assemble a temp build context from
      // the worktree's tracked files (minus the Snapshot Exclusion List),
      // generate the spawn Dockerfile, build the tagged image
      // `march-spawn-<id>`, and update the SpawnRecord with the resulting
      // imageId. Per the Dispatch Pipeline contract's "stage 7 Record
      // runs unconditionally" rule and the data-model `created → failed`
      // transition, any failure here transitions the SpawnRecord to
      // `"failed"` (preserved on disk for auditing), then rolls back the
      // image / worktree / branch in reverse order. The SpawnRecord file
      // itself is NOT deleted on Story 4 failures.
      try {
        const handle = createBuildContext(worktree.worktreePath);
        try {
          const dockerfilePath = writeSpawnDockerfile(
            handle.contextPath,
            selectedBackend.baseImage,
          );
          const imageTag = buildSpawnImage({
            spawnId: worktree.spawnId,
            contextPath: handle.contextPath,
            dockerfilePath,
          });
          updateSpawnRecordImageId(worktree.spawnId, imageTag);
        } finally {
          // Inner finally so the temp build-context dir is removed on both
          // the success and failure paths once docker has copied from it
          // (AS 4.x — "cleaned up on both success and failure").
          handle.cleanup();
        }
      } catch (err) {
        // Per the contract: transition the SpawnRecord to "failed" BEFORE
        // physical-artifact cleanup so that even if cleanup itself fails
        // partway through, the record reflects the failure for auditing.
        try {
          markSpawnRecordFailed(worktree.spawnId, {
            error: (err as Error).message,
          });
        } catch (markErr) {
          // The record may now be in an inconsistent state (still
          // "created" or partially written). Surface a clear warning but
          // continue with artifact cleanup — the operator still needs the
          // worktree / branch / image gone per FR-021.
          process.stderr.write(
            `warning: failed to transition spawn record to "failed" for spawn ${worktree.spawnId}: ${(markErr as Error).message}; the record file may be in an inconsistent state.\n`,
          );
        }

        // Reverse-order artifact cleanup: image (idempotent — no-op if
        // build never produced one) → worktree (also deletes the branch).
        // The SpawnRecord file is NOT removed — it stays on disk with
        // status "failed" so failure auditing remains possible.
        removeSpawnImage(worktree.spawnId);
        removeSpawnWorktree(repoRoot, worktree);

        const message =
          err instanceof SnapshotError ||
          err instanceof BuildError ||
          err instanceof SpawnRecordError
            ? err.message
            : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }

      // Stage 4 (Launch) — start the spawn container with the hardcoded
      // SPAWN_CONFIG security configuration, capture the container ID,
      // and transition the SpawnRecord from "created" to "running"
      // (FR-011 / FR-012 / FR-013, FR-019, AS 5.1–5.5, data-model
      // created → running).
      //
      // On any failure here (LaunchError from the container launch, or
      // SpawnRecordError from the running-record update), mirror Stage 3's
      // failure pattern: transition the SpawnRecord to "failed" (preserved
      // on disk for auditing per the contracts' "stage 7 Record runs
      // unconditionally" rule and SD-002), then run reverse-order cleanup
      // (container → image → worktree+branch) before exiting 1.
      // markSpawnRecordRunning failure after a successful launch still
      // calls removeSpawnContainer so a started container does not survive
      // a failed transition (SD-002).
      let containerId: string;
      try {
        containerId = dispatch.span("spawn.start", () => {
          const otelCtx = buildSpawnOtelContext({
            traceparent: dispatch.traceparent(),
            attributes: {
              "service.name": "march-spawn",
              "march.profile": profile,
              "march.task.name": taskName,
              "march.task.type": taskType,
              "march.backend": selectedBackend.name,
              "march.spawn_id": worktree.spawnId,
            },
          });
          const cid = createSpawnContainer({
            spawnId: worktree.spawnId,
            backend: selectedBackend,
            otel: otelCtx,
          });
          copyPromptToContainer(cid, prompt);
          if (otelCtx) copyOtelEmitterToContainer(cid);
          startSpawnContainer(cid);
          markSpawnRecordRunning(worktree.spawnId, cid);
          return cid;
        });
      } catch (err) {
        try {
          markSpawnRecordFailed(worktree.spawnId, {
            error: (err as Error).message,
          });
        } catch (markErr) {
          process.stderr.write(
            `warning: failed to transition spawn record to "failed" for spawn ${worktree.spawnId}: ${(markErr as Error).message}; the record file may be in an inconsistent state.\n`,
          );
        }
        // Reverse-order artifact cleanup. removeSpawnContainer is idempotent
        // (no-op if launch never produced a container), so it is safe to
        // call unconditionally on the failure path.
        removeSpawnContainer(worktree.spawnId);
        removeSpawnImage(worktree.spawnId);
        removeSpawnWorktree(repoRoot, worktree);

        const message =
          err instanceof LaunchError || err instanceof SpawnRecordError
            ? err.message
            : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
        return;
      }

      try {
        const waitResult = dispatch.span("spawn.end", () => {
          const result = waitForSpawnContainer(containerId);
          const out = readSpawnContainerLogs(containerId);
          fs.writeFileSync(spawnOutputPath(worktree.spawnId), out, "utf-8");
          markSpawnRecordStopped(worktree.spawnId, result.exitCode);
          if (out.length > 0) {
            process.stdout.write(out);
            if (!out.endsWith("\n")) process.stdout.write("\n");
          }
          return result;
        });
        dispatchExitCode = waitResult.exitCode;
        process.exitCode = waitResult.exitCode === 0 ? SUCCESS : ERROR;
      } catch (err) {
        try {
          markSpawnRecordFailed(worktree.spawnId, {
            error: (err as Error).message,
          });
        } catch (markErr) {
          process.stderr.write(
            `warning: failed to transition spawn record to "failed" for spawn ${worktree.spawnId}: ${(markErr as Error).message}; the record file may be in an inconsistent state.\n`,
          );
        }
        const message =
          err instanceof LaunchError || err instanceof SpawnRecordError
            ? err.message
            : (err as Error).message;
        process.stderr.write(message + "\n");
        process.exitCode = ERROR;
      }
      } finally {
        const outcome: "success" | "failure" =
          dispatchExitCode === 0 ? "success" : "failure";
        if (dispatchExitCode !== undefined) {
          dispatch.setAttributes({ "march.exit_code": dispatchExitCode });
        }
        dispatch.end({ error: outcome !== "success" });
        recordSpawnRun({
          backend: selectedBackend.name,
          taskType,
          profile,
          outcome,
          durationSeconds: (Date.now() - dispatchStartMs) / 1000,
        });
      }
      return;
    }
    console.log(
      "march spawn is not yet implemented. It will be available after Feature 2: Spawn Dispatch.",
    );
    process.exitCode = ERROR;
  });

/**
 * Walk commander's tree following positional tokens in argv to find the
 * deepest Command that exists. Used to scope the help we re-emit when
 * commander throws `commander.help` for a subcommand group whose stderr
 * help write was suppressed by our `configureOutput.writeErr` override.
 */
function findInvokedCommand(argv: readonly string[]): Command {
  let cur: Command = program;
  for (const arg of argv) {
    if (arg.startsWith("-")) continue;
    const child = cur.commands.find(
      (c) => c.name() === arg || c.aliases().includes(arg),
    );
    if (!child) break;
    cur = child;
  }
  return cur;
}

export async function runCli(argv: readonly string[] = process.argv): Promise<void> {
  // The OTEL lifecycle is owned here, in the CLI subsystem, so src/cli.ts stays
  // a pure bin wrapper. No-op unless MARCH_OTEL=1; the finally force-flushes
  // spans/metrics before the process exits — which happens as soon as runCli
  // returns, since the CLI does no further work.
  const otel = initOtel();
  try {
    await dispatchCli(argv);
  } finally {
    await otel.shutdown();
  }
}

async function dispatchCli(argv: readonly string[]): Promise<void> {
  try {
    await program.parseAsync([...argv]);
  } catch (err: unknown) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) {
        // Commander throws with exitCode 0 for any handled flag (e.g.
        // --version, --help); the corresponding output already went to stdout.
        commandHandled = true;
        process.exitCode = SUCCESS;
      } else if (err.code === "commander.help") {
        // Subcommand group invoked with no subcommand (e.g. `march legate`).
        // Commander emitted help to stderr, but our writeErr override
        // suppressed it — re-emit to stdout, scoped to the right command.
        commandHandled = true;
        findInvokedCommand(argv.slice(2)).outputHelp();
        process.exitCode = USAGE_ERROR;
      } else if (
        err.code === "commander.unknownCommand" ||
        err.code === "commander.excessArguments"
      ) {
        // Keep Commander's specific diagnostic and show help for the invoked command.
        commandHandled = true;
        process.stderr.write(err.message + "\n");
        findInvokedCommand(argv.slice(2)).outputHelp();
        process.exitCode = USAGE_ERROR;
      }
    }
    // Other Commander errors fall through to the !commandHandled block below.
  }

  // No command was handled: either no args given or an unrecognised command.
  if (!commandHandled) {
    const unknownCmd = argv.slice(2).find((arg) => !arg.startsWith("-"));
    if (unknownCmd) {
      process.stderr.write(`error: unknown command '${unknownCmd}'\n`);
    }
    program.outputHelp();
    process.exitCode = USAGE_ERROR;
  }
}
