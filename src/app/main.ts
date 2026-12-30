// The desktop app's main process. It owns the one Runner (as the dev host did), sits in the tray, and keeps running
// with its window closed, so jobs carry on. The window only draws the jobs and sends Nick's answers back.
// Run this or the dev host, never both: each owns the jobs.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow, Menu, Notification, Tray, app, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, safeStorage, shell } from 'electron';
import { costJobOf, costView, parsePeriod } from '../core/cost.js';
import { frictionView } from '../core/friction.js';
import type { GoalsView } from '../core/goals.js';
import { type Job, waitsOnYou } from '../core/job.js';
import { MERGE_FAILED, MERGE_GAVE_UP } from '../core/machine.js';
import { PAUSE_NUDGE_TEXT } from '../core/pause.js';
import { otherPartsOf, parseMove, skipKey } from '../core/project.js';
import { SAMPLE_MS, type Showing, type Span, attendedJobs, nextAttended } from '../core/time.js';
import { itemTitle, oneLine, ticketTitle } from '../core/title.js';
import { busyKeys, ticketRequest } from '../core/upnext.js';
import { type ControlExtras, control, controlRoute } from '../control.js';
import { Chat } from '../runner/chat.js';
import { type ClaudeCommand, checkModel, childEnv, resolveClaude } from '../runner/claude.js';
import { readModelSettings, saveModelSettings } from '../runner/models.js';
import { readBudgetSettings, readNovaAddress, saveNovaAddress, readPauseSettings, readSizeLimits, readThemeSetting, saveBudgetSettings, saveGoalsDir, saveSizeLimits, savePauseMinutes, saveThemeSetting, pauseTimeoutMs, slotsSetting } from '../runner/settings.js';
import { budgetDefaults } from '../core/budget.js';
import { confirmGoal, goalsDirOf, rankGoals } from '../runner/goals.js';
import { goalsPanelOf } from './goals.js';
import { triageRunsPanelOf } from './triageRunView.js';
import { parseTriageSearch } from '../core/triagerun.js';
import { TriageRuns } from '../runner/triagerun.js';
import { credentialReader } from '../runner/credentials.js';
import { deployLogOf, deployer, logsDir } from '../runner/deploy.js';
import { Reporter, copyIdOf, readDestinations, watchDestinations } from '../runner/destinations.js';
import { readCatalogue, runReadTool } from '../runner/saimreads.js';
import { NovaSync, agentViewFor } from '../runner/novasync.js';
import { exec } from '../runner/exec.js';
import { Feedback, screenshotsDir } from '../runner/feedback.js';
import { type ReviewItem, checkInput, sentLineOf } from '../core/feedback.js';
import { SHOWN_HANDOVER, readHandover } from '../runner/handover.js';
import { ticketProduct, ticketSummary } from '../runner/jira.js';
import { newRepoSpec } from '../runner/newrepo.js';
import { loginParts, problemText } from '../core/gitlogin.js';
import { type RepoCheckFailed, cloneRepo, isCheckFailed, knownRepos, registerRepo, rememberProduct, repoKey, repoList, repoMirrorRows, reposForProduct, setMirrors, tfsAddedLine, watchRepos } from '../runner/repos.js';
import { opensInBrowser } from '../core/tfs.js';
// The engine, through its one entry and its ports (docs/engine.md). The app is one host of it; NEURO is another.
import { Projects, Runner, Store, reposJson, watchProjects } from '../engine/index.js';
import { type ConfirmedAccounts, Setup } from '../runner/setup.js';
import { UpNext } from '../runner/upnext.js';
import { type FindOutcome, SavedSearches, TriageChoices, findByQuery, findForTriage, readByKeys } from '../runner/workitems.js';
import { parseDrafts, parseQuery } from '../core/workitem.js';
import { parseQueueMove } from '../runner/projects.js';
import type { StagedUpdate, UpdateView } from '../core/appupdate.js';
import { AppUpdater, readUpdateSource, restartToInstall as restartToInstallWith, updateLogFile } from '../runner/appupdate.js';
import { startInstallHelper } from './install-helper.js';
import { LoginItem } from '../runner/loginitem.js';
import type { UpgradeControl } from '../control.js';
import { TWG_NOT_CHECKED } from '../core/account.js';
import { TOOLS, type ToolName } from '../core/signin.js';
import { jiraHoldOf, opensOnSetup } from './setup.js';
import { APP_ID, APP_NAME, ICONS, PREVIOUS_APP_ID, overlayOf, trayIconFiles, trayMenu, trayTooltip, windowBackground } from './about.js';
import { TOAST_SHORTCUT, dropToastShortcut, registerAppId, removeAppId } from '../runner/appid.js';
import { windowActions } from './actions.js';
import { type AboutInfo, type AddRepoResult, type AppState, CHANNELS, type DashboardData, type FeedbackShot, type JobDetails, type StartResult } from './api.js';
import { MODEL_DEFAULTS, type ModelSettings } from '../core/models.js';
import { INVESTIGATE, TRIAGE, type WaitItem, modelTagsOf, waitItems, waitLabel } from './board.js';
import { briefsDir } from './briefs.js';
import { openingMode } from './box.js';
import { SMOKE_LIMIT_MS, SMOKE_TIMEOUT_LINE, isSmokeCheck, smokeLine, smokeVerdict } from './smoke.js';
import { localMidnight } from './dashboard.js';
import { type OptionsView, optionsRowsOf, todayCostOf } from './options.js';
import { applyAction } from './phone.js';
import { AppLife } from './quit.js';
import { currentWaits, reportOf } from './report.js';
import { DIRECT_SPAWN_OPTIONS, breakawayLauncher } from './restart.js';
import { STALL_CHECK_MS, StallWatch } from './stall.js';
import { NO_REPOS_YET, investigationFromBox, investigationOf, isTicketAsk, jobFromBox, newRepoJobOf, ticketOfBox, triageFromBox, withTicketTitle } from './request.js';
import { repoTabArgs, resumeTabArgs, trustTabArgs } from './terminal.js';

// productName (ARIADNE) would move Electron's userData folder, and the single-instance lock kept there, to
// %APPDATA%\ARIADNE: an older copy still running would then not block this one, and both would run the jobs. Keep it
// at work-loop until the internal rename moves it on purpose. It must be set before the lock.
app.setPath('userData', join(app.getPath('appData'), 'work-loop'));

// ARIADNE's own Windows identity (electron-builder.cjs's appId), before any window, tray or notification: without it
// Windows takes Electron's default, grouping ARIADNE on the taskbar with any other Electron app run from a checkout
// and heading its notifications "Electron".
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// The one claude every step, sign-in check and resume uses, found once: a resume must meet the same install. Without
// one the app starts anyway, so a new engineer reaches the Setup screen: claude's row says it isn't installed, a step
// stops saying so, and the claude is found once Setup's Install has put it on the Path.
let claude: ClaudeCommand | null = findClaude();

function findClaude(): ClaudeCommand | null {
  try {
    return resolveClaude(childEnv(process.env));
  } catch {
    return null;
  }
}

/** The claude the app runs, looked for again while there is none. */
function claudeNow(): ClaudeCommand | null {
  claude ??= findClaude();
  return claude;
}

const root = app.getAppPath();
// ARIADNE's icon files (npm run icons makes them from assets/ariadne.svg; build-app copies them here, and dist/app
// ships in the installer).
const iconsDir = join(root, 'dist', 'app', 'icons');
/** The window's and the taskbar button's icon file, from the app's own path. */
const windowIconPath = join(iconsDir, ICONS.ico);
/** Every notification's icon. */
const notifyIcon = join(iconsDir, ICONS.notify);
// Outside any folder with a CLAUDE.md: a step's session would load one from a parent folder of its worktree.
const dataDir = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');
mkdirSync(dataDir, { recursive: true });
/**
 * Quitting (quit.ts): every timer here is armed through it, so quit clears them all before the store closes, and once
 * quitting has begun a timer or handler that fires anyway does nothing. An uncaught error while quitting goes to the
 * relaunch log, never a dialog: Electron's box kept the old process alive and the relauncher gave up (13 Dec 2026).
 */
/** Started by the installer's smoke check (smoke.ts): the one place the flag is read. */
const smoke = isSmokeCheck(process.argv);
/**
 * Under --smoke-check an error is a line in the relaunch log, where the check reads it, then exit 1: dialog.showErrorBox
 * blocks the main process, so the check would see only a timeout with no cause.
 */
function smokeFailed(why: string): void {
  smokeExit(`smoke-check: FAIL ${why.replace(/\s+/g, ' ').trim()}`);
}
/** A failed smoke check's one way out: its line in the relaunch log, then exit 1. */
function smokeExit(line: string): void {
  relaunchLog(line);
  app.exit(1);
}
const life = new AppLife({ log: (line) => relaunchLog(line), showError: (title, text) => (smoke ? smokeFailed(`${title}: ${text}`) : dialog.showErrorBox(title, text)) });
process.on('uncaughtException', (err) => life.uncaught(err, 'uncaught exception'));
process.on('unhandledRejection', (reason) => life.uncaught(reason, 'unhandled rejection'));

/** One line in <data>/logs/relaunch.log, the file the relauncher writes the new app's start to. */
function relaunchLog(line: string): void {
  const logs = logsDir(dataDir);
  mkdirSync(logs, { recursive: true });
  appendFileSync(join(logs, 'relaunch.log'), `${line}\n`);
}

const store = new Store(join(dataDir, 'jobs.sqlite'));
const token = randomBytes(16).toString('hex');

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
const activity = new Map<string, { at: string; text: string }[]>();
/** What each job waited on when last seen, so a notification goes out only when something new needs Nick. */
const lastWaits = new Map<string, string[]>();
/**
 * An installed copy (the installer's, under %LOCALAPPDATA%\Programs\work-loop), not a checkout. It may have no Node on
 * the laptop, so it runs the approvals hook and safe-remove on its own exe as node (ELECTRON_RUN_AS_NODE=1, given only
 * to those, never to claude or a step), and it updates itself from GitHub releases. A checkout runs them on a real
 * node, as before, and updates with npm run update.
 */
const installed = app.isPackaged;
/** The node for the scripts the app runs: in Electron, process.execPath is the app itself, so a checkout finds node. */
const nodePath = installed ? process.execPath : findNode();
const nodeEnv: Record<string, string> | undefined = installed ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;

