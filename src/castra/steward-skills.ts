import fs from "node:fs/promises";
import fsSync from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHeraldUrl } from "../herald/service/client.js";
import { sessionCompactionSettings } from "../shared/claude-session-env.js";
import { resolveTesseraPort } from "../tessera/config.js";

/**
 * Steward skill + hook provisioning.
 *
 * Steward (the Hatchery "manager") sessions open every automated PR. We want
 * them to follow a single, versioned PR convention regardless of which target
 * repo they check out, so we ship `steward-*` skills (currently just
 * `steward-pr`) as a session-only Claude Code plugin, `march-steward`, loaded
 * via `--plugin-dir` (forwarded through agent-deck's `--extra-arg`; see
 * `buildLaunchArgs`). Skills resolve namespaced: `march-steward:steward-pr`.
 *
 * `--plugin-dir <root>/plugin` adds the skills WITHOUT relocating the host
 * `~/.claude` config, so the steward keeps the operator's credentials. It used
 * to be `--add-dir <root>`, but Claude Code 2.1.326 started showing an
 * "Adding a new directory … trust?" dialog for every `--add-dir` directory not
 * already trusted. The dialog defaults to "No, exit" and sits in the composer of
 * the idle steward, so agent-deck refused every manager-prompt send with
 * "composer is occupied or unreadable" (#608). `--plugin-dir`, like
 * `--settings`, is explicit per-session operator input and shows no dialog. The
 * directory must exist before the session launches, so
 * {@link ensureStewardSkills} runs at Castra serve startup.
 *
 * Steward self-report (#371): the same root also carries the `Notification` +
 * `Stop` hook (`hooks/steward-report.mjs`) and a generated `settings.json` that
 * wires it. The settings file is loaded via `claude --settings` (see
 * `buildLaunchArgs`); on each turn boundary the hook reads the steward's last
 * message, classifies it (awaiting_input / reported / working), and POSTs a
 * report to Herald so the legate can escalate a steward parked on a human. The
 * hook needs the slice id / profile / Herald URL to tag its report — Castra
 * writes them per-session into `<root>/sessions/<worktree-dir>.json` at launch
 * (see {@link recordStewardSession}), keyed by the worktree the hook runs in.
 * The same record carries the dispatch attempt id for `march steward report`.
 */

const REL_SKILL_MARKER = path.join("skills", "steward-pr", "SKILL.md");

/** Name of the session-only plugin carrying the steward skills. Skills load
 *  namespaced under it, e.g. `march-steward:steward-pr`. */
export const STEWARD_PLUGIN_NAME = "march-steward";

/**
 * The shared steward root: the plugin dir, the self-report hook, its
 * `settings.json`, and the per-session sidecars. Override with `MARCH_STEWARD_SKILLS_DIR`
 * (e.g. in tests); defaults to `~/.march/steward`, mirroring the other
 * `~/.march/<service>` data dirs. The path is consumed by the `claude` process
 * running on the host tmux server; Castra's HOME is bind-mounted at the
 * identical absolute path, so `os.homedir()` resolves the same in-container.
 */
export function stewardSkillsRoot(): string {
  const override = process.env.MARCH_STEWARD_SKILLS_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".march", "steward");
}

/** The plugin directory `--plugin-dir` points at:
 *  `<root>/plugin/{.claude-plugin/plugin.json, skills/**}`. A subdirectory, so
 *  the plugin carries only the skills and not the hook, settings or sidecars. */
export function stewardPluginDir(): string {
  return path.join(stewardSkillsRoot(), "plugin");
}

/** Absolute path of the generated steward `settings.json` (loaded via `claude
 *  --settings`). It wires the steward self-report Notification/Stop hook and
 *  the compaction/prompt-cache `env` tuning. */
