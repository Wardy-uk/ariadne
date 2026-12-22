// ARIADNE's engine as a library: the job model, the state machine, the scheduler, worktrees, the `claude -p` steps,
// handovers and projects, with no Electron and no window in it. A host supplies the ports (docs/engine.md): where data
// lives, the claude command, the repo list, how approvals and questions reach Nick, and notifications.
//
// Two ways in. `createEngine(ports)` builds the parts with the engine's own method, hook and safe-remove, for a host
// such as NEURO or the test host. The desktop app builds the same parts from this entry itself (src/app/main.ts),
// because it adds its own window around each. Both go through the Runner's options, which are the ports.
//
// Built into release/ariadne-engine by scripts/build-engine.mjs. No top-level await anywhere in its graph: NEURO's
// CommonJS backend require()s it.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Job, type NewJob, type PendingApproval, type Wait, waitsOnYou } from '../core/job.js';
import { Projects, type ProjectsOptions } from '../runner/projects.js';
import { type RepoSource, reposJson } from '../runner/ports.js';
import { Runner, type RunnerOptions } from '../runner/runner.js';
import { Store } from '../store/store.js';
import { type EngineAssets, engineAssets } from './assets.js';

/** How long an approval card waits for an answer before the step is paused as a question, unless the host says. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60_000;

/** Something new a job waits on Nick for, as `onWait` tells the host. Each is told once, when it first appears. */
export type WaitNotice =
  /** A step asked a question. Answer it with `engine.answer(jobId, text)`. */
  | { kind: 'question'; text: string }
  /** A step's prompt needs a yes or no (an approval card). Answer it with `engine.approve(approval.id, allow)`. */
  | { kind: 'approval'; approval: PendingApproval }
  /** Any other gate on the job (the plan, the PR, a found repo, ...). Answered with `engine.runner.dispatch`. */
  | { kind: 'wait'; wait: Wait };

/**
 * The ports. Every Runner option is one (src/runner/runner.ts, `RunnerOptions`), except the parts the engine supplies
 * itself: the store (`<data>/jobs.sqlite`) and its own method, hook and safe-remove.
 */
export interface EnginePorts extends Omit<RunnerOptions, 'store' | 'hookScript' | 'safeRemove' | 'methodDir' | 'approvalTimeoutMs'> {
  /** How long an approval card may wait: a number, or a function read for every card and every step's hook. Default: 30 minutes. */
  approvalTimeoutMs?: number | (() => number);
  /**
   * A job newly waits on Nick: a question, an approval card, or another gate. Called once the change that made it is
   * saved and carried out, so answering from inside it is safe. Not called for what already waited at start.
   */
  onWait?: (job: Job, wait: WaitNotice) => void;
  /** The method, hook and safe-remove to use. Default: the engine's own, beside its code. Only tests set it. */
  assets?: EngineAssets;
}

export interface Engine {
  readonly runner: Runner;
  readonly store: Store;
  readonly projects: Projects;
  readonly assets: EngineAssets;
  /** The repo list the engine reads, the host's or `<data>/repos.json`. */
  readonly repos: RepoSource;
  /** Starts the approval server and picks up what was running when it last stopped. */
  start(): Promise<void>;
  /** Ends running steps (they resume from their sessions on the next start) and closes the store. */
  stop(): void;
  /** Adds a job: it waits for a slot, then runs from understand. */
  add(input: Omit<NewJob, 'baseBranch'> & { baseBranch?: string }): Promise<Job>;
  /** Answers a job's question. Null, or why it doesn't apply. */
  answer(jobId: string, text: string): string | null;
  /** Answers an approval card, found by its id across jobs. Null, or why it doesn't apply. */
  approve(approvalId: string, allow: boolean): string | null;
  job(jobId: string): Job | null;
  jobs(): Job[];
}

/** What a job waits on now, each with a key that stays the same while it waits on the same thing. */
export function waitNoticesOf(job: Job): { key: string; notice: WaitNotice }[] {
  if (!waitsOnYou(job)) return [];
  const out: { key: string; notice: WaitNotice }[] = job.approvals.map((approval) => ({ key: `approval:${approval.id}`, notice: { kind: 'approval', approval } }));
  const w = job.waiting;
  if (w?.kind === 'question') out.push({ key: `question:${w.text}`, notice: { kind: 'question', text: w.text } });
  else if (w) out.push({ key: `wait:${w.kind}:${'state' in w ? w.state : ''}`, notice: { kind: 'wait', wait: w } });
  return out;
}

/**
 * The engine for a host: its store in `<data>/jobs.sqlite`, its Runner with the ports given, and its Projects (keep
 * going looks again on every job change, as in the app). Nothing runs until `start()`.
 */
