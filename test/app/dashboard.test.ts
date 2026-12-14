import { describe, expect, it } from 'vitest';
import { NOTHING_RUNNING, NO_ACTIVITY_SEEN, QUIET_AFTER_MS, dashboardOf, localMidnight } from '../../src/app/dashboard.js';
import { type Job, createJob } from '../../src/core/job.js';
import type { StepActivity } from '../../src/runner/runner.js';
import type { StepRun } from '../../src/store/store.js';

// Local times, so "today" means the day on this machine's clock, as in the window.
const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime();
const DAY_START = localMidnight(NOW);
const MIN = 60_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const local = (day: number, h: number, m: number): string => new Date(2026, 11, day, h, m).toISOString();

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, local(12, 8, 0)),
  ...over,
});
const building = (id: string, over: Partial<Job> = {}): Job => job(id, { stage: 'building', step: 'build', running: true, ...over });

let nextId = 1;
const run = (jobId: string, step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: nextId++,
  jobId,
  step,
  sessionId: 's',
  pid: null,
  startedAt: ago(60 * MIN),
  endedAt: null,
  apiKeySource: 'none',
  outcome: null,
  durationMs: null,
  numTurns: null,
  costUsd: null,
  claudePath: null,
  claudeVersion: null,
  model: null,
  effort: null,
  modelUsed: null,
  ...over,
});

const view = (jobs: Job[], runs: StepRun[] = [], activity: Record<string, StepActivity> = {}) =>
  dashboardOf({ jobs, runs, activity, now: NOW, dayStart: DAY_START });
const silentFor = (ms: number): StepActivity => ({ lastEventAt: ago(ms), calls: [{ at: ago(ms), text: 'Bash: npm test' }] });

describe('Running now', () => {
  it('lists exactly the running steps, each with its request, id and step name', () => {
    const jobs = [
      building('b', { ticketKey: 'ND-1', request: 'Fix the export' }),
      job('r', { stage: 'review', step: 'review', running: true }),
      job('q'),
      job('d', { stage: 'done' }),
    ];
    const rows = view(jobs).running;
    expect(rows.map((r) => [r.id, r.title, r.step])).toEqual([
      ['b', 'ND-1 · Fix the export', 'Build'],
      ['r', 'Request of r', 'Independent review'],
    ]);
  });

  it("gives how long the step's current run has gone", () => {
    const rows = view([building('b')], [run('b', 'understand', { endedAt: ago(20 * MIN), outcome: 'finished' }), run('b', 'build', { startedAt: ago(7 * MIN) })]).running;
    expect(rows[0]?.runMs).toBe(7 * MIN);
  });

  it('gives the last sign of life, and the latest calls newest first, each with its age, at most 5', () => {
    const calls = [7, 6, 5, 4, 3, 2, 0.5].map((m, i) => ({ at: ago(m * MIN), text: `call ${i + 1}` }));
    const row = view([building('b')], [], { b: { lastEventAt: ago(0.5 * MIN), calls } }).running[0];
    expect(row?.lastEventAgoMs).toBe(30_000);
    expect(row?.life).toBe('Last activity 30 s ago');
    expect(row?.calls).toEqual([
      { agoMs: 30_000, text: 'call 7' },
      { agoMs: 2 * MIN, text: 'call 6' },
      { agoMs: 3 * MIN, text: 'call 5' },
      { agoMs: 4 * MIN, text: 'call 4' },
      { agoMs: 5 * MIN, text: 'call 3' },
    ]);

    const three = [5, 2, 0.5].map((m) => ({ at: ago(m * MIN), text: `${m} min ago` }));
    const fewer = view([building('b')], [], { b: { lastEventAt: ago(0.5 * MIN), calls: three } }).running[0];
    expect(fewer?.calls.map((c) => c.agoMs)).toEqual([30_000, 2 * MIN, 5 * MIN]);
  });

  it("marks a step silent for more than 5 min as quiet, with the minutes: the banner's light uses the same limit", () => {
    expect(QUIET_AFTER_MS).toBe(5 * MIN);
    const quiet = view([building('b')], [], { b: silentFor(6 * MIN) }).running[0];
    expect(quiet?.quietMs).toBe(6 * MIN);
    expect(quiet?.life).toBe('Quiet for 6 min');
    expect(view([building('b')], [], { b: silentFor(12 * MIN) }).running[0]?.life).toBe('Quiet for 12 min');

    const exactly = view([building('b')], [], { b: silentFor(5 * MIN) }).running[0];
    expect(exactly?.quietMs).toBeNull();
    const busy = view([building('b')], [], { b: silentFor(4 * MIN) }).running[0];
    expect(busy?.quietMs).toBeNull();
    expect(busy?.life).toBe('Last activity 4 min ago');
  });

  it("doesn't call a step paused on an approval quiet: it waits on Nick", () => {
    const paused = building('b', { approvals: [{ id: 'a1', tool: 'Bash', summary: 'Bash: git push' }] });
    const row = view([paused], [], { b: silentFor(30 * MIN) }).running[0];
    expect(row?.paused).toBe(true);
    expect(row?.quietMs).toBeNull();
    expect(row?.life).toBe('Paused on an approval');
  });

  it('says no activity has been seen, not quiet, when the app has recorded none (it restarted mid-step)', () => {
    const row = view([building('b')], [run('b', 'build', { startedAt: ago(45 * MIN) })]).running[0];
    expect(row?.lastEventAgoMs).toBeNull();
    expect(row?.quietMs).toBeNull();
    expect(row?.calls).toEqual([]);
    expect(row?.life).toBe(NO_ACTIVITY_SEEN);
    expect(NO_ACTIVITY_SEEN).toBe('No activity seen since the app started');
  });

  it('says nothing is running rather than showing an empty list', () => {
    const v = view([job('q'), job('d', { stage: 'done' })]);
    expect(v.running).toEqual([]);
    expect(v.runningNote).toBe(NOTHING_RUNNING);
    expect(NOTHING_RUNNING).toBe('Nothing is running.');
    expect(view([building('b')]).runningNote).toBeNull();
  });
});

