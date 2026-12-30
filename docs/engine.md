# ARIADNE's engine as a library

Phase 3 runs ARIADNE's engine inside NEURO on pi-dev as well as in the desktop app. The engine is everything that runs a
job: the job model, the state machine, the scheduler, worktrees, the `claude -p` steps, handovers and projects
(`src/core`, `src/store`, `src/runner`). It has no Electron and no window in it. A **host** runs it and supplies the
**ports**: where data lives, the claude command, the repo list, how approvals and questions reach Nick, and
notifications. The desktop app is one host (`src/app/main.ts`), the dev host another (`src/host.ts`), NEURO the next.

- Entry: `src/engine/index.ts`. A test walks its import graph (`test/engine/graph.test.ts`): no `electron`, no `react`,
  no file under `src/app/`, nothing but `node:` built-ins.
- Two release packages, built by `npm run engine:build` into `release/` (git-ignored; NEURO checks in their tarballs):
  - `release/ariadne-engine`: `dist/engine.mjs` (ESM), `dist/engine.cjs` (CommonJS, for NEURO's backend), `types/`,
    and the files the engine runs beside its code: `method/`, `hook/permission-request.mjs`, `scripts/safe-remove/`.
    No dependencies at all. Node 22.13 or later (`node:sqlite` without a flag).
  - `release/ariadne-screens`: the board's screens (`dist/screens.mjs`), `types/` and `styles.css`. `react` and
    `react-dom` are peer dependencies (`>=18`), imported, never bundled.

## Two ways to host it

**`createEngine(ports)`**, for a host like NEURO. It makes the store (`<data>/jobs.sqlite`), the `Runner` with the
ports, and `Projects` (keep going looks again on every job change, adds nothing while a restart holds the queue and looks again when the hold ends), using the engine's own method, hook and safe-remove
(found beside its code by `engineAssets()`, `src/engine/assets.ts`). Nothing runs until `start()`.

```js
const { createEngine, hostRepos } = require('ariadne-engine');

const engine = createEngine({
  dataDir: '/srv/neuro/ariadne',                     // outside any folder with a CLAUDE.md
  claude: { file: '/usr/local/bin/claude', args: [] },
  repos: hostRepos(() => neuroRepoRegistry()),       // { '<path>': { name, trunk, setup, commands, ... } }
  notify: (jobId, text) => activityLog(jobId, text),
  onWait: (job, wait) => pushToNick(job, wait),       // a question, an approval card, or another gate
  approver: (ask) => neuroTrust(ask),                // optional: allow, ask, deny or pass
});
await engine.start();
await engine.add({ id: 'job-1a2b3c', request: 'Add a greeting', kind: 'build', repoPath: '/srv/repos/scratch' });
// Later, Nick's answers:
engine.answer('job-1a2b3c', 'greet.txt');           // a question
engine.approve(approvalId, true);                   // an approval card
engine.runner.dispatch('job-1a2b3c', { type: 'PlanApproved' }); // any other gate: a JobEvent
```

**The parts themselves**, as the desktop app does: it imports `Runner`, `Store`, `Projects` and `reposJson` from the
same entry and passes the same ports as `RunnerOptions`, because it draws its own window around each part (its keep
going redraws, its paths in the checkout).

`test/engine/test-host.cjs` is a complete small host (CommonJS, plain node, ports only), run against the built package
by `test/engine/release.test.ts`.

## The ports

Every `RunnerOptions` field is a port (`src/runner/runner.ts`). `createEngine` takes them all, except the parts it
supplies itself, and adds `onWait` and `assets`.

### Where data lives

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `dataDir` | `string` | Always: `jobs.sqlite` (with `createEngine`), each step's settings in `settings/`, worktrees in `work/jobs/<job>` (and `<job>-review`), investigations and planning jobs in `work/investigate/` and `work/plan/`, projects in `projects/`, deploy logs in `deploys/`. Keep it outside any folder with a CLAUDE.md. | `%LOCALAPPDATA%\work-loop` |
| `store` | `Store` | Every read and save of a job, run and approval. `createEngine` makes it at `<data>/jobs.sqlite`. | `new Store(<data>/jobs.sqlite)` |

### The claude command

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `claude` | `ClaudeCommand \| null \| () => ClaudeCommand \| null` | Every step and resume, the sign-in check before each step, and the safety check on a card. Null (not installed): the step stops held on claude. | `resolveClaude`, found once, looked for again while missing |
| `env` | `NodeJS.ProcessEnv` | Each step's environment, read each time (`childEnv` takes `ANTHROPIC_API_KEY` and the like out: steps run on the subscription login only). | `process.env` |
| `nodePath` | `string` | The node that runs the approvals hook and safe-remove. | A real node found with `where.exe` (in Electron, `process.execPath` is the app); an installed copy, its own `ARIADNE.exe` |
| `nodeEnv` | `Record<string, string>` | Variables `nodePath` needs to run as node, given to the hook's command (as `NAME=value` before it, with the hook's `shell: "bash"`: Git Bash on Windows) and to safe-remove, never to claude, a step or a repo's setup. Upper-case names, plain values. Without it the hook's command is as before. | None from a checkout; an installed copy, `{ ELECTRON_RUN_AS_NODE: '1' }` (it needs no Node on the laptop) |
| `exec` | `Exec` | Every git, gh, twg and az call. | The real one (`src/runner/exec.ts`) |

