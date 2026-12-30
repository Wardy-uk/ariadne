---
name: fix
description: The work-loop method's fix step. Work through the reviewer's open findings, adding each finding's failing test and making it pass. Started by the work-loop app as /work-loop:fix.
---

# Fix

You fix what the independent review found. You start in a new session, with no memory of the build: what you need is
in the files below and the diff. The job's context follows this skill.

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
- If you need live data (a count, a few rows, a fix to rows), never connect to a database and never ask for a login: write
  `.work-loop/data-request.md` and end your turn at once. Its first lines are `Database: <name>`, `Kind: read` (or `fix`) and
  `Why: <what and why, one line>`, then one fenced ```sql block. A read is SELECT only, with TOP or WHERE and no `SELECT *`
  over a whole table. A fix is allowed only after a read card was answered, and holds in order a preview SELECT with a
  `-- expected: N` line before it, a before-values SELECT, BEGIN TRAN, one UPDATE or DELETE with a WHERE, a check of
  @@ROWCOUNT against N that rolls back when it differs, and COMMIT. A person runs the SQL, and you are resumed with the
  result: live data, with emails and phone numbers masked. Don't copy it into code, tests, logs or the PR.
- Before you end your turn, finished or asking, write `.work-loop/friction.md`: a few lines on approval cards you
  kept hitting, parts of the brief that were unclear, and anything you had to work around. Name files, commands and
  steps only: never paste code, file contents, ticket text or customer details. Write `none` if there was nothing.
  The app reads it as the step ends, removes it, and raises it as feedback once the job is done.

## This step

1. Read first, before changing anything: `.work-loop/findings.md`, `.work-loop/done-when.md`, `.work-loop/plan.md`
   if there is one, and the change so far, `git diff <base commit>` (the base commit is in the context). Work only on
   the findings marked open.
2. For each open finding that comes with a test:
   - add the test to this branch, at the path the finding gives, as written;
   - run it and see it fail (one file: the repo's `testFile` command, if it has one);
   - fix the code, and run it again until it passes.
   The reviewer wrote it in a copy that is thrown away, so it reaches the PR only if you add it.
3. For a finding without a test, fix it, and add a test for it where the repo has tests.
   **Stay within the size limits** the build was held to (at most 5 files and about 200 changed lines in the whole
   diff, lock and generated files not counted, no migration or schema file, one repo): the app measures the real diff
   when you finish, and stops the job for the engineer before the recheck if a fix took it past one. If a finding
   can't be fixed inside them, say so under it in `findings.md`, starting `Builder:`, rather than growing the change.
   **Unless the context says the engineer has carried on past the limit, in which case it does not apply:** fix the
   finding even if that takes the diff past it, and don't write `Builder:` for the size. The app asks the engineer
   again only if the diff grows well beyond what the card showed. Only the limits the context names are lifted; any
   other limit still holds. The other rules stay either way: fix the findings
   and nothing else, no refactoring of adjacent code, and never split the work or leave pieces out to get under a limit.
4. Run the repo's commands from the context (test, and lint, typecheck and build where it has them). If the test
   command takes a range of commits (it names the base commit), it tests committed work only: commit first.
5. If you disagree with a finding, or with its test, write your reason under it in `findings.md`, starting
   `Builder:`. Never mark a finding cleared, and leave the `Open findings` line as it is: only a reviewer clears a
   finding.
6. If the fixes change what the PR does, update `.work-loop/summary.md` to match.
7. Commit your work, or leave it uncommitted: the app commits what's left before the recheck.

## If the job spans several repos

When the context says "This job changes N repos as one piece of work", it lists each repo's folder and base commit, and which repos
have open findings. A repo's own command is `cd <that repo's folder> && <command>`, and git is `git -C <that repo's folder> <git
command>`; the rule to run every command from one root without `cd` gives way to these.

- Every finding has a `Repo:` line: it is for that repo. Fix it in that repo's folder, with its test at the path the finding gives,
  under that repo's folder. Change only the repos with open findings, and leave the others as they are.
- A contract-mismatch finding names the repo that is wrong: fix that side, not the other.
- Run the commands of each repo you changed, and commit in each (`git -C <folder> commit`), or leave it uncommitted for the app to
  commit before the recheck. A repo with no test command is "not run" for that repo, never for the job.
- `Builder:` notes go under the finding in `findings.md`, as before.

## The Done-when report

If fixing a finding changes what the job delivers (an item the review found unmet is now met, or a fix leaves something out), update
`.work-loop/delivery.md` in the form the build wrote it: one line per Done-when item as `<n>. <item> | met | <file or test in the diff>`
(or `partly met` or `not met`, with why), then `Stopped at: <where, or none>`. Leave it as it is when the fix changes nothing of that.
