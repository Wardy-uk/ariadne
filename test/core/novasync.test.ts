// What ARIADNE tells NOVA, and the small rules around it (src/core/novasync.ts): pure, no network.

import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import type { Interval } from '../../src/core/time.js';
import {
  type AgentView,
  type NovaEvent,
  type NovaState,
  type Reported,
  addressOf,
  ack,
  emptyQueue,
  enqueue,
  eventsOf,
  isLoopbackReturn,
  isTokenShaped,
  nextBatch,
  novaBannerOf,
  novaStatusLine,
  parseQueue,
  sameOrigin,
  signInUrl,
} from '../../src/core/novasync.js';
import type { StepRun } from '../../src/store/store.js';

const T1 = '2026-12-19T10:00:00.000Z';
const T2 = '2026-12-19T10:05:00.000Z';

const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'j1', request: 'Fix the login page', kind: 'build', repoPath: 'C:/r/demo', baseBranch: 'main' }, T1),
  title: 'ND-1 · Fix login',
  ticketKey: 'ND-1',
  ...over,
});

const run = (id: number, over: Partial<StepRun> = {}): StepRun => ({
  id,
  jobId: 'j1',
  step: 'build',
  sessionId: `s${id}`,
  pid: null,
  startedAt: T1,
  endedAt: T2,
  apiKeySource: null,
  outcome: 'finished',
  durationMs: 1000,
  numTurns: 3,
  costUsd: 0.5,
  claudePath: null,
  claudeVersion: null,
  model: 'sonnet',
  effort: 'high',
  modelUsed: null,
  inputTokens: 100,
  outputTokens: 50,
  ...over,
});

const seen = (j: Job, runs: StepRun[] = []): Reported => {
  const first = eventsOf(j, runs, undefined, T1);
  if (first.next === null) throw new Error('not tracked');
  return first.next;
};