### The repo list

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `repos` | `RepoSource` (`src/runner/ports.ts`): `list()` and `config(repoPath)` | Read fresh each time, never cached: a job added (its trunk), each step (its commands, `setup`, guardrails), startup (`askOnStartup`), a merged job's deploy (recipe, `deployAfterMerge`), the repos an investigation or a planning job may read, and keep going. | `reposJson(dataDir)`: `<data>/repos.json`, exactly as before. Default when no `repos` is given |

`hostRepos(entries)` makes one from the host's own list, keyed by path as repos.json is, with each entry's `RepoConfig`
(`name`, `trunk`, `setup`, `commands`, `protectTrunk`, `askOnStartup`, `deploy`, `deployAfterMerge`). Pass a function
to hand over the current list on every read. A host repo list is read only: the desktop's Add a repo, New repo… and
Up next's remembered products write repos.json, and stay the desktop's. A host with its own list adds a new repo to it
itself.

### How approvals and questions reach Nick

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `approver` | `Approver` (`src/runner/ports.ts`) | Before any card, about each prompt a step raises that `whyAsk` (`src/runner/asking.ts`) doesn't send to Nick whatever happens. Answers `allow` (runs with no card, logged as ran without asking, with why), `ask` (a card, whatever the safety check says), `deny` (refused with no card, logged) or `pass`/null (decided as with no approver). One that throws is `ask`. Never asked about the never-trust list (`twg`, `gh`, `az`, installs, fetches, machine settings), a path outside the step's folder, another shell, or a delete it can't read: those are always cards. | None |
| `onWait` (`createEngine`) | `(job, WaitNotice) => void` | Once per new thing a job waits on Nick for (`waitsOnYou`): `{ kind: 'question', text }`, `{ kind: 'approval', approval }`, or `{ kind: 'wait', wait }` for any other gate (the plan, the PR, a found repo, a new repo's remote, a phase). Called after the change is saved, so the host may answer from inside it. Not called for what already waited at start: read those from `engine.jobs()`. | Its own: `noticeWaits` in `onChange` (a desktop notification) |
| `assessApprovals` | `boolean` | A quick `claude -p` safety check on each prompt before its card; it may let a safe, local one through with no card. | On |
| `approvalTimeoutMs` | `number \| (() => number)` | How long a card waits before the step is paused as a question. A function is read fresh for every card shown and every step's settings written (the hook's own time limit follows it), so a change applies from the next card and the next step; a card also warns once, through `notify`, 5 minutes before it pauses (none when the wait is under 5 minutes). `createEngine`: 30 minutes by default. | 30 minutes, from Options' "Pause a step after a permission prompt waits" (`settings.json`, 5 to 120) |
| `extraRoute` | `ExtraRoute` | Any other route on the approval server's port (127.0.0.1, a free port). | The `ctl` control route |

