// ctl and Partial jobs: `job` and `project` show Partial and the unmet items (and a Partial count in the project summary line),
// `accept-partial` and `follow-up` press what the window presses, `not-built` lists earlier merged jobs whose PR body says
// something was left out, and the rule table has a row for each new verb.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { refusalOf, ruleOfCommand } from '../../src/core/reach.js';
import { type Delivery, parseDelivery } from '../../src/core/delivery.js';
import { type Job, createJob } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

type Dispatched = { id: string; event: { type: string; [k: string]: unknown } };

const AT = '2026-12-27T10:00:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/41';
let dir: string;
let store: Store;
let sent: Dispatched[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-control-partial-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  sent = [];
  mkdirSync(join(dir, 'projects'));
  writeFileSync(
    join(dir, 'projects', 'home.json'),
    JSON.stringify({
      name: 'Home',
      goal: 'Build the home',
      phases: [{ name: 'One', jobs: [{ id: 'S3', request: 'Build the five parts', repo: 'r1', dependsOn: [], doneWhen: 'All five exist' }, { id: 'S4', request: 'Use them', repo: 'r1', dependsOn: ['S3'], doneWhen: 'x' }] }],
    }),
  );
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const report = (md: string): Delivery => {
  const r = parseDelivery(md, null);
  if ('error' in r) throw new Error(r.error);
  return { ...r.ok, at: AT };
};
const ONE_OF_FIVE = report(['1. Part 1 | met | src/a.ts', '2. Part 2 | not met | not built', '3. Part 3 | not met | not built', 'Stopped at: part 1'].join('\n'));

function partial(over: Partial<Job> = {}): Job {
  const job: Job = { ...createJob({ id: 'job-s3', request: 'Build the five parts', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: 'Home', plannedId: 'S3' } }, AT), stage: 'done', prUrl: PR, delivery: ONE_OF_FIVE, ...over };
  store.saveJob(job);
  return job;
}

function ctl(exec?: Exec) {
  const runner = {
    dispatch: (id: string, event: Dispatched['event']): string | null => {
      sent.push({ id, event });
      return null;
    },
    activity: () => ({}),
  } as unknown as Runner;
  const projects = new Projects({
    dataDir: dir,
    store,
    add: async (input) => createJob({ ...input, baseBranch: 'main' }, AT),
    repos: () => [{ name: 'r1', path: 'C:/r/r1' }],
    now: () => new Date(AT),
    newId: () => 'job-new',
  });
  return control(runner, store, () => {}, undefined, projects, undefined, undefined, undefined, { dataDir: dir, ...(exec ? { exec } : {}) });
}

describe('ctl shows a Partial job', () => {
  it('job and jobs list the unmet items, the stop statement and that it waits on Nick', async () => {
    partial();
    const run = ctl();
    for (const out of [await run('job job-s3'), await run('jobs')]) {
      expect(out).toContain('WAITS ON YOU');
      expect(out).toContain('PARTIAL');
      expect(out).toContain('not delivered: Part 2: not met, not built');
      expect(out).toContain('not delivered: Part 3: not met, not built');
      expect(out).toContain('not delivered: Stopped at: part 1');
      expect(out).not.toContain('not delivered: Part 1');
    }
  });

  it('project marks the Partial job and its waiting dependant, with a Partial count in the summary line', async () => {
    partial();
    const out = await ctl()('project Home');
    expect(out).toContain('1 partial');
    expect(out).toContain('PARTIAL');
    expect(out).toContain('S4');
    expect(out).toContain('waits on S3 (S3 is Partial: add its follow-up or accept it first)');
  });

  it('a fully met job shows nothing of Partial', async () => {
    partial({ delivery: report('1. All | met | src/a.ts') });
    const out = await ctl()('job job-s3');
    expect(out).not.toContain('PARTIAL');
    expect(out).not.toContain('not delivered');
    expect(out).not.toContain('WAITS ON YOU');
  });

  it('a job saved before delivery accounting shows nothing of it either', async () => {
    const { delivery: _gone, ...old } = partial();
    store.saveJob(old as Job);
    const out = await ctl()('job job-s3');
    expect(out).not.toContain('PARTIAL');
  });
});

