// What's happening: is work actually moving? Each running step with its last sign of life and latest tool calls, and
// what finished today. Pure, like board.ts: the caller passes the clock (`now`) and local midnight (`dayStart`).

import type { Job } from '../core/job.js';
import type { StepActivity } from '../runner/runner.js';
import type { StepRun } from '../store/store.js';
import { itemTitle } from '../core/title.js';
import { STEP_NAMES, formatDuration, runMs } from './board.js';

/**
 * A running step silent for more than this, and not paused on an approval, is quiet: here and on the banner's health
 * light, which opens this screen, so the two always agree. A long `npm test` or `npm ci` sends no events until it
 * ends, so expect the odd quiet step during one.
 */
export const QUIET_AFTER_MS = 5 * 60_000;

/**
 * How long a running step has been quiet, or null if it isn't: running, not paused on an approval (that is waiting on
 * Nick), with a sign of life seen and more than QUIET_AFTER_MS ago. None seen since the app started is never quiet.
 */
export function quietMsOf(job: Job, activity: StepActivity | undefined, now: number): number | null {
  if (!job.running || job.approvals.length > 0) return null;
  const last = activity?.lastEventAt;
  if (!last) return null;
  const ago = Math.max(0, now - Date.parse(last));
  return ago > QUIET_AFTER_MS ? ago : null;
}
/** How many of a step's latest tool calls a row shows. */
export const CALLS_SHOWN = 5;
export const NOTHING_RUNNING = 'Nothing is running.';
export const NO_ACTIVITY_SEEN = 'No activity seen since the app started';

export interface RunningRow {
  id: string;
  title: string;
  /** The step's name, as the job screen gives it. */
  step: string;
  /** How long this run of the step has gone, from its unfinished step run. Null when it has none (the app's PR step). */
  runMs: number | null;
  /** Paused on an approval card: waiting on Nick, not stuck. */
  paused: boolean;
  /** Since its last sign of life. Null when none has been seen since the app started. */
  lastEventAgoMs: number | null;
  /** Set only when it isn't paused and has been silent for more than QUIET_AFTER_MS (`quietMsOf`). */
  quietMs: number | null;
  /** Its latest tool calls, newest first, at most CALLS_SHOWN. */
  calls: { agoMs: number; text: string }[];
  /** Its sign of life in a line: paused, quiet, last activity, or none seen. */
  life: string;
}

export interface TodayRow {
  runId: number;
  jobId: string;
  title: string;
  step: string;
  outcome: string;
  endedAt: string;
  ms: number;
}

export interface DashboardView {
  /** Oldest job first. */
  running: RunningRow[];
  /** What Running now says instead of an empty list; null when something runs. */
  runningNote: string | null;
  today: {
    /** Step runs ended today that finished (not failed, stopped for a question, cancelled or interrupted). */
    stepsFinished: number;
    prsOpened: number;
    /** Jobs that reached Done today through a merge; a closed (cancelled) job doesn't count. */
    jobsDone: number;
    /** Step runs that ended today, newest first. */
    runs: TodayRow[];
  };
}

export interface DashboardInput {
  jobs: Job[];
  /** Today's ended runs and the unfinished ones: running rows take their start time from the unfinished run. */
  runs: StepRun[];
  /** The runner's activity, by job. */
  activity: Record<string, StepActivity>;
  now: number;
  /** Local midnight today, as from localMidnight(now). */
  dayStart: number;
}

export function dashboardOf({ jobs, runs, activity, now, dayStart }: DashboardInput): DashboardView {
  const running = jobs
    .filter((j) => j.running)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((j) => runningRow(j, runs, activity[j.id], now));
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const ended = runs
    .filter((r) => r.endedAt !== null && Date.parse(r.endedAt) >= dayStart)
    .sort((a, b) => Date.parse(b.endedAt ?? '') - Date.parse(a.endedAt ?? '') || b.id - a.id);
  const since = (at: string | null): boolean => at !== null && Date.parse(at) >= dayStart;
  return {
    running,
    runningNote: running.length === 0 ? NOTHING_RUNNING : null,
    today: {
      stepsFinished: ended.filter((r) => r.outcome === 'finished').length,
      prsOpened: jobs.filter((j) => since(j.prOpenedAt)).length,
      jobsDone: jobs.filter((j) => j.stage === 'done' && j.closed === null && j.outcome?.kind !== 'handoff' && since(j.stageSince)).length,
      runs: ended.map((r) => {
        const job = byId.get(r.jobId);
        return {
          runId: r.id,
          jobId: r.jobId,
          title: job ? itemTitle(job) : r.jobId,
          step: STEP_NAMES[r.step] ?? r.step,
          outcome: r.outcome ?? '',
          endedAt: r.endedAt ?? '',
          ms: runMs(r),
        };
      }),
    },
  };
}

function runningRow(job: Job, runs: StepRun[], activity: StepActivity | undefined, now: number): RunningRow {
  const current = runs.filter((r) => r.jobId === job.id && r.endedAt === null).sort((a, b) => b.id - a.id)[0];
  const ago = (at: string): number => Math.max(0, now - Date.parse(at));
  const paused = job.approvals.length > 0;
  const lastEventAgoMs = activity?.lastEventAt ? ago(activity.lastEventAt) : null;
  const quietMs = quietMsOf(job, activity, now);
  return {
    id: job.id,
    title: itemTitle(job),
    step: job.step ? STEP_NAMES[job.step] : '',
    runMs: current ? ago(current.startedAt) : null,
    paused,
    lastEventAgoMs,
    quietMs,
    calls: (activity?.calls ?? [])
      .slice(-CALLS_SHOWN)
      .reverse()
      .map((c) => ({ agoMs: ago(c.at), text: c.text })),
    life: lifeLine(paused, lastEventAgoMs, quietMs),
  };
}

function lifeLine(paused: boolean, lastEventAgoMs: number | null, quietMs: number | null): string {
  if (paused) return 'Paused on an approval';
  if (quietMs !== null) return `Quiet for ${formatDuration(quietMs)}`;
  if (lastEventAgoMs === null) return NO_ACTIVITY_SEEN;
  return `Last activity ${formatDuration(lastEventAgoMs)} ago`;
}

/** Local midnight at the start of `now`'s day, in ms. */
export function localMidnight(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
