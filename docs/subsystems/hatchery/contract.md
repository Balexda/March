# Hatchery Service Contract

## Public Interface

<!-- BEGIN AUTOGEN -->
<!-- END AUTOGEN -->

Hatchery exposes an open HTTP API for spawn job submission and lookup. Bodies are JSON.

### `GET /healthz`

| Field | Contract |
|-------|----------|
| Method and path | `GET /healthz` |
| Request envelope | No params, query, or body. |
| Response envelope | `200` with `{ "status": "ok", "build": { … } }`. |
| Visible status or error behavior | Basic process health only; this route does not report dependency readiness. |

`build` is the build stamp every March service reports on `/healthz` (the
legate, Herald, Hatchery, Brood, Castra, Tessera and Statio), from the image's
build arguments:

```json
{
  "status": "ok",
  "build": {
    "service": "hatchery",
    "version": "0.3.6",
    "describe": "v0.3.6-3-gd895b32",
    "commit": "<40-hex git sha>",
    "built_at": "2026-11-29T17:00:00Z",
    "started_at": "2026-11-29T17:18:00Z"
  }
}
```

`describe`, `commit` and `built_at` are `null` when the image was built
without them (`MARCH_GIT_DESCRIBE`, `MARCH_GIT_SHA`, `MARCH_BUILD_TIME`).

### `GET /readyz`

| Field | Contract |
|-------|----------|
| Method and path | `GET /readyz` |
| Request envelope | No params, query, or body. |
| Response envelope | The readiness body below (snake_case). |
| Visible status or error behavior | Returns `200` when `state` is `ok` or `degraded`; returns `503` when `state` is `down`. |

Readiness answers "can Hatchery spawn right now", not "is the process up". It
closes the 2026-11-22 outage, where every spawn failed `tessera:unconfigured`
for five hours while `/healthz` and the old `/readyz` (docker + castra only)
stayed green. Readiness checks presence, never validity: an expired agent
login still reads as present here, and only a real agent call finds it.

```json
{
  "ready": true,
  "state": "ok",
  "docker": true,
  "daemon": { "ok": true, "server_version": "28.0.4", "error": null },
  "castra": true,
  "github": { "ok": true, "source": "tessera", "reason": null },
  "spawns": {
    "recent": 20, "failed": 0, "consecutive_failures": 0,
    "last_error": null, "last_error_at": null,
    "last_success_at": "2026-11-22T12:00:00.000Z"
  },
  "dispatch_backend": "codex",
  "backends": {
    "codex": {
      "ready": true, "dispatch": true,
      "image": { "name": "march-spawn-codex:latest", "present": true },
      "toolchain_images": { "jvm": { "name": "march-spawn-codex-jvm:latest", "present": false } },
      "credential": { "present": true, "missing": [] },
      "problems": []
    },
    "claude-code": {
      "ready": false, "dispatch": false,
      "image": { "name": "march-spawn-claude:latest", "present": true },
      "toolchain_images": { "jvm": { "name": "march-spawn-claude-jvm:latest", "present": false } },
      "credential": { "present": false, "missing": ["ANTHROPIC_API_KEY"] },
      "problems": ["agent credential missing (ANTHROPIC_API_KEY): set ANTHROPIC_API_KEY in Hatchery's environment, then recreate it (march upgrade --service hatchery)"]
    }
  },
  "reasons": []
}
```

