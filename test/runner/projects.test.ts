import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { jobsToStart } from '../../src/core/scheduler.js';
import { type AddJob, type KnownRepoName, Projects, addPhase, parsePhasePlan, projectForPlan, readProjects } from '../../src/runner/projects.js';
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
function projects(add: AddJob, repos: () => KnownRepoName[] = () => REPOS): Projects {
  return new Projects({ dataDir: dir, store, add, repos, now: () => new Date('2026-12-12T10:00:00Z'), newId: () => `job-${++ids}` });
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

  it('never merges: a job at an open PR ready to merge stays at its PR, and B waits for a merge only Nick makes (check 9)', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    // A sits at an open GitHub PR: open, mergeable, every required check passed. Merge would be enabled.
    const ready: Job = {
      ...jobOf('A'),
      stage: 'pr',
      prUrl: 'https://github.com/Wardy-uk/r1/pull/3',
      prMerge: { state: 'mergeable', files: [], at: '2026-12-12T10:00:00.000Z', pr: 'open', checks: { total: 0, passed: 0, pending: [], failed: [] } },
    };
    store.saveJob(ready);
    for (let i = 0; i < 3; i++) await p.tick();
    // Keep going is given only `add`: it starts jobs and can send no event, so it can't merge or arm one.
    expect(jobOf('A')).toEqual(ready);
    expect(started(calls)).toEqual(['A', 'C']);
  });
});

/** A plan.md as a planning step writes it: the list for Nick, then the one json block. */
const planMd = (body: object, lead = '# Phase plan\n\n| Id | Repo |\n|---|---|\n| D | r2 |\n\n'): string =>
  `${lead}\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n`;
const phaseOf = (jobs: object[], name = 'Three', goal?: string): object => ({ ...(goal ? { goal } : {}), phase: { name, jobs } });
const D = { id: 'D', request: 'Do D', repo: 'r2', dependsOn: ['B'], doneWhen: 'D is done' };
const E = { id: 'E', request: 'Do E', repo: 'r1', dependsOn: ['D'], doneWhen: 'E is done' };

/** The test project as the app reads it, or null. */
const testOf = () => readProjects(dir, REPOS).projects.find((p) => p.name === 'Test') ?? null;

