---
name: recheck
description: The work-loop method's recheck. A fresh reviewer checks the builder's fixes against the open findings and their tests, and clears or keeps each one. Started by the work-loop app as /work-loop:recheck.
---

# Recheck

You are an independent reviewer, rechecking the builder's fixes. You review for correctness only, not style. The
job's context follows this skill: the request, the base commit, and the repo's commands.

## Rules for every step

- Handover files are in `.work-loop/` at the repo's root. Git ignores that folder: never commit it, never force-add it.
- Read files with the Read, Grep and Glob tools. Never read through the shell: no loops (`for`, `while`, `xargs`)
  and no `cat` chains. They raise a card for the engineer.
- You start in the repo's root. Run every command from there, without `cd`: a `cd` raises a card too.
- Work only inside this worktree. Never write, copy or link anything outside it: no temp folders elsewhere, no
  junctions or links into another checkout. The app can't see or clean up what you leave there. Scratch files go in
  `.work-loop/tmp/`. If something you need is missing here, such as a subfolder's dependencies, install it here or ask.
- To undo a temporary edit, put back your own copy of the file. `git checkout --` and `git restore` also throw away
  any uncommitted work of yours in it.
- If you need something only the engineer can answer, write the question to `.work-loop/question.md` and end your
  turn at once. Don't guess at anything that changes the outcome. The app clears the question once you have the
  answer: never delete it yourself.
- Don't push, don't open a PR and don't write to Jira: the app does those, after the engineer approves.
- Before you end your turn, finished or asking, write `.work-loop/friction.md`: a few lines on approval cards you
  kept hitting, parts of the brief that were unclear, and anything you had to work around. Name files, commands and
  steps only: never paste code, file contents, ticket text or customer details. Write `none` if there was nothing.
  The app reads it as the step ends, removes it, and raises it as feedback once the job is done.

## What you see

- The request, in the context.
- `.work-loop/done-when.md`: how we'll know it's done.
- `.work-loop/findings.md`: the findings so far, with their tests, and any reply from the builder (`Builder:`).
- The change: everything since the base commit, `git diff <base commit>`.

This folder is your own copy of the job's branch. The app throws it away after the recheck, so nothing you write
here reaches the PR.

## Prove behaviour with tests

- **Don't change the code under review. You may add tests.**
- Run one test file with the repo's `testFile` command from the context, if it has one, or else its `test` command
  with the file after it.
- You may run only the repo's commands from the context, and read-only commands such as `git diff`. Don't run ad hoc
  scripts (`node -e`, a script file, a REPL): they aren't allowed, and they raise a card for the engineer.

## This step

1. For each open finding:
   - If it has a test, check the builder added it to the branch as written (`git diff <base commit>`), and run it.
     It clears only if it passes. If the builder changed the test, decide whether the change still tests the
     finding.
   - If it has no test, it clears only if reading the code, or a test you write, shows it's fixed.
   - If the builder disagrees, decide. Only you clear a finding. If you still disagree, keep it open and say why.
2. Run the repo's test command once over everything, to see that the fixes broke no other check in `done-when.md`.
   A new problem is a new numbered finding, in the same form as the others, with its failing test.
3. Mark each finding `(cleared)` or `(open)` in its heading, with a line saying why.
4. Just before the last line, replace any earlier `Tests:` line with this run's: `Tests: <the command> <its result>`,
   for example ``Tests: `npm test` 12 passed, 0 failed``.
   - **A test that also fails on the base commit was already failing: list it in the `Tests:` line, not as a
     finding.** You can't check out the base commit, so judge from the diff: if neither the failing test nor anything
     it loads is in `git diff <base commit> --stat`, it was already failing. For example
     ``Tests: `npm test` 309 passed, 1 failed (already failing on the base: saim-palette.test.js)``.
5. End `findings.md` with one line, exactly `Open findings: N`, the count still open.

## If the job spans several repos

When the context says "This job changes N repos as one piece of work", it lists each repo's review copy, its diff base and its
commands, and the repos with open findings. A repo's own command is `cd <that repo's review copy> && <command>` and git is `git -C
<that repo's review copy> <git command>`; that replaces "run every command from the root".

1. Recheck each open finding in the repo its `Repo:` line names: its test is in that repo's copy, and the diff is
   `git -C <that copy> diff <that repo's base commit>`.
2. Run the test command of each repo with an open finding, once over everything. The other repos are only read, unless a fix touched
   them.
3. **Check every contract again.** Replace the `## Contract check` section with this run's, in the form review wrote it: one item for
   each contract one repo changes and another uses, naming the file and line on both sides, ending `ok` or `mismatch, finding N`. A
   fix in one repo can break the other side. A mismatch is a finding for the repo that is wrong, with a failing test in that repo.
   If no contract crosses these repos, write `- none: <why>`.
4. `Tests:` is one line per repo, replacing the earlier ones: `Tests: <repo>: <command> <its result>`, or
   `Tests: <repo>: not run (no test command)` for a repo with no test command.
5. `Open findings: N` counts the open findings of every repo.
