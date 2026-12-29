# Triage run

A triage run takes a list of ticket keys, triages them one at a time, oldest first, and gives Nick a review list: each
ticket's verdict, confidence and next human step, to approve, correct or skip. It is the box's "Triage this ticket"
(docs/pilot.md, "Triage a ticket") done for many tickets, without Nick starting each one.

Code: `src/core/triagerun.ts` (the rules, pure), `src/runner/triagerun.ts` (`TriageRuns`, the I/O), the store's
`triage_runs` and `triage_run_items` tables, `src/app/triageRunView.ts` and `renderer/TriageRun.tsx` (the Triage
screen), and `ctl triage-run`.

## Starting a run

Triage screen (the header's Triage), or `ctl triage-run start <max-tickets> <max-spend> <KEY> [<KEY> ...]`.

- Keys are ND or NT keys, 50 at most, each once. The maximum number of tickets (default 10) and the maximum spend
  (default $5.00) are chosen at the start.
- One run at a time. A second start is refused while one is going, and while the Jira account hold is on (the hold's why
  is the refusal): nothing is read.
- The spend is API-equivalent, from the runs the run's own jobs made (`ownCostsOf`), as on the Cost screen. There is no
  price table.

## What a run does

1. **Reads** each key once with `twg jira workitem get` (summary, status, created, assignee, links). A key that already
   has a job (any job on that ticket, cleared or cancelled included) is **skipped** with a link to it, and costs no read
   and no model run. A read that fails parks the ticket as `read failed: <why>`.
2. **Sorts** oldest first by Jira's created time, ties by key number.
3. **Classifies** each ticket without a model:
   - an ND ticket in **To Peer Review** is listed as a **review chase** (assignee shown), not investigated. An NT ticket
     in that status is treated normally.
   - **Blocked** and **Waiting on Customer Care** get a **light check**: the blocker tickets are read, and the answer is
     `still-blocked`, `blocker-resolved` or `cannot-tell`. It costs nothing.
   - everything else is **queued** for a triage job.
4. **Works the queue** one triage job at a time (`kind: 'triage'`, `bulk: true`, a plain folder, understand only). The
   next starts only when the last has ended.
5. **Limits** are checked only before a ticket starts, never mid-job. The run ends `stopped: ticket limit (N)` or
   `stopped: spend limit ($X.XX)`; a run that works every key ends `finished: every key worked`. What did not get its turn
   is `not-started`.
6. A job that asks a question, stops, fails or is closed **parks** its ticket (`asked: …`, `stopped: …`, `closed: …`) and
   the run carries on. A parked ticket finishes if Nick answers or resumes its job.

**While a run is going nothing is written to Jira and no repo is changed.** The run's own twg commands are
`jira workitem get` and `jira workitem comment query`, and nothing else (a test reads the source for it). A bulk triage
drafts no Jira card when its verdict arrives, and never carries a code fix on into a build (`triageCarriesOn` refuses a
bulk job).

## The review list

One row per ticket: the verdict, its confidence and the next human step, with Open job. Per row:

- **Approve** accepts the verdict as it is.
- **Correct** takes Nick's next step (and, if he changes it, the verdict word). The original is kept beside it
  (`job.triageReview.original`) and shown.
- **Skip** records it as skipped by Nick; nothing is drafted.

None of these calls a model. Approving and correcting record the decision at once, but the Jira card (the ordinary
`verdict` comment, still approved separately in the job) is **drafted only when no run is going**: a decision made
mid-run is drafted when the run ends. Nothing is written to Jira by approving: the card waits for its own approval.

`TriageVerdictApproved` is the machine's event for it. It is the Runner's alone and deliberately **not in `ANSWERS`**, so
the window cannot send it and bypass the "no draft while a run is going" rule.

## Stop and restart

- **Stop** (Triage screen, `ctl triage-run stop`) ends the run `stopped: by you`. A job already running is not cancelled:
  it carries on to its verdict and its row follows it.
- **Restart.** Runs and rows are in `<data>/jobs.sqlite`, so the list reads back as it was, and a run carries on from it.
  An item records its job id **before** the job is added, so a replay or a restart never makes a second job for it; one
  recorded as running whose job was never added is added again with the same id. A job the restart interrupted stops as
  Interrupted (it has no repo), which parks its row; Resume it and the row follows.

## ctl

```
ctl triage-run                          # list (also: list)
ctl triage-run start <max-tickets> <max-spend> <KEY> [<KEY> ...]
ctl triage-run stop
ctl triage-run approve <run> <KEY>
ctl triage-run skip <run> <KEY>
```

`list` is a read (laptop, MCP, chat); the others are laptop-only acts (`core/reach.ts`, rows `read-triage-run` and
`triage-run`). Correct needs a typed next step, so it is the screen's only.

## Status names

`To Peer Review`, `Blocked` and `Waiting on Customer Care` are constants in `core/triagerun.ts`, compared without regard
to case. They were written from the brief and **not checked against a live Jira** (twg could not be run when this was
built): check them against ND's workflow before the first real run.

## Light check options

The light check for Blocked and Waiting on Customer Care tickets was decided on 29 Dec 2026. The options are kept in case
it needs revisiting.

- **A (built).** No model. Read the ticket's blockers and the latest comment and report `still-blocked`,
  `blocker-resolved` or `cannot-tell`. Costs nothing; cannot read prose, so a ticket blocked on a comment ("waiting for the
  customer") is `cannot-tell` more often than not.
- **B.** One cheap Sonnet run at low effort per such ticket, asked only whether the ticket is still blocked, counted
  against the spend limit. Reads the comments, so it says more; costs a little per ticket, and needs a prompt, a step and
  a place in `no-new-model-call.test.ts`.
- **C.** Triage them in full like any other ticket. Most accurate, most expensive, and spends a job on tickets that are
  usually still blocked.

**Why A:** Nick chose it. It is free, it adds no new model call, and a `cannot-tell` is a clear pointer to look at the
ticket. If `cannot-tell` turns out to be most of them, B is the next step.