describe('eventsOf', () => {
  it('first sight of a live job: one stage event for where it is now, nothing for runs that already ended', () => {
    const { events, next } = eventsOf(job({ stage: 'building' }), [run(1)], undefined, T1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'stage', jobId: 'j1', ticketKey: 'ND-1', title: 'ND-1 · Fix login', stage: 'building', at: T1 });
    expect(next).toEqual({ stage: 'building', question: null, runs: [1] });
  });

  it('a stage change is one stage event, and the same stage again is none', () => {
    const before = seen(job({ stage: 'building' }));
    const moved = eventsOf(job({ stage: 'review' }), [], before, T2);
    expect(moved.events.map((e) => e.kind === 'stage' && e.stage)).toEqual(['review']);
    expect(eventsOf(job({ stage: 'review' }), [], moved.next ?? undefined, T2).events).toEqual([]);
  });

  it('a new question wait is one question event; it is not repeated while it waits, and asked again once cleared', () => {
    const before = seen(job({ stage: 'building' }));
    const asking = job({ stage: 'building', waiting: { kind: 'question', text: 'Which file?' } });
    const first = eventsOf(asking, [], before, T2);
    expect(first.events).toEqual([expect.objectContaining({ kind: 'question', jobId: 'j1', text: 'Which file?' })]);
    const again = eventsOf(asking, [], first.next ?? undefined, T2);
    expect(again.events).toEqual([]);
    const cleared = eventsOf(job({ stage: 'building' }), [], again.next ?? undefined, T2);
    expect(cleared.events).toEqual([]);
    expect(eventsOf(asking, [], cleared.next ?? undefined, T2).events).toHaveLength(1);
  });

  it('a question has secrets masked and is cut', () => {
    const before = seen(job());
    const text = `use ghp_${'a1B2c3D4e5'.repeat(4)} and ${'x'.repeat(5000)}`;
    const [e] = eventsOf(job({ waiting: { kind: 'question', text } }), [], before, T2).events;
    expect(e?.kind === 'question' && e.text).toBeTruthy();
    if (e?.kind !== 'question') throw new Error('no question');
    expect(e.text).not.toContain('ghp_a1B2');
    expect(e.text.length).toBeLessThanOrEqual(2000);
  });

  it('a run that ends is one usage event with step, model, effort, cost and tokens, once', () => {
    const before = seen(job({ stage: 'building' }), [run(1, { endedAt: null })]);
    const ended = eventsOf(job({ stage: 'building' }), [run(1)], before, T2);
    expect(ended.events).toEqual([
      expect.objectContaining({ kind: 'usage', jobId: 'j1', runId: 1, step: 'build', model: 'sonnet', effort: 'high', costUsd: 0.5, inputTokens: 100, outputTokens: 50 }),
    ]);
    expect(eventsOf(job({ stage: 'building' }), [run(1)], ended.next ?? undefined, T2).events).toEqual([]);
  });

  it("a resumed session's usage is the run's own share of the cost, not the running total", () => {
    const first = run(1, { costUsd: 1 });
    const resumed = run(2, { sessionId: first.sessionId, costUsd: 1.75 });
    const before = seen(job(), [first]);
    const [e] = eventsOf(job(), [first, resumed], before, T2).events;
    expect(e).toMatchObject({ kind: 'usage', runId: 2, costUsd: 0.75 });
  });

  it('a run with no cost reported is null, never 0', () => {
    const before = seen(job());
    const [e] = eventsOf(job(), [run(3, { costUsd: null, inputTokens: null, outputTokens: null })], before, T2).events;
    expect(e).toMatchObject({ kind: 'usage', costUsd: null, inputTokens: null, outputTokens: null });
  });

  it('the same job 50 times, a step running, an approval or activity: no event', () => {
    let reported = seen(job({ stage: 'building' }));
    for (let i = 0; i < 50; i++) {
      const j = job({ stage: 'building', running: i % 2 === 0, step: 'build', stepSessionId: `s${i}`, approvals: i % 3 === 0 ? [{ id: `a${i}`, tool: 'Bash', summary: 'npm install' }] : [] });
      const r = eventsOf(j, [run(1, { endedAt: null })], reported, T2);
      expect(r.events).toEqual([]);
      reported = r.next ?? reported;
    }
  });

  it('a cleared job never seen, or one closed before it was seen, is not tracked; one cleared after is left alone', () => {
    expect(eventsOf(job({ cleared: { at: T1, auto: false } }), [], undefined, T1)).toEqual({ events: [], next: null });
    expect(eventsOf(job({ stage: 'done', closed: { reason: 'cancelled' } }), [], undefined, T1)).toEqual({ events: [], next: null });
    const before = seen(job({ stage: 'done' }));
    expect(eventsOf(job({ stage: 'done', cleared: { at: T2, auto: true } }), [], before, T2).events).toEqual([]);
  });

  it('a job closed after it was seen still reports that it is done', () => {
    const before = seen(job({ stage: 'building' }));
    const r = eventsOf(job({ stage: 'done', closed: { reason: 'cancelled' } }), [], before, T2);
    expect(r.events.map((e) => e.kind === 'stage' && e.stage)).toEqual(['done']);
  });
});