const runner: Runner = new Runner({
  store,
  dataDir,
  // The repo list port: repos.json in the data folder, read fresh each time, as it always was.
  repos: reposJson(dataDir),
  claude: () => claudeNow(),
  // A Jira call or a PR step that fails asks the tool whether it is signed in: signed out, the job gets the card.
  signInProbe: (tool) => setup.probe(tool),
  // No Jira write until twg's account is confirmed on Setup: approving one says why instead.
  jiraAccountHold: () => jiraHold(),
  // A single-ticket triage's code fix finds its repo from the ticket's product (one twg read; not while the hold above gives a why).
  ticketProduct: (key) => ticketProduct(exec, key),
  ticketParts: (job) => otherPartsOf(projects.views().projects, job, (id) => store.getJob(id)?.createdAt ?? null),
  // The engine's own assets in this checkout (as assetsIn(root) names them), written out: test/scripts pins safeRemove.
  hookScript: join(root, 'hook', 'permission-request.mjs'),
  methodDir: join(root, 'method'),
  safeRemove: join(root, 'scripts', 'safe-remove', 'safe-remove.cjs'),
  // Options' "Pause a step after a permission prompt waits" (settings.json), read fresh for every card and every step.
  approvalTimeoutMs: () => pauseTimeoutMs(dataDir),
  // Options' neighbour, by hand for now: "slots" in settings.json (1 to 12, default 5), read fresh at each scheduling pass.
  slots: () => slotsSetting(dataDir),
  assessApprovals: true,
  // In Electron, process.execPath is the app itself, not node: a checkout's hook needs a real node, an installed
  // copy's runs on the app's own exe as node.
  nodePath,
  ...(nodeEnv ? { nodeEnv } : {}),
  // restart-self, the last step of ARIADNE's own deploy recipe: it starts ARIADNE again from its checkout, so only a
  // copy run from a checkout has it. An installed copy updates from releases instead (Restart to install).
  ...(installed ? { updatesByRelease: true } : { restartApp: (checkout: string) => restartFrom(checkout) }),
  // The commit this copy started on: restart-self for it (or an older one) is done at once, with no restart.
  runningCommit: installed ? null : checkoutHead(root),
  // A restart held the queue and didn't happen: keep going looks again (it added nothing meanwhile).
  onHoldEnded: () => void projects.tick(),
  notify: (jobId, text) => noteActivity(jobId, text),
  // A job entered Done: its friction notes other than none are kept as one feedback item, held until Nick reviews it.
  onJobEnded: (job) => void feedback.raiseFriction(job).catch(() => undefined),
  onChange: (job) => {
    // A step killed by quit still ends: nothing to notify, redraw or start then.
    if (life.isQuitting) return;
    noticeWaits(job);
    changed();
    // A triage run's job moved: its row follows, and a finished one lets the run take its next ticket.
    triageRuns.jobChanged(job);
    // A step started or ended, a card came or was answered, a job moved: NEURO hears of it (debounced).
    reporter.changed();
    novaReport();
    // Keep going looks again whenever a job changes: one merged or ended may free a repo or offer the next.
    void projects.tick();
  },
  // A step's tool calls and events redraw What's happening; changed() sends at most one redraw per 100 ms.
  onActivity: () => changed(),
  extraRoute: controlRoute(token, (line, say, from, tier) => command(line, say, from, tier)),
  // A new repo's remote is made and it is in repos.json: open it once for folder trust before its job starts.
  onRepoReady: (repo) => trustTab(repo),
});
const upNext = new UpNext({
  exec,
  store,
  dataDir,
  // A ticket that is a project's planned job is not suggested either (`projects` is made below; this runs later).
  busyKeys: () => busyKeys(store.allJobs(), projects.views().projects),
  onChange: () => changed(),
  productOf: (key) => ticketProduct(exec, key),
  // A repos.json that doesn't parse (half-saved, or broken by hand) must not take the window's state down with it.
  reposFor: (product) => {
    try {
      return reposForProduct(dataDir, product);
    } catch {
      return [];
    }
  },
  signInProbe: (tool) => setup.probe(tool),
  // Up next reads Jira as twg: not until twg's account is confirmed.
  accountHold: () => jiraHold(),
});
/**
 * Feedback to Jira, from the header's form and from jobs' friction notes: sent through twg with no card (Nick's
 * decision; the one Jira write that passes none), kept in the store and retried while it can't be sent. A person's
 * form goes at once; an agent's friction note waits for Nick's review (Review friction notes) before it is sent.
 */
const feedback: Feedback = new Feedback({
  store,
  dataDir,
  copy: hostname(),
  version: app.getVersion(),
  exec,
  signInProbe: (tool) => setup.probe(tool),
  // Not until twg's account is confirmed on Setup, as every Jira write.
  accountHold: () => jiraHold(),
  onChange: () => changed(),
});
/**
 * Triage runs: a list of ticket keys worked oldest first as triage jobs, with a review list. Reads Jira only (workitem get and
 * comment query), never writes it, and adds no model call of its own: each job is the box's "Triage this ticket". A run
 * survives a restart (`resume()` after the runner starts). Approving a verdict reaches its job only through this, once no run goes.
 */
/** The Chapter and Current Tier choices My tickets and By filter offer, read from Jira once and kept (never listed in code). */
const triageChoices = new TriageChoices(exec);
const triageRuns: TriageRuns = new TriageRuns({
  store,
  add: (input) => runner.add(input),
  dispatch: (jobId, event) => runner.dispatch(jobId, event),
  exec,
  accountHold: () => jiraHold(),
  who: () => store.confirmedAccounts().find((a) => a.tool === 'twg')?.name.trim() || 'you',
  onChange: () => changed(),
});
/** Each tool's confirmed account, in the store: only its id, name, login and time (Setup's Yes). Never a token. */
const confirmedAccounts: ConfirmedAccounts = { list: () => store.confirmedAccounts(), confirm: (a) => store.confirmAccount(a) };
/** Why Up next and the Jira writes wait on twg's account, or null. */
function jiraHold(): string | null {
  return jiraHoldOf(setup.rows());
}
/** The hold as last seen: once it lifts, Up next reads if it was held, and the next Jira draft reads who twg is. */
let lastJiraHold: string | null = TWG_NOT_CHECKED;
function setupChanged(): void {
  // A Setup check still in flight as the app quits: its hold is no one's business now, and reading it reads the store.
  if (life.isQuitting) return;
  const hold = jiraHold();
  if (hold !== lastJiraHold && hold === null) {
    runner.jiraAccountChanged();
    if (upNext.heldOnAccount()) void upNext.refresh();
    if (savedSearches.heldOnAccount()) void savedSearches.refresh();
    void feedback.retry();
    // A triage run paused on the hold (a restart reaches its reading before Setup's first check) carries on.
    triageRuns.resume();
  }
  lastJiraHold = hold;
  changed();
}
/**
 * The Setup screen: whether claude, git, gh and twg are installed and signed in, their Install and Sign in tabs, and
 * the loop (startup, daily, every minute while a job is held on a tool). It only ever asks each tool: no token is read.
 */
const setup: Setup = new Setup({
  exec,
  // winget and twg's installer change the Path in the registry: the app takes the fresh one before each check, so its
  // own twg, gh and claude calls find a tool installed while it runs.
  setPath: (path) => (process.env.PATH = path),
  claude: () => claudeNow(),
  repos: () => {
    try {
      return knownRepos(dataDir);
    } catch {
      return [];
    }
  },
  openTab: (args) => openTab(args),
  notify: (text) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: `${APP_NAME} Setup`, body: text, icon: notifyIcon });
    n.on('click', () => showSetup());
    n.show();
  },
  held: () => runner.heldOn(),
  // Who each tool is signed in as, once the engineer says Yes: the one thing Setup keeps past a restart.
  accounts: confirmedAccounts,
  onSignedIn: (tool) => {
    if (life.isQuitting) return;
    // Every job held on the tool carries on by itself; Up next reads again if twg's sign-in was what stopped it.
    runner.signedIn(tool);
    if (tool === 'twg' && upNext.heldOnSignIn()) void upNext.refresh();
    // Feedback kept while twg was signed out goes now.
    if (tool === 'twg') void feedback.retry();
  },
  onChange: () => setupChanged(),
});
/** The window's repo list: the last one that parsed, while repos.json doesn't. */
const repos = repoList(dataDir);
/** Closes the repos.json watch. */
let unwatchRepos = (): void => {};
/** Closes the projects folder watch. */
let unwatchProjects = (): void => {};
/** Projects, and keep going: it only ever adds jobs, through the runner's add. */
const projects: Projects = new Projects({
  dataDir,
  store,
  add: (input) => runner.add(input),
  repos: () => repos().repos,
  onChange: () => {
    changed();
    reporter.changed();
  },
  // No queued job starts while a restart is pending or held: keep going adds none either, and looks again after.
  held: () => runner.restartHeld(),
  // A queued start taken off the queue (its job changed) is logged here as well as shown on its row.
  log: (line) => relaunchLog(line),
});
/**
 * Each project's kept Jira search, read as twg (never while its account isn't confirmed): its new matches are offered
 * on the project row. It only reads; a work item becomes a planned job only by Nick's Add.
 */
const savedSearches = new SavedSearches({
  exec,
  projects: () => projects.views().projects,
  onChange: () => changed(),
  accountHold: () => jiraHold(),
});
/**
 * The chat: a read-only conversation over a masked copy of ARIADNE's state (src/runner/chat.ts). It is given no way to
 * change anything, so it is made with nothing but reads: no runner, projects or Jira handle.
 */
const chat = new Chat({
  dataDir,
  store,
  claude: () => claudeNow(),
  exec,
  modelSettings: () => modelSettingsNow(),
  projects: () => projects.views(),
  jobFile: (job, name) => {
    const w = store.getWorkspace(job.id);
    return w ? readHandover(w.worktree, name) : null;
  },
  onChange: () => {
    if (!life.isQuitting) changed();
  },
});
/** Nick's answers, as the window's clicks make them: the IPC handlers and the phone both go through these. */
// Carry on anyway is recorded as the Jira account confirmed on Setup (its name), else "you".
const actions = windowActions({ runner, projects, who: () => store.confirmedAccounts().find((a) => a.tool === 'twg')?.name.trim() || 'you' });
/**
 * ARIADNE's state to NEURO (and any other destination in destinations.json), and the phone's actions back. The laptop
 * only calls out. With no destinations.json nothing is sent and nothing shows.
 */
