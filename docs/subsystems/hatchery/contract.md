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
stayed green. The daemon, image and credential checks are presence checks: an
expired agent login still reads as present there. Only a real agent call finds
it, which is what the canary (`canary`, below) makes.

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
  "canary": {
    "enabled": true, "interval_seconds": 21600, "running": false,
    "backends": {
      "codex": {
        "ok": true, "class": null,
        "reason": "The worker ran the agent and its patch carried the canary line.",
        "finished_at": "2026-11-22T12:00:00.000Z", "last_success_at": "2026-11-22T12:00:00.000Z"
      }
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
| `spawns` | In-memory rolling window over the last 20 finished jobs: `recent` and `failed` counts, `consecutive_failures` since the last success, and `last_error`, which is a low-cardinality reason code (a Hatchery GitHub code such as `tessera:unconfigured`, one of the six `result_*` reasons, `worker_exit`, `patch_apply_failed`, `branch_collision`, `castra_error`, `docker_error`, `timeout`, `other`, or the integration `failureReason` of a job that carries an attempt, such as `handoff_failed`). Also `last_error_at` and `last_success_at` (ISO, or `null`). A restart resets the window. |
| `dispatch_backend` | The backend the legate puts on every dispatch (`LEGATE_DISPATCH_BACKEND` in `src/spawn/backends.ts`, currently `codex`). It is one constant for every profile, not a per-profile setting. |
| `backends.<name>` | One entry per backend. `image` is the backend's base image and whether it exists in the local image store (one `docker image ls`, run alongside `docker version`); `present` is `null` when the daemon could not be asked. `toolchain_images` lists the toolchain layers (`jvm`) the same way; they are reported and never change `state`, because the toolchain is chosen per spawn from the repository. `credential` is the spawn's own presence check (`missingRequiredEnvVars` and `missingCredentialMounts`): `missing` names the env vars or mounts, never a value or a path. `ready` is image present and credential present. `problems` is one sentence per failing part, with its fix. `dispatch` is true for `dispatch_backend`. |
| `canary` | The canary spawn (see `POST /canary`). `enabled` is the timer being on, `interval_seconds` its interval, `running` whether a canary is running now. `backends.<name>` is that backend's latest canary: `ok`, `class` (a launch-failure class, `null` on success), `reason` (the class's fixed text, never agent or subprocess output), `finished_at`, and `last_success_at` (`null` until one passes). A backend with no canary yet is absent. A restart resets it. |
| `reasons` | One human sentence per failing check. Empty when `state` is `ok`. Problems of a backend other than `dispatch_backend` are not listed here; they are in that backend's `problems`. |

State rules:

| State | When |
|-------|------|
| `down` | `docker` is false (the daemon did not answer), or `castra` is false, or `github.ok` is false (including when Tessera is not running or cannot vend credentials), or the `dispatch_backend`'s image is not built or its credential is missing, or `consecutive_failures >= 5`. |
| `degraded` | Not down, and `consecutive_failures >= 2`, or the daemon answered but the image list could not be read, or the `dispatch_backend`'s latest canary failed (`the codex canary failed (<class>): <reason>`), or, with the timer on, no `dispatch_backend` canary has passed for twice `interval_seconds` (counted from Hatchery's start when none has passed yet). |
| `ok` | Otherwise. |

A backend the legate does not dispatch never changes `state`: a host that runs
only codex is not `down` because the claude image is missing. Such a backend is
reachable only from an operator's `march hatchery spawn --backend <name>`, and
`march doctor` warns about it. The same holds for its canary.

