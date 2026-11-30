import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TAXONOMY_AXES } from "./test-taxonomy.mjs";

const LAYERS = {
  l0: { scope: "@l0", script: "test:l0" },
  l1: { scope: "@l1", script: "test:l1" },
  "l2-cassette": { scope: "@l2", script: "test:l2-cassette" },
  "l3-cassette": { scope: "@l3", script: "test:l3-cassette" },
};

const REQUIRED_TAGS = ["@deterministic", "@ci"];
const SCOPE_TAGS = Object.values(LAYERS).map((layer) => layer.scope);
// Set in CI on the legs where every file is expected to run (see ci.yml). A
// file whose tests all skipped there fails the layer instead of passing quietly.
const FORBID_SKIPPED_FILES_ENV = "MARCH_TEST_FORBID_SKIPPED_FILES";
// vitest's JSON reporter statuses for a test that did not run.
const NOT_RUN_STATUSES = new Set(["skipped", "pending", "todo", "disabled"]);
const TEST_FILE_RE = /\.test\.(?:mjs|ts)$/;
const IGNORED_DIRS = new Set([".git", "dist", "node_modules"]);
const QUARANTINE_PREFIX = "tests/quarantine/";
// Shares Feature 1's tag vocabulary so the guard classifies against the same
// taxonomy the whole-repo lint enforces, rather than any bare `@`-token.
const TAXONOMY_TAGS = new Set(Object.values(TAXONOMY_AXES).flat());
// Bound the per-file diagnostic output so a large drift cannot flood CI logs,
// matching scripts/docs-contracts/check.mjs.
const MAX_DIAGNOSTICS = 50;

function toPosixPath(value) {
  return value.split(path.sep).join("/");
}

function walkTestFiles(rootDir, dir = rootDir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        walkTestFiles(rootDir, path.join(dir, entry.name), out);
      }
      continue;
    }

    if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(toPosixPath(path.relative(rootDir, path.join(dir, entry.name))));
    }
  }

  return out.sort();
}

function leadingCommentBlock(source) {
  const trimmed = source.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith("/**")) {
    return "";
  }

  const end = trimmed.indexOf("*/");
  return end === -1 ? "" : trimmed.slice(0, end + 2);
}

function tagsInLeadingBlock(source) {
  const block = leadingCommentBlock(source);
  return new Set(block.match(/@[a-z0-9-]+/g) ?? []);
}

// A candidate is classifiable only when its leading block carries at least one
// recognized taxonomy tag. A block with only non-taxonomy annotations (e.g.
// `@vitest-environment jsdom`) is unclassified: it would be excluded from every
// layer, so the guard must treat it as untagged and fail loudly rather than let
// the file be silently omitted.
function hasRecognizedTaxonomyTag(source) {
  for (const tag of tagsInLeadingBlock(source)) {
    if (TAXONOMY_TAGS.has(tag)) {
      return true;
    }
  }
  return false;
}

function isQuarantined(relativePath) {
  return toPosixPath(relativePath).startsWith(QUARANTINE_PREFIX);
}

export function findUntaggedCandidateTestFiles(rootDir) {
  return walkTestFiles(rootDir).filter((relativePath) => {
    if (isQuarantined(relativePath)) {
      return false;
    }

    const source = fs.readFileSync(path.join(rootDir, relativePath), "utf8");
    return !hasRecognizedTaxonomyTag(source);
  });
}

export function selectLayerTestFiles(rootDir, layerName) {
  const layer = LAYERS[layerName];
  if (!layer) {
    throw new Error(`Unknown test layer: ${layerName}`);
  }

  return walkTestFiles(rootDir).filter((relativePath) => {
    if (isQuarantined(relativePath)) {
      return false;
    }

    const source = fs.readFileSync(path.join(rootDir, relativePath), "utf8");
    const tags = tagsInLeadingBlock(source);
    return (
      tags.has(layer.scope) && REQUIRED_TAGS.every((tag) => tags.has(tag))
    );
  });
}

export function layerCommandContract() {
  return Object.fromEntries(
    Object.entries(LAYERS).map(([layerName, config]) => [
      config.script,
      {
        layer: layerName,
        scope: config.scope,
        requiredTags: [...REQUIRED_TAGS],
        excludedPath: QUARANTINE_PREFIX,
      },
    ]),
  );
}

