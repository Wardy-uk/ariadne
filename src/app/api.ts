// What the window may ask the app's main process for, through the preload's `window.workLoop`. The main process
// owns the one Runner; the window only draws the jobs and sends Nick's answers back.

import type { UpdateView } from '../core/appupdate.js';
import type { ChatView } from '../core/chat.js';
import type { CostView } from '../core/cost.js';
import type { Budget } from '../core/budget.js';
import type { ProjectSizeLimits } from '../core/size.js';
import type { FrictionView } from '../core/friction.js';
import type { FeedbackInput, ReviewItem } from '../core/feedback.js';
import type { Job, NewRepoSpec } from '../core/job.js';
import type { ToolName } from '../core/signin.js';
import type { SetupRow } from '../runner/setup.js';
import type { ProjectMove, QueueEntryView, SavedSearch } from '../core/project.js';
import type { PlannedDraft, WorkItemFull, WorkItemQuery } from '../core/workitem.js';
import type { FindOutcome, ListedTickets, SavedSearchesView, TriageChoicesRead } from '../runner/workitems.js';
import type { TriageSearch } from '../core/triagerun.js';
import type { JobEvent } from '../core/machine.js';
import type { DestinationStatus } from '../runner/destinations.js';
import type { HandoverFile } from '../runner/handover.js';
import type { ProjectsView, QueueMove } from '../runner/projects.js';
import type { SessionPlace, StepActivity, UsageReading } from '../runner/runner.js';
import type { RepoKind, RepoMirrorsRow } from '../runner/repos.js';
import type { UpNextView } from '../runner/upnext.js';
import type { ApprovalRecord, StepRun } from '../store/store.js';
import type { NovaState } from '../core/novasync.js';
import type { ModelTag } from './board.js';
import type { GoalsPanel } from './goals.js';
import type { TriageRunsPanel } from './triageRunView.js';
import type { OptionsView } from './options.js';
import type { KnownRepo, TicketAsk } from './request.js';

/** What starting a job from the box comes back with: null once started, why not, or a question to ask first. */
export type StartResult = null | string | TicketAsk;

export interface AppState {
  jobs: Job[];
  /** The repos in repos.json, or the last ones that parsed while it doesn't. */
  repos: KnownRepo[];
  /** Why repos.json can't be read or doesn't parse, or null. */
  reposError: string | null;
  upNext: UpNextView;
  /** The projects in <data>/projects/, each with its planned jobs' states, and the files that can't be read. */
  projects: ProjectsView;
  /** What the banner needs beyond the jobs. Memory and the existing runs table only: nothing new is stored. */
  banner: BannerData;
  /** The Setup screen's rows: each tool's last check (state, words, time: memory only) and any tab being watched. */
  setup: SetupRow[];
  /** Why Up next and the Jira writes wait on twg's account (`jiraHoldOf`), or null. */
  jiraHold: string | null;
  /**
   * Each project's kept Jira search as last read: its new matches (in no project yet). Memory only; nothing is added
   * from it until Nick ticks an item. Missing in other hosts.
   */
  savedSearches?: SavedSearchesView;
  /**
   * The board's feedback line: items kept and why, friction notes waiting for tomorrow (`feedbackLineOf`), or null
   * when nothing is kept. Missing in hosts with no feedback (NEURO's).
   */
  feedback?: string | null;
  /** How many agent friction notes wait for review (the Review friction notes button). Missing in hosts with no feedback. */
  feedbackToReview?: number;
  /**
   * ARIADNE's own updates (an installed copy's AppUpdater): the state, the source, the last check. Its state is `off`
   * in a checkout. Missing in other hosts.
   */
  update?: UpdateView;
  /** Whether ARIADNE starts when the engineer signs in to Windows: an installed copy only; null or missing otherwise. */
  loginItem?: boolean | null;
  /** Options: the model and effort each step runs on (models.json, or the defaults). Missing in other hosts. */
  models?: OptionsView;
  /** The header's spend today: the cost claude reported for runs ended since local midnight. Missing in other hosts. */
  todayCostUsd?: number;
  /**
   * Each job's model tag (`modelTagsOf`), by job id: what cards and project rows show beside the job. It covers every
   * job, Done ones too, which the banner's runs leave out. Missing in other hosts: nothing is drawn.
   */
  modelTags?: Record<string, ModelTag>;
  /** The Goals screens' data (rows, routes, the goals each job serves, the folder in use). Missing in other hosts. */
  goals?: GoalsPanel;
  /** The Triage runs screen's data: the latest runs with their review lists. Missing in other hosts. */
  triageRuns?: TriageRunsPanel;
  /**
   * Nick's queued starts (Start on a planned job whose repo was busy), in the order they will run: the Up next area and
   * the board's To do list them. Missing in other hosts. A queued start is no job, wait or card.
   */
  startQueue?: QueueEntryView[];
}