A canary never makes Hatchery `down`. A canary that is itself wrong (a flaky
turn, a rate limit on its one call) would then stop every dispatch. Real jobs
make Hatchery `down` through the spawn window, and the daemon, image and
credential checks make it `down` before any spawn runs.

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
| `baseBranch` | string | No | Preferred GitHub PR base. Hatchery opens no pull request; it names this branch in the handoff prompt so the Steward targets it. Any Git branch name is accepted (the rules of `git check-ref-format --branch`, at most 255 bytes), so `release/été` is kept. A value Git would refuse is rejected with `400` and is never dropped silently, because the pull request would then target the repository default. The prompt renders the name as inline code and, after `--base`, as one shell argument: bare when it is plain (letters, digits, `.`, `_`, `/`, `-`), single-quoted otherwise. |
| `profile` | string | No | Deployment profile metadata. |
| `taskType` | string | No | Smithy task type metadata. |
| `taskName` | string | No | Smithy task name metadata. |
| `sliceId` | string | No | Smithy slice correlation id. It does not by itself make the dispatch slice-driven: see `attemptId`. |
| `attemptId` | string | No | Dispatch attempt ID and Hatchery job ID. Supply it with `stewardDeadline`. Only the Legate supplies it, so a request that carries it is a dispatch the Legate tracks: with a `sliceId` it gets the review-only handoff, and the Legate asks for publication later. For a request without it Hatchery invents the id and the handoff is standalone, whatever `sliceId` it names. Hatchery passes the attempt id to Castra in the launch metadata, and Castra writes it into the Steward's session record. |
| `stewardDeadline` | ISO UTC timestamp string | No | Absolute deadline for Hatchery's part of the dispatch, from manager launch to the handoff. Supply it with `attemptId`. It also aborts the Castra Steward session launch. If Castra creates the session after the deadline, Hatchery stops it and records `timeout`. It does not bound the Steward's review or publication, which happen after the job ends. |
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
| `result.application` | object | Verified patch application with `spawnId`, `status: "applied"`, `touchedPaths`, and `appliedAt`. The patch is staged in the Steward's checkout; nothing is committed. |
| `integrationOutcome` | `PrIntegrationResult` | Terminal success or failure. A success is the handoff: `application`, the Steward's `branch`, and the `stewardSessionId`, `worktreePath` and `artifactsDir` identifiers. It carries no commit and no pull request. A failure carries `failureReason`, a fixed `diagnostic` and whatever of those was reached. A `persistence` failure means the job could not confirm the Brood write. |
| `error.agentFailureReason` | string | Validated agent failure category when available. |
| `error.message` | string | Present when execution fails. |
| `error.stewardKept` | `true` | Present when the Steward had been prompted before the failure and Hatchery kept its session, checkout and branch (the handoff could not be recorded). `error.message` then ends "The Steward had already been prompted, so its session, checkout and branch were kept." The caller reads Brood's record for the attempt to learn whether the handoff was recorded. |
| `error.failure` | `LaunchFailure` | Present on every failed job: `{ class, retry, reason, evidence? }` (`src/hatchery/launch-failure.ts`). `class` is a bounded launch-failure class (`castra_error`, `docker_error`, `timeout`, `worker_exit`, `result_missing`, `tessera_unreachable`, `rate_limit`, `patch_apply_failed`, `patch_conflict`, `extraction_rejected`, `persistence`, `missing_lifecycle`, `branch_collision`, `agent_declined`, `auth`, `other`; `commit_failed`, `push_failed` and `pr_failed` remain valid for failures recorded while Hatchery published, and nothing produces them now). `reason` is the bounded code behind the class: a failed handoff is class `castra_error` with reason `handoff_failed` when the job carries an integration attempt. `retry` is the policy the legate follows: `auto` (backoff), `adopt` (an open PR owns the branch), `operator` (unpushed work in the way), or `until_input_changes` (the agent declined). `evidence` is bounded and never holds raw subprocess output: the colliding `branch`, its `worktreePath` and `verdict`, up to 10 unpushed `commits` with `commitCount` and `touchedFileCount`, open `prNumbers`, the agent's last message (`agentMessage`, at most 2,000 characters, token-shaped strings redacted), the snapshot `baseCommit`, and each plan `artifacts` entry's blob id at that commit. A failure that also carries an `integrationOutcome` reports the class of what failed: the throw site's class when it attached one, else one derived from the error type and the spawn stage (a Tessera/GitHub read code, `docker_error` for a build or container error, `persistence` for the spawn record, `castra_error` for the Steward launch). A failure before the worker produced a patch has `integrationOutcome.failureReason` `spawn_failed`, and `error.message` is the class's fixed diagnostic (for example "Docker could not build or run the worker container."). Two earlier failures keep their own reason: a deadline expiry (including a `docker wait` timeout) is `timeout`, and a failure to bind the attempt in Brood is `persistence`. `extraction_rejected` means a reported patch yielded no eligible patch through file retrieval and validation. `rate_limit` is classified from codex output, but no recorded rate-limited output exists to test it against. |
| `error.application` | object | Present when the Steward apply path fails. Includes `spawnId`, `status: "failed"`, `touchedPaths`, and a bounded `diagnostic` code. `error.application` stays present when the failure also carries an `integrationOutcome`, including across the worker thread boundary. |

