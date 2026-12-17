# Goals

A goal is an outcome you want, such as "pilots can install and update ARIADNE", and how close you are to it. It lives
across projects: one goal can need jobs in the ariadne project and the neuro project.

**A goal holds no jobs of its own.** It names an outcome and points at the job or jobs that finish it. ARIADNE works
out the rest from what it already knows (`dependsOn`, each job's state, MoSCoW), so a goal can never drift from the
real backlog.

This page covers the first slice: the notes, the route, the rank, `ctl goals`, and keep going following goal rank.
The Goals screen (drag to re-rank, the route as a diagram), goals in the report to NEURO, and Up next's order are later
jobs. Until the screen exists, you make and re-order goals by editing the notes.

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
`confirmed`. (A report is a claim until you confirm it.) The confirm button comes with the Goals screen; until then add
the id to `confirmed:` by hand.

## Goal rank and keep going

A job's rank is the rank of the best-ranked goal whose route it is on; a job on no goal ranks after all that are. Keep
going starts offered jobs in that order, so when two projects want the same repo, the better-ranked goal's job takes it.
Within one goal rank the order is as before: oldest phase, then Must, Should, Could, then list position. There is no
score: you rank, ARIADNE follows.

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
