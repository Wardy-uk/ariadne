// A triage run through the real Runner with the fake claude and a fake twg: keys worked oldest first, one job at a time, limits,
// parking, skips, review chases and light checks (no model run), nothing written to Jira, the review list, Stop and a restart.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type RunItem, type TriageRun, newItem } from '../../src/core/triagerun.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner } from '../../src/runner/runner.js';
import { TriageRuns } from '../../src/runner/triagerun.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 120_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let state: string;
let stores: Store[];
let runners: Runner[];
let triage: TriageRuns[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triagerun-'));
  state = join(root, 'fake');
  mkdirSync(state);
  mkdirSync(join(root, 'data'), { recursive: true });
  stores = [];
  runners = [];
  triage = [];
});

afterEach(async () => {
  for (const t of triage) t.halt();
  for (const t of triage) await t.settled();
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const GOOD = 'Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n\n## Evidence\n\n- the customer lists the missing row\n';
/** One fake understand run: a verdict (with a cost, and a pause), a question, or a failure. */
const verdict = (extra: { cost?: number; sleepMs?: number } = {}) => ({ write: { '.work-loop/verdict.md': GOOD }, ...extra });
const asks = { ask: 'Which ticket did you mean?' };
const fails = { fail: 'the fake claude broke' };

interface Ticket {
  status: string;
  created: string;
  summary?: string;
  assignee?: string;
  blockers?: string[];
  commentAt?: string;
}
type Tickets = Record<string, Ticket>;

/** A fake twg: reads answer from `tickets`; every verb it sees is recorded; any verb but `get` and `comment query` is `forbidden`. */
function fakeTwg(tickets: Tickets, failKeys: string[] = []) {
  const calls: { verb: string; key: string }[] = [];
  const forbidden: string[] = [];
  const exec: Exec = async (file, args, opts) => {
    if (file !== 'twg') return realExec(file, args, opts);
    const verb = args[0] === 'user' ? 'user get' : args[2] === 'comment' ? args.slice(0, 4).join(' ') : args.slice(0, 3).join(' ');
    const key = verb === 'jira workitem comment query' ? (args[args.indexOf('--issue-id') + 1] as string) : (args[3] as string);
    calls.push({ verb, key });
    // Who twg is: read when a verdict's card is drafted (after the run), as for any triage. A read, so allowed.
    if (verb === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
    if (verb !== 'jira workitem get' && verb !== 'jira workitem comment query') {
      forbidden.push(args.join(' '));
      return { code: 1, stdout: '', stderr: `forbidden: ${verb}` };
    }
    if (failKeys.includes(key)) return { code: 1, stdout: '', stderr: 'twg: 502 from Jira' };
    const t = tickets[key];
    if (verb === 'jira workitem comment query') {
      return { code: 0, stdout: JSON.stringify({ data: t?.commentAt ? [{ id: '1', created: t.commentAt }] : [] }), stderr: '' };
    }
    if (!t) return { code: 1, stdout: '', stderr: `no ${key}` };
    const issue = {
      key,
      summary: t.summary ?? `Summary of ${key}`,
      status: { name: t.status },
      created: t.created,
      assignee: t.assignee ? { displayName: t.assignee } : null,
      issuelinks: (t.blockers ?? []).map((b) => ({ type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: b } })),
    };
    return { code: 0, stdout: JSON.stringify({ data: [issue] }), stderr: '' };
  };
  return { exec, calls, forbidden, keysRead: () => [...new Set(calls.filter((c) => c.verb === 'jira workitem get').map((c) => c.key))] };
}

const hold = { value: null as string | null };

/** A Runner and a TriageRuns over the same store, as main.ts wires them. A second call is "the app started again". */
async function world(script: Record<string, object[]>, tickets: Tickets, failKeys: string[] = [], opts: { start?: boolean } = {}) {
  const twg = fakeTwg(tickets, failKeys);
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  let runs: TriageRuns | undefined;
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    exec: twg.exec,
    onChange: (job) => runs?.jobChanged(job),
  });
  runners.push(runner);
  runs = new TriageRuns({
    store,
    add: (input) => runner.add(input),
    dispatch: (id, event) => runner.dispatch(id, event),
    exec: twg.exec,
    accountHold: () => hold.value,
    jobId: (key) => `job-${key.toLowerCase()}`,
    runId: () => 'run-1',
    who: () => 'Nick Ward',
  });
  triage.push(runs);
  await runner.start();
  if (opts.start === true) runs.resume();
  return { runner, runs, store, twg };
}
type World = Awaited<ReturnType<typeof world>>;