describe('Today', () => {
  it("lists only today's ended runs, newest first, and counts steps finished, PRs opened and jobs done today", () => {
    const jobs = [
      job('a', { request: 'Add a dashboard', stage: 'pr', prUrl: 'https://x/pr/2', prOpenedAt: local(12, 11, 35) }),
      job('b', { ticketKey: 'ND-1244', request: 'Read ND-1244', stage: 'done', stageSince: local(12, 11, 40), prUrl: 'https://x/pr/1', prOpenedAt: local(11, 23, 0) }),
      job('c', { stage: 'done', stageSince: local(11, 23, 55), prUrl: 'https://x/pr/0', prOpenedAt: local(11, 22, 0) }),
      job('x', { stage: 'done', stageSince: local(12, 10, 0), closed: { reason: 'cancelled' } }),
    ];
    const runs = [
      run('c', 'build', { startedAt: local(11, 23, 30), endedAt: local(11, 23, 50), outcome: 'finished', durationMs: 20 * MIN }),
      run('a', 'understand', { startedAt: local(12, 8, 57), endedAt: local(12, 9, 0), outcome: 'finished', durationMs: 3 * MIN }),
      run('b', 'build', { startedAt: local(12, 11, 12), endedAt: local(12, 11, 30), outcome: 'question', durationMs: null }),
      run('a', 'build', { startedAt: ago(5 * MIN) }),
    ];
    const today = view(jobs, runs).today;
    expect(today.runs).toEqual([
      { runId: runs[2]?.id, jobId: 'b', title: 'ND-1244 · Read ND-1244', step: 'Build', outcome: 'question', endedAt: local(12, 11, 30), ms: 18 * MIN },
      { runId: runs[1]?.id, jobId: 'a', title: 'Add a dashboard', step: 'Understand', outcome: 'finished', endedAt: local(12, 9, 0), ms: 3 * MIN },
    ]);
    expect(today.stepsFinished).toBe(1);
    expect(today.prsOpened).toBe(1);
    expect(today.jobsDone).toBe(1);
  });

  it('starts the day at local midnight', () => {
    expect(new Date(DAY_START).getHours()).toBe(0);
    expect(new Date(DAY_START).getDate()).toBe(12);
    expect(localMidnight(new Date(2026, 11, 12, 0, 0, 0).getTime())).toBe(DAY_START);
  });
});
