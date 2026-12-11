# Handoff: DevOps Work Loop, phase 1: slice 3 done, slice 4 (desktop app) next

Written 11 Dec 2026. Read this, then `CLAUDE.md`, then `.claude/memory/mistakes.md` and `patterns.md`. The spec is the
vault's `Projects/DevOps Work Loop/Phase 1 handoff — engine, method and desktop app.md` and `DevOps Work Loop —
Design.md`. Their "Already decided" lists stand: don't reopen them.

## Where it stands

- Branch `nick/phase-1`, local only; nothing pushed. 119 tests (`npm test`, about 40 s), type check clean.
- Slices 1 (machine), 2 (session runner) and 3 (method plugin) are done. `docs/claude-cli.md` holds every probed CLI
  fact; `method/README.md` holds the method's contract with the app.
- **The dev host** (`npm run host`) may still be running from the last session. `npm run ctl -- jobs` shows it, and
  `npm run ctl -- quit` stops it. Jobs carry on when it starts again.
- **Scratch GitHub repo:** `Wardy-uk/work-loop-scratch` (private). Its clone's path is in `repos.json`; it was under
  a session scratchpad, so clone it again if it's gone, and update the path in `repos.json`. PRs #1, #2 and #3 are
  open and need nothing.

## Slice 3, in short (11 Dec)

- **Per-step permissions** (`src/runner/permissions.ts`), each run in its own `--settings`:
  - every step reads freely;
  - build and fix may run any command;
  - the never-trust list always asks;
  - reviewers can't reach the job's worktree, and run only read-only commands plus the repo's own commands.
- **Steps get no PowerShell tool** (`--disallowedTools AskUserQuestion,PowerShell`). On Windows the model used it,
  and no `Bash(...)` rule matches it: 4 cards in one job.
- **A job starts from a fresh fetch of the trunk** (`repos.json` `trunk`, or origin's HEAD), never the local checkout.
- **The method plugin** is `method/`, one skill per step, loaded with `--plugin-dir`. Each prompt is
  `/work-loop:<step>` followed by the job's context. An unknown skill or a missing plugin doesn't fail a run, so the
  runner checks init's `plugins` and ends the step if the method didn't load. The skills tell every step to:
  - read with the file tools, never shell loops, and run commands without `cd`;
  - size the brief, `done-when.md` and the plan to the change.
  - Reviewers prove findings with failing tests in their own copy, and probe edge cases beyond `done-when.md`.
- **`repos.json`** (in `%LOCALAPPDATA%\work-loop`) per repo:
  - `trunk`;
  - `setup`, run in every new worktree. neuro's is `npm ci`.
  - `commands`: `test`, `testFile` (runs the files named after it), `lint`, `typecheck` and `build`. `<base>` in a
    command is the job's base commit. neuro's are under "Still to test".
- **Worktrees are removed only through `~/.claude/hooks/safe-remove.js --worktree`**, and
  `test/runner/removal.test.ts` holds the app to it.
- **The PR** gets a title under 70 characters from the builder's `summary.md`. Its body is built from `.work-loop/`:
  the summary, the done-when checks, the review outcome and the reviewer's `Tests:` line.
- **Dev only:** `hold <job> <step>` and `release <job>`, so a check can change a job's branch before a step.

**The planted-bug check passed live** (job `job-18bfd6`, PR #3):
- Held before review, a bug was committed together with a test changed to agree with it.
- The reviewer caught it in 25 s, with a failing test.
- The builder asked whether the foreign commit was deliberate, then fixed it and added the reviewer's test.
- A fresh reviewer, in a new worktree made after safe-remove, cleared it.
- About $2.69 at list price, all `apiKeySource=none`. Most of the 7 cards are fixed since (PowerShell, loops, `cd`).

## Open decisions and candidates

- **Squash-merge job PRs (recommended; Nick to decide before the 5 real jobs).** A job's branch holds:
  - the builder's commits;
  - the app's "Work in progress" commits;
  - a commit per fix round.

  Squashed, a job is one commit titled with the short PR title, and it reverts in one go. The PR keeps the history.
  - The app never merges, so this is how Nick merges: GitHub repo settings (squash only) or Azure DevOps branch
    policy.
  - neuro ships by pushing to `live`, not by merging PRs. Check how a job PR fits that before neuro's first real job.
- **Candidate: a short path for tiny jobs, understand → build → one review.** No plan gate and no recheck unless the
  review finds something. Consider it if small fixes keep costing around $2 or more across the 5 real jobs. The
  planted-bug job was a one-file change at about $2.69, partly from approval waits and the plant itself. Measure
  first; don't build it on one data point.
- **Later, not before a probe proves it:** whether Claude Code's shell sandbox works on Windows and can block reads
  outside the reviewer's copy. If it does, reviewers could get a general shell.

## Next: slice 4, the desktop app

From the vault's phase 1 handoff:
- **Build:** Electron + TypeScript + React. Use the mock-up (its URL is in the vault handoff) for layout, not styling.
- **It covers:**
  - the tray icon;
  - the My agents board;
  - one-box start;
  - Waiting on you;
  - the job screen with its steps, handover files and findings;
  - Open in VS Code;
  - the message box.
- **Check:** Nick starts a job from the box and answers a question on the card.

Notes for it:
- The app replaces the dev host: it owns one `Runner`, as `src/host.ts` does. Keep `hold`/`release` out of the UI.
- "Waits on you" comes only from `waitsOnYou(job)`.
- Approvals and questions answer through the same runner calls the host uses (`answerApproval`, `dispatch`).
- The message box needs `--input-format stream-json`: probe it first. Open in VS Code needs `claude --resume <id>`
  in VS Code: probe that too.
- Any command line given to Nick wraps free text in double quotes and has no apostrophes (PowerShell).

## Still to test

- `--input-format stream-json` for the message box (slice 4).
- `claude --resume <id>` in VS Code (slice 4).
- neuro's `npm ci` setup and its commands through the app (its first real job). Set on 11 Dec:
  - `test`: `bash scripts/pidev/quick-test.sh <base>..HEAD`. It tests what the job's whole branch changed: neuro
    `0809c451` added the range form. The app fills in `<base>` with the job's base commit, in the prompt and in the
    reviewer's allow rule. Tried on the laptop: 31 test files for a 5-file commit, 310 passing, in 3.3 s.
  - `testFile`: `node backend/scripts/run-tests.js <backend/…/x.test.js>`. This runs one file from the repo's root,
    with no `cd`. Tried with a plain test and with the one backend test that uses `process.cwd()`: the same results
    as from `backend/`. A reviewer's new test is uncommitted, so the range never picks it up; `testFile` runs it.
  - **Never `npm test --workspace=backend` from a job.** That's the full suite, which runs on pi-dev after a deploy.
    On the laptop it ran for hours without finishing.
  - Known old failures on the laptop: `saim-palette`, and `leaflet` can't be found from a worktree outside the main
    checkout. Review and recheck list a test that already fails on the base in the `Tests:` line, not as a finding.
    A reviewer can't check out the base commit, so it judges from the diff: neither the test nor anything it loads
    changed.
- The Atlassian connector in a non-strict run (slice 5).
- `az repos pr` (slice 5).
- Hook waits longer than 90 s.
- The shell sandbox on Windows, for the reviewer (see "Later").
