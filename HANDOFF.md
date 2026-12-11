# Handoff: DevOps Work Loop, phase 1, part way through slice 3

Written 11 Dec 2026. Read this, then `CLAUDE.md`, then `.claude/memory/mistakes.md` and `patterns.md`. The spec is the
vault's `Projects/DevOps Work Loop/Phase 1 handoff — engine, method and desktop app.md` and `DevOps Work Loop —
Design.md`. Their "Already decided" lists stand: don't reopen them.

## Where it stands

- Branch `nick/phase-1`, local only; nothing pushed. 98 tests (`npm test`, about 20 s), type check clean.
- Slice 1 (machine) and slice 2 (session runner) are done. `docs/claude-cli.md` holds every probed CLI fact.
- **Scratch GitHub repo:** `Wardy-uk/work-loop-scratch` (private, made 11 Dec at Nick's request). Its local clone is under
  the previous session's scratchpad, which may have been cleared: clone it again if so.
  - PR #1 (into `main`) proved open-pr and check-pr live.
  - PR #2 (into `live`) is from the slice 3 check below.
  - Both are open, and need nothing.

## Done in slice 3 (Nick's instructions of 11 Dec)

1. **Approval noise cut.** `src/runner/permissions.ts`: each step gets its own rules, in its own `--settings` file.
   - **Every step:** read, search, read-only git and shell commands, and edits in its own folder (acceptEdits) go
     through without a card.
   - **build and fix** may run any command.
   - **The never-trust list always asks:** push, merge, git rm/clean/reset --hard, branch deletes, `gh`, `az`,
     `rm`/`rmdir`/`del`, publish/deploy, `kubectl`, `terraform`, `ssh`/`scp`/`rsync`, and `curl`/`wget`.
     `curl`/`wget` are my addition, as the way a step could do something a customer sees. Jira and email are MCP tools,
     and code steps don't load MCP at all.
2. **The reviewer's limits are enforced.** Review and recheck run in their own worktree (`<job>-review`): a clean,
   detached checkout of the job's branch, after the app commits what the builder left. It holds only `done-when.md`,
   plus `findings.md` for a recheck. Its rules add:
   - a deny on Read/Edit of the job's worktree;
   - `blockReadsOutsideWorkingDirectories`;
   - no general shell, only read-only commands plus the repo's `reviewerAllow` from `repos.json` (e.g. `Bash(npm test *)`).

   Findings are copied back to the job for the fix. Understand now writes `done-when.md`, and the machine stops the
   card without it.
3. **A job starts from a fresh fetch of the trunk.** The trunk comes from `<data>/repos.json` (`trunk`), or else
   origin's HEAD branch, never the local checkout. The card shows `base <branch>` from the start. `base <job> <branch>`
   (the `BaseChanged` event) moves the worktree to a fresh fetch of the new base, but only before the build starts and
   while no step runs. If the fetch fails, the card goes back to the old base. Nick's real
   `%LOCALAPPDATA%\work-loop\repos.json` sets neuro's trunk to `live`.
4. The 30-minute approval rule is unchanged.

**Live check, 11 Dec, real `claude` on the scratch repo:**
- The local checkout was on a local-only branch, and the job still started from `origin/main`.
- At the plan gate the base was moved to `live`: the worktree moved, and the handover files stayed.
- understand, plan and build raised **no cards**.
- The reviewer raised **one** card. It chained `npm test`, which its config allows, with `node greet.js …`, which a
  reviewer may not run.
- The review passed. Its worktree held only `done-when.md` and `findings.md`. The PR opened into `live`.
- All runs had `apiKeySource=none`, at about $1.09 estimated in all.

## Still to do in slice 3

- **The method plugin**: the original slice 3 scope. Move `src/runner/prompts.ts` into a Claude Code plugin loaded with
  `--plugin-dir` (probe init's `plugins` and `plugin_errors` first). It must keep writing `Visible change:`,
  `done-when.md`, `Open findings: N` and `question.md`.
- **The planted-bug check:** a bug the reviewer catches and the builder fixes. Fix and recheck have still only run
  against the fake. A bug planted in trunk may simply be found by understand and fixed in the build. A cleaner plant is
  a scratch request whose obvious implementation is wrong against `done-when.md` (an edge case).
- **The reviewer's commands.** Running the repo's own scripts (`node greet.js`) raises a card, because general shell
  would let a reviewer read the brief from a script. Per-repo `reviewerAllow` is the fix (for example
  `Bash(node greet.js *)`). Nick may prefer to let reviewers run anything and accept that gap. Ask him.

## Ask Nick (one at a time)

1. Reviewers: keep them to read-only commands plus each repo's `reviewerAllow` (today's choice: one card per review
   that runs the code), or let them run any command and accept that a script could read the brief?

## Still to test

- `--plugin-dir` (slice 3).
- `--input-format stream-json` for the message box (slice 4).
- `claude --resume <id>` in VS Code (slice 4).
- The Atlassian connector in a non-strict run (slice 5).
- `az repos pr` (slice 5).
- Hook waits longer than 90 s.