describe('ctl accept-partial and follow-up', () => {
  it('accept-partial presses Accept as complete, recorded as the engineer', async () => {
    partial();
    expect(await ctl()('accept-partial job-s3')).toBe('ok');
    expect(sent).toEqual([{ id: 'job-s3', event: { type: 'PartialAccepted', by: 'you' } }]);
    expect(await ctl()('accept-partial')).toBe('usage: accept-partial <job>');
  });

  it('follow-up adds one planned item that depends on the Partial job, then records it on the job', async () => {
    partial();
    const out = await ctl()('follow-up job-s3');
    expect(out).toContain('added S5 to Home');
    expect(out).toContain('is offered and is not started');
    expect(sent).toEqual([{ id: 'job-s3', event: { type: 'FollowUpAdded', by: 'you', id: 'S5' } }]);
    const file = JSON.parse(readFileSync(join(dir, 'projects', 'home.json'), 'utf8')) as { phases: { jobs: { id: string; dependsOn: string[] }[] }[] };
    expect(file.phases[0]?.jobs.map((j) => j.id)).toEqual(['S3', 'S4', 'S5']);
    expect(file.phases[0]?.jobs[2]?.dependsOn).toEqual(['S3']);
  });

  it('follow-up on a job that is not Partial adds nothing and sends nothing', async () => {
    partial({ delivery: report('1. All | met | src/a.ts') });
    expect(await ctl()('follow-up job-s3')).toContain('not Partial');
    expect(sent).toEqual([]);
  });

  it('the rule table has a row for each, laptop only for the acts and readable for not-built', () => {
    expect(ruleOfCommand('accept-partial', [])).toBe('partial-decision');
    expect(ruleOfCommand('follow-up', [])).toBe('partial-decision');
    expect(ruleOfCommand('not-built', [])).toBe('read-not-built');
    expect(refusalOf('chat', 'partial-decision', 'accept-partial')).toMatch(/refused/);
    expect(refusalOf('phone', 'partial-decision', 'follow-up')).toMatch(/refused/);
    expect(refusalOf('laptop', 'partial-decision', 'accept-partial')).toBeNull();
    expect(refusalOf('laptop', 'read-not-built', 'not-built')).toBeNull();
  });
});

describe('ctl not-built', () => {
  const bodies: Record<string, string> = {
    [PR]: 'Part 1 done.\n\nNot done: parts 2 to 5.',
    'https://github.com/Wardy-uk/work-loop/pull/42': 'Everything in the brief is built.',
    'https://github.com/Wardy-uk/work-loop/pull/43': 'Stopped at the boundary; Part 2 is next.',
  };
  const gh: Exec = async (file, args) => {
    const url = args[args.length - 1] ?? '';
    if (file !== 'gh' || !(url in bodies)) return { code: 1, stdout: '', stderr: 'not found' };
    return { code: 0, stdout: JSON.stringify({ body: bodies[url] }), stderr: '' };
  };
  const merged = (id: string, prUrl: string): void => {
    store.saveJob({ ...createJob({ id, request: `Build ${id}`, kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main' }, AT), stage: 'done', prUrl });
  };

  it('lists merged jobs whose PR body says not built, and nothing else', async () => {
    merged('job-a', PR);
    merged('job-b', 'https://github.com/Wardy-uk/work-loop/pull/42');
    merged('job-c', 'https://github.com/Wardy-uk/work-loop/pull/43');
    // Cancelled and still-open jobs are not merged jobs.
    store.saveJob({ ...createJob({ id: 'job-d', request: 'Cancelled', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main' }, AT), stage: 'done', prUrl: PR, closed: { reason: 'cancelled' } });
    store.saveJob({ ...createJob({ id: 'job-e', request: 'Open', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main' }, AT), stage: 'pr', prUrl: PR });
    const out = await ctl(gh)('not-built');
    expect(out).toContain('3 merged jobs with a PR; 2 with');
    expect(out).toContain('job-a');
    expect(out).toContain('"Not done"');
    expect(out).toContain('job-c');
    expect(out).toContain('"Stopped at"');
    expect(out).toContain('"Part 2"');
    expect(out).not.toContain('job-b');
    expect(out).not.toContain('job-d');
    expect(out).not.toContain('job-e');
    expect(out).toContain('none is marked Partial');
  });

  it('says which PRs it could not read, and marks nothing', async () => {
    merged('job-a', 'https://github.com/Wardy-uk/work-loop/pull/99');
    const out = await ctl(gh)('not-built');
    expect(out).toContain('1 could not be read');
    expect(out).toContain('job-a');
    expect(store.getJob('job-a')?.delivery ?? null).toBeNull();
  });
});

