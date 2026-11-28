// Static analysis for the classes of defect that LLM reviewers kept finding
// one PR at a time. The rule set is deliberately narrow: each rule maps to a
// recurring review finding, and none is stylistic. Violations that predate the
// linter are recorded in eslint-suppressions.json (`npm run lint:baseline`), so
// `npm run lint` fails only on new ones.
import tseslint from "typescript-eslint";

// Most of src/ runs inside a long-lived Fastify service or the legate tick. A
// blocking call there stalls every request and every profile, so sync child
// processes are banned outside the one-shot paths below (use the async form
// with a timeout).
const SERVICE_PATHS = ["src/**/*.ts"];

// One-shot operator commands and test helpers: nothing else is waiting on the
// event loop, so a blocking call is acceptable there.
const ONE_SHOT_PATHS = [
  "src/cli/**",
  "src/stack/**",
  "src/doctor/**",
  "src/testing/**",
  "src/shared/deps.ts",
  "src/legate/init.ts",
  "src/legate/profile-register.ts",
];

const TEST_FILES = ["**/*.test.ts", "**/*.test.mjs", "tests/**"];

// The fetch rule looks only at the direct properties of the options argument:
// a `signal` key or an options spread there passes; a `signal` or spread nested
// deeper (inside `headers`, say) does not, and neither does a literal
// `signal: null` or `signal: undefined`. A call whose only argument is a
// spread, `fetch(...args)`, is a pass-through wrapper and is left alone. A type
// wrapper around the options (`as`, `satisfies`, `!`) is looked through.
//
// This is a syntactic check, not a proof: it cannot see whether a variable
// passed as the options, or a spread, really carries a signal.

// An options object literal that carries a signal directly, or spreads one in.
const OPTIONS_WITH_SIGNAL =
  "ObjectExpression:has(> :matches(SpreadElement, Property:matches([key.name='signal'], [key.value='signal']):not([value.raw='null']):not(:has(> Identifier.value[name=/^undefined$/]))))";

const everywhere = [
  {
    selector: "Property:matches([key.name='rejectUnauthorized'], [key.value='rejectUnauthorized'])[value.value=false]",
    message: "Do not disable TLS verification. Trust the CA explicitly instead.",
  },
  {
    selector:
      `CallExpression:matches([callee.name=/^(fetch|fetchImpl|fetchFn)$/], [callee.property.name=/^(fetch|fetchImpl|fetchFn)$/]):not(:has(> :nth-child(2):matches(${OPTIONS_WITH_SIGNAL}, :matches(TSAsExpression, TSSatisfiesExpression, TSNonNullExpression, TSTypeAssertion):has(> ${OPTIONS_WITH_SIGNAL})))):not([arguments.length=1]:has(> SpreadElement))`,
    message:
      "fetch() without a signal can hang forever. Pass `signal: AbortSignal.timeout(ms)` (or a caller's signal).",
  },
];

const serviceOnly = [
  {
    selector:
      "CallExpression[callee.name=/^(execSync|execFileSync|spawnSync)$/], CallExpression[callee.property.name=/^(execSync|execFileSync|spawnSync)$/]",
    message:
      "Blocking child process in a service/loop path stalls the event loop. Use the async form with a timeout.",
  },
];

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      ".cache/**",
      "coverage/**",
      // Deployed Smithy snapshot and generated skills: fixed upstream, not here.
      ".claude/**",
      ".agents/**",
      ".codex/**",
      "tools/**",
    ],
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: {
      // A promise nobody awaits is a failure nobody sees, and work that can
      // outlive the state it was started against.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // An empty block (including `catch {}`) hides the failure mode.
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-unsafe-finally": "error",
      "no-async-promise-executor": "error",
      "no-constant-condition": ["error", { checkLoops: "allExceptWhileTrue" }],
      "no-fallthrough": "error",
      "no-self-compare": "error",
      "no-unreachable-loop": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-restricted-syntax": ["error", ...everywhere],
    },
  },
  {
    files: SERVICE_PATHS,
    ignores: [...TEST_FILES, ...ONE_SHOT_PATHS],
    rules: {
      "no-restricted-syntax": ["error", ...everywhere, ...serviceOnly],
    },
  },
  {
    // Tests stub fetch and fire-and-forget on purpose; keep the promise rules,
    // drop the transport ones.
    files: TEST_FILES,
    rules: {
      "no-restricted-syntax": "off",
      "@typescript-eslint/no-misused-promises": "off",
    },
  },
);