| Field | Meaning |
|-------|---------|
| `ready` | `state != "down"`. Kept for older readers. |
| `state` | `ok` \| `degraded` \| `down`, derived from the checks below. |
| `docker` | The Docker daemon answered, so sibling spawn containers can start. Same as `daemon.ok`. |
| `daemon` | The daemon check: `docker version` with a 1.5 s timeout, cached for 5 s. `server_version` is the daemon's version when it answered. `error` is `null`, `no_binary`, `timeout`, `unreachable` (no daemon behind the socket or `DOCKER_HOST`) or `error`. A `docker` binary on PATH is not enough. |
| `castra` | Castra is reachable for steward session handoff. |
| `github.ok` / `github.source` | Whether a spawn can get a GitHub app/read credential. Tessera is the only supported source. `ok` is true only when Tessera is configured (`MARCH_TESSERA_URL` and a client key from `MARCH_TESSERA_CLIENT_KEY_FILE` or `MARCH_TESSERA_CLIENT_KEY`), reachable, its `github-app` provider reports `ok`, and Tessera accepts Hatchery's own key with an app grant of `read` (or `write`) access. Hatchery checks the provider with the unauthenticated `GET /status` and its own key and policy with the authenticated `GET /v1/client`, both in parallel with a 1.5 s timeout. The answer is cached for 5 s (re-checked at once if the key changes), so `/readyz` never hangs and mints nothing. `source` is `tessera` when Tessera is configured, `fallback` when only the ambient-token fallback (`MARCH_TESSERA_GH_TOKEN_FALLBACK=1` with `GH_TOKEN`/`GITHUB_TOKEN`) is set, and otherwise `none`. A `fallback` source is never `ok`. |
| `github.reason` | `null` when `ok` is true. Otherwise one of: `tessera:unconfigured`, `tessera:unreachable` (no answer, or an answer other than 200), `tessera:provider_<state>` (the `github-app` provider is `unconfigured`, `degraded` or `invalid`), `tessera:unauthorized` (Tessera rejects Hatchery's key), `tessera:policy_denied` (Hatchery's grants hold no app read access), `tessera:invalid_response` (the client check got an unrecognizable answer, for example from a Tessera without `GET /v1/client`), or `using ambient GH_TOKEN instead of Tessera (fallback is not a supported credential path)`. |
| `spawns` | In-memory rolling window over the last 20 finished jobs: `recent` and `failed` counts, `consecutive_failures` since the last success, and `last_error`, which is a low-cardinality reason code (a Hatchery GitHub code such as `tessera:unconfigured`, or one of `worker_exit`, `patch_apply_failed`, `branch_collision`, `castra_error`, `docker_error`, `timeout`, `other`). Also `last_error_at` and `last_success_at` (ISO, or `null`). A restart resets the window. |
| `dispatch_backend` | The backend the legate puts on every dispatch (`LEGATE_DISPATCH_BACKEND` in `src/spawn/backends.ts`, currently `codex`). It is one constant for every profile, not a per-profile setting. |
| `backends.<name>` | One entry per backend. `image` is the backend's base image and whether it exists in the local image store (one `docker image ls`, run alongside `docker version`); `present` is `null` when the daemon could not be asked. `toolchain_images` lists the toolchain layers (`jvm`) the same way; they are reported and never change `state`, because the toolchain is chosen per spawn from the repository. `credential` is the spawn's own presence check (`missingRequiredEnvVars` and `missingCredentialMounts`): `missing` names the env vars or mounts, never a value or a path. `ready` is image present and credential present. `problems` is one sentence per failing part, with its fix. `dispatch` is true for `dispatch_backend`. |
| `reasons` | One human sentence per failing check. Empty when `state` is `ok`. Problems of a backend other than `dispatch_backend` are not listed here; they are in that backend's `problems`. |

State rules:

| State | When |
|-------|------|
| `down` | `docker` is false (the daemon did not answer), or `castra` is false, or `github.ok` is false (including when Tessera is not running or cannot vend credentials), or the `dispatch_backend`'s image is not built or its credential is missing, or `consecutive_failures >= 5`. |
| `degraded` | Not down, and `consecutive_failures >= 2`, or the daemon answered but the image list could not be read. |

A backend the legate does not dispatch never changes `state`: a host that runs
only codex is not `down` because the claude image is missing. Such a backend is
reachable only from an operator's `march hatchery spawn --backend <name>`, and
`march doctor` warns about it.
| `ok` | Otherwise. |

