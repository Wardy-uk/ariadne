import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type AddJob, Projects, readProjects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;
const R1 = 'C:/r/r1';
const R2 = 'C:/r/r2';
const REPOS = [
  { name: 'r1', path: R1 },
  { name: 'r2', path: R2 },
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-projects-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  ids = 0;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The test project: phase 1 has A (r1) and C (r2 unless moved); phase 2 has B (r1), which depends on A. */
function testProject(over: { cRepo?: string; extra?: object } = {}) {
  return {
    name: 'Test',
    goal: 'Prove projects',
    phases: [
      {
        name: 'One',
        jobs: [
          { id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'A is done' },
          { id: 'C', request: 'Do C', repo: over.cRepo ?? 'r2', dependsOn: [], doneWhen: 'C is done' },
        ],
      },
      { name: 'Two', jobs: [{ id: 'B', request: 'Do B', repo: 'r1', dependsOn: ['A'], doneWhen: 'B is done' }] },
    ],
    ...over.extra,
  };
}

function writeProject(file: string, body: unknown): void {
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(join(dir, 'projects', file), typeof body === 'string' ? body : JSON.stringify(body));
}

/**
 * A fake runner `add`: records each call and saves the job, as the runner does. It is all keep going is given, so it
 * can send no other event. `hold` keeps each add pending until `release`.
 */
function fakeAdd(opts: { hold?: boolean; fail?: string } = {}) {
  const calls: Parameters<AddJob>[0][] = [];
  const waiting: (() => void)[] = [];
  const add: AddJob = async (input) => {
    calls.push(input);
    if (opts.hold) await new Promise<void>((r) => waiting.push(r));
    if (opts.fail) throw new Error(opts.fail);
    const job = createJob({ ...input, baseBranch: 'main' }, new Date().toISOString());
    store.saveJob(job);
    return job;
  };
  return { add, calls, release: () => waiting.splice(0).forEach((r) => r()) };
}

let ids = 0;
function projects(add: AddJob): Projects {
  return new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date('2026-12-12T10:00:00Z'), newId: () => `job-${++ids}` });
}

/** The job saved for a planned job. */
function jobOf(id: string): Job {
  const job = store.allJobs().find((j) => j.project?.plannedId === id);
  if (!job) throw new Error(`no job for ${id}`);
  return job;
}
const markMerged = (id: string): void => store.saveJob({ ...jobOf(id), stage: 'done', closed: null, prUrl: 'https://x/pr/1' });
const markCancelled = (id: string): void => store.saveJob({ ...jobOf(id), stage: 'done', closed: { reason: 'Nick cancelled it' } });
const started = (calls: { project?: { plannedId: string } | null }[]): string[] => calls.map((c) => c.project?.plannedId ?? '?');

