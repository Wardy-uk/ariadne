// The session runner: all of the I/O around the pure machine. It feeds events in, saves the job, and carries out
// the effects: a `claude -p` run per step, the PR steps, approvals and notices. Job state is in SQLite, so the
// app can stop at any moment and carry on when it starts again.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DeployRecipe, LiveDiagnosis } from '../core/deploy.js';
import { draftWrites } from '../core/jira.js';
import { verdictComment } from '../core/triage.js';
import { JOB_SESSION_VAR } from '../core/reach.js';
import { parseQuestions } from '../core/questions.js';
import { qualifyPattern } from '../core/risk.js';
import { type SizeLimits, jobLimitsOf, limitsOf } from '../core/size.js';
import {
  type DeployMode,
  type DeployStepRecord,
  type JiraMoment,
  type JiraWrite,
  type Job,
  type NewJob,
  type NewRepoSpec,
  type PendingApproval,
  type PrDraft,
  RAN_WITHOUT_ASKING,
  type StepName,
  createJob,
  holdOn,
  holdsOf,
  isGitHubPr,
  isPlainKind,
  isSha,
  mirrorIssuesOf,
  nextJiraWrite,
  restartHeld,
  triageCarriesOn,
} from '../core/job.js';
import {
  type ClaudeStep,
  type Effect,
  type JobEvent,
  OPENING_PR_REFUSAL,
  type StepCheck,
  type StepOutcome,
  describeWait,
  transition,
} from '../core/machine.js';
import { type MergeFollow, followLine, mergeBlock, mergeQuestion, repoMergeBlock } from '../core/merge.js';
import { type EffectiveBudget, budgetDefaults, budgetHandoff, budgetHit, effectiveBudget } from '../core/budget.js';
import { leanBrief, leanOf } from '../core/lean.js';
import { type ModelSettings, type StepModel, isEffort, modelFor } from '../core/models.js';
import { type RevisedText, reviseArgs, revisePrompt, reviseReply, reviseSettings } from '../core/revise.js';
import { type TicketPart, partsPlan, plannedState } from '../core/project.js';
import { PAUSE_NUDGE_TEXT, PAUSE_SETTING } from '../core/pause.js';
import { DEFAULT_SLOTS, jobsToStart } from '../core/scheduler.js';
import { type SignInHold, type SignInTool, signInLine } from '../core/signin.js';
import { itemTitle, ticketTitle } from '../core/title.js';
import { approvalIntervals, blocksStep, closeAtOf, gapOf, machineIntervals, waitCardOf } from '../core/time.js';
import type { Store, Workspace } from '../store/store.js';
import { ApprovalServer, type Decision, type ExtraRoute } from './approvals.js';
import { checkReason, whyAsk } from './asking.js';
import { cardReason, readOnlyWhy } from './readonly.js';
import { type JobPlaces, ownRepoCommand, placesOf } from './jobplaces.js';
import { type ClaudeCommand, type RunResult, type RunningClaude, type UsageWindow, checkSubscription, childEnv, startClaude, stepArgs } from './claude.js';
import { type Exec, exec as realExec } from './exec.js';
import { projectSizeLimits, readBudgetSettings } from './settings.js';
import { type HandoverFile, type MethodRepos, type MultiCheck, copyHandover, gatherCheck, handoverPath, readDataRequest, readDelivery, readHandover, removeHandover, takeFriction, writeHandoff, writeHandover } from './handover.js';
import { jiraMe, readFacts, writeJira } from './jira.js';
import { type MirrorPush, followTrunk, mirrorBranch } from './mirrors.js';
import { modelSettingsFile } from './models.js';
import { createLocalRepo, publishRepo } from './newrepo.js';
import { type RepoPermission, stepPermissions } from './permissions.js';
import { type DeployTools, preflightDeploy, realignHost, runDeploy } from './deploy.js';
import { type Approver, type ApproverAnswer, type RepoEntry, type RepoSource, reposJson } from './ports.js';
import { newJobId } from './planning.js';
import { addPhase, parsePhasePlan, projectForPlan, readProjects } from './projects.js';
import {
  type RepoCommands,
  type RepoConfig,
  deployModeOf,
  guardrailsOf,
  isRepoCommandWithEnv,
  budgetOf,
  lowRiskOf,
  mirrorsOf,
  prRemoteOf,
  recipeOf,
  remoteUrlOf,
  repoKey,
  repoNameOf,
  resolveTrunk,
  withBase,
  workRoot,
} from './repos.js';
import { checkPr, hostOf, mergePr, mergeShaOf, openPr, prMergeState, prText, readPrMerge, repoPrText, tfsMergeOf } from './pr.js';
import { killIfSame, killIfStill, processIdentity } from './processes.js';
import { METHOD_DIR, type MultiRepoPrompt, type PlanningContext, carriedOnLines, methodNotLoaded, skillFile, stepPrompt } from './prompts.js';
import { type Assessed, VERDICT_TIMEOUT_MS, assess } from './verdict.js';
import { actionClassOf } from '../core/friction.js';
import { affectedRepos, mergeOrder } from '../core/multimethod.js';
import { type ChainStep, deployOfRepo, deploysOf, extraNamed, extrasOf, mergeAllQuestion, nameOfSlot, prOf, repoMerged, restartOrderProblem, withRepoPr } from '../core/multirepo.js';
import { cleanJobRepos } from './cleanup.js';
import {
  HANDOVER_DIR,
  type WorktreeTools,
  branchHead,
  changedFiles,
  commitWork,
  type JobRepoPlan,
  createJobWorktrees,
  createWorktree,
  endUpdate,
  folderNameOf,
  isMultiRepo,
  jobFolderOf,
  mergeDone,
  moveBase,
  prepareReviewWorktree,
  prepareReviewWorktrees,
  pushJobBranch,
  reviewCopyOf,
  reviewFolderOf,
  removeWorktree,
  startMerge,
  undoMerge,
} from './worktree.js';

/** How many of a step's last tool calls the safety check on a card sees, and What's happening keeps. */
export const RECENT_CALLS = 12;

/**
 * A running step's signs of life, for What's happening. In memory only: the call lines can hold ticket content, so
 * they never go to disk or a log. Gone once the step ends, and unknown after a restart until its next event.
 */
export interface StepActivity {
  /** When its `claude` last sent any stream-json event. Null until the first one this run of the app saw. */
  lastEventAt: string | null;
  /** Its last tool calls, oldest first, each a line as a card shows it, with when it came in. */
  calls: { at: string; text: string }[];
}

/**
 * The usage limits as a step's stream last gave them (a `rate_limit_event`), with when it came in. In memory only, the
 * latest replacing the last; null until a step has sent one since the app started. No call is ever made to read it.
 */
export interface UsageReading {
  at: string;
  windows: UsageWindow[];
}

/** At most one read of a PR's merge state per job in this time, unless forced. */
const PR_MERGE_EVERY_MS = 60_000;
/** After the host answers "unknown" (still working it out), read again in this time. */
const PR_MERGE_RECHECK_MS = 30_000;
/** How many times in a row an "unknown" is read again by itself. */
const PR_MERGE_RECHECKS = 5;

/** How often the app looks for done jobs old enough to clear themselves. */
const AUTO_CLEAR_EVERY_MS = 60 * 60 * 1000;

export interface RunnerOptions {
  store: Store;
  /** Worktrees and per-step settings files go here. Keep it outside any folder with a CLAUDE.md. */
  dataDir: string;
  /**
   * The repo list: the repos jobs may run in, and each one's trunk, setup, commands, guardrails and deploy. Default:
   * `<data>/repos.json`, read fresh each time (ports.ts `reposJson`), as the desktop app has it.
   */
  repos?: RepoSource;
  /**
   * The host's trust model, asked before a card about each prompt that asking.ts doesn't send to Nick whatever happens
   * (ports.ts). Default: none, so the safety check (with `assessApprovals`) and the step's rules decide, as before.
   */
  approver?: Approver;
  /**
   * The claude every step runs, or a function giving it now: null while claude isn't installed (the app starts anyway,
   * and Setup finds it once it is). A step with no claude stops with "claude isn't installed: install it".
   */
  claude: ClaudeCommand | null | (() => ClaudeCommand | null);
  /**
   * Asks a tool whether it is signed in (Setup's probe), after a Jira call (twg) or a PR step on GitHub (gh) fails. A
   * tool that says it is signed out puts a sign-in hold on the job; one that says it is signed in leaves an ordinary
   * failure. Without it, those failures are only ever ordinary. claude is asked through `claude auth status` itself.
   */
  signInProbe?: (tool: SignInTool) => Promise<'missing' | 'signed-out' | 'ok'>;
  /**
   * Why Jira writes must wait now (the desktop: twg's account isn't confirmed on Setup), or null. While it gives a why,
   * approving a Jira write is refused with it and nothing reaches twg; a read the writes are drafted from still runs.
   * Without it, nothing waits.
   */
  jiraAccountHold?: () => string | null;
  /**
   * A ticket's Nurtur Product (the desktop's is `ticketProduct(exec, key)`: one twg read), for a single-ticket triage's code fix
   * to find its repo: exactly one repo in the repo list serving it is certain, so the build starts with no card; anything else
   * (none, several, null, a throw) asks which repo. Not called while `jiraAccountHold` gives a why. Default: none, so a code fix
   * always asks.
   */
  ticketProduct?: (key: string) => Promise<string | null>;
  /**
   * The other parts of the job's ticket in its project (a ticket split across repos: planned jobs of one project with
   * the same ticket), each as its planned id, its newest job and its state (project.ts `TicketPart`). With any, the
   * job's Jira writes follow `partsPlan`: the claim only while no other part has a job (the first part started
   * claims), the resolve only once every other part has merged. A part whose job was added later than this one is
   * given with `jobId: null`, so two parts started together are not both told they are second. Default: none, so every
   * ticket job drafts its claim and resolve as before.
   */
  ticketParts?: (job: Job) => TicketPart[];
  /**
   * The model and effort for each Claude step (src/core/models.ts), read fresh for every run. Default: Options'
   * `<data>/models.json` (models.ts `modelSettingsFile`), the defaults while there is none. A hard job's build and fix,
   * and a step retried on Opus, run on Opus, high, whatever it says. One that throws stops the step with its why.
   */
  stepModels?: () => ModelSettings;
  /** Absolute path to hook/permission-request.mjs. */
  hookScript: string;
  /** The method plugin's folder. Default: method/ in this repo. */
  methodDir?: string;
  /** Absolute path to scripts/safe-remove/safe-remove.cjs: the only way the app removes a worktree. */
  safeRemove: string;
  /**
   * How long an approval may wait before the step is paused as a question. A function is read fresh when a card is
   * shown and when a step's settings are written (the hook's own limit follows it), so a change applies from the next
   * card and the next step run.
   */
  approvalTimeoutMs: number | (() => number);
  slots?: number | (() => number);
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  notify?: (jobId: string, text: string) => void;
  /** Called with a job each time it is saved, so a board can redraw it. */
  onChange?: (job: Job) => void;
  /**
   * Called once with a job as it enters Done by any route (merged, closed, a phase added), after it is saved: the
   * desktop raises its friction notes as feedback. Never throws into the runner.
   */
  onJobEnded?: (job: Job) => void;
  /** A running step showed a sign of life (any event, or a tool call), so What's happening can redraw. Often: debounce it. */
  onActivity?: (jobId: string) => void;
  extraRoute?: ExtraRoute;
  /** The node that runs the approvals hook and safe-remove. Default: this process's, which in Electron is not node. */
  nodePath?: string;
  /**
   * Variables `nodePath` needs to run as node: an installed copy has no node of its own, so it runs its own ARIADNE.exe
   * with `{ ELECTRON_RUN_AS_NODE: '1' }`. Given only to the hook's command and safe-remove, never to claude or a step's
   * commands. The hook's command then sets them itself, in Git Bash (`shell: "bash"`; Claude Code runs a hook command
   * in Git Bash on Windows). Names are upper-case words, values plain. Default: none, and the hook's command is as before.
   */
  nodeEnv?: Record<string, string>;
  /** Put a safety check's advice on each approval card: a quick claude call per card (verdict.ts). The app turns it on. */
  assessApprovals?: boolean;
  /** A new repo's remote is made and it is in repos.json, before its job starts: the app opens it for folder trust. */
  onRepoReady?: (repo: { name: string; path: string }) => void;
  /** How often to look for done jobs old enough to clear themselves. Default: hourly. Tests set it short. */
  autoClearEveryMs?: number;
  /** How often to ask GitHub whether each open PR has merged. Default: every 3 minutes. Tests set it short. */
  prWatchEveryMs?: number;
  /**
   * How often to look again at a deploy the checkout is stopping (a card that warns, or one that failed on it), so the
   * card clears or turns back into the plain question once the checkout is. Default: every minute. Tests set it short.
   */
  deployRecheckEveryMs?: number;
  /**
   * restart-self: the app quits and starts again from `checkout` (the app's own; the dev host has none, so the step
   * fails there with why). Called once the deploy is recorded as done and no step is running.
   */
  restartApp?: (checkout: string) => void;
  /**
   * An installed copy: ARIADNE's own changes reach it in a release (Restart to install), never by restart-self, so a merged
   * job whose recipe ends in restart-self is not offered a deploy: it says it ships in the next release. Default: off.
   */
  updatesByRelease?: boolean;
  /**
   * The commit the app is running (its checkout's HEAD when it started), or null when unknown. restart-self for a commit
   * this one already holds (the same, or a later one) is done at once, with no wait and no restart. Default: null.
   */
  runningCommit?: string | null;
  /**
   * A restart's hold on the queue has ended without a restart (Not now, a deploy that failed, Restart to install given
   * up): what waited may start now. The desktop has keep going look again.
   */
  onHoldEnded?: () => void;
  /** How often restart-self looks again for running steps while it waits. Default: every 2 s. */
  restartPollMs?: number;
  /** What a deploy uses besides the runner's exec and data folder (fetch, %APPDATA%, clocks). Tests set them. */
  deployTools?: Partial<Omit<DeployTools, 'exec' | 'dataDir'>>;
  /** The least time between two reads of a PR's merge state, unless forced. Default: a minute. */
  prMergeEveryMs?: number;
  /** How long after an "unknown" merge state the app reads again. Default: 30 s. Tests set it short. */
  prMergeRecheckMs?: number;
  /** How often a job armed with Merge when checks pass is read again. Default: 30 s. Tests set it short. */
  mergeWatchEveryMs?: number;
  /** After `gh pr merge`, how long between tries at reading the merge commit. Default: 2 s. Tests set it short. */
  mergeShaRetryMs?: number;
}

/** A failure the tool behind it explained: it said it is signed out, or it isn't installed. */
class SignInError extends Error {
  constructor(
    readonly hold: SignInHold,
    why: string,
  ) {
    super(why);
  }
}

/** How often the app asks GitHub whether each open PR has merged. */
const PR_WATCH_EVERY_MS = 3 * 60 * 1000;
const DEPLOY_RECHECK_EVERY_MS = 60 * 1000;
/** How often an armed job's PR is read again, to merge it soon after its checks pass. */
/** The most of finding.md a Jira write carries. */
const FINDING_MAX = 30_000;
/** The Claude steps that may ask for live data (data-request.md). A reviewer may not: its review stays independent of it. */
const DATA_STEPS: string[] = ['understand', 'plan', 'build', 'fix', 'plan-phase'];
/** The steps whose prompt names a multi-repo job's repos (D41, MR6). Bring up to date is per repo and comes with the PRs (MR7, MR8). */
const MULTI_PROMPT_STEPS: string[] = ['understand', 'plan', 'build', 'fix', 'review', 'recheck'];

/** One repo of a job across repos as the PR steps work through it (D41, MR7): its row, the remote its PR goes to, and its name as an event carries it. */
interface RepoSlot {
  name: string;
  /** The extra's name, or null for the primary, as `RepoPrOpened`, `PrMergeRead` and `BringUpToDate` carry it. */
  extra: string | null;
  row: Workspace;
  remote: string;
  after: string | null;
}

/** The key of a merge-state read: the job's own for its primary repo's PR, one per extra repo (so two repos' reads don't share a throttle). */
function readKey(jobId: string, repo: string | null): string {
  return repo === null ? jobId : `${jobId}\u0000${repo.toLowerCase()}`;
}
const MERGE_WATCH_EVERY_MS = 30_000;
/** After the app's merge, the tries at reading its merge commit, and the time between them. */
const MERGE_SHA_TRIES = 3;
const MERGE_SHA_RETRY_MS = 2000;
const RESTART_POLL_MS = 2000;
/** The holder id Restart to install passes to `restartWhenIdle` (main.ts); a job id is never this. */
const UPDATE_HOLDER = 'update';
/** What a second carry-on of the same triage is told while the first is adding its job. */
const CARRYING_ON = "That triage's code fix is already being started.";

/** Why restart-self stopped waiting when Nick chose Not now: written to the deploy's log. */
export const RESTART_PUT_OFF = 'Not now: the restart is put off, and Deploy now runs it later';

/** Where a job's current session lives, to carry it on by hand: the folder its step runs in, and its id. */
export interface SessionPlace {
  folder: string;
  sessionId: string;
  /** The model and effort the session last ran with, so carrying it on by hand doesn't reopen it on the laptop's. */
  model?: StepModel | null;
}

/** A step's run in progress. */
interface Live {
  claude: RunningClaude | null;
  /** Set when an approval waited too long and the step was ended for it. */
  approvalTimedOut: string | null;
  /** How long that card waited, in ms (the setting may change meanwhile). */
  approvalWaitedMs: number;
  /** Set when the run must not go on, e.g. it is not on the claude.ai login. */
  refused: string | null;
  /** Set when the job was closed: the step must not start its session, or must end it. */
  cancelled: boolean;
  /** Set by Restart now: the job is stopped and its run ended already, so the killed run's end changes nothing. */
  stoppedForRestart: boolean;
  /** The step's last tool calls, oldest first, for the safety check on a card. */
  recent: string[];
  /** Its signs of life, for What's happening: the same calls with their times, and the last event's time. */
  activity: StepActivity;
  /** The folder the step runs in, its worktree or the reviewer's copy, once known: a prompt that leaves it asks Nick. */
  folder: string | null;
  /** The repo's commands as the step's rules have them (`<base>` filled in), once known. */
  commands: RepoCommands;
  /** A multi-repo job's reviewer: its folder is `<job>-review/` with a copy per repo, not the builder's job folder. */
  review: boolean;
  /** A multi-repo job's repos' own commands by repo name (`<base>` filled in): each is allowed only in its own folder. */
  repoCommands: Record<string, RepoCommands>;
}

export class Runner {
  private readonly store: Store;
  private readonly server: ApprovalServer;
  private readonly exec: Exec;
  private readonly now: () => string;
  /** Triages whose code fix is being added as a ticket job right now (`startTriageJob`). */
  private readonly carrying = new Set<string>();
  private readonly methodDir: string;
  private readonly repos: RepoSource;
  private readonly live = new Map<string, Live>();
  /** Dev only: a step to hold each job before, for a check to change the job's branch first. One-shot. */
  private readonly holds = new Map<string, { step: ClaudeStep; release: () => void; released: Promise<void> }>();
  /** A MoveBase in progress per job: a step waits for it before it starts. */
  private readonly moving = new Map<string, Promise<void>>();
  /** The step each job is carrying out, Claude's or the app's: closing a job waits for it to end. */
  private readonly stepping = new Map<string, Promise<void>>();
  /** A worktree removal in progress per job (a closed or cleared job's). */
  private readonly removing = new Map<string, Promise<void>>();
  /** Each job's last read of its PR's merge state: when it started, and the read while it is going. */
  /** Merge-state reads going or last made, by `readKey`: a job's own key for its primary repo's PR, another for each extra repo's. */
  private readonly mergeReads = new Map<string, { at: number; going: Promise<boolean> | null }>();
  /** Each job's `gh pr merge` in progress, so Nick's Merge can wait for it and show gh's reason if it fails. */
  private readonly merges = new Map<string, Promise<void>>();
  /** Reads each armed job's PR every half minute while the app is up. */
  private armedTimer: NodeJS.Timeout | null = null;
  /** Runs autoClear every hour while the app is up. */
  private clearTimer: NodeJS.Timeout | null = null;
  /** Runs watchPrs every few minutes while the app is up. */
  private prTimer: NodeJS.Timeout | null = null;
  /** A watch round is going: the next tick waits for the one after it. */
  private watching = false;
  /** Looks again at deploys the checkout is stopping, every minute while the app is up. */
  private recheckTimer: NodeJS.Timeout | null = null;
  /** A re-check round is going: the next tick waits for the one after it. */
  private rechecking = false;
  /**
   * The job whose restart-self is waiting for the running steps to end, or null: no queued job starts meanwhile. Only
   * that job's deploy ends the hold.
   */
  private restartHeldBy: string | null = null;
  /** Holders whose wait Nick ended (Not now): their `restartWhenIdle` gives up at its next look. */
  private readonly holdsEnded = new Set<string>();
  /** Wakes each restart's wait for an early look (Restart now, Not now), instead of at its next poll. */
  private readonly wakers = new Set<() => void>();
  /** The deploy running or queued last for each checkout (by `repoKey`): the next one waits for it. */
  private readonly deploys = new Map<string, Promise<void>>();
  /** The mirror trunk follow running or queued last for each checkout (by `repoKey`): the next waits for it, so two fetches never meet. */
  private readonly mirrorRuns = new Map<string, Promise<void>>();
  /** Mirror retries in flight (`<job>:<remote>:<kind>`), so a double click pushes once. */
  private readonly mirrorRetries = new Set<string>();
  /** Processes interrupted jobs left running at startup, by job, until Nick resumes or cancels the job. */
  private readonly leftovers = new Map<string, { pid: number; identity: string }[]>();
  /** Who twg is signed in as: the owner named in notes, and the account a claim assigns to. Read once. */
  private jiraUser: Promise<{ accountId: string; name: string }> | null = null;
  /** The latest usage reading from any step's stream. */
  private usageReading: UsageReading | null = null;
  private port = 0;
  private depth = 0;
  private scheduling = false;
  private halted = false;

