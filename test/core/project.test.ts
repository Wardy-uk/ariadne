import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import {
  type ResolvedPlanned,
  type ResolvedProject,
  beforePlanning,
  canStart,
  currentPhase,
  describeProject,
  offersOf,
  phaseLine,
  plannedQuestion,
  plannedRequest,
  plannedState,
  progressOf,
  projectNamed,
  skipKey,
  skippedKeys,
  toAutoStart,
  viewOf,
} from '../../src/core/project.js';

const T0 = '2026-12-12T09:00:00.000Z';

const planned = (id: string, repoPath: string, dependsOn: string[] = [], over: Partial<ResolvedPlanned> = {}): ResolvedPlanned => ({
  id,
  request: `Do ${id}`,
  repo: repoPath.split('/').pop() ?? repoPath,
  dependsOn,
  doneWhen: `${id} is done`,
  repoPath,
  problem: null,
  ...over,
});

/** The test project: phase 1 has A (r1) and C (r2); phase 2 has B (r1), which depends on A. */
function project(cRepo = 'C:/r/r2'): ResolvedProject {
  return {
    name: 'Test',
    goal: 'Prove projects',
    file: 'test.json',
    phases: [
      { name: 'One', jobs: [planned('A', 'C:/r/r1'), planned('C', cRepo)] },
      { name: 'Two', jobs: [planned('B', 'C:/r/r1', ['A'])] },
    ],
  };
}

let n = 0;
/** A job for a planned job, as the runner adds it: queued, then moved on by `over`. */
function jobFor(id: string, over: Partial<Job> = {}, repoPath = id === 'C' ? 'C:/r/r2' : 'C:/r/r1'): Job {
  n++;
  return {
    ...createJob({ id: `job-${n}`, request: `Do ${id}`, kind: 'build', repoPath, baseBranch: 'main', project: { project: 'Test', plannedId: id } }, T0),
    ...over,
  };
}
const merged: Partial<Job> = { stage: 'done', closed: null, prUrl: 'https://x/pr/1' };
const cancelled: Partial<Job> = { stage: 'done', closed: { reason: 'Nick cancelled it' } };
const ids = (list: ResolvedPlanned[]): string[] => list.map((j) => j.id);
const none = new Set<string>();

describe('offers', () => {
  it('with no jobs yet, offers A and C, not B', () => {
    expect(ids(offersOf(project(), [], none))).toEqual(['A', 'C']);
    expect(plannedState(project(), planned('B', 'C:/r/r1', ['A']), [], none)).toBe('waiting');
  });

  it("after A's job is started, offers neither A nor B", () => {
    const jobs = [jobFor('A', { stage: 'building', step: 'build', running: true })];
    expect(ids(offersOf(project(), jobs, none))).toEqual(['C']);
    expect(plannedState(project(), planned('A', 'C:/r/r1'), jobs, none)).toBe('running');
  });

  it("offers B once A's PR is marked merged", () => {
    expect(ids(offersOf(project(), [jobFor('A', merged)], none))).toEqual(['C', 'B']);
  });

  it("doesn't offer B if A's job was cancelled; A shows as ended", () => {
    const jobs = [jobFor('A', cancelled)];
    expect(ids(offersOf(project(), jobs, none))).toEqual(['C']);
    expect(plannedState(project(), planned('A', 'C:/r/r1'), jobs, none)).toBe('ended');
  });

  it('a planned job with a problem is never offered', () => {
    const p = project();
    p.phases[0]!.jobs[1] = planned('C', 'C:/r/r2', [], { problem: 'no repo called r9 in repos.json', repoPath: null });
    expect(ids(offersOf(p, [], none))).toEqual(['A']);
    expect(canStart(p, 'C', [], true)).toContain('no repo called r9');
  });

  it('a Skip hides the offer while it lasts', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    const skipped = skippedKeys(
      [
        { key: skipKey('Test', 'A'), kind: 'skip', until: '2026-12-13T10:00:00Z' },
        { key: skipKey('Test', 'C'), kind: 'skip', until: '2026-12-12T09:00:00Z' },
        { key: 'ND-1', kind: 'skip', until: '2026-12-13T10:00:00Z' },
      ],
      now,
    );
    expect([...skipped]).toEqual([skipKey('Test', 'A')]);
    expect(ids(offersOf(project(), [], skipped))).toEqual(['C']);
  });
});

