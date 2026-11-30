import { createHash } from "node:crypto";
import { parseWorkerResult } from "../spawn/worker-result.js";

// Worker results recorded from the real scaffold, not written by hand.
//
// Provenance: recorded 2026-11-30 at March revision 35c741af (the scaffold in
// src/spawn/backends.ts), with git 2.54.0 and /bin/sh = dash 0.5.10.2, by
// running the claude-code backend's real entrypoint under installFakeDocker
// (src/testing/fake-docker.ts) and copying `<root>/march/.march-worker-result/
// result.json` byte for byte.
//
// The scaffold commit ids include commit timestamps, so a re-run gives other
// ids. Everything else (outcome, exit code, stop flag, patch length and
// sha256) is deterministic for the same agent script. Re-record when the
// result schema in src/spawn/worker-result.ts changes; parseWorkerResult
// rejects a stale copy as malformed or unsupported, which fails every test
// that uses it.

/** Agent script: `cat > /dev/null; echo new > generated.txt; git add generated.txt; git commit -qm generated`. */
const PATCH_PRODUCED =
  '{"schemaVersion":1,"outcome":"patch_produced","agentExitCode":0,"stoppedBySignal":false,' +
  '"scaffoldBaseCommit":"acb783905f0772e23f893c42b8187a362ff6ae0d",' +
  '"scaffoldHeadCommit":"d10c6cd2a25598e3b63aaedd33322fadd068745a",' +
  '"patch":{"byteLength":140,"sha256":"6b713f956fa6e4b3827503e4938498c6e6ea2899a8670fde87dc22b1c0c8092d"}}';

/** Agent script: `cat > /dev/null` (reads its task and changes nothing). */
const NO_CHANGES =
  '{"schemaVersion":1,"outcome":"no_changes","agentExitCode":0,"stoppedBySignal":false,' +
  '"scaffoldBaseCommit":"f0d8cf77524a3126b64460e46c1d137d2a9c0b06",' +
  '"scaffoldHeadCommit":"f0d8cf77524a3126b64460e46c1d137d2a9c0b06"}';

export function recordedPatchResult(patchText: string) {
  const recorded = parseWorkerResult(Buffer.from(PATCH_PRODUCED));
  if (recorded.status !== "retrieved") return recorded;
  const patch = {
    byteLength: Buffer.byteLength(patchText),
    sha256: createHash("sha256").update(patchText).digest("hex"),
  };
  return { ...recorded, result: { ...recorded.result, patch } };
}

export function recordedNoChangesResult() {
  return parseWorkerResult(Buffer.from(NO_CHANGES));
}