The answers come back through the engine: `engine.answer(jobId, text)` (a question: `QuestionAnswered`),
`engine.approve(approvalId, allow)` (`Runner.answerApproval`), and `engine.runner.dispatch(jobId, event)` for every
other gate (`PlanApproved`, `PlanRejected`, `OpenPrApproved`, `FindingsDecision`, `JiraWriteApproved`, `Cancel`, ...:
`JobEvent` in `src/core/machine.ts`). Each returns null, or why it doesn't apply. `waitsOnYou(job)` is the one rule
for whether a job waits on Nick: anything that shows it calls that.

The cards themselves stay the engine's: each step's settings point Claude Code's PermissionRequest hook
(`hook/permission-request.mjs`, run on `nodePath`) at the approval server on 127.0.0.1, which holds the prompt until
it is answered or times out.

### Notifications and signs of life

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `notify` | `(jobId, text) => void` | A line of news on a job: a worktree removed, a message taken in, a read that failed, a merge given up. | The job screen's activity; a merge given up or refused also goes to the desktop |
| `onChange` | `(job) => void` | Every time a job is saved. | Redraws the window and tray, notifies new waits, reports to NEURO, keep going |
| `onJobEnded` | `(job) => void` | Once, as a job enters Done by any route (merged, closed, a phase added), after it is saved. A throw is ignored. | Raises the job's friction notes as feedback (`src/runner/feedback.ts`) |
| `onActivity` | `(jobId) => void` | A running step's sign of life (any stream event, a tool call, a usage reading). Often: debounce it. | Redraws What's happening |

### Sign-ins, restarts and new repos

| Port | Type | When the engine uses it | Desktop app |
|---|---|---|---|
| `signInProbe` | `(tool) => Promise<'missing' \| 'signed-out' \| 'ok'>` | After a failed Jira call (twg) or PR step on GitHub (gh): signed out holds the job on a sign-in card. Without it, those failures stay ordinary. claude is asked itself. | Setup's probe |
| `stepModels` | `() => ModelSettings` | Before every Claude run (new or resumed): the model and effort for each step (`src/core/models.ts`), passed as `--model` and `--effort`. A hard job's build and fix, and a step retried on Opus, run on Opus, high, whatever it says. One that throws stops the step with its why. Without it, `<data>/models.json` (`modelSettingsFile`), the defaults while there is none. | The default: Options' models.json |
| `jiraAccountHold` | `() => string \| null` | Each time a Jira write is approved: a why refuses the approval with it, so nothing reaches twg (a read the writes are drafted from still runs). Without it, nothing waits. `Runner.jiraAccountChanged()` makes the next draft read who twg is again. | Why twg's account isn't confirmed on Setup (`jiraHoldOf`), or null |
| `ticketProduct` | `(key) => Promise<string \| null>` | When a single-ticket triage ends with a code fix verdict (the `StartFromTriage` effect), to find the repo: exactly one repo in the repo list whose `products` names the result (case ignored) is certain, so the ticket job is added there with no card; none, several, null, a throw, no port, or a `jiraAccountHold` why (the port is not called then) means one `triage-repo` card asks which repo (`Runner.startTriageIn`). A triage marked `bulk` never asks it. | `ticketProduct(exec, key)`: one twg read |
| `ticketParts` | `(job) => TicketPart[]` | When Jira writes are drafted for a ticket job: the other parts of its ticket in its project (planned jobs of one project with the same ticket: planned id, newest job, state; `src/core/project.ts`). With any, the claim is drafted only while no other part has a job (the first part started claims) and the resolve only once every other part has merged (`partsPlan`); each part's PR moment is its own. Without it, or with none, every ticket job drafts its claim and resolve as before. | The job's project's other parts, from `Projects.views()` (`otherPartsOf`) |
| `restartApp` | `(checkout) => void` | A deploy recipe's last step, `restart-self`. Without it that step fails, saying so. | Relaunches the app from the checkout |
| `updatesByRelease` | `boolean` | An installed copy: a merged job whose recipe ends in `restart-self` is planned as no deploy and says it ships in the next release, so no card asks for a restart that can't happen. | Set by the installed app; off in a checkout |
| `runningCommit` | `string \| null` | When a restart-self deploy is planned or reaches its last step: a restart for this commit, or one it already contains (`git merge-base --is-ancestor` in the checkout), isn't needed, so the deploy ends done with no hold and no restart. Null or missing: every restart-self holds and restarts. | The checkout's HEAD at startup; null for an installed copy |
| `onHoldEnded` | `() => void` | A restart hold is released without a restart (Not now, a failed or needless deploy): anything that held back starting jobs looks again. `createEngine` calls it, then ticks its own keep going. | Keep going's `projects.tick()` |
| `onRepoReady` | `(repo) => void` | A new repo's remote is made and its repos.json entry added, before its job starts. | Opens it once in a terminal tab for Claude Code's folder trust |