describe("a planning job's plan.md", () => {
  it('is accepted when its one json block is a valid phase: new ids, which may depend on the project\'s', () => {
    writeProject('test.json', testProject());
    const plan = parsePhasePlan(planMd(phaseOf([D, E])), testOf(), REPOS);
    if (typeof plan === 'string') throw new Error(plan);
    expect(plan.phase.name).toBe('Three');
    expect(plan.phase.jobs.map((j) => [j.id, j.repo, j.dependsOn])).toEqual([
      ['D', 'r2', ['B']],
      ['E', 'r1', ['D']],
    ]);
  });

  it('is refused, with the reason, when it would not load or would clash with the project', () => {
    writeProject('test.json', testProject());
    const check = (text: string): string => {
      const r = parsePhasePlan(text, testOf(), REPOS);
      return typeof r === 'string' ? r : 'accepted';
    };
    expect(check('# Plan\n\nNo block here.\n')).toMatch(/no ```json block/);
    expect(check(planMd(phaseOf([D])) + planMd(phaseOf([E])))).toMatch(/2 ```json blocks: keep exactly one/);
    expect(check('```json\n{ "phase": { "name": "Three", \n```\n')).toMatch(/doesn't parse/);
    expect(check(planMd(phaseOf([{ ...D, id: 'A' }])))).toMatch(/A is already a planned job in Test/);
    expect(check(planMd(phaseOf([{ ...D, dependsOn: ['Q'] }])))).toMatch(/D: it depends on Q, which isn't in this project/);
    expect(check(planMd(phaseOf([{ ...D, repo: 'r9' }])))).toMatch(/D: no repo called r9 in repos.json/);
    expect(check(planMd(phaseOf([{ ...D, dependsOn: ['E'] }, E])))).toMatch(/loop: (D → E → D|E → D → E)/);
    expect(check(planMd(phaseOf([D], 'One')))).toMatch(/already has a phase called One/);
    expect(check(planMd(phaseOf([])))).toMatch(/no jobs/);
    expect(check(planMd(phaseOf([{ id: 'D', repo: 'r2' }])))).toMatch(/needs "request" as text/);
    // A new project needs its goal.
    expect(parsePhasePlan(planMd(phaseOf([{ ...D, dependsOn: [] }])), null, REPOS)).toMatch(/new project needs a "goal"/);
  });
});

describe('a project file written before planning', () => {
  it('loads exactly as before: no new fields, no new problems, the same states', () => {
    writeProject('test.json', testProject());
    const p = testOf()!;
    // toEqual with no kind, questions, done or cloneUrl: the file's jobs read back as they were written.
    expect(p.phases[0]!.jobs[0]).toEqual({ id: 'A', request: 'Do A', repo: 'r1', dependsOn: [], doneWhen: 'A is done', repoPath: R1, problem: null });
    expect(Object.keys(p.phases[0]!.jobs[0]!).sort()).toEqual(['dependsOn', 'doneWhen', 'id', 'problem', 'repo', 'repoPath', 'request']);
    const view = projects(fakeAdd().add).view('Test')!;
    expect(view.phases.flatMap((ph) => ph.jobs).map((j) => [j.id, j.state, j.kind, j.questions, j.done, j.problem])).toEqual([
      ['A', 'offered', 'job', [], null, null],
      ['C', 'offered', 'job', [], null, null],
      ['B', 'waiting', 'job', [], null, null],
    ]);
  });
});

describe('adding an approved phase to the project', () => {
  const projectFiles = (): string[] => readdirSync(join(dir, 'projects')).sort();

  it("appends it to the project's file, keeping what else the file has", () => {
    writeProject('test.json', testProject({ extra: { note: 'kept' } }));
    expect(addPhase(dir, 'test', planMd(phaseOf([D, E])), REPOS)).toEqual({ file: 'test.json', added: true });
    const raw = JSON.parse(readFileSync(join(dir, 'projects', 'test.json'), 'utf8')) as { note: string; phases: { name: string }[] };
    expect(raw.note).toBe('kept');
    expect(raw.phases.map((p) => p.name)).toEqual(['One', 'Two', 'Three']);
    expect(testOf()!.phases[2]!.jobs.map((j) => [j.id, j.problem])).toEqual([
      ['D', null],
      ['E', null],
    ]);
    // Nothing temporary is left in the folder.
    expect(projectFiles()).toEqual(['test.json']);
  });

  it('makes the file, with its goal, for a new project', () => {
    const plan = planMd(phaseOf([{ ...D, dependsOn: [] }, E], 'First', 'Prove planning'));
    expect(addPhase(dir, 'Brand New', plan, REPOS)).toEqual({ file: 'brand-new.json', added: true });
    const made = readProjects(dir, REPOS).projects[0]!;
    expect([made.name, made.goal, made.phases.map((p) => p.name)]).toEqual(['Brand New', 'Prove planning', ['First']]);
  });

  it('run again with the phase already there, writes nothing twice', () => {
    writeProject('test.json', testProject());
    addPhase(dir, 'Test', planMd(phaseOf([D, E])), REPOS);
    const after = readFileSync(join(dir, 'projects', 'test.json'), 'utf8');
    expect(addPhase(dir, 'Test', planMd(phaseOf([D, E])), REPOS)).toEqual({ file: 'test.json', added: false });
    expect(readFileSync(join(dir, 'projects', 'test.json'), 'utf8')).toBe(after);
  });

  it('refuses a plan that now clashes with the file, and leaves the file byte for byte', () => {
    writeProject('test.json', testProject());
    const before = readFileSync(join(dir, 'projects', 'test.json'), 'utf8');
    expect(() => addPhase(dir, 'Test', planMd(phaseOf([{ ...D, id: 'B' }])), REPOS)).toThrow(/B is already a planned job in Test/);
    expect(() => addPhase(dir, 'Test', planMd(phaseOf([{ ...D, repo: 'r9' }])), REPOS)).toThrow(/no repo called r9/);
    expect(readFileSync(join(dir, 'projects', 'test.json'), 'utf8')).toBe(before);
    expect(projectFiles()).toEqual(['test.json']);
  });

  it("checks a plan against no project while a project file doesn't parse: it may be this one", () => {
    writeProject('ariadne-build.json', '{ "name": "ARIADNE", "goal": "x", "phases": [], }');
    expect(projectForPlan(dir, 'ARIADNE', REPOS)).toMatch(
      /ARIADNE isn't among the projects, but a project file doesn't load \(ariadne-build.json: doesn't parse.*\): fix it first, as it may be ARIADNE/,
    );
    // With every file loading, a project not there is a new one, and one there is found.
    rmSync(join(dir, 'projects', 'ariadne-build.json'));
    expect(projectForPlan(dir, 'ARIADNE', REPOS)).toBeNull();
    writeProject('test.json', testProject());
    expect(projectForPlan(dir, 'test', REPOS)).toMatchObject({ name: 'Test' });
  });

  it("refuses when the project's file doesn't load, and changes nothing", () => {
    writeProject('test.json', { name: 'Test', goal: 'x', phases: 'not a list' });
    expect(() => addPhase(dir, 'Test', planMd(phaseOf([{ ...D, dependsOn: [] }])), REPOS)).toThrow(/test.json doesn't load/);
    expect(JSON.parse(readFileSync(join(dir, 'projects', 'test.json'), 'utf8'))).toEqual({ name: 'Test', goal: 'x', phases: 'not a list' });
  });
});

describe("a planned job's questions", () => {
  const withQuestions = () => {
    const body = testProject();
    (body.phases[0]!.jobs[0] as Record<string, unknown>).questions = ['Which three pilot it?', 'A new page, or a tab?'];
    return body;
  };

  it('are not asked while it is offered; started, its job waits on them and the scheduler does not start it', async () => {
    writeProject('test.json', withQuestions());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const a = p.view('Test')!.phases[0]!.jobs[0]!;
    expect([a.state, a.questions]).toEqual(['offered', ['Which three pilot it?', 'A new page, or a tab?']]);
    expect(store.allJobs()).toEqual([]);

    expect(await p.start('Test', 'A', false)).toBeNull();
    const text = 'Before A starts, the plan leaves this to you:\n1. Which three pilot it?\n2. A new page, or a tab?\nYour answer goes into its request.';
    expect(calls[0]).toMatchObject({ waiting: { kind: 'question', text } });
    expect(jobOf('A').waiting).toEqual({ kind: 'question', text });
    expect(jobsToStart(store.allJobs(), 3)).toEqual([]);
    // C has none: it is added as before, with no wait.
    expect(await p.start('Test', 'C', false)).toBeNull();
    expect(calls[1]).not.toHaveProperty('waiting');
    expect(jobsToStart(store.allJobs(), 3).map((j) => j.project?.plannedId)).toEqual(['C']);
  });

  it('keep going starts it too, waiting on its questions, and its repo stays busy until it is answered and ends', async () => {
    writeProject('test.json', withQuestions());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    p.setKeepGoing('Test', true);
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    expect(jobOf('A').waiting?.kind).toBe('question');
  });

  it('answered, go into its request, and the job queues to start', async () => {
    writeProject('test.json', withQuestions());
    const { add } = fakeAdd();
    await projects(add).start('Test', 'A', false);
    const t = transition(jobOf('A'), { type: 'QuestionAnswered', answer: 'Nick, Sam and Lee; a tab.' }, '2026-12-12T11:00:00Z');
    expect(t.rejected).toBeNull();
    expect(t.job.waiting).toBeNull();
    expect(t.job.request).toBe("Do A\n\nDone when: A is done\n\nNick's answers before the start:\nNick, Sam and Lee; a tab.");
    expect(t.effects.some((e) => e.type === 'RunStep')).toBe(false);
    expect(jobsToStart([t.job], 3).map((j) => j.id)).toEqual([t.job.id]);
  });
});

describe('an Add a repo step', () => {
  const withNova = () => {
    const body = testProject();
    body.phases.push({
      name: 'Nova',
      jobs: [
        { id: 'N0', kind: 'add-repo', repo: 'nova', cloneUrl: 'https://github.com/Wardy-uk/NOVA.git', dependsOn: [] } as never,
        { id: 'N1', request: 'Do N1', repo: 'nova', dependsOn: [], doneWhen: 'N1 is done' },
      ],
    });
    return body;
  };
  const NOVA = { name: 'nova', path: 'C:/r/nova' };

  it('lets a job on a repo not in repos.json wait on it, with no problem; it is offered, never started', async () => {
    writeProject('test.json', withNova());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const state = (id: string) => p.view('Test')!.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id)!;
    expect([state('N0').state, state('N0').kind, state('N0').cloneUrl, state('N0').problem]).toEqual(['offered', 'add-repo', 'https://github.com/Wardy-uk/NOVA.git', null]);
    expect([state('N1').state, state('N1').waitsOn, state('N1').problem]).toEqual(['waiting', ['N0'], null]);
    p.setKeepGoing('Test', true);
    await p.tick();
    expect(started(calls)).toEqual(['A', 'C']);
    expect(await p.start('Test', 'N0', false)).toMatch(/N0 is Add a repo: add nova with Add a repo/);
    expect(await p.start('Test', 'N1', true)).toMatch(/can't start until nova is added/);
    expect(started(calls)).toEqual(['A', 'C']);
  });

  it('counts as merged once repos.json has the repo, and its job is then offered', () => {
    writeProject('test.json', withNova());
    const p = projects(fakeAdd().add, () => [...REPOS, NOVA]);
    const state = (id: string) => p.view('Test')!.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id)!.state;
    expect([state('N0'), state('N1')]).toEqual(['merged', 'offered']);
  });

  it('with no Add a repo step, an unknown repo is still a problem', () => {
    const body = withNova();
    body.phases[2]!.jobs.shift();
    writeProject('test.json', body);
    expect(testOf()!.phases[2]!.jobs[0]!.problem).toMatch(/no repo called nova in repos.json/);
  });
});

describe('a planned job done outside the project', () => {
  it('counts as merged for its dependants, and is never offered or started', async () => {
    const body = testProject();
    (body.phases[0]!.jobs[0] as Record<string, unknown>).done = 'merged by hand before the plan';
    writeProject('test.json', body);
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const view = p.view('Test')!;
    const jobs = view.phases.flatMap((ph) => ph.jobs);
    expect(jobs.map((j) => [j.id, j.state])).toEqual([
      ['A', 'merged'],
      ['C', 'offered'],
      ['B', 'offered'],
    ]);
    expect(jobs[0]!.done).toBe('merged by hand before the plan');
    expect(view.phases[0]!.progress).toEqual({ name: 'One', planned: 1, running: 0, merged: 1, wont: 0 });
    p.setKeepGoing('Test', true);
    await p.tick();
    expect(started(calls)).toEqual(['C', 'B']);
    expect(await p.start('Test', 'A', true)).toMatch(/A was done outside the project/);
  });
});

describe('importing the ARIADNE build-jobs note', () => {
  // test/fixtures/plan-phase/ariadne-build-jobs.plan.md: the plan a planning run makes of
  // Projects/DevOps Work Loop/ARIADNE — build jobs (deploy, projects, phase 2).md, imported as written.
  const fixture = readFileSync(resolve('test/fixtures/plan-phase/ariadne-build-jobs.plan.md'), 'utf8');
  const ARIADNE_REPOS = [
    { name: 'ariadne', path: 'C:/Users/NickW/Claude/work-loop' },
    { name: 'neuro', path: 'C:/Users/NickW/Claude/nuero' },
  ];

  it('is accepted as a new project, every job with its repo and dependencies, B1 and B2 done, NOVA behind Add a repo', () => {
    const plan = parsePhasePlan(fixture, null, ARIADNE_REPOS);
    if (typeof plan === 'string') throw new Error(plan);
    const byId = new Map(plan.phase.jobs.map((j) => [j.id, j]));
    expect([...byId.keys()].sort()).toEqual(['A1', 'A2', 'B1', 'B2', 'B3', 'C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'add-nova'].sort());
    const deps = Object.fromEntries(plan.phase.jobs.map((j) => [j.id, [j.repo, ...j.dependsOn]]));
    expect(deps).toEqual({
      A1: ['neuro'],
      B1: ['ariadne'],
      B2: ['ariadne', 'B1'],
      A2: ['ariadne', 'B2'],
      C1: ['ariadne', 'A2'],
      B3: ['ariadne', 'C1'],
      'add-nova': ['NOVA'],
      C0: ['NOVA', 'add-nova'],
      C2: ['NOVA', 'C0'],
      C3: ['NOVA', 'C2'],
      C4: ['NOVA', 'C3'],
      C5: ['ariadne', 'B3', 'C3'],
      C6: ['NOVA', 'C4'],
      C7: ['ariadne', 'C5', 'C6'],
      C8: ['NOVA', 'C6'],
      C9: ['ariadne', 'C7', 'C8'],
    });
    expect(plan.phase.jobs.filter((j) => j.done !== undefined).map((j) => j.id)).toEqual(['B1', 'B2']);
    expect(byId.get('add-nova')).toMatchObject({ kind: 'add-repo', cloneUrl: 'https://github.com/Wardy-uk/NOVA.git' });
    // Each job's done-when as the note gives it, and the context line written out in the C requests.
    expect(byId.get('C3')?.doneWhen).toBe(
      "route tests with a fake database cover each route, ownership and the rejection rule; the build passes. (Needs C2's tables applied for a live check, which is Nick's step.)",
    );
    for (const id of ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9']) {
      expect(byId.get(id)?.request).toMatch(/^Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board\.md`/);
    }
  });

  it("attaches decisions 1 and 2 to C4, decision 3 to C0, and none to any other job", () => {
    const plan = parsePhasePlan(fixture, null, ARIADNE_REPOS);
    if (typeof plan === 'string') throw new Error(plan);
    const asks = Object.fromEntries(plan.phase.jobs.filter((j) => j.questions).map((j) => [j.id, j.questions]));
    expect(Object.keys(asks).sort()).toEqual(['C0', 'C4']);
    expect(asks.C4).toHaveLength(2);
    expect(asks.C4?.[0]).toMatch(/Which three pilot it\?/);
    expect(asks.C4?.[1]).toMatch(/a new NOVA page, or a tab on an existing DevOps page\?/);
    expect(asks.C0).toHaveLength(1);
    expect(asks.C0?.[0]).toMatch(/Where do NOVA job PRs go\?/);
  });

  it('once added, loads with no problem on any job: A1, A2 and Add NOVA offered, the NOVA lane waiting on it', () => {
    addPhase(dir, 'ARIADNE', fixture, ARIADNE_REPOS);
    const { projects: list, errors } = readProjects(dir, ARIADNE_REPOS);
    expect(errors).toEqual([]);
    expect(list[0]!.phases[0]!.jobs.filter((j) => j.problem !== null)).toEqual([]);
    const p = projects(fakeAdd().add, () => ARIADNE_REPOS);
    const view = p.view('ARIADNE')!;
    const state = Object.fromEntries(view.phases[0]!.jobs.map((j) => [j.id, j.state]));
    expect(Object.entries(state).filter(([, s]) => s === 'offered').map(([id]) => id).sort()).toEqual(['A1', 'A2', 'add-nova']);
    expect([state.B1, state.B2, state.C0, state.C4]).toEqual(['merged', 'merged', 'waiting', 'waiting']);
    expect(view.phases[0]!.jobs.find((j) => j.id === 'C0')?.waitsOn).toEqual(['add-nova']);
  });
});

describe('MoSCoW ratings and moves, saved to the project file', () => {
  /**
   * One: D2 (r1), D9 (r1, needs D2), B (r2, with a field the app doesn't know), M (r2, Must, needs B), Z (r2, Could).
   * Two: E (r1, needs D2). The file and its first phase carry fields the app doesn't know too.
   */
  const ranked = () => ({
    name: 'Ranked',
    goal: 'Prove ratings',
    owner: 'Nick',
    phases: [
      {
        name: 'One',
        note: 'keep me',
        jobs: [
          { id: 'D2', request: 'Do D2', repo: 'r1', dependsOn: [], doneWhen: 'x' },
          { id: 'D9', request: 'Do D9', repo: 'r1', dependsOn: ['D2'], doneWhen: 'x' },
          { id: 'B', request: 'Do B', repo: 'r2', dependsOn: [], doneWhen: 'x', reviewer: 'Nick' },
          { id: 'M', request: 'Do M', repo: 'r2', dependsOn: ['B'], doneWhen: 'x', moscow: 'must' },
          { id: 'Z', request: 'Do Z', repo: 'r2', dependsOn: [], doneWhen: 'x', moscow: 'could' },
        ],
      },
      { name: 'Two', jobs: [{ id: 'E', request: 'Do E', repo: 'r1', dependsOn: ['D2'], doneWhen: 'x' }] },
    ],
  });
  const FILE = (): string => join(dir, 'projects', 'ranked.json');
  const text = (): string => readFileSync(FILE(), 'utf8');
  type RawJob = { id: string; dependsOn: string[]; moscow?: string; reviewer?: string };
  const raw = (): { owner?: string; phases: { name: string; note?: string; jobs: RawJob[] }[] } => JSON.parse(text());
  const order = (): string[] => raw().phases.map((p) => `${p.name}: ${p.jobs.map((j) => (j.moscow ? `${j.id}:${j.moscow}` : j.id)).join(' ')}`);
  const deps = (): Record<string, string[]> => Object.fromEntries(raw().phases.flatMap((p) => p.jobs).map((j) => [j.id, j.dependsOn]));
  const DEPS = { D2: [], D9: ['D2'], B: [], M: ['B'], Z: [], E: ['D2'] };

  it("a file with no rating loads as before, every job reading as should; a rating that isn't one of the four is an error (check 1)", () => {
    writeProject('test.json', testProject());
    const view = projects(fakeAdd().add).view('Test')!;
    expect(view.phases.flatMap((p) => p.jobs).map((j) => j.moscow)).toEqual(['should', 'should', 'should']);
    expect(readProjects(dir, REPOS).projects[0]!.phases[0]!.jobs.every((j) => !('moscow' in j))).toBe(true);
    const bad = testProject();
    (bad.phases[0]!.jobs[0] as Record<string, unknown>).moscow = 'soon';
    writeProject('test.json', bad);
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(list).toEqual([]);
    expect(errors[0]!.reason).toBe('phase 1 (One), job 1: "moscow" is must, should, could or wont');
  });

  it('a rating change is saved straight away, on that job only, and survives a restart; nothing starts (check 2)', () => {
    writeProject('ranked.json', ranked());
    const { add, calls } = fakeAdd();
    store.setKeepGoing('Ranked', true, 'now');
    expect(projects(add).move('Ranked', 'B', { rate: 'must' }, false)).toBeNull();
    const after = raw();
    const b = after.phases[0]!.jobs.find((j) => j.id === 'B')!;
    expect(b.moscow).toBe('must');
    expect(b.reviewer).toBe('Nick');
    expect(after.owner).toBe('Nick');
    expect(after.phases[0]!.note).toBe('keep me');
    for (const id of ['D2', 'D9', 'E']) expect(after.phases.flatMap((p) => p.jobs).find((j) => j.id === id)).not.toHaveProperty('moscow');
    expect(deps()).toEqual(DEPS);
    // A fresh read, and a new Projects as after a restart, show it.
    expect(readProjects(dir, REPOS).projects[0]!.phases[0]!.jobs.find((j) => j.id === 'B')!.moscow).toBe('must');
    expect(projects(add).view('Ranked')!.phases[0]!.jobs.find((j) => j.id === 'B')!.moscow).toBe('must');
    expect(calls).toEqual([]);
  });

  it('a drag to another phase, band and place is saved straight away; dependsOn is unchanged and nothing starts (check 3)', () => {
    writeProject('ranked.json', ranked());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(p.move('Ranked', 'E', { to: { phase: 'One', moscow: 'could', before: 'Z' } }, false)).toBeNull();
    expect(order()).toEqual(['One: D2 D9 B M:must E:could Z:could', 'Two: ']);
    expect(p.move('Ranked', 'D9', { to: { phase: 'Two', moscow: 'must', before: null } }, false)).toBeNull();
    expect(order()).toEqual(['One: D2 B M:must E:could Z:could', 'Two: D9:must']);
    const fresh = readProjects(dir, REPOS).projects[0]!;
    expect(fresh.phases.map((ph) => ph.jobs.map((j) => j.id))).toEqual([['D2', 'B', 'M', 'E', 'Z'], ['D9']]);
    expect(deps()).toEqual(DEPS);
    expect(calls).toEqual([]);
  });

  it('a drop that breaks a dependency is refused with its reason, and the file is unchanged byte for byte (check 7)', () => {
    writeProject('ranked.json', ranked());
    const before = text();
    const p = projects(fakeAdd().add);
    expect(p.move('Ranked', 'D9', { to: { phase: 'One', moscow: 'should', before: 'D2' } }, false)).toBe('D9 needs D2 first');
    expect(p.move('Ranked', 'D2', { to: { phase: 'Two', moscow: 'should', before: null } }, false)).toBe('D9 needs D2 first');
    expect(p.move('Ranked', 'D2', { rate: 'could' }, false)).toBe('D9 needs D2 first');
    expect(text()).toBe(before);
  });

  it("making a depended-on job Won't asks first, naming the Must, and changes nothing; confirmed, it saves (check 8)", () => {
    writeProject('ranked.json', ranked());
    const before = text();
    const p = projects(fakeAdd().add);
    expect(p.move('Ranked', 'B', { rate: 'wont' }, false)).toEqual({ ask: "M (Must) depends on B. Make B Won't anyway?" });
    expect(text()).toBe(before);
    expect(p.move('Ranked', 'B', { rate: 'wont' }, true)).toBeNull();
    expect(order()[0]).toBe('One: D2 D9 M:must Z:could B:wont');
    // Z has no dependants: no question.
    expect(p.move('Ranked', 'Z', { rate: 'wont' }, false)).toBeNull();
  });

  it('a running job, a merged one and one done elsewhere are refused, and the file is unchanged (check 9)', async () => {
    const body = ranked();
    (body.phases[1]!.jobs as object[]).push({ id: 'X', request: 'Do X', repo: 'r2', dependsOn: [], doneWhen: 'x', done: 'merged by hand' });
    writeProject('ranked.json', body);
    const { add } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Ranked', 'Z', false)).toBeNull();
    const before = text();
    expect(p.move('Ranked', 'Z', { step: 'up' }, false)).toBe('Z is running');
    expect(p.move('Ranked', 'Z', { rate: 'must' }, false)).toBe('Z is running');
    markMerged('Z');
    expect(p.move('Ranked', 'Z', { to: { phase: 'Two', moscow: 'should', before: null } }, false)).toBe('Z has merged');
    expect(p.move('Ranked', 'X', { rate: 'must' }, false)).toBe('X was done outside the project');
    expect(text()).toBe(before);
  });

  it('Up and Down write the same file as the matching drag, within a band, into the next band and into the next phase (check 10)', () => {
    const cases: [id: string, dir: 'up' | 'down', drop: { phase: string; moscow: 'must' | 'should' | 'could' | 'wont'; before: string | null }][] = [
      ['D9', 'down', { phase: 'One', moscow: 'should', before: null }],
      ['B', 'up', { phase: 'One', moscow: 'should', before: 'D9' }],
      ['B', 'down', { phase: 'One', moscow: 'could', before: 'Z' }],
      ['D2', 'up', { phase: 'One', moscow: 'must', before: null }],
      ['Z', 'down', { phase: 'Two', moscow: 'must', before: null }],
    ];
    for (const [id, step, drop] of cases) {
      writeProject('ranked.json', ranked());
      expect(projects(fakeAdd().add).move('Ranked', id, { step }, false), `${id} ${step}`).toBeNull();
      const stepped = text();
      writeProject('ranked.json', ranked());
      expect(projects(fakeAdd().add).move('Ranked', id, { to: drop }, false)).toBeNull();
      expect(text(), `${id} ${step}`).toBe(stepped);
    }
    // Into the next band changes the rating; at the very top there is nowhere to go.
    writeProject('ranked.json', ranked());
    const p = projects(fakeAdd().add);
    expect(p.move('Ranked', 'B', { step: 'down' }, false)).toBeNull();
    expect(order()[0]).toBe('One: D2 D9 M:must B:could Z:could');
    expect(p.move('Ranked', 'M', { step: 'up' }, false)).toBe("M can't go further up");
    // And a step that breaks a dependency is refused as the drag is.
    expect(p.move('Ranked', 'D9', { step: 'up' }, false)).toBe('D9 needs D2 first');
  });

  it("a rating change from the tag can be put back with the tag: should -> must -> should, with a Should needing it", () => {
    writeProject('ranked.json', ranked());
    const p = projects(fakeAdd().add);
    // D9, a Should, needs D2. D2 goes up to Must, then back to Should, where it started.
    expect(p.move('Ranked', 'D2', { rate: 'must' }, false)).toBeNull();
    expect(p.move('Ranked', 'D2', { rate: 'should' }, false)).toBeNull();
    expect(raw().phases[0]!.jobs.find((j) => j.id === 'D2')!.moscow).toBe('should');
    expect(deps()).toEqual(DEPS);
  });

  it("a confirmed Won't can be put back with the tag: B (M needs it) to wont, then back to should", () => {
    writeProject('ranked.json', ranked());
    const p = projects(fakeAdd().add);
    expect(p.move('Ranked', 'B', { rate: 'wont' }, true)).toBeNull();
    expect(p.move('Ranked', 'B', { rate: 'should' }, false)).toBeNull();
    expect(raw().phases[0]!.jobs.find((j) => j.id === 'B')!.moscow).toBe('should');
    expect(deps()).toEqual(DEPS);
  });
});

describe('a project that bypasses the hand-off card (bypassHandoff)', () => {
  it('"bypassHandoff": true resolves with the flag; missing or false resolves with no such field', () => {
    writeProject('test.json', { ...testProject(), bypassHandoff: true });
    expect(readProjects(dir, REPOS).projects[0]!.bypassHandoff).toBe(true);
    writeProject('test.json', { ...testProject(), bypassHandoff: false });
    expect('bypassHandoff' in readProjects(dir, REPOS).projects[0]!).toBe(false);
    writeProject('test.json', testProject());
    expect('bypassHandoff' in readProjects(dir, REPOS).projects[0]!).toBe(false);
  });

  it('refuses a "bypassHandoff" that is not true or false, naming it', () => {
    writeProject('test.json', { ...testProject(), bypassHandoff: 'yes' });
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(list).toEqual([]);
    expect(errors[0]?.reason).toContain('bypassHandoff');
  });

  it('its planned jobs start with sizeBypass; another project\'s carry none', async () => {
    writeProject('test.json', { ...testProject(), bypassHandoff: true });
    const { add, calls } = fakeAdd();
    expect(await projects(add).start('Test', 'A', false)).toBeNull();
    expect(calls[0]!.sizeBypass).toBe(true);
    expect(jobOf('A').sizeBypass).toBe(true);
    writeProject('test.json', testProject());
    const other = fakeAdd();
    expect(await projects(other.add).start('Test', 'C', false)).toBeNull();
    expect('sizeBypass' in other.calls[0]!).toBe(false);
    expect(jobOf('C').sizeBypass ?? false).toBe(false);
  });
});

describe('a hard planned job (check 10)', () => {
  it('"hard": true starts a hard job; one without it starts a job that is not', async () => {
    const body = testProject();
    (body.phases[0]!.jobs[0] as { hard?: boolean }).hard = true;
    writeProject('test.json', body);
    expect(readProjects(dir, REPOS).projects[0]!.phases[0]!.jobs.map((j) => [j.id, j.hard])).toEqual([
      ['A', true],
      ['C', undefined],
    ]);
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(await p.start('Test', 'C', false)).toBeNull();
    expect(calls.map((c) => [c.project?.plannedId, c.hard])).toEqual([
      ['A', true],
      ['C', undefined],
    ]);
    expect(jobOf('A').hard).toBe(true);
    expect(jobOf('C').hard).toBe(false);
  });

  it('refuses a "hard" that is not true or false, saying so', () => {
    const body = testProject();
    (body.phases[0]!.jobs[0] as { hard?: unknown }).hard = 'yes';
    writeProject('test.json', body);
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(list).toEqual([]);
    expect(errors[0]?.reason).toContain('"hard" is true or false');
  });
});

describe('a lean project and lean planned jobs (D58)', () => {
  const leanOn = (body: ReturnType<typeof testProject>, id: string, lean: unknown): void => {
    (body.phases[0]!.jobs.find((j) => j.id === id) as { lean?: unknown }).lean = lean;
  };

  it('"lean": true on the project or a planned job resolves with the flag; missing or false resolves with no such field', () => {
    writeProject('test.json', { ...testProject(), lean: true });
    expect(readProjects(dir, REPOS).projects[0]!.lean).toBe(true);
    writeProject('test.json', { ...testProject(), lean: false });
    expect('lean' in readProjects(dir, REPOS).projects[0]!).toBe(false);
    writeProject('test.json', testProject());
    expect('lean' in readProjects(dir, REPOS).projects[0]!).toBe(false);
    const body = testProject();
    leanOn(body, 'A', true);
    leanOn(body, 'C', false);
    writeProject('test.json', body);
    expect(readProjects(dir, REPOS).projects[0]!.phases[0]!.jobs.map((j) => [j.id, j.lean])).toEqual([
      ['A', true],
      ['C', false],
    ]);
  });

  it('refuses a "lean" that is not true or false, on the project or a job, naming it', () => {
    writeProject('test.json', { ...testProject(), lean: 'yes' });
    expect(readProjects(dir, REPOS).errors[0]?.reason).toContain('"lean" is true or false');
    const body = testProject();
    leanOn(body, 'A', 'yes');
    writeProject('test.json', body);
    expect(readProjects(dir, REPOS).errors[0]?.reason).toContain('"lean" is true or false');
  });

  it('every job of a lean project starts lean; a job saying false starts full; nothing set starts full', async () => {
    const body = { ...testProject(), lean: true };
    leanOn(body, 'C', false);
    writeProject('test.json', body);
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(await p.start('Test', 'C', false)).toBeNull();
    expect(calls.map((c) => [c.project?.plannedId, c.lean])).toEqual([
      ['A', true],
      ['C', undefined],
    ]);
    expect(jobOf('A').lean).toBe(true);
    expect('lean' in jobOf('C')).toBe(false);
  });

  it('a project that says nothing starts its jobs full', async () => {
    writeProject('test.json', testProject());
    const { add, calls } = fakeAdd();
    expect(await projects(add).start('Test', 'A', false)).toBeNull();
    expect('lean' in calls[0]!).toBe(false);
    expect('lean' in jobOf('A')).toBe(false);
  });

  it('a planned job saying true is lean in a project that says nothing, and a hard job is never started lean', async () => {
    const body = testProject();
    leanOn(body, 'A', true);
    (body.phases[0]!.jobs.find((j) => j.id === 'C') as { lean?: boolean; hard?: boolean }).lean = true;
    (body.phases[0]!.jobs.find((j) => j.id === 'C') as { hard?: boolean }).hard = true;
    writeProject('test.json', body);
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(await p.start('Test', 'C', false)).toBeNull();
    expect(calls.map((c) => [c.project?.plannedId, c.lean, c.hard])).toEqual([
      ['A', true, undefined],
      ['C', undefined, true],
    ]);
  });
});
