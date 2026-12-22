// Agent runs to NOVA (AG1): each ended step run is queued as one small `agent-run` event through C5's queue. A fake NOVA
// (a real http server on 127.0.0.1), a fake vault, a real Store and Runner for the run a quit cut off. Never the real NOVA.

import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import type { Interval } from '../../src/core/time.js';
import { QUEUE_FILE, agentViewFor } from '../../src/runner/novasync.js';
import { type RepoSource, reposJson } from '../../src/runner/ports.js';
import { Runner } from '../../src/runner/runner.js';
import { type StepRun, Store } from '../../src/store/store.js';
import { type NovaWorldOptions, filesUnder, novaWorld } from '../helpers/fake-nova.js';

vi.setConfig({ testTimeout: 30_000 });

const TOKEN = 'tok-9f3a7c21-first-sign-in';
const day = (hm: string): string => `2026-12-19T${hm}:00.000Z`;
const REPO = 'C:/r/work';
const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `Request of ${id}: fix the secret login thing`, kind: 'build', repoPath: REPO, baseBranch: 'main' }, day('09:00')),
  title: `Title of ${id}`,
  ticketKey: 'ND-77',
  stage: 'building',
  ...over,
});

const run = (jobId: string, id: number, startedAt: string, endedAt: string | null, outcome: string | null = 'finished', over: Partial<StepRun> = {}): StepRun => ({
  id,
  jobId,
  step: 'build',
  sessionId: `s${id}`,
  pid: null,
  startedAt,
  endedAt,
  apiKeySource: null,
  outcome,
  durationMs: 1000,
  numTurns: 2,
  costUsd: 0.25,
  claudePath: null,
  claudeVersion: null,
  model: 'sonnet',
  effort: 'high',
  modelUsed: null,
  inputTokens: 120,
  outputTokens: 60,
  ...over,
});

const machine = (jobId: string, runId: number, start: string, end: string): Interval => ({
  jobId,
  step: 'build',
  stage: 'building',
  clock: 'machine',
  start,
  end,
  kind: null,
  ref: String(runId),
});

type World = Awaited<ReturnType<typeof novaWorld>>;
let w: World;
let scratch: string;
const open = async (opts: NovaWorldOptions = {}): Promise<World> => {
  w = await novaWorld(opts);
  return w;
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'work-loop-agents-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.cleanup();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The jobs' runs and intervals as the test holds them; `agentOf` reads them as main.ts does (repos.json decides work or not). */
function world(repos: Pick<RepoSource, 'list' | 'config'> = { list: () => [{ name: 'work', path: REPO }], config: () => ({}) }) {
  const runs: StepRun[] = [];
  const intervals: Interval[] = [];
  const agentOf = (j: Job) => agentViewFor(j, repos, (id) => intervals.filter((i) => i.jobId === id));
  const report = (j: Job | Job[]): void => w.sync.report(Array.isArray(j) ? j : [j], (id) => runs.filter((r) => r.jobId === id), agentOf);
  /** A run that ended, with its machine interval, as the runner leaves them. */
  const ended = (jobId: string, id: number, start: string, end: string, outcome = 'finished'): void => {
    runs.push(run(jobId, id, start, end, outcome));
    intervals.push(machine(jobId, id, start, end));
  };
  return { runs, intervals, agentOf, report, ended };
}

type Sent = { id: string; kind: string; [k: string]: unknown };
const agentEvents = (events: Sent[] | undefined): Sent[] => (events ?? []).filter((e) => e.kind === 'agent-run');
const queueOf = (dir: string): { address: string | null; events: { id: string; kind: string }[]; reported: Record<string, { agentRuns?: number[] }> } =>
  JSON.parse(readFileSync(join(dir, QUEUE_FILE), 'utf8')) as ReturnType<typeof queueOf>;

describe('a finished step sends one run (check 1)', () => {
  it('exactly kind, id, runId, jobId, step, model, effort, start and end: no cost, tokens, title, ticket, prompt or files', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 7, day('10:00'), day('10:20'));
    t.report(job('j1'));
    await w.sync.flush();

    const got = agentEvents(w.nova.received);
    expect(got).toHaveLength(1);
    const [e] = got;
    expect(Object.keys(e ?? {})).toEqual(['kind', 'id', 'runId', 'jobId', 'step', 'model', 'effort', 'start', 'end']);
    expect(e).toEqual({
      kind: 'agent-run',
      id: `j1:7:${day('10:00')}`,
      runId: `j1:7:${day('10:00')}`,
      jobId: 'j1',
      step: 'build',
      model: 'sonnet',
      effort: 'high',
      start: day('10:00'),
      end: day('10:20'),
    });
    const text = JSON.stringify(e);
    for (const word of ['Request of', 'secret login', 'Title of', 'ND-77', '0.25', 'cost', 'Tokens', 'C:/r/work', 'work-loop']) expect(text).not.toContain(word);
    // It is one call among the others the queue sent, with the bearer and the copy id.
    const call = w.nova.of('/api/dev-jobs/events').find((c) => (c.body.events ?? []).some((x) => x.kind === 'agent-run'));
    expect(call?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call?.body.copyId).toBe('laptop-1');
  });

  it('a run that is still going sends nothing; it sends once it ends', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    t.runs.push(run('j1', 7, day('10:00'), null, null));
    t.report(job('j1', { running: true, step: 'build' }));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toEqual([]);
    t.runs[0] = run('j1', 7, day('10:00'), day('10:20'));
    t.intervals.push(machine('j1', 7, day('10:00'), day('10:20')));
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toHaveLength(1);
  });

  it('a run that ended before the job was first seen is not sent (the same first-sight rule as usage)', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.ended('j1', 7, day('10:00'), day('10:20'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toEqual([]);
  });
});

