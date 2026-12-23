import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { healthOf, restartNoteOf } from '../../src/app/banner.js';
import * as boardModule from '../../src/app/board.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import {
  type HeldRestart,
  PR_OPENED_SHOW_MS,
  type StripItem,
  atWorkItems,
  boardOf,
  heldLine,
  heldRestartOf,
  restartNowLabel,
  restartNowQuestion,
  cardState,
  conflictOf,
  deployStatus,
  formatDuration,
  nowLine,
  openingPr,
  outcomeLine,
  overrideLines,
  sizeCardOf,
  planCardLines,
  prViewOf,
  stepsOf,
  stepRunLine,
  ownCostsOf,
  hardViewOf,
  RETRY_ON_OPUS_LINE,
  modelTagOf,
  modelTagsOf,
  waitItems,
  waitLabel,
} from '../../src/app/board.js';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import { type Deploy, type Job, type StepName, createJob, waitsOnYou } from '../../src/core/job.js';
import { type JobEvent, OPENING_PR_REFUSAL, transition } from '../../src/core/machine.js';
import { displayTitle } from '../../src/core/title.js';
import type { StepRun } from '../../src/store/store.js';

const AT = '2026-12-11T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'j1', request: 'Fix the export', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/r/neuro', baseBranch: 'main' }, AT),
  ...over,
});
// Each run its own id and session unless a test says otherwise: a resumed session's cost is a running total.
let runIds = 0;
const run = (step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: ++runIds,
  jobId: 'j1',
  step,
  sessionId: `s${runIds}`,
  claudePath: null,
  claudeVersion: null,
  model: null,
  effort: null,
  modelUsed: null,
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
    expect(failed && waitLabel(failed)).toBe('Deploy failed: run bash scripts/deploy.sh 1a2b3c4: run bash scripts/deploy.sh 1a2b3c4 failed');
  });

  it("says on the job screen what the deploy did, including no recipe and restart-self's wait", () => {
    expect(deployStatus(done(null))).toBeNull();
    expect(deployStatus(done(deploy('none', { sha: null, steps: [], byRelease: true })))).toBe(
      'Merged. Ships in the next release: this app is installed, so it updates from releases, not from a restart.',
    );
    expect(deployStatus(done(deploy('none', { sha: null, steps: [] })))).toBe('No deploy recipe for neuro: nothing deployed.');
    expect(deployStatus(done(deploy('done')))).toBe('Deployed 1a2b3c4 of neuro.');
    expect(deployStatus(done(deploy('running', { restart: true, waitingFor: 2 })))).toBe(
      'Waiting for 2 running steps to finish before restarting. No queued job starts meanwhile.',
    );
    expect(deployStatus(done(deploy('failed')))).toBe('Deploy failed: run bash scripts/deploy.sh 1a2b3c4: run bash scripts/deploy.sh 1a2b3c4 failed');
  });
});