Hatchery's part of a dispatch ends at the handoff. It applies the validated
patch to the Brood-recorded linked checkout and stages it (`git apply --index`,
with a three-way fallback), checks that exactly the admitted paths are staged
and that the checkout is still on its recorded branch, and then sends the
Steward one prompt. The prompt names the `march-steward:steward-review` skill,
gives the original request and the artifact paths, and states the contract in
full so a Steward whose skill did not load can still finish: review and verify
the staged change, correct what it can in the checkout, and end the turn with
`march steward report review --verdict <passed|unavailable|failed|steering>
--summary "…"`. A planning request (`smithy.cut`, `smithy.render`, …) adds the
steering check and the `steering` verdict, reported with one `--question` for
each open decision. The prompt tells the Steward not to commit, push or open a
pull request in that turn.

The review-only prompt goes to a dispatch the Legate tracks: one that names a
slice and whose request carried the Legate's `attemptId`. Every other dispatch
gets a standalone prompt instead: an ad-hoc `march hatchery spawn`, with or
without `--slice-id`, and any other request that left `attemptId` out. No
Legate follows such a dispatch, so nothing would read a verdict or ask for
publication, and a slice id alone does not change that. The standalone prompt names both skills
(`march-steward:steward-review`, then `march-steward:steward-pr`) and asks for
the review and the pull request in one turn. It tells the Steward to skip both
`march steward report` commands, to end with `PR: <url>` on the final line, and
to end with a `NEED:` line when the review fails or a step cannot be completed.
A failed review commits and pushes nothing. A planning request keeps the
steering hold: the Steward opens the pull request as a draft, adds the
`march:needs-steering` label and lists the questions under
`## Steering required`. The mode is the `march.steward.handoff_mode` attribute
of the `steward.send` span (`review` or `standalone`), and the job summary of a
standalone dispatch ends "to review and open the pull request" where a
Legate-tracked one ends "for review".

Hatchery creates no commit, pushes nothing, opens no pull request and reads
nothing back from the Steward's session. The Steward reports its verdict and,
later, the pull request it opened to Herald (`slice.steward.review`,
`slice.steward.published`). The Legate reads the verdict from the fold and
sends the publication prompt (`march-steward:steward-pr`). The Steward's
commit, push, title and description, and the `march:needs-steering` draft and
label for a `steering` verdict, are described in the
[Steward contract](../steward/contract.md).

For a job with an integration attempt, Hatchery records the success in Brood
only after Castra accepts the prompt. If the send fails the job fails with
`handoff_failed`, and Hatchery removes the Steward session and its worktree and
branch (or parks them, with `MARCH_HATCHERY_PARK_FAILED`), so the next dispatch
starts clean. A failed send does not prove the Steward is unprompted: Castra
finishes a send it has started even when the caller stops waiting. Hatchery
removes that Steward all the same, because the attempt is now recorded as
failed, and a failed attempt's Steward is always removed (here, or by the
Legate's cull once the slice is escalated). Nothing that Steward did is
committed before its verdict, so the removal discards at most the edits of an
attempt that is dispatched again from the start; with parking they stay in the
parked checkout. If the prompt was delivered and the success then
cannot be recorded, the job fails with `persistence` and Hatchery removes
nothing of the Steward: its session, checkout and branch stay, and are not
parked. The Steward already has the work, and what Brood holds is unknown,
because the write may have landed before its acknowledgement was lost. The job
error carries `stewardKept: true`, the `spawn.rollback` span carries
`march.rollback.steward_kept = true`, and the worker container and image are
still removed. The caller settles it against Brood: the Legate reads the
attempt, proceeds when the handoff was recorded, and otherwise confirms the
failure and removes that Steward by exact path. A deadline that passes before
the record is written stays a `timeout`: Hatchery stops the Steward session and
keeps its checkout. A dispatch that collides with an existing branch at
manager launch is never resumed: it is classified by the self-heal verdict
below.

