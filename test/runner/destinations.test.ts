// The reporter: ARIADNE's state to each destination on every change and every minute, the phone's actions collected,
// applied through the window's path and answered, and NEURO being unreachable never stopping ARIADNE. Fake fetch, fake
// Credential Manager and fake timers: never the real NEURO or the real Credential Manager.

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bannerOf } from '../../src/app/banner.js';
import { reportingLines } from '../../src/app/setup.js';
import { applyAction } from '../../src/app/phone.js';
import { type Copy, type Report, checkReport, reportOf } from '../../src/app/report.js';
import { waitsOnYou } from '../../src/core/job.js';
import type { ProjectView } from '../../src/core/project.js';
import { CRED_READ_SCRIPT, TARGET_VAR, credentialCommand, credentialReader } from '../../src/runner/credentials.js';
import {
  type DestinationSetting,
  type DestinationsRead,
  type Fetch,
  KEYS_BELONG,
  NEURO_TOKEN_HEADER,
  Reporter,
  copyIdOf,
  parseDestinations,
  readDestinations,
} from '../../src/runner/destinations.js';
import type { Exec } from '../../src/runner/exec.js';
import { NOW, approvalOn, atPlan, building, phoneWorld } from '../app/phone-world.js';

const KEY = 'K3y-only-in-credential-manager-7f2c';
const NEURO: DestinationSetting = { kind: 'neuro', name: 'NEURO', url: 'https://neuro.example', credential: 'ARIADNE/NEURO', actions: true };
const NOVA: DestinationSetting = { kind: 'neuro', name: 'NOVA', url: 'https://nova.example/', credential: 'ARIADNE/NOVA', actions: false };
const COPY: Copy = { id: 'laptop', name: 'The laptop' };

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Answer = { status: number; body?: unknown } | 'reject' | 'hang';

/** A fake NEURO (or two): records each call; `answer` decides what it says; `queue` holds actions to hand over once. */
function fakeNeuro() {
  const calls: Call[] = [];
  const queue: unknown[] = [];
  let answer: (url: string) => Answer = () => ({ status: 200, body: { ok: true } });
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    const a = answer(url);
    if (a === 'reject') throw new Error('connect ECONNREFUSED 100.0.0.1:443');
    if (a === 'hang') return new Promise(() => {});
    const body = a.status === 200 && url.endsWith('/actions/collect') ? { ok: true, actions: queue.splice(0) } : (a.body ?? { ok: a.status === 200 });
    return { status: a.status, text: async () => JSON.stringify(body) };
  };
  const of = (kind: 'report' | 'collect' | 'result', host = 'neuro.example') =>
    calls.filter((c) => c.url.includes(host) && (kind === 'report' ? c.url.endsWith('/report') : kind === 'collect' ? c.url.endsWith('/collect') : c.url.endsWith('/result')));
  return {
    fetch,
    calls,
    queue,
    of,
    says: (fn: (url: string) => Answer) => (answer = fn),
  };
}

const readCredential = vi.fn(async (target: string): Promise<string | null> => (target.startsWith('ARIADNE/') ? KEY : null));

const project = (keepGoing: boolean): ProjectView => ({
  name: 'Phone',
  goal: 'GOAL',
  file: 'p.json',
  keepGoing,
  phases: [],
});