const reporter = new Reporter({
  settings: () => readDestinations(dataDir),
  report: (copy) => {
    const jobs = store.allJobs();
    // The goals are read from their folder each time; a read that throws sends none, never a failed report.
    let goals: GoalsView | null = null;
    try {
      goals = projects.goalsView(jobs).view;
    } catch {
      goals = null;
    }
    return reportOf({ copy, jobs, runsOf: (id) => store.runsFor(id), projects: projects.views().projects, repos: repos().repos.map((r) => r.name), goals });
  },
  waiting: () => store.allJobs().some(waitsOnYou),
  apply: (action) =>
    applyAction(action, {
      waits: () => currentWaits(store.allJobs(), (id) => store.runsFor(id).length),
      jobs: () => store.allJobs(),
      actions,
      note: (jobId, text) => noteActivity(jobId, text),
    }),
  fetch,
  readCredential: credentialReader(exec),
  // SAiM's reads: a read tool taken by name, its line run as the `saim` place at tier read (core/reach.ts), answered masked and cut.
  reads: { catalogue: readCatalogue, run: (tool, args) => runReadTool(tool, args, (line) => command(line, undefined, 'saim', 'read')) },
  onStatus: () => changed(),
});
/**
 * Each job's stage changes, questions and finished runs' usage to NOVA's /api/dev-jobs, signed in as the engineer by a
 * browser sign-in (src/runner/novasync.ts). The token is kept only through Electron's safeStorage: with no encryption
 * available there is no sign-in at all. With no NOVA address in settings.json sync is off. The dev host has none.
 */
const nova = new NovaSync({
  dataDir,
  address: () => readNovaAddress(dataDir),
  vault: {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (data) => safeStorage.decryptString(data),
  },
  fetch,
  openBrowser: (url) => shell.openExternal(url),
  copyId: copyIdOf(hostname()),
  onChange: () => changed(),
});
/** What NOVA is told is worked out from the jobs as they stand, at most once a second (never per tool call). */
const novaRepos = reposJson(dataDir);
const novaReport = life.debounced(1000, () =>
  nova.report(store.allJobs(), (id) => store.runsFor(id), (job) => agentViewFor(job, novaRepos, (id) => store.intervalsFor(id))),
);
/** Closes the destinations.json watch. */
let unwatchDestinations = (): void => {};
/** Up next reads Jira at startup, on Refresh, when nothing is left, and every half hour. */
const UP_NEXT_EVERY_MS = 30 * 60_000;
/** Opening a project screen reads the kept searches again, unless they were read this recently. */
const SAVED_SEARCH_FRESH_MS = 60_000;
/**
 * An installed copy's own updates: a check at startup and every hour, through the engineer's own gh, from the update source
 * (<data>/update.json, else the default). None in a checkout, which never checks.
 */
const updater: AppUpdater | null = installed ? new AppUpdater({ exec, dataDir, version: app.getVersion(), onChange: () => changed() }) : null;
/** Start ARIADNE when I sign in to Windows: Windows' own Run value, an installed copy only. */
const loginItem: LoginItem | null = installed ? new LoginItem(exec, process.execPath) : null;
/** The switch as last read (reg query is a process, so the window's state reads this). */
let loginOn: boolean | null = null;
/** Restart to install has begun: it waits for running steps, then quits for the installer. */
const restartState = { restarting: false };
/** `ctl upgrade`: the same calls the window's About and banner make. */
const upgrade: UpgradeControl | undefined = updater
  ? { view: () => updater.view(), check: () => updater.check(), setSource: (t) => updater.setSource(t), restart: () => restartToInstall() }
  : undefined;
// `ctl deploy`: app code run here, not a step, so the step permission rules don't apply to it.
/** Add a repo for `ctl add-repo` and the MCP server: the window's own two calls, set once the IPC handlers are made (`handle`). */
let addRepoPort: ControlExtras['addRepo'] | null = null;
const command = control(runner, store, quit, upNext, projects, deployer({ exec, fetch, dataDir, appData: process.env.APPDATA }), setup, upgrade, {
  dataDir,
  exec,
  triageRuns,
  addRepo: (source, kind) => (addRepoPort ? addRepoPort(source, kind) : Promise.resolve('Add a repo is not ready yet: try again in a moment')),
});

/** The update's view: the updater's in an installed copy; in a checkout, `off`, with the source as it reads. */
function updateView(): UpdateView {
  if (updater) return updater.view();
  const s = readUpdateSource(dataDir);
  return { state: { kind: 'off' }, source: s.text, sourceError: s.error, checkedAt: null, current: app.getVersion() };
}

/**
 * Starts the install helper for a staged update (a hidden PowerShell, detached, so it outlives this process): it waits
 * for this process to exit, runs the installer silently as an update, and the installer starts the new ARIADNE. The
 * attempt is recorded first, so a start on the old version knows the install didn't happen. Resolves to why it
 * couldn't start, or null once it has: the caller then quits.
 */
function startInstaller(staged: StagedUpdate): Promise<string | null> {
  if (!updater) return Promise.resolve('only an installed copy installs updates');
  if (!existsSync(staged.file)) return Promise.resolve(`the downloaded installer ${staged.file} has gone: Check now downloads it again`);
  updater.recordAttempt(staged);
  mkdirSync(logsDir(dataDir), { recursive: true });
  return startInstallHelper({ pid: process.pid, installer: staged.file, log: updateLogFile(dataDir), appExe: process.execPath }, process.platform, process.env).then((why) => {
    if (why !== null) updater.forgetAttempt();
    return why;
  });
}

/**
 * Restart to install, and Try again after a failed install: src/runner/appupdate.ts's restartToInstall (the runner's
 * hold, so no step is running when the installer starts), given this app's pieces.
 */
function restartToInstall(): string | null {
  return restartToInstallWith({
    updater,
    hold: runner,
    startInstaller: (staged) => startInstaller(staged),
    quit: () => quit(),
    isQuitting: () => life.isQuitting,
    notify: (why) => {
      if (Notification.isSupported()) new Notification({ title: `${APP_NAME} couldn't install the update`, body: why, icon: notifyIcon }).show();
    },
    state: restartState,
  });
}

/** The checkout's HEAD commit as the app starts (what it runs), or null when it can't be read. */
function checkoutHead(checkout: string): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8', windowsHide: true }).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function findNode(): string {
  try {
    // Hidden: the app has no console, so where.exe would otherwise flash a console window of its own.
    return execFileSync('where.exe', ['node'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0]?.trim() || 'node';
  } catch {
    return 'node';
  }
}

/**
 * The job's activity for its screen: its own lines, and those noted under the planned job it was started from (a job
 * planned from NEURO has no job id until Nick starts it, so "added from NEURO" is noted under its project's key), by time.
 */
function activityOf(jobId: string): { at: string; text: string }[] {
  const own = activity.get(jobId) ?? [];
  const link = store.getJob(jobId)?.project;
  if (!link) return own;
  const planned = activity.get(skipKey(link.project, link.plannedId)) ?? [];
  return planned.length ? [...planned, ...own].sort((a, b) => a.at.localeCompare(b.at)) : own;
}

/** A line in the job's activity (the job screen's), from the runner or from an answer that came from the phone. */
function noteActivity(jobId: string, text: string): void {
  if (life.isQuitting) return;
  const log = activity.get(jobId) ?? [];
  log.push({ at: new Date().toISOString(), text });
  activity.set(jobId, log.slice(-100));
  // Merge when checks pass giving up, or a merge gh refused, isn't a wait, but Nick is told at once: he chose to merge.
  if ((text.includes(MERGE_GAVE_UP) || text.includes(MERGE_FAILED)) && Notification.isSupported()) {
    const job = store.getJob(jobId);
    const n = new Notification({ title: text.includes(MERGE_GAVE_UP) ? MERGE_GAVE_UP : "Couldn't merge the PR", body: job ? `${itemTitle(job)}: ${text}` : text, icon: notifyIcon });
    n.on('click', () => showJob(jobId));
    n.show();
  }
  // A card that has waited nearly as long as the pause: Nick is told once, and a click opens the job.
  if (text.includes(PAUSE_NUDGE_TEXT) && Notification.isSupported()) {
    const n = new Notification({ title: 'Permission prompt waiting', body: text, icon: notifyIcon });
    n.on('click', () => showJob(jobId));
    n.show();
  }
  // Some news changes no job (a worktree removed after a cancel), but the job screen still has to redraw.
  changed();
}

/** Opens a new repo once in a terminal tab, so Nick can accept Claude Code's folder trust. Not before claude is installed. */
function trustTab(repo: { name: string; path: string }): void {
  const found = claudeNow();
  if (found === null) return;
  const tab = spawn('wt.exe', trustTabArgs(found, repo.path, `Trust ${repo.name}`), { env: childEnv(process.env), detached: true, stdio: 'ignore' });
  tab.on('error', () => {});
  tab.unref();
}

/** A Windows Terminal tab for Setup's Install or Sign in: resolves once wt has started, or rejects with why not. */
function openTab(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tab = spawn('wt.exe', args, { env: childEnv(process.env), detached: true, stdio: 'ignore' });
    tab.once('error', (err) => reject(err));
    tab.once('spawn', () => {
      tab.unref();
      resolve();
    });
  });
}

/** A desktop notification when a job starts waiting on something new. Uses waitsOnYou, through waitItems. */
function noticeWaits(job: Job): void {
  const items = waitItems(job);
  const before = lastWaits.get(job.id) ?? [];
  lastWaits.set(job.id, items.map(waitKey));
  if (!waitsOnYou(job)) return;
  const fresh = items.find((i) => !before.includes(waitKey(i)));
  if (!fresh || !Notification.isSupported()) return;
  const n = new Notification({ title: waitLabel(fresh), body: itemTitle(job), icon: notifyIcon });
  n.on('click', () => showJob(job.id));
  n.show();
}

function waitKey(item: WaitItem): string {
  if (item.kind === 'approval') return `approval:${item.approval.id}`;
  if (item.kind === 'jira-write') return `jira:${item.write.id}:${item.write.state}`;
  // A failed try is news; Yes moving the card to "creating" is not.
  if (item.kind === 'create-remote') return `create-remote:${item.state === 'failed' ? 'failed' : 'asking'}`;
  if (item.kind === 'deploy') return `deploy:${item.repo ?? ''}:${item.deploy.state}`;
  if (item.kind === 'chain-stopped') return `chain-stopped:${item.repo}`;
  if (item.kind === 'mirror') return `mirror:${item.issue.remote}:${item.issue.kind}`;
  if (item.kind === 'approve-phase') return `approve-phase:${item.state === 'failed' ? 'failed' : 'asking'}`;
  if (item.kind === 'sign-in') return `sign-in:${item.hold.tool}`;
  // The same card after a step is news again; Carry on anyway into a different breach is too.
  if (item.kind === 'size-limit') return `size-limit:${item.after}:${item.breaches.map((b) => b.limit).join(',')}:${item.reason?.limit ?? ''}`;
  // A read card then a fix card is news each time; a refused paste is not.
  if (item.kind === 'data-request') return `data-request:${item.request}:${item.database}`;
  return item.kind;
}

/** Tells the window to redraw, and updates the tray: at most every 100 ms. Quit clears a pending one; none after. */
const redraw = life.debounced(100, () => {
  window?.webContents.send(CHANNELS.changed);
  updateTray();
});
function changed(): void {
  redraw();
}

