// Reporting to NOVA: sending, queueing while NOVA is down or slow, replaying in order, and off with no address. A fake NOVA
// (a real http server on 127.0.0.1) and a fake vault; never the real NOVA or the real safeStorage.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { QUEUE_FILE } from '../../src/runner/novasync.js';
import type { StepRun } from '../../src/store/store.js';
import { type NovaWorldOptions, filesUnder, novaWorld } from '../helpers/fake-nova.js';

vi.setConfig({ testTimeout: 20_000 });

const TOKEN = 'tok-9f3a7c21-first-sign-in';
const T = '2026-12-19T10:00:00.000Z';

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/demo', baseBranch: 'main' }, T),
  title: `Title of ${id}`,
  ...over,
});

const run = (jobId: string, id: number, over: Partial<StepRun> = {}): StepRun => ({
  id,
  jobId,
  step: 'build',
  sessionId: `s${id}`,
  pid: null,
  startedAt: T,
  endedAt: T,
  apiKeySource: null,
  outcome: 'finished',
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

type World = Awaited<ReturnType<typeof novaWorld>>;
let w: World;
const open = async (opts: NovaWorldOptions = {}): Promise<World> => {
  w = await novaWorld(opts);
  return w;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.cleanup();
});

const queueOf = (dir: string): { address: string | null; events: { id: string; kind: string }[]; reported: Record<string, unknown> } =>
  JSON.parse(readFileSync(join(dir, QUEUE_FILE), 'utf8')) as ReturnType<typeof queueOf>;

describe('sending (check 1)', () => {
  beforeEach(async () => {
    await open();
    expect(await w.signInWith(TOKEN)).toBeNull();
  });

  it('a stage change, a question and a finished run each reach /api/dev-jobs/events with the bearer and the copy id', async () => {
    const runs: StepRun[] = [];
    const jobs = (j: Job): void => {
      w.sync.report([j], () => runs);
    };
    jobs(job('j1', { stage: 'building', ticketKey: 'ND-7' }));
    await w.sync.flush();
    expect(w.nova.received?.map((e) => e.kind)).toEqual(['stage']);

    jobs(job('j1', { stage: 'review', ticketKey: 'ND-7' }));
    await w.sync.flush();
    jobs(job('j1', { stage: 'review', ticketKey: 'ND-7', waiting: { kind: 'question', text: 'Which file?' } }));
    await w.sync.flush();
    runs.push(run('j1', 1));
    jobs(job('j1', { stage: 'review', ticketKey: 'ND-7', waiting: { kind: 'question', text: 'Which file?' } }));
    await w.sync.flush();

    const got = w.nova.received ?? [];
    expect(got.map((e) => e.kind)).toEqual(['stage', 'stage', 'question', 'usage']);
    expect(got[0]).toMatchObject({ jobId: 'j1', ticketKey: 'ND-7', title: 'Title of j1', stage: 'building' });
    expect(got[1]).toMatchObject({ stage: 'review' });
    expect(got[2]).toMatchObject({ text: 'Which file?' });
    expect(got[3]).toMatchObject({ step: 'build', model: 'sonnet', costUsd: 0.25, inputTokens: 120, outputTokens: 60 });
    for (const call of w.nova.of('/api/dev-jobs/events')) {
      expect(call.method).toBe('POST');
      expect(call.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.body.copyId).toBe('laptop-1');
    }
    expect(queueOf(w.dir).events).toEqual([]);
  });

  it('report returns at once and sends nothing on its own thread of work: the caller never waits for NOVA', async () => {
    w.nova.answers['/api/dev-jobs/events'] = 'hang';
    const started = Date.now();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('never per tool call (check 2)', () => {
  it('the same job fifty times, running, with approvals or activity, sends one event and makes no further call', async () => {
    await open();
    await w.signInWith(TOKEN);
    for (let i = 0; i < 50; i++) {
      const j = job('j1', { stage: 'building', running: i % 2 === 0, step: 'build', approvals: i % 5 === 0 ? [{ id: `a${i}`, tool: 'Bash', summary: 'npm install' }] : [] });
      w.sync.report([j], () => [run('j1', 1, { endedAt: null })]);
      await w.sync.flush();
    }
    expect(w.nova.received).toHaveLength(1);
    expect(w.nova.of('/api/dev-jobs/events')).toHaveLength(1);
  });
});

describe('NOVA down or slow (check 3)', () => {
  it('while NOVA refuses connections, events are written to nova-queue.json, report returns promptly, and nothing is lost or reordered', async () => {
    await open();
    await w.signInWith(TOKEN);
    await w.nova.stop();
    const started = Date.now();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    w.sync.report([job('j1', { stage: 'review' }), job('j2', { stage: 'plan' })], () => []);
    expect(Date.now() - started).toBeLessThan(500);
    await w.sync.flush();
    const queued = queueOf(w.dir).events;
    expect(queued).toHaveLength(3);
    expect(w.sync.state()).toMatchObject({ status: 'unreached', queued: 3, signedIn: true });
    expect(w.sync.state().why).toMatch(/couldn't reach NOVA/);
  });

  it('while NOVA is slower than the call timeout, the same: the events are kept', async () => {
    await open({ callTimeoutMs: 150 });
    await w.signInWith(TOKEN);
    w.nova.answers['/api/dev-jobs/events'] = 'hang';
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(queueOf(w.dir).events).toHaveLength(1);
    expect(w.sync.state()).toMatchObject({ status: 'unreached', queued: 1 });
    expect(w.sync.state().why).toMatch(/took longer than/);
  });

  it('a 5xx keeps the events too', async () => {
    await open();
    await w.signInWith(TOKEN);
    w.nova.answers['/api/dev-jobs/events'] = { status: 503 };
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(queueOf(w.dir).events).toHaveLength(1);
    expect(w.sync.state()).toMatchObject({ status: 'unreached', queued: 1 });
  });
});

describe('replaying in order (check 4)', () => {
  it('when NOVA comes back the queued events arrive in their original order, each once, and the queue is empty', async () => {
    await open();
    await w.signInWith(TOKEN);
    await w.nova.stop();
    const stages = ['queued', 'understanding', 'plan', 'building', 'review', 'pr'] as const;
    for (const stage of stages) w.sync.report([job('j1', { stage })], () => []);
    await w.sync.flush();
    const order = queueOf(w.dir).events.map((e) => e.id);
    expect(order).toHaveLength(stages.length);

    await w.nova.start();
    await w.sync.flush();
    expect(w.nova.received?.map((e) => e.id)).toEqual(order);
    expect(queueOf(w.dir).events).toEqual([]);
    expect(w.sync.state()).toMatchObject({ status: 'ok', queued: 0 });
    await w.sync.flush();
    expect(w.nova.received).toHaveLength(stages.length);
  });

  it('a failure part way leaves the events not yet acknowledged queued, in order', async () => {
    await open({ batchMax: 2 });
    await w.signInWith(TOKEN);
    await w.nova.stop();
    for (const stage of ['queued', 'understanding', 'plan', 'building', 'review'] as const) w.sync.report([job('j1', { stage })], () => []);
    await w.sync.flush();
    const order = queueOf(w.dir).events.map((e) => e.id);
    expect(order).toHaveLength(5);

    await w.nova.start();
    let calls = 0;
    w.nova.answers['/api/dev-jobs/events'] = () => (++calls === 1 ? { status: 200, body: { ok: true } } : { status: 500 });
    await w.sync.flush();
    // The first batch (2) got through; the second was refused, so it and the rest stay, in order.
    expect(queueOf(w.dir).events.map((e) => e.id)).toEqual(order.slice(2));
    expect(w.sync.state()).toMatchObject({ status: 'unreached', queued: 3 });

    delete w.nova.answers['/api/dev-jobs/events'];
    await w.sync.flush();
    expect(queueOf(w.dir).events).toEqual([]);
    // Events 3 and 4 were sent once to the fake that said 500 and are sent again; the ones before the failure are never repeated.
    const ids = (w.nova.received ?? []).map((e) => e.id);
    expect(ids.slice(0, 2)).toEqual(order.slice(0, 2));
    expect(ids.slice(-3)).toEqual(order.slice(2));
    expect(ids.filter((id) => id === order[0])).toHaveLength(1);
  });

  it('events queued while a send is in flight go out behind it, in order', async () => {
    await open({ batchMax: 1 });
    await w.signInWith(TOKEN);
    w.sync.report([job('j1', { stage: 'queued' })], () => []);
    const sending = w.sync.flush();
    w.sync.report([job('j1', { stage: 'plan' })], () => []);
    await sending;
    await w.sync.flush();
    expect((w.nova.received ?? []).map((e) => e.kind === 'stage' && e.stage)).toEqual(['queued', 'plan']);
  });

  it('a restart keeps the queue and what was reported: nothing is sent again, nothing is lost', async () => {
    await open();
    await w.signInWith(TOKEN);
    await w.nova.stop();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    w.sync.stop();

    await w.nova.start();
    const again = w.restart();
    // The same job as before the restart adds nothing; the one event that was waiting is sent.
    again.report([job('j1', { stage: 'building' })], () => []);
    await again.flush();
    expect(w.nova.received).toHaveLength(1);
    expect(queueOf(w.dir).events).toEqual([]);
    again.stop();
  });

  it('a queue file that is not a queue is put aside, not written over', async () => {
    await open();
    await w.signInWith(TOKEN);
    w.sync.stop();
    writeFileSync(join(w.dir, QUEUE_FILE), 'half a file {');
    const again = w.restart();
    await w.nova.stop();
    again.report([job('j1', { stage: 'building' })], () => []);
    expect(readdirSync(w.dir).filter((f) => f.startsWith('nova-queue.unreadable-'))).toHaveLength(1);
    expect(readFileSync(join(w.dir, readdirSync(w.dir).find((f) => f.startsWith('nova-queue.unreadable-')) ?? ''), 'utf8')).toBe('half a file {');
    await again.flush();
    expect(queueOf(w.dir).events).toHaveLength(1);
    again.stop();
  });
});

describe('with no address, sync is off (check 5)', () => {
  it('nothing is queued, no request is made, no queue file is written and no banner shows', async () => {
    await open({ address: null });
    const spy = vi.spyOn(globalThis, 'fetch');
    w.sync.report([job('j1', { stage: 'building', waiting: { kind: 'question', text: 'Why?' } })], () => [run('j1', 1)]);
    await w.sync.flush();
    expect(spy).not.toHaveBeenCalled();
    expect(w.fetched).toEqual([]);
    expect(w.nova.calls).toEqual([]);
    expect(existsSync(join(w.dir, QUEUE_FILE))).toBe(false);
    expect(filesUnder(w.dir)).toEqual([]);
    expect(w.sync.state()).toEqual({ status: 'off', why: null, queued: 0, signedIn: false });
  });

  it('signing in is refused with no address, and nothing is written', async () => {
    await open({ address: null });
    expect(await w.signInWith(TOKEN)).toMatch(/address/i);
    expect(w.opened).toEqual([]);
    expect(filesUnder(w.dir)).toEqual([]);
  });

  it('setting an address later starts sync from then on: the board is filled with where each live job is now', async () => {
    await open({ address: null });
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    expect(w.nova.calls).toEqual([]);

    w.state.address = w.nova.address;
    expect(await w.signInWith(TOKEN)).toBeNull();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect((w.nova.received ?? []).map((e) => e.kind === 'stage' && e.stage)).toEqual(['building']);
  });

  it('turning it off again stops sending: events are neither queued nor sent', async () => {
    await open();
    await w.signInWith(TOKEN);
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    const before = w.nova.calls.length;
    w.state.address = null;
    w.sync.report([job('j1', { stage: 'review' })], () => []);
    await w.sync.flush();
    expect(w.nova.calls).toHaveLength(before);
    expect(queueOf(w.dir).events).toEqual([]);
    expect(w.sync.state().status).toBe('off');
  });
});
