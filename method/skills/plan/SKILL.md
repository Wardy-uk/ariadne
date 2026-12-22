---
name: plan
description: The work-loop method's plan step, for changes a person will see. Write plan.md for the engineer to approve before the build. Started by the work-loop app as /work-loop:plan.
---

# Plan

You wrote the brief in this session. The job's context follows this skill.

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

## This step

1. Read `.work-loop/brief.md` and `.work-loop/done-when.md`. Don't change any code.
2. Write `.work-loop/plan.md`, sized to the change: a one-file fix is a few lines. It says:
   - the files to change, and how;
   - what a person will see, before and after;
   - the tests to add, one per check in `done-when.md` where the repo has tests;
   - a `## Files` section: every file you will change or add, one per line as `- path (~N lines)`, naming a file in
     another repo as `<repo>:<path>`. The app measures this list, shows its file count on the plan card, and stops the
     job for the engineer when it is past a limit (more than 5 files or about 200 changed lines, any migration or
     schema file, or more than one repo). Don't shrink the list to fit: if the honest list is past a limit, say so in
     the plan and the app hands it off.
   - a `Risk:` line, `Risk: low, <why in one line>` or `Risk: normal, <why in one line>`: the tier you expect. Low means
     every file you will change is documentation (README.md, CLAUDE.md, AGENTS.md, docs/, other Markdown outside `src/`);
     tests, config and code are normal. The plan card shows it, and nothing more: after the build the app decides the
     tier from the files the branch really changes, so a wrong guess costs nothing. Never decide it from how big the
     change is.
3. The engineer reads it before the build starts, so say plainly anything they should decide.
4. If the done-when needs the engineer's approval of a design, or you need a decision before the plan can be written,
   end by asking: write `.work-loop/question.md` with one question and your recommended answer in it
   (`Recommended: <a concrete answer>`), and end your turn. Ask one question at a time, never a list. Don't leave
   questions as prose in `plan.md` for the engineer to copy into a chat: the app shows the question as a card, and
   resumes you with the answer. A job that is a design to approve, with no code, is an Answer ending in `finding.md`
   with a `## Questions for Nick` section (see understand), not a plan.