describe('a held restart', () => {
  const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5';
  const NOW = Date.parse('2026-12-12T21:20:00.000Z');
  const min = (n: number): string => new Date(NOW - n * 60_000).toISOString();
  /** D3, merged, its restart held for `waitingFor` steps since `heldFor` minutes ago. */
  const merged = (waitingFor: number, heldFor: number): Job =>
    job({
      id: 'd3',
      title: 'D3 · Banner',
      stage: 'done',
      prUrl: 'https://github.com/x/y/pull/3',
      deploy: { sha: SHA, repo: 'ariadne', restart: true, state: 'running', steps: [{ line: 'restart', state: 'running', output: null }], log: null, error: null, waitingFor, heldSince: min(heldFor) },
    });
  const runningJob = (id: string, title: string, step: StepName, createdMin: number): Job =>
    job({ id, title, stage: step === 'plan' ? 'plan' : 'building', step, running: true, createdAt: min(createdMin) });
  const openRun = (id: number, jobId: string, step: StepName, startedMin: number): StepRun => run(step, { id, jobId, startedAt: min(startedMin), endedAt: null, outcome: null });

  const d7 = runningJob('d7', 'D7 · Merge button', 'build', 120);
  const d14 = runningJob('d14', 'D14 · Plans page', 'plan', 60);
  const runs = [openRun(1, 'd7', 'build', 34), openRun(2, 'd14', 'plan', 5)];

  it("lists each running step with its job, step name and time so far, oldest job first, never the deploy's own job", () => {
    const held = heldRestartOf(merged(2, 6), [merged(2, 6), d14, d7], runs, NOW);
    expect(held).toMatchObject({ sha7: '1a2b3c4', waitedMs: 6 * 60_000, blocked: null });
    expect(held?.steps).toEqual([
      { jobId: 'd7', title: 'D7 · Merge button', step: 'Build', runMs: 34 * 60_000 },
      { jobId: 'd14', title: 'D14 · Plans page', step: 'Plan', runMs: 5 * 60_000 },
    ]);
    expect(heldLine(held as HeldRestart)).toBe('Restart with 1a2b3c4 held: waiting for 2 steps · 6 min');
  });

  it('drops a step once it ends, and says when it is restarting', () => {
    const d7Done = { ...d7, running: false, step: null, stage: 'pr' as const };
    const held = heldRestartOf(merged(1, 7), [merged(1, 7), d14, d7Done], runs, NOW);
    expect(held?.steps.map((s) => s.jobId)).toEqual(['d14']);
    expect(heldRestartOf(merged(0, 7), [merged(0, 7)], [], NOW)).toBeNull();
    expect(deployStatus(merged(0, 7))).toBe('Restarting ARIADNE with 1a2b3c4…');
  });

  it('is in Waiting on you with its steps, but never counts as waiting on Nick', () => {
    const d3 = merged(2, 6);
    expect(waitsOnYou(d3)).toBe(false);
    const board = boardOf([d3, d7, d14], NOW, new Set(), runs);
    expect(board.waitingOnYou).toBe(0);
    const block = board.waiting.find((w) => w.job.id === 'd3');
    expect(block?.items.map((i) => i.kind)).toEqual(['restart-held']);
    expect(block && waitLabel(block.items[0] as StripItem)).toBe('Restart with 1a2b3c4 held: waiting for 2 steps · 6 min');
  });

  it('offers Force restart now in Waiting on you at once, with no wait', () => {
    const waiting = (j: Job, others: Job[], otherRuns: StepRun[]) => {
      const item = atWorkItems(j, NOW, new Set(), { jobs: [j, ...others], runs: otherRuns })[0] as StripItem;
      return renderToStaticMarkup(createElement(WaitPanel, { job: j, item, repos: [] }));
    };
    // Held for 1 minute with two steps running: the button is there.
    const html = waiting(merged(2, 1), [d7, d14], runs);
    expect(html).toContain('>Force restart now (stops 2 running steps)</button>');
    expect(html).not.toContain('disabled=""><');
    // No other step runs: no button.
    expect(waiting(merged(1, 1), [], [])).not.toContain('Force restart now');
    // Another job's open-pr runs: the button is greyed with its reason, and the reason is said.
    const blocked = waiting(merged(1, 1), [runningJob('d9', 'D9', 'open-pr', 30)], []);
    expect(blocked).toContain('Force restart now (stops 1 running step)');
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*title="the PR is being opened/);
    expect(blocked).toContain(`${OPENING_PR_REFUSAL}.`);
    expect('RESTART_NOW_AFTER_MS' in boardModule).toBe(false);
    expect(heldRestartOf(merged(2, 1), [merged(2, 1), d7, d14], runs, NOW)).not.toHaveProperty('offerNow');
  });

  it('labels Force restart now with how many steps it stops, and asks once naming each', () => {
    const held = heldRestartOf(merged(2, 20), [merged(2, 20), d7, d14], runs, NOW) as HeldRestart;
    expect(restartNowLabel(2)).toBe('Force restart now (stops 2 running steps)');
    expect(restartNowLabel(1)).toBe('Force restart now (stops 1 running step)');
    expect(restartNowQuestion(held.steps)).toBe(
      'Restart ARIADNE now? This stops: D7 · Merge button (Build, 34 min); D14 · Plans page (Plan, 5 min). Each comes back stopped with Resume, its work kept.',
    );
  });

  it('is blocked while a PR is being opened', () => {
    const opening = runningJob('d9', 'D9', 'open-pr', 30);
    expect(heldRestartOf(merged(1, 20), [merged(1, 20), opening], [], NOW)?.blocked).toBe(OPENING_PR_REFUSAL);
  });

  it('shows on the status bar with the steps in its tooltip, opening the job', () => {
    const note = restartNoteOf([merged(2, 12), d7, d14], runs, NOW);
    expect(note).toMatchObject({ jobId: 'd3', text: 'Restart held · 2 steps · 12 min' });
    expect(note?.tooltip).toContain('D7 · Merge button: Build, 34 min');
    expect(restartNoteOf([d7, d14], runs, NOW)).toBeNull();
  });
});

describe('a failed deploy', () => {
  const failed = job({
    stage: 'done',
    prUrl: 'https://github.com/x/y/pull/20',
    deploy: {
      sha: '1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5',
      repo: 'ariadne',
      restart: true,
      state: 'failed',
      steps: [
        { line: 'fast-forward', state: 'failed', output: 'local changes in .claude/memory/mistakes.md: commit, stash or undo them in the checkout, then Deploy now\n(more)' },
        { line: 'restart', state: 'pending', output: null },
      ],
      log: 'C:/data/deploys/a.log',
      error: 'local changes in .claude/memory/mistakes.md: commit, stash or undo them in the checkout, then Deploy now',
      waitingFor: null,
    },
  });
  const LINE = 'Deploy failed: fast-forward: local changes in .claude/memory/mistakes.md: commit, stash or undo them in the checkout, then Deploy now';

  it('says "Deploy failed: <step>: <reason>" on the job and in Waiting on you, and stays until a retry passes or Not now', () => {
    expect(deployStatus(failed)).toBe(LINE);
    const [item] = waitItems(failed);
    expect(item && waitLabel(item)).toBe(LINE);
    expect(nowLine(failed)).toBe('Done: deploy failed');
    const retried = transition(failed, { type: 'DeployAnswered', choice: 'yes' }, AT).job;
    expect(waitsOnYou(retried)).toBe(false);
    expect(waitsOnYou(transition(retried, { type: 'DeployEnded', ok: false, steps: failed.deploy?.steps ?? [], sha: null, log: 'b', error: 'again' }, AT).job)).toBe(true);
    expect(waitsOnYou(transition(failed, { type: 'DeployAnswered', choice: 'not-now' }, AT).job)).toBe(false);
  });

  it('turns the status light red, naming it', () => {
    expect(healthOf([failed], {}, Date.parse(AT))).toEqual({ light: 'red', text: '1 deploy failed' });
  });
});

