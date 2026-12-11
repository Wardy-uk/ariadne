// What the window may ask the app's main process for, through the preload's `window.workLoop`. The main process
// owns the one Runner; the window only draws the jobs and sends Nick's answers back.

import type { Job } from '../core/job.js';
import type { JobEvent } from '../core/machine.js';
import type { HandoverFile } from '../runner/handover.js';
import type { SessionPlace } from '../runner/runner.js';
import type { StepRun } from '../store/store.js';
import type { KnownRepo } from './request.js';

export interface AppState {
  jobs: Job[];
  repos: KnownRepo[];
}

export interface JobDetails {
  runs: StepRun[];
  handover: { file: HandoverFile; text: string }[];
  worktree: string | null;
  /** Where to carry the session on by hand, or why not now. */
  session: SessionPlace | string;
  /** What the app said about this job since it started, newest last. */
  activity: { at: string; text: string }[];
}

/** The events Nick may send from the window: his answers. Everything else the app or a session sends. */
export const ANSWERS = [
  'QuestionAnswered',
  'PlanApproved',
  'PlanRejected',
  'OpenPrApproved',
  'FindingsDecision',
  'PrFoundDecision',
  'Resume',
  'PrMerged',
] as const;
export type Answer = Extract<JobEvent, { type: (typeof ANSWERS)[number] }>;

export interface WorkLoopApi {
  state(): Promise<AppState>;
  /** Starts a job from the box. Returns why not, or null. */
  start(text: string, repoPath: string | null): Promise<string | null>;
  /** Returns why the answer doesn't apply, or null. */
  answer(jobId: string, answer: Answer): Promise<string | null>;
  approve(approvalId: string, allow: boolean): Promise<string | null>;
  /** The message box: a message to the job's running step. */
  tell(jobId: string, text: string): Promise<string | null>;
  details(jobId: string): Promise<JobDetails | null>;
  /** Opens the job's folder in VS Code and its session in a Claude Code tab. Returns what it did. */
  openInVsCode(jobId: string): Promise<string>;
  openPr(url: string): Promise<void>;
  onChanged(listener: () => void): () => void;
  /** The tray or a notification asked to show a job. */
  onShowJob(listener: (jobId: string) => void): () => void;
}

export const CHANNELS = {
  state: 'work-loop:state',
  start: 'work-loop:start',
  answer: 'work-loop:answer',
  approve: 'work-loop:approve',
  tell: 'work-loop:tell',
  details: 'work-loop:details',
  openInVsCode: 'work-loop:open-in-vscode',
  openPr: 'work-loop:open-pr',
  changed: 'work-loop:changed',
  showJob: 'work-loop:show-job',
} as const;
