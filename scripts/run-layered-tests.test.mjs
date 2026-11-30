/**
 * @l0 @deterministic @ci
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  findUnlayeredTestFiles,
  findUntaggedCandidateTestFiles,
  formatSkipReport,
  layerCommandContract,
  noLayerReason,
  selectLayerTestFiles,
  summarizeVitestReport,
} from "./run-layered-tests.mjs";

const tmpDirs = [];
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const runnerPath = path.join(scriptDir, "run-layered-tests.mjs");

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "march-layered-tests-"));
  tmpDirs.push(root);

  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content);
  }

  return root;
}

function taggedTest(tags) {
  return `/**
 * ${tags}
 */
import { describe, it } from "vitest";

describe("fixture", () => {
  it("passes", () => {});
});
`;
}

const untaggedTest = `import { describe, it } from "vitest";

describe("fixture", () => {
  it("passes", () => {});
});
`;

// A leading block whose only annotation is a non-taxonomy JSDoc tag. The
// literal `@vitest-environment` token is avoided here because vitest's own
// environment scanner would try to honor it against this test file.
const nonTaxonomyTaggedTest = `/**
 * @fileoverview shared fixture
 */
import { describe, it } from "vitest";

describe("fixture", () => {
  it("passes", () => {});
});
`;

describe("layered test command contract", () => {
  afterEach(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  it("maps each staged npm script to one layer scope plus deterministic CI axes", () => {
    expect(layerCommandContract()).toEqual({
      "test:l0": {
        layer: "l0",
        scope: "@l0",
        requiredTags: ["@deterministic", "@ci"],
        excludedPath: "tests/quarantine/",
      },
      "test:l1": {
        layer: "l1",
        scope: "@l1",
        requiredTags: ["@deterministic", "@ci"],
        excludedPath: "tests/quarantine/",
      },
      "test:l2-cassette": {
        layer: "l2-cassette",
        scope: "@l2",
        requiredTags: ["@deterministic", "@ci"],
        excludedPath: "tests/quarantine/",
      },
      "test:l3-cassette": {
        layer: "l3-cassette",
        scope: "@l3",
        requiredTags: ["@deterministic", "@ci"],
        excludedPath: "tests/quarantine/",
      },
    });
  });

  it("exposes every staged script through npm with local deterministic commands", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
    const stagedScripts = [
      "test:l0",
      "test:l1",
      "test:l2-cassette",
      "test:l3-cassette",
    ];

    for (const scriptName of stagedScripts) {
      expect(packageJson.scripts[scriptName]).toMatch(
        /^node scripts\/run-layered-tests\.mjs /,
      );
      expect(packageJson.scripts[scriptName]).not.toMatch(
        /\b(docker|curl|ssh|gh|refresh)\b/,
      );
    }
  });

  it("runs npm test as the sequential fail-fast aggregate over the non-empty staged scripts", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );

    // test:l3-cassette is in the aggregate exactly when an @l3 test exists:
    // an empty layer fails, and an @l3 test nothing schedules never runs.
    const hasL3 = selectLayerTestFiles(repoRoot, "l3-cassette").length > 0;
    expect(packageJson.scripts.test).toBe(
      hasL3
        ? "npm run test:l0 && npm run test:l1 && npm run test:l2-cassette && npm run test:l3-cassette"
        : "npm run test:l0 && npm run test:l1 && npm run test:l2-cassette",
    );
    expect(packageJson.scripts.test).not.toMatch(/\b(vitest|node|npx)\b/);
  });

  it("keeps the aggregate build to npm pretest without per-layer build hooks", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );

    expect(packageJson.scripts.pretest).toBe("npm run build");
    expect(packageJson.scripts.typecheck).toBe("tsc --noEmit");
    expect(packageJson.scripts["pretest:l0"]).toBeUndefined();
    expect(packageJson.scripts["pretest:l1"]).toBeUndefined();
    expect(packageJson.scripts["pretest:l2-cassette"]).toBeUndefined();
    expect(packageJson.scripts["pretest:l3-cassette"]).toBeUndefined();
  });

  it("selects exactly the intended deterministic CI scope for every layer", () => {
    const root = makeRepo({
      "src/l0.test.ts": taggedTest("@l0 @deterministic @ci"),
      "src/l1.test.ts": taggedTest("@l1 @deterministic @ci"),
      "src/l2.test.ts": taggedTest("@l2 @deterministic @ci"),
      "src/l3.test.ts": taggedTest("@l3 @deterministic @ci"),
      "src/l0-scheduled.test.ts": taggedTest("@l0 @deterministic @scheduled"),
      "src/l1-stochastic.test.ts": taggedTest("@l1 @stochastic @ci"),
    });

    expect(selectLayerTestFiles(root, "l0")).toEqual(["src/l0.test.ts"]);
    expect(selectLayerTestFiles(root, "l1")).toEqual(["src/l1.test.ts"]);
    expect(selectLayerTestFiles(root, "l2-cassette")).toEqual([
      "src/l2.test.ts",
    ]);
    expect(selectLayerTestFiles(root, "l3-cassette")).toEqual([
      "src/l3.test.ts",
    ]);
  });

  it("selects L0 files from @l0 @deterministic @ci leading tags", () => {
    const root = makeRepo({
      "src/l0.test.ts": taggedTest("@l0 @deterministic @ci"),
      "src/l1.test.ts": taggedTest("@l1 @deterministic @ci"),
    });

    expect(selectLayerTestFiles(root, "l0")).toEqual(["src/l0.test.ts"]);
  });

  it("moves selection between L0 and L1 when the leading layer tag changes", () => {
    const root = makeRepo({
      "src/retagged.test.ts": taggedTest("@l0 @deterministic @ci"),
    });
    const fixturePath = path.join(root, "src/retagged.test.ts");

    expect(selectLayerTestFiles(root, "l0")).toEqual(["src/retagged.test.ts"]);
    expect(selectLayerTestFiles(root, "l1")).toEqual([]);

    fs.writeFileSync(fixturePath, taggedTest("@l1 @deterministic @ci"));

    expect(selectLayerTestFiles(root, "l0")).toEqual([]);
    expect(selectLayerTestFiles(root, "l1")).toEqual(["src/retagged.test.ts"]);
  });

  it("excludes stochastic and scheduled files from deterministic PR gate layers", () => {
    const root = makeRepo({
      "src/stochastic.test.ts": taggedTest("@l0 @stochastic @ci"),
      "src/scheduled.test.ts": taggedTest("@l1 @deterministic @scheduled"),
    });

    expect(selectLayerTestFiles(root, "l0")).toEqual([]);
    expect(selectLayerTestFiles(root, "l1")).toEqual([]);
    expect(selectLayerTestFiles(root, "l2-cassette")).toEqual([]);
    expect(selectLayerTestFiles(root, "l3-cassette")).toEqual([]);
  });

  it("includes tagged script tests in the deterministic aggregate surface", () => {
    const root = makeRepo({
      "scripts/contract.test.mjs": taggedTest("@l0 @deterministic @ci"),
    });

    expect(selectLayerTestFiles(root, "l0")).toEqual([
      "scripts/contract.test.mjs",
    ]);
  });

  it("excludes tests/quarantine before tag-based selection for every layer", () => {
    const root = makeRepo({
      "tests/quarantine/l0.test.ts": taggedTest("@l0 @deterministic @ci"),
      "tests/quarantine/l1.test.ts": taggedTest("@l1 @deterministic @ci"),
      "tests/quarantine/l2.test.ts": taggedTest("@l2 @deterministic @ci"),
      "tests/quarantine/l3.test.ts": taggedTest("@l3 @deterministic @ci"),
      "tests/quarantine/untagged.test.ts": untaggedTest,
    });

    expect(findUntaggedCandidateTestFiles(root)).toEqual([]);
    expect(selectLayerTestFiles(root, "l0")).toEqual([]);
    expect(selectLayerTestFiles(root, "l1")).toEqual([]);
    expect(selectLayerTestFiles(root, "l2-cassette")).toEqual([]);
    expect(selectLayerTestFiles(root, "l3-cassette")).toEqual([]);
  });

  it("detects untagged non-quarantined candidate test files before selection", () => {
    const root = makeRepo({
      "src/untagged.test.ts": untaggedTest,
      "src/missing-axis.test.ts": taggedTest("@l0 @ci"),
      "tests/quarantine/untagged.test.ts": untaggedTest,
    });

    expect(findUntaggedCandidateTestFiles(root)).toEqual([
      "src/untagged.test.ts",
    ]);
    expect(selectLayerTestFiles(root, "l0")).toEqual([]);
  });

  it("flags a leading block with no recognized taxonomy tag as untagged", () => {
    const root = makeRepo({
      "src/env-only.test.mjs": nonTaxonomyTaggedTest,
      "src/missing-axis.test.ts": taggedTest("@l0 @ci"),
      "src/l0.test.ts": taggedTest("@l0 @deterministic @ci"),
    });

    // A block carrying only a non-taxonomy JSDoc tag has no taxonomy tag, so
    // it would be silently omitted from every layer — the guard must catch it.
    // A partial-but-recognized tuple (`@l0 @ci`) is not "untagged"; the
    // in-no-layer guard (`findUnlayeredTestFiles`) is what reports it.
    expect(findUntaggedCandidateTestFiles(root)).toEqual([
      "src/env-only.test.mjs",
    ]);
  });

  it("exits non-zero with bounded diagnostics for an untagged matched file", () => {
    const root = makeRepo({
      "src/untagged.test.ts": untaggedTest,
      "src/tagged.test.ts": taggedTest("@l0 @deterministic @ci"),
    });
    const result = spawnSync("node", [runnerPath, "l0"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "test:l0: refused to run: 1 test file(s) outside tests/quarantine/ are in no layer.",
    );
    expect(result.stderr).toContain(
      "test:l0: src/untagged.test.ts has no recognized taxonomy tag block.",
    );
    expect(result.stderr).not.toContain("src/tagged.test.ts");
  });

  it("caps per-file diagnostics and summarizes the remainder", () => {
    const files = {};
    const untaggedCount = 55;
    for (let i = 0; i < untaggedCount; i += 1) {
      files[`src/untagged-${String(i).padStart(2, "0")}.test.ts`] = untaggedTest;
    }
    const root = makeRepo(files);
    const result = spawnSync("node", [runnerPath, "l0"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `test:l0: refused to run: ${untaggedCount} test file(s) outside tests/quarantine/ are in no layer.`,
    );
    const listedLines = result.stderr
      .split("\n")
      .filter((line) => line.includes("has no recognized taxonomy tag block."));
    expect(listedLines).toHaveLength(50);
    expect(result.stderr).toContain(
      "test:l0: … and 5 more file(s) in no layer not listed.",
    );
  });

  it("fails an empty layer instead of passing it", () => {
    const root = makeRepo({
      "src/only-l1.test.ts": taggedTest("@l1 @deterministic @ci"),
    });

    const result = spawnSync("node", [runnerPath, "l0"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "test:l0: no @l0 @deterministic @ci test files selected outside tests/quarantine/; an empty layer is not a pass.",
    );
    expect(result.stdout).not.toContain("passes empty");
  });

  it("gives the missing tag for each file that no layer selects", () => {
    expect(noLayerReason(taggedTest("@l2 @deterministic @ci"))).toBeNull();
    expect(noLayerReason(untaggedTest)).toBe(
      "has no recognized taxonomy tag block",
    );
    expect(noLayerReason(taggedTest("@l2"))).toBe(
      "is in no layer: missing @deterministic, @ci",
    );
    expect(noLayerReason(taggedTest("@l1 @stochastic @ci"))).toBe(
      "is in no layer: missing @deterministic (tagged @stochastic)",
    );
    expect(noLayerReason(taggedTest("@l0 @deterministic @scheduled"))).toBe(
      "is in no layer: missing @ci (tagged @scheduled)",
    );
    expect(noLayerReason(taggedTest("@deterministic @ci"))).toBe(
      "is in no layer: missing a scope tag (@l0, @l1, @l2, @l3)",
    );
  });

  it("lists partly tagged, stochastic and scheduled files as in no layer, outside quarantine only", () => {
    const root = makeRepo({
      "src/l2-only.test.ts": taggedTest("@l2"),
      "src/stochastic.test.ts": taggedTest("@l1 @stochastic @ci"),
      "src/scheduled.test.mjs": taggedTest("@l0 @deterministic @scheduled"),
      "src/fine.test.ts": taggedTest("@l0 @deterministic @ci"),
      "tests/quarantine/scheduled.test.ts": taggedTest("@l0 @deterministic @scheduled"),
    });

    expect(findUnlayeredTestFiles(root)).toEqual([
      {
        path: "src/l2-only.test.ts",
        reason: "is in no layer: missing @deterministic, @ci",
      },
      {
        path: "src/scheduled.test.mjs",
        reason: "is in no layer: missing @ci (tagged @scheduled)",
      },
      {
        path: "src/stochastic.test.ts",
        reason: "is in no layer: missing @deterministic (tagged @stochastic)",
      },
    ]);
  });

  it("refuses to run any layer while a file is in no layer, naming the file and the reason", () => {
    const root = makeRepo({
      "src/l2-only.test.ts": taggedTest("@l2"),
      "src/l0.test.ts": taggedTest("@l0 @deterministic @ci"),
    });

    const result = spawnSync("node", [runnerPath, "l0"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "test:l0: src/l2-only.test.ts is in no layer: missing @deterministic, @ci.",
    );
    expect(result.stderr).not.toContain("src/l0.test.ts");
  });

  it("every test file in this repo is in a layer", () => {
    expect(findUnlayeredTestFiles(repoRoot)).toEqual([]);
  });
});

describe("layer skip report", () => {
  afterEach(() => {
    // rmSync removes the node_modules symlink, not what it points to.
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  const root = path.join(path.sep, "repo");
  const report = {
    testResults: [
      {
        name: path.join(root, "src", "ran.test.ts"),
        assertionResults: [{ status: "passed" }, { status: "passed" }],
      },
      {
        name: path.join(root, "src", "sqlite.test.ts"),
        assertionResults: [{ status: "skipped" }, { status: "skipped" }],
      },
      {
        name: path.join(root, "src", "partial.test.ts"),
        assertionResults: [
          { status: "passed" },
          { status: "pending" },
          { status: "todo" },
          { status: "failed" },
        ],
      },
    ],
  };

  it("counts what ran and what skipped, per file", () => {
    const summary = summarizeVitestReport(report, root);

    expect(summary.passed).toBe(3);
    expect(summary.failed).toBe(1);
    expect(summary.notRun).toBe(4);
    expect(summary.skippedFiles.map((file) => file.path)).toEqual([
      "src/sqlite.test.ts",
    ]);
    expect(summary.partlySkippedFiles.map((file) => file.path)).toEqual([
      "src/partial.test.ts",
    ]);
  });

  it("treats a file with no tests as one that ran nothing", () => {
    const summary = summarizeVitestReport(
      { testResults: [{ name: path.join(root, "empty.test.ts"), assertionResults: [] }] },
      root,
    );

    expect(summary.skippedFiles.map((file) => file.path)).toEqual([
      "empty.test.ts",
    ]);
  });

  it("prints the totals and names each skipped file", () => {
    const lines = formatSkipReport("test:l1", summarizeVitestReport(report, root));

    expect(lines).toEqual([
      "test:l1: 3 passed, 1 failed, 4 skipped across 3 file(s).",
      "test:l1: 1 file(s) ran no tests:",
      "test:l1:   src/sqlite.test.ts (2 skipped)",
      "test:l1: 1 file(s) skipped some tests:",
      "test:l1:   src/partial.test.ts (2 skipped, 2 ran)",
    ]);
  });

  // The real vitest, with its real JSON reporter, against fixture files in a
  // throwaway repo, so a reporter flag or format change fails here.
  function repoWithVitestFixture(body) {
    const root = makeRepo({
      "package.json": JSON.stringify({ type: "module", scripts: { "test:vitest": "vitest run" } }),
      "src/l1.test.ts": `/**
 * @l1 @deterministic @ci
 */