### `POST /spawns`

| Field | Contract |
|-------|----------|
| Method and path | `POST /spawns` |
| Request envelope | JSON body with the spawn request fields below. |
| Response envelope | `202` with `{ "id": string, "status": "pending" }`. The `id` is the Hatchery job id. |
| Visible status or error behavior | Validation failures return `400` with `{ "error": string }`. Accepted jobs run asynchronously and are inspected through `GET /spawns/:id`. |

Spawn request body:

| Field | Type | Required | Meaning |
|-------|------|----------|---------|
| `prompt` | string | Yes | Prompt handed to the spawn backend. Must contain non-whitespace text. |
| `backend` | string | Yes | Registered backend name resolved server-side. |
| `repoPath` | absolute path string | Yes | Repository path valid inside the Hatchery container bind mount. |
| `agentDeckProfile` | string | No | Agent-deck profile for manager session launch. |
| `managerGroup` | string | No | Manager group metadata. |
| `title` | string | No | Human-readable job title. |
| `branch` | string | No | Branch metadata. |
| `baseBranch` | string | No | Preferred GitHub PR base. If absent or missing on GitHub, resolve the repository's default branch. |
| `profile` | string | No | Deployment profile metadata. |
| `taskType` | string | No | Smithy task type metadata. |
| `taskName` | string | No | Smithy task name metadata. |
| `sliceId` | string | No | Smithy slice correlation id. |
| `attemptId` | string | No | Dispatch attempt ID and Hatchery job ID. Supply it with `stewardDeadline`. |
| `stewardDeadline` | ISO UTC timestamp string | No | Absolute integration deadline. Supply it with `attemptId`. It also aborts the Castra Steward session launch. If Castra creates the session after the deadline, Hatchery stops it and records `timeout`. |
| `toolchain` | string | No | Toolchain selection. `auto` or absent lets Hatchery detect the stack; explicit values must be in Hatchery's allow-list. |
| `artifactPaths` | string[] | No | Up to 8 repo-relative plan artifacts (the slice's task file and parent spec). When the agent declines, `error.failure.evidence.artifacts` carries each one's blob id at the snapshot base. |

### `GET /spawns/:id`

| Field | Contract |
|-------|----------|
| Method and path | `GET /spawns/:id` |
| Request envelope | Path param `id` is the Hatchery job id returned by `POST /spawns`. No query or body. |
| Response envelope | `200` with the job record envelope below. |
| Visible status or error behavior | Unknown job ids return `404` with `{ "error": string }`. |

Job record response:

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Hatchery job id. |
| `status` | `pending` \| `running` \| `succeeded` \| `failed` | Current job status. |
| `createdAt` | ISO timestamp string | Time the job was accepted. |
| `startedAt` | ISO timestamp string | Present after execution starts. |
| `finishedAt` | ISO timestamp string | Present after execution reaches a terminal status. |
| `result.spawnId` | string | Inner spawn id, present on success. |
| `result.backend` | string | Backend name that produced the spawn. |
| `result.branch` | string | Spawn branch. |
| `result.managerSession` | object | Manager session id, title, group, branch, and worktree path. |
| `result.artifacts` | object | Artifact directory and spawn output, patch, manager prompt, and metadata paths. |
| `result.exitCode` | number | Spawn worker exit code. |
| `result.summary` | string | Spawn summary. |
| `result.application` | object | Verified patch application with `spawnId`, `status: "applied"`, `touchedPaths`, and `appliedAt`. |
| `result.commit` | object | Published `IntegrationCommit` with `spawnId`, exact `branch`, `commitSha`, `patchSha256`, and `committedAt`. |
| `result.pullRequestPublication` | object | Terminal PR result. `succeeded` carries a GitHub `pullRequest` record. `failed` carries `failureReason`, the pushed `branch` and `commit`, and a bounded `diagnostic`. Base failures may also carry `existingPullRequest`. |
| `integrationOutcome` | `PrIntegrationResult` | Terminal success or failure, with an available application, exact commit, PR, or artifact identifiers. A `persistence` failure means the job could not confirm the Brood write. |
| `error.agentFailureReason` | string | Validated agent failure category when available. |
| `error.publication` | object | Bounded `commit_failed`, `push_failed`, or `timeout` with the spawn ID, recorded branch, patch digest, and local commit when available. |
| `error.message` | string | Present when execution fails. |
| `error.failure` | `LaunchFailure` | Present on every failed job: `{ class, retry, reason, evidence? }` (`src/hatchery/launch-failure.ts`). `class` is a bounded launch-failure class (`castra_error`, `docker_error`, `timeout`, `worker_exit`, `tessera_unreachable`, `rate_limit`, `patch_apply_failed`, `patch_conflict`, `extraction_rejected`, `commit_failed`, `push_failed`, `pr_failed`, `persistence`, `missing_lifecycle`, `branch_collision`, `agent_declined`, `auth`, `other`). `retry` is the policy the legate follows: `auto` (backoff), `adopt` (an open PR owns the branch), `operator` (unpushed work in the way), or `until_input_changes` (the agent declined). `evidence` is bounded and never holds raw subprocess output: the colliding `branch`, its `worktreePath` and `verdict`, up to 10 unpushed `commits` with `commitCount` and `touchedFileCount`, open `prNumbers`, the agent's last message (`agentMessage`, at most 2,000 characters, token-shaped strings redacted), the snapshot `baseCommit`, and each plan `artifacts` entry's blob id at that commit. A failure that also carries an `integrationOutcome` keeps the class its throw site knew, so a diverged collision is not reported only as `extraction_rejected`. |
| `error.application` | object | Present when the Steward apply path fails. Includes `spawnId`, `status: "failed"`, `touchedPaths`, and a bounded `diagnostic` code. `error.application` and `error.publication` stay present when the failure also carries an `integrationOutcome`, including across the worker thread boundary. |

Hatchery binds publication to the Brood-recorded linked checkout. It checks the
branch tip for a commit representing the same spawn and patch, then compares
the staged tree with the result of replaying the validated patch against the
parent before creating a commit. GitHub publication uses the existing Steward
Tessera credential scoped to the origin repository. The Steward receives the
review and PR prompt only after the recorded remote branch is published or
verified equivalent. A publication failure preserves a verified local commit
and its checkout for retry. A later dispatch of the slice that collides with
that preserved branch at manager launch resumes it, but only when the prior
spawn record's `admittedWork` (slice id, prompt sha256, backend) matches the
current dispatch. Hatchery re-verifies the commit against the prior spawn's
recorded extraction and pushes it again using the recorded Steward session.
If that session is no longer live (for example a timed-out attempt removed
it), Hatchery attaches a new Steward to the preserved checkout
(`createBranch: false`), records it on the spawn record and in Brood, and
uses it for review. If Brood refuses that registration, Hatchery stops the new
Steward and keeps the checkout.
A successful push records the branch as the checkout's upstream and binds PR
publication to that same GitHub origin. Hatchery reuses an open PR only when
both repositories, the exact source branch and the resolved base match. A
different base yields `base_mismatch`, while an unresolved base yields
`base_unresolved`. A matched PR whose head is not the reviewed commit yields
`head_mismatch`, never success. A configured base that redirects (renamed
branch) is treated as absent, so the repository default is used. Closed PRs do not block a fresh PR. A fresh PR requires a
bounded review receipt from the Castra Steward. Hatchery uses validated spawn
facts and receipt status for the body, and rechecks the exact open PR identity
after an ambiguous creation response. A managed job fails if PR publication
fails, including when the pushed commit remains available for retry.

A `steering` receipt (a planning change that gates a slice on an unresolved
decision) publishes the PR as a draft with a "Steering required" section
listing the Steward's `STEERING:` lines and then applies the
`march:needs-steering` label, which holds Legate's auto-merge. The draft keeps
the PR unmergeable before the label lands and if labelling fails. A reused
draft without the label (a retry) is labelled before success is reported. A PR
that could not be labelled is reported as `steering_label_failed`, never as
success.

Hatchery binds each attempt to the actual artifact-producing spawn and its
absolute deadline in Brood before extracting a new patch or resuming
publication. A retained job is returned when the caller repeats a POST with its
attempt ID. If the request omits the attempt ID and deadline, Hatchery generates
both using `MARCH_STEWARD_TIMEOUT_MS` (3,900,000 ms by default). Hatchery checks
the lifecycle row and validated extraction before applying or publishing.
Expiry stops active review and prevents the job from accepting a late result.
Git and PR phases are bounded and traced on the slice.
Brood remains the authority on the terminal integration outcome after Hatchery
restarts or evicts its job. [March vision](../../vision.md) ·
[Operating philosophy](../../operating-philosophy.md).

### `GET /parked`

| Field | Contract |
|-------|----------|
| Method and path | `GET /parked` |
| Request envelope | Optional query `profile` (one profile) and `worktree` (`missing` \| `clean` \| `dirty` \| `foreign` \| `unknown`). No body. |
| Response envelope | `200` with `{ ok: true, at, profiles, parked }`. `profiles` maps each profile to `{ total, missing, clean, dirty, foreign, unknown }`; `parked` lists each parked spawn: `spawnId`, `sliceId`, `profile`, `failureClass`, `legacy`, `parkedAt`, `stage`, `parkedWorktreePath`, `parkedBranch` and `worktree`. |
| Visible status or error behavior | An unknown `worktree` returns `400` with `{ "error": string }`. Read-only. Served from an inventory the service re-reads at boot and every 5 minutes (and on a request when older than that). |

`worktree` is the state of the worktree a park kept:

- `dirty`: uncommitted changes, such as an applied worker patch nobody committed.
- `clean`: nothing uncommitted.
- `missing`: no worktree, or it is gone.
- `foreign`: the worktree belongs to another repo.
- `unknown`: git could not tell.

A legacy manifest is one written before #752, without `failureClass`, `repoPath` or `parkedAt`. It reports `legacy: true`, the class `legacy:<stage>:<reason>`, and the manifest's mtime as `parkedAt`. `march hatchery parked [--profile p] [--dirty | --worktree <state>] [--json]` prints this listing. The `march_hatchery_parked_spawns{profile,worktree}` gauge carries the same counts.

## Invariants

- The service accepts a spawn request only after `prompt`, `backend`, and `repoPath` are present and usable by the HTTP boundary.
- `POST /spawns` creates an in-memory job and returns before the spawn worker reaches a terminal state.
- Job status is one of `pending`, `running`, `succeeded`, or `failed`.
- A successful job record exposes `result`; a failed job record exposes `error.message` and `error.failure`.
- A recognized agent failure (for example an authentication failure in the logs) keeps its own class. Otherwise a worker that exits 3 with the scaffold's no-commit line is `agent_declined` (`until_input_changes`), and any other non-zero exit is `worker_exit` (`auto`). The line is `march-spawn: worker produced no commit and the worktree is clean`, alone on a line of the container's stdout. Hatchery classifies from the log it captures, which is the container's stdout only: stderr is not read, and the same text quoted inside the agent's own output does not count. A `manager.launch` collision is classified from the self-heal verdict: unsafe `open-pr` → `adopt`, unsafe `diverged` → `operator`, anything else → `auto`.
- With `MARCH_HATCHERY_PARK_FAILED` set, the parked manifest records `failureClass` and `parkedAt`. It also records `repoPath`. Of a slice's parked spawns in the same repo and profile with the same class, only the first and the latest are kept; the rest are removed by the exact parked worktree path and branch the manifest names, then their kept container and image (never a blanket prune). The park's own group is capped in full. Each park then removes up to 20 parks of other groups of the same repo and profile, inspecting at most 40 of them and for at most 30 seconds, starting at a random point among them. A backlog therefore drains over later parks, and kept parks cannot stall a rollback. Without new parks in that repo and profile, nothing drains. Legacy manifests (before #752, without `failureClass`, `repoPath` or `parkedAt`) are pooled under `legacy:<stage>:<reason>`, where the reason is the normalized dispatch reason of the recorded error and an `[agent_failure_reason=…]` tag is kept. They are taken to belong to their profile's repo and ordered by manifest mtime. The cap removes a worktree without forcing, with a timeout on every git call, so one that changed after it was checked is refused and kept. A park is removed only when its kept worktree is `clean` or gone: a worktree with uncommitted changes, one that belongs to another repo, or one git cannot read is never removed. The park span records `march.park.pruned` and `march.park.kept_uncommitted`.
- Terminal job records may be evicted after the service's retention window, after which lookup is treated as an unknown job id.
- `/readyz` is the dependency gate for useful service work; `/healthz` is only a basic process-health route. The container healthcheck uses `/healthz`, so a credential outage never restart-loops Hatchery.

## Error Modes

| Condition | Route | Response | Observable behavior |
|-----------|-------|----------|---------------------|
| Missing prompt | `POST /spawns` | `400` with `{ "error": string }` | The body has no string `prompt` with non-whitespace content. |
| Missing backend | `POST /spawns` | `400` with `{ "error": string }` | The body has no non-empty string `backend`. |
| Unknown backend | `POST /spawns` | `400` with `{ "error": string }` | The backend name is not registered; the message includes supported backend names. |
| Missing repo path | `POST /spawns` | `400` with `{ "error": string }` | The body has no non-empty string `repoPath`. |
| Invalid toolchain | `POST /spawns` | `400` with `{ "error": string }` | A provided `toolchain` is not one of Hatchery's allowed selections. |
| Invalid artifact paths | `POST /spawns` | `400` with `{ "error": string }` | `artifactPaths` is not an array of at most 8 non-empty repo-relative paths (absolute paths and `..` segments are rejected). |
| Unknown job id | `GET /spawns/:id` | `404` with `{ "error": string }` | No retained job record exists for the requested id. |
| Readiness down | `GET /readyz` | `503` with the readiness body, `state: "down"`, `ready: false` | The Docker daemon or Castra is unavailable, Tessera cannot give Hatchery a GitHub credential, the dispatch backend's spawn image is not built or its agent credential is missing, or the last 5 or more spawns failed. `reasons` names each cause. |

### GitHub base pinning and branch collisions

Hatchery resolves the steward worktree's GitHub origin locally and requests
Tessera `app/read` for that repository before fetching. GitHub SSH origins are
fetched over HTTPS with credentials scoped to the fetch child. The pin only
resets to a descendant of the steward's current HEAD. Collision checks use
scoped access for GitHub ref and PR lookups. Issuance or lookup failure leaves
the colliding branch in place and fails the job on its slice trace. Local
origins and repositories without an origin require no entitlement.

Set `MARCH_TESSERA_URL` and Hatchery's client key, either as
`MARCH_TESSERA_CLIENT_KEY_FILE` (which takes precedence) or as
`MARCH_TESSERA_CLIENT_KEY`. The Hatchery compose file points
`MARCH_TESSERA_CLIENT_KEY_FILE` at `~/.march/tessera/keys/hatchery.key`, which
`march tessera provision` writes; `MARCH_TESSERA_HATCHERY_CLIENT_KEY_FILE`
overrides the path. Compose forwards no `GH_TOKEN`/`GITHUB_TOKEN` and leaves
the token fallback off: Tessera is the only credential source.
