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
