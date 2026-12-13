---
name: update
description: The work-loop method's Bring up to date step. Finish the merge of the trunk the app started on a PR's branch, settling each conflict keeping both sides' intent, then test and commit. Started by the work-loop app as /work-loop:update.
---

# Bring up to date

The job's PR conflicts with its trunk. Before this session started, the app fetched the trunk and began merging it
into this branch, without committing. You finish that merge. The job's context follows this skill: the request, the
trunk commit being merged (as the base commit), the repo's commands, and the app's message.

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

1. Run `git status` to see the merge in progress and the files that conflict. If you are resuming, some may already
   be settled: keep what you settled before.
2. For each conflicted file, read both sides and the code around them, and what this job's change was for
   (`.work-loop/brief.md` and `.work-loop/summary.md`, where they exist). Resolve the conflicts keeping both sides'
   intent: the trunk's change and this job's change should both still work. Don't drop either side to make the
   conflict go away. Then `git add` the file.
3. Run the repo's typecheck and test commands from the context, and lint and build where it has them. Fix what the
   merge broke. If the test command takes a range of commits (it names the base commit), it tests committed work
   only: commit the merge first, then run it.
4. Commit the merge with `git commit --no-edit`, so no message editor opens. Leave nothing uncommitted outside
   `.work-loop/`: the app checks that the merge is finished before it pushes.
5. Write `.work-loop/update.md`: a heading, then one entry per conflicted file, its path and how you resolved it
   (what each side changed, and what the result keeps), then the checks you ran and their results. The engineer
   reads it on the job screen.

## When to ask instead

If you can't resolve a conflict with confidence (the two sides want different things, and the request doesn't say
which wins), or the tests or typecheck fail after the merge and the fix isn't clear, write `update.md` with what you
found so far, write the question to `.work-loop/question.md` and end your turn. Don't commit a merge you aren't sure
of. Nothing is pushed until the merge is committed.

## Never

- Never push: the app pushes the job's branch once the merge is committed.
- Never merge again, rebase, or run `git merge --abort`: the app started the one merge this step finishes, and the
  engineer can undo it from the job screen.
- Never touch the trunk.
