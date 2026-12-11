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

## Done in slice 3, part 2 (commit edb0bce)

- **The method plugin** is `method/` (plugin `work-loop`), one skill per step. Every run gets `--plugin-dir`, and the
  prompt is `/work-loop:<step>` followed by the job's context. Probed on 2.1.332 (see `docs/claude-cli.md`):
  - an unknown skill or a missing plugin folder doesn't fail the run;
  - so the runner checks init's `plugins` and ends the step if the method didn't load from its own folder.
  - `test/method/` pins the contract lines and files.
- **Reviewers prove findings with tests.** review and recheck say "don't change the code under review; you may add
  tests", and forbid ad hoc scripts. Each finding carries its failing test, its command and its output. The fix
  adds the test to the branch, and the recheck runs it.
- **`repos.json` `commands`** (`test`, `lint`, `typecheck`, `build`) replace `reviewerAllow`. Each becomes
  `Bash(<cmd>)` plus `Bash(<cmd> *)` for reviewers, and every prompt lists them.
  - Nick's real file: the scratch clone has `npm test`.
  - neuro has `npm test --workspace=backend` and `npm run build --workspace=frontend`, from its package.json files.
    There are no lint or typecheck scripts.
  - The old file is kept as `repos.json.bak-2026-12-11`.
- 108 tests, run three times.

## Done in slice 3, part 3 (Nick's instructions of 11 Dec, after the first live card)

- **No more loop noise:** every skill says to read with the Read, Grep and Glob tools, never shell loops or `cat`
  chains. (The live understand step raised a card for `for f in $(git ls-files); do cat …`.)
- **`repos.json` `setup`** runs in every new worktree, the reviewer's included, through `cmd /d /s /c` (verbatim, so
  quotes survive). neuro's is `npm ci`; the scratch repo needs none. A failed setup stops the card with the reason.
- **Worktrees are removed only through `~/.claude/hooks/safe-remove.js <path> --worktree --force`.** A fresh review
  used to `git clean -fdx` its old worktree, which could delete through a `node_modules` link; it now removes the
  worktree through safe-remove and adds a new one. `test/runner/removal.test.ts` scans the app's code for any other
  removal.
- **Dev only: `hold <job> <step>` and `release <job>`.** The job's next run of that step waits, before it touches
  anything, until released. For the planted-bug check: hold review, commit a bug to the job's branch, release.
- 114 tests, run three times.

## Still to do in slice 3

- **The live planted-bug run, part way.** Job `job-18bfd6` is on the scratch clone (path is in `repos.json`), asking
  to "capitalise each word of the name". So far:
  - understand, plan and build ran. The build was correct: 12 tests, every one of the 13 checks covered.
  - Held before review, I committed `ef1bcd4`: a hyphen starts a word (`Mary-Jane`), with the test changed to agree,
    so the builder's tests still passed but check 8 failed.
  - **The reviewer caught it** in 25 s, with no card. The finding named check 8 and `greet.js:9`, and carried the
    failing test, `npm test` and its output.
  - The resumed builder noticed `ef1bcd4` wasn't its own and asked whether it was deliberate. Nick answered no. It
    reverted the rule and added the reviewer's test as written.
  - Its `npm test` then raised PowerShell cards. The last waited 30 min and became a question.
  - On the host restarted on `7b7f163` (no PowerShell tool), the fix ran `npm test` through Bash with no card and
    committed `5653c52`.
  - The recheck ran in a new review worktree at `5653c52`, the old one removed through `safe-remove.js`. It ran the
    finding's test and cleared it: 12 of 12 pass, `Open findings: 0`.
  - **The planted-bug check passed.** The job waits at the PR gate. Opening the PR is Nick's call: it would push to
    the scratch repo.
  - Costs: understand $0.27, plan $0.38, build $0.30, review $0.29, fix $0.43 + $0.77, recheck $0.25: about $2.69,
    all `apiKeySource=none`.
  - The recheck raised one card: `cd "<its own folder>" && npm test`, because `cd` isn't a reviewer's command.
- **Done after the job: sized plans, and no `cd`.** understand writes a brief and `done-when.md` sized to the change,
  with only the edge cases it could plausibly get wrong; plan is a few lines for a one-file fix. Every skill says to
  run commands from the repo's root without `cd`.
  - The trade-off: check 8 of the 13 caught the plant. Fewer checks give the reviewer less to hold a change to.