const trayImages = new Map<boolean, Electron.NativeImage>();
/** The tray's image: ARIADNE's icon, or the same with an amber dot when something waits on Nick; 16 px and 32 px. */
function trayIcon(waiting: boolean): Electron.NativeImage {
  const made = trayImages.get(waiting);
  if (made) return made;
  const files = trayIconFiles(waiting);
  const image = nativeImage.createFromPath(join(iconsDir, files.x1));
  image.addRepresentation({ scaleFactor: 2, buffer: readFileSync(join(iconsDir, files.x2)) });
  trayImages.set(waiting, image);
  return image;
}

/** How many jobs wait on Nick: the one count the tray's dot and tooltip and the taskbar's overlay all show. */
function waitingCount(jobs: Job[]): number {
  return jobs.filter(waitsOnYou).length;
}

/**
 * What the window last said it is showing (the `showing` call), in memory only. The attended clock reads it every
 * `SAMPLE_MS`; the stretch of each job being attended is the last one written for it, extended while samples run on.
 */
let showing: Showing | null = null;
const attendedOpen = new Map<string, Span & { id: number }>();

/**
 * One sample of the attended clock (src/core/time.ts): the window in front, what it shows, and the machine's idle time
 * are gathered here, and `attendedJobs` decides. Each attended job's stretch is written as an interval that ends at
 * this sample, so a crash never leaves one open. Also the heartbeat the gap check reads at the next start.
 */
function sampleAttended(): void {
  const at = Date.now();
  runner.heartbeat();
  const w = window;
  const focused = w !== null && !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused();
  const jobs = store.allJobs().filter((j) => j.cleared === null);
  const now = attendedJobs({
    focused,
    showing,
    idleSeconds: powerMonitor.getSystemIdleTime(),
    jobIds: jobs.map((j) => j.id),
    waitingJobIds: jobs.flatMap((j) => (waitsOnYou(j) ? [j.id] : [])),
  });
  for (const id of [...attendedOpen.keys()]) if (!now.includes(id)) attendedOpen.delete(id);
  for (const jobId of now) {
    const job = jobs.find((j) => j.id === jobId);
    const r = nextAttended(attendedOpen.get(jobId) ?? null, { at, on: true }, SAMPLE_MS);
    if (r.span === null || job === undefined) continue;
    const end = new Date(at).toISOString();
    const open = attendedOpen.get(jobId);
    if (r.extend && open !== undefined) {
      store.closeInterval(open.id, end);
      attendedOpen.set(jobId, { ...r.span, id: open.id });
    } else {
      const id = store.addInterval({ jobId, step: job.step, stage: job.stage, clock: 'attended', start: new Date(r.span.start).toISOString(), end, kind: showing?.view ?? null, ref: null });
      attendedOpen.set(jobId, { ...r.span, id });
    }
  }
}

const overlayImages = new Map<string, Electron.NativeImage>();

/**
 * The taskbar button's overlay: the number of things waiting on Nick (ariadne-badge-<n>.png, 9+ from ten), or none at
 * zero. It belongs to the window, so a window made later is given it again by showWindow. It never shows, focuses or
 * flashes anything, and a window that is gone or hidden just holds it.
 */
function updateOverlay(waiting: number): void {
  if (process.platform !== 'win32' || !window || window.isDestroyed()) return;
  const overlay = overlayOf(waiting);
  if (!overlay) {
    window.setOverlayIcon(null, '');
    return;
  }
  let image = overlayImages.get(overlay.file);
  if (!image) {
    image = nativeImage.createFromPath(join(iconsDir, overlay.file));
    overlayImages.set(overlay.file, image);
  }
  window.setOverlayIcon(image, overlay.text);
}

function updateTray(): void {
  if (life.isQuitting) return;
  const jobs = store.allJobs();
  const running = jobs.filter((j) => j.running).length;
  const waiting = waitingCount(jobs);
  updateOverlay(waiting);
  if (!tray) return;
  tray.setImage(trayIcon(waiting > 0));
  tray.setToolTip(trayTooltip(running, waiting));
}

/**
 * A notification makes Electron write Start menu\Programs\Electron.lnk (ARIADNE's id, electron.exe's atom), and the taskbar
 * button turns into the atom soon after. It is removed once now and whenever it appears, when it is provably ARIADNE's own
 * (appid.ts's dropToastShortcut). A checkout only: an installed copy's exe is ARIADNE.exe.
 */
function watchToastShortcut(): void {
  const programs = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const drop = (): void => {
    dropToastShortcut(programs, process.execPath, APP_ID, {
      read: (path) => {
        try {
          const link = shell.readShortcutLink(path);
          return { target: link.target ?? '', appUserModelId: link.appUserModelId ?? '' };
        } catch {
          return null;
        }
      },
      remove: (path) => unlinkSync(path),
    });
  };
  drop();
  try {
    const dropSoon = life.debounced(500, drop);
    const watcher = watch(programs, (_event, name) => {
      if (name === TOAST_SHORTCUT) dropSoon();
    });
    watcher.on('error', () => undefined);
    watcher.unref();
  } catch {
    // Without the watch the shortcut is removed at each start only.
  }
}

/** The window's icon, from the app's own files (`root` is app.getAppPath(), never the working directory), made once. */
let windowIconImage: Electron.NativeImage | null = null;
function windowIcon(): Electron.NativeImage {
  if (windowIconImage) return windowIconImage;
  windowIconImage = nativeImage.createFromPath(windowIconPath);
  // An icon that doesn't load leaves Electron falling back to electron.exe's atom, silently: say so.
  if (windowIconImage.isEmpty()) relaunchLog(`the window icon didn't load from ${windowIconPath}: the taskbar will show Electron's`);
  return windowIconImage;
}

