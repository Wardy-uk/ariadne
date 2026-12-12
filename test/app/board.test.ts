import { describe, expect, it } from 'vitest';
import { boardOf, formatDuration, stepsOf, waitItems } from '../../src/app/board.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import type { StepRun } from '../../src/store/store.js';

const AT = '2026-12-11T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'j1', request: 'Fix the export', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/r/neuro', baseBranch: 'main' }, AT),
  ...over,
});
const run = (step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: 1,
  jobId: 'j1',
  step,
  sessionId: 's',
  claudePath: null,
  claudeVersion: null,
  pid: null,
  startedAt: AT,
  endedAt: AT,
  apiKeySource: 'none',
  outcome: 'finished',
  durationMs: 60_000,
  numTurns: 3,
  costUsd: 0.1,
  ...over,
});

describe('cleared jobs', () => {
  const doneCol = (jobs: Job[]): string[] => boardOf(jobs, Date.parse(AT)).columns.find((c) => c.stage === 'done')?.cards.map((c) => c.id) ?? [];

  it('a cleared job is in no column and not in Waiting on you, even with a wait left in its data', () => {
    const cleared = job({ id: 'gone', stage: 'done', cleared: { at: AT, auto: false }, stopped: { reason: 'stale' }, waiting: { kind: 'question', text: '?' } });
    expect(waitsOnYou(cleared)).toBe(false);
    expect(waitItems(cleared)).toEqual([]);
    const kept = job({ id: 'kept', stage: 'done' });
    const board = boardOf([cleared, kept], Date.parse(AT));
    expect(board.columns.flatMap((c) => c.cards.map((k) => k.id))).toEqual(['kept']);
    expect(board.waiting).toEqual([]);
    expect(board.waitingOnYou).toBe(0);
    expect(doneCol([cleared, kept])).toEqual(['kept']);
  });

  it('lists the cleared jobs, most recently cleared first, so their job screens can still be opened', () => {
    const early = job({ id: 'early', ticketKey: null, stage: 'done', cleared: { at: '2026-12-01T10:00:00.000Z', auto: true } });
    const late = job({ id: 'late', stage: 'done', cleared: { at: '2026-12-11T10:00:00.000Z', auto: false } });
    const kept = job({ id: 'kept', stage: 'done' });
    expect(boardOf([early, kept, late], Date.parse(AT)).cleared).toEqual([
      { id: 'late', key: 'ND-1', title: 'Fix the export', at: '2026-12-11T10:00:00.000Z', auto: false },
      { id: 'early', key: 'neuro', title: 'Fix the export', at: '2026-12-01T10:00:00.000Z', auto: true },
    ]);
    expect(boardOf([kept], Date.parse(AT)).cleared).toEqual([]);
  });

  it('a done card says whether its PR is still open, for Clear to ask first', () => {
    const open = job({ id: 'open', stage: 'done', closed: { reason: 'cancelled by Nick' }, prUrl: 'https://x/pr/1' });
    const merged = job({ id: 'merged', stage: 'done', prUrl: 'https://x/pr/2' });
    const cards = boardOf([open, merged], Date.parse(AT)).columns.find((c) => c.stage === 'done')?.cards ?? [];
    expect(cards.map((c) => [c.id, c.prOpen])).toEqual([['open', true], ['merged', false]]);
  });
});