async function until(what: string, ok: () => boolean, w?: World, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Run: ${JSON.stringify(w?.store.triageRuns())} Items: ${JSON.stringify(w?.store.triageItems('run-1').map((i) => [i.key, i.state, i.reason]))}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const ended = (w: World) => until('the run to end', () => w.store.triageRuns()[0]?.state === 'ended', w);
const itemsOf = (w: World): Record<string, RunItem> => Object.fromEntries(w.store.triageItems('run-1').map((i) => [i.key, i]));
const started = (w: World, keys: string, tickets = 10, spend = 5) => {
  const said = w.runs.start(keys, String(tickets), String(spend));
  if ('refused' in said) throw new Error(said.refused);
};
const claudeRuns = (): number => {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').trim().split('\n').filter((l) => l !== '' && (JSON.parse(l) as { step?: string }).step === 'understand' && (JSON.parse(l) as { message?: unknown }).message === undefined).length;
};
const ticketJobs = (w: World): Job[] => w.store.allJobs().filter((j) => j.kind === 'triage');

const T = (n: number) => `2026-0${n}-01T00:00:00.000Z`;
const todo = (n: number, extra: Partial<Ticket> = {}): Ticket => ({ status: 'To Do', created: T(n), ...extra });

describe('a run works the keys oldest first, one at a time (checks 1, 9 and 13)', () => {
  it('starts bulk triage jobs in created order (ties by key number), each after the last has ended, in a plain folder', async () => {
    const w = await world({ understand: [verdict({ sleepMs: 150 })] }, { 'ND-30': todo(3), 'ND-12': todo(1), 'ND-20': todo(1), 'NT-5': todo(2) });
    started(w, 'ND-30 ND-12 NT-5 ND-20');
    await ended(w);

    expect(w.store.triageRuns()[0]).toMatchObject({ state: 'ended', endReason: 'finished: every key worked' });
    const jobs = ticketJobs(w).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    expect(jobs.map((j) => j.ticketKey)).toEqual(['ND-12', 'ND-20', 'NT-5', 'ND-30']);
    for (const j of jobs) {
      expect(j).toMatchObject({ kind: 'triage', bulk: true, stage: 'done', repoPath: '' });
      expect(j.outcome?.kind).toBe('verdict');
      // A code fix verdict never carries on or asks a repo, and a bulk triage drafts nothing for Jira.
      expect(j.waiting).toBeNull();
      expect(j.handedOn ?? null).toBeNull();
      expect(j.jiraWrites).toEqual([]);
    }
    expect(w.store.allJobs()).toHaveLength(4);
    // One at a time: each job's run began after the previous job's run ended.
    const spans = jobs.map((j) => w.store.runsFor(j.id)).map((r) => ({ from: r[0]?.startedAt ?? '', to: r[r.length - 1]?.endedAt ?? '' }));
    for (let i = 1; i < spans.length; i++) expect((spans[i] as { from: string }).from >= (spans[i - 1] as { to: string }).to).toBe(true);
    // No worktree: a folder of its own, with no git, and no branch.
    for (const j of jobs) {
      expect(w.store.getWorkspace(j.id)?.branch).toBe('');
      expect(existsSync(join(root, 'data', 'work', 'triage', j.id, '.git'))).toBe(false);
    }
    // Every read was a get, the items hold what Jira said, and nothing was written.
    expect(w.twg.forbidden).toEqual([]);
    expect(itemsOf(w)['ND-12']).toMatchObject({ state: 'done', title: 'Summary of ND-12', status: 'To Do', jobId: 'job-nd-12' });
  });
});

describe('the limits (checks 2 and 3)', () => {
  it('stops at the ticket limit, naming it, and leaves the rest not-started', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3), 'ND-4': todo(4) });
    started(w, 'ND-1 ND-2 ND-3 ND-4', 2, 5);
    await ended(w);
    expect(w.store.triageRuns()[0]?.endReason).toBe('stopped: ticket limit (2)');
    expect(ticketJobs(w).map((j) => j.ticketKey).sort()).toEqual(['ND-1', 'ND-2']);
    const items = itemsOf(w);
    expect([items['ND-1']?.state, items['ND-2']?.state, items['ND-3']?.state, items['ND-4']?.state]).toEqual(['done', 'done', 'not-started', 'not-started']);
    expect(claudeRuns()).toBe(2);
  });

  it('stops at the spend limit, naming it, once a job has cost more, never interrupting the one running', async () => {
    const w = await world({ understand: [verdict({ cost: 1.2, sleepMs: 300 })] }, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3) });
    started(w, 'ND-1 ND-2 ND-3', 10, 1);
    await ended(w);
    expect(w.store.triageRuns()[0]?.endReason).toBe('stopped: spend limit ($1.00)');
    // The first job ran to its verdict (it overshot the limit; nothing cut it short), and no second one started.
    expect(ticketJobs(w).map((j) => [j.ticketKey, j.stage, j.outcome?.kind])).toEqual([['ND-1', 'done', 'verdict']]);
    expect(Object.values(itemsOf(w)).map((i) => i.state)).toEqual(['done', 'not-started', 'not-started']);
    expect(claudeRuns()).toBe(1);
  });
});