Hatchery binds each attempt to the actual artifact-producing spawn and its
absolute deadline in Brood before extracting a patch. A retained job is
returned when the caller repeats a POST with its attempt ID. If the request
omits the attempt ID and deadline, Hatchery generates both using
`MARCH_STEWARD_TIMEOUT_MS` (3,900,000 ms by default). Hatchery checks the
lifecycle row and validated extraction before applying. Expiry before the
handoff is recorded stops the Steward session, keeps its checkout, and records
`timeout`; the job then accepts no late result. Git phases are bounded and
traced on the slice.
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

### `POST /canary` and `GET /canary`

| Field | Contract |
|-------|----------|
| Method and path | `POST /canary`; `GET /canary` |
| Request envelope | `POST`: optional JSON body `{ "backend": string }` to run one backend (even one whose credential is missing, so the canary reports it). Without it, every backend whose credential is present, the dispatch backend first; with none present, the dispatch backend. `GET`: none. |
| Response envelope | `POST`: `202` with `{ id, joined, backends }` as soon as the run starts. `joined` is true when a run already going covers every backend asked for: the request joins it instead of starting another. A request for a backend the running run does not cover starts a run that waits for it, so two canaries never run at once and the result is for the backends asked for. Only the timer, or a run covering every backend the timer runs, resets the timer's interval. `GET`: `200` with `{ enabled, interval_seconds, timeout_seconds, running, last_run, latest, last_success_at, booted_at }`. A run is `{ id, trigger, backends, startedAt, finishedAt?, results }`; `latest` maps each backend to its latest result. |
| Visible status or error behavior | An unknown `backend` returns `400` with `{ "error": string }`. A canary that fails is a result, never an HTTP error. |

The canary runs the worker half of a real spawn, the same `runSpawnWorker` a
dispatch runs: the snapshot image build, `docker create`/`cp`/`start`/`wait`/`logs`,
the real agent CLI with one short turn, the worker result read from the stopped
container, the agent-failure scan, the ending's class and the bounded patch file
with its checks. Its repository is a temporary directory Hatchery
makes: one file (`CANARY.md`), one commit. The task asks the agent to append one
line carrying a random nonce; the canary passes when the worker's patch file
passes the checks a spawn applies and adds that line. Each result is:

| Field | Meaning |
|-------|---------|
| `backend`, `ok` | The backend, and whether it passed. |
| `class` | `null` on success, else the launch-failure class from the same code a spawn uses: `auth`, `rate_limit` or `timeout` from the agent-failure scan; `agent_declined` or `worker_exit` from the exit code; `extraction_rejected` when no patch, or a patch without the line, came back; `docker_error` for a build or container failure (a missing base image fails at `image_build`); `timeout` past the bound; `other` otherwise. |
| `reason` | The class's fixed text (the `spawn_failed` diagnostics of the integration outcome). |
| `detail` | `credential_missing` (nothing ran), `canary_line_missing`, `worker_crashed` (the worker thread ended before reporting), or `null`. |
| `stage` | `image_build` or `container_run` on failure, else `null`. |
| `exitCode`, `spawnId`, `startedAt`, `finishedAt`, `durationMs` | The worker's exit code when it ran to the end; the canary's own id (`canary-<date>-<hex>`). |

Rules:

- It touches no profile repository and creates no Steward session, branch,
  worktree, spawn record, Brood row, Herald event or pull request. Castra, Brood
  and Tessera are not called.
- Its container, image and repository are removed on every path. A canary is
  never parked, whatever `MARCH_HATCHERY_PARK_FAILED` says.
- One canary at a time, one backend after another, in a worker thread. Each
  backend's run is bounded end to end by `MARCH_HATCHERY_CANARY_TIMEOUT_SECONDS`
  (default 300).
- A canary is not a job: it is not in `GET /spawns/:id`, the spawn window, the
  dispatch or spawn-run metrics, or the active-spawns gauge. It holds no spawn
  slot.
- It runs on demand, after `march upgrade` (once Hatchery is ready), and on a
  timer: `MARCH_HATCHERY_CANARY_INTERVAL_SECONDS` (default 21600, `0` turns the
  timer off). The first timer canary runs 5 minutes after start; after that one
  is started when the last run started an interval ago.
