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
- Before you end your turn, finished or asking, write `.work-loop/friction.md`: a few lines on approval cards you
  kept hitting, parts of the brief that were unclear, and anything you had to work around. Name files, commands and
  steps only: never paste code, file contents, ticket text or customer details. Write `none` if there was nothing.
  The app reads it as the step ends, removes it, and raises it as feedback once the job is done.

## This step

There is no repo here: this folder holds only `.work-loop/`. Planning reads; it changes no repo. Write nothing outside
`.work-loop/`, and don't edit the brief, the notes beside it or any repo. You may read the brief's folder and the
known repos, to size the jobs and name their repos.

1. Read the brief, and the notes in its folder it links to when they help.
2. **If the brief already lists its jobs** with a request, a repo, what each depends on and a done-when, import them as
   written and only fill gaps. Keep each job's id, request, repo and done-when word for word. Fill a gap only where the
   brief leaves one: write out a shorthand the brief defines (such as a context line every request starts with), put a
   lane's order in list position (the jobs of a lane listed in the order the brief gives them), and draft a done-when a
   job lacks. A lane's order is not a dependency: a job's `dependsOn` holds only the real needs the brief names.
3. **If it is a plain brief**, cut it into job-sized pieces: one reviewable PR, roughly one slice each. Each job's
   request says what to change and why, in words a builder can act on with no other context than the request and its
   repo; its done-when gives the checks a reviewer can prove. List them in your preferred order: list position is the
   order, and the app starts them in it.
4. **`dependsOn` is for a real need only**: the job can't be built, or would be wrong, before the other merges (for
   example, it uses the other's API, or changes what the other adds). Never use `dependsOn` only to keep jobs one after
   another: that is what list position is for, and the engineer can reorder by dragging. A job with no real need has
   `"dependsOn": []`.
5. **Give every job a `moscow` rating**: `must`, `should`, `could` or `wont`, from the brief's own priorities (must:
   the phase fails without it; should: wanted, not vital; could: nice to have; wont: listed but not to be done now).
   Where the brief says nothing about a job's priority, rate it `should`. The app offers Musts before Shoulds before
   Coulds, and never starts a Won't by itself.
6. **Decisions the brief leaves to the engineer** become `questions` on the first job that needs the answer, never on
   an earlier one and never all at the start. They are asked when that job is reached.
7. **A repo not in the known list** gets an add-repo step before its jobs: `{ "id": …, "kind": "add-repo", "repo": …,
   "cloneUrl": … }`, with the clone URL if the brief gives one, and the jobs on that repo depend on it. The engineer
   adds the repo with Add a repo; the app never starts that step.
8. **Jobs the brief says are already done** get `"done": "<why, in a few words>"`. They count as merged for the jobs
   that depend on them and are never offered.
9. Ids are short and unique in the project: keep the brief's own (A1, B2…), and never reuse an id the project already
   has. A job may depend on the project's earlier jobs by their ids. Repos are named as the known list names them.
10. Write `.work-loop/plan.md`: first the list for the engineer to read, in your preferred order (each job's id, its
   rating, repo, what it really depends on, its done-when and any questions, and anything you were unsure of), then
   exactly one ```json block the app reads, its jobs in the same order:

   ```json
   {
     "goal": "only for a new project: what the project is for, in one line",
     "phase": {
       "name": "the phase's name",
       "jobs": [
         { "id": "A1", "request": "…", "repo": "neuro", "dependsOn": [], "doneWhen": "…", "moscow": "must" },
         { "id": "A2", "request": "…", "repo": "neuro", "dependsOn": ["A1"], "doneWhen": "…", "moscow": "should" },
         { "id": "add-x", "kind": "add-repo", "repo": "X", "cloneUrl": "https://github.com/<org>/<repo>.git", "dependsOn": [], "moscow": "must" },
         { "id": "X1", "request": "…", "repo": "X", "dependsOn": ["add-x"], "doneWhen": "…", "questions": ["…?"], "moscow": "could" },
         { "id": "B1", "request": "…", "repo": "neuro", "dependsOn": [], "doneWhen": "…", "done": "merged before this plan", "moscow": "should" }
       ]
     }
   }
   ```

   Only one json block: the app refuses plan.md with none or two, an id the project already has, a dependency that
   isn't in the project, a repo that isn't known and has no add-repo step, a `moscow` other than the four, or
   dependencies in a loop.
11. The engineer reads the list at a gate, and approves it or sends it back with a note. Sent back, change plan.md as
   the note says.