/** A screenshot of the window the app took for the Feedback form: its id (sent back with Send) and a preview. */
export interface FeedbackShot {
  id: string;
  /** A `data:image/png;base64,` URL, for the form's preview only. */
  preview: string;
}

export interface BannerData {
  /** The step runs of every job neither in Done nor cleared. */
  runs: StepRun[];
  /** Each running step's signs of life (`runner.activity()`). */
  activity: Record<string, StepActivity>;
  /** The latest usage reading a step's stream gave (`runner.usage()`), or null since the app started. */
  usage: UsageReading | null;
  /** Each destination ARIADNE reports to (`reporter.status()`); empty with no destinations.json. */
  destinations: DestinationStatus[];
  /** Where reporting to NOVA stands (state only: never the token); missing in hosts with no NOVA sync. */
  nova?: NovaState;
}

export interface JobDetails {
  runs: StepRun[];
  /** Every approval card the job has raised, answered or not. */
  approvals: ApprovalRecord[];
  handover: { file: HandoverFile; text: string }[];
  worktree: string | null;
  /** Where to carry the session on by hand, or why not now. */
  session: SessionPlace | string;
  /** What the app said about this job since it started, newest last. */
  activity: { at: string; text: string }[];
  /** The claude the app found, which runs every step and every resume; null while it isn't installed. */
  claude: { file: string; version: string | null } | null;
  /** The job's friction note, once raised: "Friction note: ND-1234", or why it is kept. Null or missing otherwise. */
  friction?: string | null;
}

/** What's happening's data: the step runs it needs, and each running step's signs of life (memory only). */
export interface DashboardData {
  /** Runs ended since the time asked for, and every unfinished run. */
  runs: StepRun[];
  activity: Record<string, StepActivity>;
}

/** What the About screen shows that only the main process knows. */
export interface AboutInfo {
  /** Electron's app.getVersion(): package.json's version. */
  version: string;
  /** The claude the app found, which runs every step and every resume; null while it isn't installed. */
  claude: { file: string; version: string | null } | null;
}

export type { RepoMirrorsRow };

/** The Cost screen's data: the cost figures and, beside them, the guardrail friction scorecard (src/core/friction.ts). */
export type CostScreenView = CostView & { friction?: FrictionView };

