// Time through the runner (18 Dec 2026): a step blocked on an approval counts that time as waiting on Nick and not as
// machine, each card's wait is an interval, the usage reading is kept with the run, a start after a long stop records a
// gap, and no session is asked for a duration. The clock is the test's own: the runner's `now` port.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JiraWrite, Job } from '../../src/core/job.js';
import { approvalIntervals } from '../../src/core/time.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];
let clock: number;

const iso = (hm: string, day = '2026-12-12'): string => `${day}T${hm}:00.000Z`;
const setClock = (hm: string, day?: string): void => {
  clock = Date.parse(iso(hm, day));
};
const minutes = (end: string | null, start: string): number => (Date.parse(end as string) - Date.parse(start)) / 60_000;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-time-'));
  repo = join(root, 'repo');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  stores = [];
  runners = [];
  setClock('10:00');
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Script = Record<string, object[]>;

function makeRunner(script: Script, extra: Partial<RunnerOptions> = {}, existing?: Store): Runner {
  const store = existing ?? new Store(join(root, 'jobs.sqlite'));
  if (!stores.includes(store)) stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    now: () => new Date(clock).toISOString(),
    ...extra,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  runners.push(runner);
  return runner;
}

const store = (): Store => stores[stores.length - 1] as Store;
const jobOf = (): Job => store().getJob('job-1') as Job;

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const BRIEF_NO = { '.work-loop/brief.md': 'Visible change: no', '.work-loop/done-when.md': 'greet.txt says hello.\n' };
const findings = (open: number) => ({ '.work-loop/findings.md': `1. Something (open)\n\nOpen findings: ${open}\n` });
const info = { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1797096000, status: 'allowed' } } };

describe('a step blocked on an approval card', () => {
  it('counts the wait as waiting on Nick, not as machine, and the wait is the card’s raised-to-answered time', async () => {
    const runner = makeRunner({
      understand: [{ rateLimit: info, write: BRIEF_NO }],
      build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await runner.start();
    // The build run starts at 10:00 and its card is raised then; Nick answers at 10:40; the run ends at 11:00.
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the approval card', () => jobOf().approvals.length === 1);
    setClock('10:40');
    expect(runner.answerApproval(jobOf().approvals[0]?.id ?? '', true)).toBeNull();
    setClock('11:00');
    await until('the build run to end', () => store().runsFor('job-1').find((r) => r.step === 'build')?.endedAt != null);

    const build = store().runsFor('job-1').find((r) => r.step === 'build');
    expect(build).toMatchObject({ startedAt: iso('10:00'), endedAt: iso('11:00') });
    // The card is read from the approvals record: asked 10:00, answered 10:40.
    const cards = approvalIntervals(store().approvalsFor('job-1'));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ clock: 'waiting', kind: 'approval', start: iso('10:00'), end: iso('10:40') });
    expect(minutes(cards[0]?.end ?? null, cards[0]?.start ?? '')).toBe(40);
    // Machine: only the 20 minutes outside the card, of a run that took 60.
    const machine = store().intervalsFor('job-1').filter((i) => i.clock === 'machine' && i.ref === String(build?.id));
    expect(machine.map((i) => [i.start, i.end])).toEqual([[iso('10:40'), iso('11:00')]]);
    expect(machine[0]).toMatchObject({ step: 'build', stage: 'building', kind: null });
    // The card is not copied into the intervals: waiting rows are the job's other cards only.
    expect(store().intervalsFor('job-1').filter((i) => i.kind === 'approval')).toEqual([]);
  });

  it('keeps the usage reading with each run that ends, and null where none had been read', async () => {
    const runner = makeRunner({
      understand: [{ rateLimit: info, sleepMs: 200, write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the build run to end', () => store().runsFor('job-1').find((r) => r.step === 'build')?.endedAt != null);
    const understand = store().runsFor('job-1').find((r) => r.step === 'understand');
    const reading = JSON.parse(understand?.usage ?? 'null') as { at: string; windows: { key: string; utilization: number }[] };
    expect(reading.windows).toEqual([{ key: 'five_hour', utilization: 0.42, resetsAt: 1797096000 }]);
    expect(reading.at).toBe(iso('10:00'));
  });

  it('stores null for the usage when no step had sent a reading', async () => {
    const runner = makeRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: findings(0) }] });
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the understand run to end', () => store().runsFor('job-1').find((r) => r.step === 'understand')?.endedAt != null);
    expect(store().runsFor('job-1').find((r) => r.step === 'understand')?.usage).toBeNull();
  });
});

