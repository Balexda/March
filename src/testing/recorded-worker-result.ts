import { parseWorkerResult } from "../spawn/worker-result.js";

// Recorded from the real Claude scaffold under installFakeDocker with an agent
// that writes "new\n" to generated.txt and commits it over the fixture snapshot.
export function recordedPatchResult() {
  return parseWorkerResult(Buffer.from('{"schemaVersion":1,"outcome":"patch_produced","agentExitCode":0,"stoppedBySignal":false,"scaffoldBaseCommit":"480573c48135d8d44f2b746b9449793131718750","scaffoldHeadCommit":"000b6c009635fa1ba29342c42eb14a0503f95473","patch":{"byteLength":140,"sha256":"6b713f956fa6e4b3827503e4938498c6e6ea2899a8670fde87dc22b1c0c8092d"}}'));
}