describe('agent-run events (AG1)', () => {
  const T0 = '2026-12-19T09:00:00.000Z';
  const T3 = '2026-12-19T10:30:00.000Z';
  const machine = (runId: number, start: string, end: string | null, over: Partial<Interval> = {}): Interval => ({
    jobId: 'j1',
    step: 'build',
    stage: 'building',
    clock: 'machine',
    start,
    end,
    kind: null,
    ref: String(runId),
    ...over,
  });
  const work = (...intervals: Interval[]): AgentView => ({ intervals, work: true });
  const agentsOf = (events: NovaEvent[]): NovaEvent[] => events.filter((e) => e.kind === 'agent-run');

  it('an ended run gives one event with exactly kind, id, runId, jobId, step, model, effort, start and end', () => {
    const before = seen(job({ stage: 'building' }));
    const r = eventsOf(job({ stage: 'building' }), [run(4, { startedAt: T1, endedAt: T2 })], before, T3, work(machine(4, T1, T2)));
    const [e] = agentsOf(r.events);
    expect(agentsOf(r.events)).toHaveLength(1);
    expect(Object.keys(e ?? {})).toEqual(['kind', 'id', 'runId', 'jobId', 'step', 'model', 'effort', 'start', 'end']);
    expect(e).toEqual({ kind: 'agent-run', id: `j1:4:${T1}`, runId: `j1:4:${T1}`, jobId: 'j1', step: 'build', model: 'sonnet', effort: 'high', start: T1, end: T2 });
    // Nothing of the job's words, its cost or its tokens is in it.
    const text = JSON.stringify(e);
    for (const secret of ['Fix the login page', 'Fix login', 'ND-1', '0.5', 'inputTokens', 'costUsd', 'C:/r/demo']) expect(text).not.toContain(secret);
  });

  it('the run id is the same on every calculation and on a replay: a second pass over the same record gives nothing', () => {
    const j = job({ stage: 'building' });
    const runs = [run(4)];
    const a = eventsOf(j, runs, seen(j), T3, work(machine(4, T1, T2)));
    const b = eventsOf(j, runs, seen(j), '2027-01-01T00:00:00.000Z', work(machine(4, T1, T2)));
    expect(agentsOf(a.events)[0]).toEqual(agentsOf(b.events)[0]);
    const again = eventsOf(j, runs, a.next ?? undefined, T3, work(machine(4, T1, T2)));
    expect(agentsOf(again.events)).toEqual([]);
    expect(a.next?.agentRuns).toEqual([4]);
  });

  it('a different session of the same job and run row has a different run id (the start is part of it)', () => {
    const j = job({ stage: 'building' });
    const a = agentsOf(eventsOf(j, [run(4, { startedAt: T0 })], seen(j), T3, work(machine(4, T0, T2))).events)[0];
    const b = agentsOf(eventsOf(j, [run(4, { startedAt: T1 })], seen(j), T3, work(machine(4, T1, T2))).events)[0];
    expect(a?.id).not.toBe(b?.id);
  });

  it('a stopped, a failed and a cancelled run each give their interval', () => {
    const j = job({ stage: 'building' });
    const runs = [run(1, { outcome: 'stopped' }), run(2, { outcome: 'failed' }), run(3, { outcome: 'cancelled' })];
    const view = work(machine(1, T0, T1), machine(2, T1, T2), machine(3, T2, T3));
    const got = agentsOf(eventsOf(j, runs, seen(j), T3, view).events);
    expect(got.map((e) => (e.kind === 'agent-run' ? [e.start, e.end] : null))).toEqual([
      [T0, T1],
      [T1, T2],
      [T2, T3],
    ]);
  });

  it('start and end are the machine interval, not the run: a run cut off ends where it was last seen, never at endedAt', () => {
    const j = job({ stage: 'building' });
    const lastSeen = '2026-12-19T10:02:00.000Z';
    const [e] = agentsOf(eventsOf(j, [run(4, { startedAt: T1, endedAt: '2026-12-20T07:00:00.000Z', outcome: 'interrupted' })], seen(j), T3, work(machine(4, T1, lastSeen))).events);
    expect(e).toMatchObject({ start: T1, end: lastSeen });
  });

  it('a run split by waits on Nick spans its first machine start to its last machine end', () => {
    const j = job({ stage: 'building' });
    const view = work(machine(4, '2026-12-19T10:20:00.000Z', T3), machine(4, T1, '2026-12-19T10:10:00.000Z'));
    const [e] = agentsOf(eventsOf(j, [run(4, { endedAt: T3 })], seen(j), T3, view).events);
    expect(e).toMatchObject({ start: T1, end: T3 });
  });

  it('only the run\'s own machine intervals count: not another run, another job, another clock or one still open', () => {
    const j = job({ stage: 'building' });
    const view = work(
      machine(5, T0, T3),
      machine(4, T0, T3, { jobId: 'j2' }),
      machine(4, T0, T3, { clock: 'waiting' }),
      machine(4, T0, null),
      machine(4, T1, T2),
    );
    const [e] = agentsOf(eventsOf(j, [run(4)], seen(j), T3, view).events);
    expect(e).toMatchObject({ start: T1, end: T2 });
  });

  it('a run with no machine interval (all of it spent waiting on Nick) sends nothing, and is not looked at again', () => {
    const j = job({ stage: 'building' });
    const r = eventsOf(j, [run(4)], seen(j), T3, work());
    expect(agentsOf(r.events)).toEqual([]);
    expect(r.next?.agentRuns).toEqual([4]);
  });

  it('a run on a personal repo, or a job with no repo, is never an event, and is decided so it is not reconsidered', () => {
    const j = job({ stage: 'building' });
    const r = eventsOf(j, [run(4)], seen(j), T3, { intervals: [machine(4, T1, T2)], work: false });
    expect(agentsOf(r.events)).toEqual([]);
    expect(r.next?.agentRuns).toEqual([4]);
    // Flipping the repo to a work one later doesn't send what ran while it was personal.
    expect(agentsOf(eventsOf(j, [run(4)], r.next ?? undefined, T3, work(machine(4, T1, T2))).events)).toEqual([]);
  });

  it('when work can\'t be told (null) nothing is sent or decided, and the run is sent once it can', () => {
    const j = job({ stage: 'building' });
    const before = seen(j);
    const unsure = eventsOf(j, [run(4)], before, T3, null);
    expect(agentsOf(unsure.events)).toEqual([]);
    expect(unsure.next?.agentRuns).toEqual([]);
    expect(agentsOf(eventsOf(j, [run(4)], unsure.next ?? undefined, T3, work(machine(4, T1, T2))).events)).toHaveLength(1);
  });

  it('a run still going gives nothing; a run that ended before the job was first seen is marked, not sent', () => {
    const j = job({ stage: 'building' });
    expect(agentsOf(eventsOf(j, [run(4, { endedAt: null })], seen(j), T3, work(machine(4, T1, null))).events)).toEqual([]);
    const first = eventsOf(j, [run(4)], undefined, T3, work(machine(4, T1, T2)));
    expect(agentsOf(first.events)).toEqual([]);
    expect(first.next?.agentRuns).toEqual([4]);
  });

  it('a record saved before agent events (no agentRuns) loads: the runs it already reported are not sent, a newer one is', () => {
    const old: Reported = { stage: 'building', question: null, runs: [1] };
    const j = job({ stage: 'building' });
    const r = eventsOf(j, [run(1), run(2)], old, T3, work(machine(1, T0, T1), machine(2, T1, T2)));
    expect(agentsOf(r.events).map((e) => e.kind === 'agent-run' && e.runId)).toEqual([`j1:2:${T1}`]);
    expect(r.next?.agentRuns).toEqual([1, 2]);
  });

  it('with no agent argument nothing changes: no agent event and the record has no agentRuns', () => {
    const before = seen(job({ stage: 'building' }));
    const r = eventsOf(job({ stage: 'building' }), [run(4)], before, T3);
    expect(agentsOf(r.events)).toEqual([]);
    expect(r.next).toEqual({ stage: 'building', question: null, runs: [4] });
  });

  it('a quiet pass returns the record it was given (nothing to write)', () => {
    const j = job({ stage: 'building' });
    const done = eventsOf(j, [run(4)], seen(j), T3, work(machine(4, T1, T2)));
    const quiet = eventsOf(j, [run(4)], done.next ?? undefined, T3, work(machine(4, T1, T2)));
    expect(quiet.events).toEqual([]);
    expect(quiet.next).toBe(done.next);
  });
});

