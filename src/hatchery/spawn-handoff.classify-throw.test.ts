/**
 * @l0 @deterministic @ci
 *
 * The class and fixed text a failed service spawn reports for an error with no
 * class attached at its throw site. The real-Docker lane
 * (`service/serve-spawn.integration.test.ts`) causes each of these for real;
 * this pins the mapping where that lane skips (no daemon, no node:sqlite).
 */
import { describe, expect, it } from "vitest";
import { classifyLaunchThrow, HatcherySpawnError, integrationFailureReason, StewardApplyError } from "./spawn-handoff.js";
import { integrationDiagnostic } from "./integration-outcome.js";
import { HatcheryGitHubError } from "./github-read.js";
import { BuildError } from "../spawn/snapshot-build.js";
import { LaunchError } from "../spawn/container-launch.js";
import { SpawnRecordError } from "../brood/spawn-record.js";
import { CastraClientError } from "../castra/client.js";

describe("classifyLaunchThrow", () => {
  it("names the failure from the error type, not its message", () => {
    expect(classifyLaunchThrow(new BuildError("x"), "image_build")).toMatchObject({ class: "docker_error", retry: "auto" });
    expect(classifyLaunchThrow(new LaunchError("x"), "container_run")).toMatchObject({ class: "docker_error" });
    expect(classifyLaunchThrow(new SpawnRecordError("x"), "record_init")).toMatchObject({ class: "persistence" });
    expect(classifyLaunchThrow(new CastraClientError("x"), "manager_launch")).toMatchObject({ class: "castra_error" });
    expect(classifyLaunchThrow(new HatcheryGitHubError("tessera:unconfigured"), "pin_base"))
      .toEqual({ class: "auth", retry: "auto", reason: "tessera:unconfigured" });
    expect(classifyLaunchThrow(new HatcheryGitHubError("tessera:unreachable"), "pin_base"))
      .toEqual({ class: "tessera_unreachable", retry: "auto", reason: "tessera:unreachable" });
  });

  it("reads the Steward launch stage as Castra's, or a collision when the branch exists", () => {
    expect(classifyLaunchThrow(new HatcherySpawnError("Castra session launch failed: boom"), "manager_launch"))
      .toMatchObject({ class: "castra_error" });
    expect(classifyLaunchThrow(new HatcherySpawnError("fatal: a branch named 'feature/x' already exists"), "manager_launch"))
      .toMatchObject({ class: "branch_collision", retry: "auto" });
  });

  it("keeps a class the throw site attached", () => {
    const err = new HatcherySpawnError("exited 3", { class: "agent_declined", retry: "until_input_changes", reason: "agent_declined" });
    expect(classifyLaunchThrow(err, "container_run")).toMatchObject({ class: "agent_declined", retry: "until_input_changes" });
  });

  it("is `other` for an unknown error before the patch, and leaves later stages to the integration reason", () => {
    expect(classifyLaunchThrow(new Error("?"), "image_build")).toMatchObject({ class: "other" });
    expect(classifyLaunchThrow(new Error("?"), "patch_extract")).toBeUndefined();
  });
});

describe("integrationFailureReason", () => {
  const applyError = new StewardApplyError({ spawnId: "s", status: "failed", touchedPaths: [], diagnostic: "integration_target_unavailable" }, false);

  it("is spawn_failed before the worker produced a patch, even for a Steward-target check while pinning the base", () => {
    expect(integrationFailureReason(new BuildError("x"), "image_build", false)).toBe("spawn_failed");
    expect(integrationFailureReason(applyError, "pin_base", false)).toBe("spawn_failed");
  });

  it("is spawn_failed (Hatchery's storage) for a spawn-record write that fails after a valid patch, not extraction_rejected", () => {
    expect(integrationFailureReason(new SpawnRecordError("x"), "patch_extract", false)).toBe("spawn_failed");
    expect(classifyLaunchThrow(new SpawnRecordError("x"), "patch_extract")).toMatchObject({ class: "persistence" });
  });

  it("is patch_conflict for an apply failure, handoff_failed for the send, extraction_rejected for a missing or refused patch", () => {
    expect(integrationFailureReason(applyError, "patch_apply", false)).toBe("patch_conflict");
    expect(integrationFailureReason(new Error("?"), "steward_send", false)).toBe("handoff_failed");
    expect(integrationFailureReason(new HatcherySpawnError("Spawn produced no committed patch"), "patch_extract", false))
      .toBe("extraction_rejected");
  });

  it("is timeout whenever the deadline expired", () => {
    expect(integrationFailureReason(applyError, "patch_apply", true)).toBe("timeout");
    expect(integrationFailureReason(new Error("?"), "container_run", true)).toBe("timeout");
  });
});

describe("integrationDiagnostic", () => {
  it("gives a spawn_failed outcome its class's fixed text, and every other reason its own", () => {
    expect(integrationDiagnostic("spawn_failed", "docker_error")).toBe("Docker could not build or run the worker container.");
    expect(integrationDiagnostic("spawn_failed", "agent_declined")).toBe("The agent made no change and declined the task.");
    expect(integrationDiagnostic("spawn_failed")).toBe("The spawn failed before the worker produced a patch.");
    expect(integrationDiagnostic("extraction_rejected", "docker_error")).toBe("Spawn output did not yield an eligible patch.");
  });
});