  constructor(private readonly opts: RunnerOptions) {
    this.store = opts.store;
    this.exec = opts.exec ?? realExec;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.methodDir = opts.methodDir ?? METHOD_DIR;
    this.repos = opts.repos ?? reposJson(opts.dataDir);
    this.server = new ApprovalServer(
      {
        decide: (jobId, approval, input) =>
          this.decide(jobId, approval, input).catch((err: unknown) => ({
            ...approval,
            reason: `the app couldn't decide it: ${err instanceof Error ? err.message : String(err)}`,
          })),
        requested: (jobId, approval) => {
          if (!this.live.has(jobId)) return 'No step of this job is running in ARIADNE.';
          const step = this.store.getJob(jobId)?.step ?? 'unknown';
          const refused = this.dispatch(jobId, { type: 'ApprovalRequested', approval });
          if (refused === null) this.store.approvalAsked({ ...approval, jobId, step, askedAt: this.now() });
          return refused;
        },
        timedOut: (jobId, approval, waitedMs) => {
          this.store.approvalAnswered(approval.id, this.now(), 'timed out');
          const live = this.live.get(jobId);
          if (!live) return;
          live.approvalTimedOut = approval.summary;
          live.approvalWaitedMs = waitedMs;
          live.claude?.kill();
        },
        // 5 minutes before the pause: a notification, the way any other news reaches Nick (main.ts noteActivity).
        nudge: (jobId) => {
          const job = this.store.getJob(jobId);
          if (job && this.live.has(jobId)) this.opts.notify?.(jobId, `${itemTitle(job)}: ${PAUSE_NUDGE_TEXT}`);
        },
      },
      () => this.approvalTimeout(),
      opts.extraRoute ?? null,
    );
  }

  /** How many sessions may run at once now: the port's number, or what its function says; the default with neither. */
  private slotCount(): number {
    const s = this.opts.slots;
    return (typeof s === 'function' ? s() : s) ?? DEFAULT_SLOTS;
  }

  /** How long a card waits now: the port's number, or what its function says. */
  private approvalTimeout(): number {
    const t = this.opts.approvalTimeoutMs;
    return typeof t === 'function' ? t() : t;
  }

  get serverPort(): number {
    return this.port;
  }

  /**
   * The environment steps run in, read each time: Setup puts the fresh Path into the app's own environment once a tool
   * is installed, and a step started after that must see it.
   */
  private get env(): NodeJS.ProcessEnv {
    return childEnv(this.opts.env ?? process.env);
  }

  /**
   * A job's session's environment: the steps' own, marked as that job's (`JOB_SESSION_VAR`), so ctl or the MCP server
   * started from inside it is refused by the control endpoint (core/reach.ts).
   */
  private jobEnv(jobId: string): NodeJS.ProcessEnv {
    return { ...this.env, [JOB_SESSION_VAR]: jobId };
  }

  /** The claude steps run with now, or null while it isn't installed. */
  private claude(): ClaudeCommand | null {
    const c = this.opts.claude;
    return typeof c === 'function' ? c() : c;
  }

  /**
   * Asks the tool behind a failure whether it is signed in. A hold when it says signed out or isn't installed; null
   * when it says signed in, or can't be asked (no probe): the failure is then an ordinary one.
   */
  private async holdFor(tool: SignInTool): Promise<SignInHold | null> {
    if (tool === 'claude') {
      const claude = this.claude();
      if (claude === null) return { tool, missing: true };
      let refusal: string | null;
      try {
        refusal = await checkSubscription(this.exec, claude, this.env);
      } catch {
        // The claude found at startup can't be started any more: uninstalled.
        return { tool, missing: true };
      }
      return refusal === null ? null : { tool, missing: false };
    }
    if (!this.opts.signInProbe) return null;
    const found = await this.opts.signInProbe(tool).catch(() => 'ok' as const);
    return found === 'ok' ? null : { tool, missing: found === 'missing' };
  }

  /** The tools some job is held on: Setup checks each of them every minute until it reports signed in. */
  heldOn(): SignInTool[] {
    const tools = new Set<SignInTool>();
    for (const job of this.store.allJobs()) {
      if (job.cleared === null) for (const hold of holdsOf(job)) tools.add(hold.tool);
    }
    return [...tools];
  }

  /**
   * A tool reports it is signed in (or installed) again: every job held on it carries on by itself. A stopped step
   * resumes and a failed Jira read is read again; a failed Jira write goes back to its card. Returns how many moved.
   */
  signedIn(tool: SignInTool): number {
    let moved = 0;
    for (const job of this.store.allJobs()) {
      if (holdOn(job, tool) !== null && this.dispatch(job.id, { type: 'SignedIn', tool }) === null) moved++;
    }
    return moved;
  }

  /**
   * Starts the app's side: the approval server, then picks up whatever was running when it last stopped. In a repo
   * that asks on startup, a job that was mid-step waits for Nick instead, and nothing of it is touched: a `claude` it
   * left running is only noted, to be ended when he chooses Resume or Cancel.
   */
  async start(): Promise<void> {
    this.port = await this.server.listen();
    const asks = (jobId: string): boolean => {
      const job = this.store.getJob(jobId);
      return job !== null && guardrailsOf(this.repos.config(job.repoPath)).askOnStartup;
    };
    const claudeFile = this.claude()?.file ?? null;
    // Time (18 Dec 2026): what the last run of the app left open ends where its last heartbeat was, and the stretch
    // since is a gap when it is long enough to be the app being off.
    const lastBeat = this.store.lastHeartbeat();
    for (const open of this.store.openIntervals()) this.store.closeInterval(open.id, closeAtOf(open.start, lastBeat));
    const gap = gapOf(lastBeat, this.now());
    if (gap !== null) this.store.addInterval(gap);
    this.store.setHeartbeat(this.now());
    // A tool card still up when the app stopped can't be answered now (its hook is gone): it ends where the app did, so it
    // neither reads as waiting for ever nor takes every later run's machine time out.
    for (const a of this.store.allApprovals()) {
      if (a.answeredAt === null) this.store.approvalAnswered(a.id, closeAtOf(a.askedAt, lastBeat), 'denied: the app stopped');
    }
    for (const run of this.store.unfinishedRuns()) {
      // With no claude found, a left-behind process can't be told from another program: it is left alone.
      if (run.pid !== null && claudeFile !== null) {
        if (!asks(run.jobId)) killIfStill(run.pid, claudeFile);
        else this.noteLeftover(run.jobId, run.pid, claudeFile);
      }
      // Its machine time stops where the app last said it was running, not at this start.
      this.endRun(run.id, 'interrupted', {}, { machineEnd: closeAtOf(run.startedAt, lastBeat) });
    }
    for (const job of this.store.allJobs()) {
      // A Jira write or read, or a new repo's remote, the app was making when it stopped is handed back to Nick.
      const makingRemote = job.waiting?.kind === 'create-remote' && job.waiting.state === 'creating';
      const deploying = deploysOf(job).some((d) => d.deploy.state === 'running');
      const addingPhase = job.waiting?.kind === 'approve-phase' && job.waiting.state === 'adding';
      const merging = (job.merging ?? null) !== null || extrasOf(job).some((x) => (x.pr?.merging ?? null) !== null);
      if (job.running || makingRemote || deploying || addingPhase || merging || job.jiraWrites.some((w) => w.state === 'writing' || (w.revising ?? false))) {
        this.dispatch(job.id, { type: asks(job.id) ? 'Interrupted' : 'AppRestarted' });
      }
    }
    // A triage's code fix whose carry-on the app stopped in the middle of (the product read, or the add) has no job and no card:
    // it gets the which-repo card, never a job of its own accord (the add may have been saved before TriageHandedOn). Not now
    // (`carryLater`) is respected, and only a triage that ended in the last day is looked at, so an older one Nick dealt with
    // by hand isn't raised again. The day runs from when the carry-on began: for a bulk triage that is Nick's Approve
    // (`triageReview.at`), not the verdict's arrival, which the review list may leave a day or more before it.
    const recent = Date.parse(this.now()) - 24 * 60 * 60 * 1000;
    for (const job of this.store.allJobs()) {
      if (!triageCarriesOn(job) || job.waiting !== null || job.carryLater === true || job.cleared !== null) continue;
      if (Date.parse(job.triageReview?.at ?? job.stageSince) < recent) continue;
      let names: string[] = [];
      try {
        names = this.repos.list().map((r) => r.name);
      } catch {
        // The card still asks; Add a repo can fix the list.
      }
      this.dispatch(job.id, { type: 'TriageRepoAsked', candidates: names, why: `the app stopped before ${job.ticketKey}'s code fix could start` });
    }
    // A card still waiting on Nick starts a new waiting interval now: the old one ended where the app did.
    for (const job of this.store.allJobs()) this.syncWait(job);
    this.schedule();
    // Done jobs older than 7 days clear themselves: now, and every hour while the app is up.
    this.autoClear();
    this.clearTimer = setInterval(() => this.autoClear(), this.opts.autoClearEveryMs ?? AUTO_CLEAR_EVERY_MS);
    this.clearTimer.unref();
    // Open PRs are asked about every few minutes: a merge marks the job merged, then deploys it by the repo's recipe.
    this.prTimer = setInterval(() => void this.watchPrs(), this.opts.prWatchEveryMs ?? PR_WATCH_EVERY_MS);
    this.prTimer.unref();
    // A deploy the checkout is stopping is looked at again every minute: the card clears when the checkout does.
    this.recheckTimer = setInterval(() => void this.recheckDeploys(), this.opts.deployRecheckEveryMs ?? DEPLOY_RECHECK_EVERY_MS);
    this.recheckTimer.unref();
    // A job Nick armed with Merge when checks pass is read more often, so it merges soon after its checks pass.
    this.armedTimer = setInterval(() => this.watchArmed(), this.opts.mergeWatchEveryMs ?? MERGE_WATCH_EVERY_MS);
    this.armedTimer.unref();
  }

  /**
   * One round of the PR watch: each job sitting at an open GitHub PR (stage pr, a PR link, no step running, not
   * cleared) is asked about with `gh pr view`. A merged one gets PrMerged with its merge commit, exactly as It is
   * merged does; open, closed unmerged or a failed read change nothing, and the next round asks again. A job at a TFS
   * PR is read with git alone (`tfsMergeOf`): its branch commit in the trunk fetched from its PR remote is merged.
   */
  async watchPrs(): Promise<void> {
    if (this.watching || this.halted) return;
    this.watching = true;
    try {
      for (const job of this.store.allJobs()) {
        if (job.stage !== 'pr' || job.prUrl === null || job.running || job.step !== null || job.cleared !== null) continue;
        // A job across repos is done only when every repo's PR has merged: each is read, and the job is marked merged on the last one
        // (the merge chain, with each repo's deploy, is MR8's).
        if (extrasOf(job).length > 0) {
          await this.watchRepoPrs(job);
          if (this.halted) return;
          continue;
        }
        const host = hostOf(job.prUrl);
        if (host === 'tfs') {
          const tfs = await this.tfsMerge(job).catch(() => null);
          if (this.halted) return;
          if (tfs?.merged && tfs.sha !== null) this.dispatch(job.id, { type: 'PrMerged', sha: tfs.sha });
          continue;
        }
        if (host !== 'github') continue;
        const state = await prMergeState(this.exec, existsSync(job.repoPath) ? job.repoPath : undefined, job.prUrl).catch(() => null);
        if (this.halted) return;
        if (state?.merged) this.dispatch(job.id, state.sha === null ? { type: 'PrMerged' } : { type: 'PrMerged', sha: state.sha });
      }
    } finally {
      this.watching = false;
    }
  }

  /**
   * One round of the PR watch for a job across repos: every repo's PR not yet merged is read for its merge, each on its own host (GitHub with
   * gh, TFS with git), and each one seen merged is recorded on its own repo (PrMerged with that repo and its merge commit). The job is Done
   * only once every repo is merged and deployed (the machine's rule), so one merged and another open changes nothing else here.
   */
  private async watchRepoPrs(job: Job): Promise<void> {
    for (const s of this.repoSlots(job)) {
      const url = prOf(job, s.extra).url;
      if (url === null || repoMerged(this.mustGetJob(job.id), s.extra)) continue;
      const host = hostOf(url);
      let seen: { merged: boolean; sha: string | null } | null;
      if (host === 'tfs') seen = await this.tfsMerge(job, s.extra).catch(() => null);
      else if (host === 'github') seen = await prMergeState(this.exec, existsSync(s.row.repoPath ?? job.repoPath) ? (s.row.repoPath ?? job.repoPath) : undefined, url).catch(() => null);
      else continue;
      if (this.halted) return;
      if (!seen?.merged) continue;
      const on = s.extra === null ? {} : { repo: s.extra };
      this.dispatch(job.id, seen.sha === null ? { type: 'PrMerged', ...on } : { type: 'PrMerged', sha: seen.sha, ...on });
    }
  }

  /** The remote the job's PR goes to (repos.json `prRemote`, or origin). Throws, naming it, on a name that isn't plain. */
  private prRemote(job: Job): string {
    return prRemoteOf(this.repos.config(job.repoPath));
  }

  /** A TFS job's merge, read with git in its worktree, after any merge-state read there (so two fetches don't meet). */
  private async tfsMerge(job: Job, repo: string | null = null): Promise<{ merged: boolean; sha: string | null }> {
    const w = repo === null ? this.store.getWorkspace(job.id) : this.rowOf(job, repo);
    if (!w || !existsSync(w.worktree)) throw new Error("the job's worktree is gone");
    await this.mergeReads.get(readKey(job.id, repo))?.going;
    return tfsMergeOf(this.exec, w, repo === null ? this.prRemote(job) : this.remoteOfExtra(job, repo));
  }

  /** The row of one extra repo of a job across repos (its name ignoring case), or null. */
  private rowOf(job: Job, repo: string): Workspace | null {
    return this.store.getWorkspaces(job.id).find((r) => r.repo !== undefined && r.repo.toLowerCase() === repo.toLowerCase()) ?? null;
  }

  /** The git remote an extra repo's PR goes to, as the job stored it (repos.json's `prRemote` when the repo was added to the job). */
  private remoteOfExtra(job: Job, repo: string): string {
    const x = extraNamed(job, repo);
    if (x === null) throw new Error(`the job has no repo ${repo}`);
    return x.prRemote;
  }

  /**
   * The repos of a job across repos as the PR steps work through them, in the owner's merge order: each with its row (worktree,
   * branch, base), the remote its PR goes to, and `extra`, its name when it is an extra and null for the primary (as events carry it).
   * The order is the stored `after` chain, never a guess; a chain with a loop (which plan approval refuses) falls back to the row order.
   */
  private repoSlots(job: Job): RepoSlot[] {
    const items = this.store.getWorkspaces(job.id).map((row) => {
      if (row.repo === undefined) return { name: folderNameOf(row), extra: null, row, remote: this.prRemote(job), after: null as string | null };
      const x = extraNamed(job, row.repo);
      if (x === null) throw new Error(`the job's workspace for ${row.repo} is not one of its repos`);
      return { name: x.name, extra: x.name as string | null, row, remote: x.prRemote, after: x.after };
    });
    if (!items.some((i) => i.extra === null)) throw new Error('the job has no primary workspace');
    return mergeOrder(items) ?? items;
  }

  /**
   * Why the order the owner fixed (`ExtraRepo.after`, never what a step proposes) can't stand, or null: a repo whose deploy recipe
   * restarts ARIADNE must merge last. Read fresh from repos.json, as the deploy will read it, and judged as `followOf` does (an installed
   * copy ships a restart by release, so it merges nothing that restarts); a recipe that doesn't read isn't taken to restart.
   */
  private orderProblemOf(job: Job, rows: Workspace[]): string | null {
    const repos = rows.map((row) => {
      const x = row.repo === undefined ? null : extraNamed(job, row.repo);
      let restarts = false;
      try {
        const recipe = recipeOf(this.repos.config(row.repoPath ?? job.repoPath));
        restarts = this.opts.updatesByRelease !== true && (recipe?.steps.some((s) => s.type === 'restart-self') ?? false);
      } catch {
        /* a recipe that doesn't read fails on its own deploy card */
      }
      return { name: folderNameOf(row), after: x?.after ?? null, restarts };
    });
    return restartOrderProblem(repos);
  }

  /** The row Bring up to date works in: the extra repo the job names, else the primary's (`primary`). */
  private updateRowOf(job: Job, primary: Workspace): Workspace {
    if (job.updateRepo === undefined) return primary;
    const row = this.rowOf(job, job.updateRepo);
    if (row === null) throw new Error(`the job has no worktree for ${job.updateRepo}`);
    return row;
  }

  /** Keeps one repo's PR on the job the moment it is made (RepoPrOpened), so a failure on the next repo's loses none. */
  private recordRepoPr(jobId: string, repo: string | null, prUrl: string, prDraft: PrDraft | null = null): void {
    const refused = this.dispatch(jobId, prDraft === null ? { type: 'RepoPrOpened', repo, prUrl } : { type: 'RepoPrOpened', repo, prUrl, prDraft });
    if (refused !== null) throw new Error(refused);
  }

  /**
   * open-pr for a job across repos (D41, MR7): one PR per repo in the owner's order, each through its own host (gh, az, or TFS's REST
   * path with its own fallback draft). A repo that already has a PR on the job is kept as it is; on a carry-on (`pushBranch` false) a PR
   * already open from the branch is taken over, and only a branch not pushed is pushed. Each PR is recorded as it is made. Titles end
   * "(n of m: <repo>)" and each body names the siblings in words (`repoPrText`). The review has passed by now: the machine starts this
   * step only from a clean review (or Nick's open-anyway).
   */
  private async openRepoPrs(job: Job, pushBranch: boolean, openFindings: number): Promise<StepCheck> {
    const slots = this.repoSlots(job);
    const primary = slots.find((s) => s.extra === null) as RepoSlot;
    // The mirrors are read first: a bad setting stops the step before anything is pushed. Per-repo mirror issues are the merge chain's (MR8).
    const mirrors = mirrorsOf(this.repos.config(job.repoPath));
    for (const s of slots) {
      if (s.extra !== null && mirrorsOf(this.repos.config(s.row.repoPath ?? job.repoPath)).length > 0) {
        throw new Error(`${s.name} has mirrors in repos.json, and mirrors on an extra repo of a job across repos aren't supported yet: take them off, then Resume`);
      }
    }
    const handover = jobFolderOf(primary.row);
    const names = slots.map((s) => s.name);
    for (const [index, s] of slots.entries()) {
      const now = this.mustGetJob(job.id);
      if (prOf(now, s.extra).url !== null) continue;
      let push = pushBranch;
      if (!pushBranch) {
        const seen = await checkPr(this.exec, s.row, s.remote);
        if (seen.prUrl !== null) {
          this.recordRepoPr(job.id, s.extra, seen.prUrl);
          continue;
        }
        push = !seen.branchPushed;
      }
      if (push) this.markPushed(job.id, s.extra);
      const text = repoPrText(handover, now, openFindings, names, index);
      const { prUrl, fallbackWhy } = await openPr(this.exec, s.row, now, push, openFindings, s.remote, text);
      if (push && s.extra === null) await this.pushToMirrors(job.id, s.row, mirrors);
      // On TFS the app makes the PR itself; only when it couldn't is the link its create-PR page, and this repo's draft is kept for it.
      this.recordRepoPr(job.id, s.extra, prUrl, fallbackWhy === undefined ? null : { ...text, why: fallbackWhy });
    }
    return { prUrl: this.mustGetJob(job.id).prUrl };
  }

