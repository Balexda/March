# Tasks: Stewards Open Pull Requests as the Bot

**Source**: `specs/2026-11-15-013-tessera-credential-entitlement-service/tessera-credential-entitlement-service.spec.md` — User Story 5
**Data Model**: `specs/2026-11-15-013-tessera-credential-entitlement-service/tessera-credential-entitlement-service.data-model.md`
**Contracts**: `specs/2026-11-15-013-tessera-credential-entitlement-service/tessera-credential-entitlement-service.contracts.md`
**Story Number**: 05

## Slice 1: Deliver Fail-Closed GitHub Credential Shims
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: An explicitly configured steward worktree can use Tessera for GitHub CLI and Git credentials.

**Justification**: The shims can be used and tested with the US4 CLI and a fake Tessera before Castra activates them for steward launches.

**Addresses**: US5 portion of FR-024, FR-025–FR-027, FR-042; AS 5.1–5.4 and AS 5.6 at the shim boundary.

### Tasks

- [x] **Wrap the GitHub CLI with Tessera app credentials**

  Package a steward executable named `gh` using the US4 token command and the Steward Credential Shims contract.

  _Acceptance criteria_

  - Resolve the worktree's GitHub repository and request its app/write token from Tessera on every invocation, including repeated calls. Keep issued tokens in memory, out of arguments, files and diagnostics.
  - Run the real executable with unchanged arguments and preserve output and exit status. Replace inherited GitHub token variables and isolate its configuration from the host login.
  - Missing repository context, missing real executable, recursion and issuance failures exit nonzero with a sanitized one-line diagnostic before running the real executable. Cover AS 5.1, 5.3, 5.4 and 5.6 with fake Tessera and a substitute executable.

- [x] **Expose the Tessera Git credential helper**

  Add the documented helper command with thin CLI dispatch and issuance in `src/tessera/`. Update the affected Tessera subsystem contract.

  _Acceptance criteria_

  - A Git HTTPS credential request for `github.com` identifies the actual target repository and returns the documented username and app/write token. Ambiguous GitHub requests fail closed.
  - Requests for other hosts return no credentials. Store and erase operations consume the protocol input without persisting a token.
  - Denial or outage aborts Git credential acquisition with a sanitized one-line reason, including when Git could otherwise prompt or consult another helper. Verify behavior through real Git credential plumbing with fake Tessera for AS 5.2–5.4.

## Slice 2: Activate Bot Authentication in Steward Sessions
<!-- audience: builder; mode: how-to; length: 5-15 steps; diagram: optional; examples: forbidden -->

**Goal**: Ordinary Castra steward launches use the Slice 1 shims with plain `gh` and `git push`.

**Justification**: Enable both credential paths and scrub their launch environment in one rollout so the default steward path has no gap where it can use ambient GitHub auth.

**Addresses**: FR-025–FR-028, FR-042, FR-044, FR-045; AS 5.1–5.8 through the steward launch path.

### Tasks

- [x] **Provision credential shims for steward launches**

  Extend the host-side steward launch path in `src/castra/adapter.ts` and reuse Castra's steward asset provisioning where appropriate. This shipped with an interim steward key file; the per-session key task below replaces it (SD-003).

  _Acceptance criteria_

  - New and relaunched steward sessions resolve the wrapper first on `PATH`. GitHub SSH remotes resolve to HTTPS, preserving the destination repository, and existing GitHub HTTPS remotes use the same helper. The configuration leaves the operator's global Git configuration and non-steward sessions untouched.
  - Git supplies repository context to the helper. Host helper chains, embedded credentials, inherited auth headers and prompts cannot take over for GitHub in the steward path. With a populated host login and inherited tokens, cover AS 5.1–5.4 and AS 5.6 using the normal launch path and fake endpoints.
  - Keep affected Castra and steward subsystem contracts current.

- [x] **Scrub ambient GitHub tokens from steward tmux**

  Extend the anchor setup in `src/stack/up.ts` so `march up` cleans both GitHub token variables on the host tmux server Castra uses.

  _Acceptance criteria_

  - Neither token reaches new steward panes via a newly created anchor, an existing session environment or the running server's global environment. Later tmux environment imports cannot reintroduce the variables.
  - Verify AS 5.5 for cold startup and an already-running server. Verify that shell startup re-exports still cannot affect either shim. Surface scrub failures in startup diagnostics and an errored span without token values.

- [ ] **Commit as the bot with the operator as co-author**

  Apply the SD-004 decision in the steward launch path: steward commits use the bot's `commit_identity` from Tessera as author and committer and add a `Co-authored-by:` trailer for the operator, taken from the host Git `user.name` and `user.email`.

  _Acceptance criteria_

  - A real commit made in a steward worktree has the bot's name and noreply email as author and committer, and its message ends with a `Co-authored-by:` trailer naming the operator (AS 5.7). The operator's global Git configuration and non-steward sessions stay untouched.
  - If Tessera cannot supply the bot identity, or the host Git `user.name` or `user.email` is unset, the commit fails with a one-line reason and is not made under another identity.