export function stewardSettingsPath(): string {
  return path.join(stewardSkillsRoot(), "settings.json");
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

/** Agent-deck runs this wrapper in the host pane on every start. */
export function stewardLaunchWrapper(): string {
  const launcher = path.join(stewardSkillsRoot(), "bin", "steward-launch");
  return `${shellQuote(launcher)} ${resolveTesseraPort()} {command}`;
}

/** Directory holding the per-session launch sidecars the report hook reads. */
export function stewardSessionsDir(): string {
  return path.join(stewardSkillsRoot(), "sessions");
}

/**
 * Per-session sidecar path. Keyed by a hash of the FULL (resolved) worktree
 * path — the one identifier both sides share without any env-var propagation
 * through agent-deck/tmux: Castra writes it from the launch `worktreePath`, the
 * hook re-derives it from its `cwd` (which is that worktree). A bare
 * `basename` would collide across repos/profiles launching the same branch name
 * (`feature-<branch>`) and make the hook post the WRONG `{profile, sliceId}`
 * for an active session; hashing the full path makes the mapping injective. The
 * basename is kept as a readable prefix. If the two paths ever disagree (e.g. a
 * symlink), the hook simply misses and skips — a benign no-report, never a
 * mis-tagged one. Must stay byte-identical to the hook's `sessionFileFor`
 * (`src/templates/steward/hooks/steward-report.mjs`).
 */
export function stewardSessionFilePath(worktreePath: string): string {
  const resolved = path.resolve(worktreePath);
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 12);
  return path.join(stewardSessionsDir(), `${path.basename(resolved)}-${hash}.json`);
}

/** Sidecars older than this are GC'd on the next write (well beyond any
 *  plausible live steward session, so an active session is never pruned). */
const STEWARD_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Best-effort age-based GC of the sessions dir so it can't grow without bound
 * (one sidecar accumulates per distinct worktree ever launched). Unlinks files
 * whose mtime is older than {@link STEWARD_SESSION_TTL_MS}. Fully swallowed —
 * pruning must never break a launch.
 */
function pruneStaleStewardSessions(dir: string, now: number): void {
  let names: string[];
  try {
    names = fsSync.readdirSync(dir);
  } catch {
    return; // dir missing — nothing to prune
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      if (now - fsSync.statSync(file).mtimeMs > STEWARD_SESSION_TTL_MS) {
        fsSync.unlinkSync(file);
      }
    } catch {
      // racing removal / transient stat error — skip this entry
    }
  }
}

/**
 * The steward `settings.json` content: a `Notification` + `Stop` hook, each
 * invoking the shipped `steward-report.mjs` by absolute path, plus an `env`
 * block tuning Claude Code's compaction and prompt-cache lifetime so an idle
 * steward compacts before its cache goes cold (see
 * `src/shared/claude-session-env.ts`; omitted when the operator disables it).
 * Pure + exported so the wiring is unit-testable without touching the
 * filesystem.
 */
export function buildStewardSettings(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
  env?: Record<string, string>;
} {
  const script = path.join(root, "hooks", "steward-report.mjs");
  const entry = [{ hooks: [{ type: "command" as const, command: `node ${shellQuote(script)}` }] }];
  // Claude sources CLAUDE_ENV_FILE for Bash tool calls after shell startup.
  const prepend = `export PATH=${shellQuote(path.join(root, "bin"))}:"$PATH"`;
  const command = `[ -z "$CLAUDE_ENV_FILE" ] || printf '%s\\n' ${shellQuote(prepend)} >> "$CLAUDE_ENV_FILE"`;
  return {
    hooks: {
      Notification: entry,
      Stop: entry,
      SessionStart: [{ hooks: [{ type: "command", command }] }],
    },
    ...sessionCompactionSettings(env),
  };
}

/** The shape of a dispatch attempt id, as Hatchery's `POST /spawns` accepts it. */
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Record the launch-time context the report hook echoes back: profile, slice
 * id, and the Herald URL to POST to. Best-effort and synchronous (the launch
 * path is sync) — a write failure must never break a launch. A no-op without a
 * slice id (nothing to tag) or worktree path (no key).
 *
 * `attemptId` is the dispatch attempt this session was launched for. `march
 * steward report` sends it with each typed result, so Herald can refuse one
 * from a Steward whose slice has since been dispatched again. It is written
 * only when it has the attempt-id shape; a record without it still reports.
 */
