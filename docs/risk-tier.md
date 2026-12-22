# The risk tier

Every build job has a **risk tier**, `low` or `normal`. It is an experiment: ARIADNE records it from the first job and
compares low against normal, so Nick can decide from evidence whether a cheaper review is safe for documentation-only work.
The origin is the README job (job-5579ea, PR #42): it changed README.md, CLAUDE.md and one test, took 31 minutes and about
$1.68, of which the Opus review was $0.81, and then asked to restart ARIADNE.

## What the tier changes, and what it never does

A **low** job's independent review runs on its own Options row, **Review (low risk)** (default Sonnet, medium), instead of
Opus, high. That is all.

- The review **still runs**, in a fresh session, against the same rubric. Its findings still go to fix.
- **Nothing is skipped and nothing merges.** No card, step or Jira write depends on the tier. Merge is Nick's.
- A **Hard** job is never low (a job marked hard after its files were read reads as normal at once).
- Retry on Opus still wins over the row.
- A lean job that changed only low-risk paths is both; the low-risk row is used, as the more specific fact.

## How it is decided

1. **The plan proposes** (`plan.md`'s `Risk: low, <why>` or `Risk: normal, <why>`, one line). The plan card shows it as
   "Expected risk". It is recorded and decides nothing. A lean job has no plan, so no proposal.
2. **The diff decides.** After build, and after every fix, the runner reads the files the branch changes against the
   job's base (`git diff --name-only`, plus untracked files). The tier is **low only if every changed file is a low-risk
   path**; otherwise normal, and the job screen names the file that made it so ("`src/x.ts` is not a low-risk path"), and
   says so when the plan expected low. After a fix the whole diff is read again, so a fix that touches code makes a low job
   normal before the recheck.
3. **Never by size, never by opinion.** The number of files or lines, the plan's expectation and a model's view of the
   change are not inputs (`test/core/risk.test.ts` scans `src/core/risk.ts` for them). Size is not risk.

## The low-risk paths

By default (`DEFAULT_LOW_RISK`, in a deploy step's `when` syntax: `*` matches any characters and makes the entry match the
whole path, otherwise an entry is a prefix, a leading `!` leaves a path out):

```json
["README.md", "CLAUDE.md", "AGENTS.md", "docs/", "*.md", "!src/", "!*/src/*", "!method/", "!test/"]
```

That is README.md, CLAUDE.md, AGENTS.md, `docs/`, and other Markdown outside `src/`. Two exclusions go beyond that
wording and make the rule narrower, never wider: `method/` (the method plugin's skills are the steps' instructions, so
they are behaviour) and `test/` (fixtures). Tests and config are normal.

A repo can **replace** the default with its own list in repos.json:

```json
{ "C:/path/to/repo": { "lowRisk": ["docs/", "*.md", "!src/"] } }
```

The list is the whole list, not an addition. `[]` makes no path low risk. A list that doesn't read (not a list, an empty
or padded entry, an absolute path, `..`) stops the build or fix, saying so: fix it, then Resume.

**A path joins the list only by Nick, by hand, in repos.json (or in `DEFAULT_LOW_RISK` in the code).** ARIADNE never writes
it: `lowRisk` is not among the fields the MCP server's `repo-set` can change.

## What is recorded, and where to see it

`Job.risk` holds the proposal, the decision (tier, why, the deciding file, after build or fix) and the outcome measures,
counted by the machine as they happen:

| Measure | Counted when |
|---|---|
| findings | the review ends with N open findings (a recheck's are the same findings again) |
| fix rounds | a fix step finishes |
| send-backs | Nick sends the plan back, or chooses Fix again on remaining findings |
| reopened | the job goes back to work after its PR was opened (Bring up to date). A merged job reopened is still not recorded: ARIADNE keeps no such event |

Seen on:

- the **job card** (a Low risk or Normal risk badge, the why in its tooltip) and the **job screen** (one line with why);
- the **plan card** ("Expected risk");
- the **Cost screen**, "Low risk against normal", and `ctl cost`: both tiers side by side over merged jobs, each with its
  job count, review cost and time, and findings, fix rounds, send-backs and reopened per job. **Under ten jobs a tier says
  "too few jobs to tell".** Merged jobs with no tier (built before it) are counted apart and left out;
- the **job's report** (`ctl cost <job>` and the job screen's Cost section): a low-risk job's review cost and time, set
  beside the README job's (Opus, $0.81, 13 min: Nick's figures from the request, shown as a reference, not measured).

The comparison is observational: jobs differ in size, and nothing here is a controlled trial.

## The deploy half

A docs-only or test-only merge needn't restart ARIADNE. The restart step in ARIADNE's own recipe skips them with a `when`:

```json
{ "name": "restart", "type": "restart-self", "when": ["*", "!README.md", "!CLAUDE.md", "!AGENTS.md", "!docs/", "!test/", "!.github/"] }
```

`*` matches every path, and each `!` leaves one out; the step runs only if a changed file is left. The recipe's `when` (src/core/deploy.ts) is a different
list from `lowRisk`: it says what needs a restart, `lowRisk` what needs the full review.
