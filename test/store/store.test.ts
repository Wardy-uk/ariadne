import { describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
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
});
