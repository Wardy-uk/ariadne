# Handoff: DevOps Work Loop, phase 1, after slice 1

Written 11 Dec 2026 at the end of the session that built slice 1. Read this, then `CLAUDE.md`, then
`.claude/memory/mistakes.md`. The spec is the vault's `Projects/DevOps Work Loop/Phase 1 handoff — engine, method and
desktop app.md` and `DevOps Work Loop — Design.md`. Their "Already decided" lists stand: don't reopen them.

## Where it stands

- **Slice 1 is done at `bc34edd`** on branch `nick/phase-1`. The repo is local only: there's no GitHub remote yet, and
  nothing has been pushed. The private repo under Wardy-uk is agreed; create it and push only when Nick says.
- `src/core/job.ts`: the job model, and `waitsOnYou(job)`, the one rule for "waits on you". It's true for a waiting
  decision, a pending approval or a Stopped card.
- `src/core/machine.ts`: the pure state machine, `transition(job, event, at) → { job, effects, rejected }`.
- `src/core/scheduler.ts`: which queued jobs start (3 slots; only running sessions hold one).
- 65 tests (`npm test`); type check clean (`npm run typecheck`).
- Nick's changes after review, all in `bc34edd`:
  - Stopped counts as waiting on you.
  - "Open the PR anyway" carries `openFindings` into the `OpenPr` effect, and the PR description lists them.
  - Resume at a PR step runs a read-only `check-pr` first, then offers carry on or start again.
- Nick confirmed these three choices:
  - fix and re-check stay in the Review column;
  - findings left after the re-check wait on Nick instead of looping;
  - a restart while opening the PR stops the card.
- His phase 2 note (split "waiting on a colleague" from `waitsOnYou`) is in the vault's Phase 2 handoff.

## What the probes proved

See **`docs/claude-cli.md`**: every fact there is marked as docs or tested, on Claude Code 2.1.332. In short:

- Runs are on Nick's subscription. `claude auth status` gives `authMethod: "claude.ai"`, Team. Every run's init event
  has `apiKeySource: "none"`. That's how slice 2 proves it.
- `--session-id <uuid>` sets a new session's id up front. `--resume <id>` keeps it.
- The `stream-json` event and `result` field names are confirmed.
- A `PermissionRequest` hook passed with `--settings` fires in `-p`, with `tool_name` and `tool_input`. Returning
  allow lets the tool run. Approvals use this, not the undocumented `--permission-prompt-tool`.
- Nick's full setup loads 658 tools and about 62k tokens per run. `--strict-mcp-config` cuts that to 33 tools and
  about 18k, but it also drops the claude.ai connectors. So code steps run strict; Jira steps don't.

## Still to test

- `--input-format stream-json`: the wire format for sending the card's message box into a running step.
- `--plugin-dir <path>`: loading the method plugin for one run (check init's `plugins` and `plugin_errors`).
- How long a `PermissionRequest` hook may block (its `timeout`) before a waiting approval should end the step and
  resume it later. Probe it with a hook that sleeps.
- Whether `claude --resume <id>` in a VS Code terminal, or the Claude Code panel, picks up a step's session (for
  "Open in VS Code").
- That `-p` without `--strict-mcp-config` still gets the Atlassian connector for Jira steps. Init showed
  `claude.ai Atlassian MCP: connected` in probe 1. Confirm a real read works in slice 5.

## Slice 2: the session runner (from the Phase 1 handoff)

**Scope:**
- a git worktree per job;
- one `claude -p` run per step, reading its live JSON output;
- permission prompts becoming approval cards;
- a step's question ending the run, then resuming it with the answer;
- resume across an app restart.

**Check:**
- one fake job runs through all the steps against a scratch repo, and survives the app restarting mid-step;
- it is proved to run on Nick's subscription, not a key (`claude` shows how it is signed in).

**How it fits slice 1:** the runner carries out the machine's effects (`RunStep`, `OpenPr`, `CheckPr`,
`AnswerApproval`, `Notify`) and feeds back events (`SessionStarted`, `StepEnded` with a `StepCheck`,
`ApprovalRequested`, `AppRestarted`). Keep the machine pure, and put all I/O in the runner.

Suggestions, not decisions:
- Use `--session-id` for every new step, and emit `SessionStarted` before spawning. Then a crash before init still
  leaves a resumable id.
- Keep the handover files (`brief.md`, `plan.md`, `findings.md`, `question.md`) in the job's worktree, under a folder
  listed in `.git/info/exclude`. That keeps ticket content out of commits without touching the target repo's
  `.gitignore`.
- Have the hook script call back to the app over localhost HTTP, and block until Nick answers or its timeout ends.
- Remove the four auth variables from the child's environment, and refuse to start a step unless `claude auth status`
  says `claude.ai`.
- `OpenPr` and `CheckPr` need to know GitHub from Azure DevOps. Decide that per repo (from the remote URL) in the
  runner, not the machine.
- Persist jobs in SQLite (slice 4 needs it, but restart survival needs it now). The job is plain JSON, and a test
  already round-trips it.

## What I'd do differently

- **Probe the real CLI sooner.** Two rounds with the docs agent left the key contracts "unverified". Two tiny
  `claude -p` runs settled them for about $0.35. For anything about the CLI's behaviour, probe first, then read
  docs for what a probe can't show.
- **Skip the `claude-api` skill.** It covers the API and Managed Agents, not the CLI or the Agent SDK. It was the
  wrong tool here and is large.
- **Nothing was read for slices 4 and 5 yet:** the mock-up (https://claude.ai/artifact/7Vw93j6nqnAzjLGoBGSXMv) and
  the `t2-daily-workflow` skill. Read each when its slice starts, not before. That keeps the session small.
- **Watch session length.** One slice per session is about right. Write the next handoff when a slice's check passes.