describe('queue helpers', () => {
  const ev =(n: number): NovaEvent => ({ kind: 'question', id: `e${n}`, jobId: 'j1', text: `q${n}`, at: T1 });

  it('keeps order: enqueue appends, nextBatch takes the oldest, ack drops exactly those', () => {
    let q = enqueue(emptyQueue(), [ev(1), ev(2), ev(3), ev(4)]);
    q = enqueue(q, [ev(5)]);
    expect(nextBatch(q, 2).map((e) => e.id)).toEqual(['e1', 'e2']);
    q = ack(q, 2);
    expect(q.events.map((e) => e.id)).toEqual(['e3', 'e4', 'e5']);
    expect(ack(q, 99).events).toEqual([]);
  });

  it('reads back what it wrote, and refuses what is not a queue', () => {
    const q = enqueue({ ...emptyQueue(), address: 'https://nova.example' }, [ev(1)]);
    expect(parseQueue(JSON.stringify(q))).toEqual(q);
    expect(parseQueue('not json')).toBeNull();
    expect(parseQueue('{"events":"no"}')).toBeNull();
    expect(parseQueue('null')).toBeNull();
  });
});

describe('addressOf', () => {
  it('blank is off', () => {
    expect(addressOf('')).toEqual({ off: true });
    expect(addressOf('   ')).toEqual({ off: true });
  });

  it('accepts https, and http only on localhost or 127.0.0.1, keeping the origin', () => {
    expect(addressOf('https://nova.example/some/path?x=1')).toEqual({ address: 'https://nova.example' });
    expect(addressOf('http://127.0.0.1:8080')).toEqual({ address: 'http://127.0.0.1:8080' });
    expect(addressOf('http://localhost:3000/')).toEqual({ address: 'http://localhost:3000' });
  });

  it('refuses a non-URL, http elsewhere, ftp and a login in the address', () => {
    for (const bad of ['nova', 'http://nova.example', 'ftp://nova.example', 'https://user:pw@nova.example', 'javascript:alert(1)']) {
      expect(addressOf(bad), bad).toEqual({ error: expect.any(String) });
    }
  });
});

