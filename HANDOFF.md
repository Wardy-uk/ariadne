# Handoff: ARIADNE (formerly DevOps Work Loop), phase 1 closed (12 Dec); phase 2 starts in a new session

Written 11–12 Dec 2026. Read this, then `CLAUDE.md`, then `.claude/memory/mistakes.md` and `patterns.md`. The spec is
the vault's `Projects/DevOps Work Loop/Phase 1 handoff — engine, method and desktop app.md` and `DevOps Work Loop —
Design.md`. Their "Already decided" lists stand: don't reopen them.

## Phase 1 is closed (12 Dec)

**Nick's decision: build every phase before judging whether the loop is worth it.** So phase 1 closes now, without a
verdict, and phase 2 starts in a new session. Seat use, app installation and customer data are settled: see the design
note's "To confirm" list.

- **Built:** slices 1–5. The machine, the session runner, the method plugin, the desktop app, and Jira and Up next
  (twg reads and writes as cards, each read back; the repo from the ticket; investigate first; Add a repo).
- **The real jobs carry on alongside phase 2,** in the running app, on its board. Five are planned; the first two:
  - `nd-615-23b18e`, "ND-615" in leadpro-admin: claimed in Jira (assigned to Nick, moved to In Progress, both read
    back), and its PR is open (leadpro-admin #255). Its PR write failed: ND can't move from In Progress to To Peer
    Review; it offers To Developer Test, Done, Blocked, To Do and Dev Rejected. **Which status the PR moment moves an
    ND ticket to is Nick's call** (t2 rules); until then he skips or retries that card.
  - `job-c2a323`, "we're building a new feature in Neuro…": in review. **Never merge or land its PR.** Nick decides
    how neuro jobs land when it reaches its PR gate.
- **Still untested for real:** Azure DevOps PRs (`az repos pr`), and the first NT internal note (`comment create
  --internal` and its read-back, which also shows what `comment create` prints). Also not yet seen: a clone through
  Add a repo, its trust tab, and an investigation.
- **Last two fixes (12 Dec):** the build waits until the claim's Jira writes are made or skipped (the `claim-first`
  wait), so colleagues see the ticket picked up before work starts. And `isRepoCommandWithEnv` (`repos.ts`)
  recognises a repo command with variables set before it, e.g. `WALL_REPORT=1 node backend/scripts/run-tests.js
  <file>`: Claude Code's allow rules see past only a few known-safe variables, and a `*` rule for it would match any
  program. `decide` in `runner.ts` calls it (8a453ea) after the static rules and before the safety check: such a
  command runs with no card and no check, logged as "ran without asking, because a repo command with variables set
  before it". Not yet seen in a real job.

## Where it stands

- Branch `nick/phase-1`, local only; nothing pushed. 250-odd tests (`npm test`, about 2 min), type check clean.
- Slices 1 (machine), 2 (session runner), 3 (method plugin), 4 (desktop app) and 5 (Jira and Up next) are built.
  `docs/claude-cli.md` holds every probed CLI fact; `method/README.md` holds the method's contract with the app.
- **Slice 4's check passed (11–12 Dec):** Nick started a job from the box, answered its question on the card,
  resumed a step's session with Open session in terminal, and cancelled a job from its screen.
- **The app** (`npm run app`) replaces the dev host; run one or the other, never both. `npm run ctl -- jobs` talks to
  whichever is running, and `npm run ctl -- quit` stops it. Jobs carry on when it starts again.
- **Scratch GitHub repo:** `Wardy-uk/work-loop-scratch` (private). Its clone's path is in `repos.json`; it was under
  a session scratchpad, so clone it again if it's gone, and update the path in `repos.json`. PRs #1, #2 and #3 are
  open and need nothing.

## Slice 3, in short (11 Dec)

- **Per-step permissions** (`src/runner/permissions.ts`), each run in its own `--settings`:
  - every step reads freely;
  - build and fix may run any command;
  - the never-trust list always asks;
  - reviewers can't reach the job's worktree, and run only read-only commands plus the repo's own commands.
- **Steps get no PowerShell tool** (`--disallowedTools AskUserQuestion,PowerShell`). On Windows the model used it,
  and no `Bash(...)` rule matches it: 4 cards in one job.
- **A job starts from a fresh fetch of the trunk** (`repos.json` `trunk`, or origin's HEAD), never the local checkout.
- **The method plugin** is `method/`, one skill per step, loaded with `--plugin-dir`. Each prompt is
  `/work-loop:<step>` followed by the job's context. An unknown skill or a missing plugin doesn't fail a run, so the
  runner checks init's `plugins` and ends the step if the method didn't load. The skills tell every step to:
  - read with the file tools, never shell loops, and run commands without `cd`;
  - size the brief, `done-when.md` and the plan to the change.
  - Reviewers prove findings with failing tests in their own copy, and probe edge cases beyond `done-when.md`.
- **`repos.json`** (in `%LOCALAPPDATA%\work-loop`) per repo:
  - `trunk`;
  - `setup`, run in every new worktree. neuro's is `npm ci`.
  - `commands`: `test`, `testFile` (runs the files named after it), `lint`, `typecheck` and `build`. `<base>` in a
    command is the job's base commit. neuro's are under "Still to test".
- **Worktrees are removed only through `~/.claude/hooks/safe-remove.js --worktree`**, and
  `test/runner/removal.test.ts` holds the app to it.
- **The PR** gets a title under 70 characters from the builder's `summary.md`. Its body is built from `.work-loop/`:
  the summary, the done-when checks, the review outcome and the reviewer's `Tests:` line.
- **Dev only:** `hold <job> <step>` and `release <job>`, so a check can change a job's branch before a step.

**The planted-bug check passed live** (job-18bfd6, "Make greet capitalise each word of the name", PR #3):
- Held before review, a bug was committed together with a test changed to agree with it.
- The reviewer caught it in 25 s, with a failing test.
- The builder asked whether the foreign commit was deliberate, then fixed it and added the reviewer's test.
- A fresh reviewer, in a new worktree made after safe-remove, cleared it.
- About $2.69 at list price, all `apiKeySource=none`. Most of the 7 cards are fixed since (PowerShell, loops, `cd`).

## Open decisions and candidates

- **Squash-merge job PRs (recommended; Nick to decide before the 5 real jobs).** A job's branch holds:
  - the builder's commits;
  - the app's "Work in progress" commits;
  - a commit per fix round.

  Squashed, a job is one commit titled with the short PR title, and it reverts in one go. The PR keeps the history.
  - The app never merges, so this is how Nick merges: GitHub repo settings (squash only) or Azure DevOps branch
    policy.
  - neuro ships by pushing to `live`, not by merging PRs. Check how a job PR fits that before neuro's first real job.
- **Candidate: a short path for tiny jobs, understand → build → one review.** No plan gate and no recheck unless the
  review finds something. Consider it if small fixes keep costing around $2 or more across the 5 real jobs. The
  planted-bug job was a one-file change at about $2.69, partly from approval waits and the plant itself. Measure
  first; don't build it on one data point.
- **Candidate per-repo option: one heavy test run at a time.** Theseus's test-lock guard made a session wait for a
  machine-wide lock before running a heavy suite. For a repo whose tests share one stack (a database, containers, a
  fixed port), two jobs' reviewers testing at once can collide. Not built; add it as a `repos.json` option if that
  happens.
- **Later, not before a probe proves it:** whether Claude Code's shell sandbox works on Windows and can block reads
  outside the reviewer's copy. If it does, reviewers could get a general shell.

## Slice 4, in short (11 Dec)

- **The app** is Electron 45 + React 19, bundled with esbuild into `dist/app` (`npm run app` builds and starts it).
  Its main process owns the one `Runner`, as the host did, and serves the same `ctl` commands. Layout follows the
  mock-up; styling is plain.
- **It covers:** the tray icon (amber when something waits on Nick; closing the window keeps the app running); the My
  agents board by stage; the one box; the Waiting on you strip; the job screen (steps with time, runs and cost, the
  waits, findings, handover files, activity, PR link and "It is merged"); the message box; Open in VS Code.
- **Waits** come only from `waitsOnYou(job)`; `waitItems(job)` says what each asks, and a test holds the two to the
  same jobs. Answers go through `dispatch` and `answerApproval`, as `ctl` does. A desktop notification goes out when a
  card starts waiting on something new.
- **The one box:** a ticket key makes a ticket job; the repo is the one picked, or the one the text names (`name` in
  `repos.json`, else the folder name; neuro's entry now has `"name": "neuro"`). The Run choice shows only "On this
  laptop, now". Up next is slice 5.
- **The message box:** steps now take the prompt on stdin (`--input-format stream-json --replay-user-messages`), so
  the card can send more. A message joins the running turn after the current tool. Probed and written up in
  `docs/claude-cli.md`.
- **Open in VS Code:** `code -n <step folder>`, then 5 s later `vscode://anthropic.claude-code/open?session=<id>`.
  Offered only while no step runs. The screen also gives `claude --resume <id>` as a fallback.
