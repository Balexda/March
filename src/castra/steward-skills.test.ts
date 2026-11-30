/**
 * @l1 @deterministic @ci
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildStewardSettings,
  ensureStewardSkills,
  recordStewardSession,
  stewardSessionFilePath,
  stewardSettingsPath,
  stewardSkillsRoot,
  stewardPluginDir,
  STEWARD_PLUGIN_NAME,
} from "./steward-skills.js";
import { STEWARD_REVIEW_VERDICTS } from "../herald/events.js";
import { NEEDS_STEERING_LABEL, NEEDS_STEERING_LABEL_SPEC } from "../shared/steering.js";

const prevOverride = process.env.MARCH_STEWARD_SKILLS_DIR;

afterEach(() => {
  if (prevOverride === undefined) delete process.env.MARCH_STEWARD_SKILLS_DIR;
  else process.env.MARCH_STEWARD_SKILLS_DIR = prevOverride;
});

describe("stewardSkillsRoot", () => {
  it("defaults to ~/.march/steward", () => {
    delete process.env.MARCH_STEWARD_SKILLS_DIR;
    expect(stewardSkillsRoot()).toBe(path.join(os.homedir(), ".march", "steward"));
  });

  it("honors the MARCH_STEWARD_SKILLS_DIR override", () => {
    process.env.MARCH_STEWARD_SKILLS_DIR = "/custom/steward";
    expect(stewardSkillsRoot()).toBe("/custom/steward");
  });
});

describe("ensureStewardSkills", () => {
  it("materializes the steward-pr skill as the march-steward plugin and is idempotent", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-skills-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;
    // A legacy --add-dir layout from an older Castra is removed.
    const legacy = path.join(root, ".claude", "skills", "steward-pr", "SKILL.md");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "old");

    const returned = await ensureStewardSkills();
    expect(returned).toBe(root);
    expect(fs.existsSync(path.join(root, ".claude"))).toBe(false);

    expect(stewardPluginDir()).toBe(path.join(root, "plugin"));
    const manifest = JSON.parse(
      await fsp.readFile(path.join(root, "plugin", ".claude-plugin", "plugin.json"), "utf-8"),
    );
    expect(manifest.name).toBe(STEWARD_PLUGIN_NAME);

    const skillPath = path.join(root, "plugin", "skills", "steward-pr", "SKILL.md");
    const body = await fsp.readFile(skillPath, "utf-8");
    expect(body).toContain("name: steward-pr");
    expect(body).toContain("## Summary");
    expect(body).toContain("## Validation");

    // Re-running overwrites cleanly rather than throwing.
    await expect(ensureStewardSkills()).resolves.toBe(root);
    expect(fs.existsSync(skillPath)).toBe(true);

    await fsp.rm(root, { recursive: true, force: true });
  });

  it("ships the review and publish skills with the commands that report to Herald", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-skills-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;
    try {
      await ensureStewardSkills();
      const skill = (name: string) => fsp.readFile(path.join(root, "plugin", "skills", name, "SKILL.md"), "utf-8");

      const review = await skill("steward-review");
      expect(review).toContain("name: steward-review");
      expect(review).toContain("march steward report review --verdict");
      for (const verdict of STEWARD_REVIEW_VERDICTS) expect(review).toContain(`\`${verdict}\``);
      // The review ends at the verdict: publication is a separate, later request.
      expect(review).toContain("Do not commit,\npush or open a pull request in this turn.");
      expect(review).not.toMatch(/gh pr create|git push|git commit/);

      const publish = await skill("steward-pr");
      expect(publish).toContain("name: steward-pr");
      for (const step of ["git commit -m", "git push -u origin", "gh pr create --title", "march steward report published", "PR: <url>"]) {
        expect(publish).toContain(step);
      }
      expect(publish).toContain("`<verb>: <concise goal>`");
      expect(publish).toContain(NEEDS_STEERING_LABEL);
      expect(publish).toContain(`--color ${NEEDS_STEERING_LABEL_SPEC.color}`);
      expect(publish).toContain(NEEDS_STEERING_LABEL_SPEC.description);
      // Neither skill speaks the retired receipt or marker protocol.
      for (const body of [review, publish]) expect(body).not.toMatch(/PR-TITLE:|PR-BODY-BEGIN|REVIEW <receipt|STEERING:/);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("provisions the self-report hook + a settings.json that wires it (#371)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-skills-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;

    await ensureStewardSkills();

    const hookPath = path.join(root, "hooks", "steward-report.mjs");
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(await fsp.readFile(hookPath, "utf-8")).toContain("steward-report");

    const settings = JSON.parse(await fsp.readFile(stewardSettingsPath(), "utf-8"));
    // Both turn-boundary events fire the shipped hook by absolute path.
    for (const event of ["Notification", "Stop"]) {
      const command = settings.hooks[event][0].hooks[0].command;
      expect(command).toContain("steward-report.mjs");
      expect(command).toContain(hookPath);
    }

    await fsp.rm(root, { recursive: true, force: true });
  });
});

describe("buildStewardSettings", () => {
  it("restores the shim path for Claude commands after shell startup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "host's steward "));
    try {
      const envFile = path.join(root, "claude.env");
      const env = { ...process.env, CLAUDE_ENV_FILE: envFile };
      const settings = buildStewardSettings(root);
      const shellOptions = { env, encoding: "utf8" as const, timeout: 5_000 };
      execFileSync("sh", ["-c", settings.hooks.SessionStart[0].hooks[0].command], shellOptions);
      const result = execFileSync("sh", ["-c",
        'PATH=/usr/bin; . "$CLAUDE_ENV_FILE"; printf "%s" "$PATH"',
      ], shellOptions);
      expect(result).toBe(`${path.join(root, "bin")}:/usr/bin`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("wires Notification + Stop to the hook script under the given root", () => {
    const settings = buildStewardSettings("/srv/steward");
    const expected = `node '${path.join("/srv/steward", "hooks", "steward-report.mjs")}'`;
    expect(settings.hooks.Notification[0].hooks[0].command).toBe(expected);
    expect(settings.hooks.Stop[0].hooks[0].command).toBe(expected);
  });

  it("carries the compaction + prompt-cache env tuning", () => {
    expect(buildStewardSettings("/srv/steward", {}).env).toEqual({
      CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
      CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "100000",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
    });
  });

  it("writes no env block when the operator disables the tuning", () => {
    const settings = buildStewardSettings("/srv/steward", {
      MARCH_SESSION_COMPACTION: "0",
    });
    expect(settings).not.toHaveProperty("env");
  });
});

describe("recordStewardSession", () => {
  it("writes a per-worktree sidecar with profile/sliceId/heraldUrl", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-sessions-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;

    recordStewardSession({
      worktreePath: "/repos/feature-march-spawn-x",
      profile: "march",
      sliceId: "slice-7",
      heraldUrl: "http://herald:9099",
    });

    const file = stewardSessionFilePath("/repos/feature-march-spawn-x");
    // Keyed by the full-path hash, with the basename kept as a readable prefix.
    expect(path.basename(file)).toMatch(/^feature-march-spawn-x-[0-9a-f]{12}\.json$/);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({
      profile: "march",
      sliceId: "slice-7",
      heraldUrl: "http://herald:9099",
    });

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("records the dispatch attempt id, and leaves out one that is not an attempt id", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-sessions-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;
    const read = (worktreePath: string) => JSON.parse(fs.readFileSync(stewardSessionFilePath(worktreePath), "utf-8"));

    recordStewardSession({
      worktreePath: "/repos/feature-attempt", profile: "march", sliceId: "slice-7",
      attemptId: "0b9f6d1c-5a0e-4f0e-9c1d-2b7a3c4d5e6f", heraldUrl: "http://herald:9099",
    });
    expect(read("/repos/feature-attempt")).toEqual({
      profile: "march",
      sliceId: "slice-7",
      attemptId: "0b9f6d1c-5a0e-4f0e-9c1d-2b7a3c4d5e6f",
      heraldUrl: "http://herald:9099",
    });

    // The value is echoed to Herald, so anything else is dropped, not written.
    for (const attemptId of ["", "has space", "a/b", "x".repeat(129)]) {
      recordStewardSession({
        worktreePath: "/repos/feature-bad-attempt", profile: "march", sliceId: "slice-7", attemptId,
        heraldUrl: "http://herald:9099",
      });
      expect(read("/repos/feature-bad-attempt")).toEqual({
        profile: "march", sliceId: "slice-7", heraldUrl: "http://herald:9099",
      });
    }

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keys distinct worktree paths with the same basename to distinct files (collision fix)", () => {
    // Two repos/profiles launching the same branch name → same basename, but the
    // full paths differ, so the sidecars must not collide and overwrite.
    const a = stewardSessionFilePath("/repos/march/feature-smithy-forge-01");
    const b = stewardSessionFilePath("/repos/smithy/feature-smithy-forge-01");
    expect(a).not.toBe(b);
    // ...and the keying is deterministic for a given path.
    expect(stewardSessionFilePath("/repos/march/feature-smithy-forge-01")).toBe(a);
  });

  it("prunes sidecars older than the TTL on the next write", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-sessions-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;

    // A stale sidecar from a long-gone session, backdated well past the TTL.
    const stale = stewardSessionFilePath("/repos/feature-ancient");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "{}", "utf-8");
    const old = Date.now() / 1000 - 30 * 24 * 60 * 60; // 30 days ago (seconds)
    fs.utimesSync(stale, old, old);

    // Any fresh write triggers the GC.
    recordStewardSession({
      worktreePath: "/repos/feature-fresh",
      profile: "march",
      sliceId: "slice-1",
      heraldUrl: "http://herald:9099",
    });

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(stewardSessionFilePath("/repos/feature-fresh"))).toBe(true);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is a no-op without a sliceId (nothing to tag)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "steward-sessions-"));
    process.env.MARCH_STEWARD_SKILLS_DIR = root;

    recordStewardSession({ worktreePath: "/repos/feature-x", profile: "march" });
    expect(fs.existsSync(stewardSessionFilePath("/repos/feature-x"))).toBe(false);

    fs.rmSync(root, { recursive: true, force: true });
  });
});