function setup(opts: { settings?: DestinationsRead; file?: string } = {}) {
  const neuro = fakeNeuro();
  let reporter: Reporter | null = null;
  const world = phoneWorld({ file: opts.file, onChange: () => reporter?.changed() });
  const report = (copy: Copy): Report =>
    reportOf({ copy, jobs: world.store.allJobs(), runsOf: (id) => world.store.runsFor(id), projects: [project(world.store.keepGoing('Phone'))] });
  reporter = new Reporter({
    settings: () => (opts.settings === undefined ? { copy: COPY, destinations: [NEURO] } : opts.settings),
    report,
    waiting: () => world.store.allJobs().some(waitsOnYou),
    apply: (action) => applyAction(action, world.deps),
    fetch: neuro.fetch,
    readCredential,
  });
  return { neuro, world, reporter, report };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  readCredential.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

const reportBody = (c: Call | undefined): Report => c?.body as unknown as Report;

describe('a state change sends a report', () => {
  it('sends one report per destination within the debounce, for a stage move, a step, an approval and keep going', async () => {
    const t = setup();
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report')).toHaveLength(1); // the first, at start

    // A job added and moved through understand: many changes, one report.
    t.world.add('job-r1', ...building);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report')).toHaveLength(2);
    expect(reportBody(t.neuro.of('report').at(-1)).jobs).toEqual([expect.objectContaining({ id: 'job-r1', stage: 'Building', step: 'Build' })]);

    // An approval card appears: one report, with its wait.
    t.world.dispatch('job-r1', approvalOn('dddd0001'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report')).toHaveLength(3);
    expect(reportBody(t.neuro.of('report').at(-1)).waits.map((w) => w.id)).toEqual(['approval-dddd0001']);

    // Answered in the window: one report, the wait gone.
    t.world.actions.approve('dddd0001', true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report')).toHaveLength(4);
    expect(reportBody(t.neuro.of('report').at(-1)).waits).toEqual([]);

    // Keep going switched on.
    t.world.actions.keepGoing('Phone', true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report')).toHaveLength(5);
    expect(reportBody(t.neuro.of('report').at(-1)).projects[0]?.keepGoing).toBe(true);

    // No change: nothing until the minute is up, then one.
    await vi.advanceTimersByTimeAsync(58_000);
    expect(t.neuro.of('report')).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.neuro.of('report')).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.neuro.of('report')).toHaveLength(7);
    t.reporter.stop();
  });

  it("posts N1's shape to its report route, with ARIADNE's login in the header only", async () => {
    const t = setup();
    t.world.add('job-r2', ...atPlan);
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    const sent = t.neuro.of('report')[0] as Call;
    expect(sent.url).toBe('https://neuro.example/api/agents/ariadne/report');
    expect(sent.headers[NEURO_TOKEN_HEADER]).toBe(KEY);
    expect(JSON.stringify(sent.body)).not.toContain(KEY);
    expect(sent.body).toEqual(t.report(COPY));
    expect(checkReport(sent.body)).toBeNull();
    expect(readCredential).toHaveBeenCalledWith('ARIADNE/NEURO');
    t.reporter.stop();
  });
});

describe('more than one destination', () => {
  it('sends to both, and one failing leaves the other sent, each with its own status', async () => {
    const t = setup({ settings: { copy: COPY, destinations: [NEURO, NOVA] } });
    t.neuro.says((url) => (url.includes('nova.example') ? 'reject' : { status: 200, body: { ok: true } }));
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.of('report', 'neuro.example')).toHaveLength(1);
    expect(t.neuro.of('report', 'nova.example')).toHaveLength(1);
    expect(t.neuro.of('report', 'nova.example')[0]?.url).toBe('https://nova.example/api/agents/ariadne/report');
    const [neuro, nova] = t.reporter.status();
    expect(neuro).toMatchObject({ name: 'NEURO', reached: true, why: null, lastOkAt: '2026-12-13T10:00:01.000Z' });
    expect(nova).toMatchObject({ name: 'NOVA', reached: false, lastOkAt: null });
    expect(nova?.why).toMatch(/couldn't connect/);
    // A destination without actions is reported to but never collected from.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.neuro.of('collect', 'nova.example')).toEqual([]);
    expect(t.neuro.of('collect', 'neuro.example').length).toBeGreaterThan(0);
    t.reporter.stop();
  });
});

describe('a queued action from the phone', () => {
  it('is applied through the window\'s path, noted "from the phone", and its result reported', async () => {
    const t = setup();
    t.world.add('job-p1', ...building, approvalOn('eeee0001'));
    t.neuro.queue.push({ id: 41, target: 'wait', ref: 'approval-eeee0001', verb: 'approve', answerId: 'approve', note: null, on: null, queuedAt: NOW, via: 'neuro' });
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.world.spy.approve).toHaveBeenCalledWith('eeee0001', true);
    expect(t.world.job('job-p1').approvals).toEqual([]);
    expect(t.world.notes).toContainEqual({ jobId: 'job-p1', text: 'approved the prompt from the phone' });
    const results = t.neuro.of('result');
    expect(results).toHaveLength(1);
    expect(results[0]?.url).toBe('https://neuro.example/api/agents/ariadne/actions/41/result');
    expect(results[0]?.body).toEqual({ copyId: 'laptop', result: 'done', reason: null });
    expect(t.neuro.of('collect')[0]?.body).toEqual({ copyId: 'laptop' });
    t.reporter.stop();
  });

  it('a refusal is reported with its reason, and a result that could not be posted is posted on the next round, once', async () => {
    const t = setup();
    t.world.add('job-p2');
    t.neuro.queue.push({ id: 42, target: 'job', ref: 'job-p2', verb: 'pause', answerId: null, note: null, on: null });
    let resultDown = true;
    t.neuro.says((url) => (url.endsWith('/result') && resultDown ? 'reject' : { status: 200, body: { ok: true } }));
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.neuro.of('result')).toHaveLength(1); // tried, failed
    expect(t.reporter.status()[0]?.reached).toBe(false);
    resultDown = false;
    await vi.advanceTimersByTimeAsync(60_000);
    const posted = t.neuro.of('result');
    expect(posted).toHaveLength(2);
    expect(posted[1]?.body).toEqual({ copyId: 'laptop', result: 'refused', reason: "Pause isn't in ARIADNE yet (D2)" });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(t.neuro.of('result')).toHaveLength(2); // landed: never sent again
    expect(t.reporter.status()[0]?.reached).toBe(true);
    t.reporter.stop();
  });

  it('two destinations with actions each have their own action ids: both actions numbered 1 are applied', async () => {
    const second: DestinationSetting = { ...NEURO, name: 'NOVA', url: 'https://nova.example', credential: 'ARIADNE/NOVA', actions: true };
    const t = setup({ settings: { copy: COPY, destinations: [NEURO, second] } });
    t.world.add('job-p4', ...building, approvalOn('eeee0004'));
    t.world.add('job-p5', ...building, approvalOn('eeee0005'));
    // Each destination numbers its own queue from 1, as N1's agent_actions table does.
    const queues: Record<string, unknown[]> = {
      'neuro.example': [{ id: 1, target: 'wait', ref: 'approval-eeee0004', verb: 'approve', answerId: 'approve', note: null, on: null }],
      'nova.example': [{ id: 1, target: 'wait', ref: 'approval-eeee0005', verb: 'deny', answerId: 'deny', note: null, on: null }],
    };
    const posted: { host: string; body: unknown }[] = [];
    const fetch: Fetch = async (url, init) => {
      const host = new URL(url).host;
      if (url.endsWith('/actions/collect')) return { status: 200, text: async () => JSON.stringify({ ok: true, actions: (queues[host] ?? []).splice(0) }) };
      if (url.endsWith('/result')) posted.push({ host, body: JSON.parse(init.body) });
      return { status: 200, text: async () => '{"ok":true}' };
    };
    const reporter = new Reporter({
      settings: () => ({ copy: COPY, destinations: [NEURO, second] }),
      report: t.report,
      waiting: () => t.world.store.allJobs().some(waitsOnYou),
      apply: (action) => applyAction(action, t.world.deps),
      fetch,
      readCredential,
    });
    reporter.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.world.spy.approve).toHaveBeenCalledWith('eeee0004', true);
    expect(t.world.spy.approve).toHaveBeenCalledWith('eeee0005', false);
    expect(t.world.job('job-p5').approvals).toEqual([]);
    expect(posted).toEqual([
      { host: 'neuro.example', body: { copyId: 'laptop', result: 'done', reason: null } },
      { host: 'nova.example', body: { copyId: 'laptop', result: 'done', reason: null } },
    ]);
    reporter.stop();
  });

  it('an action handed over twice is applied once', async () => {
    const t = setup();
    t.world.add('job-p3', ...building, approvalOn('eeee0003'));
    const a = { id: 43, target: 'wait', ref: 'approval-eeee0003', verb: 'deny', answerId: 'deny', note: null, on: null };
    t.neuro.queue.push(a, a);
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.world.spy.approve).toHaveBeenCalledTimes(1);
    t.reporter.stop();
  });
});

