// The three clocks, pure (18 Dec 2026): waiting, machine and attended are intervals kept apart, never added; a gap marks
// the app being off. Nothing here reads a clock or asks a session for a duration.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createJob, type Job } from '../../src/core/job.js';
import * as time from '../../src/core/time.js';
import {
  ATTENDED_IDLE_S,
  SAMPLE_MS,
  approvalIntervals,
  attendedJobs,
  attendedNow,
  closeAtOf,
  gapOf,
  machineIntervals,
  mergeSamples,
  nextAttended,
  waitCardOf,
  waitKindOf,
} from '../../src/core/time.js';

const at = (hm: string, day = '2026-12-12'): string => `${day}T${hm}:00.000Z`;
const minutes = (iso: string | null, from: string | null): number => (Date.parse(iso as string) - Date.parse(from as string)) / 60_000;
const total = (list: { start: string; end: string | null }[]): number => list.reduce((n, i) => n + minutes(i.end, i.start), 0);

const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: '/r', baseBranch: 'main' }, at('09:00')), ...over });
const run = { id: 7, jobId: 'job-1', step: 'build', startedAt: at('10:00'), endedAt: at('11:00') };
const wait = (start: string, end: string | null, jobId = 'job-1') => ({ jobId, clock: 'waiting' as const, start, end });

describe('machine time leaves out the time a step waits on Nick', () => {
  it('a run of an hour with a 40-minute wait in it has two machine intervals of 20 minutes in all, and the wait stays 40', () => {
    const waits = [wait(at('10:10'), at('10:50'))];
    const out = machineIntervals(run, waits);
    expect(out.map((i) => [i.start, i.end])).toEqual([
      [at('10:00'), at('10:10')],
      [at('10:50'), at('11:00')],
    ]);
    expect(out.every((i) => i.clock === 'machine' && i.jobId === 'job-1' && i.step === 'build' && i.stage === 'building' && i.ref === '7')).toBe(true);
    expect(total(out)).toBe(20);
    expect(minutes(waits[0]?.end ?? null, waits[0]?.start ?? null)).toBe(40);
  });

  it('a run that sat on an approval card overnight shows machine time only outside the wait', () => {
    const overnight = { id: 8, jobId: 'job-1', step: 'understand', startedAt: '2026-12-11T17:55:00.000Z', endedAt: '2026-12-12T08:05:00.000Z' };
    const card = approvalIntervals([{ id: 'a1', jobId: 'job-1', step: 'understand', askedAt: '2026-12-11T18:00:00.000Z', answeredAt: '2026-12-12T08:00:00.000Z' }]);
    const out = machineIntervals(overnight, card);
    expect(out.map((i) => [i.start, i.end])).toEqual([
      ['2026-12-11T17:55:00.000Z', '2026-12-11T18:00:00.000Z'],
      ['2026-12-12T08:00:00.000Z', '2026-12-12T08:05:00.000Z'],
    ]);
    expect(total(out)).toBe(10);
  });

  it('clips a wait to the run, and ignores one outside it or of another job', () => {
    const out = machineIntervals(run, [
      wait(at('09:00'), at('10:20')), // starts before the run
      wait(at('10:50'), at('12:00')), // ends after it
      wait(at('08:00'), at('09:30')), // wholly before
      wait(at('10:30'), at('10:40'), 'job-2'), // another job's
    ]);
    expect(out.map((i) => [i.start, i.end])).toEqual([[at('10:20'), at('10:50')]]);
  });

  it('two overlapping waits are taken out once, an open wait ends where the run does, and machine is never negative', () => {
    expect(machineIntervals(run, [wait(at('10:10'), at('10:40')), wait(at('10:30'), at('10:50'))]).map((i) => [i.start, i.end])).toEqual([
      [at('10:00'), at('10:10')],
      [at('10:50'), at('11:00')],
    ]);
    expect(machineIntervals(run, [wait(at('10:30'), null)]).map((i) => [i.start, i.end])).toEqual([[at('10:00'), at('10:30')]]);
    // Waiting the whole run, or a run that ended before it began: nothing, never a negative interval.
    expect(machineIntervals(run, [wait(at('09:00'), at('12:00'))])).toEqual([]);
    expect(machineIntervals({ ...run, endedAt: at('09:00') }, [])).toEqual([]);
  });

  it('a run with nothing waiting is one machine interval of its whole span', () => {
    expect(machineIntervals(run, []).map((i) => [i.start, i.end])).toEqual([[at('10:00'), at('11:00')]]);
  });

  it('only waiting intervals are taken out: an attended interval over the run takes nothing from it', () => {
    const attended = { jobId: 'job-1', clock: 'attended' as unknown as 'waiting', start: at('10:00'), end: at('11:00') };
    expect(total(machineIntervals(run, [attended]))).toBe(60);
  });
});

