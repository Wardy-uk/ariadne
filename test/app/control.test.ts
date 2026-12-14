import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { createJob } from '../../src/core/job.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-control-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  mkdirSync(join(dir, 'projects'));
  writeFileSync(
    join(dir, 'projects', 'p.json'),
    JSON.stringify({
      name: 'Projects in ARIADNE',
      goal: 'Prove projects',
      phases: [
        { name: 'One', jobs: [{ id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'x' }, { id: 'C', request: 'Do C', repo: 'r2', doneWhen: 'x' }] },
        { name: 'Two', jobs: [{ id: 'B', request: 'Do B', repo: 'r1', dependsOn: ['A'], doneWhen: 'x' }] },
      ],
    }),
  );
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctl() {
  const projects = new Projects({
    dataDir: dir,
    store,
    add: async (input) => {
      const job = createJob({ ...input, baseBranch: 'main' }, '2026-12-12T10:00:00.000Z');
      store.saveJob(job);
      return job;
    },
    repos: () => [
      { name: 'r1', path: 'C:/r/r1' },
      { name: 'r2', path: 'C:/r/r2' },
    ],
    newId: () => 'job-a1',
  });
  return { projects, run: control({} as Runner, store, () => {}, undefined, projects) };
}

describe('ctl deploy', () => {
  it('sends the deploy answers (retry is yes), and jobs shows the deploy with its steps and log', async () => {
    const sent: { id: string; event: unknown }[] = [];
    const runner = { dispatch: (id: string, event: unknown) => (sent.push({ id, event }), null) } as unknown as Runner;
    const run = control(runner, store, () => {});
    expect(await run('deploy job-1 yes')).toBe('ok');
    expect(await run('deploy job-1 retry')).toBe('ok');
    expect(await run('deploy job-1 not-now')).toBe('ok');
    expect(await run('deploy job-1 yes now')).toBe('usage: deploy <job> yes|retry|not-now');
    // Any other second word is `deploy <repo> <sha>`'s.
    expect(await run('deploy job-1 sometime')).toBe('deploy is not set up here');
    expect(sent.map((s) => s.event)).toEqual([
      { type: 'DeployAnswered', choice: 'yes' },
      { type: 'DeployAnswered', choice: 'yes' },
      { type: 'DeployAnswered', choice: 'not-now' },
    ]);

    store.saveJob({
      ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: 'C:/r/neuro', baseBranch: 'main' }, '2026-12-12T10:00:00.000Z'),
      stage: 'done',
      deploy: {
        sha: '1a2b3c4d5e',
        repo: 'neuro',
        restart: false,
        state: 'failed',
        steps: [{ line: 'run bash scripts/deploy.sh 1a2b3c4d5e', state: 'failed', output: 'boom' }],
        log: 'C:/data/logs/deploy-job-1-1.log',
        error: 'run bash scripts/deploy.sh 1a2b3c4d5e failed',
        waitingFor: null,
      },
    });
    const out = await run('jobs');
    expect(out).toContain('WAITS ON YOU');
    expect(out).toContain('deploy failed: Deploy failed: run bash scripts/deploy.sh 1a2b3c4d5e: run bash scripts/deploy.sh 1a2b3c4d5e failed');
    expect(out).toContain('(log C:/data/logs/deploy-job-1-1.log)');
    expect(out).toContain('failed run bash scripts/deploy.sh 1a2b3c4d5e');
  });
});

describe('ctl merge', () => {
  it("sends Nick's merge and Merge when checks pass through the runner's own reads, and jobs shows why it can't merge yet", async () => {
    const asked: string[] = [];
    const runner = {
      mergeNow: async (id: string) => (asked.push(`merge ${id}`), null),
      mergeWhenReady: async (id: string, on: boolean) => (asked.push(`when ${id} ${on}`), null),
    } as unknown as Runner;
    const run = control(runner, store, () => {});
    expect(await run('merge job-1')).toBe('merged job-1: it moves on to Done and its deploy');
    expect(await run('merge-when-checks-pass job-1')).toBe('job-1 merges by itself once its required checks pass');
    expect(await run('merge-when-checks-pass job-1 cancel')).toBe('cancelled');
    expect(await run('merge')).toBe('usage: merge <job>');
    expect(await run('merge-when-checks-pass job-1 now')).toBe('usage: merge-when-checks-pass <job> [cancel]');
    expect(asked).toEqual(['merge job-1', 'when job-1 true', 'when job-1 false']);

    store.saveJob({
      ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: 'C:/r/neuro', baseBranch: 'main' }, '2026-12-12T10:00:00.000Z'),
      stage: 'pr',
      prUrl: 'https://github.com/Wardy-uk/neuro/pull/7',
      prMerge: { state: 'mergeable', files: [], at: '2026-12-12T10:00:00.000Z', pr: 'open', checks: { total: 3, passed: 2, pending: ['e2e'], failed: [] } },
    });
    expect(await run('jobs')).toContain('merge: CI running (2 of 3 checks)');
  });
});

describe('ctl project', () => {
  it("lists a project's planned jobs by phase with state and job id, the progress and the switch; the name may have spaces", async () => {
    const { projects, run } = ctl();
    await projects.start('Projects in ARIADNE', 'A', false);
    const out = await run('project projects in ariadne');
    expect(out).toContain('One: 1 planned · 1 running · 0 merged');
    expect(out).toMatch(/A {2}running {2}job-a1/);
    expect(out).toMatch(/C {2}offered {2}no job/);
    expect(out).toMatch(/B {2}waiting {2}no job {2}r1 {2}waits on A/);
    expect(out).toContain('keep going: off');
  });

  it('says so for an unknown name, and lists the projects with no name', async () => {
    const { run } = ctl();
    expect(await run('project Nope')).toBe('no project called Nope');
    expect(await run('project')).toMatch(/^Projects in ARIADNE {2}keep going off {2}One: 2 planned/);
  });

  it("can't turn keep going on", async () => {
    const { run } = ctl();
    await run('project Projects in ARIADNE keep-going on');
    await run('keep-going Projects in ARIADNE');
    expect(store.keepGoing('Projects in ARIADNE')).toBe(false);
  });
});
