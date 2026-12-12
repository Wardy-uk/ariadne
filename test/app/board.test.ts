import { describe, expect, it } from 'vitest';
import { boardOf, cardState, deployStatus, formatDuration, stepsOf, waitItems, waitLabel } from '../../src/app/board.js';
import { type Deploy, type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { displayTitle } from '../../src/core/title.js';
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

describe('the deploy after the merge', () => {
  const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5';
  const deploy = (state: Deploy['state'], over: Partial<Deploy> = {}): Deploy => ({
    sha: SHA,
    repo: 'neuro',
    restart: false,
    state,
    steps: [{ line: 'run bash scripts/deploy.sh 1a2b3c4', state: state === 'failed' ? 'failed' : 'ok', output: state === 'failed' ? 'boom' : null }],
    log: 'C:/data/logs/deploy-j1-1.log',
    error: state === 'failed' ? 'run bash scripts/deploy.sh 1a2b3c4 failed' : null,
    waitingFor: null,
    ...over,
  });
  const done = (d: Deploy | null): Job => job({ stage: 'done', prUrl: 'https://github.com/x/y/pull/1', deploy: d });

  it('is a wait item exactly when waitsOnYou says so: its card, or a failed run', () => {
    for (const state of ['asking', 'running', 'done', 'failed', 'not-now', 'none'] as const) {
      const j = done(deploy(state));
      expect(waitItems(j).some((i) => i.kind === 'deploy')).toBe(waitsOnYou(j));
      expect(waitsOnYou(j)).toBe(state === 'asking' || state === 'failed');
    }
    expect(waitItems(done(null))).toEqual([]);
    // A cleared job never waits, whatever its deploy.
    expect(waitItems({ ...done(deploy('failed')), cleared: { at: AT, auto: false } })).toEqual([]);
  });

  it('labels the card with its question, or where it failed', () => {
    const [asking] = waitItems(done(deploy('asking')));
    expect(asking && waitLabel(asking)).toBe('Waiting on you: Deploy 1a2b3c4 of neuro?');
    const [restart] = waitItems(done(deploy('asking', { repo: 'ariadne', restart: true })));
    expect(restart && waitLabel(restart)).toBe('Waiting on you: Restart ARIADNE with 1a2b3c4?');
    const [failed] = waitItems(done(deploy('failed')));
    expect(failed && waitLabel(failed)).toBe('Waiting on you: deploy of 1a2b3c4 failed at run bash scripts/deploy.sh 1a2b3c4');
  });

  it("says on the job screen what the deploy did, including no recipe and restart-self's wait", () => {
    expect(deployStatus(done(null))).toBeNull();
    expect(deployStatus(done(deploy('none', { sha: null, steps: [] })))).toBe('No deploy recipe for neuro: nothing deployed.');
    expect(deployStatus(done(deploy('done')))).toBe('Deployed 1a2b3c4 of neuro.');
    expect(deployStatus(done(deploy('running', { restart: true, waitingFor: 2 })))).toBe(
      'Waiting for 2 running steps to finish before restarting. No queued job starts meanwhile.',
    );
    expect(deployStatus(done(deploy('failed')))).toBe('Deploy of 1a2b3c4 failed at run bash scripts/deploy.sh 1a2b3c4: run bash scripts/deploy.sh 1a2b3c4 failed');
  });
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
      { id: 'late', key: 'ND-1', title: 'ND-1 · Fix the export', at: '2026-12-11T10:00:00.000Z', auto: false },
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
  it('puts each card in its stage, with its title, repo, what is happening now, how long, and the wait', () => {
    const j = job({ stage: 'plan', stageSince: AT, step: 'plan', waiting: { kind: 'approve-plan' } });
    const board = boardOf([j], Date.parse(AT) + 12 * 60_000);
    const plan = board.columns.find((c) => c.stage === 'plan');
    expect(plan?.cards).toEqual([
      { id: 'j1', title: 'ND-1 · Fix the export', repo: 'neuro', now: 'Plan: waiting on you', inStageMs: 12 * 60_000, wait: 'Waiting on you: plan', state: 'waiting', prOpen: false },
    ]);
    expect(board.columns.map((c) => c.cards.length)).toEqual([0, 0, 1, 0, 0, 0, 0]);
  });

  it('shows a long request as a short title, never the request itself (check 6)', () => {
    const request = `${'Board cards show the whole request, so a long request turns a card into a wall of text. '.repeat(5)}Fix it.`;
    const card = boardOf([job({ kind: 'build', ticketKey: null, request })], Date.parse(AT)).columns[0]?.cards[0];
    expect(Object.keys(card ?? {}).sort()).toEqual(['id', 'inStageMs', 'now', 'prOpen', 'repo', 'state', 'title', 'wait']);
    expect(card?.title.length).toBeLessThan(60);
    expect(card?.title).toMatch(/\w…$/);
    expect(JSON.stringify(card)).not.toContain(request);
    expect(card?.repo).toBe('neuro');
    expect(card?.wait).toBeNull();
  });

  it("uses the job's own title once it has one, and a ticket job's key and summary", () => {
    const titled = boardOf([job({ kind: 'build', ticketKey: null, request: 'x '.repeat(300), title: 'Short card titles' })], Date.parse(AT));
    expect(titled.columns[0]?.cards[0]?.title).toBe('Short card titles');
    const ticket = boardOf([job({ request: 'ND-615', ticketKey: 'ND-615', title: 'ND-615 · Update admin Node version' })], Date.parse(AT));
    expect(ticket.columns[0]?.cards[0]?.title).toBe('ND-615 · Update admin Node version');
  });

  it('says how many more things a card waits on, in its one wait line', () => {
    const j = job({ stage: 'building', step: 'build', running: true, approvals: [{ id: 'a', tool: 'Bash', summary: 's' }, { id: 'b', tool: 'Bash', summary: 't' }] });
    expect(boardOf([j], Date.parse(AT)).columns[3]?.cards[0]?.wait).toBe('Waiting on you: approval (+1 more)');
  });

  it('gives each card one state for its edge (check 7)', () => {
    expect(cardState(job({ stage: 'review', step: 'review', stopped: { reason: 'review failed' } }))).toBe('failed');
    expect(cardState(job({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }))).toBe('waiting');
    // Running, but paused on an approval: it waits on Nick.
    expect(cardState(job({ stage: 'building', step: 'build', running: true, approvals: [{ id: 'a', tool: 'Bash', summary: 's' }] }))).toBe('waiting');
    expect(cardState(job({ stage: 'building', step: 'build', running: true }))).toBe('running');
    expect(cardState(job({ stage: 'done' }))).toBe('done');
    expect(cardState(job({ stage: 'done', closed: { reason: 'cancelled' } }))).toBe('idle');
    expect(cardState(job())).toBe('idle');
    // A stopped job waits on Nick too, but shows as failed.
    const stopped = job({ stage: 'building', step: 'build', stopped: { reason: 'x' } });
    expect(waitsOnYou(stopped)).toBe(true);
    expect(cardState(stopped)).toBe('failed');
  });
});

describe('a title in the strip and on the job screen (check 5)', () => {
  it("is the job's short title, not its request", () => {
    const request = `Please ${'look at the export and the import and the report '.repeat(6)}`;
    const j = job({ kind: 'build', ticketKey: null, request, stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } });
    const [entry] = boardOf([j], Date.parse(AT)).waiting;
    expect(entry && displayTitle(entry.job).length).toBeLessThan(60);
    expect(entry && displayTitle(entry.job)).not.toBe(request.trim());
  });

  it('shows a new repo in Queued and in Waiting on you, asking to make the remote', () => {
    const waiting = { kind: 'create-remote', state: 'asking', error: null, name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' } as const;
    const board = boardOf([job({ kind: 'build', ticketKey: null, repoPath: 'C:/data/work/repos/demo', waiting })], Date.parse(AT));
    expect(board.columns[0]?.cards[0]).toMatchObject({ repo: 'demo', now: 'New repo: waiting on you to make the remote', wait: 'Waiting on you: create the remote?', state: 'waiting' });
    expect(board.waiting[0]?.items).toEqual([waiting]);
    const failed = boardOf([job({ waiting: { ...waiting, state: 'failed', error: 'no' } })], Date.parse(AT));
    expect(failed.columns[0]?.cards[0]?.wait).toBe('Waiting on you: creating the remote failed');
  });

  it("tags a project's job with its project and planned job, and titles it with its request's first line", () => {
    const j = job({ kind: 'build', ticketKey: null, request: 'Do A\n\nDone when: A is done', project: { project: 'Test', plannedId: 'A' } });
    const card = boardOf([j], Date.parse(AT)).columns[0]?.cards[0];
    expect(card?.repo).toBe('neuro · Test · A');
    expect(card?.title).toBe('Do A');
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
