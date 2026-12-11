# Handoff: DevOps Work Loop, phase 1, after slice 2

Written 11 Dec 2026 at the end of the session that built slice 2. Read this, then `CLAUDE.md`, then
`.claude/memory/mistakes.md` and `patterns.md`. The spec is the vault's `Projects/DevOps Work Loop/Phase 1 handoff —
engine, method and desktop app.md` and `DevOps Work Loop — Design.md`. Their "Already decided" lists stand: don't
reopen them.

## Where it stands

- Slices 1 and 2 are done on branch `nick/phase-1`. The repo is local only: no GitHub remote, nothing pushed.
- **Slice 2, the session runner:** `src/runner/` (see the CLAUDE.md Layout table), the SQLite store in `src/store/`, and a
  dev host (`npm run host`, `npm run ctl -- <command>`) that stands in for the desktop app until slice 4.
- 86 tests (`npm test`, about 15 s: the runner's end-to-end tests spawn a fake `claude`), type check clean.
- New facts from probes are in `docs/claude-cli.md`, marked tested:
  - a hook that overruns its timeout gets the tool denied;
  - resuming a session that was never written gives "No conversation found".

## The slice 2 check: passed

A live job on a scratch repo, with the real `claude` 2.1.332 on Nick's login: "Add a goodbye: `node greet.js <name> --bye`
… ask Nick what the goodbye should say".

- Understand asked its question on the card. The answer resumed the same session, and it wrote `brief.md` with
  `Visible change: yes`. Plan resumed the author session and the card waited at the plan gate. Approved.
- Build (new session) asked to run a Bash command, and an approval card appeared. **The host was then killed hard**
  (`taskkill /F`, host process only).
- On restart: the build run was marked `interrupted`, the same session resumed, and the approval came back as a new
  card. The build finished and committed. A fresh reviewer session ran the tests (another card) and wrote `Open
  findings: 0`. The card waited at "open the PR?".
- open-pr then **stopped the card** with "the repo has no origin remote to open a PR on", as it should for a scratch repo.
- **Subscription proved:** `claude auth status` gives `authMethod: claude.ai` before every step, and all 6 runs recorded
  `apiKeySource=none`. The runner kills any run whose init says otherwise (tested with the fake).
- Usage (the list-price estimate from `result`, not billing): about $1.22 for the five finished runs, about 2 min of
  run time. The killed run reports nothing.

Not exercised live (covered by the fake-claude tests only):
- **fix and recheck:** the review found nothing. Slice 3's planted bug will exercise them.
- **opening a real PR:** open-pr and check-pr are tested with a fake `exec` only. Proving them live needs a remote:
  a private scratch repo on GitHub, which is Nick's call (see "Ask Nick").
- **Azure DevOps:** `az repos pr create` with `@file` arguments is untested. Probe it on a real ND repo in slice 5.

## Decisions taken in slice 2 (Nick can overrule)

- **An approval waits 30 min** (`--approval-minutes`). Then the app denies it, ends the step and shows it as a question
  ("A permission prompt waited 30 min…"). Answering resumes the step, and it asks again. The hook's own timeout is 60 s
  longer, so the app always answers first.
- **Steps run `--permission-mode acceptEdits`, with `--strict-mcp-config`.** Edits go ahead; every Bash command asks.
  The tiny live job raised 4 cards, two of them only to read files (`ls`/`cat`). Real jobs will ask a lot. The design's
  "approvals that grow into trust" is the fix. A cheap first step for slice 3 or 4: let read-only commands through with
  `--allowedTools` (e.g. `Bash(git diff:*)`, `Bash(npm test:*)`). Check the rule syntax against the docs first.
- **The job's base is the repo's HEAD when the job starts** (its branch is the PR's target), not origin's default branch.
- **Worktrees live in the app's data folder** (`%LOCALAPPDATA%\work-loop\worktrees\<job>`), outside any folder with a
  `CLAUDE.md`. Each is on branch `work-loop/<job id>`. `.work-loop/` is excluded through the repo's `info/exclude`.
- **The builder may commit; open-pr commits whatever is left**, with the PR title as the message.
- **A crash usually takes the `claude` child with it.** That's observed once, not guaranteed: its stdout pipe breaks.
  The restart's kill (only a pid still running `claude`) is the safeguard.
- **The dev host's control route** needs a per-run token kept in `<data>/control.json`. The hook route needs none: a
  hook can only raise a card, never answer one.

## Slice 3: the method plugin (from the Phase 1 handoff)

**Scope:** the instructions for each step, with the reviewer's narrow inputs. **Check:** a planted bug in a scratch repo
is caught by the reviewer and fixed.

- `src/runner/prompts.ts` holds stand-in instructions. The plugin replaces them. Load it per run with `--plugin-dir`
  (still to test: init's `plugins` and `plugin_errors`), and keep the runner's prompt to the step name and the request.
- **The runner relies on** `Visible change: yes|no` in brief.md, `Open findings: N` in findings.md, and `question.md`
  for questions. Keep them, or change `src/runner/handover.ts` with them.
- **The reviewer's narrow inputs are asked for, not enforced.** Today the prompt tells the reviewer not to read
  `plan.md`, and it can still read it. Choose how to enforce it, for example:
  - give the reviewer a review folder holding only the ticket, the "How we'll know" section and the diff;
  - or deny it `Read` on `.work-loop/plan.md` with a permission rule.
- The live check above shows how to drive a job:
  1. Make a scratch repo under the session's scratchpad, not under `C:\Users\NickW\Claude\`, whose `CLAUDE.md` would load.
  2. Start the host with `--data <scratch>/data`.
  3. Send commands with `npm run ctl -- --data <scratch>/data …`.
  4. To crash it, kill the host's `node.exe` alone: run it as `node --import tsx src/host.ts` so it is one process.

## Ask Nick (one at a time)

1. Create a private scratch repo on GitHub under Wardy-uk, so open-pr and check-pr can be proved live? Until then,
   they're tested against a fake only.

## Still to test

- `--input-format stream-json`: the message box (slice 4).
- `--plugin-dir` (slice 3).
- `claude --resume <id>` in VS Code, terminal or panel (slice 4).
- The Atlassian connector in a non-strict `-p` run (slice 5).
- `az repos pr create` / `list` (slice 5).
- Hook waits longer than 90 s (only 90 s was tried; the app uses 30 min).