describe('waiting on you', () => {
  const cases: Job[] = [
    job(),
    job({ stage: 'understanding', step: 'understand', running: true }),
    job({ stage: 'understanding', step: 'understand', waiting: { kind: 'question', text: 'Which file?' } }),
    job({ stage: 'building', step: 'build', running: true, approvals: [{ id: 'a1', tool: 'Bash', summary: 'Bash: rm x' }] }),
    job({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
    job({ stage: 'review', step: 'review', stopped: { reason: 'review failed' } }),
    job({ stage: 'pr', step: 'recheck', waiting: { kind: 'open-pr' } }),
    job({ stage: 'done' }),
  ];

  it('lists something to answer exactly when the job waits on you, so no wait is hidden', () => {
    for (const j of cases) expect(waitItems(j).length > 0).toBe(waitsOnYou(j));
  });

  it('puts each waiting job in the strip once, with every thing it waits on', () => {
    const both = job({ id: 'j2', stage: 'building', step: 'build', running: true, approvals: [{ id: 'a', tool: 'Bash', summary: 's' }, { id: 'b', tool: 'Bash', summary: 't' }] });
    const board = boardOf([...cases, both], Date.parse(AT));
    expect(board.waiting.map((w) => w.job.id)).toEqual(cases.filter(waitsOnYou).map((j) => j.id).concat('j2'));
    expect(board.waiting.at(-1)?.items.map((i) => i.kind)).toEqual(['approval', 'approval']);
    expect(board.waitingOnYou).toBe(cases.filter(waitsOnYou).length + 1);
    expect(board.running).toBe(3);
  });
});

describe('the board', () => {
  it('puts each card in its stage, with what is happening now and how long it has been there', () => {
    const j = job({ stage: 'plan', stageSince: AT, step: 'plan', waiting: { kind: 'approve-plan' } });
    const board = boardOf([j], Date.parse(AT) + 12 * 60_000);
    const plan = board.columns.find((c) => c.stage === 'plan');
    expect(plan?.cards).toEqual([
      { id: 'j1', key: 'ND-1', title: 'Fix the export', now: 'Plan: waiting on you', inStageMs: 12 * 60_000, badges: ['Waiting on you: plan'], prOpen: false },
    ]);
    expect(board.columns.map((c) => c.cards.length)).toEqual([0, 0, 1, 0, 0, 0, 0]);
  });

  it('names a build job by its repo', () => {
    const board = boardOf([job({ kind: 'build', ticketKey: null })], Date.parse(AT));
    expect(board.columns[0]?.cards[0]?.key).toBe('neuro');
  });

  it('shows a new repo in Queued and in Waiting on you, asking to make the remote', () => {
    const waiting = { kind: 'create-remote', state: 'asking', error: null, name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' } as const;
    const board = boardOf([job({ kind: 'build', ticketKey: null, repoPath: 'C:/data/work/repos/demo', waiting })], Date.parse(AT));
    expect(board.columns[0]?.cards[0]).toMatchObject({ key: 'demo', now: 'New repo: waiting on you to make the remote', badges: ['Waiting on you: create the remote?'] });
    expect(board.waiting[0]?.items).toEqual([waiting]);
    const failed = boardOf([job({ waiting: { ...waiting, state: 'failed', error: 'no' } })], Date.parse(AT));
    expect(failed.columns[0]?.cards[0]?.badges).toEqual(['Waiting on you: creating the remote failed']);
  });
});

describe('the job screen', () => {
  it('shows the steps in order, skipping the plan when nobody will see the change, and fix rounds once reached', () => {
    const j = job({ stage: 'review', step: 'review', running: true, visibleChange: false });
    const steps = stepsOf(j, [run('understand'), run('build', { durationMs: 120_000, costUsd: 0.5 }), run('review', { outcome: null, endedAt: null, durationMs: null })]);
    expect(steps.map((s) => [s.step, s.state])).toEqual([
      ['understand', 'done'],
      ['build', 'done'],
      ['review', 'running'],
      ['open-pr', 'later'],
    ]);
    expect(steps[1]).toMatchObject({ session: 'Session B, new', runs: 1, ms: 120_000, costUsd: 0.5 });
  });

  it('marks the PR step as waiting once the review has passed', () => {
    const j = job({ stage: 'pr', step: 'recheck', waiting: { kind: 'open-pr' }, visibleChange: true });
    const runs = [run('understand'), run('plan'), run('build'), run('review'), run('fix'), run('recheck')];
    expect(stepsOf(j, runs).map((s) => [s.step, s.state])).toEqual([
      ['understand', 'done'],
      ['plan', 'done'],
      ['build', 'done'],
      ['review', 'done'],
      ['fix', 'done'],
      ['recheck', 'done'],
      ['open-pr', 'waiting'],
    ]);
  });

  it('marks a stopped step, and a question as waiting', () => {
    expect(stepsOf(job({ step: 'understand', stopped: { reason: 'x' } }), []).at(0)?.state).toBe('stopped');
    expect(stepsOf(job({ step: 'understand', waiting: { kind: 'question', text: 'q' } }), []).at(0)?.state).toBe('waiting');
  });

  it('writes durations the way the card shows them', () => {
    expect([40_000, 6 * 60_000, 65 * 60_000].map(formatDuration)).toEqual(['40 s', '6 min', '1 h 05']);
  });
});