  /** check-pr for a job across repos: each repo's branch and open PR, the primary's as the step always gives it and each extra's in order. */
  private async checkRepoPrs(job: Job): Promise<StepCheck> {
    let primary: { branchPushed: boolean; prUrl: string | null } = { branchPushed: false, prUrl: null };
    const repoChecks: NonNullable<StepCheck['repoChecks']> = [];
    for (const s of this.repoSlots(job)) {
      const seen = await checkPr(this.exec, s.row, s.remote);
      if (s.extra === null) primary = seen;
      else repoChecks.push({ repo: s.name, ...seen });
    }
    return { branchPushed: primary.branchPushed, prUrl: primary.prUrl, repoChecks };
  }

  /** Reads the job's ticket and drafts the moment's Jira writes, for Nick to approve one by one. */
  private async proposeJira(jobId: string, moment: JiraMoment): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) return;
    // The other parts are read before any await: each part's merge is dispatched in turn, so reading here means only the
    // last one to merge sees every other part merged. After twg's read, two parts merged together would both resolve.
    const parts = partsPlan(this.opts.ticketParts?.(job) ?? []);
    try {
      this.jiraUser ??= jiraMe(this.exec);
      const facts = await readFacts(this.exec, job, await this.jiraUser);
      const at = new Date(this.now());
      const today = `${String(at.getDate()).padStart(2, '0')}/${String(at.getMonth() + 1).padStart(2, '0')}`;
      const finding = moment === 'finding' ? this.findingText(job) : moment === 'verdict' && job.outcome?.kind === 'verdict' ? verdictComment(job.outcome.verdict) : null;
      this.dispatch(jobId, { type: 'JiraWritesProposed', moment, writes: draftWrites(moment, facts, job.prUrl, today, finding, parts, this.prLinksOf(job)) });
    } catch (err) {
      this.jiraUser = null;
      const reason = err instanceof Error ? err.message : String(err);
      // twg is asked whether it is signed in, rather than its error read: signed out puts the sign-in card on the job.
      const hold = await this.holdFor('twg');
      if (this.halted) return;
      this.dispatch(jobId, hold === null ? { type: 'JiraReadFailed', moment, reason } : { type: 'JiraReadFailed', moment, reason, signIn: hold });
    }
  }

  /**
   * A job across repos: every repo's PR link in the owner's merge order, for Jira's one set of writes (docs/multi-repo.md, "Jira once").
   * Null for any other job, so a single-repo job drafts exactly what it always did. The order is the stored `after` chain (the chain
   * itself is gone once the job is Done, when the merged note asks); rows that can't be read fall back to the primary then the extras as stored.
   */
  private prLinksOf(job: Job): string[] | null {
    if (extrasOf(job).length === 0) return null;
    let slots: (string | null)[];
    try {
      slots = this.repoSlots(job).map((s) => s.extra);
    } catch {
      slots = [null, ...extrasOf(job).map((x) => x.name)];
    }
    return slots.map((s) => prOf(job, s).url).filter((u): u is string => u !== null && u !== '');
  }

  /** finding.md as the card shows it, in the job's folder, cut at `FINDING_MAX` characters with a line saying so. */
  private findingText(job: Job): string | null {
    const folder = this.store.getWorkspace(job.id)?.worktree;
    const text = folder ? readHandover(folder, 'finding.md') : null;
    if (text === null) return null;
    return text.length > FINDING_MAX ? `${text.slice(0, FINDING_MAX)}\n\n(ARIADNE cut this finding at ${FINDING_MAX} characters: the whole of it is in the job's finding.md.)` : text;
  }

  /**
   * The job ended handed off: commit what is on its branch so none is lost, put where it is into handoff.md (written from
   * the brief and plan when the agent didn't write one), and tell the machine. Nothing is removed and nothing is pushed.
   * An investigation has no worktree or branch: only its handoff.md, which the agent wrote.
   */
  private async handOff(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    const w = this.store.getWorkspace(jobId);
    if (!job || job.outcome?.kind !== 'handoff') return;
    let branch: { name: string; sha: string | null } | null = null;
    try {
      if (w && w.branch !== '' && existsSync(w.worktree)) {
        await commitWork(this.exec, w, 'hand off');
        const sha = await branchHead(this.exec, w);
        if (sha !== w.baseCommit) branch = { name: w.branch, sha };
      }
      // A job with extra repos: each extra's work is committed too, so clearing the job (which removes every worktree) loses
      // none of it. Their branches stay, as the primary's does: clean-up never deletes a handed-off job's branch.
      for (const x of this.store.getWorkspaces(jobId)) if (x.repo !== undefined && existsSync(x.worktree)) await commitWork(this.exec, x, 'hand off');
      if (w && existsSync(w.worktree)) writeHandoff(w.worktree, job, branch, w.branch !== '' ? repoNameOf(job.repoPath, this.repos.config(job.repoPath)) : null);
    } catch (err) {
      this.opts.notify?.(jobId, `couldn't commit or describe the work for the hand off: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.halted) return;
    this.dispatch(jobId, { type: 'HandedOff', branch });
  }

  private async writeJira(jobId: string, write: JiraWrite): Promise<void> {
    try {
      this.dispatch(jobId, { type: 'JiraWriteEnded', id: write.id, ok: true, result: await writeJira(this.exec, write) });
    } catch (err) {
      const result = err instanceof Error ? err.message : String(err);
      const hold = await this.holdFor('twg');
      if (this.halted) return;
      this.dispatch(jobId, hold === null ? { type: 'JiraWriteEnded', id: write.id, ok: false, result } : { type: 'JiraWriteEnded', id: write.id, ok: false, result, signIn: hold });
    }
  }

  /**
   * Nick's follow-up on a drafted note or comment: one resumed run of the session that read the ticket, in the job's
   * worktree, with Read, Grep and Glob only (`reviseArgs`), so it can only answer with text. It is not a step: it never
   * sets `job.running`, takes no card and touches no live record. The app sends `JiraWriteRevised` from its reply; the
   * model has no way to send an event, to approve, post or skip, or to run twg. It is recorded as an understand run (the
   * step whose session drafted the text, on that step's model and effort), so the job's runs and Today's cost count it.
   */
  private async reviseJira(jobId: string, e: { id: string; text: string; instruction: string }): Promise<void> {
    const revised = async (): Promise<RevisedText> => {
      const job = this.store.getJob(jobId);
      const write = job?.jiraWrites.find((w) => w.id === e.id);
      if (!job || !write) return { ok: false, reason: 'the draft is gone from the job' };
      const claude = this.claude();
      if (claude === null) return { ok: false, reason: "claude isn't installed: install it from the Setup screen, then ask again" };
      let refusal: string | null;
      try {
        refusal = await checkSubscription(this.exec, claude, this.env);
      } catch (err) {
        return { ok: false, reason: `claude can't be started: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (refusal !== null) return { ok: false, reason: `${refusal}: sign in again on the Setup screen, then ask again` };
      const session = job.sessions.author;
      if (session === null) return { ok: false, reason: "the session that drafted this isn't there to resume: edit the text by hand" };
      const worktree = this.store.getWorkspace(jobId)?.worktree;
      if (!worktree || !existsSync(worktree)) return { ok: false, reason: "the job's worktree is gone, so its session can't be resumed: edit the text by hand" };
      const dir = join(this.opts.dataDir, 'settings');
      mkdirSync(dir, { recursive: true });
      const settingsFile = join(dir, `${jobId}-revise.json`);
      writeFileSync(settingsFile, JSON.stringify(reviseSettings(), null, 2));
      const model = modelFor('understand', job, this.stepModels());
      const runId = this.store.startRun(jobId, 'understand', session, this.now());
      this.store.setRunClaude(runId, claude.file, claude.version ?? null);
      this.store.setRunModel(runId, model.model, model.effort);
      let refused: string | null = null;
      const running = startClaude(claude, reviseArgs({ sessionId: session, model: model.model, effort: model.effort, settingsFile }), {
        cwd: worktree,
        env: this.jobEnv(jobId),
        prompt: revisePrompt(write, e.text, e.instruction),
        onInit: (init) => {
          if (this.halted) return;
          this.store.setRunApiKeySource(runId, init.apiKeySource);
          if (init.model !== null) this.store.setRunModelUsed(runId, init.model);
          if (init.apiKeySource !== 'none') {
            refused = `the revision ran with apiKeySource "${init.apiKeySource}", not the claude.ai login, so the app ended it`;
            running.kill();
          }
        },
      });
      if (running.pid !== undefined) this.store.setRunPid(runId, running.pid);
      const result = await running.done;
      if (this.halted) return { ok: false, reason: 'the app is stopping' };
      const reply = reviseReply(result.result, result.stderrTail);
      // The card it revises is Nick's to answer meanwhile, but the revision itself is the machine working: no wait is taken out.
      this.endRun(
        runId,
        refused === null && reply.ok ? 'finished' : 'failed',
        {
          durationMs: result.result?.durationMs ?? null,
          numTurns: result.result?.numTurns ?? null,
          costUsd: result.result?.costUsd ?? null,
          usage: result.result?.usage,
          modelUsage: result.result?.modelUsage ?? null,
        },
        { ignoreWaits: true },
      );
      return refused !== null ? { ok: false, reason: refused } : reply;
    };
    let outcome: RevisedText;
    try {
      outcome = await revised();
    } catch (err) {
      outcome = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    if (this.halted) return;
    this.dispatch(jobId, { type: 'JiraWriteRevised', id: e.id, ...outcome });
  }

  /** A `claude` an interrupted job left running, if it is still the one the app started. */
  private noteLeftover(jobId: string, pid: number, claudeFile: string): void {
    const want = basename(claudeFile).toLowerCase().replace(/\.exe$/, '');
    const identity = processIdentity(pid);
    if (identity === null || identity.split('|')[0]?.replace(/\.exe$/, '') !== want) return;
    this.leftovers.set(jobId, [...(this.leftovers.get(jobId) ?? []), { pid, identity }]);
  }

  /** Ends what an interrupted job left running, before anything of the job carries on or is removed. */
  private endLeftovers(jobId: string): void {
    for (const p of this.leftovers.get(jobId) ?? []) killIfSame(p.pid, p.identity);
    this.leftovers.delete(jobId);
  }

  /** Quits: ends running steps. They carry on from their sessions when the app starts again. */
  stop(): void {
    // Time: quitting closes what is open at this moment, and is the last heartbeat. A card still waiting opens a new
    // interval when the app starts again; the stretch between is a gap.
    if (!this.halted) {
      const at = this.now();
      for (const open of this.store.openIntervals()) this.store.closeInterval(open.id, closeAtOf(open.start, at));
      this.store.setHeartbeat(at);
    }
    this.halted = true;
    this.stopClearTimer();
    for (const live of this.live.values()) live.claude?.kill();
    this.server.close();
  }

  /** Stops as a crash would: running steps are left running. Only for testing a restart. */
  halt(): void {
    this.halted = true;
    this.stopClearTimer();
    this.server.close();
  }

  private stopClearTimer(): void {
    if (this.clearTimer !== null) clearInterval(this.clearTimer);
    this.clearTimer = null;
    if (this.prTimer !== null) clearInterval(this.prTimer);
    this.prTimer = null;
    if (this.recheckTimer !== null) clearInterval(this.recheckTimer);
    this.recheckTimer = null;
    if (this.armedTimer !== null) clearInterval(this.armedTimer);
    this.armedTimer = null;
  }

  /**
   * Adds a job. Its base is the repo's trunk (repos.json, or origin's HEAD branch) unless one is given, never the
   * branch checked out locally. The card shows it from the start; BaseChanged moves it until the build starts. A job
   * given a wait (a new repo's create-remote card) waits on Nick from the start, and isn't started until it clears.
   */
  async add(input: Omit<NewJob, 'baseBranch'> & { baseBranch?: string }): Promise<Job> {
    // The id goes into a branch name, a URL and a hook command: letters, digits, - and _ only.
    if (!/^[\w-]+$/.test(input.id)) throw new Error(`job id "${input.id}" may only use letters, digits, - and _`);
    // A job with no repo (an investigation, a planning job) has no trunk either.
    const config = input.repoPath === '' ? null : this.repos.config(input.repoPath);
    const baseBranch = input.baseBranch ?? (config === null ? '' : await resolveTrunk(this.exec, input.repoPath, config, prRemoteOf(config)));
    const job = createJob({ ...input, baseBranch }, this.now());
    this.store.saveJob(job);
    // A job that starts with a card (a new repo's, a planned job's questions) waits from now.
    this.syncWait(job);
    if (job.waiting) this.opts.notify?.(job.id, `waits on you: ${describeWait(job.waiting)}`);
    this.opts.onChange?.(job);
    this.schedule();
    return this.store.getJob(job.id) ?? job;
  }

  /**
   * "New repo…": makes the repo locally (`<data>/work/repos/<name>`, one starter commit on main), then adds the job in
   * it, waiting on the card that asks before anything remote is made. Throws with why if the repo can't be made.
   */
  async addNewRepo(input: Omit<NewJob, 'repoPath' | 'baseBranch' | 'waiting'>, spec: NewRepoSpec): Promise<Job> {
    if (!/^[\w-]+$/.test(input.id)) throw new Error(`job id "${input.id}" may only use letters, digits, - and _`);
    const repoPath = await createLocalRepo(this.exec, this.opts.dataDir, spec, input.request);
    // The base is given: with no origin yet, the trunk can't be read from it.
    return this.add({ ...input, repoPath, baseBranch: 'main', waiting: { kind: 'create-remote', state: 'asking', error: null, ...spec } });
  }

  /**
   * A single-ticket triage's code fix carries on (the `StartFromTriage` effect): the repo is certain when exactly one repo serves
   * the ticket's product, and the ticket job is added there at once; otherwise one card on the triage asks which repo (candidates:
   * the product's repos, else every known repo). Re-reads the job and does nothing unless it still carries on, so a replay can't
   * start a second job. Never throws.
   */
  private async startFromTriage(jobId: string): Promise<void> {
    try {
      const job = this.store.getJob(jobId);
      if (!job || !triageCarriesOn(job) || job.waiting?.kind === 'triage-repo' || job.ticketKey === null) return;
      const key = job.ticketKey;
      let known: RepoEntry[];
      try {
        known = this.repos.list();
      } catch (err) {
        this.dispatch(jobId, { type: 'TriageRepoAsked', candidates: [], why: `couldn't read the repo list: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      let product: string | null = null;
      let readFailed = false;
      const read = this.opts.ticketProduct;
      if (read === undefined || (this.opts.jiraAccountHold?.() ?? null) !== null) readFailed = true;
      else {
        try {
          product = await read(key);
        } catch {
          readFailed = true;
        }
      }
      let serving: RepoEntry[] = [];
      if (product !== null && !readFailed) {
        const wanted = product.toLowerCase();
        serving = known.filter((r) => {
          try {
            return (this.repos.config(r.path).products ?? []).some((p) => p.toLowerCase() === wanted);
          } catch {
            return false;
          }
        });
      }
      const only = serving.length === 1 ? serving[0] : undefined;
      if (only) {
        const said = await this.startTriageJob(jobId, only);
        if (said === null || said === CARRYING_ON) return;
        this.dispatch(jobId, { type: 'TriageRepoAsked', candidates: [only.name], why: `${key}'s code fix couldn't start in ${only.name}: ${said}` });
        return;
      }
      const why = readFailed
        ? `couldn't read ${key}'s product`
        : product === null
          ? `${key} has no product`
          : serving.length === 0
            ? `${key} is about ${product}, and no repo serves it yet`
            : `${key} is about ${product}, and more than one repo serves it`;
      this.dispatch(jobId, { type: 'TriageRepoAsked', candidates: (serving.length > 1 ? serving : known).map((r) => r.name), why });
    } catch {
      // Never throws: a triage that can't carry on stays as it is, and the box starts the ticket job by hand.
    }
  }

  /** Adds the ticket job for a triage's code fix in `repo`, then records it on the triage. Returns why not, or null. */
  private async startTriageJob(jobId: string, repo: RepoEntry): Promise<string | null> {
    const job = this.store.getJob(jobId);
    if (!job || !triageCarriesOn(job) || job.ticketKey === null) return 'that triage has no code fix to carry on';
    // `add` awaits git before `TriageHandedOn` records the job, so a second call arriving meanwhile would pass the checks above:
    // one carry-on per triage at a time.
    if (this.carrying.has(jobId)) return CARRYING_ON;
    this.carrying.add(jobId);
    try {
      return await this.addTriageJob(job, job.ticketKey, repo);
    } finally {
      this.carrying.delete(jobId);
    }
  }

  private async addTriageJob(job: Job, key: string, repo: RepoEntry): Promise<string | null> {
    const jobId = job.id;
    const verdict = job.outcome?.kind === 'verdict' ? job.outcome.verdict : null;
    let added: Job;
    try {
      added = await this.add({
        id: newJobId(job.ticketKey),
        kind: 'ticket',
        ticketKey: job.ticketKey,
        repoPath: repo.path,
        title: job.title ?? ticketTitle(key, job.summary),
        summary: job.summary,
        request: `${key} · code fix from triage: ${verdict?.nextStep ?? job.summary ?? 'see the triage'}`,
      });
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return this.dispatch(jobId, { type: 'TriageHandedOn', jobId: added.id, repoName: repo.name });
  }

  /**
   * The which-repo card's Start there: the ticket job starts in the repo Nick picked, which must be one the repo list names.
   * Refused unless the triage waits on that card (so a second press, or one for a job that moved on, adds nothing). Returns why
   * not, or null.
   */
  async startTriageIn(jobId: string, repoPath: string): Promise<string | null> {
    const job = this.store.getJob(jobId);
    if (!job || job.waiting?.kind !== 'triage-repo' || !triageCarriesOn(job)) return 'That triage is no longer waiting for a repo.';
    let repo: RepoEntry | undefined;
    try {
      repo = this.repos.list().find((r) => repoKey(r.path) === repoKey(repoPath));
    } catch (err) {
      return `Couldn't read the repo list: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!repo) return "That isn't a repo ARIADNE knows.";
    return this.startTriageJob(jobId, repo);
  }

  /** twg's account changed (or was confirmed): the next draft reads who twg is again, so a claim assigns to them. */
  jiraAccountChanged(): void {
    this.jiraUser = null;
  }

  /** Feeds an event to a job. Returns null, or why the event does not apply. */
  dispatch(jobId: string, event: JobEvent): string | null {
    if (this.halted) return 'the app is stopping';
    const before = this.store.getJob(jobId);
    if (!before) return `no job ${jobId}`;
    if (event.type === 'JiraWriteApproved') {
      // Only a write waits on twg's account; Read again only reads.
      const hold = this.opts.jiraAccountHold?.() ?? null;
      if (hold !== null && nextJiraWrite(before)?.kind !== 'read') return hold;
    }
    const t = transition(before, event, this.now());
    if (t.rejected !== null) return t.rejected;
    this.store.saveJob(t.job);
    this.syncWait(t.job);
    this.opts.onChange?.(t.job);
    if (before.stage !== 'done' && t.job.stage === 'done') {
      try {
        this.opts.onJobEnded?.(t.job);
      } catch {
        // The host's own business: a failure there never stops the job's moves.
      }
    }
    this.depth++;
    try {
      for (const effect of t.effects) this.carryOut(before, t.job, effect);
    } finally {
      this.depth--;
    }
    if (this.depth === 0) this.schedule();
    return null;
  }

  /**
   * Dev only, for checks: the job's next run of `step` waits until release(), before it touches anything. The
   * planted-bug check holds the review, commits a bug to the job's branch, then releases. Holds live in memory.
   */
  hold(jobId: string, step: ClaudeStep): string | null {
    if (!this.store.getJob(jobId)) return `no job ${jobId}`;
    let release = (): void => {};
    const released = new Promise<void>((r) => (release = r));
    this.holds.get(jobId)?.release();
    this.holds.set(jobId, { step, release, released });
    return null;
  }

  release(jobId: string): string | null {
    const hold = this.holds.get(jobId);
    if (!hold) return `no hold on ${jobId}`;
    this.holds.delete(jobId);
    hold.release();
    return null;
  }

  /**
   * Nick's message to a job's running step, from the card's message box. It joins the session's current turn after
   * the tool that is running, or starts a new turn if the last one has ended (docs/claude-cli.md).
   */
  sendMessage(jobId: string, text: string): string | null {
    if (!this.store.getJob(jobId)) return `no job ${jobId}`;
    if (!text.trim()) return 'the message is empty';
    const claude = this.live.get(jobId)?.claude;
    if (!claude) return 'no step of this job is running, so there is no session to tell';
    if (!claude.send(text)) return 'the step had just ended, so the message did not reach it';
    this.opts.notify?.(jobId, 'message sent to the running step');
    return null;
  }

  /**
   * The folder and session to carry the job on by hand: the step's own, or from the PR on, the builder's. Otherwise
   * why not: while a step runs (two processes on one session would both write to it), before any session has
   * started, or once the job is closed and its worktrees are gone.
   */
  sessionPlace(jobId: string): SessionPlace | string {
    const job = this.store.getJob(jobId);
    if (!job) return `no job ${jobId}`;
    if (job.closed) return `the job ended (${job.closed.reason}) and its worktrees were removed`;
    if (job.cleared) return 'the job was cleared from the board and its worktrees were removed';
    if (job.running) return 'a step is running: open its session once it has ended';
    const w = this.store.getWorkspace(jobId);
    // At the PR, the step left on the job is the reviewer's, but the code is the builder's. Bring up to date's own
    // session is the one to open while it waits on Nick (it waits in Building; a job saved before that, at the PR).
    const atPr = (job.stage === 'pr' && job.step !== 'update') || job.stage === 'done';
    const sessionId = atPr ? (job.sessions.builder ?? job.sessions.author) : (job.stepSessionId ?? job.sessions.builder ?? job.sessions.author);
    if (!w || sessionId === null) return 'no session has started yet';
    const isReview = !atPr && sessionId === job.stepSessionId && (job.step === 'review' || job.step === 'recheck');
    // A finished review's copy is gone (findings left after the recheck): the builder's session is the one to open.
    if (isReview && !existsSync(reviewDirOf(w))) {
      const builder = job.sessions.builder ?? job.sessions.author;
      return builder === null ? 'no session has started yet' : { folder: w.worktree, sessionId: builder, model: this.lastModelOf(jobId, builder) };
    }
    const folder = isReview ? reviewDirOf(w) : w.worktree;
    if (!existsSync(folder)) return `the session's folder is gone: ${folder}`;
    return { folder, sessionId, model: this.lastModelOf(jobId, sessionId) };
  }

  /** The model and effort a session's latest run was started with, or null for runs saved before them. */
  private lastModelOf(jobId: string, sessionId: string): StepModel | null {
    const run = this.store.runsFor(jobId).filter((r) => r.sessionId === sessionId && r.model !== null).at(-1);
    return run?.model && isEffort(run.effort) ? { model: run.model, effort: run.effort } : null;
  }

  /** The job's worktree, where its handover files are. Null before it is made, and once it is removed. */
  worktreeOf(jobId: string): string | null {
    const worktree = this.store.getWorkspace(jobId)?.worktree ?? null;
    return worktree !== null && existsSync(worktree) ? worktree : null;
  }

  /** Each running step's signs of life, by job. A copy: a job whose step has ended has no entry. */
  activity(): Record<string, StepActivity> {
    const all: Record<string, StepActivity> = {};
    for (const [jobId, live] of this.live) {
      all[jobId] = { lastEventAt: live.activity.lastEventAt, calls: live.activity.calls.map((c) => ({ ...c })) };
    }
    return all;
  }

  /**
   * Keeps the job's waiting interval true to the card it waits on (src/core/time.ts): one row opens when a card is raised
   * and closes when it ends, a card of another kind (or another write) closes the first and opens the second. Tool
   * approvals are not here: the approvals record holds their times. ARIADNE's own clock only; nothing is asked of a session.
   */
  private syncWait(job: Job): void {
    const card = waitCardOf(job);
    const open = this.store.openIntervals().find((i) => i.clock === 'waiting' && i.jobId === job.id);
    if (open !== undefined && card !== null && open.kind === card.kind && open.ref === card.ref) return;
    const at = this.now();
    if (open !== undefined) this.store.closeInterval(open.id, closeAtOf(open.start, at));
    if (card !== null) {
      this.store.addInterval({ jobId: job.id, step: job.step, stage: job.stage, clock: 'waiting', start: at, end: null, kind: card.kind, ref: card.ref });
    }
  }

  /** The app is running: the main process writes this every 30 s, and quitting writes the last one. */
  heartbeat(): void {
    if (!this.halted) this.store.setHeartbeat(this.now());
  }

  /**
   * Ends a step run and writes what ARIADNE knows of its time: the usage reading as it stands (null when none came in
   * yet) and the machine intervals, the run's span minus the waiting intervals of the job that overlap it (tool approvals
   * from the approvals record, every other card that holds a step from the waiting rows: a Jira write, a deploy or a mirror
   * issue stands beside a step that carries on, so it takes nothing out). `machineEnd` ends the span early (a run the app
   * left behind); `ignoreWaits` keeps the whole span (a revision that runs beside a card). No session is ever asked.
   */
  private endRun(id: number, outcome: string, result: Parameters<Store['endRun']>[3] = {}, opts: { machineEnd?: string; ignoreWaits?: boolean } = {}): void {
    const endedAt = this.now();
    this.store.endRun(id, endedAt, outcome, result);
    const run = this.store.runOf(id);
    if (run === null) return;
    const usage = this.usage();
    this.store.setRunUsage(id, usage === null ? null : JSON.stringify(usage));
    if (run.jobId === 'chat') return;
    const waits = opts.ignoreWaits
      ? []
      : [...this.store.intervalsFor(run.jobId).filter((i) => i.clock === 'waiting' && blocksStep(i.kind)), ...approvalIntervals(this.store.approvalsFor(run.jobId))];
    const span = { id, jobId: run.jobId, step: run.step, startedAt: run.startedAt, endedAt: opts.machineEnd ?? endedAt };
    for (const interval of machineIntervals(span, waits)) this.store.addInterval(interval);
  }

  /** The latest usage reading a step's stream gave, a copy; null when none has since the app started. */
  usage(): UsageReading | null {
    const r = this.usageReading;
    return r === null ? null : { at: r.at, windows: r.windows.map((w) => ({ ...w })) };
  }

  /** Nick's answer to an approval card, found by its id across jobs. */
  answerApproval(approvalId: string, allow: boolean): string | null {
    const job = this.store.allJobs().find((j) => j.approvals.some((a) => a.id === approvalId));
    if (!job) return `no approval ${approvalId} is pending`;
    const refused = this.dispatch(job.id, { type: 'ApprovalAnswered', id: approvalId, allow });
    if (refused === null) this.store.approvalAnswered(approvalId, this.now(), allow ? 'allowed' : 'denied');
    return refused;
  }

  private schedule(): void {
    // While restart-self waits for the running steps to end, nothing new starts, so the wait ends.
    if (this.scheduling || this.halted || this.restartHeldBy !== null) return;
    this.scheduling = true;
    try {
      for (const job of jobsToStart(this.store.allJobs(), this.slotCount())) {
        this.dispatch(job.id, { type: 'SlotGranted' });
      }
    } finally {
      this.scheduling = false;
    }
  }

  private carryOut(before: Job, after: Job, effect: Effect): void {
    const startsWork = ['RunStep', 'OpenPr', 'CheckPr', 'AbortMerge', 'CloseJob'];
    if (startsWork.includes(effect.type)) {
      this.endLeftovers(after.id);
    }
    switch (effect.type) {
      case 'Notify':
        this.opts.notify?.(after.id, effect.text);
        return;
      case 'AnswerApproval':
        this.server.answer(effect.id, effect.allow);
        return;
      case 'RunStep':
        // A lean job's understand is the app writing the brief from the request: no Claude session (D58).
        if (effect.step === 'understand' && leanOf(after)) {
          this.track(after.id, this.leanUnderstand(after.id));
          return;
        }
        // A run held on a budget card was an answer to a question too, if it was: Continue gives it the same prompt.
        this.track(after.id, this.runStep(after.id, effect, before.waiting?.kind === 'question' || (before.waiting?.kind === 'budget' && before.waiting.held.answering)));
        return;
      case 'OpenPr':
        this.track(
          after.id,
          this.appStep(after.id, 'open-pr', async (w, job) => {
            // A job across repos opens one PR per repo, in the owner's order, each through its own host (D41, MR7).
            if (extrasOf(job).length > 0) return this.openRepoPrs(job, effect.pushBranch, effect.openFindings);
            // The mirrors are read first: a bad setting stops the step before anything is pushed.
            const mirrors = mirrorsOf(this.repos.config(job.repoPath));
            if (effect.pushBranch) this.markPushed(job.id);
            const { prUrl, fallbackWhy } = await openPr(this.exec, w, job, effect.pushBranch, effect.openFindings, this.prRemote(job));
            // The PR remote has the branch (a failed push threw above, so no mirror was tried). Now each mirror, each its own
            // result: a failure is a card on the job, never a failed step.
            if (effect.pushBranch) await this.pushToMirrors(job.id, w, mirrors);
            // On TFS the app makes the PR itself. Only when it couldn't is the link its create-PR page: the title and
            // description are then kept for Nick to paste there, with why.
            return fallbackWhy !== undefined ? { prUrl, prDraft: { ...prText(w, job, effect.openFindings), why: fallbackWhy } } : { prUrl };
          }),
        );
        return;
      case 'CheckPr':
        this.track(
          after.id,
          this.appStep(after.id, 'check-pr', (w, job) => (extrasOf(job).length > 0 ? this.checkRepoPrs(job) : checkPr(this.exec, w, this.prRemote(job)))),
        );
        return;
      case 'CloseJob':
        void this.closeJob(after, effect.approvals);
        return;
      case 'RemoveWorktrees':
        void this.removeWorktrees(after);
        return;
      case 'MoveBase':
        this.moving.set(after.id, this.moveBase(after, effect.branch));
        return;
      case 'ProposeJira':
        void this.proposeJira(after.id, effect.moment);
        return;
      case 'HandOff':
        void this.handOff(after.id);
        return;
      case 'StartFromTriage':
        void this.startFromTriage(after.id);
        return;
      case 'DropHandoff': {
        // Nick carried on past understand's hand-off: its handoff.md goes, so the re-run isn't read as a second one.
        const folder = this.store.getWorkspace(after.id)?.worktree;
        if (folder) removeHandover(folder, 'handoff.md');
        return;
      }
      case 'DropDataRequest': {
        // The data card was answered (or its request refused): the file goes, so the step that carries on isn't read as asking.
        const folder = this.store.getWorkspace(after.id)?.worktree;
        if (folder) removeHandover(folder, 'data-request.md');
        return;
      }
      case 'WriteJira':
        void this.writeJira(after.id, effect.write);
        return;
      case 'ReviseJira':
        void this.reviseJira(after.id, effect);
        return;
      case 'ReadPrMerge':
        void this.readPrMerge(after.id, effect.repo === undefined ? { force: true } : { force: true, repo: effect.repo });
        return;
      case 'AbortMerge':
        this.track(
          after.id,
          this.appStep(after.id, 'leave-update', async (w, job) => {
            // A job across repos undoes the merge in the repo Bring up to date was working on (its row), else the primary's.
            await undoMerge(this.exec, this.updateRowOf(job, w));
            return {};
          }),
        );
        return;
      case 'CreateRemote':
        void this.createRemote(after.id);
        return;
      case 'PlanDeploy':
        this.planDeploy(after, effect.sha, effect.repo ?? null);
        return;
      case 'Deploy':
        // ARIADNE's own restart holds the queue from now, inside the dispatch that started it: a merge that also offers
        // a project's next job must not let keep going start it before the restart (D7 and D14).
        if (deployOfRepo(after, effect.repo ?? null)?.restart === true) this.holdEarly(after.id, effect.sha);
        this.queueDeploy(after, effect.sha, effect.repo ?? null);
        return;
      case 'Realign':
        this.queueOnCheckout(after, () => this.realign(after.id, effect.live, effect.to, effect.repo ?? null), this.repoPathOf(after, effect.repo ?? null));
        return;
      case 'MergeRepo': {
        const going = this.mergeChainRepo(after.id, effect.repo).finally(() => {
          if (this.merges.get(after.id) === going) this.merges.delete(after.id);
        });
        this.merges.set(after.id, going);
        return;
      }
      case 'EndHold':
        this.endHold(after.id);
        return;
      case 'MirrorTrunk':
        this.followMirrors(after);
        return;
      case 'RetryMirror':
        void this.retryMirror(after.id, effect);
        return;
      case 'AddPhase':
        // After this dispatch has saved the job as adding: PhaseAdded comes back as its own dispatch.
        setImmediate(() => this.addPhase(after.id));
        return;
      case 'MergePr': {
        const going = this.merge(after.id).finally(() => {
          if (this.merges.get(after.id) === going) this.merges.delete(after.id);
        });
        this.merges.set(after.id, going);
        return;
      }
    }
  }

  /**
   * Reads what the repo does after a merge and tells the machine. `off`: nothing. No recipe: says so on the job. Done
   * at once when the merge commit is known, so a Clear straight after the merge sees the deploy; only reading the
   * merge commit from the PR (a merge marked by hand) waits.
   */
  private planDeploy(job: Job, sha: string | null, slot: string | null = null): void {
    let config: RepoConfig;
    let mode: DeployMode;
    let recipe: DeployRecipe | null;
    // A job across repos plans each repo's own deploy (MR8): the events name the extra, and a repo with deploy after merge off still says so.
    const multi = extrasOf(job).length > 0;
    const on = slot === null ? {} : { extra: slot };
    const repoPath = this.repoPathOf(job, slot);
    const fail = (repo: string, err: unknown): void => {
      const error = err instanceof Error ? err.message : String(err);
      this.sendPlan(job.id, { type: 'DeployPlanned', mode: 'card', repo, sha, restart: false, lines: [], error, ...on });
    };
    try {
      config = this.repos.config(repoPath);
    } catch (err) {
      fail(repoNameOf(repoPath, {}), err);
      return;
    }
    const repo = repoNameOf(repoPath, config);
    try {
      mode = deployModeOf(config);
      recipe = recipeOf(config);
    } catch (err) {
      fail(repo, err);
      return;
    }
    if (mode === 'off') {
      if (multi) this.sendPlan(job.id, { type: 'DeployPlanned', mode: 'none', repo, sha, restart: false, lines: [], off: true, ...on });
      return;
    }
    if (recipe === null) {
      this.sendPlan(job.id, { type: 'DeployPlanned', mode: 'none', repo, sha, restart: false, lines: [], ...on });
      return;
    }
    const steps = recipe.steps;
    if (this.opts.updatesByRelease === true && steps.some((s) => s.type === 'restart-self')) {
      this.sendPlan(job.id, { type: 'DeployPlanned', mode: 'none', repo, sha, restart: true, lines: [], byRelease: true, ...on });
      return;
    }
    const plan = (known: string | null, error?: string): void => {
      this.sendPlan(job.id, {
        type: 'DeployPlanned',
        mode,
        repo,
        sha: known,
        restart: steps.some((s) => s.type === 'restart-self'),
        lines: steps.map((s) => s.name),
        ...(error === undefined ? {} : { error }),
        ...on,
      });
      if (known !== null && error === undefined && mode === 'card') void this.warnOfCheckout(job, config, known, repoPath, slot);
    };
    if (sha !== null) {
      plan(sha);
      return;
    }
    // A restart that runs by itself holds the queue while its merge commit is read, as it would once it runs; given up
    // if it doesn't start running.
    const holds = mode === 'auto' && steps.some((s) => s.type === 'restart-self') && this.holdEarly(job.id, null);
    const planned = (known: string | null, error?: string): void => {
      plan(known, error);
      const now = this.store.getJob(job.id);
      if (holds && (now === null ? null : deployOfRepo(now, slot))?.state !== 'running') this.releaseHold(job.id);
    };
    void this.readMergeSha(job, slot).then(
      (read) => planned(read),
      (err: unknown) => planned(null, `couldn't read the merge commit from the PR: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /**
   * Holds the queue for a restart deploy from the moment it is planned or started, not only once restart-self waits.
   * Not where it can't restart (no `restartApp`), nor for the commit the app already runs. Returns whether it holds.
   */
  private holdEarly(jobId: string, sha: string | null): boolean {
    if (!this.opts.restartApp) return false;
    const running = this.opts.runningCommit ?? null;
    if (sha !== null && running !== null && running.toLowerCase().startsWith(sha.toLowerCase())) return false;
    this.restartHeldBy ??= jobId;
    return this.restartHeldBy === jobId;
  }

  /**
   * While the card asks: if the checkout would stop the deploy's first step, says so on the card now, so Nick needn't
   * press Deploy now to find out. Reads only, and says nothing it isn't sure of (`preflightDeploy`).
   */
  private async warnOfCheckout(job: Job, config: RepoConfig, sha: string, repoPath: string = job.repoPath, slot: string | null = null): Promise<void> {
    const warning = await preflightDeploy(this.exec, repoPath, config, sha).catch(() => null);
    if (warning !== null && !this.halted) this.dispatch(job.id, slot === null ? { type: 'DeployChecked', warning } : { type: 'DeployChecked', warning, extra: slot });
  }

  /** A repo's checkout: the job's own for the primary (`slot` null), an extra repo's for an extra (a job across repos, MR8). */
  private repoPathOf(job: Job, slot: string | null): string {
    return slot === null ? job.repoPath : (extraNamed(job, slot)?.repoPath ?? job.repoPath);
  }

  /**
   * Looks again at each deploy the checkout is stopping: a card that asks with a warning, or one that failed on ff-trunk's
   * refusal. Reads only (`preflightDeploy`). A checkout that is clear now clears the warning, or turns the failed card
   * back into the plain question; one still blocked is left as it is. Never pushes, resets or moves anything.
   */
  private async recheckDeploys(): Promise<void> {
    if (this.rechecking || this.halted) return;
    this.rechecking = true;
    try {
      for (const job of this.store.allJobs()) {
        if (job.cleared !== null) continue;
        for (const { repo: slot, deploy: d } of deploysOf(job)) {
          if (d.sha === null) continue;
          const waiting = (d.state === 'asking' || d.state === 'not-now') && (d.warning ?? null) !== null;
          const blocked = d.state === 'failed' && d.checkoutBlocked === true;
          if (!waiting && !blocked) continue;
          const repoPath = this.repoPathOf(job, slot);
          let config: RepoConfig;
          try {
            config = this.repos.config(repoPath);
          } catch {
            continue;
          }
          const warning = await preflightDeploy(this.exec, repoPath, config, d.sha).catch(() => null);
          if (warning !== null || this.halted) continue;
          // Read again: it may have been answered while git ran.
          const fresh = this.store.getJob(job.id);
          const now = fresh === null ? null : deployOfRepo(fresh, slot);
          if (now === null || now.sha !== d.sha) continue;
          const on = slot === null ? {} : { extra: slot };
          if (now.state === 'failed') this.dispatch(job.id, { type: 'DeployUnblocked', ...on });
          else this.dispatch(job.id, { type: 'DeployChecked', warning: null, ...on });
        }
      }
    } finally {
      this.rechecking = false;
    }
  }

  private sendPlan(jobId: string, event: Extract<JobEvent, { type: 'DeployPlanned' }>): void {
    const refused = this.dispatch(jobId, event);
    if (refused !== null && !this.halted) this.opts.notify?.(jobId, `deploy not planned: ${refused}`);
  }

  private readMergeSha(job: Job, slot: string | null = null): Promise<string> {
    const url = slot === null ? job.prUrl : prOf(job, slot).url;
    if (url === null) return Promise.reject(new Error('the job has no PR link'));
    const repoPath = this.repoPathOf(job, slot);
    if (hostOf(url) === 'tfs') {
      return this.tfsMerge(job, slot).then((m) => {
        // A squash merge is never seen: the trunk holds no commit of the job's branch, so there is no merge commit to read, and the chain stops here.
        if (!m.merged || m.sha === null) throw new Error(`${slot === null ? job.baseBranch : (extraNamed(job, slot)?.baseBranch ?? job.baseBranch)} doesn't hold the job's branch yet (a squash merge can't be read), so there is no merge commit to deploy`);
        return m.sha;
      });
    }
    return mergeShaOf(this.exec, existsSync(repoPath) ? repoPath : undefined, url);
  }

  /**
   * Runs the repo's recipe (`runDeploy`, as `ctl deploy` does) on the merge commit (read from the PR first if it isn't
   * known), reporting each step. A recipe ending in restart-self restarts the app once the deploy is recorded as done.
   */
  private async deploy(jobId: string, known: string | null, slot: string | null = null): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) return;
    let log: string | null = null;
    let sha = known;
    // A job across repos deploys one repo at a time: the events name the extra, and the recipe, checkout and merge commit are that repo's (MR8).
    const on = slot === null ? {} : { extra: slot };
    const repoPath = this.repoPathOf(job, slot);
    const ended = (ok: boolean, steps: DeployStepRecord[], error: string | null, alreadyRunning = false, diagnosis?: LiveDiagnosis, checkoutBlocked = false): string | null =>
      this.dispatch(jobId, { type: 'DeployEnded', ok, steps, sha, log, error, ...(alreadyRunning ? { alreadyRunning } : {}), ...(diagnosis ? { diagnosis } : {}), ...(checkoutBlocked ? { checkoutBlocked } : {}), ...on });
    try {
      const config = this.repos.config(repoPath);
      const recipe = recipeOf(config);
      if (recipe === null) throw new Error(`the recipe for ${repoNameOf(repoPath, config)} is gone from repos.json`);
      sha ??= await this.readMergeSha(job, slot).catch((err: unknown) => {
        throw new Error(`couldn't read the merge commit from the PR: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (this.halted) return;
      const at = sha;
      // One record per recipe step, by name, as the job screen shows them; runDeploy moves each one on.
      const steps: DeployStepRecord[] = recipe.steps.map((s) => ({ line: s.name, state: 'pending', output: null }));
      let waitingFor: number | null = null;
      const report = (): void => {
        if (!this.halted) this.dispatch(jobId, { type: 'DeployProgress', steps: steps.map((s) => ({ ...s })), waitingFor, sha: at, log, ...on });
      };
      const result = await runDeploy(
        { exec: this.exec, fetch: globalThis.fetch, dataDir: this.opts.dataDir, appData: process.env['APPDATA'], ...this.opts.deployTools },
        {
          repoName: repoNameOf(repoPath, config),
          repoPath,
          config,
          sha: at,
          dryRun: false,
          say: () => {},
          onStep: (index, state, detail) => {
            const record = steps[index];
            if (!record) return;
            record.state = state;
            record.output = detail;
            if (state !== 'running') waitingFor = null;
            report();
          },
          // This attempt's own log, on the job from the start: Open log never opens an earlier attempt's meanwhile.
          onLog: (path) => {
            log = path;
            report();
          },
          restartSelf: (waiting) =>
            this.holdForRestart(jobId, at, repoPath, slot, (count) => {
              if (count === waitingFor) return;
              waitingFor = count;
              waiting(count);
              report();
            }),
        },
      );
      log = result.log;
      if (this.halted) return;
      // The job says where it failed from the step's line: its error is the why alone, or (before step 1) runDeploy's line.
      const failed = steps.find((s) => s.state === 'failed');
      const error = result.ok ? null : (failed?.output?.split('\n')[0] ?? result.error?.replace(/^failed /, '') ?? 'it failed, with no reason given');
      const failedIndex = steps.findIndex((s) => s.state === 'failed');
      const checkoutBlocked = !result.ok && failedIndex >= 0 && recipe.steps[failedIndex]?.type === 'ff-trunk';
      if (ended(result.ok, steps, error, result.alreadyRunning, result.diagnosis, checkoutBlocked) === null && result.restart) {
        try {
          this.opts.restartApp?.(repoPath);
        } catch (err) {
          this.opts.notify?.(jobId, `couldn't restart ARIADNE: ${err instanceof Error ? err.message : String(err)}`);
          this.releaseRestart(jobId);
        }
        return;
      }
    } catch (err) {
      if (this.halted) return;
      const error = err instanceof Error ? err.message : String(err);
      const fresh = this.store.getJob(jobId);
      const steps = ((fresh === null ? null : deployOfRepo(fresh, slot))?.steps ?? []).map((s) => (s.state === 'running' ? { ...s, state: 'failed' as const } : s));
      ended(false, steps, error);
    }
    // A restart that didn't happen lets the queue start again. Only this deploy's own hold: another job's deploy
    // ending while a restart waits leaves that restart's hold on.
    this.releaseRestart(jobId);
  }

  /**
   * Starts a job's deploy once any other deploy of the same checkout has ended, so two merges of one repo never run
   * their recipes side by side (git's index lock, overlapping builds, an older commit finishing last).
   */
  private queueDeploy(job: Job, sha: string | null, slot: string | null = null): void {
    this.queueOnCheckout(job, () => this.deploy(job.id, sha, slot), this.repoPathOf(job, slot));
  }

  /** Runs `work` once nothing else is deploying or realigning this checkout's repo (`repoPath`: the job's own unless a repo of a job across repos). */
  private queueOnCheckout(job: Job, work: () => Promise<void>, repoPath: string = job.repoPath): void {
    const key = repoKey(repoPath);
    const before = this.deploys.get(key) ?? Promise.resolve();
    const tracked: Promise<void> = before
      .catch(() => {})
      .then(() => (this.halted ? undefined : work()))
      .finally(() => {
        if (this.deploys.get(key) === tracked) this.deploys.delete(key);
      });
    this.deploys.set(key, tracked);
  }

  /**
   * Nick's Realign (the `Realign` effect): `realignHost` re-reads the host and only then moves its branch, and the
   * result, with what ran, is the job's `DeployRealigned` (on the job's record, and appended to the failed attempt's log).
   * On ok the machine runs the deploy again from its first step. Never throws.
   */
  private async realign(jobId: string, live: string, to: string, slot: string | null = null): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) return;
    const repoPath = this.repoPathOf(job, slot);
    const d = deployOfRepo(job, slot);
    const on = slot === null ? {} : { extra: slot };
    let result: Awaited<ReturnType<typeof realignHost>>;
    try {
      result = await realignHost({ exec: this.exec }, { repoPath, config: this.repos.config(repoPath), live, to, logFile: d?.log ?? null });
    } catch (err) {
      result = { ok: false, host: '', to, commands: [], result: err instanceof Error ? err.message : String(err) };
    }
    if (this.halted) return;
    const host = result.host || (d?.diagnosis?.host ?? 'the host');
    this.dispatch(jobId, { type: 'DeployRealigned', ok: result.ok, host, to: result.to, commands: result.commands, result: result.result, ...on });
  }

  /**
   * Pushes the job's branch to each mirror and tells the machine of every result: a failure is a mirror card on the job
   * (never a failed step), a success clears an earlier card for that mirror and notes it. Never throws. With no mirrors it
   * does nothing, and makes no git call.
   */
  private async pushToMirrors(jobId: string, w: Pick<Workspace, 'worktree' | 'branch'>, mirrors: string[]): Promise<void> {
    if (mirrors.length === 0) return;
    const results = await mirrorBranch(this.exec, w, mirrors);
    if (this.halted) return;
    for (const r of results) this.reportMirrorPush(jobId, w.branch, r);
  }

  private reportMirrorPush(jobId: string, branch: string, r: MirrorPush): void {
    if (!r.ok) {
      this.dispatch(jobId, { type: 'MirrorFailed', issue: { remote: r.remote, kind: 'push', why: r.why ?? 'no reason given', branch } });
      return;
    }
    const job = this.store.getJob(jobId);
    if (job && mirrorIssuesOf(job).some((i) => i.remote === r.remote && i.kind === 'push')) {
      this.dispatch(jobId, { type: 'MirrorDone', remote: r.remote, kind: 'push' });
    } else {
      this.opts.notify?.(jobId, `mirrored to ${r.remote}`);
    }
  }

  /**
   * The PR merged: each mirror's trunk follows the PR remote's, as a fast-forward only (`followTrunk`). Queued behind any
   * other follow of the same checkout. A repo with no mirrors makes no git call. A setting that doesn't read is a card.
   */
  private followMirrors(job: Job): void {
    let mirrors: string[];
    let prRemote: string;
    try {
      const config = this.repos.config(job.repoPath);
      mirrors = mirrorsOf(config);
      prRemote = prRemoteOf(config);
    } catch (err) {
      setImmediate(() => this.dispatch(job.id, { type: 'MirrorFailed', issue: { remote: 'mirrors', kind: 'trunk', why: err instanceof Error ? err.message : String(err) } }));
      return;
    }
    if (mirrors.length === 0) return;
    this.queueMirrors(job.repoPath, async () => {
      if (!existsSync(job.repoPath)) {
        for (const remote of mirrors) this.dispatch(job.id, { type: 'MirrorFailed', issue: { remote, kind: 'trunk', why: `the checkout is gone: ${job.repoPath}` } });
        return;
      }
      const results = await followTrunk(this.exec, job.repoPath, prRemote, job.baseBranch, mirrors);
      if (this.halted) return;
      for (const r of results) {
        if (r.state === 'failed') {
          this.dispatch(job.id, { type: 'MirrorFailed', issue: { remote: r.remote, kind: 'trunk', why: r.why ?? 'no reason given' } });
        } else if (r.state === 'diverged') {
          const why = `${r.remote}'s ${job.baseBranch} has diverged from ${prRemote}'s: nothing was pushed. Bring it back in line by hand`;
          this.dispatch(job.id, { type: 'MirrorFailed', issue: { remote: r.remote, kind: 'diverged', why } });
        } else {
          this.clearMirrorIssues(job.id, r.remote, ['trunk', 'diverged']);
          if (r.state === 'pushed') this.opts.notify?.(job.id, `mirrored ${job.baseBranch} to ${r.remote}`);
        }
      }
    });
  }

  /** Runs one mirror task for a checkout once the one before it has ended. */
  private queueMirrors(repoPath: string, task: () => Promise<void>): Promise<void> {
    const key = repoKey(repoPath);
    const before = this.mirrorRuns.get(key) ?? Promise.resolve();
    const tracked: Promise<void> = before
      .catch(() => {})
      .then(() => (this.halted ? undefined : task()))
      // A task answers for its own failures with a card; one that still throws must never be an unhandled rejection.
      .catch(() => {})
      .finally(() => {
        if (this.mirrorRuns.get(key) === tracked) this.mirrorRuns.delete(key);
      });
    this.mirrorRuns.set(key, tracked);
    return tracked;
  }

  /** Takes off the job's mirror issues of these kinds for a remote that now has what it should. */
  private clearMirrorIssues(jobId: string, remote: string, kinds: ('push' | 'trunk' | 'diverged')[]): void {
    for (const kind of kinds) {
      const job = this.store.getJob(jobId);
      if (job && mirrorIssuesOf(job).some((i) => i.remote === remote && i.kind === kind)) this.dispatch(jobId, { type: 'MirrorDone', remote, kind });
    }
  }

  /**
   * Nick's Retry on a mirror's card: that one push again, the job's branch (from its worktree, or the checkout while the
   * worktree is gone: the branch is in both) or the trunk. The answer is MirrorDone (the card goes) or MirrorFailed (the
   * card stays, with the new reason). A mirror no longer in the repo's `mirrors` isn't pushed to.
   */
  private async retryMirror(jobId: string, e: { remote: string; kind: 'push' | 'trunk'; branch?: string }): Promise<void> {
    const key = `${jobId}:${e.remote}:${e.kind}`;
    if (this.mirrorRetries.has(key)) return;
    this.mirrorRetries.add(key);
    const failed = (why: string): void => {
      if (!this.halted) this.dispatch(jobId, { type: 'MirrorFailed', issue: { remote: e.remote, kind: e.kind, why, ...(e.branch === undefined ? {} : { branch: e.branch }) } });
    };
    try {
      const job = this.mustGetJob(jobId);
      let mirrors: string[];
      let prRemote: string;
      try {
        const config = this.repos.config(job.repoPath);
        mirrors = mirrorsOf(config);
        prRemote = prRemoteOf(config);
      } catch (err) {
        failed(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!mirrors.includes(e.remote)) {
        failed(`${e.remote} is no longer one of this repo's mirrors in repos.json`);
        return;
      }
      if (e.kind === 'push') {
        const w = this.store.getWorkspace(jobId);
        const branch = e.branch ?? w?.branch ?? '';
        const worktree = w && existsSync(w.worktree) ? w.worktree : job.repoPath;
        const [r] = await mirrorBranch(this.exec, { worktree, branch }, [e.remote]);
        if (this.halted) return;
        if (r) this.reportMirrorPush(jobId, branch, r);
        return;
      }
      await this.queueMirrors(job.repoPath, async () => {
        const [r] = await followTrunk(this.exec, job.repoPath, prRemote, job.baseBranch, [e.remote]);
        if (this.halted || !r) return;
        if (r.state === 'failed') failed(r.why ?? 'no reason given');
        else if (r.state === 'diverged') {
          this.dispatch(jobId, { type: 'MirrorFailed', issue: { remote: e.remote, kind: 'diverged', why: `${e.remote}'s ${job.baseBranch} has diverged from ${prRemote}'s: nothing was pushed. Bring it back in line by hand` } });
          this.clearMirrorIssues(jobId, e.remote, ['trunk']);
        } else {
          this.clearMirrorIssues(jobId, e.remote, ['trunk', 'diverged']);
          if (r.state === 'pushed') this.opts.notify?.(jobId, `mirrored ${job.baseBranch} to ${e.remote}`);
        }
      });
    } finally {
      this.mirrorRetries.delete(key);
    }
  }

  /** Ends restart-self's hold on the queue, if this job's deploy is the one holding it. */
  private releaseRestart(jobId: string): void {
    this.releaseHold(jobId);
  }

  /**
   * restart-self's wait: holds the queue for this job's deploy, then resolves once no job has a step running, telling
   * `waiting` 0 as it goes (the job then says it is restarting). `not-needed`, with no wait, when the app already runs
   * `sha` or a later commit. Refused in the dev host, which has no way to start the app again.
   */
  private async holdForRestart(jobId: string, sha: string, checkout: string, slot: string | null, waiting: (count: number) => void): Promise<void | 'not-needed'> {
    if (!this.opts.restartApp) throw new Error('restart-self runs only in the app run from its checkout, not the dev host or an installed copy: restart ARIADNE by hand');
    if (await this.alreadyRuns(sha, checkout)) return 'not-needed';
    // restartWhenIdle runs synchronously up to its first await: the hold is taken and the count reported, so the deploy
    // is already held when Force restart now looks. With nothing running nothing is held, and nothing is stopped.
    const waited = this.restartWhenIdle(jobId, waiting);
    const held = this.store.getJob(jobId);
    const heldDeploy = held === null ? null : deployOfRepo(held, slot);
    if (heldDeploy?.force === true && restartHeld(heldDeploy)) {
      const why = this.restartNow(jobId);
      // A refusal (a PR being opened) leaves the restart waiting as normal; the held block's button stays available.
      if (why !== null) this.opts.notify?.(jobId, `Force restart now: ${why}`);
    }
    await waited;
    waiting(0);
  }

  /** The app's running commit is `sha`, or has it in its history: a restart onto `sha` would change nothing. */
  private async alreadyRuns(sha: string, checkout: string): Promise<boolean> {
    const running = this.opts.runningCommit ?? null;
    if (running === null || !isSha(sha) || !isSha(running)) return false;
    if (running.toLowerCase().startsWith(sha.toLowerCase())) return true;
    const r = await this.exec('git', ['merge-base', '--is-ancestor', sha, running], { cwd: checkout }).catch(() => null);
    return r?.code === 0;
  }

  /**
   * A restart's wait (A2's rules): holds the queue for `holder` (a deploy's job id, or the app's own `update`), so no
   * queued job starts, and resolves once no job has a step running, telling `waiting` how many still run each time it
   * looks. The hold stays on after it resolves: the app is about to quit. `releaseHold(holder)` lets the queue go
   * again if the restart doesn't happen. Rejects if the runner stops meanwhile, or Nick ends the wait (Not now).
   */
  async restartWhenIdle(holder: string, waiting: (count: number) => void): Promise<void> {
    this.holdsEnded.delete(holder);
    // A restart already waiting keeps its hold (only its own end releases it); this one waits behind it.
    this.restartHeldBy ??= holder;
    for (;;) {
      if (this.halted) throw new Error('the app is stopping');
      // Before the hold is taken again: Not now has already let the queue go.
      if (this.holdsEnded.delete(holder)) throw new Error(RESTART_PUT_OFF);
      this.restartHeldBy ??= holder;
      const running = this.store.allJobs().filter((j) => j.running).length;
      if (running === 0) return;
      waiting(running);
      // The next look, at the poll or sooner when woken (Restart now, Not now).
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, this.opts.restartPollMs ?? RESTART_POLL_MS);
        this.wakers.add(done);
      });
    }
  }

  /** Wakes every restart's wait for a look now. */
  private wakeHolds(): void {
    for (const wake of [...this.wakers]) wake();
  }

  /** Ends `holder`'s hold on the queue, if it is the one holding it, and starts what is queued. */
  releaseHold(holder: string): void {
    if (this.restartHeldBy !== holder) return;
    this.restartHeldBy = null;
    this.schedule();
    // Keep going looks again: it added nothing while the restart held the queue.
    if (!this.halted) this.opts.onHoldEnded?.();
  }

  /** A restart holds the queue (pending or waiting for running steps): no queued job starts, and keep going adds none. */
  restartHeld(): boolean {
    return this.restartHeldBy !== null;
  }

  /** Not now on a held restart: its wait gives up at once, and the queue goes. */
  private endHold(jobId: string): void {
    this.holdsEnded.add(jobId);
    this.releaseHold(jobId);
    this.wakeHolds();
  }

  /**
   * Restart now, on a held restart (`jobId`'s deploy, waiting for running steps): every running step is stopped as a
   * stop does (its job stopped with Resume, its session and worktree kept, its run ended, its claude ended), then the
   * restart goes ahead as it would once the steps had ended. Refused while a PR is being opened. The window asks first,
   * naming each step; this is called only on Yes. Returns why not, or null. `update` is Restart to install's hold: the
   * same stop, with no job or deploy behind it.
   */
  restartNow(jobId: string): string | null {
    if (this.halted) return 'the app is stopping';
    if (jobId === UPDATE_HOLDER) {
      if (this.restartHeldBy !== UPDATE_HOLDER) return "Restart to install isn't waiting for running steps";
    } else {
      const job = this.store.getJob(jobId);
      if (!job) return `no job ${jobId}`;
      if (!deploysOf(job).some((d) => restartHeld(d.deploy)) || this.restartHeldBy !== jobId) return "this job's restart isn't waiting for running steps";
    }
    const running = this.store.allJobs().filter((j) => j.running && j.id !== jobId);
    if (running.some((j) => j.step === 'open-pr')) return OPENING_PR_REFUSAL;
    for (const j of running) {
      const approvals = j.approvals.map((a) => a.id);
      if (this.dispatch(j.id, { type: 'StoppedForRestart' }) !== null) continue;
      for (const id of approvals) {
        this.server.answer(id, false);
        this.store.approvalAnswered(id, this.now(), "denied: stopped for ARIADNE's restart");
      }
      for (const run of this.store.unfinishedRuns()) if (run.jobId === j.id) this.endRun(run.id, 'stopped');
      const live = this.live.get(j.id);
      if (live) {
        live.stoppedForRestart = true;
        live.claude?.kill();
      }
      this.opts.notify?.(j.id, `stopped for ARIADNE's restart: Resume carries on from where it was`);
    }
    this.wakeHolds();
    return null;
  }

  /** Adds a planning job's approved phase to its project's file, from plan.md as it is now. */
  private addPhase(jobId: string): void {
    if (this.halted) return;
    const job = this.store.getJob(jobId);
    if (job?.waiting?.kind !== 'approve-phase' || job.waiting.state !== 'adding') return;
    const w = this.store.getWorkspace(jobId);
    try {
      if (!job.planning) throw new Error('the job has no project to add the phase to');
      const planMd = w ? readHandover(w.worktree, 'plan.md') : null;
      if (planMd === null) throw new Error("the job's plan.md is gone");
      const { file, added } = addPhase(this.opts.dataDir, job.planning.project, planMd, this.repos.list());
      this.opts.notify?.(jobId, added ? `added the phase to ${file}` : `${file} already had the phase: nothing written`);
    } catch (err) {
      this.dispatch(jobId, { type: 'PhaseAdded', ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.dispatch(jobId, { type: 'PhaseAdded', ok: true });
  }

  /**
   * Reads whether the job's PR can merge, while it is at the PR with no step on it, and gives the machine what the host
   * said (PrMergeRead). Only reads. One read per job at a time, and none within a minute of the last unless forced: the
   * job screen asks on every redraw, and a read's own result redraws it. After "unknown", it reads again by itself.
   * A failed read is told, and the last state stays.
   */
  readPrMerge(jobId: string, opts: { force?: boolean; recheck?: number; repo?: string | null } = {}): Promise<boolean> {
    const idle = Promise.resolve(false);
    if (this.halted) return idle;
    const job = this.store.getJob(jobId);
    // A job across repos reads one repo's PR at a time: `repo` names an extra, and missing is the primary's (D41, MR7).
    const repo = opts.repo ?? null;
    const prUrl = job === null ? null : repo === null ? job.prUrl : prOf(job, repo).url;
    if (!job || job.stage !== 'pr' || prUrl === null || job.step !== null || job.running) return idle;
    const key = readKey(jobId, repo);
    const last = this.mergeReads.get(key);
    if (last?.going) return last.going;
    if (!opts.force && last && Date.now() - last.at < (this.opts.prMergeEveryMs ?? PR_MERGE_EVERY_MS)) return idle;
    const w = repo === null ? this.store.getWorkspace(jobId) : this.rowOf(job, repo);
    if (!w || !existsSync(w.worktree)) return idle;
    const remote = repo === null ? this.prRemote(job) : this.remoteOfExtra(job, repo);
    const recheck = opts.recheck ?? 0;
    const entry: { at: number; going: Promise<boolean> | null } = { at: Date.now(), going: null };
    entry.going = (async () => {
      try {
        const read = await readPrMerge(this.exec, w, prUrl, remote);
        if (this.halted) return false;
        // GitHub can still say CONFLICTING just after a push that settled the conflict (PR #20, after Bring up to
        // date): when the trunk merges in cleanly here, it is taken as still being worked out and read again, until
        // the host agrees or the tries run out, when its word stands.
        const state = read.locallyClean && recheck < PR_MERGE_RECHECKS ? 'unknown' : read.state;
        const files = state === 'conflicts' ? read.files : [];
        this.dispatch(jobId, { type: 'PrMergeRead', state, files, pr: read.pr, checks: read.checks, ...(repo === null ? {} : { repo }) });
        if (state === 'unknown' && recheck < PR_MERGE_RECHECKS) {
          const again = setTimeout(() => void this.readPrMerge(jobId, { force: true, recheck: recheck + 1, ...(repo === null ? {} : { repo }) }), this.opts.prMergeRecheckMs ?? PR_MERGE_RECHECK_MS);
          again.unref();
        }
        return true;
      } catch (err) {
        if (!this.halted) this.opts.notify?.(jobId, `couldn't read whether the PR ${repo === null ? '' : `of ${repo} `}can merge: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        entry.going = null;
      }
    })();
    this.mergeReads.set(key, entry);
    return entry.going;
  }

  /**
   * Reads every repo's PR of the job, the primary's and each extra's (D41, MR7), each as `readPrMerge` does. For a single-repo job it is
   * `readPrMerge` itself, the same promise. True only if every read was made.
   */
  readJobPrMerges(jobId: string, opts: { force?: boolean } = {}): Promise<boolean> {
    const first = this.readPrMerge(jobId, opts);
    const job = this.store.getJob(jobId);
    const extras = job === null ? [] : extrasOf(job).filter((x) => x.pr?.url != null);
    if (extras.length === 0) return first;
    return Promise.all([first, ...extras.map((x) => this.readPrMerge(jobId, { ...opts, repo: x.name }))]).then((all) => all.every(Boolean));
  }

  /**
   * Nick's Merge: reads the PR fresh (past the throttle), then the machine merges it only if that reading is safe
   * (`mergeBlock`). Waits for `gh pr merge` to end, and returns why not, gh's reason if it failed, or null once merged.
   */
  async mergeNow(jobId: string): Promise<string | null> {
    const job = this.store.getJob(jobId);
    if (!job) return `no job ${jobId}`;
    // A job across repos has no single Merge: Merge all merges them in order, with each deploy (MR8).
    if (extrasOf(job).length > 0) return this.mergeAll(jobId);
    if (job.prUrl !== null && !isGitHubPr(job.prUrl)) return `only GitHub PRs merge from ARIADNE: open ${job.prUrl} to merge it there`;
    if (!(await this.readPrMerge(jobId, { force: true }))) {
      // No fresh reading, so nothing merges on an old one. Say why when the job says it (a step on it, a merge going).
      const now = this.store.getJob(jobId);
      const why = now === null ? null : mergeBlock(now);
      return why !== null && !why.startsWith('Reading') ? why : "couldn't read the PR just now, so nothing was merged: try again";
    }
    const refused = this.dispatch(jobId, { type: 'MergePr' });
    if (refused !== null) return refused;
    await this.merges.get(jobId);
    return this.store.getJob(jobId)?.mergeError ?? null;
  }

  /**
   * Nick arms Merge when checks pass, read fresh first, or cancels it. Returns why not, or null. For a job across repos every repo is read
   * and armed, and the chain merges them in the owner's order as each passes (MR8).
   */
  async mergeWhenReady(jobId: string, on: boolean): Promise<string | null> {
    const job = this.store.getJob(jobId);
    if (job !== null && extrasOf(job).length > 0) {
      if (!on) return this.dispatch(jobId, { type: 'MergeWhenReady', on });
      if (!(await this.readUnmergedPrs(jobId))) return "couldn't read every PR just now: try again";
      return this.dispatch(jobId, { type: 'MergeWhenReady', on, chain: this.chainOrder(this.mustGetJob(jobId)) });
    }
    if (on && !(await this.readPrMerge(jobId, { force: true }))) return "couldn't read the PR just now: try again";
    return this.dispatch(jobId, { type: 'MergeWhenReady', on });
  }

  /** Reads every repo's PR that has not merged, fresh. True only if every read was made. */
  private async readUnmergedPrs(jobId: string): Promise<boolean> {
    const job = this.store.getJob(jobId);
    if (job === null) return false;
    const reads = this.repoSlots(job)
      .filter((s) => prOf(job, s.extra).url !== null && !repoMerged(job, s.extra))
      .map((s) => this.readPrMerge(jobId, { force: true, ...(s.extra === null ? {} : { repo: s.extra }) }));
    return (await Promise.all(reads)).every(Boolean);
  }

  /** The primary's name and every repo's name in the owner's merge order, from the job's rows (the stored `after` chain): what the chain's events carry. */
  private chainOrder(job: Job): { primary: string; order: string[] } {
    const slots = this.repoSlots(job);
    return { primary: (slots.find((s) => s.extra === null) as RepoSlot).name, order: slots.map((s) => s.name) };
  }

  /**
   * Nick's Merge all (D41, MR8): every PR not yet merged is read fresh, then the machine refuses the whole action, naming the first repo whose
   * PR can't merge, or starts the chain: merge, read the merge commit, run that repo's deploy and wait for it, then the next. Returns why
   * not, or null once the chain has started (it runs on its own). From a stopped chain it is Retry from the repo it stopped at.
   */
  async mergeAll(jobId: string): Promise<string | null> {
    const job = this.store.getJob(jobId);
    if (!job) return `no job ${jobId}`;
    if (extrasOf(job).length === 0) return 'only a job across repos merges all its PRs';
    if (!(await this.readUnmergedPrs(jobId))) return "couldn't read every PR just now, so nothing was merged: try again";
    return this.dispatch(jobId, { type: 'MergeAll', ...this.chainOrder(this.mustGetJob(jobId)) });
  }

  /**
   * One repo's merge in the chain (the MergeRepo effect): the PR is read fresh, and only if it is still safe to merge (`repoMergeBlock`, the
   * rule the preflight used) does `gh pr merge` run; then the merge commit is read and RepoMergeEnded sent. A repo that is no longer safe ends
   * the chain there, with why: nothing is merged on an old reading, and nothing is ever reverted.
   */
  private async mergeChainRepo(jobId: string, slot: string | null): Promise<void> {
    const end = (event: { ok: boolean; sha?: string; error?: string }): void => {
      if (!this.halted) this.dispatch(jobId, { type: 'RepoMergeEnded', repo: slot, ...event });
    };
    const first = this.store.getJob(jobId);
    if (!first) return;
    if (!(await this.readPrMerge(jobId, { force: true, ...(slot === null ? {} : { repo: slot }) }))) {
      end({ ok: false, error: "couldn't read the PR just now, so nothing was merged: Retry" });
      return;
    }
    const job = this.store.getJob(jobId);
    const url = job === null ? null : prOf(job, slot).url;
    if (job === null || url === null) return;
    // The chain's own merge flag is set while this runs: judge the PR as it would be without it.
    const why = repoMergeBlock(withRepoPr(job, slot, { merging: null }), slot);
    if (why !== null) {
      end({ ok: false, error: why });
      return;
    }
    const path = this.repoPathOf(job, slot);
    const cwd = existsSync(path) ? path : undefined;
    try {
      await mergePr(this.exec, cwd, url);
    } catch (err) {
      end({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let sha: string | null = null;
    for (let i = 0; i < MERGE_SHA_TRIES && sha === null && !this.halted; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, this.opts.mergeShaRetryMs ?? MERGE_SHA_RETRY_MS));
      sha = await prMergeState(this.exec, cwd, url).then((s) => (s.merged ? s.sha : null)).catch(() => null);
    }
    end(sha === null ? { ok: true } : { ok: true, sha });
  }

  /**
   * The one confirmation before a merge, naming the PR, the trunk and what follows from the repo's deploy settings,
   * read as the deploy after the merge will read them.
   */
  mergeQuestion(jobId: string, whenChecksPass = false): string {
    const job = this.store.getJob(jobId);
    if (!job?.prUrl) return 'No PR is open.';
    // A job across repos asks once for all its PRs, naming each in order with the deploy that follows it (MR8).
    if (extrasOf(job).length > 0) {
      const steps: ChainStep[] = this.repoSlots(job)
        .filter((s) => !repoMerged(job, s.extra) && prOf(job, s.extra).url !== null)
        .map((s) => {
          const url = prOf(job, s.extra).url as string;
          return { name: s.name, prUrl: url, trunk: extraNamed(job, s.extra ?? '')?.baseBranch ?? job.baseBranch, follow: followLine(this.followOf(job, s.extra)), byHand: !isGitHubPr(url) };
        });
      return mergeAllQuestion(steps, whenChecksPass);
    }
    return mergeQuestion({ prUrl: job.prUrl, trunk: job.baseBranch, follow: this.followOf(job), whenChecksPass });
  }

  private followOf(job: Job, slot: string | null = null): MergeFollow {
    let config: RepoConfig = {};
    const repoPath = this.repoPathOf(job, slot);
    try {
      config = this.repos.config(repoPath);
      const repo = repoNameOf(repoPath, config);
      const recipe = recipeOf(config);
      const mode = deployModeOf(config);
      if (mode === 'off' || recipe === null) return { mode: 'none', repo, restart: false };
      const restart = recipe.steps.some((s) => s.type === 'restart-self');
      if (restart && this.opts.updatesByRelease === true) return { mode: 'none', repo, restart: false };
      return { mode, repo, restart };
    } catch {
      // Settings that don't read: the deploy will fail on its card and wait on Nick, so it asks.
      return { mode: 'card', repo: repoNameOf(repoPath, config), restart: false };
    }
  }

  /** `gh pr merge` for the MergePr effect, then the merge commit, then MergeEnded. */
  private async merge(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job?.prUrl) return;
    const cwd = existsSync(job.repoPath) ? job.repoPath : undefined;
    try {
      await mergePr(this.exec, cwd, job.prUrl);
    } catch (err) {
      if (!this.halted) this.dispatch(jobId, { type: 'MergeEnded', ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    // GitHub may take a moment to give the merge commit; without it, the deploy reads it from the PR itself.
    let sha: string | null = null;
    for (let i = 0; i < MERGE_SHA_TRIES && sha === null && !this.halted; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, this.opts.mergeShaRetryMs ?? MERGE_SHA_RETRY_MS));
      sha = await prMergeState(this.exec, cwd, job.prUrl).then((s) => (s.merged ? s.sha : null)).catch(() => null);
    }
    if (this.halted) return;
    // The PR watch may have seen the merge first and moved the job on: then this is refused, and nothing doubles.
    this.dispatch(jobId, sha === null ? { type: 'MergeEnded', ok: true } : { type: 'MergeEnded', ok: true, sha });
  }

  /** Reads every armed job's PR again, past the throttle: the read merges it once its checks pass. */
  watchArmed(): void {
    for (const job of this.store.allJobs()) {
      if ((job.mergeWhenReady ?? null) !== null && job.cleared === null) void this.readPrMerge(job.id, { force: true });
      // A job across repos armed with Merge when checks pass: every repo's PR is read, and the chain merges each as its turn comes.
      else if (job.chain?.armed === true && job.chain.stopped === null && job.cleared === null) void this.readJobPrMerges(job.id, { force: true });
    }
  }

  /** Reads the merge state of every job at an open PR, throttled as readPrMerge is. */
  readPrMerges(): void {
    for (const job of this.store.allJobs()) {
      if (job.stage === 'pr' && job.prUrl !== null && job.cleared === null) void this.readJobPrMerges(job.id);
    }
  }

  /** Nick's "It is merged": the PR's merge state is read fresh first, and the machine refuses it while it conflicts. */
  async markMerged(jobId: string, repo: string | null = null): Promise<string | null> {
    await this.readPrMerge(jobId, { force: true, ...(repo === null ? {} : { repo }) });
    return this.dispatch(jobId, repo === null ? { type: 'PrMerged' } : { type: 'PrMerged', repo });
  }

  /**
   * Ask me these (the job screen's, on an answer that was never approved): raises the card from the job's stored finding.md
   * (its `## Questions for Nick` section, or an older finding's open-question heading, which Nick's own press allows), or from
   * the questions already kept on the job when the file is gone. It runs no step and starts no session, so it costs nothing.
   * The window sends only the press: the questions are read here, from the file the job's step wrote, never taken from it.
   * Returns why not, or null.
   */
  askQuestions(jobId: string): string | null {
    const job = this.store.getJob(jobId);
    if (!job) return `no job ${jobId}`;
    const folder = this.store.getWorkspace(jobId)?.worktree;
    const text = folder ? readHandover(folder, 'finding.md') : null;
    const kept = (job.questions ?? []).map((q) => ({ text: q.text, recommended: q.recommended }));
    const fromFile = text !== null ? parseQuestions(text, true) : [];
    const questions = fromFile.length > 0 ? fromFile : kept;
    if (questions.length === 0) {
      return text === null ? "the job's finding.md is gone and it kept no questions" : 'its finding lists no questions for you';
    }
    return this.dispatch(jobId, { type: 'QuestionsRaised', questions });
  }

  /** Makes a new repo's remote, pushes main and adds it to repos.json; then the app opens it for trust, and the job starts. */
  private async createRemote(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (job?.waiting?.kind !== 'create-remote') return;
    let repo: { name: string; path: string };
    try {
      repo = await publishRepo(this.exec, this.opts.dataDir, job.waiting, job.repoPath);
    } catch (err) {
      if (!this.halted) this.dispatch(jobId, { type: 'RemoteCreated', ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (this.halted) return;
    try {
      this.opts.onRepoReady?.(repo);
    } catch (err) {
      // The trust tab is a convenience: the remote is made either way, so the job carries on.
      this.opts.notify?.(jobId, `couldn't open ${repo.path} for folder trust: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.dispatch(jobId, { type: 'RemoteCreated', ok: true });
  }

  private track(jobId: string, step: Promise<void>): void {
    const tracked = step.finally(() => {
      if (this.stepping.get(jobId) === tracked) this.stepping.delete(jobId);
    });
    this.stepping.set(jobId, tracked);
  }

  /**
   * Ends a closed job's work: denies its open approvals, stops its running step and waits for it to end, then removes
   * its worktrees through safe-remove. The branch, the record and the step runs stay.
   */
  private async closeJob(job: Job, approvals: string[]): Promise<void> {
    for (const id of approvals) {
      this.server.answer(id, false);
      this.store.approvalAnswered(id, this.now(), 'denied: the job was closed');
    }
    const live = this.live.get(job.id);
    if (live) {
      live.cancelled = true;
      live.claude?.kill();
    }
    await this.removeWorktrees(job);
  }

  /**
   * Removes the job's worktree and its reviewer's copy, those still there, through safe-remove, once any step or base
   * move of the job has ended. One removal per job at a time, so a Clear straight after a Cancel waits for it.
   */
  private removeWorktrees(job: Job): Promise<void> {
    const removal = (async () => {
      await this.removing.get(job.id);
      await this.stepping.get(job.id);
      await this.moving.get(job.id);
      // Stopped meanwhile (the app quitting): its store may be closed, and the worktree goes at the next Cancel or Clear.
      if (this.halted) return;
      const w = this.store.getWorkspace(job.id);
      // An investigation's or planning job's folder is not a worktree: it holds only its handover files, kept as its record.
      if (!w || isPlainKind(job)) return;
      // A job with extra repos: every row of its own (MR4), and the local branches the design lets go. One repo: as it always was.
      const rows = this.store.getWorkspaces(job.id);
      const stored = this.store.getJob(job.id) ?? job;
      // A job with extras is multi-repo even when only its primary's row was written (an extra failed before its own).
      if (isMultiRepo(rows) || extrasOf(stored).length > 0) {
        const ports = { exec: this.exec, remove: (path: string, repoPath: string) => this.removeQuietly(job, path, repoPath), notify: (t: string) => this.opts.notify?.(job.id, t) };
        await cleanJobRepos(ports, stored, rows);
        return;
      }
      for (const path of [reviewDirOf(w), w.worktree]) await this.removeQuietly(job, path);
    })();
    const tracked = removal.finally(() => {
      if (this.removing.get(job.id) === tracked) this.removing.delete(job.id);
    });
    this.removing.set(job.id, tracked);
    return tracked;
  }

  /** Clears every done job in Done more than 7 days. The machine says which may go (AutoClear's rules). */
  autoClear(): void {
    for (const job of this.store.allJobs()) {
      if (job.stage === 'done' && job.cleared === null) this.dispatch(job.id, { type: 'AutoClear' });
    }
  }

  /** Done when any worktree removal started so far has ended. For tests and the control commands. */
  async settled(jobId: string): Promise<void> {
    await this.removing.get(jobId);
  }

  /** Removes a worktree through safe-remove if it is there. A failure is told, never thrown: the job goes on. */
  private async removeQuietly(job: Job, path: string, repoPath: string = job.repoPath): Promise<void> {
    if (!existsSync(path)) return;
    try {
      await removeWorktree(this.tools(job, repoPath), path);
      this.opts.notify?.(job.id, `removed ${path}`);
    } catch (err) {
      this.opts.notify?.(job.id, `couldn't remove ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Records, BEFORE the push, that ARIADNE pushes a branch of a multi-repo job, so clean-up keeps it whatever happens next: the
   * primary's, or the extra repo's named by `repo` (open-pr's loop and Bring up to date, one repo at a time). A single-repo job's
   * row is not touched: it reads exactly as it did.
   */
  private markPushed(jobId: string, repo: string | null = null): void {
    const rows = this.store.getWorkspaces(jobId);
    const row = repo === null ? rows.find((r) => r.repo === undefined) : rows.find((r) => r.repo !== undefined && r.repo.toLowerCase() === repo.toLowerCase());
    if (row && isMultiRepo(rows)) this.store.saveWorkspace({ ...row, pushed: true });
  }

  /** Moves the job's worktree to a fresh fetch of `branch`. If that fails, the card goes back to the old base. */
  private async moveBase(job: Job, branch: string): Promise<void> {
    await this.moving.get(job.id);
    const w = this.store.getWorkspace(job.id);
    if (!w || w.baseBranch === branch) return;
    try {
      this.store.saveWorkspace(await moveBase(this.exec, job.repoPath, w, branch, this.prRemote(job)));
    } catch (err) {
      this.opts.notify?.(job.id, `couldn't move the base to ${branch}: ${err instanceof Error ? err.message : String(err)}`);
      this.dispatch(job.id, { type: 'BaseChanged', branch: w.baseBranch });
    }
  }

  private async runStep(jobId: string, e: Extract<Effect, { type: 'RunStep' }>, answering: boolean): Promise<void> {
    const live: Live = {
      claude: null,
      approvalTimedOut: null,
      approvalWaitedMs: 0,
      refused: null,
      cancelled: false,
      stoppedForRestart: false,
      recent: [],
      activity: { lastEventAt: null, calls: [] },
      folder: null,
      commands: {},
      review: false,
      repoCommands: {},
    };
    this.live.set(jobId, live);
    let outcome: StepOutcome;
    let runId: number | null = null;
    let result: RunResult | null = null;
    /** The model the step's run was started with, once chosen: a run that stops the job is a failure on it. */
    let chosen: StepModel | null = null;
    /** The step's friction note, read from its folder once its run ends (a reviewer's before its copy goes). */
    let friction: string | null = null;
    let frictionRead = false;
    const readFriction = (): string | null => {
      if (frictionRead || live.folder === null) return null;
      frictionRead = true;
      try {
        return takeFriction(live.folder);
      } catch {
        // A folder already gone (a closed job's) has no note to read.
        return null;
      }
    };
    try {
      const hold = this.holds.get(jobId);
      if (hold?.step === e.step) {
        const at = this.store.getWorkspace(jobId)?.worktree ?? 'its worktree';
        this.opts.notify?.(jobId, `held before ${e.step}: change the job's branch in ${at}, then: release ${jobId}`);
        await hold.released;
        if (this.halted) return;
      }
      // A budget limit reached holds this run on a card instead of starting it (never mid-run: nothing is killed). Checked
      // here, as a run is about to start, so every way a step starts (the machine's next step, an answer, Resume, a restart)
      // meets it. No model call: the check reads what is stored.
      if (this.pauseForBudget(jobId, e, answering)) return;
      const claude = this.claude();
      if (claude === null) {
        throw new SignInError({ tool: 'claude', missing: true }, "claude isn't installed: install it from the Setup screen, and the step carries on");
      }
      let refusal: string | null;
      try {
        refusal = await checkSubscription(this.exec, claude, this.env);
      } catch (err) {
        throw new SignInError({ tool: 'claude', missing: true }, `claude can't be started: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Not on a claude.ai login (signed out, or on another method): signing in again on the Setup screen fixes it.
      if (refusal !== null) throw new SignInError({ tool: 'claude', missing: false }, `${refusal}: sign in again on the Setup screen`);
      await this.moving.get(jobId);
      const job = this.mustGetJob(jobId);
      const known = await this.workspace(job);
      // Bring up to date: the app starts the merge (fetch and merge are on the never-trust list), and the step runs
      // against the trunk commit it merges, so `<base>` and the check at its end use it. A resumed step's merge is kept.
      // A merge-state read still going fetches in the same repo: it ends first, so two fetches don't meet.
      // A job across repos brings ONE repo's PR up to date: the extra the job names (D41, MR7), else the primary's, and then it all
      // runs against that repo's row, remote and trunk. A single-repo job takes the primary's, as it always did.
      const updating = e.step === 'update' ? this.updateRowOf(job, known) : known;
      const updateRemote = job.updateRepo === undefined ? this.prRemote(job) : this.remoteOfExtra(job, job.updateRepo);
      if (e.step === 'update') await this.mergeReads.get(readKey(jobId, job.updateRepo ?? null))?.going;
      const w = e.step === 'update' ? { ...updating, baseCommit: await startMerge(this.exec, updating, updateRemote) } : known;
      let resume = e.session.mode === 'resume';
      const sessionId = e.session.mode === 'resume' ? e.session.sessionId : randomUUID();
      if (!resume) {
        // Before spawning, so a crash before the session's first event still leaves an id to resume.
        const rejected = this.dispatch(jobId, { type: 'SessionStarted', step: e.step, sessionId });
        if (rejected !== null) throw new Error(rejected);
      }

      // Reviewers work in their own clean worktree of the job's branch, which holds no brief or plan.
      // A multi-repo job's reviewer gets a plain folder of one detached copy per repo (MR2); a single repo's is as it was.
      const isReview = e.step === 'review' || e.step === 'recheck';
      const rows = this.store.getWorkspaces(jobId);
      const multi = isMultiRepo(rows);
      // A multi-repo builder's working folder is the plain job folder, which holds the handover files and a worktree per repo
      // (D41, MR3: edits are allowed under it and nowhere else); the reviewer's is its own `<job>-review/`.
      const dir = isReview ? (multi ? reviewFolderOf(w) : reviewDirOf(w)) : multi ? jobFolderOf(w) : w.worktree;
      const handoverFrom = multi ? jobFolderOf(w) : w.worktree;
      live.folder = dir;
      live.review = isReview;
      if (isReview) {
        if (multi) await prepareReviewWorktrees((x) => this.tools(job, x.repoPath ?? job.repoPath), rows, dir, !resume);
        else await prepareReviewWorktree(this.tools(job), w, dir, !resume);
        copyHandover(handoverFrom, dir, 'done-when.md');
        if (e.step === 'recheck' && !resume) copyHandover(handoverFrom, dir, 'findings.md');
      }
      const stepDir: Workspace = { ...w, worktree: dir };

      if (!existsSync(skillFile(this.methodDir, e.step))) {
        throw new Error(`the method plugin has no skill for ${e.step}: ${skillFile(this.methodDir, e.step)}`);
      }
      const investigating = job.kind === 'investigate' || job.kind === 'triage';
      // A triage is told its ticket and that it changes and sends nothing (prompts.ts); it searches the known repos as an investigation does.
      const triage = job.kind === 'triage' && job.ticketKey ? { ticketKey: job.ticketKey } : null;
      const planning = job.kind === 'plan-phase' ? this.planningContext(job) : null;
      // No repo of its own: no repo config, commands or trunk to guard.
      const plain = investigating || planning !== null;
      // (Bring up to date on an extra repo of a job across repos works in that repo's config: its commands and trunk.)
      const repo = plain ? {} : this.repos.config(w.repoPath ?? job.repoPath);
      // The size limits, read fresh like every repo setting: a bad value stops the step, never silently the default.
      const sized = ['understand', 'plan', 'build', 'fix'].includes(e.step) && !plain;
      // A project job's own limits (Options) go over the repo's; a settings.json that doesn't read gives the repo's alone.
      const limits = sized ? limitsOf(repo, job.project ? projectSizeLimits(this.opts.dataDir, job.project.project) : null) : null;
      if (limits !== null && 'error' in limits) {
        throw new Error(`repos.json's size limits for ${repoNameOf(job.repoPath, repo)}: ${limits.error}. Fix it, then Resume`);
      }
      // A multi-repo job (D41, MR5): each repo is measured in its own worktree against its own limits and test command, and the
      // job as a whole against the primary's `jobSmall` (or the defaults). A single-repo job has none of this and reads as before.
      const multiCheck = sized && !isReview && multi ? this.multiCheckOf(job, rows) : null;
      // The risk tier's low-risk paths (the repo's own `lowRisk` replaces the default), read fresh and refused if bad, as the limits are.
      // A multi-repo job's are every repo's own, each qualified by the repo's folder in the job folder.
      const lowRisk = (e.step === 'build' || e.step === 'fix') && !plain ? (multi ? this.multiLowRisk(job, rows) : lowRiskOf(repo)) : null;
      if (lowRisk !== null && 'error' in lowRisk) {
        throw new Error(`repos.json's ${lowRisk.error}. Fix it, then Resume`);
      }
      const commands = withBase(repo.commands ?? {}, w.baseCommit);
      live.commands = commands;
      if (multi) live.repoCommands = Object.fromEntries(rows.map((row) => [folderNameOf(row), withBase(this.repos.config(row.repoPath ?? job.repoPath).commands ?? {}, row.baseCommit)]));
      const knownRepos = this.repos.list();
      const searchRepos = investigating ? knownRepos : null;
      const question = readHandover(dir, 'question.md');
      removeHandover(dir, 'question.md');
      // A job across repos (D41, MR6) is told its repos' folders, bases and commands; understand and the later steps, not update.
      const multiPrompt = multi && MULTI_PROMPT_STEPS.includes(e.step) ? this.multiPromptOf(job, e.step, rows, dir, isReview) : null;
      const methodRepos: MethodRepos = { known: knownRepos.map((r) => r.name), job: multi ? rows.map(folderNameOf) : null };
      const prompt = stepPrompt(
        e.step,
        {
          request: job.request,
          ticketKey: job.ticketKey,
          baseCommit: w.baseCommit,
          commands,
          investigate: searchRepos ? { repos: searchRepos } : null,
          triage,
          planning,
          hasPlan: e.step === 'fix' && readHandover(dir, 'plan.md') !== null,
          carriedOn: carriedOnLines(job.sizeOverrides),
          ...(job.sizeBypass === true ? { sizeBypass: true } : {}),
          limits: limits !== null && !('error' in limits) ? limits : null,
          ...(multiPrompt !== null ? { multi: multiPrompt } : {}),
          // Bring up to date on one repo of a job across repos: told whose PR, and where its worktree is (the step works in the job folder).
          ...(multi && e.step === 'update' ? { updateIn: { repo: folderNameOf(w), dir: w.worktree, job: dir } } : {}),
        },
        e.message,
        answering ? question : null,
      );
      // The trunk from repos.json, and the job's own base if it differs.
      const protectedTrunks = !plain && guardrailsOf(repo).protectTrunk ? [...new Set([repo.trunk ?? w.baseBranch, w.baseBranch])] : null;
      // What it may read beyond its own folder: the known repos in every step, and for planning the brief's folder (it links notes).
      const readable = planning ? [...planning.repos.map((r) => r.path), dirname(planning.brief)] : knownRepos.map((r) => r.path);
      const settingsFile = this.writeSettings(job, e.step, rows, commands, protectedTrunks, readable);
      const model = modelFor(e.step, job, this.stepModels());
      chosen = model;

      const runOnce = (): { id: number; done: Promise<RunResult> } => {
        if (live.cancelled) throw new Error('the job was closed before its session started');
        if (live.stoppedForRestart) throw new Error("the step was stopped for ARIADNE's restart before its session started");
        const id = this.store.startRun(jobId, e.step, sessionId, this.now());
        this.store.setRunClaude(id, claude.file, claude.version ?? null);
        this.store.setRunModel(id, model.model, model.effort);
        const args = stepArgs({ sessionId, resume, settingsFile, strictMcp: true, pluginDir: this.methodDir, model: model.model, effort: model.effort });
        const running = startClaude(claude, args, {
          cwd: dir,
          env: this.jobEnv(jobId),
          prompt,
          onMessageTaken: () => this.opts.notify?.(jobId, 'the running step took your message in'),
          onEvent: () => {
            live.activity.lastEventAt = this.now();
            this.opts.onActivity?.(jobId);
          },
          onTool: (call) => {
            live.recent.push(call);
            if (live.recent.length > RECENT_CALLS) live.recent.shift();
            // The call is a sign of life too: the last event is never older than the last call.
            const at = this.now();
            live.activity.lastEventAt = at;
            live.activity.calls.push({ at, text: call });
            if (live.activity.calls.length > RECENT_CALLS) live.activity.calls.shift();
            this.opts.onActivity?.(jobId);
          },
          onRateLimit: (windows) => {
            this.usageReading = { at: this.now(), windows: windows.map((w) => ({ ...w })) };
            this.opts.onActivity?.(jobId);
          },
          onInit: (init) => {
            if (this.halted) return;
            this.store.setRunApiKeySource(id, init.apiKeySource);
            if (init.model !== null) this.store.setRunModelUsed(id, init.model);
            if (init.apiKeySource !== 'none') {
              live.refused = `the step ran with apiKeySource "${init.apiKeySource}", not the claude.ai login, so the app ended it`;
              running.kill();
              return;
            }
            const notLoaded = methodNotLoaded(init, this.methodDir);
            if (notLoaded !== null) {
              live.refused = `${notLoaded}, so the app ended the step`;
              running.kill();
            }
          },
        });
        live.claude = running;
        if (running.pid !== undefined) this.store.setRunPid(id, running.pid);
        return { id, done: running.done };
      };

      let attempt = runOnce();
      runId = attempt.id;
      result = await attempt.done;
      if (this.halted) return;
      if (resume && !live.cancelled && !live.stoppedForRestart && result.init === null && /no conversation found/i.test(result.stderrTail)) {
        // The app stopped before the session was first written. Start it under the same id.
        this.endRun(attempt.id, 'no-session');
        resume = false;
        attempt = runOnce();
        runId = attempt.id;
        result = await attempt.done;
        if (this.halted) return;
      }
      friction = readFriction();
      outcome = await this.outcomeOf(e.step, result, live, stepDir, limits, multiCheck, methodRepos);
      // A job across repos: the order the owner fixed is judged here, at plan time, against each repo's deploy recipe (D41, MR7).
      if (e.step === 'plan' && multi && outcome.kind === 'finished') {
        outcome = { ...outcome, check: { ...outcome.check, orderProblem: this.orderProblemOf(job, rows) } };
      }
      // A step that needs live data writes data-request.md and ends. The reviewer isn't told about it, so a review stays
      // independent of live data. Read fresh (rules, guards, and whether a read was answered), judged by the machine.
      if (outcome.kind === 'finished' && DATA_STEPS.includes(e.step)) {
        const dataRequest = readDataRequest(stepDir.worktree, this.opts.dataDir, this.mustGetJob(jobId));
        if (dataRequest) outcome = { ...outcome, check: { ...outcome.check, dataRequest } };
      }
      // The risk tier is decided from the files the branch changes, read here from git (never from what the agent said): the
      // machine compares them with the repo's low-risk paths.
      if (lowRisk !== null && 'patterns' in lowRisk && outcome.kind === 'finished' && outcome.check.hasChanges === true) {
        // A multi-repo job's files are each repo's own, as <repo>/<path>, so they meet the qualified patterns.
        const files = multi ? (await Promise.all(rows.map(async (x) => (await changedFiles(this.exec, x)).map((f) => `${folderNameOf(x)}/${f}`)))).flat() : await changedFiles(this.exec, stepDir);
        // The same files check the builder's Done-when report: a met item must name a file or test that is in this diff.
        const delivery = readDelivery(stepDir.worktree, e.step, files);
        outcome = { ...outcome, check: { ...outcome.check, risk: { files, patterns: lowRisk.patterns }, ...(delivery === null ? {} : { delivery }) } };
      }
      if (e.step === 'plan-phase' && outcome.kind === 'finished' && outcome.check.planExists === true) {
        outcome = { ...outcome, check: { ...outcome.check, phasePlanError: this.phasePlanError(this.mustGetJob(jobId), stepDir) } };
      }
      // A job across repos: the merge is finished or not in THAT repo's worktree, not in the job folder the step worked from.
      if (e.step === 'update' && multi && outcome.kind === 'finished') {
        outcome = { ...outcome, check: { ...outcome.check, mergeDone: await mergeDone(this.exec, w, w.baseCommit) } };
      }
      if (e.step === 'update' && outcome.kind === 'finished' && outcome.check.mergeDone === true && !live.cancelled && !live.stoppedForRestart) {
        // The merge is committed and checked: the app pushes the job's own branch, never the trunk, with no force. From
        // here the job's diff is against the trunk it merged. (An extra repo's branch is pushed to its own PR remote, and has no
        // mirrors: open-pr refused any, as they aren't supported there yet.)
        const mirrors = job.updateRepo === undefined ? mirrorsOf(this.repos.config(job.repoPath)) : [];
        this.markPushed(jobId, job.updateRepo ?? null);
        await pushJobBranch(this.exec, w, updateRemote);
        await this.pushToMirrors(jobId, w, mirrors);
        await endUpdate(this.exec, w);
        this.store.saveWorkspace({ ...updating, baseCommit: w.baseCommit });
        outcome = { kind: 'finished', check: { ...outcome.check, pushed: true } };
      }
      if (isReview && outcome.kind === 'finished') {
        copyHandover(dir, handoverFrom, 'findings.md');
        // The reviewer's copy is thrown away once its findings are back, as the skill tells it. A question or a stop
        // keeps it, so the reviewer can carry on there.
        // A multi-repo reviewer's folder is no worktree: each copy goes through safe-remove, never the folder.
        for (const path of multi ? rows.map((x) => reviewCopyOf(w, x)) : [dir]) await this.removeQuietly(job, path);
      }
    } catch (err) {
      if (this.halted) return;
      if (result !== null) friction ??= readFriction();
      outcome = { kind: 'failed', reason: err instanceof Error ? err.message : String(err), ...(err instanceof SignInError ? { signIn: err.hold } : {}) };
    } finally {
      if (this.live.get(jobId) === live) this.live.delete(jobId);
    }
    // A claude run that failed may have lost its sign-in on the way (it lapsed mid-step): claude is asked, not its
    // error read. Signed in, the failure stays an ordinary one.
    // Stopped for ARIADNE's restart: the job is stopped and its run ended already. The killed run's end changes nothing.
    if (live.stoppedForRestart) return;
    if (outcome.kind === 'failed' && !outcome.signIn && result !== null && !live.cancelled && live.refused === null) {
      const hold = await this.holdFor('claude');
      if (this.halted) return;
      if (hold !== null) outcome = { ...outcome, signIn: hold };
    }
    // The runner stopped while the step ended (the app quitting, a test's teardown): its store may be closed.
    if (this.halted) return;
    if (runId !== null) {
      const r = result?.result;
      this.endRun(runId, live.cancelled ? 'cancelled' : outcome.kind, { durationMs: r?.durationMs, numTurns: r?.numTurns, costUsd: r?.costUsd, usage: r?.usage, modelUsage: r?.modelUsage });
    }
    // A cancelled run is no failure of its step: the job has ended anyway.
    const model = chosen !== null && !live.cancelled ? { model: chosen.model } : {};
    this.dispatch(jobId, { type: 'StepEnded', step: e.step, outcome, ...(friction === null ? {} : { friction }), ...model });
  }

  /**
   * The budget (src/core/budget.ts) for the job, per limit: its project's, else its repo's, else Options', else the history
   * default; plus what Continue has added. A repo's budget that doesn't read throws (the step stops: fix it, then Resume).
   */
  private budgetFor(job: Job): EffectiveBudget {
    const plain = isPlainKind(job);
    const repos = this.repos.list();
    const config = plain ? {} : this.repos.config(job.repoPath);
    const repo = budgetOf(config, repoNameOf(job.repoPath, config));
    if ('error' in repo) throw new Error(`${repo.error}. Fix it, then Resume`);
    const projectName = job.project?.project ?? job.planning?.project ?? null;
    const project = projectName === null ? null : (readProjects(this.opts.dataDir, repos).projects.find((p) => p.name.toLowerCase() === projectName.toLowerCase())?.budget ?? null);
    return effectiveBudget({
      defaults: budgetDefaults(this.store.allJobs(), this.store.allRuns()),
      settings: readBudgetSettings(this.opts.dataDir).budget,
      repo: repo.budget,
      project,
      extra: job.budgetExtra ?? null,
    });
  }

  /** Holds the run about to start on a budget card when a limit is reached. True when it did: the caller starts nothing. */
  private pauseForBudget(jobId: string, e: Extract<Effect, { type: 'RunStep' }>, answering: boolean): boolean {
    const job = this.mustGetJob(jobId);
    const hit = budgetHit(this.store.runsFor(jobId), this.budgetFor(job), e.step, e.session.mode === 'resume' ? e.session.sessionId : null);
    if (hit === null) return false;
    const folder = this.store.getWorkspace(jobId)?.worktree ?? null;
    const read = (file: HandoverFile): string | null => {
      try {
        return folder === null ? null : readHandover(folder, file);
      } catch {
        return null;
      }
    };
    const steps = [...new Set(this.store.runsFor(jobId).map((r) => r.step as string))];
    const handoff = budgetHandoff(steps, { summary: read('summary.md'), doneWhen: read('done-when.md'), plan: read('plan.md'), findings: read('findings.md') });
    this.dispatch(jobId, { type: 'BudgetHit', ...hit, handoff, held: { step: e.step, session: e.session, message: e.message, answering } });
    return true;
  }

  /** The settings for the next run: the host's port, else models.json. */
  private stepModels(): ModelSettings {
    return (this.opts.stepModels ?? modelSettingsFile(this.opts.dataDir))();
  }

  /**
   * A multi-repo job's checks: each repo (the primary first) as its name, its workspace, its own size limits and `test` command,
   * and the whole job's limits from the primary's repos.json entry. A setting that doesn't read stops the step naming the repo.
   */
  private multiCheckOf(job: Job, rows: Workspace[]): MultiCheck {
    const projectLimits = job.project ? projectSizeLimits(this.opts.dataDir, job.project.project) : null;
    const repos = rows.map((row) => {
      const config = this.repos.config(row.repoPath ?? job.repoPath);
      const name = folderNameOf(row);
      const limits = limitsOf(config, projectLimits);
      if ('error' in limits) throw new Error(`repos.json's size limits for ${name}: ${limits.error}. Fix it, then Resume`);
      const test = config.commands?.test?.trim();
      return { name, w: row, limits, testCommand: test ? test : null };
    });
    const primary = this.repos.config(job.repoPath);
    const jobLimits = jobLimitsOf(primary);
    if ('error' in jobLimits) throw new Error(`repos.json's whole-job size limits for ${repoNameOf(job.repoPath, primary)}: ${jobLimits.error}. Fix it, then Resume`);
    return { repos, job: jobLimits };
  }

  /** A multi-repo job's low-risk paths: each repo's own (its `lowRisk`, else the default), qualified by its folder in the job folder. */
  private multiLowRisk(job: Job, rows: Workspace[]): { patterns: string[] } | { error: string } {
    const patterns: string[] = [];
    for (const row of rows) {
      const own = lowRiskOf(this.repos.config(row.repoPath ?? job.repoPath));
      if ('error' in own) return own;
      patterns.push(...own.patterns.map((p) => qualifyPattern(folderNameOf(row), p)));
    }
    return { patterns };
  }

  /**
   * What a multi-repo step is told of each repo, from the job's own stored rows: its folder for this step (the reviewer's copy, or the
   * worktree in the job folder), its own base commit and commands, and the order's `after`. For fix and recheck, the repos with an open
   * finding, read from the findings the step starts from.
   */
  private multiPromptOf(job: Job, step: StepName, rows: Workspace[], folder: string, review: boolean): MultiRepoPrompt {
    const primary = rows[0] as Workspace;
    const names = rows.map(folderNameOf);
    const findings = step === 'fix' || step === 'recheck' ? readHandover(step === 'fix' ? jobFolderOf(primary) : folder, 'findings.md') : null;
    return {
      folder,
      repos: rows.map((row, i) => ({
        name: folderNameOf(row),
        dir: review ? reviewCopyOf(primary, row) : row.worktree,
        baseCommit: row.baseCommit,
        commands: withBase(this.repos.config(row.repoPath ?? job.repoPath).commands ?? {}, row.baseCommit),
        after: i === 0 ? null : (extrasOf(job).find((x) => x.name === folderNameOf(row))?.after ?? null),
        primary: i === 0,
      })),
      affected: findings === null ? null : affectedRepos(findings, names),
    };
  }

  private async outcomeOf(step: StepName, result: RunResult, live: Live, w: Workspace, limits: SizeLimits | null = null, multi: MultiCheck | null = null, names: MethodRepos | null = null): Promise<StepOutcome> {
    if (live.refused !== null) return { kind: 'failed', reason: live.refused };
    if (live.approvalTimedOut !== null) {
      const minutes = Math.round(live.approvalWaitedMs / 60000);
      const text =
        `A permission prompt waited ${minutes} min with no answer, so the step was paused: ${live.approvalTimedOut}. ` +
        `Change '${PAUSE_SETTING}' in Options to change the wait. ` +
        `Answer to carry on; the step will ask for it again.`;
      writeFileSync(handoverPath(w.worktree, 'question.md'), text);
      return { kind: 'question', text };
    }
    if (result.init === null) {
      return { kind: 'failed', reason: `claude did not start (exit ${result.exitCode}): ${result.stderrTail.slice(0, 300)}` };
    }
    if (result.result === null) {
      return { kind: 'failed', reason: `claude ended without a result (exit ${result.exitCode}): ${result.stderrTail.slice(0, 300)}` };
    }
    if (result.result.isError || result.result.subtype !== 'success') {
      return { kind: 'failed', reason: `${result.result.subtype}: ${result.result.text.slice(0, 300)}` };
    }
    const question = readHandover(w.worktree, 'question.md')?.trim();
    if (question) return { kind: 'question', text: question };
    return { kind: 'finished', check: await gatherCheck(this.exec, step, w, limits, multi, names) };
  }

  /** A planning job's context: its project as it stands now (or null for a new one), its brief, and the known repos. */
  private planningContext(job: Job): PlanningContext {
    if (!job.planning) throw new Error('the planning job has no project or brief');
    const repos = this.repos.list();
    const project = this.projectNamed(job.planning.project, repos);
    const jobs = this.store.allJobs();
    return {
      project: project?.name ?? job.planning.project,
      brief: job.planning.brief,
      existing: project
        ? {
            goal: project.goal,
            phases: project.phases.map((p) => ({
              name: p.name,
              jobs: p.jobs.map((j) => ({ id: j.id, repo: j.repo, state: plannedState(project, j, jobs, new Set()) })),
            })),
          }
        : null,
      repos,
    };
  }

  private projectNamed(name: string, repos: { name: string; path: string }[]) {
    return readProjects(this.opts.dataDir, repos).projects.find((p) => p.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
  }

  /** Why a planning job's plan.md can't be added to its project as it stands now, or null when it can. */
  private phasePlanError(job: Job, w: Workspace): string | null {
    const planMd = readHandover(w.worktree, 'plan.md');
    if (planMd === null) return 'plan.md is missing';
    if (!job.planning) return 'the job has no project';
    const repos = this.repos.list();
    const project = projectForPlan(this.opts.dataDir, job.planning.project, repos);
    if (typeof project === 'string') return project;
    const checked = parsePhasePlan(planMd, project, repos);
    return typeof checked === 'string' ? checked : null;
  }

  /**
   * A lean job's understand (D58): the worktree is made, and brief.md and done-when.md are written from the request, with
   * no Claude run and no cost. It ends as understand does, saying nothing is to be planned, so the job goes to build.
   */
  private async leanUnderstand(jobId: string): Promise<void> {
    let outcome: StepOutcome;
    try {
      await this.moving.get(jobId);
      const job = this.mustGetJob(jobId);
      const w = await this.workspace(job);
      const lean = leanBrief(job.request);
      writeHandover(w.worktree, 'brief.md', lean.brief);
      writeHandover(w.worktree, 'done-when.md', `${lean.doneWhen}\n`);
      outcome = { kind: 'finished', check: { briefExists: true, doneWhenExists: true, visibleChange: false, title: lean.title, summary: lean.summary } };
    } catch (err) {
      outcome = { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    if (this.halted) return;
    this.dispatch(jobId, { type: 'StepEnded', step: 'understand', outcome });
  }

  private async appStep(
    jobId: string,
    step: 'open-pr' | 'check-pr' | 'leave-update',
    work: (w: Workspace, job: Job) => Promise<StepCheck>,
  ): Promise<void> {
    let outcome: StepOutcome;
    try {
      const job = this.mustGetJob(jobId);
      const w = this.store.getWorkspace(jobId);
      if (!w) throw new Error('the job has no worktree');
      outcome = { kind: 'finished', check: await work(w, job) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // A PR step on GitHub runs gh as the engineer: gh is asked whether it is signed in, rather than its error read.
      const hold = step !== 'leave-update' && (await this.onGitHub(jobId)) ? await this.holdFor('gh') : null;
      outcome = hold === null ? { kind: 'failed', reason } : { kind: 'failed', reason: `${reason} (${signInLine(hold)})`, signIn: hold };
    }
    if (this.halted) return;
    this.dispatch(jobId, { type: 'StepEnded', step, outcome });
  }

  /** The job's PRs go to GitHub, by its worktree's PR remote. */
  private async onGitHub(jobId: string): Promise<boolean> {
    const w = this.store.getWorkspace(jobId);
    const job = this.store.getJob(jobId);
    if (!w || !job || !existsSync(w.worktree)) return false;
    try {
      // A job across repos runs gh for any repo on GitHub: asked about gh if one of them is.
      if (extrasOf(job).length > 0) {
        for (const s of this.repoSlots(job)) {
          if (existsSync(s.row.worktree) && hostOf(await remoteUrlOf(this.exec, s.row.worktree, s.remote)) === 'github') return true;
        }
        return false;
      }
      return hostOf(await remoteUrlOf(this.exec, w.worktree, this.prRemote(job))) === 'github';
    } catch {
      return false;
    }
  }

  /**
   * A job with extra repos (D41, MR2): the plain job folder with a worktree per repo (`createJobWorktrees`), the primary's row
   * being the one returned (and `getWorkspace`'s). Nothing starts such a job yet, and the step's working folder is still the
   * primary's worktree until MR3 moves it to the job folder.
   */
  private async multiWorkspace(job: Job): Promise<Workspace> {
    const config = this.repos.config(job.repoPath);
    const plans: JobRepoPlan[] = [
      { name: repoNameOf(job.repoPath, config), primary: true, repoPath: job.repoPath, trunk: job.baseBranch, remote: this.prRemote(job), tools: this.tools(job) },
      ...extrasOf(job).map((x) => ({
        name: x.name,
        primary: false,
        repoPath: x.repoPath,
        trunk: x.baseBranch,
        remote: x.prRemote,
        tools: this.tools(job, x.repoPath),
      })),
    ];
    const rows = await createJobWorktrees(
      join(workRoot(this.opts.dataDir), 'jobs', job.id),
      job.id,
      plans,
      this.store.getWorkspaces(job.id),
      (w) => this.store.saveWorkspace(w),
    );
    const primary = rows[0];
    if (!primary) throw new Error('the job has no primary workspace');
    return primary;
  }

  private async workspace(job: Job): Promise<Workspace> {
    if (extrasOf(job).length > 0) return this.multiWorkspace(job);
    const known = this.store.getWorkspace(job.id);
    if (known) {
      if (!existsSync(known.worktree)) throw new Error(`the job's worktree is gone: ${known.worktree}`);
      return known;
    }
    if (isPlainKind(job)) {
      // No repo (yet), so no worktree: a plain folder for the handover files, under the work root.
      const folder = join(workRoot(this.opts.dataDir), job.kind === 'investigate' ? 'investigate' : job.kind === 'triage' ? 'triage' : 'plan', job.id);
      mkdirSync(join(folder, HANDOVER_DIR), { recursive: true });
      const plain: Workspace = { jobId: job.id, worktree: folder, branch: '', baseBranch: '', baseCommit: '' };
      this.store.saveWorkspace(plain);
      return plain;
    }
    const w = await createWorktree(
      this.tools(job),
      job.repoPath,
      join(workRoot(this.opts.dataDir), 'jobs', job.id),
      job.id,
      job.baseBranch,
      this.prRemote(job),
    );
    this.store.saveWorkspace(w);
    return w;
  }

  /**
   * The step's settings: the PermissionRequest hook, pointed at this run of the app. `rows` are the job's workspaces (the primary
   * first), read from the store: a multi-repo job's rules are built from them, one repo at a time (permissions.ts).
   */
  private writeSettings(
    job: Job,
    step: ClaudeStep,
    rows: Workspace[],
    commands: RepoCommands,
    protectedTrunks: string[] | null,
    readRepos?: string[],
  ): string {
    const dir = join(this.opts.dataDir, 'settings');
    mkdirSync(dir, { recursive: true });
    // The safety check runs before the card shows, so the hook may wait for both: it must outlast them.
    const timeout = Math.ceil((this.approvalTimeout() + VERDICT_TIMEOUT_MS) / 1000) + 60;
    const primary = rows[0];
    if (!primary) throw new Error('the job has no workspace');
    const multi = isMultiRepo(rows);
    const repos = multi ? rows.map((row) => this.repoPermission(job, row)) : undefined;
    const permissions = stepPermissions(step, {
      jobWorktree: multi ? jobFolderOf(primary) : primary.worktree,
      commands,
      protectedTrunks,
      request: job.request,
      readRepos,
      ...(repos ? { repos } : {}),
    });
    const hook = hookCommand(this.opts.nodePath ?? process.execPath, this.opts.hookScript, `http://127.0.0.1:${this.port}/permission/${job.id}`, this.opts.nodeEnv);
    const settings = { permissions, hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', ...hook, timeout }] }] } };
    const file = join(dir, `${job.id}-${step}.json`);
    writeFileSync(file, JSON.stringify(settings, null, 2));
    return file;
  }

  /** One repo of a multi-repo job for its permissions: its stored row, and its own repos.json settings, read fresh. */
  private repoPermission(job: Job, row: Workspace): RepoPermission {
    const repoPath = row.repoPath ?? job.repoPath;
    const config = this.repos.config(repoPath);
    const protectedTrunks = guardrailsOf(config).protectTrunk ? [...new Set([config.trunk ?? row.baseBranch, row.baseBranch])] : null;
    return { name: folderNameOf(row), worktree: row.worktree, repoPath, protectedTrunks };
  }

  /** A multi-repo step's places, from the job's rows as stored now (never from a prompt); null for a job with one repo. */
  private placesNow(jobId: string, live: Live): JobPlaces | null {
    return placesOf(this.store.getWorkspaces(jobId), live.review, (row) => live.repoCommands[folderNameOf(row)] ?? {});
  }

  /**
   * Nick's rule for cards (12 Dec 2026): a step's prompt reaches him only when asking.ts says it must (it leaves the
   * job's copy, or is on the never-trust list), or the safety check doesn't judge it safe and local. Otherwise it is
   * allowed with no card, and logged on the job with the check's reason. Static rules beat the check: only a command
   * with no reason to ask can be let through. The step waits for the check, up to VERDICT_TIMEOUT_MS.
   */
  private async decide(jobId: string, approval: PendingApproval, input: Record<string, unknown>): Promise<Decision | PendingApproval> {
    const live = this.live.get(jobId);
    const job = this.store.getJob(jobId);
    if (!live || !job || live.folder === null) return approval;
    // A listed read-only command on the job's copy or a known repo (13 Dec 2026: a review sat 30 min on one): no card, no
    // check. It runs before everything else, so the never-trust rules can't ask about a plain `winget search` either.
    const command = approval.tool === 'Bash' && typeof input['command'] === 'string' ? input['command'] : null;
    const places = this.placesNow(jobId, live);
    const readOnly = command === null ? null : readOnlyWhy(command, live.folder, this.repos.list().map((r) => r.path), places);
    if (readOnly !== null) return this.ranWithoutAsking(jobId, job, approval, readOnly);
    const must = whyAsk(approval.tool, input, live.folder, places);
    // One of the repo's own commands with variables set before it (`WALL_REPORT=1 node …`): the allow rules can't see
    // past the variables, so the app lets it through itself, with no need for the check.
    if (must === null && approval.tool === 'Bash' && typeof input['command'] === 'string') {
      // A multi-repo job's repo commands are tied to their folders: only `cd <its own repo folder> && <its command>`.
      if (places ? ownRepoCommand(input['command'], places) !== null : isRepoCommandWithEnv(input['command'], live.commands)) {
        return this.ranWithoutAsking(jobId, job, approval, places ? "one of the job's repo commands, run in its own folder" : 'a repo command with variables set before it');
      }
    }
    // The host's trust model, asked only about what asking.ts doesn't send to Nick whatever happens: it can let a prompt
    // through or refuse it with no card, or insist on one. With no approver (the desktop app), nothing here changes.
    let hostWhy: string | null = null;
    if (must === null && this.opts.approver) {
      const said = await this.askApprover(job, approval, input, live.folder);
      if (said?.decision === 'allow') return this.ranWithoutAsking(jobId, job, approval, said.why);
      if (said?.decision === 'deny') return this.deniedWithoutAsking(jobId, job, approval, said.why);
      if (said?.decision === 'ask') hostWhy = said.why ?? "the host's approver asks you";
    }
    const claude = this.claude();
    if (!this.opts.assessApprovals || claude === null) return { ...approval, reason: must ?? hostWhy ?? "this step's rules don't let it through on their own" };
    const git = async (args: string[]): Promise<string> =>
      (await this.exec('git', ['-C', live.folder ?? '', ...args]).catch(() => null))?.stdout ?? '';
    const assessed = await assess(this.exec, claude, this.env, this.opts.dataDir, {
      step: job.step ?? 'unknown',
      folder: live.folder,
      request: job.request,
      summary: approval.summary,
      ...(approval.description ? { description: approval.description } : {}),
      recent: [...live.recent],
      changes: `${await git(['status', '--short'])}\n${await git(['diff', 'HEAD'])}`,
    });
    const { verdict } = assessed;
    const letThrough = must === null && hostWhy === null && verdict.call === 'allow' && verdict.local;
    // One row per check, with what the call consumed: the scorecard's measure of whether the checks pay their way. The
    // command itself is never kept, only its class. No other claude call is made here.
    this.recordCheck(jobId, job, approval, assessed, letThrough);
    if (letThrough) return this.ranWithoutAsking(jobId, job, approval, verdict.why);
    // The why must agree with what the command does: a command that only reads is never put down as an install or change.
    const why = cardReason(must, verdict.call === 'allow' && verdict.local, command ?? '');
    return { ...approval, reason: why ?? hostWhy ?? checkReason(verdict), verdict };
  }

  private recordCheck(jobId: string, job: Job, approval: PendingApproval, a: Assessed, letThrough: boolean): void {
    this.store.recordSafetyCheck({
      jobId,
      step: job.step ?? 'unknown',
      at: this.now(),
      actionClass: actionClassOf(approval.tool, approval.summary),
      verdict: letThrough ? 'allow-local' : 'card',
      savedCard: letThrough,
      inputTokens: a.usage?.input ?? null,
      outputTokens: a.usage?.output ?? null,
      cacheCreationTokens: a.usage?.cacheCreation ?? null,
      cacheReadTokens: a.usage?.cacheRead ?? null,
      costUsd: a.costUsd,
      modelUsage: a.modelUsage,
    });
  }

  /** The host's approver's answer; one that throws or answers something else is taken as ask, so a card shows. */
  private async askApprover(job: Job, approval: PendingApproval, input: Record<string, unknown>, folder: string): Promise<ApproverAnswer> {
    const approver = this.opts.approver;
    if (!approver) return null;
    try {
      const said = await approver({
        job,
        step: job.step ?? 'unknown',
        tool: approval.tool,
        input,
        summary: approval.summary,
        ...(approval.description ? { description: approval.description } : {}),
        folder,
      });
      if (said === null || said === undefined || said.decision === 'pass') return null;
      if (said.decision === 'allow' || said.decision === 'deny') {
        return typeof said.why === 'string' && said.why.trim() ? said : { decision: 'ask', why: "the host's approver gave no reason" };
      }
      if (said.decision === 'ask') return said;
      return { decision: 'ask', why: "the host's approver gave an answer the app doesn't know" };
    } catch (err) {
      return { decision: 'ask', why: `the host's approver failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /** Refuses a prompt with no card, as the host's approver said, and logs it on the job with why. */
  private deniedWithoutAsking(jobId: string, job: Job, approval: PendingApproval, why: string): Decision {
    const at = this.now();
    this.store.approvalAsked({ ...approval, jobId, step: job.step ?? 'unknown', askedAt: at });
    this.store.approvalAnswered(approval.id, at, `denied without asking, because ${why}`);
    return { behavior: 'deny', message: `Refused: ${why}` };
  }

  /** Allows a prompt with no card, and logs it on the job with why. */
  private ranWithoutAsking(jobId: string, job: Job, approval: PendingApproval, why: string): Decision {
    const at = this.now();
    this.store.approvalAsked({ ...approval, jobId, step: job.step ?? 'unknown', askedAt: at });
    this.store.approvalAnswered(approval.id, at, `${RAN_WITHOUT_ASKING}, because ${why}`);
    return { behavior: 'allow' };
  }

  /** The worktree tools for one of the job's repos: its own setup command (the primary's unless `repoPath` names an extra's). */
  private tools(job: Job, repoPath: string = job.repoPath): WorktreeTools {
    const setup = this.repos.config(repoPath).setup;
    // safe-remove runs on the same node as the hook, with the variables it needs (none for a real node).
    const nodeEnv = this.opts.nodeEnv ? { nodeEnv: checkedNodeEnv(this.opts.nodeEnv) } : {};
    return { exec: this.exec, setup, safeRemove: this.opts.safeRemove, node: this.opts.nodePath ?? process.execPath, env: this.env, ...nodeEnv };
  }

  private mustGetJob(id: string): Job {
    const job = this.store.getJob(id);
    if (!job) throw new Error(`no job ${id}`);
    return job;
  }
}

/** The reviewer's worktree sits beside the job's. */
function reviewDirOf(w: Workspace): string {
  return `${w.worktree}-review`;
}

/** The variables a node command may be given: upper-case names and plain values, so none can break the hook's line. */
export function checkedNodeEnv(env: Record<string, string>): Record<string, string> {
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || !/^[\w.-]*$/.test(value)) throw new Error(`nodeEnv's ${name} can't go on a hook's command line`);
  }
  return env;
}

/**
 * The approvals hook's entry for a step's settings: `"<node>" "<hook>" <url>`, run by Claude Code in its default shell
 * as before. With `nodeEnv` (an installed copy, whose node is its own ARIADNE.exe), the variables go before it as
 * `NAME=value`, and the entry asks for `shell: "bash"`, which runs it in Git Bash on Windows, where that form sets them
 * for the one command (code.claude.com/docs/en/hooks: the `shell` field, "bash" or "powershell"). Paths use forward
 * slashes, which every Windows program here takes.
 */
export function hookCommand(node: string, hookScript: string, url: string, nodeEnv?: Record<string, string>): { command: string; shell?: 'bash' } {
  const slash = (p: string): string => p.replace(/\\/g, '/');
  const line = `"${slash(node)}" "${slash(hookScript)}" ${url}`;
  const vars = Object.entries(checkedNodeEnv(nodeEnv ?? {}));
  if (vars.length === 0) return { command: line };
  return { command: `${vars.map(([k, v]) => `${k}=${v}`).join(' ')} ${line}`, shell: 'bash' };
}
