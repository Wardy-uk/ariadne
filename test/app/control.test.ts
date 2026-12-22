import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  let made = 0;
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
    newId: () => `job-a${++made}`,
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

describe('ctl start', () => {
  /** A saved job on a planned item (or none), in the given stage. */
  const saved = (id: string, repoPath: string, plannedId: string | null, stage: 'building' | 'done' = 'building') =>
    store.saveJob({
      ...createJob(
        { id, request: `Do ${plannedId ?? 'stray'}`, kind: 'build', repoPath, baseBranch: 'main', ...(plannedId ? { project: { project: 'Projects in ARIADNE', plannedId } } : {}) },
        '2026-12-12T09:00:00.000Z',
      ),
      stage,
      closed: null,
    });

  it('starts an offered item on a free repo as the button does (the project name may have spaces), and returns at once', async () => {
    const { projects, run } = ctl();
    const out = await run('start Projects in ARIADNE A');
    expect(out).toBe('started A of Projects in ARIADNE: its job is added and runs on its own');
    const jobs = store.allJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'job-a1', repoPath: 'C:/r/r1', request: 'Do A\n\nDone when: x', project: { project: 'Projects in ARIADNE', plannedId: 'A' } });
    // The name is matched as the button's is (case ignored), and says the project as written in its file.
    expect(await run('start projects in ariadne C')).toBe('started C of Projects in ARIADNE: its job is added and runs on its own');
    expect(projects.view('Projects in ARIADNE')?.phases[0]?.jobs.map((j) => j.state)).toEqual(['running', 'running']);
  });

  it("refuses with Projects.start's own reason, adding no job, for each case the button would refuse", async () => {
    const { projects, run } = ctl();
    const same = async (line: string, name: string, item: string): Promise<string> => {
      const out = await run(line);
      const button = await projects.start(name, item, false); // what the window's Start says for the same item
      expect(out, line).toBe(button);
      return out;
    };
    // Waiting on an unmerged dependency.
    expect(await same('start Projects in ARIADNE B', 'Projects in ARIADNE', 'B')).toMatch(/B waits on A to merge first/);
    // Unknown item, unknown project.
    expect(await same('start Projects in ARIADNE Z', 'Projects in ARIADNE', 'Z')).toBe('Projects in ARIADNE has no planned job Z');
    expect(await same('start Nope A', 'Nope', 'A')).toBe('no project called Nope');
    expect(store.allJobs()).toEqual([]);
    expect(store.queuedStarts()).toEqual([]);
  });

  it('queues an item whose repo has another job not in Done, naming the job it waits behind, and does not say started', async () => {
    const { projects, run } = ctl();
    saved('job-busy', 'C:/r/r2', null);
    const out = await run('start Projects in ARIADNE C');
    expect(out).toBe('queued C of Projects in ARIADNE: waiting for r2 (behind job-busy); it starts when the repo frees');
    expect(out).not.toMatch(/started/);
    expect(out).not.toMatch(/already has a job on it/);
    // The window's Start says nothing against it either, and the job list is as it was.
    expect(await projects.start('Projects in ARIADNE', 'C', false)).toBeNull();
    expect(store.allJobs().map((j) => j.id)).toEqual(['job-busy']);
    expect(store.queuedStarts()).toMatchObject([{ project: 'Projects in ARIADNE', plannedId: 'C', anyway: false }]);
  });

  it('lists the queue in the order it will run (or says nothing is queued), takes an item off it, and shows it on ctl project', async () => {
    const { run } = ctl();
    expect(await run('queue')).toBe('nothing queued');
    saved('job-busy1', 'C:/r/r1', null);
    saved('job-busy2', 'C:/r/r2', null);
    await run('start Projects in ARIADNE C');
    await run('start Projects in ARIADNE A');
    const lines = (await run('queue')).split('\n');
    // Working order, phase 1: A is listed before C in the file, so A runs first.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^1\. Projects in ARIADNE\/A {2}r1 {2}behind job-busy1 {2}since \S+ {2}Do A$/);
    expect(lines[1]).toMatch(/^2\. Projects in ARIADNE\/C {2}r2 {2}behind job-busy2 {2}since \S+ {2}Do C$/);
    expect(await run('project projects in ariadne')).toMatch(/A {2}offered {2}no job {2}r1 {2}queued behind job-busy1/);
    expect(await run('unqueue Projects in ARIADNE A')).toBe('took A of Projects in ARIADNE off the queue');
    expect(await run('unqueue Projects in ARIADNE A')).toBe('A is not queued');
    expect(await run('unqueue')).toBe('usage: unqueue <project> <item>');
    expect((await run('queue')).split('\n')).toHaveLength(1);
    // A is back to offered; C is still queued.
    const after = await run('project projects in ariadne');
    expect(after).toMatch(/A {2}offered {2}no job {2}r1 {2}Should/);
    expect(after).toMatch(/C {2}offered {2}no job {2}r2 {2}queued behind job-busy2/);
    const bare = control({} as Runner, store, () => {});
    expect(await bare('queue')).toBe('projects are not set up here');
  });

  it('refuses an item that is already running or has already merged', async () => {
    const { run } = ctl();
    saved('job-run', 'C:/r/r1', 'A');
    expect(await run('start Projects in ARIADNE A')).toBe('A is already running as job-run');
    store.saveJob({ ...store.getJob('job-run')!, stage: 'done', closed: null });
    expect(await run('start Projects in ARIADNE A')).toBe('A has already merged (job-run)');
    expect(store.allJobs()).toHaveLength(1);
    // Merged A frees r1 and B's wait: B starts.
    expect(await run('start Projects in ARIADNE B')).toMatch(/^started B of /);
  });

  it('gives the usage line with a word missing, and says so with no projects set up', async () => {
    const { run } = ctl();
    expect(await run('start')).toBe('usage: start <project> <item>');
    expect(await run('start Projects')).toBe('usage: start <project> <item>');
    const bare = control({} as Runner, store, () => {});
    expect(await bare('start Projects in ARIADNE A')).toBe('projects are not set up here');
    expect(store.allJobs()).toEqual([]);
  });

  it('is listed among the verbs in the default help, and calls Projects.start rather than its own checks', async () => {
    const { run } = ctl();
    expect(await run('help')).toMatch(/commands: .*\bstart\b.*\bmerge\b/);
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'control.ts'), 'utf8');
    expect(src).toMatch(/projects\.startRequest\(/);
    expect(src).not.toMatch(/canStart\(/);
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

  it('only lists: keep going is turned on by its own verb (`keep-going <project> on`), never by `project`', async () => {
    const { run } = ctl();
    await run('project Projects in ARIADNE keep-going on');
    expect(await run('keep-going Projects in ARIADNE')).toBe('usage: keep-going <project> on|off');
    expect(store.keepGoing('Projects in ARIADNE')).toBe(false);
    expect(await run('keep-going Projects in ARIADNE on')).toBe('keep going on for Projects in ARIADNE');
    expect(store.keepGoing('Projects in ARIADNE')).toBe(true);
  });
});