describe('progress', () => {
  const counts = (jobs: Job[]) => progressOf(project(), jobs).map(({ planned, running, merged }) => [planned, running, merged]);

  it('at the start: phase 1 is 2/0/0 and phase 2 is 1/0/0', () => {
    expect(counts([])).toEqual([
      [2, 0, 0],
      [1, 0, 0],
    ]);
  });

  it('with A and C started: phase 1 is 0/2/0', () => {
    expect(counts([jobFor('A', { stage: 'understanding' }), jobFor('C', { stage: 'plan' })])).toEqual([
      [0, 2, 0],
      [1, 0, 0],
    ]);
  });

  it('with A merged and C running: phase 1 is 0/1/1', () => {
    expect(counts([jobFor('A', merged), jobFor('C', { stage: 'review' })])).toEqual([
      [0, 1, 1],
      [1, 0, 0],
    ]);
  });

  it('an ended job counts as planned', () => {
    expect(counts([jobFor('A', cancelled)])[0]).toEqual([2, 0, 0]);
  });
});

describe('starting by hand', () => {
  it("refuses a plain Start of B before A merges, with a reason; Start anyway is allowed", () => {
    const jobs = [jobFor('A', { stage: 'pr', prUrl: 'https://x/pr/1' })];
    expect(canStart(project(), 'B', jobs, false)).toMatch(/B waits on A to merge first.*Start anyway/);
    expect(canStart(project(), 'B', jobs, true)).toBeNull();
    expect(canStart(project(), 'B', [jobFor('A', merged)], false)).toBeNull();
  });

  it('refuses a job already running or merged, and allows one that ended to start again', () => {
    expect(canStart(project(), 'A', [jobFor('A', { stage: 'building' })], false)).toMatch(/already running/);
    expect(canStart(project(), 'A', [jobFor('A', merged)], false)).toMatch(/already merged/);
    expect(canStart(project(), 'A', [jobFor('A', cancelled)], false)).toBeNull();
    expect(canStart(project(), 'Z', [], false)).toMatch(/no planned job Z/);
  });

  it("the job's request is the planned request, a blank line, then its done-when", () => {
    expect(plannedRequest({ request: 'Add the model', doneWhen: 'its tests pass' })).toBe('Add the model\n\nDone when: its tests pass');
  });
});

describe('keep going', () => {
  const on = () => true;
  const off = () => false;
  const picked = (list: { planned: ResolvedPlanned }[]) => list.map((p) => p.planned.id);

  it('with the switch off, starts nothing, whatever is offered', () => {
    expect(toAutoStart([project()], [], none, off, [])).toEqual([]);
  });

  it('starts A and C together: they are on different repos', () => {
    expect(picked(toAutoStart([project()], [], none, on, []))).toEqual(['A', 'C']);
  });

  it('with C on r1 too, starts only A, and C once A is merged or ended, never while A is open', () => {
    const p = project('C:/r/r1');
    expect(picked(toAutoStart([p], [], none, on, []))).toEqual(['A']);
    expect(picked(toAutoStart([p], [jobFor('A', { stage: 'pr' }, 'C:/r/r1')], none, on, []))).toEqual([]);
    // Merged: B is offered too, but r1 takes one at a time, oldest phase first.
    expect(picked(toAutoStart([p], [jobFor('A', merged, 'C:/r/r1')], none, on, []))).toEqual(['C']);
    expect(picked(toAutoStart([p], [jobFor('A', cancelled, 'C:/r/r1')], none, on, []))).toEqual(['C']);
  });

  it('treats a repo as busy with any open job on it, whoever started it, with paths compared loosely', () => {
    const mine = { ...createJob({ id: 'job-hand', request: 'x', kind: 'build', repoPath: 'c:\\R\\r1\\', baseBranch: 'main' }, T0) };
    expect(picked(toAutoStart([project()], [mine], none, on, []))).toEqual(['C']);
  });

  it('starts B once A is merged, and not before', () => {
    const c = jobFor('C', { stage: 'building' });
    expect(picked(toAutoStart([project()], [jobFor('A', { stage: 'pr' }), c], none, on, []))).toEqual([]);
    expect(picked(toAutoStart([project()], [jobFor('A', merged), c], none, on, []))).toEqual(['B']);
  });

  it("doesn't start a skipped job, one in flight, one whose start failed, or a cancelled one", () => {
    expect(picked(toAutoStart([project()], [], new Set([skipKey('Test', 'A')]), on, []))).toEqual(['C']);
    expect(picked(toAutoStart([project()], [], none, on, [{ project: 'Test', plannedId: 'A', repoPath: 'C:/r/r1' }]))).toEqual(['C']);
    expect(picked(toAutoStart([project()], [], none, on, [], new Set([skipKey('Test', 'C')])))).toEqual(['A']);
    expect(picked(toAutoStart([project()], [jobFor('A', cancelled), jobFor('C', merged)], none, on, []))).toEqual([]);
  });
});