export function recordStewardSession(input: {
  readonly worktreePath: string;
  readonly profile: string;
  readonly sliceId?: string;
  readonly attemptId?: string;
  /** Defaults to {@link resolveHeraldUrl} (the deterministic localhost port). */
  readonly heraldUrl?: string;
}): void {
  if (!input.worktreePath || !input.sliceId) return;
  try {
    const dir = stewardSessionsDir();
    fsSync.mkdirSync(dir, { recursive: true });
    pruneStaleStewardSessions(dir, Date.now());
    const payload = {
      profile: input.profile,
      sliceId: input.sliceId,
      ...(typeof input.attemptId === "string" && ATTEMPT_ID.test(input.attemptId) && { attemptId: input.attemptId }),
      heraldUrl: input.heraldUrl ?? resolveHeraldUrl(process.env),
    };
    fsSync.writeFileSync(
      stewardSessionFilePath(input.worktreePath),
      JSON.stringify(payload),
      "utf-8",
    );
  } catch {
    // Best-effort — see doc comment.
  }
}

/**
 * Locate the bundled steward template directory (the one that contains
 * `skills/steward-pr/SKILL.md`). Tries paths relative to this module so it
 * resolves both from source (`src/castra/steward-skills.ts` → `src/templates/
 * steward`) and when bundled (`dist/cli.js` → `../src/templates/steward`, since
 * `package.json#files` ships `src/templates`). Mirrors `findTemplateDir` in
 * `src/legate/init.ts`.
 */
async function findStewardTemplateDir(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "templates", "steward"),
    path.join(here, "..", "templates", "steward"),
    path.join(here, "..", "src", "templates", "steward"),
    path.join(here, "..", "..", "src", "templates", "steward"),
    path.join(here, "..", "..", "..", "src", "templates", "steward"),
  ];
  for (const c of candidates) {
    try {
      await fs.access(path.join(c, REL_SKILL_MARKER));
      return c;
    } catch {
      // try next
    }
  }
  throw new Error(
    `Cannot locate steward template dir. Searched:\n  ${candidates.join("\n  ")}`,
  );
}

/**
 * Materialize the shipped steward skills as the `march-steward` plugin under
 * `<stewardSkillsRoot>/plugin/`, the self-report hook into `<root>/hooks/`, and
 * the generated `settings.json` that wires it, so a session launched with
 * `--plugin-dir <root>/plugin` (skills) and `--settings <root>/settings.json`
 * (hook) finds them. Idempotent and overwriting: the template is the source of
 * truth, so a re-run refreshes any edited skill/hook. Returns the root that was
 * provisioned.
 */
export async function ensureStewardSkills(): Promise<string> {
  const root = stewardSkillsRoot();
  const templateDir = await findStewardTemplateDir();
  // Wipe-then-copy so a skill/hook deleted/renamed in the shipped template does
  // not linger — `fs.cp` overwrites but never prunes. The destination is
  // March-owned (~/.march/steward), so the wipe is safe. The legacy
  // `<root>/.claude/skills` layout (the old `--add-dir` load) goes too.
  await fs.rm(path.join(root, ".claude"), { recursive: true, force: true });
  const pluginDir = stewardPluginDir();
  await fs.rm(pluginDir, { recursive: true, force: true });
  await fs.mkdir(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  await fs.writeFile(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify(
      {
        name: STEWARD_PLUGIN_NAME,
        description: "March steward skills (PR conventions for automated steward sessions).",
      },
      null,
      2,
    ) + "\n",
    "utf-8",
  );
  await fs.cp(path.join(templateDir, "skills"), path.join(pluginDir, "skills"), {
    recursive: true,
    force: true,
  });

  // Steward self-report hook (#371) + the settings.json that loads it.
  const hooksDest = path.join(root, "hooks");
  await fs.rm(hooksDest, { recursive: true, force: true });
  await fs.mkdir(hooksDest, { recursive: true });
  await fs.cp(path.join(templateDir, "hooks"), hooksDest, { recursive: true, force: true });
  await fs.writeFile(
    stewardSettingsPath(),
    JSON.stringify(buildStewardSettings(root), null, 2) + "\n",
    "utf-8",
  );
  const bin = path.join(root, "bin");
  await fs.mkdir(bin, { recursive: true });
  for (const name of ["gh", "git", "steward-launch"]) {
    const staging = await fs.mkdtemp(path.join(bin, ".install-"));
    try {
      const executable = path.join(staging, name);
      await fs.copyFile(path.join(templateDir, "bin", name), executable);
      await fs.chmod(executable, 0o755);
      await fs.rename(executable, path.join(bin, name));
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }
  return root;
}