describe('each card is a waiting interval with its kind', () => {
  it('a tool approval is read from the approvals record: asked to answered, open while unanswered, none for one the app answered at once', () => {
    const out = approvalIntervals([
      { id: 'a1', jobId: 'job-1', step: 'build', askedAt: at('10:00'), answeredAt: at('10:07') },
      { id: 'a2', jobId: 'job-1', step: 'build', askedAt: at('10:20'), answeredAt: null },
      { id: 'a3', jobId: 'job-1', step: 'build', askedAt: at('10:30'), answeredAt: at('10:30') },
    ]);
    expect(out).toEqual([
      { jobId: 'job-1', step: 'build', stage: 'building', clock: 'waiting', start: at('10:00'), end: at('10:07'), kind: 'approval', ref: 'a1' },
      { jobId: 'job-1', step: 'build', stage: 'building', clock: 'waiting', start: at('10:20'), end: null, kind: 'approval', ref: 'a2' },
    ]);
  });

  it('the job’s other cards each have a kind, and an approval is not among them', () => {
    expect(waitKindOf(job())).toBeNull();
    expect(waitKindOf(job({ waiting: { kind: 'question', text: 'which?' } }))).toBe('waiting:question');
    expect(waitKindOf(job({ waiting: { kind: 'approve-plan' } }))).toBe('waiting:approve-plan');
    expect(waitKindOf(job({ stopped: { reason: 'it failed' } }))).toBe('stopped');
    const write = { id: 'w1', ticket: 'ND-1', kind: 'assign' as const, value: 'me', comment: null, title: 't', state: 'proposed' as const, result: null };
    expect(waitCardOf(job({ jiraWrites: [write] }))).toEqual({ kind: 'jira:assign', ref: 'w1' });
    expect(waitKindOf(job({ jiraWrites: [{ ...write, state: 'writing' }] }))).toBeNull();
    expect(waitKindOf(job({ jiraWrites: [{ ...write, state: 'failed' }] }))).toBe('jira:assign');
    expect(waitKindOf(job({ mirrorIssues: [{ remote: 'gh', kind: 'push', why: 'x' }] }))).toBe('mirror');
    const deploy = { sha: null, repo: 'r', restart: false, state: 'asking', steps: [], log: null, waitingFor: null } as unknown as Exclude<Job['deploy'], undefined>;
    expect(waitKindOf(job({ deploy }))).toBe('deploy');
    expect(waitKindOf(job({ approvals: [{ id: 'a', summary: 's' } as never] }))).toBeNull();
  });

  it('a card replaced by another has a different kind or ref, so one closes and the next opens; the app at work, a closed job and a cleared one wait on nothing', () => {
    const w1 = { id: 'w1', ticket: 'ND-1', kind: 'internal-note' as const, value: 'v', comment: null, title: 't', state: 'proposed' as const, result: null };
    const w2 = { ...w1, id: 'w2' };
    const first = waitCardOf(job({ jiraWrites: [w1, w2] }));
    const second = waitCardOf(job({ jiraWrites: [{ ...w1, state: 'done' }, w2] }));
    expect(first).toEqual({ kind: 'jira:internal-note', ref: 'w1' });
    expect(second).toEqual({ kind: 'jira:internal-note', ref: 'w2' });
    const creating = { kind: 'create-remote', state: 'creating', error: null, name: 'n' } as unknown as Job['waiting'];
    expect(waitKindOf(job({ waiting: creating }))).toBeNull();
    expect(waitKindOf(job({ waiting: { kind: 'question', text: 'q' }, closed: { reason: 'cancelled by Nick', at: at('10:00') } as Job['closed'] }))).toBeNull();
    expect(waitKindOf(job({ waiting: { kind: 'question', text: 'q' }, cleared: { at: at('10:00'), auto: false } as unknown as Job['cleared'] }))).toBeNull();
  });
});

