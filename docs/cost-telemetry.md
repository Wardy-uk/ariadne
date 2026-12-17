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
