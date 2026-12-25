// Time, as three clocks kept apart (18 Dec 2026), pure: callers pass the times in, nothing here reads a clock or a file.
//
// - waiting: a card raised until it is answered (what it was in `kind`);
// - machine: a step run's span minus the waiting intervals of the same job that overlap it;
// - attended: Nick at the job (the window in front, showing the job or its card, input in the last five minutes);
// - gap: a stretch when ARIADNE was not running (the last heartbeat to the next start).
//
// The clocks overlap and are never added: these functions return intervals, never a total, and none of them takes
// one clock's intervals to change another's except `machineIntervals`, which subtracts waiting from a run's span.
// Every time comes from ARIADNE's own events and clock: no session is ever asked to time anything.

import { type Job, type StepName, mirrorIssuesOf, nextJiraWrite, stageOf, deployWaits, chainStopped } from './job.js';

export type Clock = 'waiting' | 'machine' | 'attended' | 'gap';

/** One stretch of one clock. `end` is null while it is still open. Times are ISO strings. */
export interface Interval {
  /** Null for a gap, which belongs to no job. */
  jobId: string | null;
  step: string | null;
  stage: string | null;
  clock: Clock;
  start: string;
  end: string | null;
  /** What it was: a card's kind for waiting, `off` for a gap, null otherwise. */
  kind: string | null;
  /** What it points at: an approval's id, a Jira write's id, a run's id. */
  ref: string | null;
}

/** An interval as the store keeps it. */
export interface StoredInterval extends Interval {
  id: number;
}

/** Input idle for this long or longer means Nick isn't there. */
export const ATTENDED_IDLE_S = 300;
/** How often the window is sampled, and how often the heartbeat is written. */
export const SAMPLE_MS = 30_000;
/** A start more than this long after the last heartbeat leaves a gap. */
export const GAP_THRESHOLD_MS = 120_000;

const ms = (iso: string): number => Date.parse(iso);

/** A card that waits on Nick, as a kind and what it points at. */
export interface WaitCard {
  kind: string;
  ref: string | null;
}

/**
 * The one card the job waits on now, or null. Tool approvals are not in it: they are read from the approvals record.
 * Where several stand together the first of these wins: the job's wait, a stop, a Jira write, a deploy, a mirror issue.
 * Mirrors `waitsOnYou`'s kinds; a closed or cleared job has none.
 */
export function waitCardOf(job: Job): WaitCard | null {
  if (job.closed !== null || job.cleared !== null) return null;
  const w = job.waiting;
  // While the app is the one working (a remote being made, a phase being added) nothing waits on Nick.
  const appWorking = w !== null && ((w.kind === 'create-remote' && w.state === 'creating') || (w.kind === 'approve-phase' && w.state === 'adding'));
  if (w !== null && !appWorking) return { kind: `waiting:${w.kind}`, ref: null };
  if (job.stopped !== null) return { kind: 'stopped', ref: null };
  const write = nextJiraWrite(job);
  if (write !== null && (write.state === 'proposed' || write.state === 'failed')) return { kind: `jira:${write.kind}`, ref: write.id };
  // A job across repos whose merge chain stopped (D41, MR8): its own card, ahead of any one repo's deploy.
  if (chainStopped(job)) return { kind: 'chain-stopped', ref: job.chain?.stopped?.repo ?? null };
  if (deployWaits(job)) return { kind: 'deploy', ref: null };
  const issue = mirrorIssuesOf(job)[0];
  if (issue !== undefined) return { kind: 'mirror', ref: `${issue.remote}:${issue.kind}` };
  return null;
}

/**
 * Whether a waiting interval of this kind holds a running step still. An approval, a question, a gate or a stop is the
 * step's own: it can't go on until Nick answers, so that time is taken out of machine. A Jira write, a deploy and a mirror
 * issue stand beside a step that carries on working, so they stay on the waiting clock and machine keeps its time.
 */
export function blocksStep(kind: string | null): boolean {
  return !(kind !== null && (kind.startsWith('jira:') || kind === 'deploy' || kind === 'mirror'));
}

/** The label of the card the job waits on, or null. */
export function waitKindOf(job: Job): string | null {
  return waitCardOf(job)?.kind ?? null;
}

/** A tool approval as the approvals record holds it. */
export interface ApprovalLike {
  id: string;
  jobId: string;
  step: string;
  askedAt: string;
  answeredAt: string | null;
}

function stageFor(step: string): string | null {
  return step === 'chat' || step === 'unknown' ? null : stageOf(step as StepName);
}

/**
 * The waiting intervals of tool approvals, from the approvals record: raised to answered, `end` null while it is open.
 * A card the app answered at once (`ran without asking`, `denied without asking`: asked and answered at the same
 * moment) was never a card to wait on, so it makes none.
 */
export function approvalIntervals(approvals: readonly ApprovalLike[]): Interval[] {
  return approvals
    .filter((a) => a.answeredAt === null || ms(a.answeredAt) > ms(a.askedAt))
    .map((a) => ({ jobId: a.jobId, step: a.step, stage: stageFor(a.step), clock: 'waiting' as const, start: a.askedAt, end: a.answeredAt, kind: 'approval', ref: a.id }));
}