### Timers and the rest

`slots` (jobs at once, 3 by default: a number, or a function read at each scheduling pass; the desktop app passes the `slots` in settings.json, 1 to 12, and runs 5 when it names none), `now` (the clock, for tests), `autoClearEveryMs` (done jobs clear after 7 days; hourly),
`prWatchEveryMs` (is each open PR merged; 3 minutes), `deployRecheckEveryMs` (is a checkout that stopped a deploy clear now; a minute), `prMergeEveryMs`, `prMergeRecheckMs`, `mergeWatchEveryMs`,
`mergeShaRetryMs` (reading a PR's merge state), `restartPollMs` (restart-self's wait, and `restartWhenIdle`'s, which the
desktop's Restart to install uses) and `deployTools` (a deploy's
`fetch`, `%APPDATA%` and clocks) keep their defaults unless a test changes them.

### The engine's own files

`hookScript`, `methodDir` and `safeRemove` are the engine's, not the host's: `createEngine` finds them beside its code
(`assets` overrides them only in tests). Every step loads the method plugin, every step's settings run the hook, and a
worktree is only ever removed through safe-remove. The desktop app and the dev host name their checkout's copies.

A job's size limits reach its steps through the same prompt path, with no port of their own (`src/runner/prompts.ts`). A job of a
bypass project (`Job.sizeBypass`, copied from the project's `bypassHandoff` by the host's launch) has build and fix told from
their first run that the files and lines limits do not apply to its work, any other limit (migration and schema paths, one
repo) still holding and the whole change to be built, never split; a job without it is told nothing new. The size measure and the
carry-on record after the build are unchanged. A build that ends with no change to the code and whose `summary.md` says it
stopped for the size limits is stopped with that reason (`SIZE_STOP_REASON`, read by `gatherCheck` as `StepCheck.sizeStop`)
instead of "no change to the code".

## What stays in the hosts