- **Gotchas found:** a top-level `await app.whenReady()` hangs an ESM Electron main; and `process.execPath` is
  electron.exe, so the approvals hook runs on the `node` from PATH (`nodePath`).

## After Nick's slice 4 checks (12 Dec)

- **Open in VS Code is gone.** The Claude Code extension won't open a `-p` session: the link gave a blank tab. Now
  there are two buttons. **Open session in terminal** opens a Windows Terminal tab in the step's folder running the
  app's own claude with `--resume <id>`. **Open folder in VS Code** opens the folder only. At the PR, the session is
  the builder's, not the reviewer's.
- **One claude.** The app and the host find claude once at startup (`where.exe claude.exe`): its full path and
  version. Every step, sign-in check and resume uses that file, and each step run records it (`ctl runs <job>`, and the
  job screen).
- **Cancel** is on the job screen (it asks first), and `ctl cancel <job>` does the same. It denies open approvals,
  stops the running step and waits for it to exit, then removes the job's worktrees through safe-remove. The card goes
  to Done with `closed.reason`; the branch, the record and the runs stay. It is refused while the PR is being opened.
- **Understand can end a job:** if the request doesn't belong in the repo, or Nick says stop, it writes
  `.work-loop/stop.md` and the app closes the job as Cancel does.