describe('attended needs the job on screen, the window in front and input in the last five minutes', () => {
  const ok = { focused: true, showing: { view: 'job', jobId: 'job-1' }, jobId: 'job-1', waiting: false, idleSeconds: 10 };

  it('is true when all three hold, on the job’s screen or on the board with the job waiting on Nick', () => {
    expect(attendedNow(ok)).toBe(true);
    expect(attendedNow({ ...ok, showing: { view: 'board', jobId: null }, waiting: true })).toBe(true);
  });

  it('each of the three false on its own gives false', () => {
    expect(attendedNow({ ...ok, focused: false })).toBe(false);
    expect(attendedNow({ ...ok, idleSeconds: 600 })).toBe(false);
    // Showing something else: another job, another view, the board with the job not waiting, or nothing said.
    expect(attendedNow({ ...ok, showing: { view: 'job', jobId: 'job-2' } })).toBe(false);
    expect(attendedNow({ ...ok, showing: { view: 'plans', jobId: null }, waiting: true })).toBe(false);
    expect(attendedNow({ ...ok, showing: { view: 'board', jobId: null }, waiting: false })).toBe(false);
    expect(attendedNow({ ...ok, showing: null })).toBe(false);
  });

  it('299 s idle is attended and 300 s is not', () => {
    expect(ATTENDED_IDLE_S).toBe(300);
    expect(attendedNow({ ...ok, idleSeconds: 299 })).toBe(true);
    expect(attendedNow({ ...ok, idleSeconds: 300 })).toBe(false);
    expect(attendedNow({ ...ok, idleSeconds: Number.NaN })).toBe(false);
  });

  it('picks, of all the jobs, those on screen: the job shown, or every waiting job while the board shows', () => {
    const base = { focused: true, idleSeconds: 0, jobIds: ['a', 'b', 'c'], waitingJobIds: ['b', 'c'] };
    expect(attendedJobs({ ...base, showing: { view: 'job', jobId: 'a' } })).toEqual(['a']);
    expect(attendedJobs({ ...base, showing: { view: 'board', jobId: null } })).toEqual(['b', 'c']);
    expect(attendedJobs({ ...base, focused: false, showing: { view: 'board', jobId: null } })).toEqual([]);
  });

  it('contiguous 30 s samples join into one interval, and a sample after a false one starts a new interval', () => {
    const t = (s: number): number => Date.parse(at('10:00')) + s * 1000;
    const spans = mergeSamples(
      [
        { at: t(0), on: true },
        { at: t(30), on: true },
        { at: t(60), on: true },
        { at: t(90), on: false },
        { at: t(120), on: true },
        { at: t(150), on: true },
      ],
      SAMPLE_MS,
    );
    // A true sample covers the 30 s before it: 09:59:30 to 10:01, then 10:01:30 to 10:02:30.
    expect(spans).toEqual([
      { start: t(-30), end: t(60) },
      { start: t(90), end: t(150) },
    ]);
  });

  it('nextAttended extends an open stretch only when the sample reaches back to it', () => {
    expect(nextAttended({ start: 0, end: 30_000 }, { at: 60_000, on: true }, SAMPLE_MS)).toEqual({ span: { start: 0, end: 60_000 }, extend: true });
    expect(nextAttended({ start: 0, end: 30_000 }, { at: 90_000, on: true }, SAMPLE_MS)).toEqual({ span: { start: 60_000, end: 90_000 }, extend: false });
    expect(nextAttended({ start: 0, end: 30_000 }, { at: 60_000, on: false }, SAMPLE_MS)).toEqual({ span: null, extend: false });
  });
});