describe('parking (check 4)', () => {
  it('a question and a failure park their tickets and the run goes on; the parked jobs are left as they were', async () => {
    const w = await world({ understand: [asks, fails, verdict()] }, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3) });
    started(w, 'ND-1 ND-2 ND-3');
    await ended(w);
    expect(w.store.triageRuns()[0]?.endReason).toBe('finished: every key worked');
    const items = itemsOf(w);
    expect(items['ND-1']).toMatchObject({ state: 'parked', reason: 'asked: Which ticket did you mean?', jobId: 'job-nd-1' });
    expect(items['ND-2']?.state).toBe('parked');
    expect(items['ND-2']?.reason).toMatch(/^stopped: /);
    expect(items['ND-3']).toMatchObject({ state: 'done', jobId: 'job-nd-3' });
    // Nothing answered, cancelled or changed them: the question still waits, the failure is still stopped.
    expect(w.store.getJob('job-nd-1')).toMatchObject({ waiting: { kind: 'question', text: 'Which ticket did you mean?' }, closed: null });
    expect(w.store.getJob('job-nd-2')?.stopped).not.toBeNull();
    expect(w.store.getJob('job-nd-2')?.closed).toBeNull();
  });

  it('a key whose Jira read fails is parked and the later keys still run', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1), 'ND-3': todo(3) }, ['ND-2']);
    started(w, 'ND-1 ND-2 ND-3');
    await ended(w);
    expect(itemsOf(w)['ND-2']).toMatchObject({ state: 'parked', jobId: null });
    expect(itemsOf(w)['ND-2']?.reason).toMatch(/^read failed: .*502 from Jira/);
    expect(ticketJobs(w).map((j) => j.ticketKey).sort()).toEqual(['ND-1', 'ND-3']);
    expect(w.store.triageRuns()[0]?.endReason).toBe('finished: every key worked');
  });

  it('while twg’s account hold is on no run starts, no read is made, and it says why', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1) });
    hold.value = 'twg is not confirmed on Setup';
    try {
      expect(w.runs.start('ND-1', '5', '5')).toEqual({ refused: 'twg is not confirmed on Setup' });
    } finally {
      hold.value = null;
    }
    expect(w.twg.calls).toEqual([]);
    expect(w.store.triageRuns()).toEqual([]);
    expect(w.runs.start('ND-1 ABC-2', '5', '5')).toMatchObject({ refused: expect.stringContaining("'ABC-2'") });
    expect(w.runs.start('ND-1', '0', '5')).toMatchObject({ refused: expect.stringContaining('whole number') });
  });

  it('a hold on while reading pauses the run: nothing is read, it is not ended, and it carries on once the hold lifts', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1), 'ND-2': todo(2) });
    // Two runs' worth of state, saved by hand: the app restarted with the hold on and nothing read yet.
    w.store.saveTriageRun({ id: 'run-1', createdAt: T(1), maxTickets: 5, maxSpend: 5, state: 'reading', endReason: null, endedAt: null });
    w.store.saveTriageItem(newItem('run-1', 'ND-1', 0));
    w.store.saveTriageItem(newItem('run-1', 'ND-2', 1));
    hold.value = 'twg is signed in as someone else';
    try {
      w.runs.resume();
      await w.runs.settled();
      expect(w.store.triageRuns()[0]?.state).toBe('reading');
      expect(Object.values(itemsOf(w)).map((i) => i.state)).toEqual(['unread', 'unread']);
      expect(w.twg.calls).toEqual([]);
    } finally {
      hold.value = null;
    }
    // The hold lifts (main.ts's setupChanged resumes): the run reads on and works both keys.
    w.runs.resume();
    await ended(w);
    expect(w.twg.calls.length).toBeGreaterThan(0);
    expect(ticketJobs(w).map((j) => j.ticketKey).sort()).toEqual(['ND-1', 'ND-2']);
  });
});