- **Ticket jobs never default a repo.** The box reads `nd-905` as `ND-905`, and the repo picked in the box resets after
  each start. Job-330a44 ("read nd-905, find the problem and fix it") ran in work-loop-scratch because its
  lower-case key wasn't seen and a repo was picked. It is stuck at build; cancel it once Nick says so.
- **Job ids are shown** small on every card, in the Waiting on you strip and on the job screen, with a Copy button.
- **Approval cards are kept** (table `approvals`; `ctl approvals <job>`; the job screen). Before this, nothing kept them.
  The transcripts of job-5975ce ("In work-loop-scratch, add a farewell function…") and job-330a44 show 5 cards, all
  in job-330a44's understand step: 4 `twg` Jira reads, which
  understand and plan now allow, and an `rm .work-loop/question.md`. The skills now say the app clears the question.
  Build steps allowed every Bash command, so a `twg` Jira write would have gone through with no card. `Bash(twg *)` is
  now on the never-trust list.
- **One work root:** new worktrees go under `%LOCALAPPDATA%\work-loop\work\jobs\`, clones later under `work\repos\`.
  Trust tested (`docs/claude-cli.md`, "Folder trust"): a worktree already takes its repo's trust, and a clone asks once.
- `removeWorktree` ran safe-remove with `process.execPath`, which in the app is electron.exe. It now uses `nodePath`.
- **The reviewer's copy is thrown away after each finished review or recheck**, as the skills tell the reviewer. Before
  this, only a new review replaced it, so the last one stayed for good. A review that asks or stops keeps its copy to
  carry on in. Once it's gone, Open session in terminal gives the builder's session. The two copies left before the
  fix (job-18bfd6 and job-5975ce) were removed through safe-remove on Nick's say-so.
- After a cancel, the job screen drops Open session and Open folder, the handover files and the Cancel notice, and the
  Ended line says whether the worktrees are still being removed.

## Guardrails per repo (12 Dec)

Carried over from Theseus, and chosen per repo in `repos.json`. A business repo has both; a personal one neither.
An entry without them counts as business. neuro is business; work-loop-scratch is personal.
- **`protectTrunk`:** every step in the repo is denied, with no card, merging, approving, closing or auto-completing a
  PR, bypassing a branch policy, and pushing to the trunk (`trunk` and the job's base). The list is in
  `docs/claude-cli.md`. Without it, those raise a card as before. Deleting a branch and force-pushing raise a card
  either way, and the app's own push of the job branch and its PR are untouched.
- **`askOnStartup`:** if the app starts with a job in the repo that was mid-step, nothing is resumed, rerun or cleaned
  up, and the claude it left running is not killed. The card is stopped "Interrupted while <step> was running", with
  Resume and Cancel, so the tray goes amber. Either choice first ends the left-behind claude, if it is still the same
  process (image and start time, so a reused pid is never killed). Without it, the app resumes the step itself, as
  before. The left-behind process is remembered in memory only: a second restart before Nick chooses forgets it.
- Slice 5's clone step, and any later "add repo", must ask `REPO_KIND_QUESTION` ("Business repo or personal?") and
  write `guardrailsFor(kind)` into the new entry (`src/runner/repos.ts`).

## The slice 4 check (Nick)

1. `npm run app` in `C:/Users/NickW/Claude/work-loop`.
2. In the box, type: `In work-loop-scratch, add a farewell function. Ask me what it should say before you build it.`
   Start job.
3. When the card shows **Waiting on you: question**, answer it on the card (the strip or the job screen).
4. While a step runs, try the message box on the job screen.
5. Once no step runs, press Open session in terminal: does a tab open in the step's folder, carrying on the session
   with its history? Record the answer in `docs/claude-cli.md` ("Still to test").
6. Cancel a job from its screen: it moves to Done, and its worktree folder is gone.

## Slice 5, built (12 Dec): Jira and Up next

Nick's decisions: **the app runs `twg` itself** (not claude -p with the connector), so it holds no Jira credentials;
the **Up next pool is his own ND tickets, then unassigned, then the rest of his Chapter's** (Chapter C (DevOps)).

- Part 1 (`eb12209`): Up next, the board's first column. One suggestion with its reason; Start / Skip (24 h) /
  Not mine (for good). It never starts anything itself. Read at start, on Refresh and every 30 minutes.
- Part 2 (`a7094f0`): Jira writes as cards. On claim, PR and merge the app drafts the t2 writes, and Nick approves
  each, in order, on the job's card; each is read back. An internal note must read back `jsdPublic: false`.
- Part 3: the repo from the ticket. A ticket's Nurtur Product (an ND's from its linked NT) picks the repo when one
  repo serves it; otherwise Nick picks, and Up next offers "Remember: <product> is in this repo". Add a repo (under
  Up next) clones a URL into `<data>/work/repos/<name>`, asks "Business repo or personal?", and opens a terminal tab
  there once for folder trust.
- Part 4: understand reads tickets under the t2 cost rules: named fields, never an NT's description, at most the 8
  most recent comments, links always, each ticket once.

**twg is 1.5.0, which has no `api` command** (ND-615's first claim read failed on it). The Jira writes and read-backs
now use twg's own commands (see `src/runner/jira.ts`); every read was run for real against ND-615 on 12 Dec, no writes.
`twg jira workitem comment update` has no `--internal`, so a note that reads back public can't be made internal by the
app: the write fails loudly for Nick to fix in Jira. Not seen yet: what `comment create` prints (the read-back finds
the note by its id if twg gives one, else by the newest comment since the write).

**Tried for real (12 Dec, ND-615):** the claim's assign and transition, each read back; Retry after twg 1.5.0.
**Not yet tried for real:** an NT internal note, a clone, the trust tab, an investigation.

**Investigate first (12 Dec):** Up next's repo list has "Not sure: investigate first". It starts an `investigate` job:
understand only, in `<data>/work/investigate/<job>` (no repo, no worktree, kept as the record), reading the ticket and
searching the known repos read-only. It ends with `found.md` (Start there, or Add a repo), `stop.md` ("not a code
job"), or a question. twg's code search is let through as a read, but the site has no Code Search (403,
TWG_CODE_SEARCH_NOT_ENABLED). So it also searches GitHub (ND-615): `gh search repos` and `gh search code` in the
Wardy-uk and PropertyTechnology orgs (`GITHUB_ORGS`), on Nick's own gh login, with no card (`isGitHubSearch`; `gh`
stays on the never-trust list). A match in a repo that isn't in repos.json goes into found.md as its clone URL, and
the card opens Add a repo with it filled in. Azure DevOps (the on-prem TFS, `tfs.briefyourmarket.com/BYM2020`) isn't
searched yet: its own job. Not yet tried for real: investigate ND-615 with leadpro-admin taken out of a test copy of
repos.json, and expect found.md to name `https://github.com/PropertyTechnology/leadpro-admin.git`.