/** The run a machine interval is made from. */
export interface RunSpan {
  id: number;
  jobId: string;
  step: string;
  startedAt: string;
  endedAt: string;
}

/**
 * A run's span minus the waiting intervals that overlap it (any that don't belong to the run's job are ignored), as
 * zero or more `machine` intervals. A wait is clipped to the run, an open one ends where the run does, two overlapping
 * waits take their time out once, and nothing negative or empty comes back. The waiting intervals are not changed.
 */
export function machineIntervals(run: RunSpan, waits: readonly Pick<Interval, 'jobId' | 'clock' | 'start' | 'end'>[]): Interval[] {
  const from = ms(run.startedAt);
  const to = ms(run.endedAt);
  if (!(to > from)) return [];
  const cuts = waits
    .filter((w) => w.clock === 'waiting' && w.jobId === run.jobId)
    .map((w) => ({ start: Math.max(from, ms(w.start)), end: Math.min(to, w.end === null ? to : ms(w.end)) }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  let at = from;
  for (const c of cuts) {
    if (c.start > at) out.push(machineOf(run, at, c.start));
    at = Math.max(at, c.end);
  }
  if (to > at) out.push(machineOf(run, at, to));
  return out;
}

function machineOf(run: RunSpan, start: number, end: number): Interval {
  return {
    jobId: run.jobId,
    step: run.step,
    stage: stageFor(run.step),
    clock: 'machine',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    kind: null,
    ref: String(run.id),
  };
}

/** What the window says it is showing: its view, and the job when it is on a job's screen. */
export interface Showing {
  view: string;
  jobId: string | null;
}

export interface AttendedFacts {
  /** ARIADNE's window is the one in front. */
  focused: boolean;
  showing: Showing | null;
  jobId: string;
  /** The job waits on Nick: its card is on the board. */
  waiting: boolean;
  /** Seconds since the last keyboard or mouse input anywhere on the machine. */
  idleSeconds: number;
}

/**
 * Nick is at this job: the window is in front, it shows the job's screen or the board with the job's card on it (the job
 * waiting on him), and there was input in the last `ATTENDED_IDLE_S` seconds. All three, or false.
 */
export function attendedNow(f: AttendedFacts): boolean {
  if (!f.focused || f.showing === null) return false;
  if (!(f.idleSeconds < ATTENDED_IDLE_S)) return false;
  return (f.showing.view === 'job' && f.showing.jobId === f.jobId) || (f.showing.view === 'board' && f.waiting);
}

/** Which of the jobs are attended now. `waitingJobIds` are the jobs waiting on Nick (the cards the board shows). */
export function attendedJobs(f: { focused: boolean; showing: Showing | null; idleSeconds: number; jobIds: readonly string[]; waitingJobIds: readonly string[] }): string[] {
  return f.jobIds.filter((jobId) =>
    attendedNow({ focused: f.focused, showing: f.showing, jobId, waiting: f.waitingJobIds.includes(jobId), idleSeconds: f.idleSeconds }),
  );
}

/** A stretch of attended samples, in ms. */
export interface Span {
  start: number;
  end: number;
}

/**
 * One sample taken `at` (ms). A true one covers the `periodMs` before it, so it never claims time that hasn't passed. It
 * extends `open` (the job's last attended stretch) when that reaches back to where this one starts (give or take half a
 * period: a timer is never exact), else it starts a
 * new one; a false one gives none, so the next true sample starts a new stretch.
 */
export function nextAttended(open: Span | null, sample: { at: number; on: boolean }, periodMs: number): { span: Span | null; extend: boolean } {
  if (!sample.on) return { span: null, extend: false };
  const start = sample.at - periodMs;
  // A timer tick lands a few ms after its period, so a sample reaching back to within half a period of the open stretch's end joins it.
  if (open !== null && start <= open.end + periodMs / 2) return { span: { start: open.start, end: sample.at }, extend: true };
  return { span: { start, end: sample.at }, extend: false };
}

/** Joins samples (oldest first) into stretches: contiguous true samples make one, a false one ends it. */
export function mergeSamples(samples: readonly { at: number; on: boolean }[], periodMs: number): Span[] {
  const out: Span[] = [];
  let open: Span | null = null;
  for (const s of samples) {
    const r = nextAttended(open, s, periodMs);
    if (r.span === null) {
      open = null;
    } else {
      if (r.extend) out[out.length - 1] = r.span;
      else out.push(r.span);
      open = r.span;
    }
  }
  return out;
}

/** The gap when ARIADNE wasn't running: from the last heartbeat to `now`, if that is more than `thresholdMs`. */
export function gapOf(lastBeat: string | null, now: string, thresholdMs: number = GAP_THRESHOLD_MS): Interval | null {
  if (lastBeat === null || !(ms(now) - ms(lastBeat) > thresholdMs)) return null;
  return { jobId: null, step: null, stage: null, clock: 'gap', start: lastBeat, end: now, kind: 'off', ref: null };
}

/**
 * Where an interval left open by a crash or a quit ends: at the last heartbeat, but never before it began (a heartbeat
 * older than the interval, or none, closes it where it began).
 */
export function closeAtOf(start: string, lastBeat: string | null): string {
  return lastBeat !== null && ms(lastBeat) > ms(start) ? lastBeat : start;
}