/** A job already in the store, ended without running: another stage's, cancelled, or cleared. */
function oldJob(w: World, id: string, key: string, over: Partial<Job>): void {
  w.store.saveJob({ ...createJob({ id, request: `Triage ${key}`, kind: 'triage', ticketKey: key, repoPath: '', baseBranch: '' }, T(1)), stage: 'done', ...over });
}

describe('tickets that cost no model run (checks 5, 6 and 7)', () => {
  it('a key that already has a job, cancelled or cleared included, is skipped with a link: no read, no job, no claude', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-5': todo(5) });
    oldJob(w, 'old-3', 'ND-3', { closed: { reason: 'cancelled' } });
    oldJob(w, 'old-4', 'nd-4', { cleared: { at: T(2), auto: false } });
    started(w, 'ND-3 ND-4 ND-5');
    await ended(w);
    const items = itemsOf(w);
    expect(items['ND-3']).toMatchObject({ state: 'skipped', jobId: 'old-3' });
    expect(items['ND-3']?.reason).toContain('old-3');
    expect(items['ND-4']).toMatchObject({ state: 'skipped', jobId: 'old-4' });
    expect(items['ND-5']?.state).toBe('done');
    expect(w.store.runsFor('old-3')).toEqual([]);
    expect(w.store.runsFor('old-4')).toEqual([]);
    expect(w.twg.keysRead()).toEqual(['ND-5']);
    expect(claudeRuns()).toBe(1);
    expect(w.store.allJobs().filter((j) => j.ticketKey?.toUpperCase() === 'ND-3')).toHaveLength(1);
  });

  it('an ND in To Peer Review is listed for a chase with no job and no run; an NT in that status is triaged', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-6': todo(1, { status: 'To Peer Review', assignee: 'Sam Reviewer' }), 'NT-7': todo(2, { status: 'To Peer Review' }) });
    started(w, 'ND-6 NT-7');
    await ended(w);
    expect(itemsOf(w)['ND-6']).toMatchObject({ state: 'review-chase', jobId: null, status: 'To Peer Review', assignee: 'Sam Reviewer' });
    expect(itemsOf(w)['ND-6']?.reason).toContain('Sam Reviewer');
    expect(itemsOf(w)['NT-7']?.state).toBe('done');
    expect(ticketJobs(w).map((j) => j.ticketKey)).toEqual(['NT-7']);
    expect(claudeRuns()).toBe(1);
  });

  it('Blocked and Waiting on Customer Care get the light check: no job, no run, and no spend or ticket count', async () => {
    const w = await world(
      { understand: [verdict()] },
      {
        'ND-8': todo(1, { status: 'Blocked', blockers: ['ND-90'], commentAt: '2026-12-20T10:00:00.000Z' }),
        'ND-90': todo(1, { status: 'In Progress' }),
        'ND-9': todo(2, { status: 'Waiting on Customer Care', blockers: ['ND-91'] }),
        'ND-91': todo(1, { status: 'Done' }),
        'NT-10': todo(3, { status: 'blocked' }),
      },
    );
    started(w, 'ND-8 ND-9 NT-10', 1, 0.01);
    await ended(w);
    const items = itemsOf(w);
    expect(items['ND-8']).toMatchObject({ state: 'light', jobId: null, light: { result: 'still-blocked' } });
    expect(items['ND-8']?.light?.why).toContain('ND-90 is In Progress');
    expect(items['ND-8']?.light?.why).toContain('latest comment 2026-12-20');
    expect(items['ND-9']).toMatchObject({ state: 'light', light: { result: 'blocker-resolved' } });
    expect(items['NT-10']).toMatchObject({ state: 'light', light: { result: 'cannot-tell' } });
    expect(w.store.allJobs()).toEqual([]);
    expect(claudeRuns()).toBe(0);
    // They counted for nothing: a limit of one ticket and a cent never stopped the run.
    expect(w.store.triageRuns()[0]?.endReason).toBe('finished: every key worked');
    expect(w.twg.forbidden).toEqual([]);
    expect(new Set(w.twg.calls.map((c) => c.verb))).toEqual(new Set(['jira workitem get', 'jira workitem comment query']));
  });
});