**Add a repo (12 Dec, from ND-615):** clones under the work folder or into a folder Nick chooses, always with
`-c core.longpaths=true`, or adds a checkout he already has (leadpro-admin was added to repos.json by hand).

### The slice 5 check (Nick)

One real ND ticket goes through, with Nick approving each write: Start it from Up next (or the box), approve the
claim writes, let it reach a PR and approve the PR write, then the merge writes. Check each NT note shows as
internal in Jira.

## Slice 5's brief (as it was)

From the vault's phase 1 handoff: ND and NT reads under the t2 cost rules, Up next (one suggestion, Start / Skip /
Not mine), approval cards for writes, read-back of internal notes. Check: one real ND ticket goes through, with Nick
approving each write. The Up next column goes first on the board, as in the mock-up.

Also in slice 5: **clone the repo a ticket points to**, into `<data>/work/repos/<name>` (`workRoot` in
`src/runner/runner.ts`), and add it to `repos.json`. A ticket job then takes its repo from the ticket, or asks Nick,
never a default. The clone asks "Business repo or personal?" and sets the guardrails from the answer (see
"Guardrails per repo"). A new clone needs folder trust once: open it in a terminal tab the first time, so Nick accepts the
dialog. Don't write `~/.claude.json`: every running session writes to that file.

