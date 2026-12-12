# CLAUDE.md: ARIADNE (work-loop internally)

ARIADNE: Agentic Review, Implementation And Delivery, Nurtur Edition. Formerly the DevOps Work Loop: only what a person
sees says ARIADNE so far; the data folder, `.work-loop/`, the `/work-loop:<step>` skills, the `work-loop/<job>`
branches, the package name and the IPC channels keep the old name until their own job.

Runs a dev job (an ND ticket or a feature) as short headless Claude Code sessions (understand, plan, build,
independent review, fix, PR) and shows each job as one card on a board. Phase 1: Nick only, on his laptop.

The spec is in the vault: `Projects/DevOps Work Loop/DevOps Work Loop — Design.md` and
`Phase 1 handoff — engine, method and desktop app.md`. Read the handoff's "Already decided" list before changing course.

At session start, read `.claude/memory/mistakes.md`.

## Stack

TypeScript (ESM, strict), Node 24, Vitest. SQLite via `node:sqlite` (job state). Desktop app: Electron 45 (its Node
24 has `node:sqlite`) + React 19, bundled with esbuild.

## Commands

```
npm test           # vitest run
npm run typecheck  # tsc --noEmit
npm run app        # builds and starts the desktop app (tray; closing the window keeps it running)
npm run host       # the dev host, without a window: runs jobs, takes commands on stdin. Never with the app
npm run ctl -- <command>   # sends a command to the running app or host (`ctl -- quit` stops either)
```

## Layout

