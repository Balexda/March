import type { FastifyInstance } from "fastify";
import { getBackend, LEGATE_DISPATCH_BACKEND, listBackends } from "../../spawn/backends.js";
import { isToolchainSelection, TOOLCHAIN_SELECTIONS } from "../../spawn/toolchain.js";
import { DockerDaemonProbe, type DockerProbeResult } from "../../shared/docker-daemon.js";
import { buildInfo } from "../../shared/build-info.js";
import { createCastraClientFromEnv } from "../../castra/client.js";
import {
  outcomeFromStatus,
  recordHatcheryRequest,
  registerHatcheryParkedSource,
  registerHatcheryReadinessSource,
} from "../../observability/hatchery-metrics.js";
import {
  backendReadiness,
  deriveReadiness,
  GitHubCredentialChecker,
  type BackendReadiness,
  type GitHubCredentialCheck,
} from "./readiness.js";
import type { JobStore } from "./jobs.js";
import type { CanaryRunner } from "./canary-runner.js";
import { createParkedInventoryCache, PARKED_WORKTREE_STATES, type ParkedInventoryCache } from "../parked.js";
import type { SpawnRequest } from "./types.js";
import { INVALID_BASE_BRANCH, isGitBranchName } from "../git-branch-name.js";

/** Injectable readiness probes (tests); defaults are the real local checks. */
export interface ReadinessProbes {
  /** Docker daemon + local image list (defaults to a cached {@link DockerDaemonProbe} over `docker version` + `docker image ls`). */
  readonly docker?: () => Promise<DockerProbeResult>;
  readonly castra?: () => Promise<boolean>;
  /** GitHub-credential check (defaults to a {@link GitHubCredentialChecker} over process.env). */
  readonly github?: () => Promise<GitHubCredentialCheck>;
  /** Env the default checkers use (tests): Tessera config, the docker client env, and each backend's credentials. */
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

export interface RoutesOptions {
  readonly store: JobStore;
  readonly readiness?: ReadinessProbes;
  /** The parked-spawn inventory `GET /parked` and the parked gauge read. */
  readonly parked?: ParkedInventoryCache;
  /** The canary runner `POST /canary`, `GET /canary` and `/readyz` use; absent: no canary routes. */
  readonly canary?: CanaryRunner;
}

export type SpawnRequestValidation =
  | { readonly ok: true; readonly request: SpawnRequest }
  | { readonly ok: false; readonly error: string };

/** Validate and normalize a POST /spawns body. Mirrors the old CLI prechecks. */
export function validateSpawnRequest(
  body: Partial<SpawnRequest>,
): SpawnRequestValidation {
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt.trim()) return { ok: false, error: "prompt is required." };

  const backend = typeof body.backend === "string" ? body.backend.trim() : "";
  if (!backend) return { ok: false, error: "backend is required." };
  if (!getBackend(backend)) {
    return {
      ok: false,
      error: `Unknown backend "${backend}". Supported backends: ${listBackends().join(", ")}`,
    };
  }

  const repoPath = typeof body.repoPath === "string" ? body.repoPath.trim() : "";
  if (!repoPath) return { ok: false, error: "repoPath is required." };
  // The Steward is told to open the pull request against this branch, so a name
  // Git would refuse is rejected here instead of being left out of the prompt.
  if (body.baseBranch !== undefined && (typeof body.baseBranch !== "string" || !isGitBranchName(body.baseBranch.trim()))) {
    return { ok: false, error: INVALID_BASE_BRANCH };
  }

