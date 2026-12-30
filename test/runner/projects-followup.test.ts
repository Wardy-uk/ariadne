// Add follow-up on a Partial job: exactly one planned item in the same project and phase, repo and MoSCoW inherited, its request
// quoting the unmet Done-when items and the PR number, depending on the Partial job, offered and never started. A second press,
// a job that isn't Partial and a job in no project add nothing.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Delivery, parseDelivery } from '../../src/core/delivery.js';
import { type Job, createJob } from '../../src/core/job.js';
import { Projects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;
let added: string[];
const REPOS = [{ name: 'r1', path: 'C:/r/r1' }];
const AT = '2026-12-27T10:00:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/41';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-followup-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  added = [];
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(
    join(dir, 'projects', 'home.json'),
    JSON.stringify({
      name: 'Home',
      goal: 'Build the home',
      phases: [
        { name: 'One', jobs: [{ id: 'S3', request: 'Build the five parts', repo: 'r1', dependsOn: [], doneWhen: 'All five parts exist', moscow: 'must' }] },
        { name: 'Two', jobs: [{ id: 'S4', request: 'Use the parts', repo: 'r1', dependsOn: ['S3'], doneWhen: 'x' }] },
      ],
    }),
  );
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function projects(): Projects {
  return new Projects({
    dataDir: dir,
    store,
    add: async (input) => {
      added.push(input.id);
      return createJob({ baseBranch: 'main', ...input }, AT);
    },
    repos: () => REPOS,
    now: () => new Date(AT),
    newId: () => `job-new${added.length}`,
  });
}

const report = (md: string): Delivery => {
  const r = parseDelivery(md, null);
  if ('error' in r) throw new Error(r.error);
  return { ...r.ok, at: AT };
};
const ONE_OF_FIVE = report(
  ['1. Part 1 | met | src/a.ts', '2. Part 2 | not met | stopped at the boundary', '3. Part 3 | not met | not built', '4. Part 4 | not met | not built', '5. Part 5 | partly met | half done', 'Stopped at: part 2'].join('\n'),
);

function partialJob(over: Partial<Job> = {}): Job {
  const job: Job = {
    ...createJob({ id: 'job-s3', request: 'Build the five parts', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: 'Home', plannedId: 'S3' } }, AT),
    stage: 'done',
    prUrl: PR,
    delivery: ONE_OF_FIVE,
    ...over,
  };
  store.saveJob(job);
  return job;
}
const file = (): { phases: { name: string; jobs: Record<string, unknown>[] }[] } => JSON.parse(readFileSync(join(dir, 'projects', 'home.json'), 'utf8'));

describe('Add follow-up', () => {
  it('adds exactly one planned item, in the same phase, quoting the unmet items and the PR, depending on the Partial job', () => {
    partialJob();
    const said = projects().addFollowUp('job-s3');
    expect(said).toEqual({ id: 'S5', project: 'Home' });
    const phase = file().phases[0]!;
    expect(phase.jobs.map((j) => j.id)).toEqual(['S3', 'S5']);
    expect(file().phases[1]!.jobs.map((j) => j.id)).toEqual(['S4']);
    const item = phase.jobs[1]!;
    expect(item).toMatchObject({ repo: 'r1', moscow: 'must', dependsOn: ['S3'] });
    const request = String(item.request);
    expect(request).toContain('PR #41');
    expect(request).toContain('S3');
    for (const unmet of ['Part 2', 'Part 3', 'Part 4', 'Part 5']) expect(request).toContain(unmet);
    expect(request).not.toContain('Part 1');
    expect(String(item.doneWhen)).toContain('Part 2');
  });

  it('never starts it: it is offered, and no job is made', () => {
    partialJob();
    const p = projects();
    p.addFollowUp('job-s3');
    expect(added).toEqual([]);
    const view = p.view('Home')!;
    // The Partial job counts as merged-complete only once decided: the follow-up depends on it and still waits.
    const item = view.phases[0]!.jobs.find((j) => j.id === 'S5')!;
    expect(item.state).toBe('waiting');
    expect(item.waitsOnPartial).toEqual(['S3']);
  });

  it('adds nothing on a second press for the same job', () => {
    partialJob();
    const p = projects();
    expect(p.addFollowUp('job-s3')).toMatchObject({ id: 'S5' });
    // The machine's FollowUpAdded marks the job decided; the store is what the second press reads.
    const job = store.getJob('job-s3')!;
    store.saveJob({ ...job, delivery: { ...job.delivery!, decision: { kind: 'follow-up', by: 'Nick', at: AT, prUrl: PR, followUp: 'S5' } } });
    expect(p.addFollowUp('job-s3')).toMatchObject({ refused: expect.stringContaining('already decided') });
    expect(file().phases[0]!.jobs).toHaveLength(2);
  });

  it('refuses a job that delivered everything, a job with no report, an unknown job and a job in no project', () => {
    partialJob({ delivery: report('1. All of it | met | src/a.ts') });
    const p = projects();
    expect(p.addFollowUp('job-s3')).toMatchObject({ refused: expect.stringContaining('not Partial') });
    store.saveJob({ ...store.getJob('job-s3')!, delivery: null });
    expect(p.addFollowUp('job-s3')).toMatchObject({ refused: expect.stringContaining('not Partial') });
    expect(p.addFollowUp('job-nope')).toEqual({ refused: 'no job job-nope' });
    store.saveJob({ ...partialJob(), project: null });
    expect(p.addFollowUp('job-s3')).toMatchObject({ refused: expect.stringContaining('no project') });
    expect(file().phases[0]!.jobs).toHaveLength(1);
  });

  it('refuses while the job is still being built (not at its PR yet)', () => {
    partialJob({ stage: 'building', prUrl: null });
    expect(projects().addFollowUp('job-s3')).toMatchObject({ refused: expect.stringContaining('not at its PR') });
    expect(file().phases[0]!.jobs).toHaveLength(1);
  });
});
