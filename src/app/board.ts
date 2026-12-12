// What the board and the job screen show, worked out from the jobs. Pure, so the window's React code only draws
// it. "Waits on you" comes only from waitsOnYou(job); this file says what each wait asks.

import {
  type JiraWrite,
  type Job,
  type PendingApproval,
  type Stage,
  type StepName,
  conflictOf,
  nextJiraWrite,
  prStillOpen,
  waitsOnYou,
} from '../core/job.js';

export { conflictOf };
import type { StepRun } from '../store/store.js';
import type { KnownRepo } from './request.js';

export const COLUMNS: { stage: Stage; label: string }[] = [
  { stage: 'queued', label: 'Queued' },
  { stage: 'understanding', label: 'Understanding' },
  { stage: 'plan', label: 'Plan' },
  { stage: 'building', label: 'Building' },
  { stage: 'review', label: 'Independent review' },
  { stage: 'pr', label: 'PR' },
  { stage: 'done', label: 'Done' },
];

/** One thing a job waits on Nick for. Each is answered on the card. */
export type WaitItem =
  | { kind: 'approval'; approval: PendingApproval }
  | { kind: 'question'; text: string }
  | { kind: 'approve-plan' }
  | { kind: 'open-pr' }
  | { kind: 'findings-remain'; openFindings: number }
  | { kind: 'pr-found'; prUrl: string | null; branchPushed: boolean }
  | { kind: 'claim-first' }
  | { kind: 'repo-found'; repo: string; why: string }
  | { kind: 'stopped'; reason: string }
  /** The next Jira write, to approve or skip; or one that failed, to retry or skip. */
  | { kind: 'jira-write'; write: JiraWrite };

/** What the job waits on Nick for: empty exactly when waitsOnYou(job) is false. */
export function waitItems(job: Job): WaitItem[] {
  if (!waitsOnYou(job)) return [];
  const items: WaitItem[] = job.approvals.map((approval) => ({ kind: 'approval', approval }));
  if (job.waiting) items.push(job.waiting);
  if (job.stopped) items.push({ kind: 'stopped', reason: job.stopped.reason });
  const write = nextJiraWrite(job);
  if (write && (write.state === 'proposed' || write.state === 'failed')) items.push({ kind: 'jira-write', write });
  return items;
}

/** A wait in a few words, for a card's badge. */
export function waitLabel(item: WaitItem): string {
  switch (item.kind) {
    case 'approval':
      return 'Waiting on you: approval';
    case 'question':
      return 'Waiting on you: question';
    case 'approve-plan':
      return 'Waiting on you: plan';
    case 'open-pr':
      return 'Waiting on you: open the PR?';
    case 'findings-remain':
      return 'Waiting on you: findings';
    case 'pr-found':
      return 'Waiting on you: earlier PR';
    case 'claim-first':
      return 'Waiting on you: Jira claim, then the build';
    case 'repo-found':
      return 'Waiting on you: start in the repo found?';
    case 'stopped':
      return 'Stopped';
    case 'jira-write':
      return item.write.state === 'failed' ? 'Waiting on you: Jira write failed' : 'Waiting on you: Jira write';
  }
}

export function jobTitle(job: Job): string {
  return job.ticketKey ? `${job.ticketKey} · ${job.request}` : job.request;
}

export function repoName(repoPath: string): string {
  return repoPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? repoPath;
}

const STEP_NAMES: Record<StepName, string> = {
  understand: 'Understand',
  plan: 'Plan',
  build: 'Build',
  review: 'Independent review',
  fix: 'Fix',
  recheck: 'Review again',
  'open-pr': 'Open the PR',
  'check-pr': 'Check the PR',
  update: 'Bring up to date',
  'leave-update': 'Leave it as it was',
};

export interface CardView {
  id: string;
  key: string;
  title: string;
  /** What is happening now, in a line. */
  now: string;
  inStageMs: number;
  badges: string[];
  /** A done card whose PR the app's record says is still open: Clear asks first. */
  prOpen: boolean;
  /** The files a PR card conflicts on with its trunk, by the last read, or null when it doesn't conflict. */
  conflicts: string[] | null;
}

export interface BoardView {
  columns: { stage: Stage; label: string; cards: CardView[] }[];
  waiting: { job: Job; items: WaitItem[] }[];
  running: number;
  waitingOnYou: number;
  /** Jobs cleared from the board, most recently cleared first: the way back to their job screens. */
  cleared: ClearedView[];
}

export interface ClearedView {
  id: string;
  key: string;
  title: string;
  /** When it was cleared, and whether by the 7-day rule. */
  at: string;
  auto: boolean;
}

export function boardOf(jobs: Job[], now: number): BoardView {
  // A cleared job is off the board and off Waiting on you; its record and job screen stay.
  const byAge = jobs.filter((j) => j.cleared === null).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const waiting = byAge.filter(waitsOnYou).map((job) => ({ job, items: waitItems(job) }));
  return {
    columns: COLUMNS.map((c) => ({ ...c, cards: byAge.filter((j) => j.stage === c.stage).map((j) => cardOf(j, now)) })),
    waiting,
    running: jobs.filter((j) => j.running).length,
    waitingOnYou: waiting.length,
    cleared: jobs
      .flatMap((j) => (j.cleared === null ? [] : [{ id: j.id, key: j.ticketKey ?? repoName(j.repoPath), title: j.request, at: j.cleared.at, auto: j.cleared.auto }]))
      .sort((a, b) => b.at.localeCompare(a.at)),
  };
}