  if (body.attemptId !== undefined || body.stewardDeadline !== undefined) {
    if (typeof body.attemptId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.attemptId) ||
        typeof body.stewardDeadline !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(body.stewardDeadline) ||
        !Number.isFinite(Date.parse(body.stewardDeadline))) {
      return { ok: false, error: "attemptId and an ISO UTC stewardDeadline are required together." };
    }
  }

  // Validate the toolchain at the HTTP boundary against the same allow-list the
  // CLI/profile route use. Untrusted input reaches resolveToolchain() server-
  // side, where a non-string would throw on `override?.trim()`; a typo string
  // would silently run the wrong (auto-detected) image. Reject both up front.
  let toolchain: string | undefined;
  if (body.toolchain !== undefined && body.toolchain !== null) {
    if (typeof body.toolchain !== "string" || !isToolchainSelection(body.toolchain)) {
      return {
        ok: false,
        error: `invalid toolchain "${String(body.toolchain)}": expected one of ${TOOLCHAIN_SELECTIONS.join(", ")}.`,
      };
    }
    toolchain = body.toolchain;
  }

  let artifactPaths: string[] | undefined;
  if (body.artifactPaths !== undefined && body.artifactPaths !== null) {
    const paths = body.artifactPaths as unknown;
    if (!Array.isArray(paths) || paths.length > 8 ||
        !paths.every((p) => typeof p === "string" && p.length > 0 && p.length <= 1024 &&
          !p.startsWith("/") && !p.split("/").includes(".."))) {
      return { ok: false, error: "artifactPaths must be up to 8 repo-relative paths." };
    }
    artifactPaths = [...paths] as string[];
  }

  return {
    ok: true,
    request: {
      prompt,
      backend,
      repoPath,
      agentDeckProfile: body.agentDeckProfile,
      managerGroup: body.managerGroup,
      title: body.title,
      branch: body.branch,
      baseBranch: body.baseBranch?.trim(),
      profile: body.profile,
      taskType: body.taskType,
      taskName: body.taskName,
      sliceId: body.sliceId,
      ...(body.attemptId && { attemptId: body.attemptId, stewardDeadline: body.stewardDeadline }),
      toolchain,
      ...(artifactPaths && { artifactPaths }),
    },
  };
}

