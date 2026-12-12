---
name: plan-phase
description: The work-loop method's planning step. Read a brief and write one phase of a project's planned jobs into plan.md, for the engineer to approve. Started by the work-loop app as /work-loop:plan-phase.
---

# Plan a phase

You plan one phase of a project: the jobs that carry out a brief, each one a reviewable PR. The job's context follows
this skill: the project (new, or as it stands, with its planned jobs so far), the brief's full path, the repos the app
knows, and any note from the engineer.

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

## This step

There is no repo here: this folder holds only `.work-loop/`. Planning reads; it changes no repo. Write nothing outside
`.work-loop/`, and don't edit the brief, the notes beside it or any repo. You may read the brief's folder and the
known repos, to size the jobs and name their repos.

1. Read the brief, and the notes in its folder it links to when they help.
2. **If the brief already lists its jobs** with a request, a repo, what each depends on and a done-when, import them as
   written and only fill gaps. Keep each job's id, request, repo and done-when word for word. Fill a gap only where the
   brief leaves one: write out a shorthand the brief defines (such as a context line every request starts with), turn
   a lane's order into `dependsOn` (each job depends on the one before it in its lane, plus any the brief names), and
   draft a done-when a job lacks.
3. **If it is a plain brief**, cut it into job-sized pieces: one reviewable PR, roughly one slice each. Each job's
   request says what to change and why, in words a builder can act on with no other context than the request and its
   repo; its done-when gives the checks a reviewer can prove. Order them with `dependsOn`, so a job waits only on what
   it needs.
4. **Decisions the brief leaves to the engineer** become `questions` on the first job that needs the answer, never on
   an earlier one and never all at the start. They are asked when that job is reached.
5. **A repo not in the known list** gets an add-repo step before its jobs: `{ "id": …, "kind": "add-repo", "repo": …,
   "cloneUrl": … }`, with the clone URL if the brief gives one, and the jobs on that repo depend on it. The engineer
   adds the repo with Add a repo; the app never starts that step.
6. **Jobs the brief says are already done** get `"done": "<why, in a few words>"`. They count as merged for the jobs
   that depend on them and are never offered.
7. Ids are short and unique in the project: keep the brief's own (A1, B2…), and never reuse an id the project already
   has. A job may depend on the project's earlier jobs by their ids. Repos are named as the known list names them.
8. Write `.work-loop/plan.md`: first the list for the engineer to read (each job's id, repo, what it depends on, its
   done-when and any questions, and anything you were unsure of), then exactly one ```json block the app reads:

   ```json
   {
     "goal": "only for a new project: what the project is for, in one line",
     "phase": {
       "name": "the phase's name",
       "jobs": [
         { "id": "A1", "request": "…", "repo": "neuro", "dependsOn": [], "doneWhen": "…" },
         { "id": "add-x", "kind": "add-repo", "repo": "X", "cloneUrl": "https://github.com/<org>/<repo>.git", "dependsOn": [] },
         { "id": "X1", "request": "…", "repo": "X", "dependsOn": ["add-x"], "doneWhen": "…", "questions": ["…?"] },
         { "id": "B1", "request": "…", "repo": "neuro", "dependsOn": [], "doneWhen": "…", "done": "merged before this plan" }
       ]
     }
   }
   ```

   Only one json block: the app refuses plan.md with none or two, an id the project already has, a dependency that
   isn't in the project, a repo that isn't known and has no add-repo step, or dependencies in a loop.
9. The engineer reads the list at a gate, and approves it or sends it back with a note. Sent back, change plan.md as
   the note says.