describe('describeProject', () => {
  it('lists the planned jobs by phase with state and job id, then the progress and the switch', () => {
    const a = jobFor('A', merged);
    const c = jobFor('C', { stage: 'building' });
    const text = describeProject(viewOf(project(), [a, c], none, true));
    expect(text).toContain('Test: Prove projects');
    expect(text).toContain('One: 0 planned · 1 running · 1 merged');
    expect(text).toMatch(new RegExp(`A {2}merged {2}${a.id}`));
    expect(text).toMatch(new RegExp(`C {2}running {2}${c.id}`));
    expect(text).toContain('Two: 1 planned · 0 running · 0 merged');
    expect(text).toMatch(/B {2}offered {2}no job/);
    expect(text).toContain('keep going: on');
    expect(describeProject(viewOf(project(), [], none, false))).toMatch(/B {2}waiting {2}no job {2}r1 {2}waits on A[\s\S]*keep going: off/);
    expect(describeProject(viewOf(project(), [jobFor('A', cancelled)], none, false))).toMatch(/A {2}ended .*ended: Nick cancelled it/);
  });
});

describe("what planning adds: questions, Add a repo steps and jobs done elsewhere", () => {
  it("makes one card of a job's questions, numbered when there are several; none with no questions", () => {
    expect(plannedQuestion({ id: 'C4', questions: ['Which three?', 'Page or tab?'] })).toBe(
      'Before C4 starts, the plan leaves this to you:\n1. Which three?\n2. Page or tab?\nYour answer goes into its request.',
    );
    expect(plannedQuestion({ id: 'C0', questions: ['Where do PRs go?'] })).toBe('Before C0 starts, the plan leaves this to you:\nWhere do PRs go?\nYour answer goes into its request.');
    expect(plannedQuestion({ id: 'A' })).toBeNull();
    expect(plannedQuestion({ id: 'A', questions: [] })).toBeNull();
  });

  /** One: A done elsewhere, N0 adding repo n (not known yet), N1 on n, D on r1 after A and N1. */
  const planning = (nKnown = false): ResolvedProject => ({
    name: 'Test',
    goal: 'Prove planning',
    file: 'test.json',
    phases: [
      {
        name: 'One',
        jobs: [
          planned('A', 'C:/r/r1', [], { done: 'merged by hand' }),
          planned('N0', 'C:/r/n', [], { kind: 'add-repo', repo: 'n', repoPath: nKnown ? 'C:/r/n' : null }),
          planned('N1', 'C:/r/n', [], { repo: 'n', repoPath: nKnown ? 'C:/r/n' : null }),
          planned('D', 'C:/r/r1', ['A', 'N1']),
        ],
      },
    ],
  });
  const stateOf = (p: ResolvedProject, id: string, jobs: Job[] = []) => plannedState(p, p.phases[0]!.jobs.find((j) => j.id === id)!, jobs, none);

  it('counts a job done elsewhere as merged: never offered, and its dependants wait only on the rest', () => {
    const p = planning();
    expect(stateOf(p, 'A')).toBe('merged');
    expect(ids(offersOf(p, [], none))).toEqual(['N0']);
    expect(canStart(p, 'A', [], true)).toBe('A was done outside the project: merged by hand');
    expect(progressOf(p, [])[0]).toEqual({ name: 'One', planned: 3, running: 0, merged: 1 });
  });

  it("offers an Add a repo step, never starts or auto-starts it, and holds its repo's jobs until the repo is known", () => {
    const p = planning();
    expect(stateOf(p, 'N0')).toBe('offered');
    expect(stateOf(p, 'N1')).toBe('waiting');
    expect(viewOf(p, [], none, true).phases[0]!.jobs.find((j) => j.id === 'N1')?.waitsOn).toEqual(['N0']);
    expect(canStart(p, 'N0', [], false)).toMatch(/N0 is Add a repo/);
    expect(canStart(p, 'N1', [], true)).toMatch(/can't start until n is added/);
    expect(toAutoStart([p], [], none, () => true, [])).toEqual([]);

    const known = planning(true);
    expect([stateOf(known, 'N0'), stateOf(known, 'N1')]).toEqual(['merged', 'offered']);
    expect(toAutoStart([known], [], none, () => true, []).map((x) => x.planned.id)).toEqual(['N1']);
  });

  it('shows the new fields in the view and in ctl project', () => {
    const view = viewOf(planning(), [], none, false);
    const n0 = view.phases[0]!.jobs.find((j) => j.id === 'N0')!;
    expect([n0.kind, n0.questions, n0.done]).toEqual(['add-repo', [], null]);
    const text = describeProject(view);
    expect(text).toMatch(/A {2}merged {2}no job {2}r1 {2}done: merged by hand/);
    expect(text).toMatch(/N0 {2}offered {2}no job {2}n {2}add-repo/);
  });
});

describe("a project's current phase, for Open project and the project screen", () => {
  /** A view whose phases have these merged and total counts (the rest planned). */
  const counted = (...phases: [merged: number, total: number][]) => ({
    name: 'ARIADNE',
    phases: phases.map(([merged, total], i) => ({ name: `P${i + 1}`, progress: { name: `P${i + 1}`, planned: total - merged, running: 0, merged } })),
  });
  const titled = (job: Job): string => job.title ?? job.id;
  const planJob = (project: string, over: Partial<Job> = {}): Job => ({
    ...createJob({ id: `job-p${++n}`, request: 'Plan', title: `Plan ${project}`, kind: 'plan-phase', repoPath: '', baseBranch: '', planning: { project, brief: 'C:/v/b.md' } }, T0),
    ...over,
  });

  it('phase 1 all merged and phase 2 with 4 of 9 merged reads "Phase 2 · 4 of 9 merged"', () => {
    expect(currentPhase(counted([3, 3], [4, 9]))).toEqual({ number: 2, name: 'P2', merged: 4, total: 9 });
    expect(phaseLine(counted([3, 3], [4, 9]))).toBe('Phase 2 · 4 of 9 merged');
    // Running jobs count in the total, not as merged.
    expect(phaseLine({ phases: [{ name: 'X', progress: { name: 'X', planned: 1, running: 2, merged: 3 } }] })).toBe('Phase 1 · 3 of 6 merged');
  });

  it('is the first phase not all merged, the last once all are, and none with no phases', () => {
    expect(phaseLine(counted([1, 3], [0, 2]))).toBe('Phase 1 · 1 of 3 merged');
    expect(phaseLine(counted([3, 3], [2, 2]))).toBe('Phase 2 · 2 of 2 merged');
    expect(currentPhase(counted())).toBeNull();
    expect(phaseLine(counted())).toBe('No phase planned yet');
  });

  it('from a real view: the test project with nothing merged is on phase 1', () => {
    expect(phaseLine(viewOf(project(), [], none, false))).toBe('Phase 1 · 0 of 2 merged');
    expect(phaseLine(viewOf(project(), [jobFor('A', merged), jobFor('C', merged)], none, false))).toBe('Phase 2 · 0 of 1 merged');
  });

  it('before planning another: says what the current phase has not merged (check 12)', () => {
    expect(beforePlanning(counted([3, 3], [4, 9]), [], titled)).toEqual(['Phase 2 (P2) has 5 jobs not merged yet.']);
    expect(beforePlanning(counted([0, 1]), [], titled)).toEqual(['Phase 1 (P1) has 1 job not merged yet.']);
  });

  it("before planning another: names a planning job for this project that isn't in Done, case ignored", () => {
    const open = planJob('ariadne', { stage: 'plan', step: 'plan-phase' });
    expect(beforePlanning(counted([2, 2]), [open], titled)).toEqual(['A planning job for this project is still open: Plan ariadne.']);
    // Queued counts as open too.
    expect(beforePlanning(counted([2, 2]), [planJob('ARIADNE')], titled)).toHaveLength(1);
  });

  it('before planning another: nothing with every phase merged and no planning job open', () => {
    const done = planJob('ARIADNE', { stage: 'done', closed: null });
    const ended = planJob('ARIADNE', { stage: 'done', closed: { reason: 'Nick cancelled it' } });
    const other = planJob('Tally', { stage: 'plan' });
    const build = jobFor('A', { stage: 'building' });
    expect(beforePlanning(counted([2, 2], [1, 1]), [done, ended, other, build], titled)).toEqual([]);
    expect(beforePlanning(counted(), [], titled)).toEqual([]);
  });

  it('knows a name already taken, case and spaces ignored', () => {
    expect(projectNamed('ariadne', ['Tally', 'ARIADNE'])).toBe('ARIADNE');
    expect(projectNamed(' Ariadne ', ['ARIADNE'])).toBe('ARIADNE');
    expect(projectNamed('Ariadne2', ['ARIADNE'])).toBeNull();
    expect(projectNamed('  ', ['ARIADNE'])).toBeNull();
  });
});