| Path | What |
|---|---|
| `src/core/job.ts` | The job model (plain data) and `waitsOnYou`, the one rule for "waits on you". Kinds: ticket, build, and investigate (a ticket whose repo Nick doesn't know yet: only understand runs, in a plain folder under `<data>/work/investigate/`, with no repo or worktree; it ends with `found.md` and the `repo-found` wait, `stop.md` as "not a code job", or a question) |
| `src/core/machine.ts` | The state machine: `transition(job, event, at)` returns the new job and the effects. Pure |
| `src/core/scheduler.ts` | Which queued jobs may start (3 slots by default) |
| `src/core/jira.ts` | The Jira writes a ticket job proposes, pure (the t2 rules): on claim, ND assigned to Nick and moved to In Progress, an internal note on each linked NT; on the PR, ND to To Peer Review with the link as the transition's comment; on merge, the NT notes, then ND to Done. Every NT written to gets Worked on by Labs. A gap only Nick can fill is in `[...]`, and `hasGap` keeps it unapprovable |
| `src/core/upnext.ts` | Up next's pick, pure: Nick's own ND tickets, then unassigned, then the rest of his Chapter's; within a tier by priority, a linked NT overdue an update, then ND's Rank. Skip hides for 24 hours, Not mine for good; a ticket a job is on is never suggested. Nick's own always come first; with none of his open, `pickNext` suggests one not assigned to him only once he has said yes (`othersAllowed`), and until then returns `othersWaiting` so Up next asks |
| `src/store/store.ts` | Job state in SQLite (`node:sqlite`): jobs as JSON, each job's worktree, every step run (pid, `apiKeySource`, the claude path and version, time, cost estimate), and every approval card with its answer; Up next's Skip and Not mine (`dismissals`) |
| `src/runner/runner.ts` | The session runner: feeds events to the machine, saves the job, carries out the effects. All I/O lives under `src/runner/`. New worktrees go under `<data>/work/jobs/` (`workRoot`); clones will go under `<data>/work/repos/`. Closing a job (Cancel, or understand's `stop.md`) stops its step and removes its worktrees; the record stays. At startup, a job left mid-step resumes on its own, or, in an `askOnStartup` repo, stops as "Interrupted" with its left-behind claude kept until Nick chooses |
| `src/runner/claude.ts` | One `claude -p` run: the claude found once at startup (`resolveClaude`: full path and version, used for every run and resume), the sign-in check, a clean environment, the arguments, the stream-json events. The prompt and the card's messages go in on stdin (`--input-format stream-json`); stdin closes once every message is replayed |
| `src/runner/verdict.ts` | The safety check on a step's prompt (`assessApprovals`, on in the app): a short `claude -p` on the login, with no tools, no settings, no MCP and no saved session, reads the command, the step's folder, its `description`, its last tool calls (`onTool`) and the folder's uncommitted changes, and answers VERDICT (SAFE_LOCAL, SAFE, DENY or ASK), WHY, and a plain QUESTION and YES for the card. It runs before any card shows; the step waits for it, up to 60 s |
| `src/runner/asking.ts` | Nick's rule for cards (12 Dec 2026). `whyAsk` gives the reason, in his words, that a prompt must reach him whatever the check says: it is on the never-trust list, it leaves the step's folder (another path, `..`, `~`, the network, installs, machine settings), it runs another shell, or it deletes a path the app can't read; null when only the check can decide. A test holds every `NEVER_TRUST` rule to a reason. `checkReason` words the check's verdict for the card |
| `src/runner/approvals.ts`, `hook/permission-request.mjs` | Permission prompts: the hook posts to the app on localhost and waits for the answer. The runner decides each first (`decide`): one of the repo's own commands with variables set before it (`isRepoCommandWithEnv`) runs with no card and no check; with no reason from `whyAsk` and a SAFE_LOCAL verdict it is allowed with no card and logged as `ran without asking, because <why>`; anything else is a card (`cardFor`: the whole command and the step's `description`, plus the reason and the verdict). The card is a yes/no question with what Yes and No do, why it's asking, and the command and the check's reasoning under Details (`WaitPanel`). `tallyApprovals` counts a job's cards and what ran without asking, for `ctl approvals <job>`. A plain ticket read (`twg jira workitem get <KEY>`, `twg jira workitem comment query --issue-id <KEY>` or `twg help`, with flags only and nothing joined to it) is allowed at once by `isTicketRead`, because ask beats allow and every twg command asks |
| `src/runner/worktree.ts`, `handover.ts` | A worktree per job, and a `<job>-review` worktree for the reviewer (thrown away once its review finishes), each set up with the repo's `setup` command; removed only through `safe-remove.js --worktree` (`test/runner/removal.test.ts`); the handover files in `.work-loop/` (excluded through `info/exclude`) |
| `method/` | The method plugin (`work-loop`), loaded into every step with `--plugin-dir`: one skill per step in `skills/<step>/SKILL.md`. Its contract with the app is in `method/README.md` and `test/method/` |
| `src/runner/prompts.ts` | A step's prompt: `/work-loop:<step>`, then the job's context (request, ticket, base commit, the repo's commands, any answer). Checks init shows the method loaded |
| `src/runner/permissions.ts` | Each step's rules, written into that run's `--settings`: every step may read; plan, build and fix may run any command; understand may only read (it reads customer-written NT text, the way injected instructions come in), so any other command raises a card; an investigation's understand may also read the repos in repos.json (Read rules, never `--add-dir`, and Edit denied there); every step may fetch the sites linked in the job's request (each host and its `www` twin, `linkRules`), and any other site asks; the never-trust list (with `twg *`, installs, fetches and machine settings) always asks and always shows a card; deletes and resets (`CHECKED`) ask so the safety check sees them, and run with no card when it calls them safe and local; reviewers can't reach the job's worktree and may run only the repo's commands; in a `protectTrunk` repo, `trunkGuard` denies PR merges and approvals, policy bypasses and trunk pushes |
| `src/runner/repos.ts` | Per-repo settings in `<data>/repos.json`: `trunk`, `setup` (run in every new worktree, e.g. `npm ci`), and `commands` (`test`, `testFile`, `lint`, `typecheck`, `build`; `<base>` is the job's base commit); a job starts from a fresh fetch of the trunk. The guardrails `protectTrunk` and `askOnStartup`: a business repo has both, a personal one neither, a missing field counts as on (`guardrailsOf`); adding a repo asks `REPO_KIND_QUESTION`. `products`: the Nurtur Products a repo serves, learnt as Nick picks repos (`rememberProduct`), so a ticket job finds its repo (`reposForProduct`). `cloneRepo` clones an https or ssh URL into `<data>/work/repos/<name>` (`workRoot`), or into a folder Nick chooses, with `-c core.longpaths=true` (Windows' 260-character limit) and Nick's own git credentials, and adds the entry; `registerRepo` adds a checkout he already has; an entry is never replaced |
| `src/runner/pr.ts` | open-pr and check-pr on GitHub (`gh`) or Azure DevOps (`az`), chosen from the origin URL. The title (under 70) and body come from `.work-loop/`: `summary.md`, `done-when.md`, and `findings.md`'s headings and `Tests:` line |
| `src/runner/jira.ts` | The Jira writes and the read that drafts them, through twg's own commands (twg 1.5.0 has no `api`): `user get`, `jira workitem get <KEY> --fields`, `update --id` (assignee, `--fields-json`), `transition --id` (with no `--transition-id` it only lists), `comment create --issue-id <KEY> --internal --body-file`, `comment query --issue-id <KEY>`. Writes go one at a time, in order, each only once Nick approves it on the card (`job.jiraWrites`, `nextJiraWrite`), and each is read back: a status, an assignee and Worked on by Labs must read back as set; an internal note goes in with `--internal`, never a visibility role, and must read back `jsdPublic: false`. twg can't make a comment internal afterwards, so a public one fails the write loudly for Nick to fix in Jira. `ticketProduct`: a ticket's Nurtur Product (an ND's from its first linked NT that names one) |
| `src/runner/twg.ts`, `src/runner/upnext.ts` | Jira through Atlassian's `twg` CLI, run by the app itself (Nick's decision, 12 Dec): it keeps its own login, so the app holds no Jira credentials. Reads name their fields, never `description`. Up next reads each tier's JQL (`DEFAULT_QUEUES`, or `<data>/upnext.json`), every tier limited to Squad BAU and Chapter C (DevOps) (`SCOPE`; Squad by its field name), holds the result, and reads again on Refresh, every 30 minutes, or once nothing is left (an ask isn't nothing). Once none of Nick's own is left it asks (`askOthers`, the window's Yes or `ctl upnext others`, both `allowOthers`) before suggesting anyone else's; the yes is held in memory only, and the first pick or read that finds one of his clears it, so it asks again next time. It reads the shown ticket's product once and offers the one repo that serves it |
| `src/runner/processes.ts` | Killing a step's process tree; finding one a crash left behind |
| `src/app/main.ts` | The desktop app's main process: owns the one `Runner`, the tray, notifications when a card starts waiting, and the window's calls (`src/app/api.ts`, through `preload.ts`). Open session in terminal (`src/app/terminal.ts`: a `wt.exe` tab running the app's own claude with `--resume`), Open folder in VS Code (`code -n`), Cancel. A ticket job's repo comes from the box, the ticket's product, or Nick, never a default. Add a repo clones one (or adds one already cloned) and opens it once in a `wt.exe` tab (`trustTabArgs`) for Claude Code's folder trust; the app never writes `~/.claude.json`. Up next's "Not sure: investigate first" starts an investigation; its repo-found card starts the ticket there as a new job (`investigateStart`) and closes the investigation |
| `src/app/about.ts`, `src/app/renderer/About.tsx` | The visible name and the About screen. `about.ts` is pure: `APP_NAME` (`ARIADNE`, used by the window title, error box, header and tray), `ABOUT` (the title line, one line per part, the Theseus story), `trayTooltip`, `trayMenu` (Open, About, Quit) and `claudeLine` (also on the job screen). About opens from the header's About button or the tray's About ARIADNE (`showAbout`, sent once the window has loaded, as `showJob` is), and shows `app.getVersion()` and the app's claude through the `about()` call. `productName` is ARIADNE, so `main.ts` pins Electron's userData (and the single-instance lock in it) to `%APPDATA%\work-loop` before taking the lock (`test/app/userdata.test.ts`) |
| `src/app/board.ts`, `src/app/request.ts` | Pure: the board, Waiting on you and a job's steps from the jobs (waits only through `waitsOnYou`); the one box (ticket key → ticket job; repo picked or named, by `repos.json` `name` or folder name) |
| `src/app/renderer/` | The window (React): `Board.tsx` (box, Waiting on you, columns), `JobScreen.tsx` (steps, waits, message box, handover files, findings), `WaitPanel.tsx` (answers one wait), `UpNextColumn.tsx` (the first column: one suggestion, Start / Skip / Not mine; or, once none of Nick's is left, "None of yours left" with Yes, suggest them). `scripts/build-app.mjs` bundles it all into `dist/app` |
| `src/control.ts`, `src/host.ts`, `src/ctl.ts` | The text commands both the app and the dev host take (among them `cancel <job>`, `approvals <job>` and `upnext [refresh | skip <KEY> | not-mine <KEY> | others]`), the host itself, and the command sender. Dev only: `hold <job> <step>` and `release <job>`, never in the window |
| `test/core/`, `test/store/`, `test/runner/`, `test/method/`, `test/app/` | Unit tests; the runner end to end against a scratch repo with `fake-claude.mjs`; the method plugin's contract; the app's board and box |

## Rules that are easy to break

- **Nick's subscription only.** Steps run the unmodified `claude` command headless (`claude -p`) under Nick's login.
  Never the Agent SDK, never `ANTHROPIC_API_KEY` in the app's environment, never `--bare`. The app never sees a token.
- **Check every Claude Code flag against the current docs** (code.claude.com: headless, cli-reference, hooks, mcp). Not from memory.
- **The machine is pure.** No I/O, no clock in `src/core/machine.ts`; callers pass `at`. Every new move gets a test.
- **One rule for waiting.** Anything that shows "waits on you" calls `waitsOnYou(job)`. Never derive it elsewhere.
- **A worktree is removed only through `~/.claude/hooks/safe-remove.js --worktree`.** Never `rm -rf`, `git clean` or
  `git worktree remove`: setup leaves links in `node_modules`, and deleting through one has deleted NEURO's main checkout.
- **No secrets or ticket content in the repo or logs.** Ticket content lives in the job's worktree, which is git-ignored.
- **Jira is never written without an approval card in that job.** Approval never carries over.
- **Name a job by its request as well as its id** when writing to Nick (messages, HANDOFF.md, docs): "job-330a44
  (read nd-905, find the problem and fix it)". The app shows the id small on each card, but Nick knows jobs by their
  request.
- Commit on a working branch. Push only when Nick says. No Co-Authored-By lines.

After every slice, update this file's Layout table.
