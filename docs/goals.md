# Goals

A goal is an outcome you want, such as "pilots can install and update ARIADNE", and how close you are to it. It lives
across projects: one goal can need jobs in the ariadne project and the neuro project.

**A goal holds no jobs of its own.** It names an outcome and points at the job or jobs that finish it. ARIADNE works
out the rest from what it already knows (`dependsOn`, each job's state, MoSCoW), so a goal can never drift from the
real backlog.

This page covers the notes, the route, the rank, `ctl goals`, keep going following goal rank, and the Goals screens (the
header's **Goals**: drag to re-rank, the route as a diagram, the folder field), and goals in the report to NEURO (below).
You still make a goal by writing its note; the screens rank and confirm.

## Where the notes live

One folder of Markdown notes. The folder is the `goalsDir` setting in ARIADNE's `settings.json` (in its data folder):

```json
{ "goalsDir": "C:\\Users\\you\\Documents\\Your vault\\Goals" }
```

It must be an absolute path. With no setting (or one that isn't an absolute path, which is ignored with a note in
`ctl goals`), the folder is `goals` in ARIADNE's data folder. Pointing it at a `Goals/` folder in your vault lets NEURO
and SAiM read the same notes. ARIADNE never commits anything in the vault, and writes only the index note (below).

Keep only goal notes (and the index) in the folder: any other `.md` file there is reported as a note that didn't read.

## A goal note

One note per goal. The file name, without `.md`, is the goal's id. Its frontmatter holds three keys; the body is yours
and is ignored.

```markdown
---
name: Agent report
done-when: I can see how many AI agents the team runs each day and week, as a total and a full-time equivalent
targets:
  - agents/AG3
---
```

- `name`: what the Goals row says.
- `done-when`: the outcome in plain words.
- `targets`: the job or jobs that finish it, each as `<project>/<id>`, since ids are only unique inside a project.
  Write a list (`targets: [a/b, c/d]` or one `- a/b` per line). A goal needs at least one.

The format is this small subset of YAML and no more: `key: value`, `key: [a, b]`, or `key:` followed by `- a` lines.
A note with no name, no targets or a target that isn't `<project>/<id>` is reported (naming the file) and left out; the
other goals still load. A note with a `jobs:` or `route:` key is refused, because a goal holds no jobs.

## The index note

`_index.md` in the same folder holds the order, and which goals you have confirmed. Ranking or confirming a goal
rewrites only this note, never a goal's own.

```markdown
---
order:
  - agent-report
  - control-ariadne-from-neuro
confirmed:
  - pilots-can-install
---
```

- `order`: goal ids, best first. A goal the list doesn't name ranks after those that are, by id. An id with no note is
  reported by `ctl goals`, not an error.
- `confirmed`: goals you have said are achieved (below).

ARIADNE changes only the `order:` or `confirmed:` list in this note and keeps every other line, so you can add a title
or text to it.

## The route

From a goal's targets ARIADNE follows `dependsOn` (and a wait on an Add a repo step) to every job the targets need. A
dependency stays in its own project; it is the targets that cross projects. Each job on the route appears once, so a
cycle ends, with the state it normally has: merged, running, offered, waiting or planned. A target or dependency that
doesn't exist is shown as **missing**, never dropped: it counts in the total, so the goal can't look finished.

## What `ctl goals` prints

```
npm run ctl -- goals
```

One line per goal in rank order, and it only reads (it creates, ranks and confirms nothing, and starts no job). An
example of its output (the numbers are made up):

```
1. Agent report · 4 of 9 merged · next agents/C2 · 1 waiting on you · longest chain 5
   missing: agents/GONE
2. Control ARIADNE from NEURO · 0 of 6 merged · next ariadne/CTL-START · 0 waiting on you · longest chain 3
```

- **n of m merged**: jobs on the route that have merged (or were done outside the project), of all on the route.
- **next**: the first offered job on the route, in working order (projects in their order, then phase, MoSCoW band, list
  position). A Won't is never the next. `none` when nothing on the route is offered.
- **waiting on you**: route jobs with a card, a question or any other gate open, plus offered jobs that ask first. A job
  waiting only for a dependency to merge is not waiting on you.
- **longest chain**: the length of the longest line of unmerged jobs, each needing the one before it. It is the least
  number of jobs that still have to merge one after another.
- A `missing:` line under the goal for each missing job.

When every job on the route has merged, the line ends **All merged: confirm?** and the goal stays open. A goal is
achieved only when you say so: confirming adds its id to `confirmed:` in the index note, and the line then ends
`confirmed`. (A report is a claim until you confirm it.) On the Goals screen the same row has a **Confirm** button; it
is the only way the window confirms, and the goal stays open until you press it.

## The Goals screens

- **Goals** (header, after Cost): one row per goal in rank order, each showing the name, a bar with "3 of 7 merged",
  `next: project/id` (left out when nothing is offered), "N waiting on you" and "longest chain N". Drag a row to re-rank:
  the new order is saved to `order:` in `_index.md` and nothing else in it changes. A goal whose whole route has merged
  says **All merged: confirm?** with a Confirm button. With no goals the screen says where the folder is and points here.
  Note problems and `_index.md` ids with no note are listed under the rows.
- **A goal's screen** (click its name): the route as columns, left to right by dependency depth, so what a job needs is
  to its left. Merged jobs are ticked, the longest unmerged chain is marked `chain`, and a blocker has a badge: **asks
  first** (an offered job with questions) or **waiting on a card** (its job waits on you). A job that doesn't exist is
  drawn dashed as "missing: not in any project file". A box whose planned job has a job opens it, as a card does.
  Dependencies are the "needs …" text in each box and the column order; there are no drawn lines.
- **Serves**: a job's card and screen show "Serves: A, B" (best rank first) when its planned job is on a goal's route.
  A job on no goal shows nothing.
- **The goals folder field** (foot of the Goals screen): the folder in use, the default beside it, Save and Use the
  default. It must be an absolute path to a folder that exists, else it is refused with one line ("not an absolute
  path", "no such folder", "that's a file, not a folder") and nothing is saved. An empty value removes the `goalsDir`
  setting. It writes `settings.json` only, and never creates or touches the folder.

The only file the window ever writes in the goals folder is `_index.md` (rank and confirm). It never writes a goal
note, and nothing here runs version control.

## Goals in the report to NEURO

The report ARIADNE already sends NEURO carries a `goals` list (NEURO's contract: `docs/features/platform.md`, "ARIADNE's
goals on the agents board"). It is read from the goals folder each time a report is built, so a re-rank, a confirmation
or a job merging shows in the next report. It only reads.

Each goal has exactly: `name`, `doneWhen`, `rank` (its place in your order, from 1), `merged`, `total`, `next`
(`{ id: "<project>/<id>", title }` or `null`), `waiting` (the same count `ctl goals` prints) and `awaitingConfirmation`
(all merged, not yet confirmed by you). What it leaves out or does:

- **No goals** (no folder, an empty one, or notes that don't read) sends `goals: []`, never a failed report.
- **A confirmed goal is not sent**; the contract has no "confirmed" field. Ranks of the others keep their place, so they
  may skip a number.
- **A job a goal names that doesn't exist** counts in `total` and never in `merged`, so the goal can't look finished and
  is never awaiting confirmation. The contract has no field to name it: `ctl goals` and the Goals screen list it as
  missing.
- **Nothing but ids and titles leaves**: `next.title` is the planned job's title that the project's `nextOffered` already
  sends (its request's first line, never the rest), and the name and done-when are from the note's frontmatter, scrubbed
  and cut to NEURO's limits. No note body, project goal, path or repo name is added. A project name that isn't a plain id
  (a space, say) has those characters sent as `-` in `next.id`.
- Names are unique (a repeat gets its id after it) and at most 50 goals go.

## Up next is not ordered by goals

Up next ranks Jira tickets, and a ticket that is a planned job's `ticket` never reaches it: `busyKeys` (src/core/upnext.ts)
is given every planned job's ticket (`projectTicketKeys`) and removes those before ranking. So a ticket linked to a
goal's route is never in Up next, and there is nothing there to order by goal rank. Changing that would mean Up next
suggesting tickets a project already holds, which is a separate decision. Goal rank reaches the work through keep going
instead, which starts planned jobs in goal order.

## Goal rank and keep going

A job's rank is the rank of the best-ranked goal whose route it is on; a job on no goal ranks after all that are. Keep
going starts offered jobs in that order, so when two projects want the same repo, the better-ranked goal's job takes it.
Within one goal rank the order is as before: oldest phase, then Must, Should, Could, then list position. The bands
are strict whatever the goals say: keep going starts no Should while a Must is waiting in the same project (in the same
phase or an earlier one), and no Could while a Must or Should is. A goal puts a job first within what may start; it does not
let a Could jump a waiting Must. There is no score: you rank, ARIADNE follows.

## Two worked examples

### Agent report

How many AI agents does the team run each day and week, as a total and a full-time equivalent. The note names only the
end of the route, AG3 (replace `agents` with the name of the project that holds it):

```markdown
---
name: Agent report
done-when: I can see how many AI agents the team runs each day and week, as a total and a full-time equivalent
targets:
  - agents/AG3
---
```

The route is **not** written in the note. It is followed from `dependsOn` back from AG3: in the plan this was written
for, it comes to nine jobs (T1, add-nova, C0, C2, C3, C5, AG1, AG2 and AG3). Add a job to the plan and the route, the
progress and the next job change with it; the note stays as it is.

### Control ARIADNE from NEURO

Its jobs are in two projects, so its targets are in two:

```markdown
---
name: Control ARIADNE from NEURO
done-when: I can add, start, pause, answer and merge any ARIADNE job from NEURO
targets:
  - ariadne/CTL-START
  - neuro/ARIADNE-PAGE
---
```

(`CTL-START` and `ARIADNE-PAGE` are placeholders: use the ids of the real jobs.)

Writing its done-when shows what is missing today. Of "add, start, pause, answer and merge", `ctl` has verbs to add a
job, start a planned job (`ctl start <project> <item>`, and NEURO's `project` action `start`, both the window's Start
button's own `Projects.start`), answer a card and merge, but **no pause**, so ARIADNE cannot be fully controlled from
NEURO yet. This goal can't finish until a job for pause exists and is a target or dependency of it; until it does,
`ctl goals` has nothing to show for it, which is the gap.
