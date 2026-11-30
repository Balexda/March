/**
 * @l1 @deterministic @ci
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { inlineCode, isGitBranchName, shellArgument } from "./git-branch-name.js";

const VALID = [
  "main", "release", "release/2026.11", "feature/smithy/forge/hello", "release/été", "日本語",
  "fix/$(id)", "a'b", "a\"b", "a`b", "a;b|c&d", "x@y", "a{b}", "v1.locked/x", "a".repeat(255),
];
const INVALID = [
  "", " ", "bad name", "tab\tname", "a\u007fb", "-x", "--force", "HEAD", "@", "a@{b", "a..b",
  "/a", "a/", "a//b", "a.", ".a", "a/.b", "a.lock", "a/b.lock", "a.lock/b",
  "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a".repeat(256), "é".repeat(128),
];

describe("isGitBranchName", () => {
  it.each(VALID)("accepts %j", (name) => expect(isGitBranchName(name)).toBe(true));
  it.each(INVALID)("refuses %j", (name) => expect(isGitBranchName(name)).toBe(false));

  it("agrees with `git check-ref-format --branch` on every name within the length limit", () => {
    const git = (name: string): boolean => {
      try {
        // Outside a repository, so `@{-1}` and the like are not expanded.
        execFileSync("git", ["check-ref-format", "--branch", name], { cwd: "/", stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    };
    for (const name of [...VALID, ...INVALID]) {
      // The byte limit is ours (GitHub's), not Git's; an empty argument is a usage
      // error; and `@` means HEAD only inside a repository.
      if (name === "" || name === "@" || Buffer.byteLength(name) > 255) continue;
      expect([name, isGitBranchName(name)]).toEqual([name, git(name)]);
    }
  });
});

describe("shellArgument", () => {
  it("leaves a plain value bare and single-quotes anything else", () => {
    expect(shellArgument("release/2026.11")).toBe("release/2026.11");
    expect(shellArgument("release/été")).toBe("'release/été'");
    expect(shellArgument("fix/$(id)")).toBe("'fix/$(id)'");
    expect(shellArgument("a'b")).toBe("'a'\\''b'");
  });

  it("round-trips through a POSIX shell as one argument", () => {
    for (const value of ["release/été", "fix/$(id)", "a'b", "a\"b`c;d|e&f", "x y"]) {
      const out = execFileSync("sh", ["-c", `printf '%s' ${shellArgument(value)}`], { encoding: "utf-8" });
      expect(out).toBe(value);
    }
  });
});

describe("inlineCode", () => {
  it("fences with one more backtick than the text holds", () => {
    expect(inlineCode("release")).toBe("`release`");
    expect(inlineCode("a`b")).toBe("``a`b``");
    expect(inlineCode("a``b`c")).toBe("```a``b`c```");
    expect(inlineCode("`edge`")).toBe("`` `edge` ``");
  });
});
