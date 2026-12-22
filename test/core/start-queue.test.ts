// The queued start's pure rules (21 Dec 2026): Start on a busy repo is a stored request, never a job.
import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import {
  type QueuedStart,
  type ResolvedPlanned,
  type ResolvedProject,
  canStart,
  describeProject,
  queueDropWhy,
  queueInsertIndex,
  queuedLine,
  queuedToStart,
  startRefusal,
  toAutoStart,
  viewOf,
} from '../../src/core/project.js';

const T0 = '2026-12-18T09:00:00.000Z';

const planned = (id: string, repoPath: string, over: Partial<ResolvedPlanned> = {}): ResolvedPlanned => ({
  id,
  request: `Do ${id}`,
  repo: repoPath.split('/').pop() ?? repoPath,
  dependsOn: [],
  doneWhen: `${id} is done`,
  repoPath,
  problem: null,
  ...over,
});

/** Phase 1: A (should, r1), M (must, r1), C (could, r1), X (r2). Phase 2: B (r1, needs A). */
function project(over: Record<string, Partial<ResolvedPlanned>> = {}): ResolvedProject {
  const p = (id: string, repo: string, base: Partial<ResolvedPlanned> = {}): ResolvedPlanned => planned(id, repo, { ...base, ...over[id] });
  return {
    name: 'Test',
    goal: 'Prove the queue',
    file: 'test.json',
    phases: [
      { name: 'One', jobs: [p('A', 'C:/r/r1'), p('C', 'C:/r/r1', { moscow: 'could' }), p('M', 'C:/r/r1', { moscow: 'must' }), p('X', 'C:/r/r2')] },
      { name: 'Two', jobs: [p('B', 'C:/r/r1', { dependsOn: ['A'] })] },
    ],
  };
}

let n = 0;
function jobFor(id: string, over: Partial<Job> = {}, repoPath = 'C:/r/r1'): Job {
  n++;
  return {
    ...createJob({ id: `job-${n}`, request: `Do ${id}`, kind: 'build', repoPath, baseBranch: 'main', project: { project: 'Test', plannedId: id } }, T0),
    ...over,
  };
}
const stray = (id: string, repoPath: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: 'a job started in the box', kind: 'build', repoPath, baseBranch: 'main' }, T0),
  ...over,
});
const merged: Partial<Job> = { stage: 'done', closed: null, prUrl: 'https://x/pr/1' };

let position = 0;
const entry = (plannedId: string, over: Partial<QueuedStart> = {}): QueuedStart => ({
  project: 'Test',
  plannedId,
  anyway: false,
  at: T0,
  wont: false,
  position: position++,
  ...over,
});
const ids = (list: QueuedStart[]): string[] => list.map((e) => e.plannedId);