describe('each card’s wait is recorded from raised to answered', () => {
  it('opens one waiting row when the job starts waiting, with its kind, and closes it when the job ends', async () => {
    const runner = makeRunner({});
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Which file?', kind: 'build', repoPath: repo, waiting: { kind: 'question', text: 'Which file?' } });
    const open = store().intervalsFor('job-1').filter((i) => i.clock === 'waiting');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'waiting:question', start: iso('10:00'), end: null, stage: 'queued' });
    // Nothing moved: another event on the job doesn't open a second row for the same card.
    runner.dispatch('job-1', { type: 'SetHard', hard: true });
    expect(store().intervalsFor('job-1').filter((i) => i.clock === 'waiting')).toHaveLength(1);

    setClock('10:30');
    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    const closed = store().intervalsFor('job-1').filter((i) => i.clock === 'waiting');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ kind: 'waiting:question', start: iso('10:00'), end: iso('10:30') });
    expect(store().openIntervals()).toEqual([]);
  });

  it('a card replaced by another kind closes the first and opens the second', async () => {
    const runner = makeRunner({});
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Which file?', kind: 'build', repoPath: repo, waiting: { kind: 'question', text: 'Which file?' } });
    const write = (id: string): JiraWrite => ({ id, ticket: 'ND-1', kind: 'internal-note', value: 'v', comment: null, title: `note ${id}`, state: 'proposed', result: null });
    // The question is answered elsewhere and two Jira cards stand: the first is skipped at 10:20, then the second at 10:50.
    store().saveJob({ ...jobOf(), waiting: null, jiraWrites: [write('w1'), write('w2')] });
    setClock('10:20');
    expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id: 'w1' })).toBeNull();
    setClock('10:50');
    expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id: 'w2' })).toBeNull();
    const rows = store().intervalsFor('job-1').filter((i) => i.clock === 'waiting');
    expect(rows.map((r) => [r.kind, r.ref, r.start, r.end])).toEqual([
      ['waiting:question', null, iso('10:00'), iso('10:20')],
      ['jira:internal-note', 'w2', iso('10:20'), iso('10:50')],
    ]);
  });

  it('a card that is still open at start is opened again, so waiting goes on after a restart', async () => {
    const first = makeRunner({});
    await first.start();
    await first.add({ id: 'job-1', request: 'Which file?', kind: 'build', repoPath: repo, waiting: { kind: 'question', text: 'Which file?' } });
    setClock('10:01');
    first.stop();
    // Starts again a minute later: the old row ended at the quit, the card still waits, so a new row opens.
    setClock('10:02');
    const second = makeRunner({}, {}, new Store(join(root, 'jobs.sqlite')));
    await second.start();
    const rows = store().intervalsFor('job-1').filter((i) => i.clock === 'waiting');
    expect(rows.map((r) => [r.start, r.end])).toEqual([
      [iso('10:00'), iso('10:01')],
      [iso('10:02'), null],
    ]);
  });
});

describe('a gap while the app was off', () => {
  it('writes one gap from the last heartbeat to the start, closes what a crash left open at that heartbeat, and heartbeats now', async () => {
    const seed = new Store(join(root, 'jobs.sqlite'));
    stores.push(seed);
    seed.setHeartbeat('2026-12-11T23:10:00.000Z');
    const left = seed.addInterval({ jobId: 'job-1', step: null, stage: 'queued', clock: 'waiting', start: '2026-12-11T22:00:00.000Z', end: null, kind: 'waiting:question', ref: null });
    clock = Date.parse('2026-12-12T06:30:00.000Z');
    const runner = makeRunner({}, {}, seed);
    await runner.start();
    const all = seed.allIntervals();
    expect(all.find((i) => i.id === left)).toMatchObject({ end: '2026-12-11T23:10:00.000Z' });
    const gaps = all.filter((i) => i.clock === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ jobId: null, start: '2026-12-11T23:10:00.000Z', end: '2026-12-12T06:30:00.000Z', kind: 'off' });
    expect(seed.lastHeartbeat()).toBe('2026-12-12T06:30:00.000Z');
  });

  it('writes none when the last heartbeat was 30 seconds before the start', async () => {
    const seed = new Store(join(root, 'jobs.sqlite'));
    stores.push(seed);
    seed.setHeartbeat('2026-12-12T09:59:30.000Z');
    const runner = makeRunner({}, {}, seed);
    await runner.start();
    expect(seed.allIntervals().filter((i) => i.clock === 'gap')).toEqual([]);
  });

  it('a run the app left behind has machine time only up to the last heartbeat, not to the start', async () => {
    const seed = new Store(join(root, 'jobs.sqlite'));
    stores.push(seed);
    const id = seed.startRun('job-1', 'build', 'S', '2026-12-11T22:00:00.000Z');
    seed.setHeartbeat('2026-12-11T23:10:00.000Z');
    clock = Date.parse('2026-12-12T06:30:00.000Z');
    const runner = makeRunner({}, {}, seed);
    await runner.start();
    expect(seed.runOf(id)?.outcome).toBe('interrupted');
    const machine = seed.allIntervals().filter((i) => i.clock === 'machine');
    expect(machine.map((i) => [i.start, i.end, i.ref])).toEqual([['2026-12-11T22:00:00.000Z', '2026-12-11T23:10:00.000Z', String(id)]]);
  });

  it('quitting writes the last heartbeat and closes what is open at that moment', async () => {
    const runner = makeRunner({});
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Which file?', kind: 'build', repoPath: repo, waiting: { kind: 'question', text: 'Which file?' } });
    setClock('10:45');
    runner.stop();
    expect(store().lastHeartbeat()).toBe(iso('10:45'));
    expect(store().openIntervals()).toEqual([]);
    expect(store().intervalsFor('job-1')[0]).toMatchObject({ start: iso('10:00'), end: iso('10:45') });
  });
});