// Why a non-quarantined test file is in no layer, or null when some layer
// selects it. Mirrors `selectLayerTestFiles`: a layer needs its scope tag plus
// every REQUIRED_TAGS entry.
export function noLayerReason(source) {
  const tags = tagsInLeadingBlock(source);
  if (![...tags].some((tag) => TAXONOMY_TAGS.has(tag))) {
    return "has no recognized taxonomy tag block";
  }

  const missing = [];
  if (!SCOPE_TAGS.some((tag) => tags.has(tag))) {
    missing.push(`a scope tag (${SCOPE_TAGS.join(", ")})`);
  }
  for (const required of REQUIRED_TAGS) {
    if (!tags.has(required)) {
      const axis = Object.values(TAXONOMY_AXES).find((axisTags) =>
        axisTags.includes(required),
      );
      const instead = (axis ?? []).filter((tag) => tags.has(tag));
      missing.push(
        instead.length > 0
          ? `${required} (tagged ${instead.join(", ")})`
          : required,
      );
    }
  }

  return missing.length === 0
    ? null
    : `is in no layer: missing ${missing.join(", ")}`;
}

export function findUnlayeredTestFiles(rootDir) {
  const out = [];
  for (const relativePath of walkTestFiles(rootDir)) {
    if (isQuarantined(relativePath)) {
      continue;
    }
    const source = fs.readFileSync(path.join(rootDir, relativePath), "utf8");
    const reason = noLayerReason(source);
    if (reason) {
      out.push({ path: relativePath, reason });
    }
  }
  return out;
}

export function countQuarantinedTestFiles(rootDir) {
  return walkTestFiles(rootDir).filter(isQuarantined).length;
}