describe('the true refusals of a Start', () => {
  it("are the ones no waiting can cure, and a busy repo is not among them", () => {
    const p = project({ X: { problem: 'no repo called r9', repoPath: null } });
    const busy = [stray('job-b', 'C:/r/r1')];
    expect(startRefusal(p, 'Z', [])).toMatch(/no planned job Z/);
    expect(startRefusal(p, 'X', [])).toMatch(/X can't start: no repo called r9/);
    expect(startRefusal(p, 'A', [jobFor('A')])).toMatch(/A is already running as job-/);
    expect(startRefusal(p, 'A', [jobFor('A', merged)])).toMatch(/A has already merged/);
    expect(startRefusal(project({ A: { done: 'by hand' } }), 'A', [])).toMatch(/done outside the project/);
    // A busy repo and an unmerged dependency are not refusals here: the repo's job doesn't refuse A.
    expect(startRefusal(p, 'A', busy)).toBeNull();
    expect(startRefusal(p, 'B', [])).toBeNull();
  });

  it('leaves canStart exactly as it was: the busy-repo and dependency messages are unchanged', () => {
    const p = project();
    const busy = [stray('job-b', 'C:/r/r1')];
    expect(canStart(p, 'A', busy, false)).toBe("A can't start: r1 already has a job on it (job-b): start it once that job is done");
    expect(canStart(p, 'A', [], false, [{ project: 'Test', plannedId: 'M', repoPath: 'C:/r/r1' }])).toMatch(/Test\/M, starting/);
    expect(canStart(p, 'B', [], false)).toMatch(/B waits on A to merge first/);
    expect(canStart(p, 'B', [], true)).toBeNull();
    expect(canStart(p, 'A', [], false)).toBeNull();
  });
});

describe('where a new queued start goes', () => {
  it("is before the first queued entry of its project that is later in working order (phase, Must, Should, Could, position), else at the end", () => {
    const p = project();
    // Working order, phase One: M (must), A (should), X (should), C (could); then phase Two: B.
    const queue = [entry('C'), entry('B')];
    expect(queueInsertIndex(queue, p, 'M')).toBe(0);
    expect(queueInsertIndex(queue, p, 'A')).toBe(0);
    expect(queueInsertIndex(queue, p, 'X')).toBe(0);
    expect(queueInsertIndex([entry('M'), entry('A'), entry('B')], p, 'C')).toBe(2);
    expect(queueInsertIndex([entry('M'), entry('A')], p, 'C')).toBe(2);
    expect(queueInsertIndex([], p, 'A')).toBe(0);
    // Another project's entries are never compared.
    expect(queueInsertIndex([entry('C', { project: 'Other' })], p, 'M')).toBe(1);
  });
});

describe('what the queue starts', () => {
  const projects = [project()];

  it('starts only the first queued entry on a repo, then the next once that one is in Done (a second one waits)', () => {
    const queue = [entry('M'), entry('A')];
    const first = queuedToStart(queue, projects, [], [], new Set());
    expect(ids(first.start)).toEqual(['M']);
    expect(first.drop).toEqual([]);
    // M's job exists and isn't in Done: A waits.
    expect(ids(queuedToStart([entry('A')], projects, [jobFor('M')], [], new Set()).start)).toEqual([]);
    // M is merged (in Done): A starts.
    expect(ids(queuedToStart([entry('A')], projects, [jobFor('M', merged)], [], new Set()).start)).toEqual(['A']);
    // M closed: A starts too.
    expect(ids(queuedToStart([entry('A')], projects, [jobFor('M', { stage: 'done', closed: { reason: 'Nick cancelled it' } })], [], new Set()).start)).toEqual(['A']);
  });

  it('starts one per free repo, together: a queued entry on each', () => {
    const queue = [entry('M'), entry('A'), entry('X')];
    expect(ids(queuedToStart(queue, projects, [], [], new Set()).start)).toEqual(['M', 'X']);
  });

  it('waits while any job not in Done holds the repo, whoever started it', () => {
    expect(ids(queuedToStart([entry('A')], projects, [stray('job-box', 'C:/r/r1', { stage: 'building' })], [], new Set()).start)).toEqual([]);
  });

  it('never overtakes a start in flight, nor a repo keep going took in the same pass', () => {
    const queue = [entry('A'), entry('X')];
    const flying = [{ project: 'Test', plannedId: 'M', repoPath: 'C:/r/r1' }];
    expect(ids(queuedToStart(queue, projects, [], flying, new Set()).start)).toEqual(['X']);
    expect(ids(queuedToStart(queue, projects, [], [], new Set(['c:/r/r1'])).start)).toEqual(['X']);
  });

  it('starts one queued with Start anyway on an unmerged dependency; without it, it stays queued and does not hold the repo for the next', () => {
    const queue = [entry('B', { anyway: true })];
    expect(ids(queuedToStart(queue, projects, [], [], new Set()).start)).toEqual(['B']);
    const plain = [entry('B'), entry('C')];
    const out = queuedToStart(plain, projects, [], [], new Set());
    expect(ids(out.start)).toEqual(['C']);
    expect(out.drop).toEqual([]);
    // Once A merges, B starts.
    expect(ids(queuedToStart([entry('B')], projects, [jobFor('A', merged)], [], new Set()).start)).toEqual(['B']);
  });

  it('drops an entry whose planned job was removed, made Won\'t, done elsewhere, given a problem or lost its repo, and starts nothing for it', () => {
    const why = (p: ResolvedProject, e: QueuedStart, jobs: Job[] = []) => queueDropWhy(p, e, jobs);
    expect(why(projects[0]!, entry('Gone'))).toBe('Gone was removed from Test');
    expect(queueDropWhy(null, entry('A'), [])).toBe("A's project Test is gone");
    expect(why(project({ A: { moscow: 'wont' } }), entry('A'))).toBe("A was made Won't");
    expect(why(project({ A: { done: 'by hand' } }), entry('A'))).toBe('A was done outside the project: by hand');
    expect(why(project({ A: { problem: 'depends on Q' } }), entry('A'))).toBe('A has a problem: depends on Q');
    expect(why(project({ A: { repoPath: null } }), entry('A'))).toBe('r1 is not added');
    expect(why(project({ A: { kind: 'add-repo' } }), entry('A'))).toBe('A is now an Add a repo step');
    expect(why(projects[0]!, entry('A'), [jobFor('A')])).toMatch(/^A is already running as job-/);
    expect(why(projects[0]!, entry('A'), [jobFor('A', merged)])).toMatch(/^A has already merged/);
    expect(why(projects[0]!, entry('A'))).toBeNull();

    const changed = project({ A: { moscow: 'wont' }, M: { problem: 'no repo called r9' } });
    const out = queuedToStart([entry('A'), entry('M'), entry('X')], [changed], [], [], new Set());
    expect(out.drop.map((d) => [d.entry.plannedId, d.why])).toEqual([
      ['A', "A was made Won't"],
      ['M', 'M has a problem: no repo called r9'],
    ]);
    expect(ids(out.start)).toEqual(['X']);
  });

  it("keeps a Won't that was a Won't when it was queued (Nick may start one by hand)", () => {
    const p = project({ A: { moscow: 'wont' } });
    expect(queueDropWhy(p, entry('A', { wont: true }), [])).toBeNull();
    expect(ids(queuedToStart([entry('A', { wont: true })], [p], [], [], new Set()).start)).toEqual(['A']);
  });

  it('is pure: it never reads keep going, and keep going picks the same with or without a queue', () => {
    const jobs = [stray('job-b', 'C:/r/r1', { stage: 'building' })];
    const keep = (on: boolean) => toAutoStart(projects, jobs, new Set(), () => on, []).map((o) => o.planned.id);
    const before = keep(true);
    expect(keep(false)).toEqual([]);
    // The queue is a separate input nobody gives toAutoStart: its result for the same jobs doesn't depend on it.
    queuedToStart([entry('A')], projects, jobs, [], new Set());
    expect(keep(true)).toEqual(before);
    expect(keep(false)).toEqual([]);
    // A queued entry is not an offer: with keep going off and a free repo, keep going starts nothing of its own accord.
    expect(toAutoStart(projects, [], new Set(), () => false, [])).toEqual([]);
  });
});

describe('the queued row', () => {
  const words = (over: Partial<Parameters<typeof queuedLine>[0]> = {}) => queuedLine({ repo: 'r1', behind: null, anyway: false, waitsOn: [], ...over });

  it('says what it waits for', () => {
    expect(words({ behind: 'job-abc123' })).toBe('Waiting for r1 (behind job-abc123)');
    expect(words({ behind: 'job-abc123', anyway: true })).toBe('Waiting for r1 (behind job-abc123) · Start anyway');
    expect(words({ waitsOn: ['D2'] })).toBe('Queued: starts once D2 merges (or choose Start anyway)');
    expect(words({ waitsOn: ['D2', 'D3'] })).toMatch(/D2, D3 merge /);
    expect(words({ waitsOn: ['D2'], anyway: true })).toBe('Queued: starting…');
    expect(words()).toBe('Queued: starting…');
  });

  it("is in the project's view only while queued, and a view with no queue has no queued or queueNote key at all", () => {
    const p = project();
    const jobs = [stray('job-busy', 'C:/r/r1', { stage: 'building' })];
    const plain = viewOf(p, jobs, new Set(), false);
    expect(plain.phases.flatMap((ph) => ph.jobs).some((j) => 'queued' in j || 'queueNote' in j)).toBe(false);

    const view = viewOf(p, jobs, new Set(), false, new Map(), {
      queue: [entry('M'), entry('A', { anyway: true })],
      notes: new Map([['project:Test/C', 'Taken off the queue: C was made Won\'t']]),
      inFlight: [],
    });
    const row = (id: string) => view.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id)!;
    expect(row('M').queued).toEqual({ behind: 'job-busy', anyway: false, place: 1, line: 'Waiting for r1 (behind job-busy)' });
    expect(row('A').queued).toMatchObject({ behind: 'job-busy', anyway: true, place: 2 });
    expect(row('X').queued).toBeUndefined();
    expect(row('C').queueNote).toBe("Taken off the queue: C was made Won't");
    // Queuing changes nothing about its state: it is still offered, so progress and keep going's offers are untouched.
    expect(row('M').state).toBe('offered');
    expect(view.phases.map((ph) => ph.progress)).toEqual(plain.phases.map((ph) => ph.progress));
    expect(describeProject(view)).toMatch(/M {2}offered {2}no job {2}r1 {2}queued behind job-busy/);
    expect(describeProject(view)).toMatch(/A {2}offered {2}no job {2}r1 {2}queued behind job-busy {2}anyway/);
  });

  it('names the in-flight start a queued one waits behind', () => {
    const view = viewOf(project(), [], new Set(), false, new Map(), {
      queue: [entry('A')],
      inFlight: [{ project: 'Test', plannedId: 'M', repoPath: 'C:/r/r1' }],
    });
    expect(view.phases[0]!.jobs.find((j) => j.id === 'A')!.queued?.line).toBe('Waiting for r1 (behind Test/M, starting)');
  });
});