export function createEngine(ports: EnginePorts): Engine {
  const { onWait, assets: given, approvalTimeoutMs, onChange, onHoldEnded, ...rest } = ports;
  const assets = given ?? engineAssets();
  mkdirSync(ports.dataDir, { recursive: true });
  const store = new Store(join(ports.dataDir, 'jobs.sqlite'));
  const repos = ports.repos ?? reposJson(ports.dataDir);
  /** What each job waited on when last seen, so `onWait` hears of each thing once. */
  const seen = new Map<string, string[]>();
  const runner: Runner = new Runner({
    ...rest,
    store,
    repos,
    hookScript: assets.hookScript,
    safeRemove: assets.safeRemove,
    methodDir: assets.methodDir,
    approvalTimeoutMs: approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    // A restart's hold ended without a restart: the host hears of it, and keep going (held back meanwhile) looks again.
    onHoldEnded: () => {
      onHoldEnded?.();
      void projects.tick();
    },
    onChange: (job) => {
      onChange?.(job);
      // Keep going looks again whenever a job changes: one merged may offer the next.
      void projects.tick();
      const now = waitNoticesOf(job);
      const before = seen.get(job.id) ?? [];
      seen.set(job.id, now.map((n) => n.key));
      // Told once the dispatch that made it has finished, so the host may answer at once from inside onWait.
      const fresh = now.filter((n) => !before.includes(n.key));
      if (onWait && fresh.length > 0) setImmediate(() => fresh.forEach((n) => onWait(job, n.notice)));
    },
  });
  const projects: Projects = new Projects({
    dataDir: ports.dataDir,
    store,
    add: (input) => runner.add(input),
    repos: () => repos.list(),
    // No queued job starts while a restart is pending or held: keep going adds none either.
    held: () => runner.restartHeld(),
  });
  return {
    runner,
    store,
    projects,
    assets,
    repos,
    async start() {
      // What already waited before this start was seen then: the host reads it from the jobs, with no notice again.
      for (const job of store.allJobs()) seen.set(job.id, waitNoticesOf(job).map((n) => n.key));
      await runner.start();
      void projects.tick();
    },
    stop() {
      projects.stop();
      runner.stop();
      store.close();
    },
    add: (input) => runner.add(input),
    answer: (jobId, text) => runner.dispatch(jobId, { type: 'QuestionAnswered', answer: text }),
    approve: (approvalId, allow) => runner.answerApproval(approvalId, allow),
    job: (jobId) => store.getJob(jobId),
    jobs: () => store.allJobs(),
  };
}

export type { EngineAssets };
export { assetsIn, engineAssets } from './assets.js';
export type { ProjectsOptions };

// The job model and the rules every host shows it by.
export * from '../core/job.js';
export * from '../core/multirepo.js';
export {
  type ClaudeStep,
  type Effect,
  type JobEvent,
  type StepCheck,
  type StepOutcome,
  type Transition,
  ANSWERS_LEAD,
  AUTO_CLEAR_MS,
  MERGE_FAILED,
  MERGE_GAVE_UP,
  PR_OPEN_QUESTION,
  describeWait,
  transition,
} from '../core/machine.js';
export { DEFAULT_SLOTS, jobsToStart } from '../core/scheduler.js';
export { displaySummary, displayTitle, itemTitle, plannedTitle, shortTitle, ticketTitle } from '../core/title.js';
export { mergeBlock, mergeQuestion } from '../core/merge.js';
export * from '../core/models.js';
export { modelSettingsFile, readModelSettings } from '../runner/models.js';
export type { SignInHold, SignInTool } from '../core/signin.js';

// The parts: the runner and its ports, the store, projects.
export { Runner, type RunnerOptions, type SessionPlace, type StepActivity, type UsageReading } from '../runner/runner.js';
export { type ApprovalAsk, type Approver, type ApproverAnswer, type RepoEntry, type RepoSource, hostRepos, reposJson } from '../runner/ports.js';
export { type RepoCommands, type RepoConfig, guardrailsOf, readKnownRepos, repoNameOf, watchRepos } from '../runner/repos.js';
export { Store, type ApprovalRecord, type StepRun, type Workspace, type WorkspaceState } from '../store/store.js';
export { Projects, type ProjectsView, readProjects, watchProjects } from '../runner/projects.js';
export { type JobInput, planPhaseJobOf } from '../runner/planning.js';
export { type ClaudeCommand, childEnv, resolveClaude } from '../runner/claude.js';
export { type Exec, type ExecResult, exec } from '../runner/exec.js';
export { type HandoverFile, SHOWN_HANDOVER, readHandover } from '../runner/handover.js';
export { HANDOVER_DIR } from '../runner/worktree.js';
