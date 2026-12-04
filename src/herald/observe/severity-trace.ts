import { startHeraldSpan } from "../../observability/herald-trace.js";

export function traceFindingParse<T>(sliceId: string, parse: () => T): T {
  const span = startHeraldSpan({
    name: "herald.pr.severity_parse",
    dispatchKey: sliceId,
    attributes: { "march.slice_id": sliceId },
  });
  let failed = true;
  try {
    const evidence = parse();
    failed = false;
    return evidence;
  } finally {
    span.end({ error: failed });
  }
}
