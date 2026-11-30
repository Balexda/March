import { CREDENTIAL_REMEDY, imageBuildScript } from "../../hatchery/service/readiness.js";
import type { DoctorContext } from "../context.js";
import type { CheckResult, Finding } from "../types.js";

/**
 * Hatchery readiness — could a spawn start right now?
 *
 * Reads Hatchery's `/readyz` (it asks the Docker daemon, lists the spawn images,
 * checks each backend's agent credential, Castra and the Tessera GitHub grant)
 * and turns each failing part into a finding with its fix. Only the backend the
 * legate dispatches can fail the run; the others are warnings. A profile that
 * pins a toolchain (`toolchain: jvm`) fails when that toolchain's image for the
 * dispatch backend is not built.
 *
 * Presence only: an expired login still reads as present here.
 */

const CHECK = "hatchery-readiness";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

interface Image {
  readonly name: string;
  readonly present: boolean | null;
}

function image(v: unknown): Image | undefined {
  return isObject(v) && typeof v.name === "string" && (typeof v.present === "boolean" || v.present === null)
    ? { name: v.name, present: v.present }
    : undefined;
}

function buildRemedy(name: string): string {
  return `npm run ${imageBuildScript(name)} (from a March checkout)`;
}

/** Findings for one backend's image + credential. */
function backendFindings(name: string, b: Record<string, unknown>, dispatch: boolean): Finding[] {
  const severity = dispatch ? "fail" : "warn";
  const title = `backend ${name}`;
  const out: Finding[] = [];
  const base = image(b.image);
  if (base?.present === false) {
    out.push({
      check: CHECK, title, severity,
      detail: `spawn image ${base.name} is not built${dispatch ? " (the legate dispatches this backend)" : ""}`,
      remedy: buildRemedy(base.name),
    });
  }
  const credential = isObject(b.credential) ? b.credential : undefined;
  if (credential?.present === false) {
    out.push({
      check: CHECK, title, severity,
      detail: `agent credential missing: ${strings(credential.missing).join(", ") || "unknown"}`,
      remedy: CREDENTIAL_REMEDY[name] ?? "provide the credential, then march upgrade --service hatchery",
    });
  }
  return out;
}

export async function checkHatcheryReadiness(ctx: DoctorContext): Promise<CheckResult> {
  const answer = await ctx.hatchery.readyz();
  if (!answer.answered) {
    return {
      check: CHECK,
      findings: [{
        check: CHECK, title: "Hatchery", severity: "fail",
        detail: `/readyz not answering (${answer.error})`,
        remedy: "march status (then march up if Hatchery is stopped)",
      }],
    };
  }
  const body = isObject(answer.body) ? answer.body : undefined;
  if (!body || (body.state !== "ok" && body.state !== "degraded" && body.state !== "down")) {
    return {
      check: CHECK,
      findings: [{
        check: CHECK, title: "Hatchery", severity: "fail",
        detail: `/readyz answered HTTP ${answer.status} without a readiness state (an older Hatchery?)`,
        remedy: "march upgrade --service hatchery",
      }],
    };
  }

  const findings: Finding[] = [];
  const daemon = isObject(body.daemon) ? body.daemon : undefined;
  if (body.docker === false) {
    findings.push({
      check: CHECK, title: "docker", severity: "fail",
      detail: `the Docker daemon is not answering Hatchery (${typeof daemon?.error === "string" ? daemon.error : "unknown"})`,
      remedy: "check that dockerd is running and Hatchery's /var/run/docker.sock mount, then march upgrade --service hatchery",
    });
  }
  if (body.castra === false) {
    findings.push({ check: CHECK, title: "castra", severity: "fail", detail: "Hatchery cannot reach Castra", remedy: "march up" });
  }
  const github = isObject(body.github) ? body.github : undefined;
  if (github?.ok === false) {
    findings.push({
      check: CHECK, title: "github", severity: "fail",
      detail: `no GitHub credential from Tessera (${typeof github.reason === "string" ? github.reason : "unknown"})`,
      remedy: "march tessera provision --from-gh, then march upgrade --service hatchery",
    });
  }

  const dispatchBackend = typeof body.dispatch_backend === "string" ? body.dispatch_backend : undefined;
  const backends = isObject(body.backends) ? body.backends : {};
  for (const [name, b] of Object.entries(backends)) {
    if (isObject(b)) findings.push(...backendFindings(name, b, name === dispatchBackend));
  }

  // A profile that pins a toolchain needs that layer image for the dispatch backend.
  const dispatch = dispatchBackend && isObject(backends[dispatchBackend]) ? backends[dispatchBackend] as Record<string, unknown> : undefined;
  const toolchainImages = dispatch && isObject(dispatch.toolchain_images) ? dispatch.toolchain_images : {};
  for (const profile of ctx.profiles) {
    const toolchain = profile.toolchain;
    if (!toolchain || toolchain === "auto" || toolchain === "node") continue;
    const layer = image(toolchainImages[toolchain]);
    if (layer?.present === false) {
      findings.push({
        check: CHECK, title: profile.profile, severity: "fail",
        detail: `profile pins toolchain ${toolchain}, but ${layer.name} is not built`,
        remedy: buildRemedy(layer.name),
      });
    }
  }

  const spawns = isObject(body.spawns) ? body.spawns : undefined;
  const failures = typeof spawns?.consecutive_failures === "number" ? spawns.consecutive_failures : 0;
  if (failures >= 2) {
    findings.push({
      check: CHECK, title: "spawns", severity: body.state === "down" ? "fail" : "warn",
      detail: `the last ${failures} spawns failed (${typeof spawns?.last_error === "string" ? spawns.last_error : "unknown"})`,
      remedy: "march logs hatchery",
    });
  }

  // Anything the body reports that the structured fields above did not explain
  // (e.g. a degraded image listing), so a non-ok state never reads as a pass.
  const explained = findings.some((f) => f.severity === "fail" || f.title === "spawns");
  if (body.state !== "ok" && !explained) {
    const severity = body.state === "down" ? "fail" : "warn";
    const reasons = strings(body.reasons);
    for (const reason of reasons.length > 0 ? reasons : [`state ${body.state}`]) {
      findings.push({ check: CHECK, title: "Hatchery", severity, detail: reason, remedy: "march logs hatchery" });
    }
  }
  if (body.state !== "down" && !findings.some((f) => f.severity === "fail")) {
    findings.unshift({
      check: CHECK, title: "Hatchery", severity: "pass",
      detail: `ready (state ${body.state}${dispatchBackend ? `; ${dispatchBackend} spawns can start` : ""})`,
    });
  }
  return { check: CHECK, findings };
}
