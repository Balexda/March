---
applyTo: "**/*.test.ts,**/*.test.mjs,tests/**,scripts/run-layered-tests.mjs,scripts/test-taxonomy.mjs"
excludeAgent: "coding-agent"
---
# Reviewing March tests

The strategy is in `docs/testing-strategy.md`; the day-to-day rules are in
`CONTRIBUTING.md` under Testing.

## Check

- **Every test file opens with a tag block** in the JSDoc `/** … */` form,
  before imports: exactly one scope (`@l0`–`@l3`), one determinism
  (`@deterministic`, `@stochastic`), and one channel (`@ci`, `@scheduled`).
  The layer runner reads only that leading block; a `//` comment or a tag
  after the imports drops the file from every layer.
- **The scope is the narrowest true one.** L0 touches no git, docker, or
  network. An L1 test whose assertion depends on docker is L2. An L2 test
  that needs the Legate loop is L3. An `@l2` or `@l3` file that mocks
  `node:child_process` is not one (`npm run test:taxonomy` rejects it).
- **Stand-ins are produced or recorded.** An input that stands in for another
  component's output (agent CLI output, `docker logs`, a service response)
  comes from running that component in the test, or is a recorded artifact
  with its provenance stated: where it came from, when, and the tool version.
  A hand-typed stand-in is a finding when the component can be run or its
  output recorded. Example: every decline test typed the no-commit line onto
  stdout, but the scaffold printed it on stderr, so detection was green and
  broken; a test that ran the scaffold through the capture would have failed.
- **A live-stack fix carries its evidence.** A fix for a failure seen on a
  running stack includes the artifact that showed it (a recorded log, an
  event), or a test that reproduces it by running the real components.
- **The PR gate costs nothing.** A `@ci` test never calls a live backend. A
  backend exchange in CI is a checked-in cassette; refreshing one is its own
  reviewed change.
- **Governed legacy files.** `src/spawn/container-launch.test.ts` and
  `src/spawn/snapshot-build.test.ts` (tagged `@l0`: they mock the process
  boundary) follow the migration policy in
  `CONTRIBUTING.md#test-layer-migration`. A material edit (assertions, mocked
  process behaviour, fixtures, the boundary driven) needs a Cucumber.js port
  in the same pull request; formatting, comments, import order, tag-block
  edits, and mechanical renames do not.
- **Quarantine stays visible.** A quarantined test lives under
  `tests/quarantine/`, its index (`tests/quarantine/INDEX.md`) is
  regenerated with `march quarantine index`, and the staged layers exclude
  it. A test silenced with `.skip` instead is a finding. A `skipIf` is fine
  only for a missing host capability; CI lists every skip, and on Node 22+
  a file that runs no test fails its layer.
- **A behaviour change comes with a test change.** If it does not, ask
  which test covers it.

## Do not ask for

- A Cucumber.js port of a governed file for a non-material edit, or of any
  file outside the governed pair.
- `@stochastic` or `@scheduled` coverage the spec did not ask for.
- Exact-string assertions on live model output.