describe('a planning job on the board', () => {
  const planning = (over: Partial<Job> = {}): Job =>
    job({ kind: 'plan-phase', ticketKey: null, repoPath: '', baseBranch: '', title: 'Plan ARIADNE: brief', planning: { project: 'ARIADNE', brief: 'C:/v/brief.md' }, ...over });

  it("shows the project it plans for a repo, and its gate as the phase plan; adding isn't waiting on Nick", () => {
    const gate = planning({ stage: 'plan', step: 'plan-phase', waiting: { kind: 'approve-phase', state: 'asking', error: null } });
    const card = boardOf([gate], Date.parse(AT)).columns.find((c) => c.stage === 'plan')?.cards[0];
    expect(card?.repo).toBe('plans ARIADNE');
    expect(card?.wait).toBe('Waiting on you: phase plan');
    const adding = planning({ stage: 'plan', step: 'plan-phase', waiting: { kind: 'approve-phase', state: 'adding', error: null } });
    expect(waitItems(adding)).toEqual([]);
    expect(boardOf([adding], Date.parse(AT)).columns.find((c) => c.stage === 'plan')?.cards[0]?.now).toBe('Adding the phase to the project');
    expect(stepsOf(gate, []).map((s) => [s.name, s.state])).toEqual([['Plan the phase', 'waiting']]);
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
      { id: 'j1', title: 'ND-1 · Fix the export', repo: 'neuro', now: 'Plan: waiting on you', inStageMs: 12 * 60_000, wait: 'Waiting on you: plan', state: 'waiting', prOpen: false, conflicts: null, merge: false, model: null },
    ]);
    expect(board.columns.map((c) => c.cards.length)).toEqual([0, 0, 1, 0, 0, 0, 0]);
  });

  it('shows a long request as a short title, never the request itself (check 6)', () => {
    const request = `${'Board cards show the whole request, so a long request turns a card into a wall of text. '.repeat(5)}Fix it.`;
    const card = boardOf([job({ kind: 'build', ticketKey: null, request })], Date.parse(AT)).columns[0]?.cards[0];
    expect(Object.keys(card ?? {}).sort()).toEqual(['conflicts', 'id', 'inStageMs', 'merge', 'model', 'now', 'prOpen', 'repo', 'state', 'title', 'wait']);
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
    // The project item's id comes first (itemTitle), so a card says which item it is.
    expect(card?.title).toBe('A · Do A');
  });
});