/** The events Nick may send from the window: his answers. Everything else the app or a session sends. */
export const ANSWERS = [
  'QuestionAnswered',
  // A finding that asks Nick questions: his answer to the first open one (the app says who), Not now, and the job screen's
  // Ask me these, a press only (Runner.askQuestions reads the finding itself). QuestionsRaised, which carries the questions,
  // is the runner's alone: not here, so nothing the window (or a session) sends can put a question or an answer on a job.
  'FindingQuestionAnswered',
  'FindingQuestionsLater',
  'AskQuestions',
  'PlanApproved',
  'PlanRejected',
  // The size card: Hand off (the default) ends the job as handed off; Carry on anyway is recorded on the job, with who.
  'SizeHandOff',
  'SizeCarryOn',
  // A Partial job (delivered less than its Done-when asked for): Accept as complete is recorded with who (the app says), and
  // Add follow-up is a press (Projects.addFollowUp makes the item). FollowUpAdded, which records it, is the runner's alone.
  'PartialAccepted',
  'AddFollowUp',
  // A data card's "I ran this": the pasted result goes to the step, the app says who ran it.
  'DataRan',
  // The budget card: Continue raises the limit that paused the job by the stated amount and starts the held run; Stop
  // ends the job. BudgetHit, which pauses it, is the runner's alone: not here.
  'BudgetContinue',
  'BudgetStop',
  'OpenPrApproved',
  'FindingsDecision',
  'PrFoundDecision',
  'Resume',
  // A step stopped after two failures on another model runs again on Opus, high. Laptop only: not the phone's.
  'RetryOnOpus',
  // The job screen's Hard switch, while no step runs.
  'SetHard',
  // Read fresh before the machine takes it (Runner.markMerged).
  'PrMerged',
  // A PR that conflicts with its trunk: run Bring up to date, or leave one that asked or stopped as it was.
  'BringUpToDate',
  'LeaveUpdate',
  // Merge, after its one confirmation: read fresh, then merged by the app (Runner.mergeNow). Merge when checks pass,
  // armed or cancelled. Only Nick's answers merge: no step, and nothing the app does by itself, sends these.
  'MergePr',
  'MergeWhenReady',
  // Merge all for a job across repos, after its one confirmation (Runner.mergeAll): the runner adds the repos' names and order, never the window.
  'MergeAll',
  'JiraWriteApproved',
  'JiraWriteSkipped',
  // Nick's follow-up on a drafted note or comment. JiraWriteRevised, the revision's result, is the runner's alone:
  // it isn't here, so nothing the window (or a session) sends can set a draft.
  'JiraWriteRevise',
  'CreateRemoteAnswered',
  // The deploy card's Yes / Not now; Yes is also Retry and Deploy now.
  'DeployAnswered',
  // Realign on a failed deployedSha check (the same content under another commit id), after its confirmation.
  // DeployRealigned, what the runner did, is the runner's alone: it isn't here.
  'DeployRealign',
  // Clear a done job from the board. AutoClear is the app's own, so it isn't here.
  'Clear',
  // A mirror card's Retry and Dismiss. MirrorFailed and MirrorDone are the runner's alone: not here.
  'MirrorRetry',
  'MirrorDismiss',
  // The which-repo card on a triage's code fix: Not now. TriageRepoAsked and TriageHandedOn are the runner's alone: not here.
  'TriageRepoLater',
] as const;
export type Answer = Extract<JobEvent, { type: (typeof ANSWERS)[number] }>;

/**
 * What Add a repo answers. `login` is set when git has no saved login for the repo's remote: nothing was added, `lead`
 * and `steps` are what to show, and `path` is the folder a terminal opens in (`openRepoTerminal`). Check again is the
 * same call again with the same fields.
 */
export interface AddRepoResult {
  ok: boolean;
  text: string;
  login?: { path: string; lead: string; steps: string[] };
  /**
   * The repo was added and its checkout has other git remotes: Add a repo offers "also keep a copy in <remote>" for each,
   * which sets the repo's `mirrors` (`setRepoMirrors`). Missing with one remote, and for a fresh clone.
   */
  mirrorOffer?: { path: string; remotes: string[] };
}

