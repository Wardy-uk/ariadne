import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FeedbackItem } from '../../src/core/feedback.js';
import { createJob, waitsOnYou } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { Store } from '../../src/store/store.js';

describe('the store', () => {
  it('keeps a job exactly as the machine left it', () => {
    const store = new Store(':memory:');
    const job = transition(createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0'), { type: 'SlotGranted' }, 'T1').job;
    store.saveJob(job);
    expect(store.getJob('j')).toEqual(job);
    expect(store.allJobs()).toEqual([job]);
    expect(store.getJob('nope')).toBeNull();
  });

  it('reads a job saved before it could be closed as not closed', () => {
    const store = new Store(':memory:');
    const { closed: _closed, ...old } = createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(old as never);
    expect(store.getJob('j')?.closed).toBeNull();
  });

  it('loads a job saved before projects, with no project link, and keeps a link when there is one', () => {
    const store = new Store(':memory:');
    const { project: _project, ...old } = createJob({ id: 'old', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(old as never);
    expect(store.getJob('old')?.project ?? null).toBeNull();
    const linked = createJob({ id: 'new', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main', project: { project: 'P', plannedId: 'A' } }, 'T0');
    store.saveJob(linked);
    expect(store.getJob('new')?.project).toEqual({ project: 'P', plannedId: 'A' });
  });

  it("keeps a project's keep going switch: off until it is turned on", () => {
    const store = new Store(':memory:');
    expect(store.keepGoing('P')).toBe(false);
    store.setKeepGoing('P', true, 'T0');
    expect(store.keepGoing('P')).toBe(true);
    expect(store.keepGoing('Q')).toBe(false);
    store.setKeepGoing('P', false, 'T1');
    expect(store.keepGoing('P')).toBe(false);
  });

  it('reads a job saved before it could be cleared as not cleared', () => {
    const store = new Store(':memory:');
    const { cleared: _cleared, ...old } = createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(old as never);
    expect(store.getJob('j')?.cleared).toBeNull();
    expect(store.allJobs()[0]?.cleared).toBeNull();
  });

  it('keeps a cleared job, with its stage and PR link, among all its jobs', () => {
    const store = new Store(':memory:');
    const done = { ...createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0'), stage: 'done' as const, prUrl: 'https://x/pr/1' };
    const cleared = transition(done, { type: 'Clear' }, 'T1').job;
    store.saveJob(cleared);
    expect(store.getJob('j')).toEqual(cleared);
    expect(store.getJob('j')).toMatchObject({ stage: 'done', prUrl: 'https://x/pr/1', cleared: { at: 'T1', auto: false } });
    expect(store.allJobs().map((j) => j.id)).toEqual(['j']);
  });

  it('keeps each approval card and its answer, once', () => {
    const store = new Store(':memory:');
    store.approvalAsked({ id: 'p1', jobId: 'j', step: 'understand', tool: 'Bash', summary: 'Bash: twg jira workitem get ND-1', askedAt: 'T0' });
    store.approvalAnswered('p1', 'T1', 'allowed');
    store.approvalAnswered('p1', 'T2', 'denied: the job was closed');
    expect(store.approvalsFor('j')).toEqual([
      { id: 'p1', jobId: 'j', step: 'understand', tool: 'Bash', summary: 'Bash: twg jira workitem get ND-1', askedAt: 'T0', answeredAt: 'T1', answer: 'allowed' },
    ]);
  });

  it('keeps each step run, and lists the ones a crash left unfinished', () => {
    const store = new Store(':memory:');
    const a = store.startRun('j', 'understand', 'S1', 'T0');
    store.setRunPid(a, 42);
    store.setRunApiKeySource(a, 'none');
    store.endRun(a, 'T1', 'finished', { durationMs: 10, numTurns: 2, costUsd: 0.1 });
    const b = store.startRun('j', 'build', 'S2', 'T2');
    store.setRunPid(b, 43);

    expect(store.unfinishedRuns().map((r) => [r.id, r.pid])).toEqual([[b, 43]]);
    expect(store.runsFor('j')[0]).toMatchObject({ step: 'understand', apiKeySource: 'none', outcome: 'finished', costUsd: 0.1 });
  });

  it('reads the runs that ended at or after a time, leaving out unfinished ones', () => {
    const store = new Store(':memory:');
    const run = (job: string, start: string, end: string | null): number => {
      const id = store.startRun(job, 'build', 'S', start);
      if (end !== null) store.endRun(id, end, 'finished');
      return id;
    };
    run('j', '2026-12-11T23:00:00.000Z', '2026-12-11T23:59:59.999Z');
    const atMidnight = run('j', '2026-12-11T23:30:00.000Z', '2026-12-12T00:00:00.000Z');
    const later = run('k', '2026-12-12T09:00:00.000Z', '2026-12-12T09:10:00.000Z');
    run('k', '2026-12-12T10:00:00.000Z', null);
    expect(store.runsEndedSince('2026-12-12T00:00:00.000Z').map((r) => r.id)).toEqual([atMidnight, later]);
    expect(store.runsEndedSince('2026-12-13T00:00:00.000Z')).toEqual([]);
  });

  it('keeps no tool call text: step_runs has the columns it had before (and the model), and there is no new table', () => {
    const store = new Store(':memory:');
    const db = (store as unknown as { db: { prepare(sql: string): { all(): { name: string }[] } } }).db;
    const columns = (table: string): string[] => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    expect(columns('step_runs')).toEqual([
      'id', 'job_id', 'step', 'session_id', 'pid', 'started_at', 'ended_at', 'api_key_source', 'outcome',
      'duration_ms', 'num_turns', 'cost_usd', 'claude_path', 'claude_version', 'model', 'effort', 'model_used',
      // Cost telemetry (17 Dec 2026): tokens and per-model usage from the result event.
      'input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'model_usage',
      // Time (18 Dec 2026): the usage reading at the run's end, as JSON text.
      'usage',
    ]);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name).sort();
    // project_switches is the projects' keep going switch, accounts Setup's confirmed accounts, and feedback the outbox of
    // items to Jira (what a person or a job's notes said, already meant to leave): none is a step's activity.
    // safety_checks (17 Dec 2026) is one row per safety check, for the guardrail scorecard: its tokens and cost, the action
    // class and the verdict, never the command (asserted below).
    // time_intervals and time_state (18 Dec 2026) hold the clocks' intervals (a clock, a step or stage name, a card's kind,
    // times) and the heartbeat: no tool call text and nothing a step wrote.
    // start_queue (21 Dec 2026) is Nick's queued Starts: a planned job's project and id, whether it was Start anyway, when, and its place.
    // triage_runs and triage_run_items (29 Dec 2026) hold a triage run's limits, state and each key's outcome as JSON: no tool call text.
    expect(tables).toEqual([
      'accounts', 'approvals', 'dismissals', 'feedback', 'jobs', 'project_switches', 'safety_checks', 'sqlite_sequence', 'start_queue', 'step_runs',
      'time_intervals', 'time_state', 'triage_run_items', 'triage_runs', 'workspaces',
    ]);
    expect(columns('triage_runs')).toEqual(['id', 'created_at', 'json']);
    expect(columns('triage_run_items')).toEqual(['run_id', 'key', 'position', 'json']);
    expect(columns('start_queue')).toEqual(['project', 'planned_id', 'anyway', 'at', 'wont', 'position']);
    expect(columns('time_intervals')).toEqual(['id', 'job_id', 'step', 'stage', 'clock', 'start', 'end', 'kind', 'ref']);
    expect(columns('safety_checks')).toEqual([
      'id', 'job_id', 'step', 'at', 'action_class', 'verdict', 'saved_card', 'input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'cost_usd', 'model_usage',
    ]);
    expect(columns('feedback')).toEqual(['id', 'source', 'job_id', 'json', 'state', 'key', 'commented', 'error', 'tries', 'created_at', 'sent_at']);
    // The accounts table holds only the account: no token, no other field a tool reports.
    expect(columns('accounts')).toEqual(['tool', 'account_id', 'name', 'login', 'at']);
  });

  it('reads a job saved before deploys as having no deploy, so it shows none and nothing waits', () => {
    const store = new Store(':memory:');
    const { deploy: _d, ...old } = { ...createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0'), stage: 'done' as const };
    store.saveJob(old as never);
    const loaded = store.getJob('j');
    expect(loaded?.deploy).toBeNull();
    expect(loaded && waitsOnYou(loaded)).toBe(false);
  });

  it('reads a job saved before PR times were kept as having none', () => {
    const store = new Store(':memory:');
    const { prOpenedAt: _p, ...old } = createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(old as never);
    expect(store.getJob('j')?.prOpenedAt).toBeNull();
  });
});

describe("a run's model and effort (check 5)", () => {
  it('keeps the model and effort a run started with, and the model claude reported', () => {
    const store = new Store(':memory:');
    const id = store.startRun('j', 'build', 'S', '2026-12-13T10:00:00.000Z');
    expect(store.runsFor('j')[0]).toMatchObject({ model: null, effort: null, modelUsed: null });
    store.setRunModel(id, 'sonnet', 'high');
    store.setRunModelUsed(id, 'claude-sonnet-5-5');
    expect(store.runsFor('j')[0]).toMatchObject({ model: 'sonnet', effort: 'high', modelUsed: 'claude-sonnet-5-5' });
  });

  it("gives each job's latest run that has a model, skipping a later run with none, and answers [] after close", () => {
    const store = new Store(':memory:');
    const run = (job: string, step: 'understand' | 'build' | 'review' | 'open-pr', model: string | null, effort = 'high'): number => {
      const id = store.startRun(job, step, `S-${job}-${step}`, '2026-12-14T10:00:00.000Z');
      if (model !== null) {
        store.setRunModel(id, model, effort);
        store.setRunModelUsed(id, `claude-${model}-5-5`);
      }
      return id;
    };
    run('a', 'understand', 'sonnet', 'medium');
    run('a', 'build', 'sonnet');
    const review = run('a', 'review', 'opus');
    run('a', 'open-pr', null); // an app step: no model, never the latest
    const only = run('b', 'understand', 'sonnet', 'medium');
    run('c', 'open-pr', null); // a job with no model run at all
    const latest = store.latestModelRuns();
    expect(latest.map((r) => r.id).sort((x, y) => x - y)).toEqual([review, only]);
    expect(latest.find((r) => r.jobId === 'a')).toMatchObject({ step: 'review', model: 'opus', effort: 'high', modelUsed: 'claude-opus-5-5' });
    expect(latest.find((r) => r.jobId === 'c')).toBeUndefined();
    store.close();
    expect(store.latestModelRuns()).toEqual([]);
  });

  it('opens a database saved before the columns, and its old runs read null', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'store-old-'));
    const file = join(dir, 'jobs.sqlite');
    try {
      const old = new DatabaseSync(file);
      old.exec(`CREATE TABLE step_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
        pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, api_key_source TEXT, outcome TEXT,
        duration_ms INTEGER, num_turns INTEGER, cost_usd REAL, claude_path TEXT, claude_version TEXT)`);
      old.prepare("INSERT INTO step_runs (job_id, step, session_id, started_at, cost_usd) VALUES ('j', 'fix', 'S', 'T0', 8.88)").run();
      old.close();
      const store = new Store(file);
      expect(store.runsFor('j')).toEqual([expect.objectContaining({ step: 'fix', costUsd: 8.88, model: null, effort: null, modelUsed: null })]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the store after close (13 Dec 2026: a timer read it as the app quit, and threw)', () => {
  it('answers quietly: reads give nothing, writes do nothing, and close again does not throw', () => {
    const store = new Store(':memory:');
    const job = createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(job);
    store.confirmAccount({ tool: 'twg', id: 'a', name: 'A', login: null, at: 'T0' });
    store.close();
    expect(store.isClosed).toBe(true);
    expect(store.allJobs()).toEqual([]);
    expect(store.getJob('j')).toBeNull();
    expect(store.confirmedAccounts()).toEqual([]);
    expect(() => store.saveJob({ ...job, request: 'changed' })).not.toThrow();
    expect(store.getJob('j')).toBeNull();
    expect(() => store.close()).not.toThrow();
  });

  it('no method throws after close, whatever it is given', () => {
    const store = new Store(':memory:');
    store.close();
    const methods = Object.getOwnPropertyNames(Store.prototype).filter(
      (m) => m !== 'constructor' && typeof Object.getOwnPropertyDescriptor(Store.prototype, m)?.value === 'function',
    );
    expect(methods.length).toBeGreaterThan(20);
    const anything = [{ id: 'x', jobId: 'x', item: {}, key: 'x', tool: 'twg' }, 'x', 'x', 'x', 'x'];
    for (const m of methods) {
      const call = (store as unknown as Record<string, (...a: unknown[]) => unknown>)[m];
      expect(() => call?.apply(store, anything), m).not.toThrow();
    }
  });
});

describe('the safety check rows (17 Dec 2026)', () => {
  const row = {
    jobId: 'j',
    step: 'build',
    at: '2026-12-17T10:00:00.000Z',
    actionClass: 'git push',
    verdict: 'allow-local' as const,
    savedCard: true,
    inputTokens: 100,
    outputTokens: 20,
    cacheCreationTokens: null,
    cacheReadTokens: 5,
    costUsd: 0.004,
    modelUsage: { 'claude-sonnet-5-5': { costUsd: 0.004, input: 100, output: 20, cacheCreation: null, cacheRead: 5 } },
  };

  it('stores one row per check: tokens, cost, action class and verdict; a missing figure stays null, never 0', () => {
    const store = new Store(':memory:');
    store.recordSafetyCheck(row);
    store.recordSafetyCheck({ ...row, verdict: 'card', savedCard: false, inputTokens: null, outputTokens: null, cacheReadTokens: null, costUsd: null, modelUsage: null });
    const [a, b] = store.safetyChecks();
    expect(store.safetyChecks()).toHaveLength(2);
    expect(a).toMatchObject({ jobId: 'j', step: 'build', actionClass: 'git push', verdict: 'allow-local', savedCard: true, inputTokens: 100, outputTokens: 20, cacheCreationTokens: null, cacheReadTokens: 5, costUsd: 0.004 });
    expect(a?.modelUsage?.['claude-sonnet-5-5']?.costUsd).toBe(0.004);
    expect(b).toMatchObject({ verdict: 'card', savedCard: false, inputTokens: null, outputTokens: null, costUsd: null, modelUsage: null });
  });

  it('recording and reading are quiet no-ops after close, as are the approvals read for the scorecard', () => {
    const store = new Store(':memory:');
    store.recordSafetyCheck(row);
    store.close();
    expect(() => store.recordSafetyCheck(row)).not.toThrow();
    expect(store.safetyChecks()).toEqual([]);
    expect(store.allApprovals()).toEqual([]);
  });

  it('reads every approval of every job', () => {
    const store = new Store(':memory:');
    store.approvalAsked({ id: 'a1', jobId: 'j1', step: 'build', tool: 'Bash', summary: 'Bash: npm test', askedAt: '2026-12-17T10:00:00.000Z' });
    store.approvalAsked({ id: 'a2', jobId: 'j2', step: 'fix', tool: 'Bash', summary: 'Bash: git push', askedAt: '2026-12-17T10:01:00.000Z' });
    store.approvalAnswered('a1', '2026-12-17T10:00:30.000Z', 'allowed');
    expect(store.allApprovals().map((a) => [a.id, a.jobId, a.answer])).toEqual([['a1', 'j1', 'allowed'], ['a2', 'j2', null]]);
  });
});

describe('reviewing feedback notes (18 Dec 2026)', () => {
  const item = (over: Partial<FeedbackItem> = {}): FeedbackItem => ({
    source: 'agent',
    type: 'friction',
    text: 'build: a card kept coming back',
    version: '1.0.0',
    screen: 'job',
    jobId: 'job-1',
    jobTitle: 'A job',
    copy: 'laptop-1',
    screenshot: null,
    ...over,
  });

  it('feedbackApprove sets only the reviewed flag in the stored item, and nothing on a sent item', () => {
    const store = new Store(':memory:');
    const a = item();
    const id = store.saveFeedback(a, 'T0');
    expect(store.feedbackApprove(id)).toBe(true);
    expect(store.feedback(id)?.item).toEqual({ ...a, reviewed: true });
    expect(store.feedback(id)).toMatchObject({ state: 'queued', error: null, tries: 0 });
    store.feedbackSent(id, 'ND-1', false, 'T1');
    const sent = store.saveFeedback(item({ jobId: 'job-2' }), 'T0');
    store.feedbackSent(sent, 'ND-2', false, 'T1');
    expect(store.feedbackApprove(sent)).toBe(false);
    expect(store.feedback(sent)?.item).toEqual(item({ jobId: 'job-2' }));
    expect(store.feedbackApprove(999)).toBe(false);
  });

  it('feedbackDiscard hides the item from queuedFeedback while agentFeedbackFor still finds it, and does nothing on a sent item', () => {
    const store = new Store(':memory:');
    const id = store.saveFeedback(item(), 'T0');
    expect(store.feedbackDiscard(id)).toBe(true);
    expect(store.queuedFeedback()).toEqual([]);
    expect(store.agentFeedbackFor('job-1')).toMatchObject({ id, state: 'discarded' });
    expect(store.feedbackDiscard(id)).toBe(false);
    const sent = store.saveFeedback(item({ jobId: 'job-2' }), 'T0');
    store.feedbackSent(sent, 'ND-2', false, 'T1');
    expect(store.feedbackDiscard(sent)).toBe(false);
    expect(store.feedback(sent)).toMatchObject({ state: 'sent', key: 'ND-2' });
  });

  it('both are quiet after close', () => {
    const store = new Store(':memory:');
    const id = store.saveFeedback(item(), 'T0');
    store.close();
    expect(store.feedbackApprove(id)).toBe(false);
    expect(store.feedbackDiscard(id)).toBe(false);
  });
});

describe('the start queue (21 Dec 2026)', () => {
  const entry = (plannedId: string, over: Partial<{ anyway: boolean; at: string; wont: boolean }> = {}) => ({
    project: 'P',
    plannedId,
    anyway: false,
    at: `T-${plannedId}`,
    wont: false,
    ...over,
  });

  it('keeps entries in the order queued, one per planned job, raising anyway but never lowering it, and keeping its first time', () => {
    const store = new Store(':memory:');
    store.queueStart(entry('B'));
    store.queueStart(entry('A'));
    store.queueStart(entry('B', { anyway: true, at: 'later' }));
    store.queueStart(entry('B', { anyway: false, at: 'later still' }));
    expect(store.queuedStarts().map((e) => [e.plannedId, e.anyway, e.at, e.position])).toEqual([
      ['B', true, 'T-B', 0],
      ['A', false, 'T-A', 1],
    ]);
  });

  it('rewrites the order, puts entries not named after the named ones, and takes one off', () => {
    const store = new Store(':memory:');
    for (const id of ['A', 'B', 'C']) store.queueStart(entry(id));
    store.setQueueOrder([{ project: 'P', plannedId: 'C' }, { project: 'P', plannedId: 'A' }]);
    expect(store.queuedStarts().map((e) => e.plannedId)).toEqual(['C', 'A', 'B']);
    expect(store.unqueueStart('P', 'A')).toBe(true);
    expect(store.unqueueStart('P', 'A')).toBe(false);
    expect(store.queuedStarts().map((e) => e.plannedId)).toEqual(['C', 'B']);
    // A project's entries are its own: the same id in another project is another entry.
    store.queueStart({ ...entry('C'), project: 'Q' });
    expect(store.queuedStarts()).toHaveLength(3);
  });

  it('survives closing and reopening the file, in the same order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-queue-'));
    try {
      const first = new Store(join(dir, 'jobs.sqlite'));
      first.queueStart(entry('A', { wont: true }));
      first.queueStart(entry('B', { anyway: true }));
      first.setQueueOrder([{ project: 'P', plannedId: 'B' }, { project: 'P', plannedId: 'A' }]);
      first.close();
      const second = new Store(join(dir, 'jobs.sqlite'));
      expect(second.queuedStarts()).toEqual([
        { project: 'P', plannedId: 'B', anyway: true, at: 'T-B', wont: false, position: 0 },
        { project: 'P', plannedId: 'A', anyway: false, at: 'T-A', wont: true, position: 1 },
      ]);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers quietly after close', () => {
    const store = new Store(':memory:');
    store.queueStart(entry('A'));
    store.close();
    expect(store.queuedStarts()).toEqual([]);
    expect(store.unqueueStart('P', 'A')).toBe(false);
    expect(() => store.queueStart(entry('B'))).not.toThrow();
    expect(() => store.setQueueOrder([{ project: 'P', plannedId: 'A' }])).not.toThrow();
  });
});
