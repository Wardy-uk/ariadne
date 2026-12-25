# Multi-repo jobs: the approved design

A job today is one repo: one worktree, one branch, one pull request. This page is the design for a job that changes
several repos as one piece of work (a backend contract and the app that renders it, or a package and the repo that
uses it). It was designed by D41 and approved by the owner on 18 Dec 2026; the build parts are MR1 to MR12 in the
Ariadne project. Every part reads this page first. Where a part's brief and this page disagree, this page is right and
the brief gets fixed.

Only MR1 to MR9 are built (see "How it works", below): everything else on this page is still the approved design, and
no multi-repo job can be started yet. When a part lands, its slice moves from "approved" to "how it works" on this page, in
the same change, and `CLAUDE.md`'s Layout table gets its row.

## How it works

### MR1: the data model and the store (built; no behaviour change)

Nothing creates an extra repo yet. This part is the shape and the reads, and a job with no extras, or one saved before
them, behaves and reads exactly as it did (`test/core/multirepo.test.ts`, `test/store/workspaces.test.ts`).

- **`Job.extras`** (`src/core/multirepo.ts`, read through `extrasOf`, `?? []`; never defaulted into a stored job, so a
  single-repo job's JSON is unchanged). Each `ExtraRepo` is `name` (also its subfolder in the job folder), `repoPath`,
  `baseBranch` (its own trunk), `prRemote` (the git remote its PR goes to: repos.json's `prRemote`, `origin` unless set),
  `after` (the repo that merges before it, or null: the owner's order) and `pr`. `MAX_REPOS` is 3.
- **Per-repo PR state** is `RepoPr`: `url`, `state` (open, draft, closed, merged), `merge` (the merge read), `sha` (the
  merge commit), `openedAt`, `prDraft`, `deploy`, `mergeWhenReady`, `merging`, `mergeError`. **The primary's stay the
  job's own fields** (`prUrl`, `prMerge`, `prOpenedAt`, `prDraft`, `deploy`, `mergeWhenReady`, `merging`, `mergeError`:
  nothing is copied or moved), and an extra keeps its own in `ExtraRepo.pr`. `reposOf(job, primaryName)` lists every repo,
  primary first, with its `RepoPr` whichever way it is kept (`primaryPrOf` builds the primary's from the job's fields;
  `emptyRepoPr()` is an extra's before it has a PR). Nothing writes `ExtraRepo.pr` yet: MR7 and MR8 do.
- **`workspaces` is keyed by job and repo** (`PRIMARY KEY (job_id, repo)`), with `position`, `repo_path` and `state`
  beside the old columns. The primary's row has `repo` `''` (its name is never stored twice: it is the job's own repo),
  place 0, no path and no state; an extra's has its name, its path, and a place of 1 or 2. A key can't be changed with
  `ALTER TABLE`, so where `PRAGMA table_info(workspaces)` shows no `repo` column the table is rebuilt once, in one
  transaction, each old row becoming its job's primary row: the same five fields, nothing lost.
- **`saveWorkspace(w)`** takes the old five fields and, for an extra, `repo`, `repoPath`, `position` (none: it keeps the
  place it had, else goes after the job's others) and `state` (`creating` | `ready`; none reads as `ready` through
  `workspaceReady`, as every row saved before did). It replaces that repo's row and no other.
- **`getWorkspace(jobId)`** returns the primary's row, with exactly the fields it always had (a `state` only if one was
  saved), so today's callers are unchanged. **`getWorkspaces(jobId)`** returns every repo's row, the primary first and
  then the extras by place; `[]` for an unknown job. After `close()` both answer quietly (null, `[]`), as every call does.
- `waitsOnYou` is untouched: it reads nothing of `extras`, and a test holds it to the same answer with none, an empty
  list or two extras.

### MR2: the job folder and a worktree per repo (built; nothing starts a multi-repo job yet)

A job with extras (`extrasOf(job)` not empty) gets its workspaces from `createJobWorktrees` (`src/runner/worktree.ts`),
which the runner's `workspace()` calls; a job with none takes the path it always took, line for line
(`test/runner/worktree-multi.test.ts` pins its worktree path, its one row without a `state`, its `.work-loop/` inside the
worktree and its reviewer's `<worktree>-review`).

- **The job folder** is `<data>/work/jobs/<job>/`, a plain folder (not a worktree) holding `.work-loop/` and one worktree
  per repo at `<job>/<repo>/`. `<repo>` is the name Nick uses (repos.json `name`, else the folder's; the extra's is
  `ExtraRepo.name`); it must be a plain folder name (`isPlainRepoName`), unique ignoring case, and the job may name at most
  `MAX_REPOS` (3) repos: anything else is refused before anything is made.
- **Each worktree** is on `work-loop/<job>` from a fresh fetch of that repo's own trunk (`ExtraRepo.baseBranch`) through
  that repo's own PR remote (`ExtraRepo.prRemote`; the primary's is repos.json's), with that repo's own `setup` command run
  in it and the handover folder in that repo's own `info/exclude`. The worktrees hold no `.work-loop/` of their own: the
  job's handover files are in the job folder.
- **Record first.** For each repo, in order (the primary first): fetch its trunk, save its workspace row with state
  `creating` (the path, branch and base commit are known; the folder is not there yet), `git worktree add`, exclude, setup,
  then save the row `ready`. The primary's row has no `repo`, an extra's has its name, path and place, as MR1 keyed them. So a
  failure on the second repo leaves the first `ready` and a `creating` row for the second, which is what clean-up (MR4)
  will find. A failed fetch makes no row: nothing was made.
- **Run again** (Resume, a restart, or an extra added before the plan is approved): a `ready` repo is kept as it is, a repo
  with no row is made, a `creating` repo whose folder is gone is made again, and one whose folder is still there is
  refused ("left half made: clean it up, then Resume"). Making it over would mean removing it, which is clean-up's (MR4).
- **The reviewer** of a multi-repo job gets `<job>-review/`, a plain folder beside the job folder with its own `.work-loop/`
  and one detached worktree per repo at `<job>-review/<repo>/` (`prepareReviewWorktrees`): each repo's work is committed first
  (as a single repo's is), then its copy is made from that commit and set up with that repo's own setup. A fresh review
  replaces each copy through safe-remove, one at a time; a resumed one keeps them. When the findings are back the runner
  removes each copy through safe-remove, never the folder. A single-repo job's reviewer is still `<worktree>-review`, itself
  the worktree.
- **Helpers** (pure, from the rows): `isMultiRepo(rows)` (any row names a repo), `folderNameOf(row)`, `jobFolderOf(primary)`,
  `reviewFolderOf(primary)` and `reviewCopyOf(primary, row)`.

Not in this part, on purpose: Cancel, Clear and Done removed only the primary's worktree and its review copy (every row's
removal, and the branches, are MR4's: built, below). Nothing can start a multi-repo job until MR10, so that was not reachable.

### MR3: edit limits and approvals (built; reviewed on its own by the owner before MR4)

What a step may edit, and what reaches the owner, for a job with extras. A job with one repo takes none of these paths: every
function below that gained a parameter gains an optional one, and `test/runner/multi-edit-limits.test.ts` holds the single-repo
answers to a fixture made from the code before this part (`test/runner/fixtures/single-repo-permissions.json`: a hash of each
step's whole permission JSON for 288 inputs, two of them in full, and every `whyAsk`, `readOnlyWhy` and
`isRepoCommandWithEnv` answer over 46 commands). The adversarial set was written first and is that file's other half: one
describe per item of the list of seven below, then Windows case and drive letters.

- **The working folder** of a multi-repo builder step (understand, plan, build, fix, update) is the job folder
  (`jobFolderOf(primary)`): the runner's `runStep` passes it as the step's `cwd`, as `live.folder` (the folder `whyAsk` and
  `readOnlyWhy` take) and as the place the handover files are read from and written to. The reviewer's is `<job>-review/`
  (`reviewFolderOf`). Claude Code's own rule then does the work with no new idea: edits are allowed under the working folder and
  nowhere else.
- **`writeSettings` takes the job's workspaces** (`rows`, from `getWorkspaces`, the primary first), not one. For a multi-repo job
  it builds a `RepoPermission` per row (name, worktree, main checkout, and that repo's own protected trunks from its own
  repos.json entry) and passes `jobWorktree` = the job folder and `repos` to `stepPermissions`. With one row it passes what it always did.
- **The places** (`src/runner/jobplaces.ts`) are `placesOf(rows, review, commandsOf)`: the step's folder and each repo's folder in
  it (the builder's worktrees, or the reviewer's copies), **from the stored rows at every decision** (`Runner.placesNow` reads the
  store each time; the commands come from repos.json at the start of the step). Null for a job with one repo. Nothing in a prompt,
  a brief, a repos.json path or a command's arguments adds a place.
- **Where a word really is** (`realOf`): each folder on the way that exists is replaced by its real path (a junction or symlink
  by its target, an 8.3 name by the long one), and `..` is taken from there, as the kernel takes it: `link/..` is the parent of
  the folder the link leads to. A word with a `..` is also judged by where its words alone put it (`lexOf`, what a shell's `cd`
  follows) and must be inside in both. What is not there yet keeps its words after the last real folder; anything that can't be
  resolved (a NUL, a loop, no permission) is outside. Drive letter, case, slashes, `/c/` and `//c/` spell one place.
- **The hook stays path-blind.** `hook/permission-request.mjs` is unchanged and imports only `node:http` (a test holds it); the
  decision is the app's, in `Runner.decide`.

**Every deny and ask this part adds** (multi-repo jobs only; each is pinned by a test in `multi-edit-limits.test.ts`, named after it):

| # | Kind | What | Where |
|---|---|---|---|
| D1 | deny | `Edit` on each repo's **main checkout**, from the rows' `repoPath`, even when the known-repo list lacks it (every step that edits) | `stepPermissions`, `repos` |
| D2 | deny | the reviewer's `Read` and `Edit` on the builder's **job folder** (as for one repo, now the folder) and on each repo worktree the rows name | `baseRules` review and recheck |
| D3 | deny | the trunk guard **per repo**: each protected repo's own trunks (and the job's base branch), the union over the job's repos. A push to B's trunk is denied when B is protected, whatever A is. `gh pr merge` stays denied to every step | `stepPermissions` |
| A1 | ask | a Bash word whose **real** place (links followed, `..` taken from where a link leads) is outside the step's folder, wherever its words say it is | `whyAsk`, `whyAskPlaces` |
| A2 | ask | `cd`, `pushd`, `chdir` to anywhere but the folder the step is in or inside one of the job's own repo folders; a bare `cd` (home); `cd -`; `popd` | `whyAskPlaces` |
| A3 | ask | `git -C`, `--git-dir`, `--work-tree` (every one, the `=` form too) to anywhere else | `whyAskPlaces` |
| A4 | ask | a relative path after a `cd` judged **from where the `cd` leaves the step** (after `&&`, `;`, a new line: that place; after a pipe, `||`, `&`, a subshell or a substitution: either), so `cd nuero && rm node_modules/link/x` asks | `whyAskPlaces` |
| A5 | ask | a read-only command (`cat`, `git -C … log`, …) with a word whose real place is not the folder or a known repo: it no longer runs with no card, and goes on to A1 to A4 | `readOnlyWhy`, `places` |
| A6 | ask | **no bare command rule** for the reviewer: a repo's `test`, `typecheck`… are not in its allow list, because an allow rule can't see which folder a command runs in; they go to the app | `baseRules` |
| N1 | no card | the one thing let through that was not: `cd <one of the job's own repo folders> && <that repo's own command>` (plain arguments; plain `NAME=value` variables that don't change what a program loads), only when A1 to A4 found nothing; never another repo's command, never a folder that resolves elsewhere. It replaces the bare `isRepoCommandWithEnv` shortcut for a multi-repo job, which was not tied to a folder | `ownRepoCommand`, `Runner.decide` |

What these asks reach: the app decides only the prompts Claude Code raises. A builder step has `Bash` allowed by rule, so a plain
command there never reaches the app; what does (the never-trust list, deletes and resets, and every command of understand and
the reviewers) is judged by A1 to A5, and a delete through a link is the case they exist for.

What stays as it is, on purpose: `Edit`, `Write` and `MultiEdit` tool calls reach the hook only when Claude Code's own rules
did not allow them, and `whyAsk` answers them all the same (a card), path or not. A link in a worktree that points out is
caught on the Bash side by the app (A1) and on the edit side by Claude Code's own handling of links, which this part relies on
as documented (code.claude.com/docs/en/permissions) and has not tried against a live session: the owner should look at that
line first. `Read` of a known repo's main checkout stays allowed (every step reads the known repos). A read-only `git -C <known
repo>` still runs with no card, as it does for one repo.

Not in this part, on purpose: the handover files read or written **outside** a step's run (the question and plan the job
screen shows, a lean job's brief, the data request) still go to the primary row's worktree (MR6 built the prompts and the method, not this: it is still open);
a step's git-based checks that are not the size measure still read one folder (the size measure and the risk tier's files are per repo
since MR5, and the reviewer's own diffs since MR6, through its prompt). Nothing can start a multi-repo job until MR10, so neither is reachable.

### MR4: clean-up of per-repo workspaces and branches (built; nothing starts a multi-repo job yet)

Cancel, Clear (and AutoClear) and a job that failed while its worktrees were being made now remove every repo of a multi-repo
job, from the job's own rows and nothing else (`src/runner/cleanup.ts`, called by the runner's `removeWorktrees`; the Cancel path
is `closeJob`, Clear's is the machine's `RemoveWorktrees` effect). A job with one repo takes none of it: `removeWorktrees` keeps
its two-path removal line for line, deletes no branch, and its row keeps its five fields
(`test/runner/cleanup-multi.test.ts`, "a single-repo job reads and behaves exactly as before": the same two safe-remove calls in
the same order for Cancel and Clear, the branch kept, `markPushed` and the hand-off leaving the row and the repo alone).

- **Worktrees.** For each row, the primary first: the review copy (`<job>-review/<repo>`), then the worktree
  (`<job folder>/<repo>`), each through `removeWorktree` (safe-remove, one at a time, with that repo's own tools), then that repo's
  branch. A path is removed only where MR2 puts it (`ours`): a row whose worktree isn't `<job folder>/<repo>`, or that resolves
  to a main checkout, the job folder or the review folder, is refused with a note. A `creating` row is cleaned like any other
  (what is not there is skipped). The job folder and the review folder are never removed: they are the record, with their
  `.work-loop/`. A failed removal is told and never stops the next repo (as for one repo); the branch of a worktree that is
  still there is kept.
- **Records.** Two flags on the workspace row, both set only, never cleared, and kept by a save from an older copy of the row
  (`Store.saveWorkspace`): `made` (`git worktree add -b` went through; `createJobWorktrees` saves it the moment it has, before
  setup, through `WorktreeOptions.afterAdd`, so a setup that fails still leaves the branch recorded as the job's) and `pushed`
  (`Runner.markPushed`, called BEFORE the push by open-pr and by Bring up to date, for a multi-repo job's primary row only).
  Two columns on `workspaces` (`branch_made`, `pushed`, null in every row saved before); `getWorkspace` reads them back only
  where set, so a single-repo row is unchanged.
- **Branches** (`keepBranchWhy`, then `deleteJobBranch`). A repo's local branch is deleted only when the job made it
  (`made`), ARIADNE never pushed it (`pushed` unset and no PR for that repo: the job's `prUrl` for the primary, the extra's
  `pr.url` for an extra), the job was not handed off, its worktree is gone, and no other worktree has it checked out. That last
  one is git's own: `git branch -D work-loop/<job>` refuses a branch a worktree uses, and the refusal is told, never forced.
  The one name accepted is exactly `work-loop/<job id>`, read with `git rev-parse --verify` first (a branch already gone is
  not an error). A pushed branch stays (its PR may be open); a handed-off job keeps every branch; a `creating` row whose
  branch the job is not recorded as having made (a crash between `git worktree add` and the record) keeps it.
- **Nothing is found by looking.** No `git worktree prune`, `git clean`, branch listing, `--list`, `for-each-ref`, `show-ref` or
  pattern anywhere in `src`, `hook` or `scripts` (a test reads them all); the one `git branch` call is the exact-name delete.
  A repo another job uses is never touched: the job's worktrees are separate folders, its branch name carries its id, and
  removal works from its own rows (tested with a second two-repo job in the same repos, and with links in the first job's
  `node_modules` pointing into the second job's worktree, the first job's own and a main checkout: safe-remove unlinks each
  link first, and the targets are whole afterwards).
- **Hand off.** A hand-off commits every repo's work (`handOff` now commits each extra's worktree as it did the primary's), so
  clearing the job, which removes every worktree, loses none of it. Every branch stays. **Still open:** `JobOutcome`'s `branch`
  and `handoff.md` name the primary's branch only; listing each repo's branch there is the per-repo `outcome` of the table
  below, and is not built.
- **Resume after a failed creation** is unchanged from MR2: a `creating` repo whose folder is still there is refused ("clean it
  up, then Resume"); Cancel or Clear is what removes it. Making it over on a Resume is not part of this.

### MR5: size per repo and for the whole job, and each repo's tests (built; nothing starts a multi-repo job yet)

A multi-repo job (`isMultiRepo(rows)`) is measured in each repo's own worktree and as a whole. A job with one repo takes none of
these paths: `gatherCheck`'s new argument defaults to none, `breachesOf` is untouched, and `test/core/machine-size-multi.test.ts`
("a single-repo job reads and behaves exactly as before") and `test/runner/gather-multi.test.ts` hold its breaches (no `repo`,
no `wholeJob`), words, plan card, size card, PR body and check shape to what they were.

- **Each repo against its own limits.** `gatherCheck(exec, step, w, limits, multi)` takes `multi` (`MultiCheck`: each repo's name,
  workspace, `limitsOf` limits and `test` command, the primary first, and the whole-job limits; the runner's `multiCheckOf` reads
  them fresh from repos.json, so a setting that doesn't read stops the step naming the repo). After build and fix, `measureWork`
  runs in each repo's worktree against that repo's own base commit and limits (files, lines, never-small paths, lock and generated
  files excluded), so a migration file in repo B breaches for B only. After understand and plan, the `## Files` list is split by
  repo (`measureListByRepo`): a file with no repo is the primary's, `<repo>:<path>` is that repo's when the job has it (case
  ignored). The handover files are still read from the job folder. `StepCheck.size` keeps `measure` and `limits` (now the whole
  job's total and the primary's limits) and gains `job` (`JobMeasure`: every repo's `RepoMeasure`, the strays, the job limits).
- **The `repos` breach** fires, for a multi-repo job, only for a repo that is not in the job's repo list: a plan or brief file
  `<repo>:<path>` for a repo the job doesn't have (a stray), and it counts toward the whole job. A single-repo job's `repos` limit
  and words are unchanged.
- **The whole job.** At most **3 repos, 12 files and 450 changed lines in total** (`DEFAULT_JOB_LIMITS`), however many repos
  there are; every repo's counted files and lines, and the strays', are added (`jobTotals`). A fourth repo (a stray, or more
  repos than the limit) raises the card. The primary repo's `jobSmall` in repos.json (`{ "repos": 3, "files": 12, "lines": 450 }`, any
  field, each a whole number above 0) replaces a default field by field (`jobLimitsOf`; a bad value stops the step, never the
  default). It is Nick's, by hand: not among `repo-set`'s fields. The per-repo worktree limit (3) still holds underneath.
- **Words.** `Breach` gains `repo` (a repo's own limit) or `wholeJob` (the job's). `breachLine` starts a multi-repo line with
  `web: ` or `whole job: `, so the size card, the plan card, the carry-on notes, the override lines and the prompts say where.
  The plan card shows `Plan touches <total> (whole job)` and one indented line per repo against its own limits
  (`PlanSize.job`).
- **Carry on** past a multi-repo breach lifts that limit in that place only (`jobBreachesOf`'s `lifted` matches kind, repo and
  whole job): carrying on past B's files doesn't lift A's or the job's. After a fix the 1.5 growth margin is applied to the
  same place (`jobLiftedAfterFix`).
- **Tests per repo.** `gatherCheck` reads each repo's `test` command when a build or fix ends and the machine keeps them on the
  job (`Job.repoTests`: repo and command, null for none; a single-repo job has none). The size card after a build or fix lists
  each repo ("alpha: tests run with npm test", "beta: tests not run (no test command)"), and the PR body's Tests section has
  one line per repo (`repoTestLines`): the reviewer's `Tests: <repo>: <command> <result>` line for that repo, or "not run (no
  test command)", or "not run (the review recorded no test run)". "Not run" is only ever said for the repo it is true of. The
  reviewer is taught to write that line by the method (MR6); one PR per repo is MR7, which calls `prBody` for each.
- **The risk tier** reads every repo's changed files (`<repo>/<path>`) against every repo's own `lowRisk` patterns, qualified the
  same way (`qualifyPattern`), so a multi-repo build no longer reads the job folder as a repo.

Not in this part: the PR text per repo (MR7). The review's diff, its per-repo findings and the per-repo test lines are MR6's, below. Nothing can start a multi-repo job until MR10, so none of it is reachable yet except from
`test/runner/size-multi-runner.test.ts`, which saves a two-repo job by hand.

### MR6: the method and the prompts (built; nothing starts a multi-repo job yet)

What each step is told, and what the app reads back, for a job across repos. A job with one repo takes none of it: `stepPrompt` gains
an optional `multi`, `gatherCheck` an optional `names`, and the machine and the board each one extra test on `extrasOf(job)`.
`test/runner/prompts-single-repo.test.ts` holds every step's prompt over six single-repo contexts to a fixture made from the code
before this part (`fixtures/single-repo-prompts.json`), and each skill's text up to the section this part appended by hash
(`fixtures/single-repo-skills.json`); `machine-method-multi.test.ts` and `gather-method-multi.test.ts` pin the machine, the lean
lane, the board's steps and the check's keys.

- **`## Repos` in brief.md** (`parseBriefRepos`, `src/core/multimethod.ts`) is understand's proposal and only that: one list item per
  repo, `- name (primary)` or `- name (extra, after: other)`, then a line of why (after a dash or colon, or on the lines under it).
  Repo names are matched to repos.json's, ignoring case. A name the app doesn't know, in the list or in an `after:`, is an error NAMING
  it ("names "billing", which is not a repo ARIADNE knows (it knows: …)"); so are two primaries or none, more than 3 repos, a repo
  twice, an `after:` naming a known repo the list lacks, itself, or a loop. The repos come back in **merge order** (`mergeOrder`:
  stable by position, each after the repo it names), which is the list the card and the plan will show (`proposalLines`). A brief
  with no `## Repos` (every single-repo brief) reads as before. `gatherCheck` puts only an unusable section on the check
  (`reposError`), and the machine stops understand with it ("Resume tells the step"). A usable proposal changes nothing yet: the
  card that asks "Add it to the job?" and the Start form's Also changes are MR10, and until then the extra repo's files, listed as
  `<repo>:<path>`, are measured as a stray repo against the size limits, as before.
- **One job across repos, or one job per repo** is understand's rule (its skill, as above): across repos only when a reviewer can't
  judge repo A's diff without repo B's; one job per repo when each change stands alone; when unsure, one per repo.
- **The prompt.** `PromptContext.multi` (`MultiRepoPrompt`, built by `Runner.multiPromptOf` from the job's stored rows, never from model
  text) replaces the single repo's "base commit" and "commands" lines for understand, plan, build, fix, review and recheck (not
  update: Bring up to date is per repo with the PRs). It says: the repos, primary first, and the merge order (`after`, never
  guessed); the working folder (the job folder, or the reviewer's) and each repo's folder with its OWN base commit (for the reviewer:
  its review copy and `diff base <sha>` with the exact `git -C <copy> diff <sha>`); the two command forms that don't raise a card,
  `cd <that repo's folder> && <its command>` and `git -C <that repo's folder> <git command>` (MR3's no-card path), and that the rule to
  run every command from one root without `cd` doesn't apply; each repo's own commands, and for a repo with no `test` command that its
  tests are "not run (no test command)", for that repo, never the job. A reviewer is also told findings carry a repo, the contract
  check, and to write one `Tests: <repo>: <command> <result>` line per repo; a fix is told which repos have open findings (from
  `affectedRepos` over findings.md) and to change only those; a recheck, which repos to recheck and to check the contracts again.
- **The plan step always runs.** The machine takes understand to plan when `check.visibleChange` or `extrasOf(job)` is not empty, so a
  change nobody sees still gets a plan; the board lists the plan step and its size card says the plan was written; and a job across
  repos is never lean (`leanWhyNot`: "a job across several repos always plans"). The plan skill states the order (the engineer's:
  never changed by the step) in `## Order` and each contract in `## Contracts`, and `## Files` as `<repo>:<path>`. The app doesn't read
  those two sections: the engineer does, on the plan card.
- **Review.** One reviewer, one `findings.md`: it reads each repo's diff from its review copy (MR2), gives every finding a `Repo: <name>`
  line (`parseFindingRepos`), and **must** end its findings with `## Contract check`: one item for each contract one repo changes and
  another uses (endpoint, type, message, package version), the file and line on both sides, ending `ok` or `mismatch, finding N`, or
  `- none: <why>`. A mismatch is a finding for the repo that is wrong, with a failing test in that repo. The app enforces what it can
  read (`contractCheckOf`, put on the check as `contract` for a multi-repo job's review and recheck only): no section, an empty one, a
  mismatch with no open finding, or one whose finding names no repo stops the step ("review: findings.md has no "## Contract check"
  section…", Resume tells it). Only the item's last status counts, so "none: no mismatch is possible" is no mismatch.
- **Fix and recheck per affected repo, plus the contract check.** `affectedRepos` is the repos with an open finding in the job's order;
  a finding with no `Repo:` line (or one the job lacks) could be in any, so it names them all. The fix prompt limits the builder to
  them, and the recheck prompt covers them and asks for the whole contract check again.
- **Tests** are the reviewer's `Tests: <repo>: …` lines, which MR5's `repoTestLines` reads for the PR body.

Not in this part: the card that adds a repo and the Start form's list (MR10); reading `## Order` or `## Contracts` (the engineer's to
approve); one PR per repo (MR7). The order in a brief's `after:` is a proposal; the order the job holds is `ExtraRepo.after`, which
only the owner sets. Nothing can start a multi-repo job until MR10, so none of this is reachable except from the tests, which save a
two-repo job by hand (`test/runner/method-multi-runner.test.ts`).

### MR7: one PR per repo, opened after review, with per-repo merge state (built; nothing starts a multi-repo job yet)

Events carry a repo, `null` or missing meaning the primary. An effect carries `repo` only when it is not the primary, so **a
single-repo job's events, effects, stored JSON and messages are byte for byte what they were** (no `extras`, `updateRepo` or `repos`
key appears; `test/core/machine-pr-multi.test.ts` pins every path this part touches with `toStrictEqual`, and `test/runner/pr-text-multi.test.ts`
pins the title and body).

- **Open-pr loops over the repos in the owner's order** (`Runner.openRepoPrs`, order from `mergeOrder`), each through its own host:
  GitHub with `gh`, Azure DevOps with `az`, on-premises TFS with D38's REST path. A TFS repo whose API refuses keeps its own fallback
  draft (`RepoPr.prDraft`): the primary's stays the job's `prDraft`. Each PR is recorded **as it is made**, by the runner-only event
  `RepoPrOpened { repo, prUrl, prDraft? }` (accepted only while open-pr runs), so a failure on repo B keeps A's PR. The loop is
  idempotent: a repo with a recorded PR is skipped, a branch already pushed is not pushed again, and a PR already open on the host is taken
  over. The step ends only once every repo has a PR (`open-pr ended without a PR link for <repo>` otherwise).
- **Words.** `repoPrText` gives each PR a title ending `(n of m: <repo>)` (the base title is shortened so the whole stays under 70) and a body that
  opens with `siblingNote`: "This is PR 2 of 3 for one piece of work across 3 repos. They merge in this order: alpha, then beta, then gamma.
  alpha must merge before this one. gamma merges after it." No link to a sibling goes in a body (links go on the card). Each body's Tests
  section is that repo's own `repoTests` line.
- **After review only.** The step is reached exactly as before: after the one review and its fix cycles are clean (or Nick accepts the open
  findings). While findings are open nothing is pushed, opened or recorded for any repo.
- **check-pr per repo.** A multi-repo check-pr also reads each extra (`StepCheck.repoChecks`): nothing pushed or open anywhere starts open-pr;
  otherwise the `pr-found` wait carries `repos` (each repo's branch and PR). Carry on with a PR for every repo records them all; with one
  missing it runs open-pr again **without a push**, which opens only the missing ones.
- **Per-repo merge reads and the PR watch.** `PrMergeRead` and the `ReadPrMerge` effect carry a repo; a read of an extra lands on
  `ExtraRepo.pr.merge` (with the same "an `unknown` after a conflict keeps the conflict" rule) and never on the primary's `prMerge`. The
  reads, rechecks and `ctl pr-state` go through each repo's own host and PR remote (`readJobPrMerges`). The PR watch marks the job merged
  only when **every** repo's PR has merged, with the primary's sha. A conflict in repo B therefore shows on B only: `repoConflictsOf`, and
  the card's third line reads `beta: src/b.ts` (a single-repo card is unchanged).
- **Bring up to date and Leave it as it was, per repo.** `BringUpToDate { repo }` (also `ctl update <job> [<repo>]`) is refused for a repo that
  doesn't conflict or has no open PR, and otherwise sets `Job.updateRepo` for the step's duration. The runner then merges that repo's trunk
  in that repo's worktree, the update prompt names the repo and its folder (`updateIn`), `mergeDone` is judged there, and only that repo's
  branch is pushed to its own PR remote (the base moves on that repo's row). `leave-update` undoes it in the same worktree. Both end with
  `ReadPrMerge { repo }` and clear `updateRepo`. A mirror on an extra repo is not supported yet: open-pr refuses it with a clear error (still so after MR8, which did not take it on).
- **Plan-time order check.** A repo whose deploy recipe has a `restart-self` step must merge last (an installed copy, which ships by release,
  is exempt). The runner passes `restartOrderProblem`'s finding as `StepCheck.orderProblem` when the plan step ends and the machine stops the
  plan with it ("alpha's deploy restarts ARIADNE, so it must merge last, but the order is alpha, then beta, then gamma"), so no plan is
  offered for approval until the order is the owner's to fix.
- **Not in this part:** Merge and the merge chain and per-repo deploys (MR8, next), per-repo mirror issues, and the card that adds a repo (MR10).
  Nothing can start a multi-repo job until MR10: the tests save a three-repo job by hand (`test/runner/pr-multi-runner.test.ts`, real git and fake
  hosts).

### MR8: the merge chain and the deploys (built; nothing starts a multi-repo job yet)

**A single-repo job is unchanged on every path this part touches** (`PrMerged`, `MergePr`, `MergeEnded`, `MergeWhenReady`, `PrMergeRead`, `BringUpToDate`,
`Cancel`, `AppRestarted`, the deploy events, `mergeBlock`, `mergeQuestion`, `planDeploy`): no `chain` or `extras` key appears on its job, its
effects carry no `repo`, and `test/core/machine-chain-multi.test.ts` (its last block) and `test/runner/merge-chain-multi.test.ts` pin that.

- **One control, Merge all.** For a job with extras `mergeBlock` answers `MERGE_ALL_ONLY` ("use Merge all") and the runner's `mergeNow` is `mergeAll`.
  The window sends only the press (`MergeAll`, in `ANSWERS`); the repos' names and the owner's order come from the job's stored rows
  (`Runner.chainOrder`), never from the window. The one confirmation (`mergeAllQuestion`, through `mergeQuestion`) names each PR in order with the
  deploy that follows it, says each merge and its deploy finish before the next starts, that merged repos stay merged, and that merging N PRs is not
  atomic.
- **Preflight.** Every PR not yet merged is read fresh, then `mergeAllBlock` refuses the whole action naming the first repo that can't merge
  ("beta: Conflicts with main: Bring up to date first"), before any merge. A repo on Azure DevOps or TFS (which ARIADNE can't merge) is only checked
  for a conflict.
- **The chain** (`Job.chain`, only on a job with extras: `order`, `armed`, `stopped`). The job stays at its PRs through every merge and deploy.
  `RepoMergeEnded` (the runner's only) records a merge and its sha; the repo's `PlanDeploy` then runs that repo's own recipe, and **the chain advances only
  when that deploy is settled** (done, or none: no recipe, or deploy after merge off). A deploy that asks holds the chain at its card; Not now or a
  failed deploy stops it. `Runner.mergeChainRepo` reads the PR fresh and re-checks it just before `gh pr merge`, so a conflict that appeared after the
  preflight stops the chain there with its reason, and nothing merges on an old reading.
- **Deploys are per repo.** The primary's deploy stays `Job.deploy`; an extra's is `ExtraRepo.pr.deploy`. The deploy events carry `extra` and the machine
  runs the unchanged single-repo deploy rules on a view of that repo (`repoDeploy`); `PlanDeploy`, `Deploy` and `Realign` effects carry `repo` for an extra.
  Each repo's deploy is queued behind any other deploy of the same checkout, as before. `DeployPlanned.off` settles a repo whose deploy after merge is off.
- **The stop.** The first failure stops the chain with the card "Merged 1 of 3. Stopped at beta: <reason>. alpha merged and deployed; beta, gamma still
  open." (`chainStopLine`) and the honest gap in its help text (`CHAIN_HELP`); the job waits on the owner (`chainStopped` is part of `waitsOnYou`). A squash-merged
  TFS repo, whose merge commit can't be read, stops the chain with "…a squash merge can't be read, so there is no merge commit to deploy". **Nothing is
  ever reverted**: no step runs `git revert`, `reset` or a force push, and a test scans every call.
- **From a stopped chain:** fix the cause and press Merge all again (Retry from the repo it stopped at: what has merged is skipped, a retried deploy is the
  card's Deploy now), Bring up to date for a conflicting repo (refused while the chain is running), "It is merged" per repo (`PrMerged { repo }`, `ctl merged
  <job> [<repo>]`), or Cancel (open PRs stay open; refused while a merge is going).
- **Merge when checks pass** arms the chain (`MergeWhenReady { chain }`, every repo read): each repo merges in order as its checks pass, and a failed check, a
  conflict, a draft or a closed PR disarms it with a note. Cancel disarms it.
- **By hand on TFS and Azure DevOps.** ARIADNE merges only GitHub PRs, so a chain that reaches one waits for the owner to merge it there. The PR watch (or
  "It is merged") then carries the chain on, deploy and all.
- **The job reaches Done** (`finishChain`) only when the last repo is merged and its deploy settled. Window: Merge all on the PR card and job screen
  (`mergeViewOf`'s `multi`), a `chain-stopped` card with Retry, per-repo deploy cards that name their repo, and the job screen's Deploy section lists each repo's.
- **Not in this part:** a mirror on an extra repo (open-pr still refuses it, and the `mirrorIssues` row below stays "later"), Jira once (MR9), and
  the full screens (MR12). Tests: `test/core/machine-chain-multi.test.ts`, `test/runner/merge-chain-multi.test.ts` (the real Runner, fake gh and shell:
  three merges in order with each deploy first, B refused, A's deploy failing, a preflight refusal, deploy off, a TFS squash merge, and a single-repo pin),
  `test/app/merge-chain-board.test.ts`.

### MR9: Jira once (built; nothing starts a multi-repo job yet)

**A single-repo job is unchanged on every path this part touches** (`draftWrites` with no `prLinks`, the claim, the PR moment, the merged moment, the
stopped-chain card): same writes, same words, no new key. `test/core/jira-multi.test.ts` pins the old text, `test/core/machine-jira-multi.test.ts` (its last
block) and `test/runner/jira-multi-runner.test.ts` (its last test) pin the machine and the runner, `test/app/chain-jira-note.test.ts` the board.

- **The claim: once.** A multi-repo ticket job reads its ticket and drafts the claim cards when it starts, exactly as any ticket job (`SlotGranted`), for the one
  ticket. Nothing is per repo.
- **The PR moment: one write for the whole job.** open-pr ends only once every repo has its PR (MR7), and then the moment is proposed once.
  `draftWrites`' optional last argument `prLinks` (null for any other job) makes the transition to To Peer Review carry ONE comment, "PRs for review, in merge
  order:" and a numbered line per link; a ticket already in review gets the same text as one comment on the ND ticket instead, so the links are never left out.
  A TFS repo whose PR ARIADNE could not make is worded as its create-PR link, "(branch pushed to TFS: make the PR here)". The runner's `prLinksOf` reads the
  links in the owner's merge order from the job's own rows (the stored `after` chain; the chain itself is gone by the merged moment).
- **The merged moment: only after the last repo.** The machine asks for it in `finishChain` alone, when the last repo is merged and its deploy settled
  (MR8), so no merged card, read or twg call exists after the first or second merge, or while a chain is stopped. The NT note names every PR ("3 PRs, in merge
  order: …") and the ticket moves to Done once. A multi-repo job never goes through the single-repo `merged()`.
- **A chain that stops leaves the ticket where it was.** Nothing is drafted, read or written; the stopped-chain card says so in a line of its own
  (`chainJiraNote`: "ND-7 stays as it is in Jira: nothing more is written to it until the last PR is merged and deployed."; none for a job with no ticket).
  Retry carries the chain to the end, and only then is the merged set drafted.
- **Approval is unchanged.** Every drafted write, and each Jira read, is a card that waits for the owner: nothing here calls twg to write. Approval stays in
  order and per write, never carried over.
- **D36 is untouched.** A multi-repo job is one part: `partsPlan` is read as before, so with another part of the ticket not yet merged the merged moment drafts
  nothing, and with every other part merged it drafts the one set.
- **Not in this part:** the Start form and the add-a-repo card (MR10), Up next and planned jobs' extra repos (MR11), and the full screens (MR12). Tests:
  `test/core/jira-multi.test.ts`, `test/core/machine-jira-multi.test.ts`, `test/runner/jira-multi-runner.test.ts` (the real Runner, fake gh, git, shell and twg:
  the PR comment, no twg call before the last deploy, a stopped chain, D36 both ways), `test/app/chain-jira-note.test.ts`.

### Fields that become per-repo

Every `Job` field that has to become per-repo, found by reading the whole of the job model. The list is
`PER_REPO_FIELDS` in `src/core/multirepo.ts`, and `test/core/multirepo.test.ts` holds this table to it. *Slot* says
whether an extra already has its own (**now**, in `ExtraRepo` or `RepoPr`) or the field stays one field until the part
named moves it (**later**). A job with no extras reads each of these exactly as it always did: the primary's value is the
job's own field, unchanged.

| Field | Slot | Part | Per repo because |
|---|---|---|---|
| `repoPath` | now | MR1 | each repo has its own checkout (`ExtraRepo.repoPath`) |
| `baseBranch` | now | MR1 | each repo's own trunk (`ExtraRepo.baseBranch`) |
| `prUrl` | now | MR7 | one PR per repo (`RepoPr.url`) |
| `prMerge` | now | MR7 | each PR's own merge read (`RepoPr.merge`, and its `state`) |
| `prOpenedAt` | now | MR7 | each PR is opened on its own (`RepoPr.openedAt`) |
| `prDraft` | now | MR7 | an on-premises TFS repo's own fallback draft (`RepoPr.prDraft`) |
| `deploy` | now | MR8 | each repo's own recipe, after its own merge (`RepoPr.deploy`, with the merge `sha`) |
| `mergeWhenReady` | now | MR8 | armed for each repo, merging in order as each passes (`RepoPr.mergeWhenReady`) |
| `merging` | now | MR8 | each repo's merge is its own `gh pr merge` (`RepoPr.merging`) |
| `mergeError` | now | MR8 | each repo's own refusal (`RepoPr.mergeError`) |
| `mirrorIssues` | later | MR8 | a mirror is a remote of one repo: `MirrorIssue` gains the repo's name |
| `planSize` | now | MR5 | measured per repo and for the whole job (`PlanSize.job`) |
| `sizeOverrides` | now | MR5 | each breach names its repo, or "whole job" (`Breach.repo`, `Breach.wholeJob`) |
| `outcome` | later | MR4 | a hand-off's branch is one per repo |

Everything else on a `Job` stays the job's own, whatever its repos: one request, brief, plan, review, ticket and set of
Jira writes (once), one set of sessions, one stage and step, sign-in holds by tool (not by repo), and one risk tier
(decided from every repo's changed files, which MR5 qualifies by repo). Wait kinds that name a PR or a limit (`pr-found`,
`size-limit`) gain a repo in the part that makes the thing they wait on per-repo (MR7, MR5).

## What a multi-repo job is

A job has a **primary repo** and up to **two extra repos** (three in all). The primary names the job, its card, its
branch name (`work-loop/<job>`, the same name in every repo, which is safe because branches are per repo) and its
Jira ticket. Each repo has its own worktree, branch and base commit, taken from a fresh fetch of that repo's own trunk
through that repo's own pull-request remote. Understand, plan, build, fix, review and recheck all see every worktree.
There is one brief, one plan, one done-when and one review with one findings file.

**One job across repos, or one job per repo (D36).** One job across repos when the repos share a contract that must
change and be checked together: the test is "a reviewer cannot judge repo A's diff without repo B's". One job per repo
when each repo's change stands alone and could merge in any order with nothing broken. When unsure, one job per repo:
it has the smaller blast radius, and Understand can still say "these belong together".

**Only the owner adds a repo; a step can only propose one.**

- The Start form keeps its Repo list as the primary and gains an **Also changes** list (the known repos, none ticked
  by default). The order of the ticks is the proposed merge order.
- Understand may propose an extra repo in `brief.md` under `## Repos` (`- name (primary)`, `- name (extra, after:
  other)`, one line of why each). The app raises one card, "This job needs repo B as well. Add it to the job?". Yes
  makes the worktree and carries on; No carries on single-repo or hands off, as any size card does.
- Adding a repo is allowed only **before the plan is approved**. After that it would change what was approved, so it
  goes back through plan approval (the "send it back" path).
- Up next shows the same Also changes list beside Start. D35's "Start there" card offers an investigation's extra
  `Repo:` lines unticked. A planned job in a project may list extra repos (`repos`), validated like `repo`. Keep going
  counts a multi-repo job as busy on every repo it holds.

## What may be edited (approved: option C; built in MR3, see "How it works")

The set of folders a step may edit is derived from the job's own stored workspace rows and nothing else: never from
model text, a brief, a repos.json path or a command's arguments.

**Option C, approved.** A multi-repo job gets a plain job folder, `<data>/work/jobs/<job>/`, holding `.work-loop/` and
one subfolder per repo, each a git worktree: `<job>/<repo-name>/`. The step's working folder is the job folder. The
existing rules then do the work with no new idea: edits are allowed under the working folder and nowhere else; every
other repo keeps its `Edit` deny; the reviewer's working folder is its own plain folder `<job>-review/` holding one
detached review worktree per repo, so the rule that blocks reads outside a reviewer's working folder still applies and
the reviewer can read all of them while still denied the builder's folder. A single-repo job keeps today's layout byte
for byte.

Rejected: keeping the primary worktree as the working folder and adding allow rules for the others (a reviewer then
cannot read the other copies, because the block on reads outside its folder is not lifted by allow rules); and
`--add-dir` (the code deliberately never uses it: an added folder can be edited without asking, and which folders get
added would be a runtime argument).

What must stay true, each pinned by a test in an adversarial set reviewed on its own (MR3):

1. **The hook stays path-blind.** The app's decision passes the job folder as the folder; a path under it, including
   each repo subfolder, is inside; `..` out of it, another drive, `~`, the network, installs and machine settings still
   ask. A path into a known repo's main checkout is outside: it asks, and still has `Edit` denied.
2. **`cd` and `git -C`** are allowed only when the path resolves (links and `..` resolved) to one of this job's own
   workspace subfolders, read from the store, never from the prompt. A `cd` to a sibling job's folder, to the job
   folder's parent, through a link that points out, or with `..` asks.
3. **Links.** Setup leaves links in `node_modules`; a link in repo A pointing into repo B's worktree or a main
   checkout must not make an edit "inside". Edits are checked on the resolved path.
4. **The reviewer** has `Read` and `Edit` denied on the builder's job folder; its own `<job>-review/` is its working
   folder; its allowed commands are the union of every repo's `commands`, each tied to its folder.
5. **safe-remove** is still called once per worktree, never on the job folder, never `rm -rf`, never `git clean`. The
   job folder is kept as the record, as an investigation's is.
6. **The trunk guard and the never-a-step list** are built per repo from each repo's `protectTrunk` and trunks. A push
   to repo B's trunk is denied when B is protected, even if A is not. `gh pr merge` stays denied to every step.
7. **Settings.** `writeSettings` takes a list of workspaces, and the job folder becomes the working folder.

## One pull request per repo, in an order (the PRs built in MR7, the merge chain and deploys in MR8: see "How it works")

- **Branches and PRs.** Each repo gets its branch and its own PR through its own host: GitHub with `gh`, Azure DevOps
  with `az`, on-premises TFS with its REST path and its fallback draft (D38), which becomes per repo. Titles end
  "(2 of 3: <repo>)"; each body states the order and names the sibling repos in words.
- **The order is the owner's, fixed at plan approval.** It is the Start form's order, or Understand's `after:` lines,
  shown on the plan card and fixed when the plan is approved. It is never guessed. A multi-repo job always runs the
  plan step, because the order and the contract are what the owner approves. **A repo whose deploy recipe restarts
  ARIADNE is always last**: the restart quits the app, so nothing may be left to merge after it. An order that puts it
  earlier is refused at plan time.
- **Nothing merges until every PR has passed review.** All PRs are opened after the one review (and any fix cycles) is
  clean, exactly when a single PR is opened today.
- **Merge all.** One confirmation, "Merge 3 PRs in this order: A, then B, then C?", naming each follow-up deploy. The
  preflight refuses the whole action, naming the PR, unless every PR is mergeable (checks passed, not a draft). Then
  repo 1 merges, its merge commit is read, its own deploy runs and the chain waits for that deploy to finish OK; then
  repo 2, and so on. "Merge when checks pass" arms each repo's PR the same way, merging in order as each passes.
- **The chain stops at the first failure** (a refused merge, a conflict that appeared after the preflight, a failed or
  declined deploy) and the card says where: "Merged 1 of 3. Stopped at B: <reason>. A is merged and deployed; B and C
  are still open." Nothing is merged after the stop. **ARIADNE never reverts anything already merged**: a revert is a
  change to a trunk, so it is a normal job of the owner's. From a stopped chain the owner can fix and retry from B,
  bring B's PR up to date, merge it by hand ("It is merged", per repo), or cancel (open PRs stay open).
- **The honest gap.** Between the preflight and the last merge another PR can land on a later repo's trunk. The app
  cannot make N merges atomic; the preflight makes it unlikely and the stop rule makes it visible.
- **Deploys.** Each repo's own recipe, only after its own merge, in merge order. A deploy that asks holds the chain at
  its card. Deploy state moves from one field on the job to one per repo. The job is Done when the last repo is merged
  and deployed. A TFS repo that squash-merges cannot be chained until its merge commit can be read reliably: the chain
  stops there with that reason.

## Size, tests and review (approved; built in MR5 and MR6, see "How it works")

- **Each repo** is measured against its own limits (`limitsOf`: files, lines, never-small paths, lock and generated
  files excluded), so a migration file in repo B breaches for B only, and the card names the repo. The `repos` breach
  now fires only for a repo that is not in the job's repo list.
- **The whole job** has its own limit, because five small diffs in five repos are not one small change: **at most 3
  repos, and 12 files and 450 changed lines in total, however many repos there are** (approved). Overridable in the
  primary repo's settings. A fourth repo raises the size card. The same size card appears at the same points (after
  understand, plan, build and fix); its lines name the repo, or "whole job".
- **Tests per repo.** The app runs and records each repo's commands in its folder (`test`, `typecheck`, `build`,
  `lint`). A repo with no `test` command shows "not run" for that repo, in the card and the PR body, never for the job.
- **One independent review across the diffs.** One reviewer session reads every repo's diff from its review copies.
  Findings carry a repo. A required **contract check** lists each contract one repo changes and the other uses
  (endpoint, type, message, package version) with the file and line on both sides; a mismatch is a finding, with a
  failing test in the repo that is wrong. A finding for repo B sends the builder back for B only; the recheck runs per
  affected repo plus the contract check.

## Jira once (approved; built in MR9, see "How it works")

The claim cards are drafted once when the job starts, for the one ticket. The PR moment is one set: one comment
listing every PR link in order. The merge moment (merged notes, the ticket to Done) is drafted only when the last repo
is merged and deployed, and nothing of it before. No per-repo cards. A chain that stops midway leaves the ticket
where it was, with a note on the card, which is true. D36's parts logic is untouched: a multi-repo job is one part.

## Clean-up (approved; built in MR4, see "How it works")

- **Record first.** Before `git worktree add` for each repo, the app writes that repo's workspace row (job, repo name,
  repo path, worktree path, branch, base commit, state `creating`), `ready` after setup. A crash mid-creation leaves a
  row that clean-up finds. `workspaces` is keyed by job and repo; the primary's row stays the one `getWorkspace(job)`
  returns, so today's callers are unchanged.
- **Remove only what the record says,** on Done, Clear, Cancel or failure: for each row of this job, the review copy
  then the worktree through safe-remove, one at a time, never the job folder, never a main checkout, never a path not
  in the job's rows.
- **Branches** (approved). Delete a job's local branch only when all three are true: the job created it (recorded),
  ARIADNE never pushed it, and no worktree still uses it. A pushed branch stays (its PR may be open). A handed-off
  branch stays. Never search a repo for branches by pattern; never `git worktree prune`, `git clean` or an unrecorded
  delete.
- **Other jobs.** A repo another job uses is never touched: worktrees are separate folders, branch names carry the job
  id, and removal works from this job's rows.

## The parts

Built in this order, as the Ariadne project's MR1 to MR12. The door (MR10, MR11) is last on purpose: no multi-repo job
can be started before the edit limits, clean-up, pull requests and merge chain exist.

| Part | What | Waits on |
|---|---|---|
| MR1 | Data model and store: extras, per-repo PR state, workspaces keyed by job and repo (**built**: see "How it works") | |
| MR2 | Job folder and a worktree per repo; review copies (**built**: see "How it works") | MR1 |
| MR3 | Edit limits and approvals (**built**: see "How it works"; reviewed on its own, by the owner, before MR4) | MR2 |
| MR4 | Clean-up of per-repo workspaces and branches (**built**: see "How it works") | MR2, MR3 |
| MR5 | Size per repo and for the whole job; per-repo "not run" (**built**: see "How it works") | MR1 |
| MR6 | Method and prompts: `## Repos`, the plan always runs, per-repo review, contract check (**built**: see "How it works") | MR3, MR5 |
| MR7 | One PR per repo, opened after review, with per-repo merge state (**built**: see "How it works") | MR1, MR6 |
| MR8 | Merge chain and deploys (**built**: see "How it works") | MR7 |
| MR9 | Jira once (**built**: see "How it works") | MR8 |
| MR10 | Start form: Also changes, and the add-a-repo card | MR4, MR8, MR9 |
| MR11 | Up next, Start there and planned jobs' extra repos; keep going's busy rule | MR4, MR8, MR9 |
| MR12 | Docs, board and screens | MR10, MR11 |