export async function registerRoutes(
  app: FastifyInstance,
  opts: RoutesOptions,
): Promise<void> {
  const { store } = opts;
  // docker is still driven locally (sibling spawn containers on the host
  // socket), so readiness asks the daemon and lists the spawn images;
  // interactive sessions go through Castra over HTTP, so its reachability —
  // not a local agent-deck binary — gates readiness.
  const dockerProbe = new DockerDaemonProbe({ env: opts.readiness?.env, listImages: true });
  const probeDocker = opts.readiness?.docker ?? (() => dockerProbe.check());
  const backendEnv = opts.readiness?.env ?? process.env;
  const probeCastra = opts.readiness?.castra ?? (() => createCastraClientFromEnv().reachable());
  const checker = new GitHubCredentialChecker({ env: opts.readiness?.env, fetchImpl: opts.readiness?.fetchImpl });
  const probeGithub = opts.readiness?.github ?? (() => checker.check());
  // Last observed check results, for the readiness gauges (the legate polls
  // /readyz every tick, so these stay fresh). The spawn window is read live.
  let lastDocker: boolean | undefined;
  let lastCastra: boolean | undefined;
  let lastGithub: boolean | undefined;
  let lastBackends: Readonly<Record<string, BackendReadiness>> | undefined;
  registerHatcheryReadinessSource(() => ({
    checks: { docker: lastDocker, castra: lastCastra, github: lastGithub },
    backends: lastBackends
      ? Object.fromEntries(Object.entries(lastBackends).map(([name, b]) => [name, {
          // An image the daemon could not be asked about is not observed.
          ...(b.image.present !== null && { spawnImage: b.image.present }),
          agentCredential: b.credential.present,
        }]))
      : undefined,
    consecutiveFailures: store.spawnWindow.consecutiveFailures,
  }));

  // Record every request keyed by route TEMPLATE (not the concrete path) to
  // keep metric cardinality bounded — the same rule spawn-metrics applies to
  // spawn ids.
  app.addHook("onResponse", async (request, reply) => {
    recordHatcheryRequest({
      route: request.routeOptions.url ?? "unknown",
      method: request.method,
      outcome: outcomeFromStatus(reply.statusCode),
      durationSeconds: reply.elapsedTime / 1000,
    });
  });

  // Pure liveness: the docker healthcheck uses it, so it must never depend on a
  // downstream (a credential outage must not restart-loop the container).
  app.get("/healthz", async () => ({ status: "ok", build: buildInfo("hatchery") }));

  // Readiness: can Hatchery actually spawn? 200 unless `state` is "down".
  app.get("/readyz", async (_request, reply) => {
    // The daemon, Castra and Tessera are independent probes, each with its own
    // short timeout — run them together.
    const [docker, castra, github] = await Promise.all([
      probeDocker().catch((): DockerProbeResult => ({ daemon: { ok: false, server_version: null, error: "error" }, images: null })),
      probeCastra().catch(() => false),
      probeGithub().catch((): GitHubCredentialCheck => ({ ok: false, source: "tessera", reason: "tessera:unreachable" })),
    ]);
    const backends = Object.fromEntries(listBackends().map((name) => [
      name,
      backendReadiness(getBackend(name)!, { images: docker.images, dispatch: name === LEGATE_DISPATCH_BACKEND, env: backendEnv }),
    ]));
    lastDocker = docker.daemon.ok;
    lastCastra = castra;
    lastGithub = github.ok;
    lastBackends = backends;
    const body = deriveReadiness({
      daemon: docker.daemon,
      castra,
      github,
      spawns: store.spawnWindow.snapshot(),
      dispatchBackend: LEGATE_DISPATCH_BACKEND,
      backends,
      ...(opts.canary && { canary: opts.canary.status() }),
    });
    reply.code(body.state === "down" ? 503 : 200);
    return body;
  });

  // Parked failed spawns (#460) by profile and kept-worktree state. `dirty`
  // parks hold uncommitted changes (an applied worker patch nobody committed);
  // the cap never removes those, and nothing recovers them, so this is where
  // they are visible. Read-only; served from a cache refreshed in the background.
  const parked = opts.parked ?? createParkedInventoryCache();
  registerHatcheryParkedSource(() => parked.latest());
  app.get("/parked", async (request, reply) => {
    const q = (request.query ?? {}) as { profile?: unknown; worktree?: unknown };
    const profile = typeof q.profile === "string" && q.profile.trim() ? q.profile.trim() : undefined;
    const worktree = typeof q.worktree === "string" && q.worktree.trim() ? q.worktree.trim() : undefined;
    if (worktree !== undefined && !(PARKED_WORKTREE_STATES as readonly string[]).includes(worktree)) {
      reply.code(400);
      return { error: `worktree must be one of ${PARKED_WORKTREE_STATES.join(", ")}.` };
    }
    const inventory = await parked.get();
    return {
      ok: true,
      at: inventory.at,
      profiles: profile === undefined
        ? inventory.profiles
        : Object.fromEntries(Object.entries(inventory.profiles).filter(([p]) => p === profile)),
      parked: inventory.parked.filter((r) =>
        (profile === undefined || r.profile === profile) && (worktree === undefined || r.worktree === worktree)),
    };
  });

  // The canary spawn: the worker half of a real spawn on a throwaway repository.
  // `POST` starts one (or joins the one running) and answers at once; `GET`
  // reads the latest result per backend.
  const canary = opts.canary;
  if (canary) {
    app.post("/canary", async (request, reply) => {
      const body = (request.body ?? {}) as { backend?: unknown };
      let backends: string[] | undefined;
      if (body.backend !== undefined && body.backend !== null) {
        if (typeof body.backend !== "string" || !getBackend(body.backend.trim())) {
          reply.code(400);
          return { error: `Unknown backend "${String(body.backend)}". Supported backends: ${listBackends().join(", ")}` };
        }
        backends = [body.backend.trim()];
      }
      const started = canary.start("demand", backends);
      reply.code(202);
      return { id: started.run.id, joined: started.joined, backends: started.run.backends };
    });
    app.get("/canary", async () => canary.status());
  }

  app.post("/spawns", async (request, reply) => {
    const validation = validateSpawnRequest(
      (request.body ?? {}) as Partial<SpawnRequest>,
    );
    if (!validation.ok) {
      reply.code(400);
      return { error: validation.error };
    }
    const record = store.create(validation.request);
    reply.code(202);
    return { id: record.id, status: record.status };
  });

  app.get("/spawns/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = store.get(id);
    if (!record) {
      reply.code(404);
      return { error: `No spawn job with id "${id}".` };
    }
    return record;
  });
}
