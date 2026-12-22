# The lean lane

For your own projects, where a job's request is already written in full, the full process re-does work the request has
already done. A **lean job** skips that work and keeps the one check that matters.

## What it skips and keeps

| Step | Lean job |
|---|---|
| understand | **Skipped.** ARIADNE writes `brief.md` and `done-when.md` itself from the request (no Claude run, no cost). The title and summary are the request's first line. |
| plan, and the plan card | **Skipped.** The build works from the brief. |
| build | Runs as usual. |
| review | **Kept**, on its own Options row, "Review (lean job)" (default Sonnet, medium), in a fresh session. |
| fix | Runs as usual when the review finds something. |
| recheck | **Skipped.** After fix the job waits for Open the PR. |

Everything that is not a Claude step still applies: the size tripwire and its hand-off card, the trunk guard, the repo's
commands, the budget stop, Cancel, and Merge, which stays yours. A lean job is never review-free: on a repo that cannot
be built here (the iOS app is committed UNBUILT) the review is the only check before you test on the device.

## Turning it on

In the project's file (`%LOCALAPPDATA%\work-loop\projects\<name>.json`):

```json
{ "name": "...", "lean": true, "phases": [ ... ] }
```

and, on a planned job, `"lean": false` to run the full process for that job, or `"lean": true` for one lean job in a project
that says nothing. The default is off, everywhere. The setting is read when a job starts, so changing it affects only jobs
that have not started.

A job can never be lean if it is a ticket job (understand reads the ticket), an investigation, a planning job, or marked
hard. A job marked lean that cannot be says why on its job screen ("Not lean: ...") and runs the full process.

## Seeing it

A lean job's card and project row carry a **Lean** badge, and its job screen says what it skipped. The Cost screen and
`ctl cost` compare lean and full jobs side by side (merged jobs only): average and median cost, the number of jobs behind
each figure, fix runs and send-backs per job, and "too few jobs to tell" under ten. Nothing else is recorded.

The point of the comparison is to show whether the lane cost quality, not only money: more fix runs or send-backs per
job in the lean lane is the signal to put a project back on the full process.