describe('no session is asked for a duration', () => {
  it('the runner’s time code starts no session and writes no prompt text', () => {
    const source = readFileSync(new URL('../../src/runner/runner.ts', import.meta.url), 'utf8');
    const parts = ['  private syncWait(', '  heartbeat(): void', '  private endRun('].map((head) => {
      const from = source.indexOf(head);
      expect(from).toBeGreaterThan(0);
      const rest = source.slice(from + head.length);
      const next = rest.search(/\n  (?:private |public |async |\/\*\*)/);
      return head + rest.slice(0, next);
    });
    for (const part of parts) {
      expect(part).not.toMatch(/startClaude|stepPrompt|prompt|stepArgs|sendMessage/i);
      expect(part).not.toMatch(/how long|how many minutes|duration/i);
    }
  });

  it('no run’s prompt or skill asks for a time', () => {
    for (const file of ['../../src/runner/prompts.ts', '../../src/core/revise.ts', '../../src/core/chat.ts']) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(text).not.toMatch(/how long (did|it took)|how many minutes|report (the|your) (time|duration)|time you (spent|took)/i);
    }
  });

  it('the sampler is armed through life.every, never setInterval or setTimeout', () => {
    const main = readFileSync(new URL('../../src/app/main.ts', import.meta.url), 'utf8');
    expect(main).toContain('life.every(SAMPLE_MS, sampleAttended)');
    expect(main).not.toMatch(/\bsetInterval\(|\bsetTimeout\(/);
  });
});

describe('a Jira card that stands beside a running step', () => {
  it('does not take the step’s working time out of machine: the step is not blocked on it', async () => {
    const runner = makeRunner({
      understand: [{ sleepMs: 3000, write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await runner.start();
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('understand to be running', () => store().runsFor('job-1').some((r) => r.step === 'understand'));
    // The claim's Jira card is drafted at 10:00 while understand works, as a ticket job's is; Nick leaves it unanswered.
    const note: JiraWrite = { id: 'w1', ticket: 'ND-1', kind: 'internal-note', value: 'v', comment: null, title: 'note', state: 'proposed', result: null };
    expect(runner.dispatch('job-1', { type: 'JiraWritesProposed', moment: 'claim', writes: [note] })).toBeNull();
    setClock('11:00');
    await until('understand to end', () => store().runsFor('job-1').find((r) => r.step === 'understand')?.endedAt != null);
    const understand = store().runsFor('job-1').find((r) => r.step === 'understand');
    expect(understand).toMatchObject({ startedAt: iso('10:00'), endedAt: iso('11:00') });
    // understand never waited on the card: it ran for the whole hour, so its machine time is the hour.
    const machine = store().intervalsFor('job-1').filter((i) => i.clock === 'machine' && i.ref === String(understand?.id));
    expect(machine.map((i) => [i.start, i.end])).toEqual([[iso('10:00'), iso('11:00')]]);
  });
});

describe('an approval card left up when the app quit', () => {
  it('does not take the job’s later runs out of machine after a restart', async () => {
    const script = {
      understand: [{ write: BRIEF_NO }],
      build: [
        { permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } },
        { sleepMs: 2000, write: { 'greet.txt': 'hello' } },
      ],
      review: [{ write: findings(0) }],
    };
    const first = makeRunner(script);
    await first.start();
    await first.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the approval card', () => jobOf().approvals.length === 1);
    // Nick quits at 10:05 with the card still up, and starts ARIADNE again at 12:00.
    setClock('10:05');
    first.stop();
    setClock('12:00');
    const second = makeRunner(script, {}, new Store(join(root, 'jobs.sqlite')));
    await second.start();
    if (jobOf().stopped !== null) expect(second.dispatch('job-1', { type: 'Resume' })).toBeNull();
    await until('the second build run', () => store().runsFor('job-1').filter((r) => r.step === 'build').length === 2);
    setClock('13:00');
    await until('the second build run to end', () => store().runsFor('job-1').filter((r) => r.step === 'build')[1]?.endedAt != null);
    const again = store().runsFor('job-1').filter((r) => r.step === 'build')[1];
    expect(again).toMatchObject({ startedAt: iso('12:00'), endedAt: iso('13:00') });
    // No card was up during this run: the hour is machine time.
    const machine = store().intervalsFor('job-1').filter((i) => i.clock === 'machine' && i.ref === String(again?.id));
    expect(machine.map((i) => [i.start, i.end])).toEqual([[iso('12:00'), iso('13:00')]]);
  });
});