export interface WorkLoopApi {
  state(): Promise<AppState>;
  /**
   * Starts a job from the box. Returns null once started, why not, or a question to ask first ("Is this work on
   * ND-615?"): send the text again with `ticket` as the ask's key for yes, or null for no.
   */
  start(text: string, repoPath: string | null, ticket?: string | null, hard?: boolean): Promise<StartResult>;
  /**
   * "New repo…": makes the repo locally with a starter commit on main, then adds the job, waiting on the card that
   * asks before anything remote is made. Returns why not, or null.
   */
  startNewRepo(text: string, spec: NewRepoSpec, hard?: boolean): Promise<string | null>;
  /**
   * New project's Plan the first phase: refuses a name a project already has (case ignored), checks the brief is a
   * file, writes the project with no phases (keep going off), then adds the planning job with `note` (may be empty).
   * Returns why not, or null once added.
   */
  createProject(name: string, goal: string, brief: string, note: string): Promise<string | null>;
  /** The project screen's Plan the next phase: a planning job for that project. Returns why not, or null once added. */
  planNextPhase(project: string, brief: string, note: string): Promise<string | null>;
  /** A brief file Nick picks, starting in the vault's Projects folder when it exists; null if he cancels. */
  pickBrief(): Promise<string | null>;
  /** Returns why the answer doesn't apply, or null. */
  answer(jobId: string, answer: Answer): Promise<string | null>;
  approve(approvalId: string, allow: boolean): Promise<string | null>;
  /** The message box: a message to the job's running step. */
  tell(jobId: string, text: string): Promise<string | null>;
  details(jobId: string): Promise<JobDetails | null>;
  /** What's happening: runs ended since `since` (an ISO time), the unfinished ones, and the running steps' activity. */
  dashboard(since: string): Promise<DashboardData>;
  /** Opens the job's session in a Windows Terminal tab, on the app's own claude. Returns what it did. */
  openSession(jobId: string): Promise<string>;
  /** Opens the job's folder in VS Code. Returns what it did. */
  openFolder(jobId: string): Promise<string>;
  /** Ends the job: stops its step, removes its worktrees, keeps its record. Returns why not, or null. */
  cancel(jobId: string): Promise<string | null>;
  openPr(url: string): Promise<void>;
  /**
   * The one question before a merge: "Merge PR #20 into main, then restart ARIADNE?", from the repo's deploy settings.
   * `whenChecksPass`: the question for arming Merge when checks pass.
   */
  mergeQuestion(jobId: string, whenChecksPass: boolean): Promise<string>;
  /** Opens the job's current deploy attempt's log (only the one on its record, under <data>/deploys/). Returns why not, or null. */
  openDeployLog(jobId: string): Promise<string | null>;
  /**
   * Restart now on the job's held restart: stops every running step (each job comes back stopped with Resume), then
   * restarts ARIADNE. The window asks first, naming the steps. Returns why not, or null. Missing in other hosts.
   */
  restartNow?(jobId: string): Promise<string | null>;
  /** Up next: read the ND queues again. */
  upNextRefresh(): Promise<void>;
  /**
   * Up next: start a ticket job on the suggestion, in the repo Nick picked. With `remember`, the repo is noted as
   * serving the ticket's product. Returns why not, or null.
   */
  upNextStart(key: string, repoPath: string, remember: boolean): Promise<string | null>;
  /** An investigation found the ticket's repo: start the ticket there as a new job, and end the investigation. */
  investigateStart(jobId: string, repoPath: string): Promise<string | null>;
  /**
   * A triage's code fix asked which repo: start the ticket job in the one Nick picked (the card's Start there). Returns why not,
   * or null. Optional: a host with no triage card leaves it out.
   */
  triageStart?(jobId: string, repoPath: string): Promise<string | null>;
  /** A folder Nick picks in the system's folder dialog, or null if he cancels. */
  pickFolder(): Promise<string | null>;
  /**
   * Adds a repo Nick has already cloned to repos.json, as business or personal, and opens it once for trust. Its remote
   * is asked first (in the background, no prompt): when git has no saved login for it nothing is added, and the answer
   * carries `login`, the steps to save one.
   */
  registerRepo(folder: string, kind: RepoKind): Promise<AddRepoResult>;
  /**
   * A Windows Terminal tab in a repo's folder, for the steps that save git's login (`AddRepoResult.login`, or a job
   * stopped on one). Only a folder the app named: a repo in repos.json, or one an Add a repo answer offered. Returns
   * why not, or null. Missing in other hosts, which show no button.
   */
  openRepoTerminal?(path: string): Promise<string | null>;
  /**
   * Each repo's mirrors (repos.json `mirrors`): other git remotes that receive what its PR remote receives
   * (docs/mirrors.md). Missing in other hosts, which show no Mirrors list.
   */
  repoMirrors?(): Promise<RepoMirrorsRow[]>;
  /** Sets a repo's mirrors, changing only its `mirrors` key in repos.json. Returns why not, or null once saved. */
  setRepoMirrors?(path: string, mirrors: string[]): Promise<string | null>;
  /** Up next: hide the ticket for 24 hours. */
  upNextSkip(key: string): Promise<void>;
  /** Up next: hide the ticket for good. */
  upNextNotMine(key: string): Promise<void>;
  /** Up next: none of Nick's own is left, and he said yes to suggesting tickets not assigned to him. */
  upNextAllowOthers(): Promise<void>;
  /** Clones a repo under the work root, adds it to repos.json as business or personal, and opens it once for trust. */
  addRepo(url: string, kind: RepoKind, parent: string | null): Promise<AddRepoResult>;
  /** The app's version and the claude it runs, for the About screen. */
  about(): Promise<AboutInfo>;
  /**
   * A project's Start, or with `anyway` Start anyway (before its dependencies merge). A busy repo queues the start
   * (null, the row says it waits). Returns why not (a true refusal only), or null.
   */
  projectStart(project: string, plannedId: string, anyway: boolean): Promise<string | null>;
  /** Take it off the queue: a queued start of a planned job. Returns why not, or null. Optional: missing in other hosts. */
  projectUnqueue?(project: string, plannedId: string): Promise<string | null>;
  /** Moves a queued start (Up, Down, or before another one: a drag). Returns why not, or null. Optional: missing in other hosts. */
  projectQueueMove?(project: string, plannedId: string, to: QueueMove): Promise<string | null>;
  /** A project's Skip: hides the offer for 24 hours, and keep going doesn't start it. */
  projectSkip(project: string, plannedId: string): Promise<string | null>;
  /** Nick's keep going switch for a project. It is turned on only by Nick: here, or from the phone. */
  projectKeepGoing(project: string, on: boolean): Promise<string | null>;
  /**
   * A drag, Up or Down, or a rating change on a planned job, saved to the project file at once. Null once saved, why
   * not (shown on the row), or a question to ask first, sent again with `confirmed` on Yes.
   */
  projectMove(project: string, plannedId: string, move: ProjectMove, confirmed: boolean): Promise<string | { ask: string } | null>;
  /**
   * Add a job: by hand (one draft) or the ticked work items from Jira (one draft each, with its `ticket`), saved into
   * `phase` (an existing phase, or a new name) with the next free ids, each at its band's end. Never starts a job.
   * Returns why not (nothing saved), or null once saved.
   */
  projectAdd(project: string, phase: string, drafts: PlannedDraft[]): Promise<string | null>;
  /** From Jira's Find: by keys, the saved search Feedback for me, or a JQL. A read of twg only; the rows, or why none. */
  workItemsFind(query: WorkItemQuery): Promise<FindOutcome>;
  /** The ticked work items read in full (summary, priority, description, acceptance criteria), or why not. */
  workItemsRead(keys: string[]): Promise<{ items: WorkItemFull[] } | { why: string }>;
  /** Keeps a Jira search for the project (its file's `search`), or with null drops it. Returns why not, or null. */
  projectSetSearch(project: string, search: SavedSearch | null): Promise<string | null>;
  /** Reads the projects' kept searches again, unless read in the last minute (opening a project screen). */
  savedSearchesRefresh(): Promise<void>;
  /** Setup: checks one tool's row again, or every row. Never reads or stores a token: it asks each tool. */
  setupCheck(tool: ToolName | null): Promise<void>;
  /** Setup: opens the tool's Install tab (winget, or twg's documented installer) and watches its row. Returns why not, or null. */
  setupInstall(tool: ToolName): Promise<string | null>;
  /** Setup: opens the tool's own sign-in in a tab and watches its row until it reports signed in. Returns why not, or null. */
  setupSignIn(tool: ToolName): Promise<string | null>;
  /**
   * Setup's Yes to "Is this you?": records the account the tool reports, `id` being the one shown (refused if it has
   * changed since). Only its id, name and login are kept. Returns why not, or null.
   */
  setupConfirm(tool: ToolName, id: string): Promise<string | null>;
  /** Setup's Switch account: the tool's own sign-out, then its sign-in, in a tab, and the row watched. Returns why not. */
  setupSwitch(tool: ToolName): Promise<string | null>;
  /**
   * The header's Feedback button: a screenshot of the window as it is now, kept in the data folder until it is sent or
   * the form closes without it, or null when it couldn't be taken. Optional: a host with no feedback (NEURO's) leaves it out.
   */
  feedbackScreenshot?(): Promise<FeedbackShot | null>;
  /**
   * What the window is showing (`job` with the job's id, `board`, or another view's name), sent when it changes and on
   * each redraw, for the attended clock (src/core/time.ts). The main process keeps the last value in memory only.
   * Optional: a host with no clock leaves it out.
   */
  showing?(view: string, jobId: string | null): Promise<void>;
  /** The Feedback form closed: its screenshot is deleted, unless a kept item will still send it. */
  dropFeedbackScreenshot?(id: string): Promise<void>;
  /**
   * The Feedback form's Send: raised in Jira at once with no card (the app adds its version and copy), or kept and
   * retried. Returns the form's line: "Sent as ND-1234", "Added to ND-1201 (a similar item)" or "Kept: <why>…".
   */
  sendFeedback?(input: FeedbackInput): Promise<{ ok: boolean; text: string }>;
  /** Review friction notes: the agents' notes held for a person's review, each as the exact text that would be posted. */
  feedbackReview?(): Promise<ReviewItem[]>;
  /** Send on one note: approves it, then sends it by the normal path (the cap still applies). The row's line. */
  feedbackApprove?(id: number): Promise<{ ok: boolean; text: string }>;
  /** Discard on one note: it is never sent. The row's line. */
  feedbackDiscard?(id: number): Promise<{ ok: boolean; text: string }>;
  /**
   * The Chat screen (read-only in this slice): the saved conversation, whether a reply is coming, and why the last Send
   * couldn't run. Optional: a host with no chat (NEURO's) leaves the three out.
   */
  chatState?(): Promise<ChatView>;
  /** Sends a message. Returns why it didn't go (a reply is still coming, nothing typed), or null once taken on. */
  chatSend?(text: string): Promise<string | null>;
  /** New chat: the conversation is filed away and an empty one starts. Returns why not, or null. */
  chatNew?(): Promise<string | null>;
  /**
   * The Cost screen's figures for a period (`today`, `7d`, `30d` or `all`), worked out by src/core/cost.ts from the step
   * runs the store already keeps. A read only: nothing asks a session for a figure. Optional: other hosts leave it out.
   */
  costView?(period: string): Promise<CostScreenView>;
  /** About's Check now: looks for a newer release on the update source, through gh. The desktop app's only. */
  updateCheck?(): Promise<void>;
  /**
   * Restart to install (and Try again after a failed install): holds the queue, waits until no step runs, then quits
   * for the installer, which starts ARIADNE again. Returns why not, or null once it has begun. The desktop app's only.
   */
  updateRestart?(): Promise<string | null>;
  /** Opens the update's log (<data>/logs/update.log). Returns why not, or null. The desktop app's only. */
  openUpdateLog?(): Promise<string | null>;
  /** Setup's "Start ARIADNE when I sign in to Windows" switch. Returns why not, or null. The desktop app's only. */
  setLoginItem?(on: boolean): Promise<string | null>;
  /**
   * Options' Save: `{ <step>: { model, effort } }`. Each model that changed is checked with claude first, and nothing is
   * written if claude refuses one (or couldn't be asked). Returns why not, naming the model, or null once saved.
   */
  saveModels?(settings: Record<string, { model: string; effort: string }>): Promise<string | null>;
  /** Options' "Pause a step after a permission prompt waits": whole minutes, 5 to 120. Returns why not (nothing saved), or null. */
  savePause?(minutes: number): Promise<string | null>;
  /** Options' Theme: `light`, `dark` or `system`, saved at once and applied to the window. Returns why not (nothing saved), or null. */
  saveTheme?(theme: string): Promise<string | null>;
  /** Options' NOVA address: https (or http on localhost), or empty for sync off. Returns why not (nothing saved), or null. */
  novaSaveAddress?(address: string): Promise<string | null>;
  /**
   * "Sign in to NOVA" (Options and the banner): opens the browser on NOVA's sign-in and waits for the token to come back to
   * a loopback address. Returns null once signed in, or a one-line why not. The token never reaches the window.
   */
  novaSignIn?(): Promise<string | null>;
  /** Signs out of NOVA: deletes the token. Returns null. */
  novaSignOut?(): Promise<string | null>;
  /**
   * Options' Budgets: the global limits (`cost`, `retries`, `runMinutes`, `stepCost`, `raiseBy`) into settings.json, other keys
   * kept; null removes them. A bad value is refused in one line and nothing is written. Returns why not, or null.
   */
  saveBudget?(budget: Budget | null): Promise<string | null>;
  /**
   * Options' Size limits: each project's own `files`, `lines` and `repos` (a field left out inherits, null is no limit) into
   * settings.json's `sizeLimits`, other keys kept. A bad value is refused in one line, naming the project, and nothing is written.
   */
  saveSizeLimits?(limits: Record<string, ProjectSizeLimits>): Promise<string | null>;
  /** The Goals screen's drag: the goal ids best first. Changes only `order:` in the goals folder's _index.md. Returns why not, or null. */
  goalsRank?(ids: string[]): Promise<string | null>;
  /** "All merged: confirm?"'s Confirm: adds the goal to `confirmed:` in _index.md. Returns why not, or null. */
  goalsConfirm?(id: string): Promise<string | null>;
  /** The goals folder field: an absolute folder that exists, or empty for the default. Returns a one-line why not (nothing saved), or null. */
  goalsSetDir?(path: string): Promise<string | null>;
  /** Triage runs: start one over the keys as typed, with its two limits. Returns why not (nothing started), or null. */
  triageRunStart?(keys: string, maxTickets: string, maxSpend: string): Promise<string | null>;
  /**
   * Triage runs, My tickets and By filter: the Chapter and Current Tier choices as Jira lists them (read once and kept), or why not.
   * Reads only; nothing is read while twg's account isn't confirmed.
   */
  triageRunChoices?(): Promise<TriageChoicesRead | { why: string }>;
  /** The whole list a search matches, oldest first, paged past 100 (at most `RUN_LIST_MAX`, then `truncated`), or why not. Reads only. */
  triageRunFind?(search: TriageSearch): Promise<ListedTickets | { why: string }>;
  /** Start a run over the keys ticked in such a list, with its two limits. Returns why not (nothing started), or null. */
  triageRunStartKeys?(keys: string[], maxTickets: string, maxSpend: string): Promise<string | null>;
  /** Stop the run that is going ("stopped: by you"): starts no further ticket and leaves a running job alone. Returns why not, or null. */
  triageRunStop?(): Promise<string | null>;
  /**
   * A review-list row: Approve, Correct (the edited next step, and optionally one of the six verdict words) or Skip. Never a
   * model call; approving drafts the verdict's Jira card once no run is going, and writes nothing. Returns why not, or null.
   */
  triageRunReview?(runId: string, key: string, action: 'approve' | 'correct' | 'skip', correction?: { nextStep: string; verdict?: string }): Promise<string | null>;
  onChanged(listener: () => void): () => void;
  /** The tray or a notification asked to show a job. */
  onShowJob(listener: (jobId: string) => void): () => void;
  /** The tray asked to show the About screen. */
  onShowAbout(listener: () => void): () => void;
  /** The startup check found a row not ticked (or a notification asked): show the Setup screen. */
  onShowSetup(listener: () => void): () => void;
}