- Results are in memory; a restart clears them.

`march hatchery canary [--backend <name>] [--timeout <s>] [--json]` starts one
and waits for it, printing one line per backend, and exits non-zero when any
backend failed.

## Invariants

- The service accepts a spawn request only after `prompt`, `backend`, and `repoPath` are present and usable by the HTTP boundary.
- `POST /spawns` creates an in-memory job and returns before the spawn worker reaches a terminal state.
- Job status is one of `pending`, `running`, `succeeded`, or `failed`.
- A successful job record exposes `result`; a failed job record exposes `error.message` and `error.failure`.
- After a successful wait, Hatchery reads the stopped container's
  `/march/.march-worker-result/result.json` before cleanup or parking. The
  copy needs no container network, leaves the source intact, accepts regular
  files only, and follows no links. Retrieval has up to 15 seconds (less when
  a Legate-tracked attempt's Steward deadline is nearer), a 64 KiB
  payload limit checked before reading the body, and a JSON nesting limit of 4.
  The [Spawn contract](../spawn/contract.md) describes the versioned payload and
  exit status. Bounded retrieval follows [March's vision](../../vision.md) and
  [operating philosophy](../../operating-philosophy.md#3-failures-are-clean-exits-not-hangs).
- Failure precedence is wait timeout, recognized agent CLI failure, runtime
  retrieval failure (`docker_error`), then the worker result. An unusable result
  yields `result_missing` with `auto` retry and one of `result_absent`,
  `result_malformed`, `result_unsupported_version`, `result_oversized`,
  `result_not_regular_file`, or `result_inconsistent`. These are dispatch
  metric reasons. The spawn span records the validated outcome and, on failure,
  the failure class, retry policy, and stage. If the Steward deadline passes
  before the result is classified, the ending is `timeout` regardless of the
  result.
- After a successful container wait, Hatchery saves one retrieval record in
  `~/.march/logs/hatchery-spawns/<spawnId>/worker-result.json` beside
  `spawn-output.log`. The record precedes outcome classification and cleanup.
  It contains the Hatchery-owned `spawnId`, ISO UTC `retrievedAt` timestamp,
  numeric `containerExitCode`, and retrieval `status`. The `retrieved` status
  carries the validated `result`. Each other status carries a fixed, bounded
  `diagnostic`. The statuses are `absent`, `malformed`, `unsupported_version`,
  `oversized`, `not_regular_file`, `inconsistent`, and `runtime_error`.
  The diagnostic excludes raw invalid payloads and runtime output. A container
  wait timeout produces no retrieval record. A save failure follows the spawn
  record persistence failure path and errors the `spawn.result.persist` span.
  The stopped-container copy leaves the original available in parked containers.
  Brood continues to archive its existing inputs, including registry extraction
  data. See [March's vision](../../vision.md) and
  [operating philosophy](../../operating-philosophy.md#3-failures-are-clean-exits-not-hangs).
- A validated `no_changes` yields `agent_declined` (`until_input_changes`)
  with the bounded last agent message and host snapshot evidence.
  `uncommitted_changes` and `agent_failed` yield `worker_exit` (`auto`).
  Only an eligible `patch_produced` reaches the patch copy. Hatchery reads
  `patch.diff` beside `result.json` before removal or parking, with a 16 MiB
  actual-byte limit and a 15-second deadline. It accepts regular files without
  following links. The declared size and SHA-256 are recorded as `workerPatch`
  in `metadata.json`; validated UTF-8 text is recorded and applied byte for byte.
  Invalid files produce `extraction_rejected` with `auto` retry and one of
  `patch_missing`, `patch_empty`, `patch_not_regular_file`, `patch_oversized`,
  `patch_mismatch`, or `patch_not_utf8` on the launch failure, extraction
  record, and errored spawn span. Unsafe paths and links that resolve outside
  the destination use `patch_extraction_failed`. A copy runtime failure yields
  `docker_error` without an extraction record.
- A `manager.launch` collision is classified from the self-heal verdict:
  unsafe `open-pr` → `adopt`, unsafe `diverged` → `operator`,
  anything else → `auto`.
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
| Unknown canary backend | `POST /canary` | `400` with `{ "error": string }` | The `backend` is not registered; the message includes supported backend names. |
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
