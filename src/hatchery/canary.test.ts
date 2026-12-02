/**
 * @l0 @deterministic @ci
 */
import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canaryLine,
  canaryReason,
  canaryTask,
  CANARY_FILE,
  classOfEnding,
  classOfThrow,
  patchCarriesCanaryLine,
  runCanarySpawn,
} from "./canary.js";
import { claudeCodeBackend } from "../spawn/backends.js";
import { LaunchError } from "../spawn/container-launch.js";
import { BuildError } from "../spawn/snapshot-build.js";
import { launchFailureFromReason } from "./launch-failure.js";
import type { SpawnWorkerOutcome } from "./spawn-handoff.js";

function ended(ending: SpawnWorkerOutcome["ending"]): SpawnWorkerOutcome {
  return { exitCode: 0, logs: "", retrieval: { status: "absent" }, agentFailureReason: "none", patchEligible: false, ending };
}

function produced(text: string): SpawnWorkerOutcome {
  const bytes = Buffer.from(text);
  return ended({
    kind: "patch_produced",
    patchFile: { kind: "entry", type: 0, bytes },
    metadata: { byteLength: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") },
  });
}

const patch = (line: string) => [
  `diff --git a/${CANARY_FILE} b/${CANARY_FILE}`,
  `--- a/${CANARY_FILE}`,
  `+++ b/${CANARY_FILE}`,
  "@@ -1,3 +1,4 @@",
  " # March canary",
  `+${line}`,
  "",
].join("\n");

describe("canary classification", () => {
  it("asks for one named line, and passes only on a patch adding exactly it", () => {
    expect(canaryTask("ab12")).toContain(canaryLine("ab12"));
    expect(patchCarriesCanaryLine(patch(canaryLine("ab12")), "ab12")).toBe(true);
    expect(patchCarriesCanaryLine(patch(canaryLine("other")), "ab12")).toBe(false);
    // The line in another file, even one whose name starts with the canary file's, does not count.
    const elsewhere = (file: string) => patch(canaryLine("ab12")).replaceAll(`a/${CANARY_FILE}`, `a/${file}`).replaceAll(`b/${CANARY_FILE}`, `b/${file}`);
    expect(patchCarriesCanaryLine(elsewhere(`${CANARY_FILE}.bak`), "ab12")).toBe(false);
    expect(patchCarriesCanaryLine(`${elsewhere("notes.md")}${patch("unrelated")}`, "ab12")).toBe(false);
    expect(patchCarriesCanaryLine(`${elsewhere("notes.md")}${patch(canaryLine("ab12"))}`, "ab12")).toBe(true);
  });

  it("checks the patch file as a spawn does, then the line", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "canary-unit-"));
    try {
      fs.writeFileSync(path.join(repo, CANARY_FILE), "# March canary\n");
      expect(classOfEnding(produced(patch(canaryLine("ab12"))), "ab12", repo)).toBeNull();
      expect(classOfEnding(produced(patch("something else")), "ab12", repo))
        .toEqual({ cls: "extraction_rejected", detail: "canary_line_missing" });
      // The file does not match the result's metadata: rejected before the line is looked at.
      const mismatched = produced(patch(canaryLine("ab12")));
      expect(classOfEnding({ ...mismatched, ending: { ...mismatched.ending, metadata: { byteLength: 1, sha256: "0".repeat(64) } } } as SpawnWorkerOutcome, "ab12", repo))
        .toEqual({ cls: "extraction_rejected", detail: null });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("a failed ending keeps the class a real spawn gets; a clean decline is agent_declined", () => {
    expect(classOfEnding(ended({ kind: "failed", failure: launchFailureFromReason("auth") }), "n", "/nowhere")).toEqual({ cls: "auth", detail: null });
    expect(classOfEnding(ended({ kind: "failed", failure: launchFailureFromReason("result_absent") }), "n", "/nowhere")).toEqual({ cls: "result_missing", detail: null });
    expect(classOfEnding(ended({ kind: "no_changes" }), "n", "/nowhere")).toEqual({ cls: "agent_declined", detail: null });
  });

  it("a thrown Docker error is docker_error, a timeout is timeout, anything else is other", () => {
    expect(classOfThrow(new BuildError("docker build failed"), "image_build")).toBe("docker_error");
    expect(classOfThrow(new LaunchError("docker create failed"), "container_run")).toBe("docker_error");
    expect(classOfThrow(new LaunchError(`docker wait timed out for "x" after 5s; container was removed`), "container_run")).toBe("timeout");
    expect(classOfThrow(Object.assign(new Error("deadline"), { code: "ETIMEDOUT" }), "container_run")).toBe("timeout");
    expect(classOfThrow(new Error("boom"), "image_build")).toBe("other");
  });

  it("the reason is the class's fixed text, never the error", () => {
    expect(canaryReason("docker_error")).toBe("Docker could not build or run the worker container.");
    expect(canaryReason(null)).toMatch(/canary line/);
  });

  it("a backend without its credential reports auth without starting anything", async () => {
    const result = await runCanarySpawn({ backend: claudeCodeBackend, env: { PATH: process.env.PATH } });
    expect(result).toMatchObject({ backend: "claude-code", ok: false, class: "auth", detail: "credential_missing", stage: null, exitCode: null });
    expect(result.spawnId).toMatch(/^canary-\d{8}-[0-9a-f]{6}$/);
  });
});