describe('the run id is stable: never counted twice (check 2)', () => {
  it('reported again, and by a new NovaSync over the same queue file after a restart, it is sent once', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 7, day('10:00'), day('10:20'));
    t.report(job('j1'));
    t.report(job('j1'));
    await w.sync.flush();

    const restarted = w.restart();
    w.sync.stop();
    restarted.report([job('j1')], (id) => t.runs.filter((r) => r.jobId === id), t.agentOf);
    restarted.report([job('j1')], (id) => t.runs.filter((r) => r.jobId === id), t.agentOf);
    await restarted.flush();
    restarted.stop();

    const got = agentEvents(w.nova.received);
    expect(got).toHaveLength(1);
    expect(got[0]?.runId).toBe(`j1:7:${day('10:00')}`);
    expect(queueOf(w.dir).reported['j1']?.agentRuns).toEqual([7]);
  });

  it('a replay of the same queued event (NOVA down at the first try) carries the same run id', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    await w.nova.stop();
    t.ended('j1', 7, day('10:00'), day('10:20'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(queueOf(w.dir).events.filter((e) => e.kind === 'agent-run').map((e) => e.id)).toEqual([`j1:7:${day('10:00')}`]);
    await w.nova.start();
    await w.sync.flush();
    expect(agentEvents(w.nova.received).map((e) => e.runId)).toEqual([`j1:7:${day('10:00')}`]);
    // And the same run, reported once more after it got through, is not queued again.
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toHaveLength(1);
  });
});

describe('a stopped, failed or cancelled step still sends what it ran (check 3)', () => {
  it('each sends one event with its own interval', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 1, day('10:00'), day('10:05'), 'stopped');
    t.ended('j1', 2, day('10:10'), day('10:25'), 'failed');
    t.ended('j1', 3, day('10:30'), day('10:31'), 'cancelled');
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received).map((e) => [e.runId, e.start, e.end])).toEqual([
      [`j1:1:${day('10:00')}`, day('10:00'), day('10:05')],
      [`j1:2:${day('10:10')}`, day('10:10'), day('10:25')],
      [`j1:3:${day('10:30')}`, day('10:30'), day('10:31')],
    ]);
  });
});