function cardOf(job: Job, now: number): CardView {
  return {
    id: job.id,
    key: job.ticketKey ?? repoName(job.repoPath),
    title: job.request,
    now: nowLine(job),
    inStageMs: Math.max(0, now - Date.parse(job.stageSince)),
    badges: waitItems(job).map(waitLabel),
    prOpen: prStillOpen(job),
    conflicts: job.step === null ? (conflictOf(job)?.files ?? null) : null,
  };
}

function nowLine(job: Job): string {
  if (job.stage === 'done') return 'Done';
  if (job.stage === 'queued') return 'Waiting for a free slot';
  if (job.stage === 'pr' && job.step === null) {
    const conflict = conflictOf(job);
    if (conflict) return `Conflicts with ${conflict.trunk}`;
    return job.prUrl ? 'PR open' : 'At the PR';
  }
  if (job.step === null) return '';
  const step = STEP_NAMES[job.step];
  if (job.running) return job.approvals.length > 0 ? `${step}: paused on an approval` : `${step}: running`;
  if (job.stopped) return `${step}: stopped`;
  return `${step}: waiting on you`;
}

/** What the job screen offers beside the PR link. */
export interface PrView {
  /** The PR conflicts with its trunk, with no step on the job: "Conflicts with <trunk>" and the files. */
  conflict: { trunk: string; files: string[] } | null;
  /** "It is merged": never while the PR conflicts, or while a step is on the job. */
  merged: boolean;
  /** "Bring up to date": on a conflicting PR with no step on the job. */
  bringUpToDate: boolean;
  /** "Leave it as it was": a Bring up to date that asked or stopped can be undone, with nothing pushed. */
  leaveUpdate: boolean;
}

export function prViewOf(job: Job): PrView {
  const atOpenPr = job.stage === 'pr' && job.prUrl !== null && job.step === null && !job.running;
  const conflict = atOpenPr ? conflictOf(job) : null;
  return {
    conflict,
    merged: atOpenPr && conflict === null,
    bringUpToDate: conflict !== null,
    leaveUpdate: job.step === 'update' && !job.running && (job.waiting?.kind === 'question' || job.stopped !== null),
  };
}

export type StepState = 'done' | 'running' | 'waiting' | 'stopped' | 'later';

export interface StepView {
  step: StepName;
  name: string;
  session: string;
  state: StepState;
  runs: number;
  ms: number;
  costUsd: number;
}

const SESSION: Record<StepName, string> = {
  understand: 'Session A',
  plan: 'Session A',
  build: 'Session B, new',
  fix: 'Session B, resumed',
  review: 'fresh session',
  recheck: 'fresh session',
  'open-pr': 'the app',
  'check-pr': 'the app',
  update: 'fresh session',
  'leave-update': 'the app',
};

/** The job's steps in order, with each one's state, time and cost so far. Optional steps show once reached. */
export function stepsOf(job: Job, runs: StepRun[]): StepView[] {
  const order: StepName[] = ['understand', 'plan', 'build', 'review', 'fix', 'recheck', 'open-pr', 'update'];
  const reached = (s: StepName): boolean => job.step === s || runs.some((r) => r.step === s);
  return order
    .filter((s) => {
      if (s === 'plan') return job.visibleChange !== false;
      if (s === 'fix' || s === 'recheck' || s === 'update') return reached(s);
      return true;
    })
    .map((s) => {
      const mine = runs.filter((r) => r.step === s);
      return {
        step: s,
        name: STEP_NAMES[s],
        session: SESSION[s],
        state: stateOf(job, s, mine),
        runs: mine.length,
        ms: mine.reduce((sum, r) => sum + runMs(r), 0),
        costUsd: mine.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      };
    });
}

function stateOf(job: Job, step: StepName, runs: StepRun[]): StepState {
  // Waiting to open the PR, or on an earlier PR attempt, is the PR step's wait, whichever step came before it.
  const atPr = job.step === 'check-pr' || job.waiting?.kind === 'open-pr' || job.waiting?.kind === 'pr-found';
  const current = step === 'open-pr' ? atPr || job.step === 'open-pr' : job.step === step && !atPr;
  if (current && job.running) return 'running';
  if (current && job.stopped) return 'stopped';
  if (current && job.waiting) return 'waiting';
  if (step === 'open-pr') return job.prUrl ? 'done' : 'later';
  return runs.some((r) => r.outcome === 'finished') ? 'done' : 'later';
}

function runMs(r: StepRun): number {
  if (r.durationMs !== null) return r.durationMs;
  if (r.endedAt === null) return 0;
  return Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt));
}

/** "40 s", "6 min", "1 h 05". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

/**
 * The known repo an investigation's `Repo:` line names: by its name, or the name in a clone URL (`.../_git/<name>`,
 * `.../<name>.git`), case ignored. Null if none, or more than one.
 */
export function matchRepo(found: string, repos: KnownRepo[]): KnownRepo | null {
  const name = (found.trim().replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '').replace(/\.git$/i, '').toLowerCase();
  const folder = (p: string): string => (p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
  const hits = repos.filter((r) => r.name.toLowerCase() === name || folder(r.path) === name);
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

/** A clone URL the app can clone: https or ssh. */
export function isCloneUrl(text: string): boolean {
  return /^(https:\/\/|git@|ssh:\/\/)\S+$/.test(text.trim());
}

/** What the repo dropdown sends for "Not sure: investigate first". */
export const INVESTIGATE = 'investigate';