describe('collect cadence', () => {
  it('collects about every 5 seconds while something waits on Nick, else about once a minute', async () => {
    const t = setup();
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.neuro.of('collect')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.neuro.of('collect')).toHaveLength(3); // idle: once a minute

    // Something starts waiting: the next collect comes within 5 s, then every 5 s.
    t.world.add('job-c1', ...atPlan);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.neuro.of('collect')).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.neuro.of('collect')).toHaveLength(8);

    // Answered: back to once a minute.
    t.world.actions.answer('job-c1', { type: 'PlanApproved' });
    await vi.advanceTimersByTimeAsync(5000);
    const after = t.neuro.of('collect').length;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(t.neuro.of('collect').length - after).toBeLessThanOrEqual(1);
    t.reporter.stop();
  });

  it('never collects from a destination with actions off', async () => {
    const t = setup({ settings: { copy: COPY, destinations: [{ ...NEURO, actions: false }] } });
    t.world.add('job-c2', ...atPlan);
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.neuro.of('collect')).toEqual([]);
    expect(t.neuro.of('report').length).toBeGreaterThan(1);
    t.reporter.stop();
  });
});

describe('NEURO unreachable leaves ARIADNE working', () => {
  const links = (t: ReturnType<typeof setup>) => bannerOf({ jobs: [], runs: [], activity: {}, usage: null, destinations: t.reporter.status(), now: Date.now() }).links;

  for (const [what, answer, why] of [
    ['fetch rejects', 'reject', /couldn't connect/],
    ['fetch never answers', 'hang', /no answer in 10 s/],
    ['NEURO says 403', { status: 403, body: { ok: false, error: 'Only ARIADNE' } }, /said 403: the key in Credential Manager \(ARIADNE\/NEURO\)/],
    ['NEURO says 503', { status: 503, body: { ok: false } }, /said 503: its ARIADNE login isn't set up/],
  ] as [string, Answer, RegExp][]) {
    it(`${what}: the status says so, jobs still move, and the next round that gets through clears it`, async () => {
      const t = setup();
      t.neuro.says(() => answer);
      t.world.add('job-u1');
      t.reporter.start();
      await vi.advanceTimersByTimeAsync(11_000);
      const [status] = t.reporter.status();
      expect(status?.reached).toBe(false);
      expect(status?.why).toMatch(why);
      expect(JSON.stringify(t.reporter.status())).not.toContain(KEY);
      expect(links(t)).toEqual([expect.objectContaining({ text: 'NEURO: not reached' })]);
      expect(links(t)[0]?.tooltip).toMatch(why);

      // ARIADNE carries on: jobs move, the window's answers work, and changed() never throws.
      expect(() => t.world.add('job-u2', ...atPlan)).not.toThrow();
      expect(t.world.actions.answer('job-u2', { type: 'PlanApproved' })).toBeNull();
      expect(t.world.job('job-u2').stage).toBe('building');
      expect(() => t.reporter.changed()).not.toThrow();

      t.neuro.says(() => ({ status: 200, body: { ok: true } }));
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.reporter.status()[0]).toMatchObject({ reached: true, why: null });
      expect(links(t)).toEqual([]);
      t.reporter.stop();
    });
  }

  it('reads the key again after a 403', async () => {
    const t = setup();
    t.neuro.says(() => ({ status: 403 }));
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    const reads = readCredential.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readCredential.mock.calls.length).toBeGreaterThan(reads);
    t.reporter.stop();
  });

  it('with no key in Credential Manager: not reached, saying so, and nothing sent', async () => {
    const t = setup({ settings: { copy: COPY, destinations: [{ ...NEURO, credential: 'Missing/One' }] } });
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.neuro.calls).toEqual([]);
    expect(t.reporter.status()[0]).toMatchObject({ reached: false, why: 'no key in Credential Manager under Missing/One' });
    t.reporter.stop();
  });

  it('a key added after start is read at the next round: it reports with no change to destinations.json, and Setup stops saying so', async () => {
    let stored: string | null = null;
    readCredential.mockImplementation(async () => stored);
    try {
      const t = setup({ settings: { copy: COPY, destinations: [{ ...NEURO, credential: 'ariadne-neuro' }] } });
      t.reporter.start();
      // destinations.json is read at start only: nothing reloads it from here on.
      const reload = vi.spyOn(t.reporter, 'reload');
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.neuro.calls).toEqual([]);
      expect(t.reporter.status()[0]).toMatchObject({ reached: false, noKey: true, credential: 'ariadne-neuro' });
      expect(reportingLines(t.reporter.status())).toEqual(['NEURO: no key in Credential Manager (ariadne-neuro)']);
      // Still missing a round later: tried again, still saying so.
      const before = readCredential.mock.calls.length;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(readCredential.mock.calls.length).toBeGreaterThan(before);
      expect(t.neuro.calls).toEqual([]);

      // Nick adds it (cmdkey): the next round sends, with no reload and no edit of the file.
      stored = KEY;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.neuro.of('report').length).toBeGreaterThan(0);
      expect(t.neuro.of('report')[0]?.headers[NEURO_TOKEN_HEADER]).toBe(KEY);
      expect(t.reporter.status()[0]).toMatchObject({ reached: true, noKey: false });
      expect(reportingLines(t.reporter.status())).toEqual([]);
      expect(reload).not.toHaveBeenCalled();
      t.reporter.stop();
    } finally {
      readCredential.mockImplementation(async (target: string) => (target.startsWith('ARIADNE/') ? KEY : null));
    }
  });

  it('a Credential Manager read that never answers holds up no later round', async () => {
    let hang = true;
    readCredential.mockImplementation(async (target: string) => (hang ? new Promise<string | null>(() => {}) : target.startsWith('ARIADNE/') ? KEY : null));
    try {
      const t = setup();
      t.reporter.start();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(t.reporter.status()[0]).toMatchObject({ reached: false, why: expect.stringContaining("couldn't read Credential Manager") });
      expect(t.neuro.calls).toEqual([]);
      hang = false;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.neuro.of('report').length).toBeGreaterThan(0);
      expect(t.reporter.status()[0]).toMatchObject({ reached: true });
      t.reporter.stop();
    } finally {
      readCredential.mockImplementation(async (target: string) => (target.startsWith('ARIADNE/') ? KEY : null));
    }
  });

  it('with no settings file nothing is sent and nothing is shown', async () => {
    const t = setup({ settings: null });
    t.reporter.start();
    t.world.add('job-n1', ...atPlan);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.neuro.calls).toEqual([]);
    expect(t.reporter.status()).toEqual([]);
    expect(links(t)).toEqual([]);
    t.reporter.stop();
  });

  it('a refused settings file shows why, and sends nothing', async () => {
    const t = setup({ settings: { error: `destinations.json has a "token" field: ${KEYS_BELONG}` } });
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(t.neuro.calls).toEqual([]);
    expect(links(t)).toEqual([expect.objectContaining({ text: 'destinations.json: not read' })]);
    t.reporter.stop();
  });
});

