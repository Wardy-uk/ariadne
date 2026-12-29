import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import {
  type MoveOutcome,
  type MoveTarget,
  type ResolvedPlanned,
  type ResolvedProject,
  beforePlanning,
  busyRepoJob,
  canStart,
  currentPhase,
  describeProject,
  moscowOf,
  moveOf,
  offersOf,
  otherPartsOf,
  parseMove,
  partAsk,
  partLabel,
  partsPlan,
  phaseLine,
  plannedQuestion,
  plannedRequest,
  plannedState,
  progressLine,
  progressOf,
  projectNamed,
  rateTarget,
  skipKey,
  skippedKeys,
  stepTarget,
  ticketPartIds,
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

  it('an answered or handed-off job counts as ended, never as merged', () => {
    const answered = { ...merged, outcome: { kind: 'answer' as const, at: T0, summary: 'a finding' } };
    const handedOff = { ...merged, outcome: { kind: 'handoff' as const, at: T0, summary: 'too big', limit: '9 files (limit 5)', branch: null } };
    const verdict = { ...merged, outcome: { kind: 'verdict' as const, at: T0, summary: 'a re-run fixes it', verdict: { verdict: 'close' as const, confidence: 'high' as const, cheapCheck: 'none' as const, summary: 'a re-run fixes it', evidence: ['ND-1'], nextStep: 'Close it' } } };
    for (const done of [answered, handedOff, verdict]) {
      expect(plannedState(project(), planned('A', 'C:/r/r1'), [jobFor('A', done)], none)).toBe('ended');
      expect(ids(offersOf(project(), [jobFor('A', done)], none))).toEqual(['C']);
    }
    expect(plannedState(project(), planned('A', 'C:/r/r1'), [jobFor('A', merged)], none)).toBe('merged');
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
    // B depends on C, which is on another repo: Start anyway gets past the wait.
    const p = project();
    p.phases[1] = { name: 'Two', jobs: [planned('B', 'C:/r/r1', ['C'])] };
    const jobs = [jobFor('C', { stage: 'pr', prUrl: 'https://x/pr/1' })];
    expect(canStart(p, 'B', jobs, false)).toMatch(/B waits on C to merge first.*Start anyway/);
    expect(canStart(p, 'B', jobs, true)).toBeNull();
    expect(canStart(p, 'B', [jobFor('C', merged)], false)).toBeNull();
    expect(canStart(project(), 'B', [jobFor('A', merged)], false)).toBeNull();
  });

  it("refuses a start while another job not in Done holds the repo, even with Start anyway; Done or an in-flight start of another repo doesn't", () => {
    const why = /can't start: r1 already has a job on it \(job-\d+\): start it once that job is done/;
    // A's own open PR holds r1, so B (same repo) can't start, anyway or not.
    const open = [jobFor('A', { stage: 'pr', prUrl: 'https://x/pr/1' })];
    expect(canStart(project(), 'B', open, false)).toMatch(why);
    expect(canStart(project(), 'B', open, true)).toMatch(why);
    // Another planned job on r1, or a job not from any project, holds it as well; the path is compared like keep going's.
    const stray = { ...createJob({ id: 'job-stray', request: 'x', kind: 'build', repoPath: 'c:\\R\\r1\\', baseBranch: 'main' }, T0), stage: 'building' as const };
    expect(canStart(project(), 'A', [stray], false)).toMatch(/r1 already has a job on it \(job-stray\)/);
    // Done (merged or ended) frees it; so does a job on another repo.
    expect(canStart(project(), 'B', [jobFor('A', merged)], true)).toBeNull();
    expect(canStart(project(), 'A', [jobFor('C', { stage: 'building' }), { ...stray, stage: 'done' }], false)).toBeNull();
    expect(canStart(project(), 'A', [jobFor('A', cancelled)], false)).toBeNull();
    // A start in flight on the repo holds it too.
    const flying = [{ project: 'Test', plannedId: 'C', repoPath: 'C:/r/r1' }];
    expect(canStart(project(), 'A', [], false, flying)).toMatch(/r1 already has a job on it \(Test\/C, starting\)/);
    expect(canStart(project(), 'A', [], false, [{ ...flying[0]!, repoPath: 'C:/r/r2' }])).toBeNull();
    expect(busyRepoJob([], 'C:/r/r1')).toBeNull();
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
    expect(progressOf(p, [])[0]).toEqual({ name: 'One', planned: 3, running: 0, merged: 1, wont: 0 });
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
    phases: phases.map(([merged, total], i) => ({ name: `P${i + 1}`, progress: { name: `P${i + 1}`, planned: total - merged, running: 0, merged, wont: 0 } })),
  });
  const titled = (job: Job): string => job.title ?? job.id;
  const planJob = (project: string, over: Partial<Job> = {}): Job => ({
    ...createJob({ id: `job-p${++n}`, request: 'Plan', title: `Plan ${project}`, kind: 'plan-phase', repoPath: '', baseBranch: '', planning: { project, brief: 'C:/v/b.md' } }, T0),
    ...over,
  });

  it('phase 1 all merged and phase 2 with 4 of 9 merged reads "Phase 2 · 4 of 9 merged"', () => {
    expect(currentPhase(counted([3, 3], [4, 9]))).toEqual({ number: 2, name: 'P2', merged: 4, total: 9, wont: 0 });
    expect(phaseLine(counted([3, 3], [4, 9]))).toBe('Phase 2 · 4 of 9 merged');
    // Running jobs count in the total, not as merged.
    expect(phaseLine({ phases: [{ name: 'X', progress: { name: 'X', planned: 1, running: 2, merged: 3, wont: 0 } }] })).toBe('Phase 1 · 3 of 6 merged');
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

describe('MoSCoW: bands, keep going and progress', () => {
  /** One phase: X (Could, r1), Y (Should, r2), Z (Must, r3), listed in that order. */
  const banded = (): ResolvedProject => ({
    name: 'Test',
    goal: 'Prove bands',
    file: 'test.json',
    phases: [
      {
        name: 'One',
        jobs: [planned('X', 'C:/r/r1', [], { moscow: 'could' }), planned('Y', 'C:/r/r2', [], { moscow: 'should' }), planned('Z', 'C:/r/r3', [], { moscow: 'must' })],
      },
    ],
  });
  const picked = (list: { planned: ResolvedPlanned }[]) => list.map((p) => p.planned.id);

  it('a job with no rating reads as should (check 1)', () => {
    expect(moscowOf({})).toBe('should');
    expect(moscowOf({ moscow: 'must' })).toBe('must');
    expect(viewOf(project(), [], none, false).phases.flatMap((p) => p.jobs.map((j) => j.moscow))).toEqual(['should', 'should', 'should']);
  });

  it('keep going starts Must, then Should, then Could, whatever their list order (check 4)', () => {
    expect(ids(offersOf(banded(), [], none))).toEqual(['Z', 'Y', 'X']);
    expect(picked(toAutoStart([banded()], [], none, () => true, []))).toEqual(['Z', 'Y', 'X']);
  });

  it('within a band, on one repo, keep going starts the one listed first (check 4)', () => {
    const p = banded();
    p.phases[0]!.jobs.push(planned('S2', 'C:/r/r2', [], { moscow: 'should' }));
    p.phases[0]!.jobs.unshift(planned('S1', 'C:/r/r2', [], { moscow: 'should' }));
    // r2 has S1, Y and S2, all Should: S1 is listed first. Y and S2 wait for r2, so the Could X, on a free repo, waits too.
    expect(picked(toAutoStart([p], [], none, () => true, []))).toEqual(['Z', 'S1']);
    expect(ids(offersOf(p, [], none))).toEqual(['Z', 'S1', 'Y', 'S2', 'X']);
  });

  it('keeps the oldest phase first: a Must in phase 2 waits behind a Could in phase 1', () => {
    const p = banded();
    p.phases.push({ name: 'Two', jobs: [planned('M2', 'C:/r/r1', [], { moscow: 'must' })] });
    expect(ids(offersOf(p, [], none))).toEqual(['Z', 'Y', 'X', 'M2']);
    expect(picked(toAutoStart([p], [], none, () => true, []))).toEqual(['Z', 'Y', 'X']);
  });

  it("never offers or auto-starts a Won't, which Nick can still start by hand (check 5)", () => {
    const p = banded();
    p.phases[0]!.jobs.push(planned('W', 'C:/r/r4', [], { moscow: 'wont' }));
    expect(plannedState(p, p.phases[0]!.jobs[3]!, [], none)).toBe('offered');
    expect(ids(offersOf(p, [], none))).not.toContain('W');
    expect(picked(toAutoStart([p], [], none, () => true, []))).not.toContain('W');
    expect(canStart(p, 'W', [], false)).toBeNull();
  });

  /** Phase One: 10 jobs, J0..J7 merged, J8 and J9 Won't; phase Two: K, offered. */
  const tenWithTwoWont = () => {
    const p: ResolvedProject = {
      name: 'Test',
      goal: 'Prove progress',
      file: 'test.json',
      phases: [
        {
          name: 'One',
          jobs: Array.from({ length: 10 }, (_, i) => planned(`J${i}`, `C:/r/j${i}`, [], i >= 8 ? { moscow: 'wont' } : {})),
        },
        { name: 'Two', jobs: [planned('K', 'C:/r/k')] },
      ],
    };
    const jobs = Array.from({ length: 8 }, (_, i) => jobFor(`J${i}`, merged, `C:/r/j${i}`));
    return { p, jobs };
  };

  it("counts Won'ts apart: 8 of 10 merged, 2 won't, and the next phase becomes current (check 6)", () => {
    const { p, jobs } = tenWithTwoWont();
    expect(progressOf(p, jobs)[0]).toEqual({ name: 'One', planned: 0, running: 0, merged: 8, wont: 2 });
    const view = viewOf(p, jobs, none, false);
    expect(progressLine(view.phases[0]!.progress)).toBe("0 planned · 0 running · 8 merged · 2 won't");
    expect(currentPhase(view)).toEqual({ number: 2, name: 'Two', merged: 0, total: 1, wont: 0 });
    expect(phaseLine({ phases: [view.phases[0]!] })).toBe("Phase 1 · 8 of 10 merged, 2 won't");
    expect(beforePlanning({ name: 'Test', phases: [view.phases[0]!] }, [], (j) => j.id)).toEqual([]);
  });

  it("a Won't that is started counts as running, then merged, not as won't", () => {
    const { p, jobs } = tenWithTwoWont();
    expect(progressOf(p, [...jobs, jobFor('J8', { stage: 'building' }, 'C:/r/j8')])[0]).toMatchObject({ running: 1, merged: 8, wont: 1 });
    expect(progressOf(p, [...jobs, jobFor('J8', merged, 'C:/r/j8')])[0]).toMatchObject({ running: 0, merged: 9, wont: 1 });
  });

  it("ctl project shows each job's rating and the phase's Won'ts", () => {
    const { p, jobs } = tenWithTwoWont();
    const text = describeProject(viewOf(p, jobs, none, false));
    expect(text).toContain("One: 0 planned · 0 running · 8 merged · 2 won't");
    expect(text).toMatch(/J9 {2}offered {2}no job {2}j9 {2}Won't/);
    expect(text).toMatch(/K {2}offered {2}no job {2}k {2}Should/);
  });
});

describe('moving planned jobs', () => {
  /**
   * Phase One: D2 (r1), D9 (r1, needs D2), D10 (r2, Must), D11 (r3, Must, needs D10), C1 (r4, Could, needs D10), F (r5).
   * Phase Two: E1 (r1), E2 (r2, Could).
   * Displayed: One: Must [D10 D11], Should [D2 D9 F], Could [C1]; Two: Should [E1], Could [E2].
   */
  const plan = (): ResolvedProject => ({
    name: 'Test',
    goal: 'Prove moves',
    file: 'test.json',
    phases: [
      {
        name: 'One',
        jobs: [
          planned('D2', 'C:/r/r1'),
          planned('D9', 'C:/r/r1', ['D2']),
          planned('D10', 'C:/r/r2', [], { moscow: 'must' }),
          planned('D11', 'C:/r/r3', ['D10'], { moscow: 'must' }),
          planned('C1', 'C:/r/r4', ['D10'], { moscow: 'could' }),
          planned('F', 'C:/r/r5'),
        ],
      },
      { name: 'Two', jobs: [planned('E1', 'C:/r/r1'), planned('E2', 'C:/r/r2', [], { moscow: 'could' })] },
    ],
  });
  /** The phases as id:band lists, for comparing. */
  const shape = (phases: { name: string; jobs: ResolvedPlanned[] }[]) => phases.map((p) => `${p.name}: ${p.jobs.map((j) => `${j.id}:${moscowOf(j)}`).join(' ')}`);
  const okOf = (o: MoveOutcome) => {
    if (!('ok' in o)) throw new Error(`not ok: ${JSON.stringify(o)}`);
    return o.ok;
  };

  it('moves a job within its band, to another band (changing its rating) and to another phase, and leaves dependsOn alone (checks 2, 3)', () => {
    const within = okOf(moveOf(plan(), [], 'F', { phase: 'One', moscow: 'should', before: 'D2' }, false));
    expect(shape(within.phases)).toEqual(['One: F:should D2:should D9:should D10:must D11:must C1:could', 'Two: E1:should E2:could']);
    expect([within.from, within.to]).toEqual([{ phase: 0, index: 5 }, { phase: 0, index: 0 }]);

    const rated = okOf(moveOf(plan(), [], 'D2', rateTarget(plan(), 'D2', 'must')!, false));
    expect(rated.moscow).toBe('must');
    // The Must band's end, which in the list is after D11, the last Must.
    expect(shape(rated.phases)[0]).toBe('One: D9:should D10:must D11:must D2:must C1:could F:should');

    const across = okOf(moveOf(plan(), [], 'E1', { phase: 'One', moscow: 'could', before: null }, false));
    expect(shape(across.phases)).toEqual(['One: D2:should D9:should D10:must D11:must C1:could F:should E1:could', 'Two: E2:could']);
    expect(across.to).toEqual({ phase: 0, index: 6 });
    for (const o of [within, rated, across]) {
      const deps = Object.fromEntries(o.phases.flatMap((p) => p.jobs).map((j) => [j.id, j.dependsOn]));
      expect(deps).toEqual({ D2: [], D9: ['D2'], D10: [], D11: ['D10'], C1: ['D10'], F: [], E1: [], E2: [] });
    }
  });

  it('refuses D9 above D2, which it depends on, and D2 below D9, naming D9 (check 7)', () => {
    expect(moveOf(plan(), [], 'D9', { phase: 'One', moscow: 'should', before: 'D2' }, false)).toEqual({ refused: 'D9 needs D2 first' });
    expect(moveOf(plan(), [], 'D2', { phase: 'One', moscow: 'should', before: null }, false)).toEqual({ refused: 'D9 needs D2 first' });
    // Into a higher band is above it in the working order too; into a later phase is below it.
    expect(moveOf(plan(), [], 'D9', rateTarget(plan(), 'D9', 'must')!, false)).toEqual({ refused: 'D9 needs D2 first' });
    expect(moveOf(plan(), [], 'D2', { phase: 'Two', moscow: 'should', before: null }, false)).toEqual({ refused: 'D9 needs D2 first' });
    // Lowering D10 to Should puts it below D11 (a Must that needs it): refused too.
    expect(moveOf(plan(), [], 'D10', rateTarget(plan(), 'D10', 'should')!, false)).toEqual({ refused: 'D11 needs D10 first' });
  });

  it('lets a job go above a dependency that has merged, and never refuses an order that was already broken', () => {
    expect('ok' in moveOf(plan(), [jobFor('D2', merged)], 'D9', { phase: 'One', moscow: 'should', before: 'D2' }, false)).toBe(true);
    const broken = plan();
    broken.phases[0]!.jobs = [planned('D9', 'C:/r/r1', ['D2']), planned('D2', 'C:/r/r1'), planned('F', 'C:/r/r5')];
    broken.phases[1]!.jobs = [];
    // D9 already sits above D2: moving F above D9, or D9 to where it already is, breaks nothing new.
    expect('ok' in moveOf(broken, [], 'F', { phase: 'One', moscow: 'should', before: 'D9' }, false)).toBe(true);
    expect('ok' in moveOf(broken, [], 'D9', { phase: 'One', moscow: 'should', before: 'D2' }, false)).toBe(true);
  });

  it("making a job Won't while a Must or Should depends on it asks first, naming them; confirmed, it moves (check 8)", () => {
    const asked = moveOf(plan(), [], 'D10', rateTarget(plan(), 'D10', 'wont')!, false);
    expect(asked).toEqual({ ask: "D11 (Must) depends on D10. Make D10 Won't anyway?" });
    const p = plan();
    p.phases[1]!.jobs.push(planned('E3', 'C:/r/r6', ['D10']));
    expect(moveOf(p, [], 'D10', rateTarget(p, 'D10', 'wont')!, false)).toEqual({ ask: "D11 (Must) and E3 (Should) depend on D10. Make D10 Won't anyway?" });
    const yes = okOf(moveOf(plan(), [], 'D10', rateTarget(plan(), 'D10', 'wont')!, true));
    expect(shape(yes.phases)[0]).toBe('One: D2:should D9:should D11:must C1:could F:should D10:wont');
  });

  it("making a job Won't with only Coulds (or nothing) depending on it saves without asking (check 8)", () => {
    const p = plan();
    p.phases[0]!.jobs[3] = planned('D11', 'C:/r/r3', ['D10'], { moscow: 'could' });
    expect(okOf(moveOf(p, [], 'D10', rateTarget(p, 'D10', 'wont')!, false)).moscow).toBe('wont');
    expect(okOf(moveOf(plan(), [], 'E1', rateTarget(plan(), 'E1', 'wont')!, false)).moscow).toBe('wont');
    // Won'ts sit apart from the order rule: a job may depend on a Won't, and a Won't may leave its band.
    const w = okOf(moveOf(p, [], 'D10', rateTarget(p, 'D10', 'wont')!, false));
    const back: ResolvedProject = { ...p, phases: w.phases };
    expect('ok' in moveOf(back, [], 'D10', { phase: 'One', moscow: 'should', before: 'D2' }, false)).toBe(true);
  });

  it('refuses to move or re-rate a running job, a merged one and one done elsewhere (check 9)', () => {
    const p = plan();
    p.phases[1]!.jobs.push(planned('X', 'C:/r/r9', [], { done: 'merged by hand' }));
    const to = { phase: 'Two', moscow: 'could' as const, before: null };
    expect(moveOf(p, [jobFor('D2', { stage: 'building' })], 'D2', to, false)).toEqual({ refused: 'D2 is running' });
    expect(moveOf(p, [jobFor('D2', merged)], 'D2', to, false)).toEqual({ refused: 'D2 has merged' });
    expect(moveOf(p, [], 'X', { phase: 'One', moscow: 'must', before: null }, false)).toEqual({ refused: 'X was done outside the project' });
    expect(moveOf(p, [jobFor('D2', { stage: 'building' })], 'D2', rateTarget(p, 'D2', 'must')!, false)).toEqual({ refused: 'D2 is running' });
    // The view marks them so, and an ended job can still move.
    const view = viewOf(p, [jobFor('D2', merged), jobFor('D10', { stage: 'pr' }, 'C:/r/r2'), jobFor('E1', cancelled)], none, false);
    const movable = Object.fromEntries(view.phases.flatMap((ph) => ph.jobs).map((j) => [j.id, j.movable]));
    expect(movable).toMatchObject({ D2: false, D10: false, X: false, E1: true, D9: true });
  });

  it('refuses an unknown job, phase or place', () => {
    expect(moveOf(plan(), [], 'Q', { phase: 'One', moscow: 'must', before: null }, false)).toEqual({ refused: 'Test has no planned job Q' });
    expect(moveOf(plan(), [], 'D2', { phase: 'Nine', moscow: 'must', before: null }, false)).toEqual({ refused: 'Test has no phase called Nine' });
    expect('refused' in moveOf(plan(), [], 'D2', { phase: 'One', moscow: 'must', before: 'D9' }, false)).toBe(true);
  });

  it('Up and Down are the same moves as the matching drops, crossing bands and phases at the edges (check 10)', () => {
    const p = plan();
    p.phases[1]!.jobs.unshift(planned('M2', 'C:/r/r7', [], { moscow: 'must' }));
    // Displayed: One: Must [D10 D11], Should [D2 D9 F], Could [C1]; Two: Must [M2], Should [E1], Could [E2].
    const same = (id: string, dir: 'up' | 'down', drop: MoveTarget) => {
      const step = stepTarget(p, id, dir);
      expect(step, `${id} ${dir}`).toEqual(drop);
      expect(moveOf(p, [], id, step!, false)).toEqual(moveOf(p, [], id, drop, false));
    };
    // Within a band: F up goes before D9; D9 down goes to the band's end, after F.
    same('F', 'up', { phase: 'One', moscow: 'should', before: 'D9' });
    same('D9', 'down', { phase: 'One', moscow: 'should', before: null });
    // At a band's top, up is the end of the band above (Should → Must); at its bottom, down is the next band's top.
    same('D2', 'up', { phase: 'One', moscow: 'must', before: null });
    same('F', 'down', { phase: 'One', moscow: 'could', before: 'C1' });
    expect(okOf(moveOf(p, [], 'F', stepTarget(p, 'F', 'down')!, false)).moscow).toBe('could');
    expect(okOf(moveOf(p, [], 'D2', stepTarget(p, 'D2', 'up')!, false)).moscow).toBe('must');
    // At a phase's edge: C1 down goes to the top of phase Two, M2 up to the bottom of phase One (Could, not Won't).
    same('C1', 'down', { phase: 'Two', moscow: 'must', before: 'M2' });
    same('M2', 'up', { phase: 'One', moscow: 'could', before: null });
    expect(shape(okOf(moveOf(p, [], 'C1', stepTarget(p, 'C1', 'down')!, false)).phases)[1]).toBe('Two: C1:must M2:must E1:should E2:could');
    // A refused drop is refused the same by its step.
    same('D9', 'up', { phase: 'One', moscow: 'should', before: 'D2' });
    expect(moveOf(p, [], 'D9', stepTarget(p, 'D9', 'up')!, false)).toEqual({ refused: 'D9 needs D2 first' });
    // The very top and bottom: nowhere to go.
    expect(stepTarget(p, 'D10', 'up')).toBeNull();
    expect(stepTarget(p, 'E2', 'down')).toBeNull();
  });

  it("an empty band is a place of its own: E1 up from phase Two's top band goes to its empty Must", () => {
    expect(stepTarget(plan(), 'E1', 'up')).toEqual({ phase: 'Two', moscow: 'must', before: null });
  });

  it("Up and Down pass through the Won't band only for a job already Won't", () => {
    const p = plan();
    p.phases[0]!.jobs.push(planned('W', 'C:/r/r7', [], { moscow: 'wont' }));
    expect(stepTarget(p, 'C1', 'down')).toEqual({ phase: 'Two', moscow: 'must', before: null });
    expect(stepTarget(p, 'W', 'up')).toEqual({ phase: 'One', moscow: 'could', before: null });
    expect(stepTarget(p, 'W', 'down')).toEqual({ phase: 'Two', moscow: 'must', before: null });
  });

  it('a step back undoes a step: a lone Should up to Must, then down, is a Should again', () => {
    const p: ResolvedProject = { ...plan(), phases: [{ name: 'One', jobs: [planned('M', 'C:/r/a', [], { moscow: 'must' }), planned('S', 'C:/r/b'), planned('C', 'C:/r/c', [], { moscow: 'could' })] }] };
    const up = okOf(moveOf(p, [], 'S', stepTarget(p, 'S', 'up')!, false));
    expect(shape(up.phases)).toEqual(['One: M:must S:must C:could']);
    const after: ResolvedProject = { ...p, phases: up.phases };
    const down = okOf(moveOf(after, [], 'S', stepTarget(after, 'S', 'down')!, false));
    expect(shape(down.phases)).toEqual(['One: M:must S:should C:could']);
  });

  it('a rating change is the end of the new band in its own phase, and nothing for the rating it has', () => {
    expect(rateTarget(plan(), 'E1', 'must')).toEqual({ phase: 'Two', moscow: 'must', before: null });
    expect(rateTarget(plan(), 'E1', 'should')).toBeNull();
  });

  it('a rating change goes just before the first job of the new band that needs it, so a click can be undone (finding 1)', () => {
    // D9 (Should) needs D2. D2 to Must, then back to Should: it goes before D9, not to the band's end.
    const up = okOf(moveOf(plan(), [], 'D2', rateTarget(plan(), 'D2', 'must')!, false));
    const raised: ResolvedProject = { ...plan(), phases: up.phases };
    expect(rateTarget(raised, 'D2', 'should')).toEqual({ phase: 'One', moscow: 'should', before: 'D9' });
    const back = okOf(moveOf(raised, [], 'D2', rateTarget(raised, 'D2', 'should')!, false));
    // Back where it started in the list.
    expect(shape(back.phases)[0]).toBe('One: D2:should D9:should D10:must D11:must C1:could F:should');
  });

  it("a confirmed Won't can come back out of Won't past the jobs that need it, but never above its own dependency (finding 1)", () => {
    // D10 (Must) is needed by D11 (Must) and C1 (Could). Made Won't, confirmed, then back to Should: allowed, though
    // D11 sits above it, as it did while D10 was Won't.
    const wont = okOf(moveOf(plan(), [], 'D10', rateTarget(plan(), 'D10', 'wont')!, true));
    const out: ResolvedProject = { ...plan(), phases: wont.phases };
    expect(okOf(moveOf(out, [], 'D10', rateTarget(out, 'D10', 'should')!, false)).moscow).toBe('should');
    // ▲ from the top of Won't (to Could's end) is allowed the same way.
    expect('ok' in moveOf(out, [], 'D10', stepTarget(out, 'D10', 'up')!, false)).toBe(true);
    // D9 (needs D2) made Won't, then dragged out above D2: still refused.
    const d9 = okOf(moveOf(plan(), [], 'D9', rateTarget(plan(), 'D9', 'wont')!, false));
    const d9Out: ResolvedProject = { ...plan(), phases: d9.phases };
    expect(moveOf(d9Out, [], 'D9', { phase: 'One', moscow: 'should', before: 'D2' }, false)).toEqual({ refused: 'D9 needs D2 first' });
    expect(moveOf(d9Out, [], 'D9', rateTarget(d9Out, 'D9', 'must')!, false)).toEqual({ refused: 'D9 needs D2 first' });
  });

  it("a rating change goes before a job of the new band that waits on it through its Add a repo step (finding 2)", () => {
    // N0 (Must) adds repo n; N1 (Should) is on n, so it needs N0 though its dependsOn is empty.
    const p: ResolvedProject = {
      name: 'Test',
      goal: 'Prove moves',
      file: 'test.json',
      phases: [
        {
          name: 'One',
          jobs: [
            planned('N0', 'C:/r/n', [], { kind: 'add-repo', repo: 'n', repoPath: null, moscow: 'must' }),
            planned('N1', 'C:/r/n', [], { repo: 'n', repoPath: null }),
          ],
        },
      ],
    };
    expect(rateTarget(p, 'N0', 'should')).toEqual({ phase: 'One', moscow: 'should', before: 'N1' });
    expect(okOf(moveOf(p, [], 'N0', rateTarget(p, 'N0', 'should')!, false)).moscow).toBe('should');
  });

  it('checks what the window sends', () => {
    expect(parseMove({ step: 'up' })).toEqual({ step: 'up' });
    expect(parseMove({ rate: 'wont' })).toEqual({ rate: 'wont' });
    expect(parseMove({ to: { phase: 'One', moscow: 'could', before: null } })).toEqual({ to: { phase: 'One', moscow: 'could', before: null } });
    expect(parseMove({ to: { phase: 'One', moscow: 'could', before: 'D2' } })).toEqual({ to: { phase: 'One', moscow: 'could', before: 'D2' } });
    for (const bad of [null, 'up', { step: 'left' }, { rate: 'soon' }, { to: { phase: 1, moscow: 'must', before: null } }, { to: { phase: 'One', moscow: 'must' } }]) {
      expect(parseMove(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

// One ticket split across repos: parts of a project (done-when 3-6).
describe('a ticket as parts', () => {
  const ticketed = (id: string, repoPath: string, dependsOn: string[] = [], ticket = 'ND-123'): ResolvedPlanned => planned(id, repoPath, dependsOn, { ticket });
  /** UI (r1) and API (r2) are parts of ND-123; UI depends on API, so the API goes first. Z is another ticket's only job. */
  function split(): ResolvedProject {
    return {
      name: 'Test',
      goal: 'Split a ticket',
      file: 'test.json',
      phases: [{ name: 'One', jobs: [ticketed('API', 'C:/r/r2'), ticketed('UI', 'C:/r/r1', ['API']), ticketed('Z', 'C:/r/r3', [], 'ND-9'), planned('Q', 'C:/r/r1')] }],
    };
  }
  const flat = (v: ReturnType<typeof viewOf>) => v.phases.flatMap((p) => p.jobs);

  it('labels a part "<KEY>, part n of m" by its order in the plan', () => {
    const jobs = flat(viewOf(split(), [], none, false));
    expect(jobs.find((j) => j.id === 'API')?.part).toEqual({ n: 1, of: 2 });
    expect(jobs.find((j) => j.id === 'UI')?.part).toEqual({ n: 2, of: 2 });
    expect(partLabel('nd-123', { n: 1, of: 2 })).toBe('ND-123, part 1 of 2');
    expect(describeProject(viewOf(split(), [], none, false))).toMatch(/UI .*ticket ND-123 {2}part 2 of 2/);
  });

  it('a ticket with one planned job has no part, and a file with no tickets gives the view it always did', () => {
    const jobs = flat(viewOf(split(), [], none, false));
    for (const id of ['Z', 'Q']) expect('part' in (jobs.find((j) => j.id === id) ?? {})).toBe(false);
    for (const j of flat(viewOf(project(), [], none, false))) expect('part' in j).toBe(false);
  });

  it('two parts whose jobs were added in the same millisecond: exactly one of them claims', () => {
    const api = jobFor('API');
    const ui = jobFor('UI');
    expect(ui.createdAt).toBe(api.createdAt);
    const view = viewOf(split(), [api, ui], none, false);
    const at = (id: string) => ({ project: { project: 'Test', plannedId: id }, createdAt: api.createdAt });
    const made = () => api.createdAt;
    const claims = ['API', 'UI'].filter((id) => partsPlan(otherPartsOf([view], at(id), made)).claim);
    expect(claims).toHaveLength(1);
  });

  it('a part with dependsOn another part is not offered until that part has merged, and can still be started anyway', () => {
    const p = split();
    expect(plannedState(p, p.phases[0]!.jobs[1]!, [], none)).toBe('waiting');
    expect(ids(offersOf(p, [], none))).toEqual(['API', 'Z', 'Q']);
    expect(canStart(p, 'UI', [], false)).toMatch(/waits on API to merge first/);
    expect(canStart(p, 'UI', [], true)).toBeNull();
    // A running API part still holds it; once it has merged the UI part is offered.
    const api = jobFor('API', { project: { project: 'Test', plannedId: 'API' } });
    expect(ids(offersOf(p, [api], none))).toEqual(['Z', 'Q']);
    const done = { ...api, ...merged };
    expect(ids(offersOf(p, [done], none))).toEqual(['UI', 'Z', 'Q']);
  });

  it('the claim is the first part started: true while no other part has a job, false once one has', () => {
    expect(partsPlan([])).toEqual({ claim: true, resolve: true });
    expect(partsPlan([{ plannedId: 'B', jobId: null, state: 'waiting' }]).claim).toBe(true);
    expect(partsPlan([{ plannedId: 'B', jobId: 'job-9', state: 'running' }]).claim).toBe(false);
    expect(partsPlan([{ plannedId: 'B', jobId: 'job-9', state: 'merged' }]).claim).toBe(false);
  });

  it('the resolve is only when every other part has merged: not planned, offered, waiting, running or ended', () => {
    for (const state of ['planned', 'offered', 'waiting', 'running', 'ended'] as const) {
      expect(partsPlan([{ plannedId: 'B', jobId: state === 'planned' || state === 'offered' || state === 'waiting' ? null : 'job-9', state }]).resolve, state).toBe(false);
    }
    expect(partsPlan([{ plannedId: 'B', jobId: 'job-9', state: 'merged' }]).resolve).toBe(true);
    // One unmerged among several is enough to hold it back.
    expect(
      partsPlan([
        { plannedId: 'B', jobId: 'job-9', state: 'merged' },
        { plannedId: 'C', jobId: null, state: 'planned' },
      ]).resolve,
    ).toBe(false);
  });

  it('a skipped part is "planned", so it holds the resolve', () => {
    const p = split();
    const apiJob = { ...jobFor('API', { project: { project: 'Test', plannedId: 'API' } }), ...merged };
    const after = viewOf(p, [apiJob], new Set([skipKey('Test', 'UI')]), false);
    expect(flat(after).find((j) => j.id === 'UI')?.state).toBe('planned');
    const others = otherPartsOf([after], { project: { project: 'Test', plannedId: 'API' }, createdAt: apiJob.createdAt }, () => null);
    expect(others).toEqual([{ plannedId: 'UI', jobId: null, state: 'planned' }]);
    expect(partsPlan(others).resolve).toBe(false);
  });

  it('otherPartsOf gives the other parts of the job\'s ticket, none for an ordinary job, and an earlier part\'s job but not a later one\'s', () => {
    const api = jobFor('API');
    const ui = jobFor('UI', { createdAt: '2026-12-12T10:00:00.000Z' });
    const view = viewOf(split(), [api, ui], none, false);
    const at = (id: string, createdAt: string) => ({ project: { project: 'Test', plannedId: id }, createdAt });
    const made = (jobId: string) => (jobId === api.id ? api.createdAt : ui.createdAt);
    // UI was added after API: UI sees API's job, so it is second; API doesn't see UI's, so it is first.
    expect(otherPartsOf([view], at('UI', ui.createdAt), made)).toEqual([{ plannedId: 'API', jobId: api.id, state: 'running' }]);
    expect(otherPartsOf([view], at('API', api.createdAt), made)).toEqual([{ plannedId: 'UI', jobId: null, state: 'running' }]);
    expect(otherPartsOf([view], at('Z', api.createdAt), made)).toEqual([]);
    expect(otherPartsOf([view], at('Q', api.createdAt), made)).toEqual([]);
    expect(otherPartsOf([view], { project: null, createdAt: api.createdAt }, made)).toEqual([]);
    expect(otherPartsOf([], at('API', api.createdAt), made)).toEqual([]);
  });

  it('ticketPartIds lists the planned ids of a ticket in plan order, case ignored', () => {
    expect(ticketPartIds(split(), 'nd-123')).toEqual(['API', 'UI']);
    expect(ticketPartIds(split(), 'ND-9')).toEqual(['Z']);
    expect(ticketPartIds(split(), 'ND-1')).toEqual([]);
  });

  it('partAsk words the refusal', () => {
    expect(partAsk('nd-12', { project: 'Ariadne', id: 'D22' }, 2)).toBe('ND-12 is already in Ariadne as D22. Add as part 2?');
  });
});
