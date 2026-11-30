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
| Response envelope | `200` with `{ "status": "ok" }`. |
| Visible status or error behavior | Basic process health only; this route does not report dependency readiness. |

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
stayed green.

```json
{
  "ready": true,
  "state": "ok",
  "docker": true,
  "castra": true,
  "github": { "ok": true, "source": "tessera", "reason": null },
  "spawns": {
    "recent": 20, "failed": 0, "consecutive_failures": 0,
    "last_error": null, "last_error_at": null,
    "last_success_at": "2026-11-22T12:00:00.000Z"
  },
  "reasons": []
}
```

| Field | Meaning |
|-------|---------|
| `ready` | `state != "down"`. Kept for older readers. |
| `state` | `ok` \| `degraded` \| `down`, derived from the checks below. |
| `docker` | Docker is available to run sibling spawn containers. |
| `castra` | Castra is reachable for steward session handoff. |
| `github.ok` / `github.source` | Whether a spawn can get a GitHub app/read credential. Tessera is the only supported source. `ok` is true only when Tessera is configured (`MARCH_TESSERA_URL` and a client key from `MARCH_TESSERA_CLIENT_KEY_FILE` or `MARCH_TESSERA_CLIENT_KEY`), reachable, its `github-app` provider reports `ok`, and Tessera accepts Hatchery's own key with an app grant of `read` (or `write`) access. Hatchery checks the provider with the unauthenticated `GET /status` and its own key and policy with the authenticated `GET /v1/client`, both in parallel with a 1.5 s timeout. The answer is cached for 5 s (re-checked at once if the key changes), so `/readyz` never hangs and mints nothing. `source` is `tessera` when Tessera is configured, `fallback` when only the ambient-token fallback (`MARCH_TESSERA_GH_TOKEN_FALLBACK=1` with `GH_TOKEN`/`GITHUB_TOKEN`) is set, and otherwise `none`. A `fallback` source is never `ok`. |
| `github.reason` | `null` when `ok` is true. Otherwise one of: `tessera:unconfigured`, `tessera:unreachable` (no answer, or an answer other than 200), `tessera:provider_<state>` (the `github-app` provider is `unconfigured`, `degraded` or `invalid`), `tessera:unauthorized` (Tessera rejects Hatchery's key), `tessera:policy_denied` (Hatchery's grants hold no app read access), `tessera:invalid_response` (the client check got an unrecognizable answer, for example from a Tessera without `GET /v1/client`), or `using ambient GH_TOKEN instead of Tessera (fallback is not a supported credential path)`. |
| `spawns` | In-memory rolling window over the last 20 finished jobs: `recent` and `failed` counts, `consecutive_failures` since the last success, and `last_error`, which is a low-cardinality reason code (a Hatchery GitHub code such as `tessera:unconfigured`, one of `worker_exit`, `patch_apply_failed`, `branch_collision`, `castra_error`, `docker_error`, `timeout`, `other`, or the integration `failureReason` of a job that carries an attempt, such as `handoff_failed`). Also `last_error_at` and `last_success_at` (ISO, or `null`). A restart resets the window. |
| `reasons` | One human sentence per failing check. Empty when `state` is `ok`. |

State rules:

| State | When |
|-------|------|
| `down` | `docker` is false, or `castra` is false, or `github.ok` is false (including when Tessera is not running or cannot vend credentials), or `consecutive_failures >= 5`. |
| `degraded` | Not down, and `consecutive_failures >= 2`. |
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
| `error.failure` | `LaunchFailure` | Present on every failed job: `{ class, retry, reason, evidence? }` (`src/hatchery/launch-failure.ts`). `class` is a bounded launch-failure class (`castra_error`, `docker_error`, `timeout`, `worker_exit`, `tessera_unreachable`, `rate_limit`, `patch_apply_failed`, `patch_conflict`, `extraction_rejected`, `persistence`, `missing_lifecycle`, `branch_collision`, `agent_declined`, `auth`, `other`; `commit_failed`, `push_failed` and `pr_failed` remain valid for failures recorded while Hatchery published, and nothing produces them now). `reason` is the bounded code behind the class: a failed handoff is class `castra_error` with reason `handoff_failed` when the job carries an integration attempt. `retry` is the policy the legate follows: `auto` (backoff), `adopt` (an open PR owns the branch), `operator` (unpushed work in the way), or `until_input_changes` (the agent declined). `evidence` is bounded and never holds raw subprocess output: the colliding `branch`, its `worktreePath` and `verdict`, up to 10 unpushed `commits` with `commitCount` and `touchedFileCount`, open `prNumbers`, the agent's last message (`agentMessage`, at most 2,000 characters, token-shaped strings redacted), the snapshot `baseCommit`, and each plan `artifacts` entry's blob id at that commit. A failure that also carries an `integrationOutcome` reports the class of what failed: the throw site's class when it attached one, else one derived from the error type and the spawn stage (a Tessera/GitHub read code, `docker_error` for a build or container error, `persistence` for the spawn record, `castra_error` for the Steward launch). A failure before the worker produced a patch has `integrationOutcome.failureReason` `spawn_failed`, and `error.message` is the class's fixed diagnostic (for example "Docker could not build or run the worker container."). Two earlier failures keep their own reason: a deadline expiry (including a `docker wait` timeout) is `timeout`, and a failure to bind the attempt in Brood is `persistence`. `extraction_rejected` means a worker that exited 0 but whose output yielded no eligible patch (no patch line, an empty patch, or a patch the eligibility check refused); the scaffold always prints the patch line after a commit, so in practice that is an empty or refused patch. `rate_limit` is classified from codex output, but no recorded rate-limited output exists to test it against. |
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

## Invariants

- The service accepts a spawn request only after `prompt`, `backend`, and `repoPath` are present and usable by the HTTP boundary.
- `POST /spawns` creates an in-memory job and returns before the spawn worker reaches a terminal state.
- Job status is one of `pending`, `running`, `succeeded`, or `failed`.
- A successful job record exposes `result`; a failed job record exposes `error.message` and `error.failure`.
- A recognized agent failure (for example an authentication failure in the logs) keeps its own class. Otherwise a worker that exits 3 with the scaffold's no-commit line is `agent_declined` (`until_input_changes`), and any other non-zero exit is `worker_exit` (`auto`). The line is `march-spawn: worker produced no commit and the worktree is clean`, alone on a line of the container's stdout. Hatchery classifies from the log it captures (`spawn-output.log`), which is the container's stdout only: stderr is never parsed, and the same text quoted inside the agent's own output does not count. The container's stderr is saved as its own artifact, `spawn-stderr.log`, beside `spawn-output.log` in `~/.march/logs/hatchery-spawns/<spawnId>/` (cut to its last 1 MiB). The artifact is best-effort: a stderr file that cannot be opened or cut never fails the spawn, though a failed `docker logs` read still fails it at `container_run`, as before; that failure's message names the saved file and does not quote it. It is for an operator to read: it never enters a failure's evidence, an event, a span or a metric. A `manager.launch` collision is classified from the self-heal verdict: unsafe `open-pr` → `adopt`, unsafe `diverged` → `operator`, anything else → `auto`.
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
| Readiness down | `GET /readyz` | `503` with the readiness body, `state: "down"`, `ready: false` | Docker or Castra is unavailable, Tessera cannot give Hatchery a GitHub credential, or the last 5 or more spawns failed. `reasons` names each cause. |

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