describe('where the token may go', () => {
  it('sameOrigin compares origins, not text', () => {
    expect(sameOrigin('https://nova.example/api/x', 'https://nova.example')).toBe(true);
    expect(sameOrigin('https://nova.example.evil.test/api', 'https://nova.example')).toBe(false);
    expect(sameOrigin('http://nova.example/api', 'https://nova.example')).toBe(false);
    expect(sameOrigin('https://nova.example:8443/api', 'https://nova.example')).toBe(false);
    expect(sameOrigin('not a url', 'https://nova.example')).toBe(false);
  });

  it('the sign-in URL is on the address, and returns to the loopback on its port', () => {
    const url = new URL(signInUrl('https://nova.example', 4321));
    expect(url.origin).toBe('https://nova.example');
    expect(url.pathname).toBe('/api/auth/sso/login');
    expect(url.searchParams.get('return')).toBe('http://127.0.0.1:4321/');
    expect(isLoopbackReturn(url.searchParams.get('return') ?? '')).toBe(true);
  });

  it('isLoopbackReturn is 127.0.0.1 with a port and nothing else', () => {
    for (const bad of ['http://localhost:4321/', 'http://127.0.0.1/', 'https://127.0.0.1:4321/', 'http://127.0.0.1:4321/x', 'http://evil.test:4321/', 'http://127.0.0.1:4321/?a=1', 'nope']) {
      expect(isLoopbackReturn(bad), bad).toBe(false);
    }
  });

  it('a token is one run of URL-safe characters', () => {
    expect(isTokenShaped('eyJhbGciOi.J9.abc_-123')).toBe(true);
    for (const bad of ['', 'short', 'has space in it', 'new\nline-token', 'x'.repeat(5000), 'tok<en>12345']) expect(isTokenShaped(bad), bad).toBe(false);
  });
});

describe('the banner and the status line', () => {
  const state = (over: Partial<NovaState>): NovaState => ({ status: 'ok', why: null, queued: 0, signedIn: true, ...over });

  it('one "Sign in to NOVA" note for refused or signed out, however much is queued', () => {
    for (const status of ['refused', 'signed-out'] as const) {
      expect(novaBannerOf(state({ status, signedIn: false, queued: 0 }))).toMatchObject({ text: 'Sign in to NOVA' });
      expect(novaBannerOf(state({ status, signedIn: false, queued: 500 }))?.tooltip).toContain('500 updates are waiting');
    }
  });

  it('none for off, ok, a NOVA that is merely unreached, or a host with no NOVA sync', () => {
    for (const status of ['off', 'ok', 'unreached'] as const) expect(novaBannerOf(state({ status }))).toBeNull();
    expect(novaBannerOf(undefined)).toBeNull();
  });

  it('the status line says where sync stands', () => {
    expect(novaStatusLine(state({ status: 'off', signedIn: false }))).toBe('Sync is off: no NOVA address is set.');
    expect(novaStatusLine(state({}))).toBe('Signed in.');
    expect(novaStatusLine(state({ queued: 3 }))).toBe('Signed in: 3 updates waiting to send.');
    expect(novaStatusLine(state({ status: 'signed-out', signedIn: false }))).toBe('Not signed in.');
    expect(novaStatusLine(state({ status: 'unreached', why: "couldn't reach NOVA (ECONNREFUSED)", queued: 1 }))).toBe(
      "NOVA not reached: couldn't reach NOVA (ECONNREFUSED). 1 update waiting to send.",
    );
  });
});