describe('the review list (check 10)', () => {
  const tickets = { 'ND-12': todo(1), 'ND-20': todo(2), 'ND-30': todo(3) };

  it('Approve drafts the verdict card, Correct drafts it from the corrected text keeping the original, Skip drafts nothing; no model is called and nothing is written', async () => {
    const w = await world({ understand: [verdict()] }, tickets);
    started(w, 'ND-12 ND-20 ND-30');
    await ended(w);
    await until('every job done', () => ticketJobs(w).length === 3 && ticketJobs(w).every((j) => j.stage === 'done'), w);
    const runsBefore = claudeRuns();
    expect(ticketJobs(w).every((j) => j.jiraWrites.length === 0)).toBe(true);

    expect(w.runs.approve('run-1', 'ND-12')).toBeNull();
    expect(w.runs.correct('run-1', 'ND-20', 'Reply with the export steps.', 'reply')).toBeNull();
    expect(w.runs.skip('run-1', 'ND-30')).toBeNull();

    await until('the cards drafted', () => ['job-nd-12', 'job-nd-20'].every((id) => w.store.getJob(id)?.jiraWrites.some((x) => x.id.startsWith('verdict-'))), w);
    const card = (id: string) => w.store.getJob(id)?.jiraWrites.find((x) => x.id.startsWith('verdict-'));
    expect(card('job-nd-12')).toMatchObject({ state: 'proposed', ticket: 'ND-12', kind: 'comment' });
    expect(card('job-nd-12')?.value).toContain('Hand it to the dev team.');
    expect(card('job-nd-20')?.value).toContain('Reply with the export steps.');
    expect(card('job-nd-20')?.value).not.toContain('Hand it to the dev team.');
    expect(w.store.getJob('job-nd-20')?.triageReview).toMatchObject({ by: 'Nick Ward', original: { verdict: 'code-fix', nextStep: 'Hand it to the dev team.' } });
    expect(w.store.getJob('job-nd-30')?.jiraWrites).toEqual([]);
    expect(w.store.getJob('job-nd-30')?.triageReview).toBeUndefined();
    const items = itemsOf(w);
    expect([items['ND-12']?.review, items['ND-20']?.review, items['ND-30']?.review]).toEqual(['approved', 'approved', 'skipped']);
    expect(items['ND-20']?.correction).toEqual({ verdict: 'reply', nextStep: 'Reply with the export steps.' });
    expect(items['ND-12']?.drafted).toBe(true);
    expect(items['ND-30']?.drafted).toBe(false);
    // Nothing was written to Jira (the cards wait for approval), and no model ran for any of it.
    expect(w.twg.forbidden).toEqual([]);
    expect(claudeRuns()).toBe(runsBefore);
    // A row decided once can't be decided again, and one that isn't triaged yet can't be approved.
    expect(w.runs.approve('run-1', 'ND-12')).toMatch(/already been decided/);
    expect(w.runs.skip('run-1', 'ND-12')).toMatch(/already been decided/);
    expect(w.runs.approve('run-1', 'ND-99')).toMatch(/No ND-99/);
    expect(w.runs.correct('run-1', 'ND-30', '  ', undefined)).toMatch(/Type the next step/);
  });

  it('approving a code fix carries on only that ticket: its own which-repo card, no job yet, nothing for a corrected-away or skipped one (checks 1, 3, 4 and 6)', async () => {
    const w = await world({ understand: [verdict()] }, tickets);
    started(w, 'ND-12 ND-20 ND-30');
    await ended(w);
    await until('every job done', () => ticketJobs(w).length === 3 && ticketJobs(w).every((j) => j.stage === 'done'), w);
    // Before any approval nothing carries on: no card, no job, nothing handed on.
    expect(ticketJobs(w).every((j) => j.waiting === null && (j.handedOn ?? null) === null)).toBe(true);

    expect(w.runs.approve('run-1', 'ND-12')).toBeNull();
    expect(w.runs.correct('run-1', 'ND-20', 'Reply with the export steps.', 'reply')).toBeNull();
    expect(w.runs.skip('run-1', 'ND-30')).toBeNull();

    // This world has no product port, so the repo isn't certain: the approved code fix asks which repo, on its own job only.
    await until('the which-repo card on ND-12', () => w.store.getJob('job-nd-12')?.waiting?.kind === 'triage-repo', w);
    await new Promise((r) => setTimeout(r, 300));
    expect(w.store.getJob('job-nd-20')?.waiting).toBeNull();
    expect(w.store.getJob('job-nd-30')?.waiting).toBeNull();
    expect(w.store.getJob('job-nd-30')?.triageReview).toBeUndefined();
    // Still a triage run's jobs only: no ticket job was added for any of them, and nothing was written to Jira.
    expect(w.store.allJobs().filter((j) => j.kind === 'ticket')).toEqual([]);
    expect(w.store.getJob('job-nd-12')?.handedOn ?? null).toBeNull();
    expect(w.twg.forbidden).toEqual([]);
    // Approving the same row again is refused, so no second card or start.
    expect(w.runs.approve('run-1', 'ND-12')).toMatch(/already been decided/);
  });

  it('approving while a run is going only records it: the card is drafted when the run ends', async () => {
    const w = await world({ understand: [verdict(), verdict({ sleepMs: 1500 })] }, { 'ND-12': todo(1), 'ND-20': todo(2) });
    started(w, 'ND-12 ND-20');
    await until('the first to be done', () => itemsOf(w)['ND-12']?.state === 'done' && itemsOf(w)['ND-20']?.state === 'running', w);
    expect(w.runs.approve('run-1', 'ND-12')).toBeNull();
    expect(itemsOf(w)['ND-12']).toMatchObject({ review: 'approved', drafted: false });
    expect(w.store.getJob('job-nd-12')?.jiraWrites).toEqual([]);
    expect(w.twg.calls.filter((c) => c.key === 'ND-12')).toHaveLength(1);

    await ended(w);
    await until('the card drafted at the end', () => w.store.getJob('job-nd-12')?.jiraWrites.some((x) => x.id.startsWith('verdict-')) === true, w);
    expect(itemsOf(w)['ND-12']?.drafted).toBe(true);
    expect(w.twg.forbidden).toEqual([]);
  });
});