describe('project files', () => {
  it('reads a project with its name, goal, phases and each planned job in full', () => {
    writeProject('test.json', testProject());
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(errors).toEqual([]);
    expect(list).toHaveLength(1);
    const p = list[0]!;
    expect(p.name).toBe('Test');
    expect(p.goal).toBe('Prove projects');
    expect(p.phases.map((ph) => ph.name)).toEqual(['One', 'Two']);
    expect(p.phases[1]!.jobs[0]).toEqual({ id: 'B', request: 'Do B', repo: 'r1', dependsOn: ['A'], doneWhen: 'B is done', repoPath: R1, problem: null });
    expect(p.phases[0]!.jobs[0]!.dependsOn).toEqual([]);
  });

  it("gives a file that doesn't parse a readable reason, and still loads the others", () => {
    writeProject('good.json', testProject());
    writeProject('broken.json', '{ "name": "Half saved", ');
    writeProject('shape.json', { name: 'No phases', goal: 'x' });
    writeProject('notes.txt', 'not a project');
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(list.map((p) => p.name)).toEqual(['Test']);
    expect(errors.map((e) => e.file)).toEqual(['broken.json', 'shape.json']);
    expect(errors[0]!.reason).toMatch(/doesn't parse/);
    expect(errors[1]!.reason).toMatch(/needs "phases"/);
  });

  it('gives an unknown dependency, an unknown repo or a duplicate id as a problem; that job is never offered or started', async () => {
    const body = testProject();
    (body.phases[1]!.jobs as object[]).push(
      { id: 'D', request: 'Do D', repo: 'r2', dependsOn: ['Q'], doneWhen: 'x' },
      { id: 'E', request: 'Do E', repo: 'r9', dependsOn: [], doneWhen: 'x' },
      { id: 'A', request: 'A again', repo: 'r2', dependsOn: [], doneWhen: 'x' },
    );
    writeProject('test.json', body);
    const problems = Object.fromEntries(readProjects(dir, REPOS).projects[0]!.phases.flatMap((ph) => ph.jobs).map((j) => [`${j.id}:${j.request}`, j.problem]));
    expect(problems['D:Do D']).toMatch(/depends on Q, which isn't in this project/);
    expect(problems['E:Do E']).toMatch(/no repo called r9/);
    expect(problems['A:Do A']).toMatch(/used more than once/);
    expect(problems['C:Do C']).toBeNull();

    const { add, calls } = fakeAdd();
    const p = projects(add);
    store.setKeepGoing('Test', true, 'now');
    await p.tick();
    expect(started(calls)).toEqual(['C']);
    expect(await p.start('Test', 'E', true)).toMatch(/no repo called r9/);
    expect(await p.start('Test', 'D', true)).toMatch(/depends on Q/);
    expect(started(calls)).toEqual(['C']);
  });

  it('ignores keepGoing in the file: the switch stays off and nothing starts', async () => {
    writeProject('test.json', testProject({ extra: { keepGoing: true } }));
    const { add, calls } = fakeAdd();
    const p = projects(add);
    await p.tick();
    expect(store.keepGoing('Test')).toBe(false);
    expect(p.view('Test')?.keepGoing).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('starting by hand', () => {
  it("adds a build job in the planned job's repo, with its request and done-when, linked to it", async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    expect(await projects(add).start('test', 'A', false)).toBeNull();
    expect(calls).toEqual([
      { id: 'job-1', request: 'Do A\n\nDone when: A is done', kind: 'build', ticketKey: null, repoPath: R1, project: { project: 'Test', plannedId: 'A' } },
    ]);
    expect(jobOf('A').project).toEqual({ project: 'Test', plannedId: 'A' });
  });

  it("refuses a plain Start of B before A merges, and Start anyway starts it", async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Test', 'B', false)).toMatch(/B waits on A to merge first/);
    expect(calls).toEqual([]);
    expect(await p.start('Test', 'B', true)).toBeNull();
    expect(started(calls)).toEqual(['B']);
    expect(await p.start('Test', 'B', true)).toMatch(/already running/);
  });

  it('offers B only after A is merged', async () => {
    writeProject('test.json', testProject());
    const { add } = fakeAdd();
    const p = projects(add);
    const state = (id: string) => p.view('Test')!.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id)!.state;
    expect([state('A'), state('C'), state('B')]).toEqual(['offered', 'offered', 'waiting']);
    await p.start('Test', 'A', false);
    expect([state('A'), state('B')]).toEqual(['running', 'waiting']);
    markMerged('A');
    expect([state('A'), state('B')]).toEqual(['merged', 'offered']);
  });

  it('Skip hides the offer, and keep going does not start the skipped job', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(p.skip('Test', 'A')).toBeNull();
    const a = p.view('Test')!.phases[0]!.jobs[0]!;
    expect(a.state).toBe('planned');
    expect(a.skipped).toBe(true);
    expect(p.setKeepGoing('Test', true)).toBeNull();
    await p.tick();
    expect(started(calls)).toEqual(['C']);
  });
});

describe('keep going', () => {
  it('is off by default: nothing starts by itself, whatever is offered', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    await p.tick();
    await p.tick();
    expect(calls).toEqual([]);
    expect(p.view('Test')!.keepGoing).toBe(false);
  });

  it('starts A and C together, as they are on different repos', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    expect(calls.map((c) => c.repoPath)).toEqual([R1, R2]);
  });

  it('with C on r1 too, starts one, and the other only once the first is merged, never while it is open', async () => {
    writeProject('test.json', testProject({ cRepo: 'r1' }));
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    expect(started(calls)).toEqual(['A']);
    await p.tick();
    expect(started(calls)).toEqual(['A']);
    markMerged('A');
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    // B is offered now too, but r1 is C's until C ends.
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
  });

  it('with C on r1 too, starts the other once the first has ended', async () => {
    writeProject('test.json', testProject({ cRepo: 'r1' }));
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    markCancelled('A');
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
  });

  it('starts B once A is merged, and not before', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    markMerged('A');
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C', 'B']);
    const progress = p.view('Test')!.phases.map((ph) => ph.progress);
    expect(progress.map(({ planned, running, merged }) => [planned, running, merged])).toEqual([
      [0, 1, 1],
      [0, 1, 0],
    ]);
  });

  it('never starts a planned job twice: a second tick while the first add is pending, or after a restart', async () => {
    writeProject('test.json', testProject());
    const { add, calls, release } = fakeAdd({ hold: true });
    const p = projects(add);
    store.setKeepGoing('Test', true, 'now');
    const first = p.tick();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(started(calls)).toEqual(['A', 'C']);
    // A second trigger before the first starts have finished: nothing more, not even B (A isn't merged) or another on r1.
    const second = p.tick();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(await p.start('Test', 'A', false)).toMatch(/already starting/);
    expect(started(calls)).toEqual(['A', 'C']);
    release();
    await Promise.all([first, second]);
    expect(store.allJobs()).toHaveLength(2);

    // A restart: a fresh Projects on the same store sees the jobs and adds nothing.
    const again = fakeAdd();
    await projects(again.add).tick();
    expect(again.calls).toEqual([]);
  });

  it('never restarts a planned job whose job was cancelled', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    markCancelled('A');
    await p.tick();
    await projects(add).tick();
    expect(started(calls)).toEqual(['A', 'C']);
    // B depends on A, which ended without a merge: it stays unoffered.
    expect(p.view('Test')!.phases[1]!.jobs[0]!.state).toBe('waiting');
  });

  it("doesn't try a failed start again by itself, and shows why", async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd({ fail: "can't find the trunk" });
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    expect(p.view('Test')!.phases[0]!.jobs[0]!.error).toBe("can't find the trunk");
  });
});