import { describe, it } from "vitest";

${body}
`,
    });
    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"), "dir");
    return root;
  }

  // Runs the layer runner (node -> npm -> vitest) in its own process group
  // with a deadline: on expiry the whole group is killed and the test fails
  // with a timeout instead of waiting forever.
  const RUNNER_DEADLINE_MS = 45_000;
  function runL1(root, env) {
    const childEnv = { ...process.env, ...env };
    delete childEnv.GITHUB_STEP_SUMMARY;
    return new Promise((resolve, reject) => {
      const child = spawn("node", [runnerPath, "l1"], {
        cwd: root,
        env: childEnv,
        detached: process.platform !== "win32",
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      const timer = setTimeout(() => {
        try {
          process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
        } catch {
          // already gone
        }
        reject(new Error(`layer runner exceeded ${RUNNER_DEADLINE_MS} ms\n${stdout}${stderr}`));
      }, RUNNER_DEADLINE_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
  }

  const wholeFileSkip = `describe.skip("needs a capability", () => {
  it("would run", () => {});
});`;

  it("reports a whole-file skip and passes when skips are allowed", async () => {
    const result = await runL1(repoWithVitestFixture(wholeFileSkip), {
      MARCH_TEST_FORBID_SKIPPED_FILES: "",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("test:l1: 0 passed, 0 failed, 1 skipped across 1 file(s).");
    expect(result.stdout).toContain("test:l1:   src/l1.test.ts (1 skipped)");
  }, 60_000);

  it("fails a whole-file skip when MARCH_TEST_FORBID_SKIPPED_FILES is set", async () => {
    const result = await runL1(repoWithVitestFixture(wholeFileSkip), {
      MARCH_TEST_FORBID_SKIPPED_FILES: "1",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "test:l1: 1 file(s) ran no tests while MARCH_TEST_FORBID_SKIPPED_FILES is set",
    );
  }, 60_000);

  it("allows a partly skipped file when MARCH_TEST_FORBID_SKIPPED_FILES is set", async () => {
    const result = await runL1(
      repoWithVitestFixture(`describe("partly", () => {
  it("runs", () => {});
  it.skip("skips", () => {});
});`),
      { MARCH_TEST_FORBID_SKIPPED_FILES: "1" },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("test:l1: 1 passed, 0 failed, 1 skipped across 1 file(s).");
    expect(result.stdout).toContain("test:l1:   src/l1.test.ts (1 skipped, 1 ran)");
  }, 60_000);

  it("counts a selected file the report omits as one that ran nothing", () => {
    const summary = summarizeVitestReport({ testResults: [] }, root, ["src/missing.test.ts"]);

    expect(summary.skippedFiles.map((file) => file.path)).toEqual(["src/missing.test.ts"]);
  });

  it("CI forbids whole-file skips on the legs where every file must run", () => {
    const ci = fs.readFileSync(
      path.join(repoRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    const forbids = ci.match(/MARCH_TEST_FORBID_SKIPPED_FILES: .+/g) ?? [];

    expect(forbids.length).toBeGreaterThanOrEqual(3);
    for (const line of forbids) {
      expect(line).toContain("matrix.node-version != 20");
    }
    expect(ci).toContain("npm run test:taxonomy");
    // The l3-cassette job runs exactly when an @l3 test exists (see the
    // npm test aggregate check above).
    const hasL3 = selectLayerTestFiles(repoRoot, "l3-cassette").length > 0;
    expect(/run: npm run test:l3-cassette/.test(ci)).toBe(hasL3);
  });
});
