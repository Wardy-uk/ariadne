# Cost telemetry

ARIADNE records what each step run consumed, so you can decide where to spend and what to change. It shows the figures
on the job screen, on the header's **Cost** screen, and as `ctl cost`.

**Every cost here is an API-equivalent estimate.** It is the `total_cost_usd` (and each model's `costUSD`) Claude Code
reports in its result event: Claude's own list-price estimate of the run. Your sessions run on a claude.ai seat
(`api_key_source: none`), so it is not a bill and not the seat's price. It is what the same work would cost on API
pricing. No prices are built into ARIADNE: nothing here is worked out from a price table, and nothing ever asks a
session for a figure. It records from the next step run; there is no setting.

## Where the numbers come from

| Number | Source |
|---|---|
| Input, output, cache-creation, cache-read tokens | the result event's `usage` (the run's own counts), stored on its `step_runs` row |
| Cost per model | the result event's `modelUsage[<model>].costUSD`, stored as JSON in `step_runs.model_usage` |
| API-equivalent cost of a run | `total_cost_usd`, less the previous run of the same session (a resumed session reports its running total) |
| Model, effort | what ARIADNE passed (`--model`, `--effort`); the model shown is the one Claude said it ran on, when known |
| Duration, turns | the result event |

A run that ended with no result event (stopped, interrupted, no session) has no tokens and no cost: they are stored
empty, shown as "-", and **never 0**. Runs saved before this was recorded show their cost, turns and duration and a
"-" for the rest; nothing is backfilled by estimate. Models and effort missing on older runs are "-" too.

A job's total with any cost-less run is marked **incomplete**: it is the sum of what the other runs reported, not the
whole.

## The job's table

Stage | Model | Effort | Tokens in / out / cache | API-equivalent cost | Duration. One row per run of each stage
(understand, plan, build, review, fix, recheck, update); a stage that ran more than once is followed by its subtotal, and
the total is the sum of the run rows. "Cache" is cache-creation plus cache-read tokens. A step that used two models
shows both, joined with "+". It appears on the job screen and in `ctl cost <job>`.

## The Cost screen and `ctl cost`

`ctl cost [<job>] [--period today|7d|30d|all] [--csv]` (default period 7d) reads the stored runs and prints the same
figures as the screen. `--csv` is one line per run, header first, plain: a missing figure is an empty cell.

1. **Which stages consume most:** share of tokens and of API-equivalent cost by stage over the period (the Chat's runs
   are a stage of their own, "chat"). The five-hour and seven-day usage readings ARIADNE already takes from each
   step's `rate_limit_event` sit beside it. 
   **A window reading is a percentage of the seat's limit; ARIADNE cannot convert it to tokens.**
2. **High vs medium effort:** each stage by model and effort: runs, average tokens, cost and duration (each with the
   number of runs behind it), and how often a fix run followed the step (understand, plan, build), how often it ran
   again after it finished (sent back), how often a fix followed a review ("review raised findings"), and how often it
   failed. A group under 10 runs says "too few runs to tell" instead of a rate.