- **PowerShell cards (fixed in `7b7f163`):** on Windows the model ran commands through the PowerShell tool, which no
  `Bash(...)` rule matches. That gave 4 cards in one job. Steps now get `--disallowedTools AskUserQuestion,PowerShell`.
- **The planted-bug check:** a bug the reviewer catches and the builder fixes. Fix and recheck have still only run
  against the fake. A bug planted in trunk may simply be found by understand and fixed in the build. A cleaner plant is
  a scratch request whose obvious implementation is wrong against `done-when.md` (an edge case).
- ~~Reviewers prove behaviour with tests~~ (done, above). What Nick decided on 11 Dec:
  - **Reviewers stay limited:** read-only commands, plus the repo's own commands. No general shell.
  - **A reviewer proves behaviour by writing a test in its own copy** (the `<job>-review` worktree, where acceptEdits
    lets it edit) and running it with the repo's allowed commands. It does not run ad hoc scripts. The method's
    review and recheck instructions must say so. Today's stand-in prompt says "Don't change any code": change that
    to "don't change the code under review; you may add tests".
  - **A finding comes with a failing test wherever it can.** findings.md carries the test, so the builder's fix can
    add it to the job's branch. The review copy is thrown away, so nothing written there reaches the PR.
  - **repos.json gets each repo's commands:** `test`, `lint`, `typecheck` and `build`. They replace `reviewerAllow`.
    Each becomes an allow rule for the reviewer (the exact command, and the command with arguments after it). The
    builder's prompt and the checks can use them too. Fill them in for the scratch repo (`npm test`) and for neuro.
    Read neuro's package.json files for neuro: don't guess.
  - The planted-bug check then also shows a finding arriving with a failing test, and the fix making it pass.

## The PR step, after PR #3 (Nick's instructions of 11 Dec)

- **The title** is the builder's: `summary.md` starts `# <title under 70 characters>`, with the ticket key in front.
  Without it, the title falls back to the request's first line. Either way it's cut at a word, under 70 characters.
- **The body** is built from `.work-loop/`:
  - the summary, with the request's first line and the ticket;
  - the checks from `done-when.md`;
  - the review: no findings, or each finding raised and cleared (from the `## N. … (open|cleared)` headings), or,
    if Nick opened it with findings open, those findings in full;
  - the reviewer's last `Tests: <command> <result>` line.
- The skills write these lines, and `test/method/` pins them. A missing file never stops the PR: the body says
  what's missing.

## Decision for Nick: squash-merge job PRs

**Recommended: squash-merge every job PR.** A job's branch holds:
- the builder's commits;
- the app's "Work in progress, committed by the work-loop app for review";
- a commit per fix round, and on the scratch run the planted bug and its revert.

None of that helps on the trunk. Squashed, a job is one commit, titled with the PR's short title (why that title
must be under 70: it becomes the commit subject). It reverts in one go, and the PR keeps the full history and the
review record.

- **GitHub:** squash is chosen when merging. To make it the only option, turn on `allow_squash_merge` and turn off
  merge commits and rebase in the repo's settings. That's a setting on Nick's repos, so the app doesn't change it.
- **Azure DevOps:** pick "Squash commit" when completing, or limit merge types in the branch policy.
- **The app never merges**; it only sees `merged`. So this is how Nick (or a peer) merges, not code. Decide before
  the 5 real jobs.
- neuro ships by pushing commits to `live`, not by merging PRs. Check how a job PR fits that before its first real job.

## Later: don't build on it until it's proved

- **Probe whether Claude Code's shell sandbox works on Windows** and can block reads outside the reviewer's copy. If it
  does, it closes the gap that keeps reviewers off general shell. Until a probe proves it, nothing relies on it.

## Still to test

- `--plugin-dir` (slice 3).
- `--input-format stream-json` for the message box (slice 4).
- `claude --resume <id>` in VS Code (slice 4).
- The Atlassian connector in a non-strict run (slice 5).
- `az repos pr` (slice 5).
- Hook waits longer than 90 s.
- The shell sandbox on Windows, for the reviewer (see "Later").