describe('a session cut off by a quit (check 4)', () => {
  it('is sent at the next start, ended where ARIADNE last saw it working, never when it restarted', async () => {
    await open();
    await w.signInWith(TOKEN);
    const dataDir = join(scratch, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'repos.json'), JSON.stringify({ [REPO]: { name: 'work' } }));
    const store = new Store(join(scratch, 'jobs.sqlite'));
    // The run started at 22:00 and the app quit with it going; the last heartbeat was 23:10.
    const runId = store.startRun('j1', 'build', 'S', '2026-12-18T22:00:00.000Z');
    store.setHeartbeat('2026-12-18T23:10:00.000Z');
    const j = job('j1', { running: true, step: 'build' });
    const sendAll = (): void => w.sync.report([j], (id) => store.runsFor(id), (x) => agentViewFor(x, reposJson(dataDir), (id) => store.intervalsFor(id)));

    // The app had seen the job before the quit: the run was going.
    sendAll();
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toEqual([]);

    // Next morning the app starts and the runner ends the run it left behind.
    const restartAt = Date.parse('2026-12-19T06:30:00.000Z');
    const runner = new Runner({
      store,
      dataDir,
      claude: { file: process.execPath, args: [FAKE] },
      hookScript: HOOK,
      safeRemove: SAFE_REMOVE,
      approvalTimeoutMs: 60_000,
      now: () => new Date(restartAt).toISOString(),
      env: { ...process.env, FAKE_STATE: join(scratch, 'fake'), FAKE_SCRIPT: '{}' },
    });
    try {
      await runner.start();
      expect(store.runOf(runId)?.outcome).toBe('interrupted');
      expect(store.runOf(runId)?.endedAt).toBe('2026-12-19T06:30:00.000Z');
      sendAll();
      await w.sync.flush();
    } finally {
      runner.stop();
      store.close();
    }
    const got = agentEvents(w.nova.received);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ jobId: 'j1', start: '2026-12-18T22:00:00.000Z', end: '2026-12-18T23:10:00.000Z' });
    // Never later than the last time it was seen working.
    expect(Date.parse(String(got[0]?.end))).toBeLessThanOrEqual(Date.parse('2026-12-18T23:10:00.000Z'));
  });
});