describe('a gap while the app was off', () => {
  it('a last heartbeat at 23:10 and a start at 06:30 give one gap from 23:10 to 06:30, belonging to no job', () => {
    const gap = gapOf('2026-12-11T23:10:00.000Z', '2026-12-12T06:30:00.000Z');
    expect(gap).toEqual({ jobId: null, step: null, stage: null, clock: 'gap', start: '2026-12-11T23:10:00.000Z', end: '2026-12-12T06:30:00.000Z', kind: 'off', ref: null });
  });

  it('none when the heartbeat was 30 s before, none at exactly 2 minutes, none with no heartbeat at all', () => {
    expect(gapOf(at('10:00'), '2026-12-12T10:00:30.000Z')).toBeNull();
    expect(gapOf(at('10:00'), at('10:02'))).toBeNull();
    expect(gapOf(at('10:00'), '2026-12-12T10:02:01.000Z')).not.toBeNull();
    expect(gapOf(null, at('10:02'))).toBeNull();
  });

  it('what a crash left open ends at the last heartbeat, never before it began', () => {
    expect(closeAtOf(at('10:00'), at('10:30'))).toBe(at('10:30'));
    expect(closeAtOf(at('10:45'), at('10:30'))).toBe(at('10:45'));
    expect(closeAtOf(at('10:45'), null)).toBe(at('10:45'));
  });
});

describe('the clocks are intervals, never summed together, and no session is asked for one', () => {
  it('the module exports nothing that totals, sums or combines clocks', () => {
    const names = Object.keys(time);
    expect(names.filter((n) => /total|sum|add|combin|overall|elapsed/i.test(n))).toEqual([]);
  });

  it('a job’s machine, waiting and attended intervals overlap and each is left as it is', () => {
    const waiting = wait(at('10:10'), at('10:50'));
    const machine = machineIntervals(run, [waiting]);
    const attended = { start: at('10:30'), end: at('10:40') };
    // The attended stretch sits inside the wait; neither is merged into nor subtracted from the other.
    expect(Date.parse(attended.start)).toBeGreaterThan(Date.parse(waiting.start));
    expect(Date.parse(attended.end)).toBeLessThan(Date.parse(waiting.end as string));
    expect(machine).toHaveLength(2);
    expect(waiting).toEqual(wait(at('10:10'), at('10:50')));
  });

  it('time.ts never starts a session or asks for a duration', () => {
    const source = readFileSync(new URL('../../src/core/time.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/startClaude|stepPrompt|claude\.js|prompt/i);
    expect(source).not.toMatch(/how long|how many minutes|duration/i);
    expect(source).not.toMatch(/new Date\(\)|Date\.now\(\)/);
  });
});

describe('samples from a real 30 s timer', () => {
  it('joins samples that land a few ms late into one stretch, as a setInterval tick always does', () => {
    // A timer armed every SAMPLE_MS never fires exactly on time: each tick comes a few ms after the last plus 30 s.
    const samples = [30_000, 60_004, 90_009, 120_015].map((t) => ({ at: t, on: true }));
    expect(mergeSamples(samples, SAMPLE_MS)).toEqual([{ start: 0, end: 120_015 }]);
  });
});

describe('what holds a running step', () => {
  it('takes an approval, a question, a gate or a stop out of machine, never a Jira write, a deploy or a mirror issue', () => {
    for (const kind of ['approval', 'waiting:question', 'waiting:approve-plan', 'stopped']) expect(time.blocksStep(kind)).toBe(true);
    for (const kind of ['jira:internal-note', 'jira:comment', 'deploy', 'mirror']) expect(time.blocksStep(kind)).toBe(false);
  });
});