function showWindow(): BrowserWindow {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return window;
  }
  const w = new BrowserWindow({
    width: 1440,
    height: 940,
    title: APP_NAME,
    // The window's icon: ARIADNE's, not electron.exe's atom (a checkout runs electron.exe).
    icon: windowIcon(),
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    autoHideMenuBar: true,
    webPreferences: { preload: join(root, 'dist', 'app', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // The taskbar button's own identity, icon and name: the `icon` option above is only the window's, and the button for
  // an app id reads these too, so without them it can fall back to electron.exe's atom. No relaunchCommand or
  // relaunchDisplayName: Electron uses those only as a pair, and a pinned button must not relaunch from a checkout.
  if (process.platform === 'win32') {
    w.setAppDetails({ appId: APP_ID, appIconPath: windowIconPath, appIconIndex: 0 });
  }
  w.on('close', (e) => {
    if (life.isQuitting) return;
    e.preventDefault();
    w.hide();
  });
  w.on('closed', () => (window = null));
  // The window rereads its state (repos.json included) whenever it gets focus: the fallback for a missed watch event.
  // Every open PR's merge state is read again too (throttled), so a card shows a PR that has come to conflict.
  w.on('focus', () => {
    runner.readPrMerges();
    changed();
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  void w.loadFile(join(root, 'dist', 'app', 'index.html'));
  window = w;
  // The overlay belongs to the window: a restart (startup's updateTray ran before there was one) or a window made again
  // after a close would have none.
  updateOverlay(waitingCount(store.allJobs()));
  return w;
}

/** Shows the window, then tells it something: once it has loaded, if it is still loading (or was just made). */
function showAndSend(channel: string, ...args: unknown[]): void {
  const w = showWindow();
  const send = (): void => w.webContents.send(channel, ...args);
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
  else send();
}

function showJob(jobId: string): void {
  showAndSend(CHANNELS.showJob, jobId);
}

function showAbout(): void {
  showAndSend(CHANNELS.showAbout);
}

function showSetup(): void {
  showAndSend(CHANNELS.showSetup);
}

/** How often the smoke check looks at the window, and how long it gives the window to draw once Setup's rows are known. */
const SMOKE_POLL_MS = 500;
const SMOKE_DRAW_MS = 10_000;

/**
 * --smoke-check (the installer's smoke check, scripts/installer-smoke-lib.mjs): the check of an installed copy on a first
 * run. Returns what Setup's first check calls with the tools it lists and whether the window opens on Setup. Once the
 * window has drawn Setup's rows (or SMOKE_DRAW_MS after, drawn or not), it asks smokeVerdict, writes its one line to the
 * relaunch log and quits: 0 for ok, 1 (app.exit) after a failure. A watchdog writes the timeout line and exits 1 if Setup
 * is never reached. It reads state and writes that one line; it starts no job and sends nothing.
 */
function smokeWatch(): (tools: string[], setupOpens: boolean) => void {
  const began = Date.now();
  let seen: { tools: string[]; setupOpens: boolean; at: number } | null = null;
  let busy = false;
  let done = false;
  /** The one way out: the line, then a clean quit (exit 0) for ok, or app.exit(1) for a failure. */
  const finish = (line: string, ok: boolean): void => {
    done = true;
    if (ok) {
      relaunchLog(line);
      quit();
    } else smokeExit(line);
  };
  life.every(SMOKE_POLL_MS, () => {
    if (done || busy) return;
    if (Date.now() - began > SMOKE_LIMIT_MS) return finish(SMOKE_TIMEOUT_LINE, false);
    if (!seen || !window || window.webContents.isLoading()) return;
    const found = seen;
    busy = true;
    window.webContents
      .executeJavaScript("document.querySelectorAll('.setup-row').length")
      .then((count: unknown) => {
        const drawn = typeof count === 'number' ? count : 0;
        if (drawn === 0 && Date.now() - found.at < SMOKE_DRAW_MS) return;
        const list = repos();
        const verdict = smokeVerdict({
          tools: found.tools,
          repoCount: list.repos.length,
          reposError: list.error,
          setupOpens: found.setupOpens,
          boxMode: openingMode('new-job', list.repos.length, list.error),
          setupRows: drawn,
        });
        finish(smokeLine(verdict), verdict.ok);
      })
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
  });
  return (tools, setupOpens) => {
    seen = { tools, setupOpens, at: Date.now() };
  };
}

/**
 * Quits, and only quits: it never starts the installer, so quitting mid-step can't install anything. A staged update
 * installs at the next start, before any step starts or resumes. Only the first call does anything. Every timer is
 * cleared, then everything that can reach the store is stopped and the tray destroyed, and only then the store closes.
 * The one way out: the tray's Quit, `ctl quit` and restart-self all call this, and the process ends within the grace
 * period (quit.ts) whatever still holds it.
 */
function quit(): void {
  life.quit({
    stops: [
      { name: 'Up next', stop: () => upNext.stop() },
      { name: 'the updater', stop: () => updater?.stop() },
      { name: 'Setup', stop: () => setup.stop() },
      { name: 'the chat', stop: () => chat.stop() },
      { name: 'feedback', stop: () => feedback.stop() },
      { name: 'the reporter', stop: () => reporter.stop() },
      { name: 'NOVA sync', stop: () => nova.stop() },
      { name: 'the destinations watch', stop: () => unwatchDestinations() },
      { name: 'projects', stop: () => projects.stop() },
      { name: 'triage runs', stop: () => triageRuns.halt() },
      { name: 'the repos watch', stop: () => unwatchRepos() },
      { name: 'the projects watch', stop: () => unwatchProjects() },
      { name: 'the runner', stop: () => runner.stop() },
    ],
    destroyTray: () => {
      tray?.destroy();
      tray = null;
    },
    closeStore: () => store.close(),
    appQuit: () => app.quit(),
    // Still here QUIT_GRACE_MS after app.quit(): something holds the process (14 Dec 2026), so it is ended. app.exit()
    // skips the quit events and ends the helpers (the GPU process included) with the main process.
    forceExit: () => app.exit(0),
  });
}

/**
 * restart-self: starts scripts/relaunch.mjs on a real node, detached (so it outlives this process), then quits. The
 * script waits until this process has exited, so the new app doesn't lose the single-instance lock to this one, then
 * runs `npm run app` in the checkout (a build, then the app) on a console with no window, and stays running as the new
 * app's parent until it ends. Not Electron's app.relaunch(), which starts the same build again and can race the lock.
 * The build's and the app's output go to <data>/logs/relaunch.log.
 *
 * On Windows the relauncher is started through WMI (restart.ts), not as a detached child: a detached child stays in the
 * job object of the process that started it, and an app started by hand sits in one that kills everything in it when its
 * launcher exits, which killed the relauncher before it wrote a line (13 and 14 Dec 2026). Started directly only off
 * Windows, or when WMI fails (said in the relaunch log).
 */
function restartFrom(checkout: string): void {
  const logs = logsDir(dataDir);
  mkdirSync(logs, { recursive: true });
  const script = join(root, 'scripts', 'relaunch.mjs');
  const logFile = join(logs, 'relaunch.log');
  const failed = (why: string): void => {
    if (Notification.isSupported()) new Notification({ title: `${APP_NAME} couldn't restart itself`, body: why, icon: notifyIcon }).show();
  };
  const direct = (): void => {
    const child = spawn(nodePath, [script, String(process.pid), checkout, logFile], DIRECT_SPAWN_OPTIONS);
    child.once('error', (err) => failed(err.message));
    // Only once the relauncher is running does the app quit: without it, nothing would start the app again.
    child.once('spawn', () => {
      child.unref();
      quit();
    });
  };
  let launcher: ReturnType<typeof breakawayLauncher>;
  try {
    launcher = breakawayLauncher(process.platform, process.env, nodePath, script, process.pid, checkout, logFile);
  } catch (err) {
    failed(err instanceof Error ? err.message : String(err));
    return;
  }
  if (launcher === null) return direct();
  // Quits once the WMI call has made the relauncher (it exits 0 only then); if it can't, the direct start is the fallback.
  execFile(launcher.file, launcher.args, launcher.options, (err, _out, stderr) => {
    if (!err) return quit();
    try {
      relaunchLog(`${new Date().toISOString()}  starting the relauncher through WMI failed (${(String(stderr).trim() || err.message).replace(/\s+/g, ' ')}): starting it directly`);
    } catch {
      // The log is a record only: the restart goes on without it.
    }
    direct();
  });
}

/** Opens a folder in a new VS Code window. `code` is a .cmd, so it needs a shell; the folder is the app's own. */
function openFolderInCode(folder: string): void {
  spawn(`code -n "${folder}"`, { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** Opens the job's session in a Windows Terminal tab, on the app's own claude. Returns what it did. */
function openSession(jobId: string): string {
  const place = runner.sessionPlace(jobId);
  if (typeof place === 'string') return `The session can't be opened: ${place}.`;
  const found = claudeNow();
  if (found === null) return "The session can't be opened: claude isn't installed. Install it on the Setup screen.";
  const job = store.getJob(jobId);
  const title = job?.ticketKey ?? jobId;
  const tab = spawn('wt.exe', resumeTabArgs(found, place, title), { env: childEnv(process.env), detached: true, stdio: 'ignore' });
  tab.on('error', () => {});
  tab.unref();
  return `Opening the session in a Windows Terminal tab, in ${place.folder}, with ${found.file} --resume ${place.sessionId}`;
}

/** Opens the step's folder (or the job's worktree) in VS Code, without its session. */
function openFolder(jobId: string): string {
  const place = runner.sessionPlace(jobId);
  const folder = typeof place === 'string' ? runner.worktreeOf(jobId) : place.folder;
  if (!folder || !existsSync(folder)) return 'The job has no folder to open.';
  openFolderInCode(folder);
  return `Opened ${folder} in VS Code.`;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The claude the app runs, for the job screen and About; null while it isn't installed. */
function claudeInfo(): { file: string; version: string | null } | null {
  const found = claudeNow();
  return found === null ? null : { file: found.file, version: found.version ?? null };
}

/** Models claude has accepted at Save since the app started: none is asked twice. */
const acceptedModels = new Set<string>();

/** Options' rows: models.json, or the defaults with why it can't be read. */
function modelsView(): OptionsView {
  const read = readModelSettings(dataDir);
  const pause = readPauseSettings(dataDir);
  const saved = readBudgetSettings(dataDir);
  const budget = { saved: saved.budget, note: saved.note, defaults: budgetDefaults(store.allJobs(), store.allRuns()) };
  const sizes = readSizeLimits(dataDir);
  const sizeLimits = { projects: projects.views().projects.map((p) => p.name), saved: sizes.limits, notes: sizes.notes };
  const theme = readThemeSetting(dataDir);
  const novaOptions = { address: readNovaAddress(dataDir), state: nova.state() };
  return 'error' in read
    ? { rows: optionsRowsOf(null), error: read.error, pause, budget, sizeLimits, theme, nova: novaOptions }
    : { rows: optionsRowsOf(read), error: null, pause, budget, sizeLimits, theme, nova: novaOptions };
}

/** The settings the next step would run on: models.json, or the defaults when it doesn't read (as Options shows). */
function modelSettingsNow(): ModelSettings {
  const read = readModelSettings(dataDir);
  return 'error' in read ? MODEL_DEFAULTS : read;
}

/** The header's spend today, from runs ended since local midnight. */
function todayCost(): number {
  const midnight = new Date(localMidnight(Date.now())).toISOString();
  // Every run of each job that ran today: a resumed session's cost is a running total, taken apart by session.
  const jobs = [...new Set(store.runsEndedSince(midnight).map((r) => r.jobId))];
  return todayCostOf(jobs.flatMap((id) => store.runsFor(id)), midnight);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function handle(): void {
  ipcMain.handle(CHANNELS.state, (): AppState => {
    const list = repos();
    const jobs = store.allJobs();
    const banner = {
      runs: jobs.filter((j) => j.cleared === null && j.stage !== 'done').flatMap((j) => store.runsFor(j.id)),
      activity: runner.activity(),
      usage: runner.usage(),
      destinations: reporter.status(),
      nova: nova.state(),
    };
    const rows = setup.rows();
    const goalsNow = projects.goalsView(jobs);
    return {
      jobs,
      repos: list.repos,
      reposError: list.error,
      upNext: upNext.view(),
      projects: projects.views(),
      banner,
      setup: rows,
      jiraHold: jiraHoldOf(rows),
      savedSearches: savedSearches.view(),
      feedback: feedback.status().line,
      feedbackToReview: feedback.reviewList().length,
      update: updateView(),
      loginItem: loginOn,
      models: modelsView(),
      todayCostUsd: todayCost(),
      modelTags: modelTagsOf(jobs, store.latestModelRuns(), modelSettingsNow()),
      goals: goalsPanelOf(goalsNow.view, jobs, goalsNow.dir, join(dataDir, 'goals'), goalsNow.note),
      triageRuns: triageRunsPanelOf(store.triageRuns(), (id) => store.triageItems(id), jobs, (id) => store.runsFor(id), jiraHold()),
      startQueue: projects.queueView(),
    };
  });

  // The Triage runs screen. Start reads Jira (never writes it) and adds triage jobs; Stop ends the run and leaves a running job
  // alone; a review row's Approve, Correct and Skip never call a model (src/runner/triagerun.ts).
  ipcMain.handle(CHANNELS.triageRunStart, (_e, keys: unknown, maxTickets: unknown, maxSpend: unknown): string | null => {
    const said = triageRuns.start(text(keys), maxTickets, maxSpend);
    return 'refused' in said ? said.refused : null;
  });
  // My tickets and By filter: the choices and the list are twg reads (the hold first, so nothing is read while it is on); the run
  // started from a list is the same run, over the ticked keys only.
  ipcMain.handle(CHANNELS.triageRunChoices, () => triageChoices.get(jiraHold()));
  ipcMain.handle(CHANNELS.triageRunFind, (_e, search: unknown) => {
    const checked = parseTriageSearch(search);
    return typeof checked === 'string' ? { why: checked } : findForTriage(exec, checked, jiraHold());
  });
  ipcMain.handle(CHANNELS.triageRunStartKeys, (_e, keys: unknown, maxTickets: unknown, maxSpend: unknown): string | null => {
    const said = triageRuns.startKeys(keys, maxTickets, maxSpend);
    return 'refused' in said ? said.refused : null;
  });
  ipcMain.handle(CHANNELS.triageRunStop, (): string | null => triageRuns.stop());
  ipcMain.handle(CHANNELS.triageRunReview, (_e, runId: unknown, key: unknown, action: unknown, correction: unknown): string | null => {
    if (action === 'approve') return triageRuns.approve(text(runId), text(key));
    if (action === 'skip') return triageRuns.skip(text(runId), text(key));
    const c = correction !== null && typeof correction === 'object' ? (correction as Record<string, unknown>) : {};
    return action === 'correct' ? triageRuns.correct(text(runId), text(key), c.nextStep, c.verdict) : 'not a review action';
  });

  // The Goals screen. The only goals-folder file any of these writes is _index.md (`rankGoals`, `confirmGoal`); the folder
  // field writes settings.json only. A rank or a new folder also feeds keep going, so the projects are ticked again.
  const goalsDone = (why: string | null): string | null => {
    changed();
    if (why === null) void projects.tick();
    return why;
  };
  ipcMain.handle(CHANNELS.goalsRank, (_e, ids: unknown): string | null =>
    goalsDone(Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? rankGoals(goalsDirOf(dataDir).dir, ids as string[]) : 'not a list of goal ids'),
  );
  ipcMain.handle(CHANNELS.goalsConfirm, (_e, id: unknown): string | null => goalsDone(confirmGoal(goalsDirOf(dataDir).dir, text(id))));
  ipcMain.handle(CHANNELS.goalsSetDir, (_e, path: unknown): string | null => goalsDone(saveGoalsDir(dataDir, path)));

  // The chat: the saved conversation, Send (one reply at a time) and New chat.
  ipcMain.handle(CHANNELS.chatState, () => chat.view());
  ipcMain.handle(CHANNELS.chatSend, (_e, message: unknown): Promise<string | null> => chat.send(text(message)));
  ipcMain.handle(CHANNELS.chatNew, (): string | null => chat.newChat());

  // The Cost screen: figures worked out from the runs already stored (src/core/cost.ts); nothing asks a session.
  ipcMain.handle(CHANNELS.costView, (_e, period: unknown) => {
    const p = parsePeriod(text(period)) ?? '7d';
    const jobs = store.allJobs();
    const runs = store.allRuns();
    const now = Date.now();
    // The cost figures, and beside them the guardrail friction scorecard: both read what is already stored.
    return { ...costView(jobs.map(costJobOf), runs, p, now), friction: frictionView({ jobs, approvals: store.allApprovals(), runs, checks: store.safetyChecks() }, p, now) };
  });

  // Options' Save: every model that changed is asked of claude first; nothing is written on a refusal.
  ipcMain.handle(CHANNELS.saveModels, async (_e, settings: unknown): Promise<string | null> => {
    const found = claudeNow();
    if (found === null) return "claude isn't installed, so the models can't be checked: install it on the Setup screen.";
    const r = await saveModelSettings(dataDir, settings, (model) => checkModel(exec, found, childEnv(process.env), model, dataDir), acceptedModels);
    changed();
    return r.ok ? null : r.error;
  });

  // Options' pause setting: refused (and nothing written) outside 5 to 120 minutes. Returns why not, or null.
  ipcMain.handle(CHANNELS.savePause, (_e, minutes: unknown): string | null => {
    const why = savePauseMinutes(dataDir, minutes);
    changed();
    return why;
  });

  // Options' Theme: light, dark or system. Applied through nativeTheme only once saved; a refusal changes nothing.
  ipcMain.handle(CHANNELS.saveTheme, (_e, theme: unknown): string | null => {
    const why = saveThemeSetting(dataDir, theme);
    if (why === null) nativeTheme.themeSource = readThemeSetting(dataDir);
    changed();
    return why;
  });

  // Options' NOVA: the address (blank is sync off), the browser sign-in and sign-out. The window gets reasons and state, never the token.
  ipcMain.handle(CHANNELS.novaSaveAddress, (_e, address: unknown): string | null => {
    const why = saveNovaAddress(dataDir, address);
    changed();
    if (why === null) novaReport();
    return why;
  });
  ipcMain.handle(CHANNELS.novaSignIn, async (): Promise<string | null> => {
    const why = await nova.signIn();
    changed();
    return why;
  });
  ipcMain.handle(CHANNELS.novaSignOut, (): null => {
    nova.signOut();
    changed();
    return null;
  });

  // Options' Budgets: the global limits. Refused in one line (nothing written) for a value that isn't a limit; null removes them.
  ipcMain.handle(CHANNELS.saveBudget, (_e, budget: unknown): string | null => {
    const why = saveBudgetSettings(dataDir, budget);
    changed();
    return why;
  });

  // Options' Size limits: each project's own max files, lines and repos (null is no limit). Refused in one line (nothing
  // written) for a value that isn't a limit. A project with no file isn't shown, so its saved entry is kept as it was.
  ipcMain.handle(CHANNELS.saveSizeLimits, (_e, limits: unknown): string | null => {
    const shown = new Set(projects.views().projects.map((p) => p.name.trim().toLowerCase()));
    const kept = Object.fromEntries(Object.entries(readSizeLimits(dataDir).limits).filter(([name]) => !shown.has(name.trim().toLowerCase())));
    const why = saveSizeLimits(dataDir, typeof limits === 'object' && limits !== null && !Array.isArray(limits) ? { ...kept, ...limits } : limits);
    changed();
    return why;
  });

  // What the window shows, for the attended clock: the last value only, never stored.
  ipcMain.handle(CHANNELS.showing, (_e, view: unknown, jobId: unknown): void => {
    showing = typeof view === 'string' && view !== '' ? { view, jobId: typeof jobId === 'string' ? jobId : null } : null;
  });

  // The Feedback button: the window as it is now, before the form draws over it. Deleted once sent, or when the form
  // closes without it (any left by a crash go at the next start); only an id and a preview go back to the window.
  ipcMain.handle(CHANNELS.feedbackScreenshot, async (): Promise<FeedbackShot | null> => {
    if (!window) return null;
    try {
      const png = (await window.webContents.capturePage()).toPNG();
      const id = randomUUID();
      mkdirSync(screenshotsDir(dataDir), { recursive: true });
      writeFileSync(join(screenshotsDir(dataDir), `${id}.png`), png);
      return { id, preview: `data:image/png;base64,${png.toString('base64')}` };
    } catch {
      return null;
    }
  });
  ipcMain.handle(CHANNELS.dropFeedbackScreenshot, (_e, id: unknown): void => {
    if (typeof id === 'string') feedback.dropShot(id);
  });
  ipcMain.handle(CHANNELS.sendFeedback, async (_e, input: unknown): Promise<{ ok: boolean; text: string }> => {
    const checked = checkInput(input);
    if (typeof checked === 'string') return { ok: false, text: checked };
    const shot = checked.screenshotId === null ? null : join(screenshotsDir(dataDir), `${checked.screenshotId}.png`);
    try {
      const r = await feedback.submit({ ...checked, version: app.getVersion(), screenshot: shot !== null && existsSync(shot) ? shot : null });
      return { ok: !('kept' in r), text: sentLineOf(r) };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  });
  // Review friction notes: the list, then Nick's Send (approve, then the normal send) or Discard on one note by its id.
  ipcMain.handle(CHANNELS.feedbackReview, (): ReviewItem[] => feedback.reviewList());
  ipcMain.handle(CHANNELS.feedbackApprove, async (_e, id: unknown): Promise<{ ok: boolean; text: string }> => {
    if (typeof id !== 'number' || !Number.isInteger(id)) return { ok: false, text: 'no note was chosen' };
    try {
      const r = await feedback.approve(id);
      return 'refused' in r ? { ok: false, text: `Not sent: ${r.refused}` } : { ok: !('kept' in r), text: sentLineOf(r) };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(CHANNELS.feedbackDiscard, (_e, id: unknown): { ok: boolean; text: string } => {
    if (typeof id !== 'number' || !Number.isInteger(id)) return { ok: false, text: 'no note was chosen' };
    const r = feedback.discard(id);
    return 'refused' in r ? { ok: false, text: `Not discarded: ${r.refused}` } : { ok: true, text: 'Discarded' };
  });

  // ARIADNE's own updates (an installed copy's): Check now, Restart to install (or Try again), the update's log.
  ipcMain.handle(CHANNELS.updateCheck, async (): Promise<void> => {
    await updater?.check();
  });
  ipcMain.handle(CHANNELS.updateRestart, (): string | null => restartToInstall());
  ipcMain.handle(CHANNELS.openUpdateLog, async (): Promise<string | null> => {
    const log = updateLogFile(dataDir);
    if (!existsSync(log)) return 'There is no update log yet.';
    return (await shell.openPath(log)) || null;
  });
  // Setup's "Start ARIADNE when I sign in to Windows": Windows' own Run value, read back after each change.
  ipcMain.handle(CHANNELS.setLoginItem, async (_e, on: unknown): Promise<string | null> => {
    if (!loginItem) return 'Only an installed ARIADNE starts at sign-in.';
    const why = await loginItem.set(on === true);
    loginOn = await loginItem.get();
    changed();
    return why;
  });

  // Setup: a check again, an Install tab or the tool's own Sign in tab. Each tool keeps its own login.
  const toolOf = (v: unknown): ToolName | null => (TOOLS as readonly unknown[]).includes(v) ? (v as ToolName) : null;
  ipcMain.handle(CHANNELS.setupCheck, async (_e, tool: unknown): Promise<void> => {
    await setup.check(toolOf(tool) ?? undefined);
  });
  ipcMain.handle(CHANNELS.setupInstall, (_e, tool: unknown): Promise<string | null> | string => {
    const t = toolOf(tool);
    return t === null ? 'There is no such tool.' : setup.install(t);
  });
  ipcMain.handle(CHANNELS.setupSignIn, (_e, tool: unknown): Promise<string | null> | string => {
    const t = toolOf(tool);
    return t === null ? 'There is no such tool.' : setup.signIn(t);
  });
  // Yes to "Is this you?" (the Setup row, or Waiting on you's changed sign-in), and Switch account.
  ipcMain.handle(CHANNELS.setupConfirm, (_e, tool: unknown, id: unknown): string | null => {
    const t = toolOf(tool);
    return t === null ? 'There is no such tool.' : setup.confirm(t, text(id));
  });
  ipcMain.handle(CHANNELS.setupSwitch, (_e, tool: unknown): Promise<string | null> | string => {
    const t = toolOf(tool);
    return t === null ? 'There is no such tool.' : setup.switchAccount(t);
  });

  ipcMain.handle(CHANNELS.projectStart, (_e, name: unknown, plannedId: unknown, anyway: unknown) =>
    projects.start(text(name), text(plannedId), anyway === true),
  );
  ipcMain.handle(CHANNELS.projectSkip, (_e, name: unknown, plannedId: unknown) => projects.skip(text(name), text(plannedId)));
  // Queued starts (Start on a busy repo): Take it off the queue, and Up, Down or a drag. Neither starts anything.
  ipcMain.handle(CHANNELS.projectUnqueue, (_e, name: unknown, plannedId: unknown) => projects.unqueue(text(name), text(plannedId)));
  ipcMain.handle(CHANNELS.projectQueueMove, (_e, name: unknown, plannedId: unknown, to: unknown) => {
    const checked = parseQueueMove(to);
    return checked === null ? "That move wasn't understood." : projects.moveQueued(text(name), text(plannedId), checked);
  });
  // Keep going is turned on only by Nick: his switch in the window, or his tap on the phone (both through `actions`).
  ipcMain.handle(CHANNELS.projectKeepGoing, (_e, name: unknown, on: unknown) => actions.keepGoing(text(name), on === true));
  // A drag, Up or Down, or a rating change: saved to the file, never a start.
  ipcMain.handle(CHANNELS.projectMove, (_e, name: unknown, plannedId: unknown, move: unknown, confirmed: unknown) => {
    const checked = parseMove(move);
    return checked === null ? "That move wasn't understood." : projects.move(text(name), text(plannedId), checked, confirmed === true);
  });
  // Add a job (by hand, or ticked work items): saved to the file through the phase checks, never a start.
  ipcMain.handle(CHANNELS.projectAdd, (_e, name: unknown, phase: unknown, drafts: unknown): string | null => {
    const checked = parseDrafts(drafts);
    return checked === null ? "That job wasn't understood." : projects.add(text(name), text(phase), checked, undefined, true);
  });
  // From Jira: twg reads only (query and get), none while twg's account isn't confirmed.
  ipcMain.handle(CHANNELS.workItemsFind, (_e, query: unknown): Promise<FindOutcome> | FindOutcome => {
    const checked = parseQuery(query);
    return checked === null ? { why: "That search wasn't understood." } : findByQuery(exec, checked, jiraHold());
  });
  ipcMain.handle(CHANNELS.workItemsRead, (_e, keys: unknown) =>
    readByKeys(exec, Array.isArray(keys) ? keys.map((k) => text(k)) : [], jiraHold()),
  );
  ipcMain.handle(CHANNELS.projectSetSearch, (_e, name: unknown, search: unknown): string | null => {
    const s = search as { name?: unknown; jql?: unknown } | null;
    const said = projects.setSearch(text(name), s === null ? null : { name: text(s?.name), jql: text(s?.jql) });
    if (said === null && s !== null) void savedSearches.refresh();
    return said;
  });
  ipcMain.handle(CHANNELS.savedSearchesRefresh, () => savedSearches.refresh(SAVED_SEARCH_FRESH_MS));

  ipcMain.handle(CHANNELS.start, async (_e, box: unknown, repoPath: unknown, ticket: unknown, hard: unknown): Promise<StartResult> => {
    // The window's answer to "Is this work on ND-615?": the key for yes, null for no; left out, the text decides.
    const options = { ticket: ticket === null ? null : typeof ticket === 'string' && ticket ? ticket : undefined, hard: hard === true };
    if (repoPath === TRIAGE) {
      // One ND or NT key, judged to one verdict: no repo, no code, nothing sent. Hard and the ticket ask don't apply.
      const triage = triageFromBox(text(box));
      if (typeof triage === 'string') return triage;
      try {
        await runner.add(await withTicketTitle(triage, (k) => ticketSummary(exec, k)));
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    if (repoPath === INVESTIGATE) {
      // Not sure of the repo: an investigation, as Up next's, with the ticket's title when there is one. Hard doesn't apply.
      const found = investigationFromBox(text(box), { ticket: options.ticket });
      if (typeof found === 'string' || isTicketAsk(found)) return found;
      try {
        await runner.add(await withTicketTitle(found, (k) => ticketSummary(exec, k)));
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    let input = jobFromBox(text(box), knownRepos(dataDir), typeof repoPath === 'string' && repoPath ? repoPath : null, options);
    if (isTicketAsk(input)) return input;
    const key = ticketOfBox(text(box), options.ticket);
    if (typeof input === 'string' && !text(repoPath) && key !== null) {
      // A ticket job takes its repo from the ticket's product when exactly one repo serves it; else Nick picks.
      const product = await ticketProduct(exec, key).catch(() => null);
      const repos = product ? reposForProduct(dataDir, product) : [];
      if (repos.length === 1 && repos[0]) input = jobFromBox(text(box), knownRepos(dataDir), repos[0].path, options);
      else if (product) input = `${key} is about ${product}, and ${repos.length === 0 ? 'no repo serves it yet' : 'more than one repo serves it'}: pick the repo.`;
    }
    if (typeof input === 'string' || isTicketAsk(input)) return input;
    try {
      await runner.add(await withTicketTitle(input, (k) => ticketSummary(exec, k)));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });

  ipcMain.handle(CHANNELS.startNewRepo, async (_e, box: unknown, spec: unknown, hard: unknown): Promise<string | null> => {
    const input = newRepoJobOf(text(box));
    if (typeof input === 'string') return input;
    try {
      // Checked here as well as in the window: nothing is made from a spec the window didn't check.
      await runner.addNewRepo(hard === true ? { ...input, hard: true } : input, newRepoSpec(spec));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });

  ipcMain.handle(CHANNELS.createProject, (_e, name: unknown, goal: unknown, brief: unknown, note: unknown): Promise<string | null> =>
    projects.createAndPlan(text(name), text(goal), text(brief), text(note), isFile),
  );
  ipcMain.handle(CHANNELS.planNextPhase, (_e, project: unknown, brief: unknown, note: unknown): Promise<string | null> =>
    projects.planNext(text(project), text(brief), text(note), isFile),
  );
  ipcMain.handle(CHANNELS.pickBrief, async (): Promise<string | null> => {
    const start = briefsDir(app.getPath('documents'), existsSync);
    const options: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: 'All files', extensions: ['*'] },
      ],
      ...(start ? { defaultPath: start } : {}),
    };
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });

  ipcMain.handle(CHANNELS.upNextRefresh, () => upNext.refresh());
  ipcMain.handle(CHANNELS.upNextSkip, (_e, key: unknown) => upNext.skip(text(key)));
  ipcMain.handle(CHANNELS.upNextNotMine, (_e, key: unknown) => upNext.notMine(text(key)));
  ipcMain.handle(CHANNELS.upNextAllowOthers, () => upNext.allowOthers());
  ipcMain.handle(CHANNELS.upNextStart, async (_e, key: unknown, repoPath: unknown, remember: unknown): Promise<string | null> => {
    const ticket = upNext.find(text(key));
    if (!ticket) return 'That ticket is no longer in Up next: refresh it.';
    // A ticket job never falls back to a repo: the ticket's product names it, Nick picks it, or he investigates first.
    if (!text(repoPath)) return knownRepos(dataDir).length === 0 ? `${NO_REPOS_YET} Or investigate first.` : 'Pick the repo this ticket is about, or investigate first.';
    // The request doesn't start with the key, so the key is passed, not found in the text again.
    const titled = { title: ticketTitle(ticket.key, ticket.summary), summary: ticket.summary ? oneLine(ticket.summary) : null };
    if (text(repoPath) === INVESTIGATE) {
      try {
        await runner.add(investigationOf(ticketRequest(ticket), ticket.key, titled));
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    const input = jobFromBox(ticketRequest(ticket), knownRepos(dataDir), text(repoPath), { ticket: ticket.key, ...titled });
    // With the key passed, the box never asks; the check is for the type.
    if (typeof input === 'string') return input;
    if (isTicketAsk(input)) return input.ask;
    try {
      await runner.add(input);
      const product = upNext.productOf(ticket.key);
      if (remember === true && product) rememberProduct(dataDir, text(repoPath), product);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });

  const KIND_MISSING: AddRepoResult = { ok: false, text: 'Say whether it is a business repo or a personal one.' };

  /** Folders an Add a repo answer offered a terminal in, besides the repos in repos.json: the only others that open. */
  const offeredTerminals = new Set<string>();
  /** The answer for a repo that wasn't added: why, and for a login problem the steps and the folder a terminal opens in. */
  const notAdded = (failed: RepoCheckFailed): AddRepoResult => {
    const why = problemText(failed.check, failed.name);
    if (failed.check.kind !== 'login') return { ok: false, text: why };
    offeredTerminals.add(failed.path);
    const { url, remote, onUrl } = failed.check;
    return { ok: false, text: why, login: { path: failed.path, ...loginParts(url, remote, failed.name, onUrl ? 'url' : 'remote') } };
  };

  ipcMain.handle(CHANNELS.addRepo, (_e, url: unknown, kind: unknown, parent: unknown) => addByUrl(url, kind, parent));
  ipcMain.handle(CHANNELS.registerRepo, (_e, folder: unknown, kind: unknown) => addByFolder(folder, kind));
  // ctl's and the MCP server's add-repo: the same two calls, the answer's text only (a login problem's steps included).
  addRepoPort = async (source, kind) => {
    const r = 'url' in source ? await addByUrl(source.url, kind, undefined) : await addByFolder(source.folder, kind);
    return r.login ? `${r.text}\n${r.login.lead}\n${r.login.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : r.text;
  };

  async function addByUrl(url: unknown, kind: unknown, parent: unknown): Promise<AddRepoResult> {
    if (kind !== 'business' && kind !== 'personal') return KIND_MISSING;
    try {
      const repo = await cloneRepo(exec, dataDir, text(url).trim(), kind, text(parent) || undefined);
      if (isCheckFailed(repo)) return notAdded(repo);
      changed();
      trustTab(repo);
      const tfs = tfsAddedLine(repo);
      return {
        ok: true,
        text: `Cloned ${repo.name} into ${repo.path} as a ${kind} repo. A terminal tab has opened there: accept Claude Code's folder trust, then close it.${tfs ? ` ${tfs}` : ''}`,
      };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }

  async function addByFolder(folder: unknown, kind: unknown): Promise<AddRepoResult> {
    if (kind !== 'business' && kind !== 'personal') return KIND_MISSING;
    try {
      const repo = await registerRepo(exec, dataDir, text(folder), kind);
      if (isCheckFailed(repo)) return notAdded(repo);
      changed();
      trustTab(repo);
      const tfs = tfsAddedLine(repo);
      return {
        ok: true,
        text: `Added ${repo.name} (${repo.path}) as a ${kind} repo. A terminal tab has opened there: if Claude Code asks about folder trust, accept it, then close the tab.${tfs ? ` ${tfs}` : ''}`,
        ...(repo.otherRemotes ? { mirrorOffer: { path: repo.path, remotes: repo.otherRemotes } } : {}),
      };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }

  // A terminal where git can ask for a login: only in a repo of repos.json, or a folder an Add a repo answer offered.
  ipcMain.handle(CHANNELS.openRepoTerminal, (_e, path: unknown): string | null => {
    const folder = text(path).replace(/\\/g, '/');
    const known = knownRepos(dataDir).some((r) => repoKey(r.path) === repoKey(folder)) || [...offeredTerminals].some((o) => repoKey(o) === repoKey(folder));
    if (!known) return "That isn't a folder of a repo ARIADNE knows.";
    if (!existsSync(folder)) return `${folder} isn't there.`;
    const tab = spawn('wt.exe', repoTabArgs(folder, `Git login · ${folder.split('/').filter(Boolean).pop() ?? folder}`), { env: childEnv(process.env), detached: true, stdio: 'ignore' });
    tab.on('error', () => {});
    tab.unref();
    return null;
  });

  // Mirrors (docs/mirrors.md): each repo's list, and the one write, which touches only a repo's `mirrors` key.
  ipcMain.handle(CHANNELS.repoMirrors, () => repoMirrorRows(exec, dataDir));
  ipcMain.handle(CHANNELS.setRepoMirrors, async (_e, path: unknown, mirrors: unknown): Promise<string | null> => {
    if (!Array.isArray(mirrors) || mirrors.some((m) => typeof m !== 'string')) return 'mirrors must be a list of remote names';
    try {
      await setMirrors(exec, dataDir, text(path), mirrors as string[]);
      changed();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });

  ipcMain.handle(CHANNELS.pickFolder, async (): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory'] };
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  });

  ipcMain.handle(CHANNELS.investigateStart, async (_e, jobId: unknown, repoPath: unknown): Promise<string | null> => {
    const job = store.getJob(text(jobId));
    if (!job || job.kind !== 'investigate' || job.waiting?.kind !== 'repo-found') return 'That investigation is no longer waiting.';
    // The investigation's ticket and title carry over; its request doesn't start with the key, so the key is passed.
    const input = jobFromBox(job.request, knownRepos(dataDir), text(repoPath) || null, {
      ticket: job.ticketKey,
      title: job.title,
      summary: job.summary,
    });
    if (typeof input === 'string') return input;
    if (isTicketAsk(input)) return input.ask;
    try {
      await runner.add(input);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    const name = knownRepos(dataDir).find((r) => r.path === input.repoPath)?.name ?? input.repoPath;
    return runner.dispatch(job.id, { type: 'InvestigationHandedOn', jobId: input.id, repoName: name });
  });

  // A triage's code fix asked which repo: Start there adds the ticket job in the repo Nick picked (the runner holds every rule).
  ipcMain.handle(CHANNELS.triageStart, (_e, jobId: unknown, repoPath: unknown): Promise<string | null> => runner.startTriageIn(text(jobId), text(repoPath)));

  // The same calls the phone's answers make (actions.ts), so one path holds every rule.
  ipcMain.handle(CHANNELS.answer, (_e, jobId: unknown, answer: unknown): Promise<string | null> | string | null => actions.answer(text(jobId), answer));

  ipcMain.handle(CHANNELS.mergeQuestion, (_e, jobId: unknown, whenChecksPass: unknown): string => runner.mergeQuestion(text(jobId), whenChecksPass === true));

  // Restart now on a held restart: the window has asked once, naming each step it stops.
  ipcMain.handle(CHANNELS.restartNow, (_e, jobId: unknown): string | null => actions.restartNow(text(jobId)));

  ipcMain.handle(CHANNELS.approve, (_e, id: unknown, allow: unknown) => actions.approve(text(id), allow === true));

  ipcMain.handle(CHANNELS.tell, (_e, jobId: unknown, message: unknown) => runner.sendMessage(text(jobId), text(message)));

  ipcMain.handle(CHANNELS.details, (_e, jobId: unknown): JobDetails | null => {
    const id = text(jobId);
    if (!store.getJob(id)) return null;
    // The job screen asks for details when it opens and on every redraw: at an open PR, read whether it can still
    // merge. Throttled in the runner, so the read's own redraw doesn't read again.
    void runner.readJobPrMerges(id);
    const worktree = runner.worktreeOf(id);
    const handover = worktree
      ? SHOWN_HANDOVER.flatMap((file) => {
          const t = readHandover(worktree, file);
          return t === null ? [] : [{ file, text: t }];
        })
      : [];
    return {
      runs: store.runsFor(id),
      approvals: store.approvalsFor(id),
      handover,
      worktree,
      session: runner.sessionPlace(id),
      activity: activityOf(id),
      claude: claudeInfo(),
      friction: feedback.jobLine(id),
    };
  });

  ipcMain.handle(CHANNELS.dashboard, (_e, since: unknown): DashboardData => {
    const from = Number.isNaN(Date.parse(text(since))) ? new Date().toISOString() : new Date(text(since)).toISOString();
    return { runs: [...store.runsEndedSince(from), ...store.unfinishedRuns()], activity: runner.activity() };
  });
  ipcMain.handle(CHANNELS.about, (): AboutInfo => ({ version: app.getVersion(), claude: claudeInfo() }));

  ipcMain.handle(CHANNELS.openSession, (_e, jobId: unknown): string => openSession(text(jobId)));

  ipcMain.handle(CHANNELS.openFolder, (_e, jobId: unknown): string => openFolder(text(jobId)));

  ipcMain.handle(CHANNELS.cancel, (_e, jobId: unknown): string | null => runner.dispatch(text(jobId), { type: 'Cancel' }));

  // Any https link; plain http only for a job's own TFS PR link (some on-premises TFS serve only http).
  ipcMain.handle(CHANNELS.openPr, (_e, url: unknown) => {
    const link = text(url);
    const own = /^http:\/\//.test(link) ? store.allJobs().flatMap((j) => (j.prUrl === null ? [] : [j.prUrl])) : [];
    if (opensInBrowser(link, own)) void shell.openExternal(link);
  });

  // Only the log on the job's own record, and only under <data>/logs/ (deployLogOf).
  ipcMain.handle(CHANNELS.openDeployLog, async (_e, jobId: unknown): Promise<string | null> => {
    const job = store.getJob(text(jobId));
    if (!job) return 'That job is gone.';
    const log = deployLogOf(dataDir, job);
    if ('why' in log) return log.why;
    return (await shell.openPath(log.path)) || null;
  });
}

app.on('second-instance', () => showWindow());
// A tray app: closing the window leaves the app running.
app.on('window-all-closed', () => {});

// Not a top-level await: Electron emits `ready` only once the main module has finished, so awaiting it there hangs.
void app
  .whenReady()
  .then(startUp)
  .catch((err: unknown) => {
    const why = `${APP_NAME} couldn't start: ${err instanceof Error ? err.message : String(err)}`;
    if (smoke) return smokeFailed(why);
    dialog.showErrorBox(APP_NAME, why);
    quit();
  });

async function startUp(): Promise<void> {
  Menu.setApplicationMenu(null);
  // A main process that stalls (a blank window, a Quit that is never answered: 14 Dec 2026) leaves a line in the
  // relaunch log when it is free again. Armed through life, so it stops with quit and writes nothing once quitting began.
  const stall = new StallWatch({ now: () => Date.now() });
  life.every(STALL_CHECK_MS, () => {
    const line = stall.tick();
    if (line === null) return;
    try {
      relaunchLog(line);
    } catch {
      // The log is a record only.
    }
  });
  // A checkout's notifications say ARIADNE: Windows finds the name for APP_ID in the registry, as an installed copy's
  // Start menu shortcut gives it. The key of the id ARIADNE used before goes first (that exact key, nothing else). Not
  // awaited; if reg fails, the why is one line in the relaunch log, and a notification is headed by the raw id at worst.
  if (!installed && process.platform === 'win32') {
    void (async () => {
      const gone = await removeAppId(exec, PREVIOUS_APP_ID);
      if (gone) relaunchLog(gone);
      const written = await registerAppId(exec, APP_ID, APP_NAME, notifyIcon);
      if (written) relaunchLog(written);
    })().catch(() => undefined);
    watchToastShortcut();
  }
  // An update staged before the last quit installs now, before the runner starts: no step is running and none has
  // resumed. The app quits for the installer, which starts the new ARIADNE. One that was tried and came back on this
  // version is said (install-failed), never tried again by itself.
  if (updater) {
    const decided = updater.atStart();
    if (decided.act === 'install') {
      const why = await startInstaller(decided.staged);
      if (why === null) {
        quit();
        return;
      }
      updater.ready(decided.staged.version);
    }
  }
  handle();
  // A repo added to repos.json by hand or by another tool shows in the window with no restart.
  // A repo becoming known may clear a planned job's problem, so keep going looks again too.
  unwatchRepos = watchRepos(dataDir, () => {
    changed();
    reporter.changed();
    void projects.tick();
  });
  unwatchProjects = watchProjects(dataDir, () => {
    changed();
    reporter.changed();
    void projects.tick();
  });
  // destinations.json written by hand: read again, so a new destination (or a fixed one) needs no restart.
  unwatchDestinations = watchDestinations(dataDir, () => reporter.reload());
  // What already waited before this start was seen then: no notifications for it again.
  for (const job of store.allJobs()) lastWaits.set(job.id, waitItems(job).map(waitKey));
  await runner.start();
  // A triage run that was going carries on with its next key (a key with a job already is never given a second).
  triageRuns.resume();
  // The attended clock and the heartbeat: sampled every 30 s through life, so quitting clears the timer.
  life.every(SAMPLE_MS, sampleAttended);
  void projects.tick();
  // Reports to NEURO from now on (a report at once, then each change and each minute); never from the dev host.
  reporter.start();
  // NOVA: what is new is queued now, and what is queued is retried every minute (a down NOVA never stops anything).
  novaReport();
  life.every(60_000, () => void nova.flush());
  // Feedback kept from before (twg signed out, the app closed mid-send) is tried now, then every 5 minutes.
  feedback.start();
  // pid: npm run update waits for this process to be gone before it starts the app again.
  writeFileSync(join(dataDir, 'control.json'), JSON.stringify({ port: runner.serverPort, token, pid: process.pid }));
  tray = new Tray(trayIcon(false));
  tray.setContextMenu(Menu.buildFromTemplate(trayMenu({ open: () => showWindow(), about: () => showAbout(), quit: () => quit() })));
  tray.on('click', () => showWindow());
  updateTray();
  // The saved Light / Dark / System choice decides what prefers-color-scheme reports to the page and what
  // shouldUseDarkColors reads, so it is set before the window is made. The edge behind the page follows a switch
  // (and Windows changing its own theme while on System).
  nativeTheme.themeSource = readThemeSetting(dataDir);
  nativeTheme.on('updated', () => {
    if (life.isQuitting) return;
    window?.setBackgroundColor(windowBackground(nativeTheme.shouldUseDarkColors));
  });
  showWindow();
  // Every tool checked now (and daily after): any of claude, git, gh or twg not ticked opens the window on Setup, which
  // on a first run is always. Decided from this check, never a stored flag.
  const smokeSetup = smoke ? smokeWatch() : null;
  void setup.start().then((rows) => {
    if (opensOnSetup(rows)) showSetup();
    smokeSetup?.(rows.map((r) => r.tool), opensOnSetup(rows));
  });
  // The installer's smoke check (--smoke-check) makes no Jira or GitHub call: a CI machine has no sign-ins to make one with.
  if (!smoke) {
    void upNext.refresh();
    life.every(UP_NEXT_EVERY_MS, () => void upNext.refresh());
    // Each project's kept search: now, and as often as Up next reads.
    void savedSearches.refresh();
    life.every(UP_NEXT_EVERY_MS, () => void savedSearches.refresh());
    // An installed copy: look for a newer release now and every hour (through gh, from the update source).
    updater?.start();
  }
  // The start at login switch.
  if (loginItem) {
    void loginItem.get().then((on) => {
      loginOn = on;
      changed();
    });
  }
}