// Per-file tallies from vitest's JSON reporter output. Paths are made
// repo-relative so the report reads the same locally and in CI. A selected
// file the report does not mention counts as one that ran no tests.
export function summarizeVitestReport(report, rootDir, selected = []) {
  const files = [];
  for (const result of report?.testResults ?? []) {
    const counts = { passed: 0, failed: 0, notRun: 0 };
    for (const assertion of result.assertionResults ?? []) {
      if (assertion.status === "passed") {
        counts.passed += 1;
      } else if (NOT_RUN_STATUSES.has(assertion.status)) {
        counts.notRun += 1;
      } else {
        counts.failed += 1;
      }
    }
    const name = String(result.name ?? "");
    const relative = path.isAbsolute(name)
      ? toPosixPath(path.relative(rootDir, name))
      : toPosixPath(name);
    files.push({ path: relative, ...counts });
  }
  const reported = new Set(files.map((file) => file.path));
  for (const relativePath of selected) {
    if (!reported.has(relativePath)) {
      files.push({ path: relativePath, passed: 0, failed: 0, notRun: 0 });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  const total = (key) => files.reduce((sum, file) => sum + file[key], 0);
  return {
    files,
    passed: total("passed"),
    failed: total("failed"),
    notRun: total("notRun"),
    // A file that ran nothing: every test skipped, or no tests at all.
    skippedFiles: files.filter((file) => file.passed + file.failed === 0),
    partlySkippedFiles: files.filter(
      (file) => file.notRun > 0 && file.passed + file.failed > 0,
    ),
  };
}

export function formatSkipReport(script, summary) {
  const lines = [
    `${script}: ${summary.passed} passed, ${summary.failed} failed, ${summary.notRun} skipped across ${summary.files.length} file(s).`,
  ];
  if (summary.skippedFiles.length > 0) {
    lines.push(`${script}: ${summary.skippedFiles.length} file(s) ran no tests:`);
    for (const file of summary.skippedFiles.slice(0, MAX_DIAGNOSTICS)) {
      lines.push(`${script}:   ${file.path} (${file.notRun} skipped)`);
    }
  }
  if (summary.partlySkippedFiles.length > 0) {
    lines.push(
      `${script}: ${summary.partlySkippedFiles.length} file(s) skipped some tests:`,
    );
    for (const file of summary.partlySkippedFiles.slice(0, MAX_DIAGNOSTICS)) {
      lines.push(
        `${script}:   ${file.path} (${file.notRun} skipped, ${file.passed + file.failed} ran)`,
      );
    }
  }
  return lines;
}

function formatStepSummary(script, summary) {
  const rows = [
    `### ${script}`,
    "",
    `${summary.passed} passed, ${summary.failed} failed, ${summary.notRun} skipped across ${summary.files.length} file(s).`,
    "",
  ];
  const skipped = [...summary.skippedFiles, ...summary.partlySkippedFiles];
  if (skipped.length > 0) {
    rows.push("| File | Skipped | Ran |", "| --- | ---: | ---: |");
    for (const file of skipped.slice(0, MAX_DIAGNOSTICS)) {
      rows.push(
        `| \`${file.path}\` | ${file.notRun} | ${file.passed + file.failed} |`,
      );
    }
    rows.push("");
  }
  return `${rows.join("\n")}\n`;
}

function envFlag(name) {
  const value = process.env[name];
  return value !== undefined && value !== "" && value !== "0";
}

function runLayer(layerName, rootDir = process.cwd()) {
  const layer = LAYERS[layerName];
  if (!layer) {
    console.error(
      `Unknown test layer "${layerName}". Expected one of: ${Object.keys(LAYERS).join(", ")}`,
    );
    return 2;
  }

  const unlayered = findUnlayeredTestFiles(rootDir);
  if (unlayered.length > 0) {
    console.error(
      `${layer.script}: refused to run: ${unlayered.length} test file(s) outside ${QUARANTINE_PREFIX} are in no layer.`,
    );
    for (const file of unlayered.slice(0, MAX_DIAGNOSTICS)) {
      console.error(`${layer.script}: ${file.path} ${file.reason}.`);
    }
    const undiagnosed = unlayered.length - MAX_DIAGNOSTICS;
    if (undiagnosed > 0) {
      console.error(
        `${layer.script}: … and ${undiagnosed} more file(s) in no layer not listed.`,
      );
    }
    console.error(
      `${layer.script}: tag each file "<scope> @deterministic @ci", or move it under ${QUARANTINE_PREFIX}.`,
    );
    return 1;
  }

  const quarantined = countQuarantinedTestFiles(rootDir);
  console.log(
    `${layer.script}: every test file outside ${QUARANTINE_PREFIX} is in a layer (${quarantined} quarantined).`,
  );

  const selected = selectLayerTestFiles(rootDir, layerName);
  if (selected.length === 0) {
    console.error(
      `${layer.script}: no ${layer.scope} @deterministic @ci test files selected outside ${QUARANTINE_PREFIX}; an empty layer is not a pass.`,
    );
    return 1;
  }

  console.log(
    `${layer.script}: running ${selected.length} ${layer.scope} @deterministic @ci test file(s) outside ${QUARANTINE_PREFIX}.`,
  );

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "march-layer-report-"));
  const reportPath = path.join(reportDir, "vitest.json");
  try {
    const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
    const result = spawnSync(
      npmCommand,
      [
        "run",
        "test:vitest",
        "--",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${reportPath}`,
        ...selected,
      ],
      { cwd: rootDir, stdio: "inherit" },
    );

    if (result.error) {
      console.error(`${layer.script}: failed to launch npm test runner`);
      console.error(result.error.message);
      return 1;
    }

    const status = result.status ?? 1;
    if (!fs.existsSync(reportPath)) {
      console.error(
        `${layer.script}: vitest wrote no JSON report, so what ran is unknown.`,
      );
      return status === 0 ? 1 : status;
    }

    const summary = summarizeVitestReport(
      JSON.parse(fs.readFileSync(reportPath, "utf8")),
      rootDir,
      selected,
    );
    for (const line of formatSkipReport(layer.script, summary)) {
      console.log(line);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        formatStepSummary(layer.script, summary),
      );
    }

    if (envFlag(FORBID_SKIPPED_FILES_ENV) && summary.skippedFiles.length > 0) {
      console.error(
        `${layer.script}: ${summary.skippedFiles.length} file(s) ran no tests while ${FORBID_SKIPPED_FILES_ENV} is set; every file must run on this leg.`,
      );
      return status === 0 ? 1 : status;
    }

    return status;
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath === modulePath) {
  process.exitCode = runLayer(process.argv[2]);
}