3. **Do Opus reviews pay?** Per job: the review's model and cost, the fix rounds and fix cost after it, any later
   send-back, and the build tokens as a size measure. With reviews on one model only it says so ("no Sonnet reviews to
   compare") and shows nothing more; a review saved before its model was recorded is left out, never counted as a model. Review findings are not stored, so "raised findings" means a fix run followed;
   and jobs differ in size, so a split by review model is observational, not a controlled comparison.
4. **On API pricing:** the period's cost per day and per week, and a projected 30 days: the last 7 days' average per
   day (over the days since the first run when there are fewer than 7) times 30. It is an estimate, from the cost
   Claude reported per model.

### Cost to delivered

One number per job: the API-equivalent cost of every run on it, send-back re-runs included, up to the merge. A job that
never merged shows its cost so far, "not delivered", and its spend is counted as cost with nothing delivered. A job
answered with a finding (no code), or a planning job that added its phase, is neither. The screen shows the average and median by project and by period (by
the job's end), and the share of all spend that went on jobs never delivered. Jobs with a cost-less run are left out of
the average and median and counted as incomplete.

"Sent back" is read from the runs alone: a plan or build run after an earlier run of that step finished. A resume after
a stop or a question is not a send-back.

### Rework

> Rework % = (fix runs + build re-runs after a send-back + review or recheck runs after a fix) ÷ the first build run,
> by API-equivalent cost × 100.

A job with nothing counted gives 0. If the first build or a counted run has no cost, the job has no figure (it is
marked incomplete, not 0). The screen shows the median and average across jobs, by build model and effort and by review
model, so you can see whether a change (a better plan, an Opus review) lowers the cost of getting to merged.

### Lean against full

Cost to delivered also splits merged jobs into the **lean lane** (docs/lean.md) and the full process: each lane's average and
median over complete jobs, the number of merged jobs behind it, fix runs and send-backs per job, and "too few jobs to tell"
under ten. It is read from the job's `lean` mark and the runs alone, and adds no model call.

## Guardrail friction

The Cost screen's **Guardrail friction** section and `ctl friction [<job>] [--period today|7d|30d|all] [--csv]` show
whether a guardrail pays its way: how many cards it raises, how often the answer is "yes, unchanged", and how long you
wait. It reads only what ARIADNE already stores (the approvals log, the job records, the step runs and the safety-check
rows below). It adds no model call, and it only ever suggests: it never adds a rule, edits `repos.json` or changes a
setting. Remove or automate a guardrail only when this shows it is mostly noise.

- **Cards raised, by kind.** Tool approval, question, plan gate, findings, PR or merge, size exception and held restart.
  Only two kinds have a stored record: tool approvals (the approvals log keeps each card, when it was raised and when
  it was answered) and size exceptions (`sizeOverrides` on the job). The other five are shown as **not recorded**, never
  as 0, because nothing stores that a question, plan gate, findings, PR or held-restart card was raised or when it was
  answered. Counting them would need a new record, and the waiting clock (T1) has not landed yet; until it does, the
  median wait uses the raised and answered times the approvals log already keeps, for tool approvals only.
- **Approved with no change.** An approval card whose stored answer is `allowed`, over all answered cards. `denied`,
  `timed out` and `denied: ...` answers are answered but not "yes". The share is shown with its counts ("3 of 4 answered
  cards").
- **Median wait.** From raised to answered, over the cards a person answered. A card the system ended (a pause timing
  out, a closed job) has no wait.
- **Pauses.** Approval cards answered `timed out`: a permission prompt that waited and paused the step.
- **Budget hits.** `Job.budgetHits`, counted by limit (below).
- **Send-backs and rework.** Send-backs are read from the runs as the Cost screen reads them; rework is the same
  measure as CT1's (`REWORK_DEFINITION`).
- **Review rounds that raised findings.** A review or recheck run followed by a fix. The findings count itself is not
  stored.
- **Reopened after merge** is always **not recorded**: ARIADNE keeps no such event.
- **Avoidable cards.** The same command, normalised, approved unchanged three or more times in one repo
  (`AVOIDABLE_AT`). Normalising turns quoted text into `<str>`, a path or file name into `<path>` and numbers into
  `<n>`, so `npm run build 2>&1 | tail -5` and `npm run build 2>&1 | tail -9` are one command. They are listed most
  frequent first, each with one suggested rule (an entry for that repo's `commands` in `repos.json`, or for a non-Bash
  tool a line about the step's rules), marked "not applied".

## Safety-check cost

Every prompt that reaches the quick safety check (`assessApprovals`, `src/runner/verdict.ts`) is a `claude -p` call, whose
spend used to be recorded nowhere. Now each check stores one row in `safety_checks`: the tokens in and out (and cache
creation and read), the cost, the **action class** and the verdict. The command itself is never kept, only its class
(`git push`, `npm test`, `rm`, or the tool's name for a non-Bash tool). The verdict is `allow-local` (let through with no
card: a card saved) or `card` (a card was shown). A figure the result did not carry is stored as null, never 0. A command
the static rules decide (read-only, a repo command, never-trust) never reaches the check and stores no row.

The scorecard shows the number of checks, their total cost (API-equivalent, "at least" when a check reported none), their
share of all spend, and the share that saved a card. If the checks cost more than the cards they saved, it says so
plainly. A saved card is valued at **$0.02** (`CARD_VALUE_USD`): **an estimate and an assumption**, not a measurement; it
is labelled so wherever it is used, and it is the one number here that is not read from a record.

## Budgets

A budget limits what one job may use. When a limit is reached the job **pauses, it is not killed**: a card says which
limit, what was spent, and what has been done so far (a short handoff from the job's work files: `summary.md`,
`done-when.md`, `plan.md`, `findings.md` and the steps run, secrets masked). It has two buttons:

- **Continue (+X)** raises that one limit by the stated amount and starts the held run exactly as it would have started
  (a held resume keeps its session id, so nothing is lost). If the last run overshot the limit by more than the raise,
  the raise is rounded up to cover it, so Continue does not pause again at once.
- **Stop** ends the job as Cancel does: its record stays and its worktree is removed.

| Limit | Key | What it counts | Default raise |
|---|---|---|---|
| Job cost | `cost` | API-equivalent cost of the job's runs so far | $2 |
| Fix and recheck rounds | `retries` | fix and recheck rounds so far, one per session, so a fix that asked a question and resumed is one round (a whole number) | 2 |
| Running time | `runMinutes` | the summed duration of the job's ended runs, in minutes | 30 |
| Cost of one step | `stepCost` | the cost of the job's last ended run | $1 |

**When it is checked.** Only as a run is about to start, never mid-run, so a run is never cut off and a pause costs
nothing. A run that goes past its limit finishes; the pause comes before the next run. Rounds are only checked before a
fix or a recheck. "Reached" means at or above the limit. A job that is paused is on your list (it waits on you).

**Where limits come from.** Per limit, the first of: the project's file, the repo's entry in `repos.json`, Options'
Budgets (`settings.json`), then the **history default**. The history default is three times the median of the merged
jobs' cost, rounds, running time and costliest step, and it **applies only once there are at least ten merged jobs** to
take a median from (`MIN_MERGED`). Until then there is no default limit and Options says "no default: needs 10 merged
jobs, have 6". With ten or more, Options shows each default with the numbers it came from ("3 x median $5.50 from 12
merged jobs = $16.50"). A job with a run that has no cost is left out of the cost medians and counted as left out.

**Setting one.** Every limit has a control in the window (Options, Budgets: a limit box and a "Continue raises by" box
for each, with Save budgets and Reset). A project or a repo sets its own in its file, shown read-only on the project
screen and the repo list ("Budget (set in ...)"):

```json
{ "budget": { "cost": 8, "retries": 4, "runMinutes": 90, "stepCost": 2, "raiseBy": { "cost": 4 } } }
```

as a `budget` key on a project file, or on a repo's entry in `repos.json`. A limit is a number above 0 (rounds a whole
number); anything else refuses the file, naming the field (a repo's budget that does not read stops the step with "Fix
it, then Resume"). `ctl friction` counts the hits by limit.