describe('no key in a file', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const temp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'ariadne-destinations-'));
    dirs.push(d);
    return d;
  };
  const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));

  it('after reports, actions and failures, the key is in no file, store row, activity line or banner text: only the header', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'destinations.json'), JSON.stringify({ copy: { id: 'laptop', name: 'The laptop' }, destinations: [NEURO] }));
    const t = setup({ settings: readDestinations(dir, 'host'), file: join(dir, 'jobs.sqlite') });
    t.world.add('job-k1', ...building, approvalOn('ffff0001'));
    t.world.add('job-k2', ...atPlan);
    t.neuro.queue.push(
      { id: 51, target: 'wait', ref: 'approval-ffff0001', verb: 'approve', answerId: 'approve', note: null, on: null },
      { id: 52, target: 'job', ref: 'job-k2', verb: 'clear', answerId: null, note: null, on: null },
    );
    t.reporter.start();
    await vi.advanceTimersByTimeAsync(2000);
    t.neuro.says(() => ({ status: 403 }));
    await vi.advanceTimersByTimeAsync(61_000);
    t.neuro.says(() => 'reject');
    await vi.advanceTimersByTimeAsync(61_000);
    t.reporter.stop();

    const rows = JSON.stringify([t.world.store.allJobs(), t.world.store.approvalsFor('job-k1'), t.world.store.runsFor('job-k1'), t.world.store.dismissals()]);
    const banner = JSON.stringify(bannerOf({ jobs: t.world.store.allJobs(), runs: [], activity: {}, usage: null, destinations: t.reporter.status(), now: Date.now() }));
    t.world.store.close();
    expect(rows).not.toContain(KEY);
    expect(banner).not.toContain(KEY);
    expect(JSON.stringify(t.world.notes)).not.toContain(KEY);
    expect(JSON.stringify(t.reporter.status())).not.toContain(KEY);
    for (const file of filesUnder(dir)) expect(readFileSync(file).toString('latin1'), file).not.toContain(KEY);
    // The key went out only as ARIADNE's login header, never in a body or a URL.
    expect(t.neuro.calls.length).toBeGreaterThan(3);
    for (const c of t.neuro.calls) {
      expect(c.headers[NEURO_TOKEN_HEADER]).toBe(KEY);
      expect(JSON.stringify(c.body) + c.url).not.toContain(KEY);
      expect(Object.entries(c.headers).filter(([, v]) => v === KEY).map(([k]) => k)).toEqual([NEURO_TOKEN_HEADER]);
    }
  });

  it('refuses a settings file with a token, key, secret or password field, saying keys belong in Credential Manager', () => {
    for (const field of ['token', 'key', 'secret', 'password', 'apiKey', 'NEURO_ARIADNE_TOKEN']) {
      const withKey = parseDestinations(JSON.stringify({ destinations: [{ ...NEURO, [field]: 'abc' }] }), 'host');
      expect(withKey, field).toEqual({ error: expect.stringContaining(KEYS_BELONG) });
    }
    expect(parseDestinations(JSON.stringify({ copy: { token: 'x' }, destinations: [] }), 'host')).toEqual({ error: expect.stringContaining('Credential Manager') });
    expect(parseDestinations(JSON.stringify({ destinations: [NEURO] }), 'host')).toEqual({ copy: { id: 'host', name: 'host' }, destinations: [NEURO] });
  });

  it('reads no file as reporting off, and names the copy from the machine when the file does not', () => {
    const dir = temp();
    expect(readDestinations(dir, 'host')).toBeNull();
    writeFileSync(join(dir, 'destinations.json'), JSON.stringify({ destinations: [NEURO] }));
    expect(readDestinations(dir, "Nick's Laptop!")).toMatchObject({ copy: { id: 'nick-s-laptop', name: "Nick's Laptop!" } });
    expect(copyIdOf("Nick's Laptop!")).toBe('nick-s-laptop');
    expect(copyIdOf('!!!')).toBe('laptop');
    writeFileSync(join(dir, 'destinations.json'), '{ not json');
    expect(readDestinations(dir, 'host')).toEqual({ error: expect.stringContaining("isn't JSON") });
    expect(parseDestinations(JSON.stringify({ destinations: [{ ...NEURO, url: 'ftp://x' }] }), 'host')).toEqual({ error: expect.stringContaining('http(s)') });
    expect(parseDestinations(JSON.stringify({ destinations: [{ ...NEURO, kind: 'pager' }] }), 'host')).toEqual({ error: expect.stringContaining('kind') });
  });

  it("Credential Manager is read by its target name, with no key in the command line, the script or the environment", async () => {
    const cmd = credentialCommand('ARIADNE/NEURO');
    expect(cmd.file).toBe('powershell.exe');
    expect(cmd.env).toEqual({ [TARGET_VAR]: 'ARIADNE/NEURO' });
    const encoded = cmd.args[cmd.args.indexOf('-EncodedCommand') + 1] as string;
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(CRED_READ_SCRIPT);
    expect(CRED_READ_SCRIPT).toContain('CredRead');
    expect(CRED_READ_SCRIPT).not.toContain('ARIADNE/NEURO'); // the target goes in the environment
    expect(JSON.stringify(cmd)).not.toContain(KEY);

    const calls: Parameters<Exec>[] = [];
    let reply = { code: 0, stdout: `${KEY}`, stderr: '' };
    const exec: Exec = async (...args) => {
      calls.push(args);
      return reply;
    };
    const read = credentialReader(exec, {});
    expect(await read('ARIADNE/NEURO')).toBe(KEY);
    expect(calls[0]?.[2]?.env?.[TARGET_VAR]).toBe('ARIADNE/NEURO');
    expect(JSON.stringify(calls)).not.toContain(KEY);
    reply = { code: 3, stdout: '', stderr: '' };
    expect(await read('ARIADNE/NEURO')).toBeNull();
    reply = { code: 1, stdout: KEY, stderr: '' };
    await expect(read('ARIADNE/NEURO')).rejects.toThrow(/exit 1/);
    await read('ARIADNE/NEURO').catch((err: Error) => expect(err.message).not.toContain(KEY));
    await expect(read('bad"name')).rejects.toThrow(/isn't a Credential Manager name/);
  });
});