describe('NOVA down (check 5)', () => {
  it('events stay queued in order, and arrive in that order once NOVA is back, none lost or doubled', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    await w.nova.stop();
    t.ended('j1', 1, day('10:00'), day('10:05'));
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 2, day('10:10'), day('10:15'));
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 3, day('10:20'), day('10:25'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(queueOf(w.dir).events.filter((e) => e.kind === 'agent-run').map((e) => e.id)).toEqual([`j1:1:${day('10:00')}`, `j1:2:${day('10:10')}`, `j1:3:${day('10:20')}`]);
    expect(agentEvents(w.nova.received)).toEqual([]);

    await w.nova.start();
    await w.sync.flush();
    expect(agentEvents(w.nova.received).map((e) => e.runId)).toEqual([`j1:1:${day('10:00')}`, `j1:2:${day('10:10')}`, `j1:3:${day('10:20')}`]);
    expect(queueOf(w.dir).events).toEqual([]);
  });

  it('a non-2xx answer keeps them too, and a later 2xx sends each once', async () => {
    await open();
    await w.signInWith(TOKEN);
    const t = world();
    t.report(job('j1'));
    await w.sync.flush();
    w.nova.answers['/api/dev-jobs/events'] = { status: 503 };
    t.ended('j1', 1, day('10:00'), day('10:05'));
    t.ended('j1', 2, day('10:10'), day('10:15'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(queueOf(w.dir).events.filter((e) => e.kind === 'agent-run')).toHaveLength(2);
    delete w.nova.answers['/api/dev-jobs/events'];
    await w.sync.flush();
    // The fake records the refused call too: the call NOVA accepted (the last) carries each run once, in order.
    const accepted = w.nova.of('/api/dev-jobs/events').at(-1);
    expect(agentEvents(accepted?.body.events).map((e) => e.runId)).toEqual([`j1:1:${day('10:00')}`, `j1:2:${day('10:10')}`]);
    expect(queueOf(w.dir).events).toEqual([]);
  });
});

describe('no address set (check 6)', () => {
  it('queues nothing, sends nothing and writes nothing for agent runs', async () => {
    await open({ address: null });
    const t = world();
    t.report(job('j1'));
    t.ended('j1', 1, day('10:00'), day('10:05'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(w.nova.calls).toEqual([]);
    expect(w.fetched).toEqual([]);
    expect(existsSync(join(w.dir, QUEUE_FILE))).toBe(false);
    expect(filesUnder(w.dir)).toEqual([]);
  });
});

describe('only work repos are ever sent (check 7)', () => {
  const reposFile = (entries: Record<string, unknown>): ReturnType<typeof reposJson> => {
    const dir = join(scratch, 'repos');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'repos.json'), JSON.stringify(entries));
    return reposJson(dir);
  };

  it('a repo repos.json marks personal (guardrails off) sends nothing, nor does a job with no repo; a business one does', async () => {
    await open();
    await w.signInWith(TOKEN);
    const personal = join(scratch, 'neuro');
    const business = join(scratch, 'ariadne');
    const t = world(reposFile({ [personal]: { name: 'neuro', protectTrunk: false, askOnStartup: false }, [business]: { name: 'ariadne' } }));
    const jobs = [job('p1', { repoPath: personal }), job('w1', { repoPath: business }), job('n1', { repoPath: '' })];
    t.report(jobs);
    await w.sync.flush();
    for (const id of ['p1', 'w1', 'n1']) t.ended(id, id === 'p1' ? 1 : id === 'w1' ? 2 : 3, day('10:00'), day('10:05'));
    t.report(jobs);
    await w.sync.flush();
    expect(agentEvents(w.nova.received).map((e) => e.jobId)).toEqual(['w1']);
    const text = readFileSync(join(w.dir, QUEUE_FILE), 'utf8');
    expect(text).not.toContain(`p1:1:`);
    expect(text).not.toContain(`n1:3:`);
  });

  it('a repo with only one guardrail off is still personal only when the trunk guardrail is off: a missing field counts as business', () => {
    const repos = reposFile({ [join(scratch, 'a')]: { name: 'a', askOnStartup: false }, [join(scratch, 'b')]: { name: 'b', protectTrunk: false } });
    expect(agentViewFor(job('x', { repoPath: join(scratch, 'a') }), repos, () => [])?.work).toBe(true);
    expect(agentViewFor(job('x', { repoPath: join(scratch, 'b') }), repos, () => [])?.work).toBe(false);
  });

  it('a repos.json that does not read gives no view: nothing is sent and nothing is decided, so the run goes once it reads', async () => {
    await open();
    await w.signInWith(TOKEN);
    const dir = join(scratch, 'broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'repos.json'), '{ not json');
    const t = world(reposJson(dir));
    t.report(job('j1'));
    await w.sync.flush();
    t.ended('j1', 1, day('10:00'), day('10:05'));
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toEqual([]);
    expect(queueOf(w.dir).reported['j1']?.agentRuns).toEqual([]);

    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ [REPO]: { name: 'work' } }));
    t.report(job('j1'));
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toHaveLength(1);
  });

  it('with no agentOf given, report makes no agent event at all', async () => {
    await open();
    await w.signInWith(TOKEN);
    const runs = [run('j1', 1, day('10:00'), day('10:05'))];
    w.sync.report([job('j1')], () => []);
    w.sync.report([job('j1')], () => runs);
    await w.sync.flush();
    expect(agentEvents(w.nova.received)).toEqual([]);
  });
});

describe('a queue file saved before agent events (check 8)', () => {
  it('still loads: runs already reported are not sent as agents, a newer one is', async () => {
    await open();
    await w.signInWith(TOKEN);
    const old = { address: w.nova.address, events: [], reported: { j1: { stage: 'building', question: null, runs: [1] } } };
    writeFileSync(join(w.dir, QUEUE_FILE), JSON.stringify(old));
    // The sync under test reads the file afresh.
    const fresh = w.restart();
    w.sync.stop();
    const t = world();
    t.ended('j1', 1, day('09:00'), day('09:10'));
    t.ended('j1', 2, day('10:00'), day('10:10'));
    fresh.report([job('j1')], (id) => t.runs.filter((r) => r.jobId === id), t.agentOf);
    await fresh.flush();
    fresh.stop();
    expect(agentEvents(w.nova.received).map((e) => e.runId)).toEqual([`j1:2:${day('10:00')}`]);
  });
});