export const CHANNELS = {
  state: 'work-loop:state',
  start: 'work-loop:start',
  startNewRepo: 'work-loop:start-new-repo',
  createProject: 'work-loop:create-project',
  planNextPhase: 'work-loop:plan-next-phase',
  pickBrief: 'work-loop:pick-brief',
  answer: 'work-loop:answer',
  approve: 'work-loop:approve',
  tell: 'work-loop:tell',
  details: 'work-loop:details',
  dashboard: 'work-loop:dashboard',
  openSession: 'work-loop:open-session',
  openFolder: 'work-loop:open-folder',
  cancel: 'work-loop:cancel',
  openPr: 'work-loop:open-pr',
  mergeQuestion: 'work-loop:merge-question',
  openDeployLog: 'work-loop:open-deploy-log',
  restartNow: 'work-loop:restart-now',
  upNextRefresh: 'work-loop:up-next-refresh',
  upNextStart: 'work-loop:up-next-start',
  upNextSkip: 'work-loop:up-next-skip',
  upNextNotMine: 'work-loop:up-next-not-mine',
  upNextAllowOthers: 'work-loop:up-next-allow-others',
  addRepo: 'work-loop:add-repo',
  investigateStart: 'work-loop:investigate-start',
  triageStart: 'work-loop:triage-start',
  pickFolder: 'work-loop:pick-folder',
  registerRepo: 'work-loop:register-repo',
  openRepoTerminal: 'work-loop:open-repo-terminal',
  repoMirrors: 'work-loop:repo-mirrors',
  setRepoMirrors: 'work-loop:set-repo-mirrors',
  projectStart: 'work-loop:project-start',
  projectSkip: 'work-loop:project-skip',
  projectUnqueue: 'work-loop:project-unqueue',
  projectQueueMove: 'work-loop:project-queue-move',
  projectKeepGoing: 'work-loop:project-keep-going',
  projectMove: 'work-loop:project-move',
  projectAdd: 'work-loop:project-add',
  workItemsFind: 'work-loop:work-items-find',
  workItemsRead: 'work-loop:work-items-read',
  projectSetSearch: 'work-loop:project-set-search',
  savedSearchesRefresh: 'work-loop:saved-searches-refresh',
  changed: 'work-loop:changed',
  showJob: 'work-loop:show-job',
  about: 'work-loop:about',
  showAbout: 'work-loop:show-about',
  setupCheck: 'work-loop:setup-check',
  setupInstall: 'work-loop:setup-install',
  setupSignIn: 'work-loop:setup-sign-in',
  setupConfirm: 'work-loop:setup-confirm',
  setupSwitch: 'work-loop:setup-switch',
  showSetup: 'work-loop:show-setup',
  feedbackScreenshot: 'work-loop:feedback-screenshot',
  showing: 'work-loop:showing',
  dropFeedbackScreenshot: 'work-loop:drop-feedback-screenshot',
  sendFeedback: 'work-loop:send-feedback',
  feedbackReview: 'work-loop:feedback-review',
  feedbackApprove: 'work-loop:feedback-approve',
  feedbackDiscard: 'work-loop:feedback-discard',
  updateCheck: 'work-loop:update-check',
  updateRestart: 'work-loop:update-restart',
  openUpdateLog: 'work-loop:open-update-log',
  setLoginItem: 'work-loop:set-login-item',
  saveModels: 'work-loop:save-models',
  savePause: 'work-loop:save-pause',
  saveTheme: 'work-loop:save-theme',
  novaSaveAddress: 'work-loop:nova-save-address',
  novaSignIn: 'work-loop:nova-sign-in',
  novaSignOut: 'work-loop:nova-sign-out',
  saveBudget: 'work-loop:save-budget',
  saveSizeLimits: 'work-loop:save-size-limits',
  chatState: 'work-loop:chat-state',
  chatSend: 'work-loop:chat-send',
  chatNew: 'work-loop:chat-new',
  costView: 'work-loop:cost-view',
  goalsRank: 'work-loop:goals-rank',
  goalsConfirm: 'work-loop:goals-confirm',
  goalsSetDir: 'work-loop:goals-set-dir',
  triageRunStart: 'work-loop:triage-run-start',
  triageRunChoices: 'work-loop:triage-run-choices',
  triageRunFind: 'work-loop:triage-run-find',
  triageRunStartKeys: 'work-loop:triage-run-start-keys',
  triageRunStop: 'work-loop:triage-run-stop',
  triageRunReview: 'work-loop:triage-run-review',
} as const;
