/**
 * @l0 @deterministic @ci
 *
 * `readSpawnContainerLogs(containerId, { stderrPath })`: the same `docker logs`
 * call saves the container's stderr to a file while the returned stdout is
 * unchanged. `node:child_process` is mocked at `execFileSync`; the stand-in
 * writes the "container stderr" to the descriptor it is handed, as the real
 * child would.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMock = vi.hoisted(() => ({
  execFileSync: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFileSync: childProcessMock.execFileSync,
}));

import { readSpawnContainerLogs, SPAWN_STDERR_MAX_BYTES } from "./container-launch.js";

beforeEach(() => {
  childProcessMock.execFileSync.mockReset();
});

describe("readSpawnContainerLogs with stderrPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "container-stderr-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Stand in for `docker logs`: stdout returned, stderr written to the descriptor it was given. */
  function dockerLogs(stdout: string, stderr: string, fail?: Error): void {
    childProcessMock.execFileSync.mockImplementationOnce((_bin: string, _args: string[], opts: { stdio: unknown[] }) => {
      const fd = opts.stdio[2];
      if (typeof fd === "number") fs.writeSync(fd, stderr);
      if (fail) throw fail;
      return Buffer.from(stdout);
    });
  }

  it("returns the same stdout and saves stderr from the same docker logs call", () => {
    const file = path.join(dir, "nested", "spawn-stderr.log");
    dockerLogs("Olympia\n", "warning: x\n");
    expect(readSpawnContainerLogs("container-id", { stderrPath: file })).toBe("Olympia\n");
    expect(childProcessMock.execFileSync).toHaveBeenCalledTimes(1);
    expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
      "docker",
      ["logs", "container-id"],
      expect.objectContaining({ stdio: ["ignore", "pipe", expect.any(Number)] }),
    );
    expect(fs.readFileSync(file, "utf-8")).toBe("warning: x\n");
  });

  it("keeps the last SPAWN_STDERR_MAX_BYTES after a marker that says how much was dropped", () => {
    const file = path.join(dir, "spawn-stderr.log");
    dockerLogs("", "x".repeat(10) + "y".repeat(SPAWN_STDERR_MAX_BYTES));
    readSpawnContainerLogs("container-id", { stderrPath: file });
    expect(fs.readFileSync(file, "utf-8")).toBe(
      `[march: 10 earlier bytes of stderr dropped; the last ${SPAWN_STDERR_MAX_BYTES} are kept]\n` + "y".repeat(SPAWN_STDERR_MAX_BYTES),
    );
  });

  it("still reads stdout when the stderr file cannot be opened", () => {
    const blocker = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocker, "");
    childProcessMock.execFileSync.mockReturnValueOnce(Buffer.from("Olympia\n"));
    expect(readSpawnContainerLogs("container-id", { stderrPath: path.join(blocker, "spawn-stderr.log") })).toBe("Olympia\n");
    expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
      "docker",
      ["logs", "container-id"],
      expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }),
    );
  });

  it("names the saved file, and never quotes it, when the read fails", () => {
    const file = path.join(dir, "spawn-stderr.log");
    dockerLogs("", "agent: secret-ish diagnostic\nError: No such container: container-id\n", Object.assign(new Error("Command failed: docker logs container-id"), { status: 1 }));
    let message = "";
    try {
      readSpawnContainerLogs("container-id", { stderrPath: file });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(`docker logs failed for "container-id" (exit 1); its stderr is saved in ${file}`);
    expect(fs.readFileSync(file, "utf-8")).toContain("No such container");
  });

  it("does not quote stderr in the LaunchError when the file could not be opened either", () => {
    const blocker = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocker, "");
    childProcessMock.execFileSync.mockImplementationOnce(() => {
      // As Node builds it: the piped stderr is appended to the message.
      throw Object.assign(new Error("Command failed: docker logs container-id\nagent: diagnostic\n"), {
        status: 1,
        stderr: Buffer.from("agent: diagnostic\n"),
      });
    });
    let message = "";
    try {
      readSpawnContainerLogs("container-id", { stderrPath: path.join(blocker, "spawn-stderr.log") });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('docker logs failed for "container-id" (exit 1)');
    expect(message).not.toContain("agent: diagnostic");
  });

  it("saves the file owner-only", () => {
    const file = path.join(dir, "spawn-stderr.log");
    dockerLogs("", "warning\n");
    readSpawnContainerLogs("container-id", { stderrPath: file });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
