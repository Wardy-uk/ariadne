// The text commands, against a store and a stand-in runner that feeds events to the machine and saves the job.

import { describe, expect, it } from 'vitest';
import { control } from '../src/control.js';
import { type Job, createJob } from '../src/core/job.js';
import { type JobEvent, transition } from '../src/core/machine.js';
import type { Runner } from '../src/runner/runner.js';
import { Store } from '../src/store/store.js';

const AT = '2026-12-12T10:00:00.000Z';

function setup(jobs: Job[]): { run: (line: string) => Promise<string>; store: Store } {
  const store = new Store(':memory:');
  for (const j of jobs) store.saveJob(j);
  const runner = {
    dispatch(jobId: string, event: JobEvent): string | null {
      const job = store.getJob(jobId);
      if (!job) return `no job ${jobId}`;
      const t = transition(job, event, AT);
      if (t.rejected !== null) return t.rejected;
      store.saveJob(t.job);
      return null;
    },
  } as unknown as Runner;
  return { run: control(runner, store, () => {}), store };
}

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `request ${id}`, kind: 'build', repoPath: 'C:/r/scratch', baseBranch: 'main' }, AT),
  ...over,
});
const merged = (id: string): Job => job(id, { stage: 'done', prUrl: `https://x/pr/${id}` });
const openPr = (id: string): Job => job(id, { stage: 'done', prUrl: `https://x/pr/${id}`, closed: { reason: 'cancelled by Nick' } });

describe('ctl jobs and clear', () => {
  it('jobs leaves out a cleared job; jobs --all lists it, marked cleared', async () => {
    const { run } = setup([merged('job-a'), job('job-b', { stage: 'done', cleared: { at: AT, auto: false } }), job('job-c', { stage: 'done', cleared: { at: AT, auto: true } })]);
    const jobs = await run('jobs');
    expect(jobs).toContain('job-a');
    expect(jobs).not.toContain('job-b');
    expect(jobs).not.toContain('job-c');
    const all = await run('jobs --all');
    expect(all).toContain('job-a');
    expect(all).toContain(`job-b  done`);
    expect(all).toContain(`cleared ${AT}\n`);
    expect(all).toContain(`cleared ${AT} (auto)`);
  });

  it('clear <job> clears a done job, which then shows only under jobs --all', async () => {
    const { run, store } = setup([merged('job-a')]);
    expect(await run('clear job-a')).toContain('cleared job-a');
    expect(store.getJob('job-a')?.cleared).toEqual({ at: AT, auto: false });
    expect(await run('jobs')).toBe('no jobs');
    expect(await run('jobs --all')).toContain('job-a');
    expect(await run('clear job-a')).toBe('it is already cleared');
  });

  it('clear <job> on an open PR prints the question and changes nothing; --anyway clears it', async () => {
    const { run, store } = setup([openPr('job-a')]);
    const asked = await run('clear job-a');
    expect(asked).toContain('its PR is still open: clear anyway?');
    expect(asked).toContain('clear job-a --anyway');
    expect(store.getJob('job-a')?.cleared).toBeNull();
    expect(await run('clear job-a --anyway')).toContain('cleared job-a');
    expect(store.getJob('job-a')?.cleared).not.toBeNull();
  });

  it('clear --done clears every done job it can and lists the rest with why', async () => {
    const { run, store } = setup([merged('job-a'), merged('job-b'), openPr('job-c'), job('job-d', { stage: 'building' })]);
    const out = await run('clear --done');
    expect(out).toContain('cleared 2 done job(s)');
    expect(out).toContain('job-c (request job-c): its PR is still open: clear anyway?');
    expect(out).not.toContain('job-d');
    expect(store.allJobs().filter((j) => j.cleared !== null).map((j) => j.id).sort()).toEqual(['job-a', 'job-b']);
    // Every record is still there.
    expect(store.allJobs().map((j) => j.id).sort()).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
  });

  it('refuses a job that is not done', async () => {
    const { run } = setup([job('job-d', { stage: 'building' })]);
    expect(await run('clear job-d')).toBe('only a done job can be cleared');
  });
});