Not in the engine, and not in the package: the window and tray, the Setup screen (`src/runner/setup.ts`), Up next
(`src/runner/upnext.ts`), the report to NEURO and the phone's actions (`src/runner/destinations.ts`, `src/app/report.ts`,
`src/app/phone.ts`), `ctl` (`src/control.ts`), `ctl deploy` (`src/runner/deploy.ts`'s `deployer`), cloning and
adding repos (`src/runner/repos.ts`).

SAiM's reads are a host's too (29 Dec 2026): from the same destinations with `actions` on, `Reporter.readsNow` asks NEURO's
`POST /api/agents/ariadne/reads/collect` every 5 s, runs each read BY TOOL NAME (`src/runner/saimreads.ts`) and posts
`{ copyId, ok, text }` to `/reads/:id/result`. See "SAiM reads ARIADNE" in `docs/pilot.md`, section 10. A host that wants none
leaves out the Reporter's `reads` option.

## The screens

`release/ariadne-screens` exports the board's screens for NEURO's Agents page: `JobCard` (one job's card),
`WaitingOnYou`, `JobScreen`, `WaitPanel` (one wait and its answers) and `CardMerge`, with the pure helpers they are
drawn from (`boardOf`, `waitItems`, `stepsOf`, `displayTitle`, `waitsOnYou`, ...). They never read a global: the host
hands them its API through `ApiProvider`. The desktop window hands over its preload's. (A few components write their
calls as `window.workLoop.<call>(...)`, which older tests pin: they bind a local `window` from the provider with
`useHostWindow()` first, so even those never reach a global.)

```jsx
import { ApiProvider, WaitingOnYou, JobScreen, boardOf } from 'ariadne-screens';
import 'ariadne-screens/styles.css';

<ApiProvider api={neuroAriadneApi}>
  <WaitingOnYou waiting={boardOf(jobs, Date.now()).waiting} repos={repos} open={openJob} />
</ApiProvider>
```

The API is `WorkLoopApi` (`src/app/api.ts`). The screens call `answer`, `approve`, `details`, `tell`, `cancel`,
`mergeQuestion`, `openPr`, `openSession`, `openFolder`, `openDeployLog`, `investigateStart`, `setupInstall`,
`setupSignIn`, `setupCheck`, `setupConfirm`, `setupSwitch`, `pickFolder`, `addRepo` and `registerRepo` (answering an
`AddRepoResult`, whose `login` carries the steps when git has no saved login for the repo's remote) and, where the host
has it, the optional `openRepoTerminal` (a terminal tab in a repo's folder; without it the screens show no button); a
host answers what it can't do with why (a string), as the desktop does for a refused answer. A call with no provider throws
`NO_API`. `WaitingOnYou` takes an optional `accounts` (the desktop's changed sign-ins, `accountWaits`), and the Jira
write card reads `AccountHoldContext` (null, nothing waits, unless the host provides a why).

## NEURO's install: no registry, no token

The packages go into NEURO's own repo as tarballs, so pi-dev installs them from NEURO's checkout: no package registry,
no token, no git credentials and no access to ARIADNE's GitHub.

1. **Build the release** (on the laptop, in an ARIADNE checkout at the release's tag, e.g. `engine-v0.1.0`):

   ```
   npm ci
   npm run engine:build
   ```

   This writes `release/ariadne-engine` and `release/ariadne-screens` (git ignores `release/`: the built package that
   is checked in is the tarball in NEURO, next step, so nothing here goes stale between releases). A new release bumps
   `version` in package.json first and is tagged, so the tarball's version names the commit it came from.

2. **Pack them into NEURO** (the paths are your NEURO checkout's):

   ```
   npm pack ./release/ariadne-engine --pack-destination <neuro>/vendor
   npm pack ./release/ariadne-screens --pack-destination <neuro>/vendor
   ```

   Each gives one file, `ariadne-engine-<version>.tgz` and `ariadne-screens-<version>.tgz`. Both packages are
   `private`, so neither can be published to a registry by mistake.

3. **Depend on them by file** (in NEURO, on the laptop):

   ```
   cd <neuro>/backend  && npm install ../vendor/ariadne-engine-<version>.tgz
   cd <neuro>/frontend && npm install ../vendor/ariadne-screens-<version>.tgz
   ```

   package.json gets `"ariadne-engine": "file:../vendor/ariadne-engine-<version>.tgz"` and the lockfile its integrity
   hash. Commit the tarballs, package.json and the lockfile with the change that uses them.

4. **On pi-dev**, NEURO's own deploy pulls NEURO and runs `npm ci` as it does today. The two packages install from the
   tarballs in the checkout: npm fetches nothing for them (checked with `npm install --offline` and `npm ci --offline`
   in a scratch CommonJS project). The rest of NEURO's dependencies come from wherever they do now.

5. **Use it.** NEURO's backend is CommonJS: `require('ariadne-engine')` loads `dist/engine.cjs` (no top-level await in
   its graph). Its frontend imports `ariadne-screens` and `ariadne-screens/styles.css`.

On pi-dev the engine also needs what the desktop needs: Node 22.13 or later, git 2.38 or later, and the `claude` CLI
installed and signed in to the subscription as the user NEURO runs as (the engine never sees a token: it refuses a step
that runs on an API key). The data folder must sit outside any folder with a CLAUDE.md, and steps call back to the
approval server on 127.0.0.1.

When the NEURO job that adopts the package deploys to pi-dev, its after-deploy gate has known failures (PWA navigation,
forwarding re-arm, SAiM colours): compare its result against that list, so a new failure doesn't hide among them.