describe('Stop (check 11)', () => {
  it('ends the run "stopped: by you", starts nothing more, and leaves the running job to finish', async () => {
    const w = await world({ understand: [verdict({ sleepMs: 1500 })] }, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3) });
    started(w, 'ND-1 ND-2 ND-3');
    await until('the first job to run', () => w.store.getJob('job-nd-1')?.running === true, w);
    expect(w.runs.stop()).toBeNull();
    expect(w.store.triageRuns()[0]).toMatchObject({ state: 'ended', endReason: 'stopped: by you' });
    expect(w.runs.stop()).toMatch(/No triage run/);
    // It is not cancelled: it carries on to its verdict, and its row follows it.
    await until('the running job to finish', () => w.store.getJob('job-nd-1')?.stage === 'done', w);
    await until('its row to follow', () => itemsOf(w)['ND-1']?.state === 'done', w);
    expect(w.store.getJob('job-nd-1')).toMatchObject({ closed: null, outcome: { kind: 'verdict' } });
    expect(ticketJobs(w)).toHaveLength(1);
    expect([itemsOf(w)['ND-2']?.state, itemsOf(w)['ND-3']?.state]).toEqual(['not-started', 'not-started']);
    // A second run can start now.
    expect(w.runs.start('ND-2', '5', '5')).toMatchObject({ id: expect.any(String) });
  });

  it('is refused for a second run while one is going', async () => {
    const w = await world({ understand: [verdict({ sleepMs: 800 })] }, { 'ND-1': todo(1) });
    started(w, 'ND-1');
    expect(w.runs.start('ND-2', '5', '5')).toMatchObject({ refused: expect.stringContaining('already going') });
    await ended(w);
  });
});

describe('a restart (check 12)', () => {
  it('reads back identically, carries on with the next key, and never gives an item with a job a second one', async () => {
    const script = { understand: [verdict({ sleepMs: 700 })] };
    const w = await world(script, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3) });
    started(w, 'ND-1 ND-2 ND-3');
    await until('the first job to run', () => w.store.getJob('job-nd-1')?.running === true, w);
    // The review list's state too: approve is recorded against a row, as it would be.
    const before = { runs: w.store.triageRuns(), items: w.store.triageItems('run-1') };
    expect(before.items.map((i) => i.state)).toEqual(['running', 'queued', 'queued']);

    w.runs.halt();
    await w.runs.settled();
    w.runner.stop();
    w.store.close();

    // The list reads back exactly as it was left, before anything starts again.
    const peek = new Store(join(root, 'jobs.sqlite'));
    expect({ runs: peek.triageRuns(), items: peek.triageItems('run-1') }).toEqual(before);
    peek.close();

    const again = await world(script, {});
    again.runs.resume();
    await ended(again);
    expect(again.store.triageRuns()[0]).toMatchObject({ state: 'ended', endReason: 'finished: every key worked' });
    // The job the app stopped under asks to be resumed (no repo, so the Runner stops it as Interrupted): it parks its row and the
    // run carries on with the next key, never giving ND-1 a second job.
    const items = itemsOf(again);
    expect(items['ND-1']).toMatchObject({ state: 'parked', jobId: 'job-nd-1' });
    expect(items['ND-1']?.reason).toMatch(/^stopped: Interrupted/);
    expect([items['ND-2']?.state, items['ND-3']?.state]).toEqual(['done', 'done']);
    expect(again.store.allJobs().filter((j) => j.kind === 'triage').map((j) => j.ticketKey).sort()).toEqual(['ND-1', 'ND-2', 'ND-3']);
    // Nick resumes it: its row follows it to done.
    expect(again.runner.dispatch('job-nd-1', { type: 'Resume' })).toBeNull();
    await until('the resumed job to finish and its row to follow', () => itemsOf(again)['ND-1']?.state === 'done', again);
    expect(again.store.allJobs().filter((j) => j.kind === 'triage')).toHaveLength(3);
    // The second app made no Jira read of its own: every key had been read before the restart.
    expect(again.twg.calls).toEqual([]);
  });

  it('an item recorded as running whose job was never added is added with the same id, once', async () => {
    const w = await world({ understand: [verdict()] }, {});
    const run: TriageRun = { id: 'run-1', createdAt: T(1), maxTickets: 5, maxSpend: 5, state: 'running', endReason: null, endedAt: null };
    w.store.saveTriageRun(run);
    w.store.saveTriageItem({ ...newItem('run-1', 'ND-1', 0), state: 'running', jobId: 'job-nd-1', title: 'Export drops a row', status: 'To Do', created: T(1) });
    w.store.saveTriageItem({ ...newItem('run-1', 'ND-2', 1), state: 'queued', title: 'Another', status: 'To Do', created: T(2) });
    w.runs.resume();
    w.runs.resume();
    await ended(w);
    expect(w.store.allJobs().map((j) => j.id).sort()).toEqual(['job-nd-1', 'job-nd-2']);
    expect(w.store.getJob('job-nd-1')?.title).toContain('Export drops a row');
    expect(Object.values(itemsOf(w)).map((i) => i.state)).toEqual(['done', 'done']);
  });
});