## Still to test

- neuro's `npm ci` setup and its commands through the app (its first real job). Set on 11 Dec:
  - `test`: `bash scripts/pidev/quick-test.sh <base>..HEAD`. It tests what the job's whole branch changed: neuro
    `0809c451` added the range form. The app fills in `<base>` with the job's base commit, in the prompt and in the
    reviewer's allow rule. Tried on the laptop: 31 test files for a 5-file commit, 310 passing, in 3.3 s.
  - `testFile`: `node backend/scripts/run-tests.js <backend/…/x.test.js>`. This runs one file from the repo's root,
    with no `cd`. Tried with a plain test and with the one backend test that uses `process.cwd()`: the same results
    as from `backend/`. A reviewer's new test is uncommitted, so the range never picks it up; `testFile` runs it.
  - **Never `npm test --workspace=backend` from a job.** That's the full suite, which runs on pi-dev after a deploy.
    On the laptop it ran for hours without finishing.
  - Known old failures on the laptop: `saim-palette`, and `leaflet` can't be found from a worktree outside the main
    checkout. Review and recheck list a test that already fails on the base in the `Tests:` line, not as a finding.
    A reviewer can't check out the base commit, so it judges from the diff: neither the test nor anything it loads
    changed.
- `az repos pr`: no Azure DevOps PR has gone through yet (ND-615's leadpro-admin is on GitHub).
- The first NT internal note: `comment create --internal`, what it prints, and its read-back as internal.
- Hook waits longer than 90 s.
- The shell sandbox on Windows, for the reviewer (see "Later").