- [ ] **Issue a Tessera key per steward session through Castra**

  Apply the SD-003 decision. Add the Steward Session Key routes to Tessera and have Castra request one with its own client key at each steward launch and relaunch, and revoke it on removal. Retire the shipped `~/.march/steward/tessera-client-key` file.

  _Acceptance criteria_

  - Each new or relaunched steward session holds its own key in its process environment only. No steward key exists in a file under the shared HOME or in the tmux server's global environment. Castra receives each key only in the issue response, passes it to the session and keeps no copy; no other service container ever holds one. Relaunching or removing a session makes its old key fail as `unauthorized` (AS 5.8).
  - Only `castra` can issue or revoke, and `castra` itself is denied every token request. Requests made with a session key are audited as `steward` with the session in `session_id`, separate from `subject`. Key digests survive a Tessera restart and `march up`, so running stewards keep working.
  - If Tessera cannot issue a key, the steward launch fails with a one-line reason and no session starts. `march tessera provision` no longer writes a steward key, and existing installs remove it.
  - Hatchery's PR and integration publishers (`src/hatchery/pr-publisher.ts`, `src/hatchery/integration-publisher.ts`) and the steward launcher template stop reading `~/.march/steward/tessera-client-key` in this same task, so no step removes the file while a reader remains. Publication keeps working with the credential source IQ-003 settles. Update the Tessera and Castra subsystem contracts.

- [ ] **Escalate a rejected workflow-file push**

  Apply the SD-005 escalation: a push touching `.github/workflows/*` fails closed, and the steward reports it instead of looking for broader access.

  _Acceptance criteria_

  - When GitHub rejects a steward push for a missing `workflows` permission, the shim exits nonzero with GitHub's reason, and the steward reports the slice as awaiting operator input through its existing escalation path.
  - Nothing requests `workflows` permission or retries the push under another identity. Cover this with a fake GitHub rejection.

## Implementation Boundaries

Follow March's [vision](../../docs/vision.md) and [operating philosophy](../../docs/operating-philosophy.md) for unattended launches, scoped access and bounded failures. Use fake Tessera and GitHub in CI. Run the repository's typecheck, build, tests and CLI spot-checks where the CLI changes.

## Specification Debt
<!-- audience: reviewer; mode: reference; length: index table + 1-3 sentences per item; diagram: optional; examples: discouraged -->

| ID | Title | Source Category | Impact | Confidence | Origin |
|----|-------|-----------------|--------|------------|--------|
| SD-011 | Interim PAT-backed `app` slot scope | Integration | High | Medium | spec:SD-011 |

SD-011 applies to the S2 workflow-push task: while the operator token backs `app`, GitHub may accept a workflow-file push, so that task's escalation holds only once the GitHub App is configured, unless SD-011 adds an interim guard.

### Resolved

The parent spec resolved these on 2026-11-29; see its Specification Debt section.

- **SD-001, SD-002** (provider secret and service key storage): no US5 change.
- **SD-003** (steward client-key delivery): Castra requests a key for each steward session from Tessera and delivers it into that session only. The S2 per-session key task applies it.
- **SD-004** (steward commit identity): the bot as author and committer, with the operator as `Co-authored-by:`. The S2 commit-identity task applies it.
- **SD-005** (workflow write permission): the `write` profile excludes `workflows`, so such pushes fail closed and the steward escalates. The S2 workflow-push task applies it.

## Open Implementation Questions
<!-- audience: builder; mode: reference; length: one table row per question; diagram: optional; examples: discouraged -->

| ID | Question | Slice | Settled By | Origin |
|----|----------|-------|------------|--------|
| IQ-001 | Which launch hook preserves steward Git configuration across both new and reused worktrees? | S2 | reading code | local |
| IQ-002 | How does Castra put the session key into the steward process environment through agent-deck, without setting it in the tmux server's global environment? | S2 | reading code | spec:SD-003 |
| IQ-003 | Which credential do Hatchery's PR and integration publishers use once the steward key file is gone: the steward session's own key, through a call the session makes, or a Hatchery-held grant? The spec forbids any service container holding a steward key. | S2 | reading code | spec:SD-003 |

## Dependency Order
<!-- audience: builder+ai-input; mode: reference; length: tables only; diagram: optional; examples: discouraged -->

| ID | Title | Depends On | Artifact |
|----|-------|------------|----------|
| S1 | Deliver Fail-Closed GitHub Credential Shims | — | — |
| S2 | Activate Bot Authentication in Steward Sessions | S1 | — |

### Cross-Story Dependencies

| Dependency | Direction | Notes |
|------------|-----------|-------|
| US4 — Fetch Tokens Through One Client | depends on | Supplies the fail-closed token CLI and shared client. |
| US9 — Remove Ambient GitHub Credentials | depended upon by | Requires steward authentication to work before stack-wide removal of ambient credentials. |