describe('a PR that conflicts with its trunk', () => {
  const prCard = (j: Job) => boardOf([j], Date.parse(AT)).columns.find((c) => c.stage === 'pr')?.cards[0];
  const buildingCard = (j: Job) => boardOf([j], Date.parse(AT)).columns.find((c) => c.stage === 'building')?.cards[0];
  const atPr = (prMerge: Job['prMerge']): Job => job({ stage: 'pr', prUrl: 'https://x/pr/1', prMerge });
  const read = (state: 'mergeable' | 'conflicts' | 'unknown', files: string[] = []): Job['prMerge'] => ({ state, files, at: AT });

  it('says "Conflicts with main" on the card, with the files, and the job screen offers Bring up to date and no "It is merged"', () => {
    const j = atPr(read('conflicts', ['src/a.ts', 'b.md']));
    expect(prCard(j)).toMatchObject({ now: 'Conflicts with main', conflicts: ['src/a.ts', 'b.md'], wait: null });
    expect(prViewOf(j)).toMatchObject({ conflict: { trunk: 'main', files: ['src/a.ts', 'b.md'] }, merged: false, bringUpToDate: true, leaveUpdate: false });
    // The trunk is the job's own.
    expect(prCard({ ...j, baseBranch: 'live' })?.now).toBe('Conflicts with live');
  });

  it('shows what it showed before the read while the host says unknown, and when it can merge', () => {
    for (const prMerge of [null, read('unknown'), read('mergeable')]) {
      const j = atPr(prMerge);
      expect(prCard(j)).toMatchObject({ now: 'PR open', conflicts: null });
      expect(prViewOf(j)).toMatchObject({ conflict: null, merged: true, bringUpToDate: false, leaveUpdate: false });
    }
  });

  it('while Bring up to date runs, shows the step and neither button; once it asks or stops, offers Leave it as it was', () => {
    const conflicting = atPr(read('conflicts', ['a.txt']));
    const running = { ...conflicting, stage: 'building' as const, step: 'update' as const, running: true };
    expect(buildingCard(running)).toMatchObject({ now: 'Bring up to date: running', conflicts: null });
    expect(prViewOf(running)).toMatchObject({ conflict: null, merged: false, bringUpToDate: false, leaveUpdate: false });
    const asked = { ...conflicting, stage: 'building' as const, step: 'update' as const, waiting: { kind: 'question' as const, text: 'Which?' } };
    expect(prViewOf(asked)).toMatchObject({ merged: false, bringUpToDate: false, leaveUpdate: true });
    expect(prViewOf({ ...conflicting, stage: 'building' as const, step: 'update' as const, stopped: { reason: 'x' } }).leaveUpdate).toBe(true);
  });

  it('puts the card in Building while Bring up to date runs, not in the PR column, and back at the PR once pushed', () => {
    const conflicting = atPr(read('conflicts', ['a.txt']));
    const running = transition(conflicting, { type: 'BringUpToDate' }, AT).job;
    expect(running).toMatchObject({ stage: 'building', step: 'update', running: true });
    expect(buildingCard(running)?.id).toBe(running.id);
    expect(prCard(running)).toBeUndefined();
    const pushed = transition(running, { type: 'StepEnded', step: 'update', outcome: { kind: 'finished', check: { mergeDone: true, pushed: true } } }, AT).job;
    expect(prCard(pushed)?.id).toBe(pushed.id);
    expect(buildingCard(pushed)).toBeUndefined();
  });

  it('no conflict shows away from an open PR', () => {
    expect(conflictOf(job({ stage: 'done', prUrl: 'https://x/pr/1', prMerge: read('conflicts', ['a']) }))).toBeNull();
    expect(prViewOf(job()).merged).toBe(false);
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

  it('lists Bring up to date after the PR step, as a fresh session, only once it has run or is running', () => {
    const atPr = job({ stage: 'pr', prUrl: 'https://x/pr/1', visibleChange: false });
    const runs = [run('understand'), run('build'), run('review')];
    expect(stepsOf(atPr, runs).map((s) => s.step)).toEqual(['understand', 'build', 'review', 'open-pr']);
    const updating = { ...atPr, step: 'update' as const, running: true };
    expect(stepsOf(updating, runs).map((s) => [s.step, s.state])).toEqual([
      ['understand', 'done'],
      ['build', 'done'],
      ['review', 'done'],
      ['open-pr', 'done'],
      ['update', 'running'],
    ]);
    expect(stepsOf(updating, runs).at(-1)).toMatchObject({ name: 'Bring up to date', session: 'fresh session' });
    expect(stepsOf(atPr, [...runs, run('update')]).at(-1)).toMatchObject({ step: 'update', state: 'done' });
    const asked = { ...atPr, step: 'update' as const, waiting: { kind: 'question' as const, text: '?' } };
    expect(stepsOf(asked, runs).at(-1)?.state).toBe('waiting');
  });

  it('writes durations the way the card shows them', () => {
    expect([40_000, 6 * 60_000, 65 * 60_000].map(formatDuration)).toEqual(['40 s', '6 min', '1 h 05']);
  });
});

// The bug Nick saw: two jobs wait at Open the PR, side by side. Clicking the first started its step, so it no longer
// waited on him and left Waiting on you; the second job's identical panel slid into its place, so the click looked
// like it did nothing, and a second click opened the other job's PR.
describe('Open the PR, clicked in Waiting on you', () => {
  const T = Date.parse(AT);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const step = (j: Job, event: JobEvent, at = T + 5 * 60_000): Job => {
    const t = transition(j, event, iso(at));
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    return t.job;
  };
  const finished = (s: StepName, check: object = {}): JobEvent => ({ type: 'StepEnded', step: s, outcome: { kind: 'finished', check } });
  /** A build job driven through the machine to the open-pr wait. */
  const atOpenPr = (id: string, createdAt: number): Job =>
    [
      { type: 'SlotGranted' },
      finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
      finished('build', { hasChanges: true }),
      finished('review', { findingsExists: true, openFindings: 0 }),
    ].reduce<Job>(
      (j, e) => step(j, e as JobEvent, createdAt + 60_000),
      createJob({ id, request: `Change ${id}`, kind: 'build', ticketKey: null, repoPath: 'C:/r/neuro', baseBranch: 'main' }, iso(createdAt)),
    );
  const older = atOpenPr('job-a', T);
  const newer = atOpenPr('job-b', T + 60_000);
  const opening = step(older, { type: 'OpenPrApproved' });
  const PR = 'https://github.com/x/y/pull/7';
  const openedAt = T + 6 * 60_000;
  const opened = step(opening, finished('open-pr', { prUrl: PR }), openedAt);
  const strip = (jobs: Job[], now: number, dismissed?: ReadonlySet<string>) =>
    boardOf(jobs, now, dismissed).waiting.map((w) => [w.job.id, w.items.map((i) => ('prUrl' in i ? `${i.kind} ${i.prUrl}` : i.kind))]);

  it('keeps the clicked job in its place, opening its PR, with the other job after it (the cause)', () => {
    expect(waitItems(older)).toEqual([{ kind: 'open-pr' }]);
    expect(strip([newer, opening], T + 5 * 60_000)).toEqual([
      ['job-a', ['opening-pr']],
      ['job-b', ['open-pr']],
    ]);
  });

  it("doesn't count the opening job as waiting on you: not in the header's count, nor the banner's", () => {
    expect(waitsOnYou(opening)).toBe(false);
    expect(waitItems(opening)).toEqual([]);
    expect(boardOf([opening, newer], T + 5 * 60_000).waitingOnYou).toBe(1);
    expect(healthOf([opening, newer], {}, T + 5 * 60_000).text).toContain('1 waiting on you');
    expect(boardOf([opening], T + 5 * 60_000).waitingOnYou).toBe(0);
  });

  it('labels it, and says "Opening the PR…" on its card and its job screen, with no Open the PR button', () => {
    expect(waitLabel({ kind: 'opening-pr' })).toBe('Opening the PR…');
    expect(nowLine(opening)).toBe('Opening the PR…');
    const card = boardOf([opening], T + 5 * 60_000).columns.find((c) => c.stage === 'pr')?.cards[0];
    expect(card).toMatchObject({ now: 'Opening the PR…', wait: null, state: 'running' });
    expect(openingPr(opening)).toBe(true);
    expect(openingPr(older)).toBe(false);
    expect(openingPr(opened)).toBe(false);
  });

  it('shows the PR link in the same place once it opens, for two minutes or until dismissed, never counted', () => {
    expect(strip([opened, newer], openedAt + 60_000)).toEqual([
      ['job-a', [`pr-opened ${PR}`]],
      ['job-b', ['open-pr']],
    ]);
    expect(boardOf([opened, newer], openedAt + 60_000).waitingOnYou).toBe(1);
    expect(waitLabel({ kind: 'pr-opened', prUrl: PR })).toBe('PR opened');
    expect(strip([opened, newer], openedAt + PR_OPENED_SHOW_MS + 1)).toEqual([['job-b', ['open-pr']]]);
    expect(strip([opened, newer], openedAt + 60_000, new Set(['job-a']))).toEqual([['job-b', ['open-pr']]]);
    // A cleared job shows nothing, even just after its PR opened.
    expect(strip([{ ...opened, cleared: { at: iso(openedAt), auto: false } }], openedAt + 1)).toEqual([]);
  });

  describe('goes once the job leaves its PR, within the two minutes', () => {
    const SHA = 'b'.repeat(40);
    const soon = openedAt + 60_000;
    const mergeable: JobEvent = {
      type: 'PrMergeRead',
      state: 'mergeable',
      files: [],
      pr: 'open',
      checks: { total: 1, passed: 1, pending: [], failed: [] },
    };

    it('merged (the PR watch, It is merged, or Merge ending well): no panel, and no block when nothing waits', () => {
      const merged = step(opened, { type: 'PrMerged', sha: SHA }, soon);
      expect(merged.stage).toBe('done');
      expect(strip([merged, newer], soon)).toEqual([['job-b', ['open-pr']]]);
      expect(strip([merged], soon)).toEqual([]);

      const merging = step(step(opened, mergeable, soon), { type: 'MergePr' }, soon);
      const ended = step(merging, { type: 'MergeEnded', ok: true, sha: SHA }, soon);
      expect(ended.stage).toBe('done');
      expect(strip([ended], soon)).toEqual([]);
    });

    it('stays while the merge is going, still at the PR', () => {
      const merging = step(step(opened, mergeable, soon), { type: 'MergePr' }, soon);
      expect(merging.merging).not.toBeNull();
      expect(merging.stage).toBe('pr');
      expect(strip([merging], soon)).toEqual([['job-a', [`pr-opened ${PR}`]]]);
    });

    it('cancelled with the PR open: no panel', () => {
      const cancelled = step(opened, { type: 'Cancel' }, soon);
      expect(cancelled.stage).toBe('done');
      expect(cancelled.closed).not.toBeNull();
      expect(strip([cancelled], soon)).toEqual([]);
    });

    it('a merged job that still waits on Nick shows only that wait, counted as before', () => {
      const merged = step(opened, { type: 'PrMerged', sha: SHA }, soon);
      const asking = step(merged, { type: 'DeployPlanned', mode: 'card', repo: 'neuro', sha: SHA, restart: false, lines: ['run deploy'] }, soon);
      expect(waitsOnYou(asking)).toBe(true);
      const board = boardOf([asking], soon);
      expect(board.waiting.map((w) => [w.job.id, w.items.map((i) => i.kind)])).toEqual([['job-a', ['deploy']]]);
      expect(board.waitingOnYou).toBe(1);
    });

    it("a deploy card with a checkout warning says so on the job screen's line, and keeps its question", () => {
      const merged = step(opened, { type: 'PrMerged', sha: SHA }, soon);
      const asking = step(merged, { type: 'DeployPlanned', mode: 'card', repo: 'neuro', sha: SHA, restart: false, lines: ['run deploy'] }, soon);
      const warned = step(asking, { type: 'DeployChecked', warning: 'local changes in a.md: commit, stash or undo them in the checkout, then Deploy now' }, soon);
      expect(deployStatus(warned)).toBe(
        `Deploy ${SHA.slice(0, 7)} of neuro? Waiting on you. Heads up: local changes in a.md: commit, stash or undo them in the checkout, then Deploy now`,
      );
      expect(deployStatus(asking)).toBe(`Deploy ${SHA.slice(0, 7)} of neuro? Waiting on you.`);
    });
  });

  it('shows why in words, in the same place, when the push or the PR fails', () => {
    const failed = step(opening, { type: 'StepEnded', step: 'open-pr', outcome: { kind: 'failed', reason: 'git push failed: rejected' } });
    const [first] = boardOf([failed, newer], T + 6 * 60_000).waiting;
    expect(first?.job.id).toBe('job-a');
    expect(first?.items).toEqual([{ kind: 'stopped', reason: 'open-pr failed: git push failed: rejected' }]);
    expect(first?.items[0] && waitLabel(first.items[0])).toBe('Stopped');
  });

  it('leaves the rest as it was: one job at the wait asks, and an answer off the wait is refused', () => {
    const board = boardOf([older], T + 5 * 60_000);
    expect(board.waiting.map((w) => w.items)).toEqual([[{ kind: 'open-pr' }]]);
    expect(board.waitingOnYou).toBe(1);
    expect(transition(opening, { type: 'OpenPrApproved' }, iso(T)).rejected).toBe('no PR is waiting to be opened');
  });
});

describe("the steps' models and cost (checks 17 and 18)", () => {
  it("shows each step's latest run's model and effort beside its time, and the cost its runs reported", () => {
    const j = job({ stage: 'review', step: 'review', running: true, visibleChange: false });
    const steps = stepsOf(j, [
      run('understand', { id: 1, sessionId: 'A', model: 'sonnet', effort: 'medium', modelUsed: 'claude-sonnet-5-5', durationMs: 60_000, costUsd: 0.4 }),
      run('build', { id: 2, sessionId: 'B', model: 'sonnet', effort: 'high', durationMs: 60_000, costUsd: 1.5 }),
      // Retried on Opus: the latest run's model shows; the cost is both runs'.
      run('build', { id: 3, sessionId: 'B', model: 'opus', effort: 'high', modelUsed: 'claude-opus-5-5', durationMs: 60_000, costUsd: null }),
    ]);
    expect(steps.find((s) => s.step === 'understand')).toMatchObject({ model: 'sonnet', effort: 'medium', modelUsed: 'claude-sonnet-5-5', costUsd: 0.4 });
    const build = steps.find((s) => s.step === 'build');
    expect(build).toMatchObject({ model: 'opus', effort: 'high', modelUsed: 'claude-opus-5-5', costUsd: 1.5, runs: 2 });
    expect(stepRunLine(build!)).toBe('2 min · 2 runs · opus, high · $1.50');
    expect(stepRunLine(steps.find((s) => s.step === 'understand')!)).toBe('1 min · 1 run · sonnet, medium · $0.40');
  });

  it('a step with no runs shows no model and no line; a run saved before models shows its time and cost only', () => {
    const steps = stepsOf(job({ stage: 'understanding', step: 'understand', running: true }), [run('understand', { durationMs: 60_000, costUsd: 0.2 })]);
    const build = steps.find((s) => s.step === 'build');
    expect(build).toMatchObject({ model: null, effort: null, modelUsed: null, runs: 0 });
    expect(stepRunLine(build!)).toBe('');
    expect(stepRunLine(steps[0]!)).toBe('1 min · 1 run · $0.20');
  });

  it('no longer calls fix resumed: it is a fresh session', () => {
    const steps = stepsOf(job({ stage: 'review', step: 'fix', running: true }), [run('fix')]);
    expect(steps.find((s) => s.step === 'fix')?.session).toBe('fresh session');
  });
});

describe('Retry on Opus on the stopped card (check 12)', () => {
  const stopped = (failures: { step: 'build'; model: string }[]): Job =>
    job({ stage: 'building', step: 'build', stopped: { reason: 'build failed: x' }, stepFailures: failures });

  it('carries Retry on Opus after two failures on Sonnet, and not after one', () => {
    expect(waitItems(stopped([{ step: 'build', model: 'sonnet' }, { step: 'build', model: 'sonnet' }]))).toEqual([
      { kind: 'stopped', reason: 'build failed: x', retryOnOpus: true },
    ]);
    expect(waitItems(stopped([{ step: 'build', model: 'sonnet' }]))).toEqual([{ kind: 'stopped', reason: 'build failed: x' }]);
    expect(RETRY_ON_OPUS_LINE).toContain('Retry on Opus');
  });
});

describe('the Hard switch (check 11)', () => {
  it('can be set while no step runs, is greyed with why while one runs, and is absent for a job with no build', () => {
    expect(hardViewOf(job())).toEqual({ on: false, why: null });
    expect(hardViewOf(job({ hard: true, step: 'build', running: true }))).toEqual({ on: true, why: 'set it once this step ends' });
    expect(hardViewOf(job({ stage: 'done' }))).toMatchObject({ why: 'the job has ended' });
    expect(hardViewOf(job({ kind: 'investigate' }))).toBeNull();
  });
});

describe('the model on a job card (D23 follow-up)', () => {
  const live = (step: StepName, over: Partial<StepRun> = {}): StepRun => run(step, { endedAt: null, outcome: null, durationMs: null, ...over });

  it('a running job shows its step\'s model and effort in the live style (check 1)', () => {
    const j = job({ stage: 'building', step: 'build', running: true });
    expect(modelTagOf(j, live('build', { model: 'sonnet', effort: 'high' }), MODEL_DEFAULTS)).toEqual({
      text: 'build · Sonnet, high',
      tone: 'live',
      next: false,
      hard: false,
      title: null,
    });
  });

  it('a running step whose run is not saved yet shows what the app is passing it, from Options (check 1)', () => {
    const j = job({ stage: 'building', step: 'build', running: true });
    expect(modelTagOf(j, null, MODEL_DEFAULTS)).toMatchObject({ text: 'build · Sonnet, high', tone: 'live', next: false });
    // A finished earlier run is not this step's run: the gap shows the settings, not the old run.
    const earlier = run('understand', { model: 'sonnet', effort: 'medium' });
    expect(modelTagOf(j, earlier, { ...MODEL_DEFAULTS, build: { model: 'opus', effort: 'xhigh' } })).toMatchObject({ text: 'build · Opus, xhigh', tone: 'live' });
  });

  it("a waiting, stopped, queued-after-steps or done job shows its last model run's, muted (check 2)", () => {
    const last = run('review', { model: 'opus', effort: 'high' });
    const jobs = [
      job({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
      job({ stage: 'review', step: 'review', stopped: { reason: 'review failed: x' } }),
      job({ stage: 'pr', step: null, prUrl: 'https://github.com/o/r/pull/1' }),
      job({ stage: 'done', step: null, closed: null }),
    ];
    for (const j of jobs) expect(modelTagOf(j, last, MODEL_DEFAULTS)).toMatchObject({ text: 'review · Opus, high', tone: 'muted', next: false });
  });

  it('an app step with no model (open-pr) never replaces the last model run: the store query skips it, and so does modelTagsOf', () => {
    const j = job({ stage: 'pr', step: null });
    const review = run('review', { id: 10, model: 'opus', effort: 'high' });
    const openPr = run('open-pr', { id: 11 });
    expect(modelTagsOf([j], [review, openPr], MODEL_DEFAULTS)['j1']).toMatchObject({ text: 'review · Opus, high', tone: 'muted' });
  });

  it('a Hard job says Hard, running or not; one that is not Hard does not (check 3)', () => {
    const running = job({ hard: true, stage: 'building', step: 'build', running: true });
    expect(modelTagOf(running, live('build', { model: 'opus', effort: 'high' }), MODEL_DEFAULTS)).toMatchObject({ text: 'build · Opus, high', hard: true });
    const idle = job({ hard: true, stage: 'review', step: 'review', waiting: { kind: 'findings-remain', openFindings: 1 } });
    expect(modelTagOf(idle, run('review', { model: 'opus', effort: 'high' }), MODEL_DEFAULTS)?.hard).toBe(true);
    expect(modelTagOf(job({ hard: false }), null, MODEL_DEFAULTS)?.hard).toBe(false);
    expect(modelTagOf(job(), null, MODEL_DEFAULTS)?.hard).toBe(false);
  });

  it("shows the model claude reported when it differs from the one passed, with a tooltip saying both (check 4)", () => {
    const j = job({ stage: 'building', step: 'build', running: true });
    const tag = modelTagOf(j, live('build', { model: 'sonnet', effort: 'high', modelUsed: 'claude-opus-5-5' }), MODEL_DEFAULTS);
    expect(tag).toMatchObject({ text: 'build · claude-opus-5-5, high', title: 'ARIADNE asked for sonnet, high; claude ran claude-opus-5-5' });
  });

  it('the same model under its full name, or none reported, shows the passed one with no tooltip (check 4)', () => {
    const j = job({ stage: 'building', step: 'build', running: true });
    for (const used of ['claude-sonnet-5-5', 'CLAUDE-SONNET-5-5', 'sonnet', null]) {
      expect(modelTagOf(j, live('build', { model: 'sonnet', effort: 'high', modelUsed: used }), MODEL_DEFAULTS)).toMatchObject({ text: 'build · Sonnet, high', title: null });
    }
    // A full model name passed is compared whole, and shown as it is.
    expect(modelTagOf(j, live('build', { model: 'claude-opus-5-5', effort: 'high', modelUsed: 'claude-opus-5-5' }), MODEL_DEFAULTS)).toMatchObject({
      text: 'build · claude-opus-5-5, high',
      title: null,
    });
  });

  it("a job with no run yet shows its next step's model, labelled next (check 5)", () => {
    expect(modelTagOf(job(), null, MODEL_DEFAULTS)).toEqual({ text: 'next · understand · Sonnet, medium', tone: 'muted', next: true, hard: false, title: null });
    // Options' settings when they differ.
    expect(modelTagOf(job(), null, { ...MODEL_DEFAULTS, understand: { model: 'opus', effort: 'low' } })?.text).toBe('next · understand · Opus, low');
    // A planning job's next step is plan-phase.
    expect(modelTagOf(job({ kind: 'plan-phase' }), null, MODEL_DEFAULTS)?.text).toBe('next · plan-phase · Sonnet, medium');
    // A Hard job's next step is still understand's settings, not build's.
    expect(modelTagOf(job({ hard: true }), null, MODEL_DEFAULTS)).toMatchObject({ text: 'next · understand · Sonnet, medium', hard: true, next: true });
    // A queued job already at a step (a resumed one) shows that step.
    expect(modelTagOf(job({ step: 'plan' }), null, MODEL_DEFAULTS)?.text).toBe('next · plan · Opus, high');
  });

  it('a closed or cleared job with no run shows nothing; one that ran still shows its last (check 5)', () => {
    expect(modelTagOf(job({ stage: 'done', closed: { reason: 'cancelled' } }), null, MODEL_DEFAULTS)).toBeNull();
    expect(modelTagOf(job({ stage: 'done', cleared: { at: AT, auto: false } }), null, MODEL_DEFAULTS)).toBeNull();
    expect(modelTagOf(job({ stage: 'done', closed: { reason: 'cancelled' } }), run('build', { model: 'sonnet', effort: 'high' }), MODEL_DEFAULTS)).toMatchObject({
      text: 'build · Sonnet, high',
      tone: 'muted',
    });
  });

  it('modelTagsOf tags every job by id from its latest model run, and an unreadable job never throws', () => {
    const a = job({ id: 'a', stage: 'done' });
    const b = job({ id: 'b' });
    const tags = modelTagsOf(
      [a, b],
      [run('build', { id: 1, jobId: 'a', model: 'sonnet', effort: 'high' }), run('review', { id: 2, jobId: 'a', model: 'opus', effort: 'high' })],
      MODEL_DEFAULTS,
    );
    expect(tags['a']?.text).toBe('review · Opus, high');
    expect(tags['b']?.text).toBe('next · understand · Sonnet, medium');
  });

  it('boardOf puts each job\'s tag on its card, and none without tags (check 7)', () => {
    const j = job({ stage: 'building', step: 'build', running: true });
    const tags = modelTagsOf([j], [live('build', { model: 'sonnet', effort: 'high' })], MODEL_DEFAULTS);
    const cards = (b: ReturnType<typeof boardOf>) => b.columns.flatMap((c) => c.cards);
    expect(cards(boardOf([j], Date.parse(AT), new Set(), [], tags))[0]?.model).toMatchObject({ text: 'build · Sonnet, high', tone: 'live' });
    expect(cards(boardOf([j], Date.parse(AT)))[0]?.model).toBeNull();
  });
});

describe("a run's own cost", () => {
  it("takes a resumed run's share out of the session's running total that claude reports", () => {
    const own = ownCostsOf([
      { id: 1, sessionId: 'A', costUsd: 1.2 },
      { id: 2, sessionId: 'A', costUsd: 2.0 },
      { id: 3, sessionId: 'B', costUsd: 6.5 },
      { id: 4, sessionId: 'B', costUsd: null },
      { id: 5, sessionId: 'B', costUsd: 8.0 },
    ]);
    expect([...own.entries()].map(([id, c]) => [id, c === null ? null : Math.round(c * 100) / 100])).toEqual([
      [1, 1.2],
      [2, 0.8],
      [3, 6.5],
      [4, null],
      [5, 1.5],
    ]);
  });

  it("is what a step's cost on the job screen sums: plan resuming understand's session isn't charged understand's", () => {
    const steps = stepsOf(job({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }), [
      run('understand', { id: 1, sessionId: 'A', costUsd: 1.2 }),
      run('plan', { id: 2, sessionId: 'A', costUsd: 2.0 }),
    ]);
    expect(steps.find((s) => s.step === 'plan')?.costUsd).toBeCloseTo(0.8);
  });
});

describe('an Answer, a Hand off and the size card on the board (checks 1, 5, 8, 11)', () => {
  const answered = job({ stage: 'done', outcome: { kind: 'answer', at: AT, summary: '42 members are on the old plan' } });
  const handedOff = job({ stage: 'done', outcome: { kind: 'handoff', at: AT, summary: 'Over the size limit after build: 9 files (limit 5)', limit: '9 files (limit 5)', branch: { name: 'work-loop/j1', sha: 'abcdef0123456' } } });
  const merged = job({ stage: 'done' });
  const cancelled = job({ stage: 'done', closed: { reason: 'Nick cancelled it' } });

  it('shows Answered, never "Ended" or a bare "not a code job"', () => {
    expect(nowLine(answered)).toBe('Answered: 42 members are on the old plan');
    expect(boardOf([answered], Date.parse(AT)).columns.find((c) => c.stage === 'done')?.cards[0]?.now).toBe('Answered: 42 members are on the old plan');
  });

  it('a handed-off card is its own state, distinct from done (merged) and from ended (cancelled)', () => {
    expect(cardState(handedOff)).toBe('handed-off');
    expect(cardState(merged)).toBe('done');
    expect(cardState(cancelled)).toBe('idle');
    expect(new Set([cardState(handedOff), cardState(merged), cardState(cancelled)]).size).toBe(3);
    expect(nowLine(handedOff)).toBe('Handed off: Over the size limit after build: 9 files (limit 5)');
    expect(boardOf([handedOff], Date.parse(AT)).columns.find((c) => c.stage === 'done')?.cards[0]?.state).toBe('handed-off');
  });

  it('the job screen says where the work is', () => {
    expect(outcomeLine(handedOff)).toBe('Handed off to proper dev: Over the size limit after build: 9 files (limit 5). The work is on work-loop/j1 at abcdef0.');
    expect(outcomeLine(answered)).toBe('Answered: 42 members are on the old plan');
    expect(outcomeLine(merged)).toBeNull();
  });

  it('the plan card shows the outcome and the plan`s file count against the limit', () => {
    const planning = job({
      stage: 'plan',
      step: 'plan',
      waiting: { kind: 'approve-plan' },
      triage: { outcome: 'change', why: 'a one-line fix' },
      planSize: { measure: { files: 3, lines: 120, estimated: true, neverSmall: [], otherRepos: [] }, limits: { files: 5, lines: 200 } },
    });
    expect(planCardLines(planning)).toEqual(['Outcome: small change. a one-line fix', 'Plan touches 3 files (limit 5) · 120 lines estimated (limit 200)']);
    expect(planCardLines(job({ triage: { outcome: 'handoff', why: 'two repos' } }))).toEqual(['Outcome: hand off. two repos']);
  });

  it('a size card waits on Nick through waitsOnYou, with its own label, and the card says so', () => {
    const tripped = job({
      stage: 'building',
      step: 'build',
      waiting: { kind: 'size-limit', after: 'build', breaches: [{ limit: 'files', measure: 9, max: 5, paths: [] }] },
    });
    expect(waitsOnYou(tripped)).toBe(true);
    expect(waitItems(tripped).map((i) => i.kind)).toEqual(['size-limit']);
    expect(waitLabel(waitItems(tripped)[0] as StripItem)).toBe('Waiting on you: too big for ARIADNE?');
    expect(cardState(tripped)).toBe('waiting');
    expect(boardOf([tripped], Date.parse(AT)).waitingOnYou).toBe(1);
  });

  it('is one card with one label at understand, plan, build and fix', () => {
    const at = ['understand', 'plan', 'build', 'fix'] as const;
    const labels = at.map((after) => waitLabel(waitItems(job({ stage: 'building', waiting: { kind: 'size-limit', after, breaches: [], reason: { summary: 's', limit: 'l' } } }))[0] as StripItem));
    expect(new Set(labels)).toEqual(new Set(['Waiting on you: too big for ARIADNE?']));
  });

  it('sizeCardOf says why with the limit and measure, and what is already done', () => {
    const breach = [{ limit: 'files' as const, measure: 18, max: 5, paths: [] }];
    const built = job({ id: 'job-9', stage: 'building', step: 'build', visibleChange: true });
    const card = sizeCardOf(built, { kind: 'size-limit', after: 'build', breaches: breach });
    expect(card.heading).toBe('Too big for ARIADNE?');
    expect(card.why).toEqual(['18 files (limit 5)']);
    expect(card.basis).toContain('real diff');
    expect(card.done).toEqual(['Understand ran: brief.md and done-when.md are written', 'The plan is written (plan.md)', 'The work is on work-loop/job-9']);
    const planned = sizeCardOf(job({ stage: 'plan', step: 'plan', visibleChange: true }), { kind: 'size-limit', after: 'plan', breaches: breach, estimated: true });
    expect(planned.basis).toContain('file list');
    expect(planned.done.join(' ')).not.toContain('work-loop/');
  });

  it('sizeCardOf at understand gives the agent own reason and its notes, and an investigation says so', () => {
    const wait = { kind: 'size-limit' as const, after: 'understand' as const, breaches: [], reason: { summary: 'A new billing module', limit: 'more than one repo' } };
    const card = sizeCardOf(job({ stage: 'understanding', step: 'understand' }), wait);
    expect(card.why).toEqual(['The agent judged it too big: more than one repo', 'A new billing module']);
    expect(card.done).toEqual(['Understand ran: its notes are in handoff.md']);
    expect(card.basis).toContain("agent's own reading");
    expect(sizeCardOf(job({ kind: 'investigate', stage: 'understanding', step: 'understand' }), wait).done).toEqual(['The investigation ran: its notes are in handoff.md']);
  });

  it('records the Carry on at understand with its reason, who and when', () => {
    const carried = job({ sizeOverrides: [{ at: AT, by: 'Nick Ward', after: 'understand', breaches: [], reason: { summary: 's', limit: 'more than one repo' } }] });
    expect(overrideLines(carried)[0]).toMatch(/^Carried on past the agent judged it too big: more than one repo: Nick Ward, \d+ Dec \d\d:\d\d$/);
  });

  it('records each Carry on anyway for the job screen', () => {
    const carried = job({ sizeOverrides: [{ at: AT, by: 'Nick Ward', after: 'build', breaches: [{ limit: 'files', measure: 9, max: 5, paths: [] }] }] });
    expect(overrideLines(carried)[0]).toMatch(/^Carried on past 9 files \(limit 5\): Nick Ward, \d+ Dec \d\d:\d\d$/);
  });

  it('a handed-off job is neither running nor stopped in the banner', () => {
    expect(healthOf([handedOff], {}, Date.parse(AT)).light).toBe('grey');
  });
});