describe('no Jira write and no repo change during a run (check 9)', () => {
  it('the run’s code runs no twg verb but get and comment query, calls no model, and touches no repo', () => {
    const run = readFileSync('src/runner/triagerun.ts', 'utf8');
    expect(run).not.toMatch(/\b(startClaude|assess|checkModel)\(/);
    expect(run).not.toMatch(/\bexec\(|spawn|execFile|twgJson|writeJira|\bfetch\(/);
    expect(run).not.toMatch(/comment create|workitem (update|transition|create|edit)|--internal/);
    expect(run).not.toMatch(/worktree|git\b|registerRepo|cloneRepo|saveJiraWrite|JiraWriteApproved/i);
    // Its reads are the three the work-item module names, and that module's new reads are get and comment query alone.
    const imports = /from '\.\/workitems\.js'/.exec(run);
    expect(imports).not.toBeNull();
    expect(run).toMatch(/import \{ latestCommentAt, readStatus, readTriageFacts \} from '\.\/workitems\.js'/);
    const items = readFileSync('src/runner/workitems.ts', 'utf8');
    const reads = items.slice(items.indexOf('export const TRIAGE_FIELDS'), items.indexOf("/** A search's answer for the window"));
    const verbs = [...reads.matchAll(/twgJson\(exec, \[([^\]]*)\]/g)].map((m) => (m[1] as string).split(',').slice(0, 4).map((s) => s.trim().replace(/'/g, '')).join(' '));
    expect(verbs.length).toBe(3);
    for (const v of verbs) expect(v).toMatch(/^jira workitem (get|comment query)/);
  });

  it('a job it adds is the one "Triage this ticket" makes: no repo, kind triage, marked bulk', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1) });
    started(w, 'ND-1');
    await ended(w);
    expect(w.store.getJob('job-nd-1')).toMatchObject({ kind: 'triage', ticketKey: 'ND-1', request: 'Triage ND-1', repoPath: '', baseBranch: '', bulk: true, title: 'ND-1 · Summary of ND-1' });
    // The one claude the run's own call sites start is the Runner's step run; the run itself added none (see no-new-model-call.test.ts).
    expect(claudeRuns()).toBe(1);
    expect(existsSync(join(root, 'data', 'repos.json'))).toBe(false);
    writeFileSync(join(root, 'unused'), '');
  });
});

describe('a run started from a ticked list (checks 8 and 10)', () => {
  const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `${i % 2 === 0 ? 'ND' : 'NT'}-${1000 + i}`);

  it('startKeys takes 120 keys in the order given, past the 50 a paste allows, and starts the run', async () => {
    const w = await world({ understand: [verdict()] }, {});
    const keys = many(120);
    const said = w.runs.startKeys(keys, '10', '5');
    expect(said).toEqual({ id: 'run-1' });
    expect(w.store.triageRuns()).toHaveLength(1);
    expect(w.store.triageRuns()[0]).toMatchObject({ maxTickets: 10, maxSpend: 5 });
    expect(w.store.triageItems('run-1').map((i) => i.key)).toEqual(keys);
    expect(w.store.triageItems('run-1').map((i) => i.position)).toEqual(keys.map((_, i) => i));
  });

  it('a paste of 51 keys is still refused with the 50 limit, and saves nothing', async () => {
    const w = await world({ understand: [verdict()] }, {});
    const said = w.runs.start(many(51).join(' '), '10', '5');
    expect(said).toEqual({ refused: "That's 51 keys: 50 at most in a run." });
    expect(w.store.triageRuns()).toEqual([]);
    expect(w.store.triageItems('run-1')).toEqual([]);
  });

  it('refuses a bad key, an empty list, a non-list, bad limits and the hold, saving nothing', async () => {
    const w = await world({ understand: [verdict()] }, {});
    expect(w.runs.startKeys(['ND-1', 'foo'], '10', '5')).toEqual({ refused: "'foo' isn't an ND or NT ticket key, like ND-123" });
    expect(w.runs.startKeys(['ND-1', 'AB-2'], '10', '5')).toMatchObject({ refused: expect.stringContaining('AB-2') });
    expect(w.runs.startKeys([], '10', '5')).toEqual({ refused: 'Tick at least one ticket.' });
    expect(w.runs.startKeys('ND-1', '10', '5')).toEqual({ refused: 'No ticket keys were sent.' });
    expect(w.runs.startKeys(['ND-1'], '0', '5')).toEqual({ refused: 'Max tickets is a whole number, 1 or more.' });
    hold.value = 'twg is signed in as someone else: confirm it on Setup';
    try {
      expect(w.runs.startKeys(['ND-1'], '10', '5')).toEqual({ refused: 'twg is signed in as someone else: confirm it on Setup' });
    } finally {
      hold.value = null;
    }
    expect(w.store.triageRuns()).toEqual([]);
    expect(w.store.triageItems('run-1')).toEqual([]);
    expect(w.twg.calls).toEqual([]);
  });

  it('a second run while one is active is refused and adds no items', async () => {
    const w = await world({ understand: [verdict({ sleepMs: 300 })] }, { 'ND-1': todo(1) });
    expect(w.runs.startKeys(['ND-1'], '10', '5')).toEqual({ id: 'run-1' });
    const again = w.runs.startKeys(['ND-2', 'ND-3'], '10', '5');
    expect(again).toEqual({ refused: 'A triage run is already going: stop it, or wait for it to end.' });
    expect(w.runs.start('ND-4', '10', '5')).toEqual({ refused: 'A triage run is already going: stop it, or wait for it to end.' });
    expect(w.store.triageItems('run-1').map((i) => i.key)).toEqual(['ND-1']);
    await ended(w);
  });

  it('then behaves as a pasted run: oldest first, the ticket limit stops it, only get and comment query are made', async () => {
    const tickets: Tickets = { 'ND-30': todo(3), 'ND-12': todo(1), 'NT-5': todo(2), 'ND-20': todo(4) };
    const w = await world({ understand: [verdict()] }, tickets);
    // The list's order is oldest first, as Jira gave it; the run orders by created itself, whatever order the keys come in.
    expect(w.runs.startKeys(['ND-30', 'ND-12', 'NT-5', 'ND-20'], '2', '5')).toEqual({ id: 'run-1' });
    await ended(w);
    expect(w.store.triageRuns()[0]).toMatchObject({ state: 'ended', endReason: 'stopped: ticket limit (2)' });
    expect(ticketJobs(w).map((j) => j.ticketKey).sort()).toEqual(['ND-12', 'NT-5']);
    const items = itemsOf(w);
    expect([items['ND-12']?.state, items['NT-5']?.state, items['ND-30']?.state, items['ND-20']?.state]).toEqual(['done', 'done', 'not-started', 'not-started']);
    expect(claudeRuns()).toBe(2);
    expect(w.twg.forbidden).toEqual([]);
    expect([...new Set(w.twg.calls.map((c) => c.verb))]).toEqual(['jira workitem get']);
  });

  it('an unticked ticket is never read or run: only the keys sent are in the run', async () => {
    const w = await world({ understand: [verdict()] }, { 'ND-1': todo(1), 'ND-2': todo(2), 'ND-3': todo(3) });
    expect(w.runs.startKeys(['ND-1', 'ND-3'], '10', '5')).toEqual({ id: 'run-1' });
    await ended(w);
    expect(ticketJobs(w).map((j) => j.ticketKey).sort()).toEqual(['ND-1', 'ND-3']);
    expect(w.twg.keysRead().sort()).toEqual(['ND-1', 'ND-3']);
  });
});
