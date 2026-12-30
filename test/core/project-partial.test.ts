// A Partial job in a project: it is not merged-complete, so what depends on it waits (shown as waiting on it) until Nick adds a
// follow-up or accepts the gap, and the project's progress, view and summary line say Partial.

import { describe, expect, it } from 'vitest';
import { type Delivery, parseDelivery } from '../../src/core/delivery.js';
import { type Job, createJob } from '../../src/core/job.js';
import {
  type ResolvedPlanned,
  type ResolvedProject,
  canStart,
  currentPhase,
  describeProject,
  mergedOf,
  offersOf,
  plannedState,
  progressLine,
  progressOf,
  toAutoStart,
  viewOf,
} from '../../src/core/project.js';
import { projectLineOf } from '../../src/app/projectLine.js';

const T0 = '2026-12-27T09:00:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/41';

const planned = (id: string, dependsOn: string[] = []): ResolvedPlanned => ({ id, request: `Do ${id}`, repo: 'r1', dependsOn, doneWhen: `${id} is done`, repoPath: 'C:/r/r1', problem: null });

/** D1 builds five parts; D2 depends on it. */
const project = (): ResolvedProject => ({ name: 'Home', goal: 'Build the home', file: 'home.json', phases: [{ name: 'One', jobs: [planned('D1'), planned('D2', ['D1'])] }] });

const report = (md: string): Delivery => {
  const r = parseDelivery(md, null);
  if ('error' in r) throw new Error(r.error);
  return { ...r.ok, at: T0 };
};
const ONE_OF_FIVE = report(['1. Part 1 | met | src/a.ts', '2. Part 2 | not met | stopped at the boundary', '3. Part 3 | not met | not built', '4. Part 4 | not met | not built', '5. Part 5 | not met | not built'].join('\n'));
const FULL = report('1. Everything | met | src/a.ts');

/** D1's job, merged (in Done, not closed), with this report. */
function d1(delivery: Delivery | undefined): Job {
  return {
    ...createJob({ id: 'job-1', request: 'Do D1', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: 'Home', plannedId: 'D1' } }, T0),
    stage: 'done',
    prUrl: PR,
    ...(delivery === undefined ? {} : { delivery }),
  };
}
const accepted = (d: Delivery): Delivery => ({ ...d, decision: { kind: 'accepted', by: 'Nick', at: T0, prUrl: PR } });
const followedUp = (d: Delivery): Delivery => ({ ...d, decision: { kind: 'follow-up', by: 'Nick', at: T0, prUrl: PR, followUp: 'D3' } });
const none = new Set<string>();

describe('a Partial job holds its dependants', () => {
  it('is Partial, not merged, and its dependant waits on it, not offered, not auto-started', () => {
    const p = project();
    const jobs = [d1(ONE_OF_FIVE)];
    expect(plannedState(p, p.phases[0]!.jobs[0]!, jobs, none)).toBe('partial');
    expect(plannedState(p, p.phases[0]!.jobs[1]!, jobs, none)).toBe('waiting');
    expect(offersOf(p, jobs, none)).toEqual([]);
    expect(toAutoStart([p], jobs, none, () => true, [])).toEqual([]);
    expect(canStart(p, 'D2', jobs, false)).toContain('waits on D1 to merge first');
  });

  it('a fully met job merges as before: its dependant is offered', () => {
    const p = project();
    const jobs = [d1(FULL)];
    expect(plannedState(p, p.phases[0]!.jobs[0]!, jobs, none)).toBe('merged');
    expect(offersOf(p, jobs, none).map((j) => j.id)).toEqual(['D2']);
  });

  it('a job saved before delivery accounting (no report) merges as before', () => {
    const p = project();
    expect(offersOf(p, [d1(undefined)], none).map((j) => j.id)).toEqual(['D2']);
  });

  it('Accept as complete releases the dependants', () => {
    const p = project();
    const jobs = [d1(accepted(ONE_OF_FIVE))];
    expect(plannedState(p, p.phases[0]!.jobs[0]!, jobs, none)).toBe('merged');
    expect(offersOf(p, jobs, none).map((j) => j.id)).toEqual(['D2']);
  });

  it('Add follow-up releases them too: the rest is a tracked job now', () => {
    const p = project();
    const jobs = [d1(followedUp(ONE_OF_FIVE))];
    expect(offersOf(p, jobs, none).map((j) => j.id)).toEqual(['D2']);
  });

  it('a cancelled Partial job is ended, not Partial', () => {
    const p = project();
    const job = { ...d1(ONE_OF_FIVE), closed: { reason: 'cancelled' } };
    expect(plannedState(p, p.phases[0]!.jobs[0]!, [job], none)).toBe('ended');
  });
});

describe('the project says Partial, never merged-complete', () => {
  it('counts a Partial job apart: not merged, and the phase stays open', () => {
    const p = project();
    const [phase] = progressOf(p, [d1(ONE_OF_FIVE)]);
    expect(phase).toMatchObject({ merged: 0, running: 0, planned: 1, partial: 1 });
    expect(progressLine(phase!)).toBe('1 planned · 0 running · 0 merged · 1 partial');
    const view = viewOf(p, [d1(ONE_OF_FIVE)], none, false);
    expect(currentPhase(view)).toMatchObject({ number: 1, merged: 0, total: 2 });
    expect(mergedOf(currentPhase(view)!)).toBe('0 of 2 merged');
    // Once decided the count goes back to merged, and says nothing of Partial.
    const [after] = progressOf(p, [d1(accepted(ONE_OF_FIVE))]);
    expect(after).toMatchObject({ merged: 1 });
    expect('partial' in after!).toBe(false);
  });

  it('a project with no Partial job has progress exactly as before', () => {
    const [phase] = progressOf(project(), [d1(FULL)]);
    expect(phase).toEqual({ name: 'One', planned: 1, running: 0, merged: 1, wont: 0 });
  });

  it("the view lists the unmet items on the job's row and what its dependant waits on", () => {
    const view = viewOf(project(), [d1(ONE_OF_FIVE)], none, false);
    const [one, two] = view.phases[0]!.jobs;
    expect(one).toMatchObject({ state: 'partial', partial: { decision: null } });
    expect(one?.partial?.unmet).toHaveLength(4);
    expect(two).toMatchObject({ state: 'waiting', waitsOn: ['D1'], waitsOnPartial: ['D1'] });
    const text = describeProject(view);
    expect(text).toContain('1 planned · 0 running · 0 merged · 1 partial');
    expect(text).toContain('PARTIAL: Part 2: not met, stopped at the boundary | Part 3: not met, not built');
    expect(text).toContain('waits on D1 (D1 is Partial: add its follow-up or accept it first)');
  });

  it("a decided job's row keeps who decided, and its dependant is plain again", () => {
    const view = viewOf(project(), [d1(accepted(ONE_OF_FIVE))], none, false);
    const [one, two] = view.phases[0]!.jobs;
    expect(one?.state).toBe('merged');
    expect(one?.partial?.decision).toContain('Accepted as complete by Nick');
    expect(two?.state).toBe('offered');
    expect('waitsOnPartial' in two!).toBe(false);
    expect(describeProject(view)).toContain('decision: Accepted as complete by Nick');
  });

  it('a fully met job adds nothing to its row or the project line', () => {
    const p = project();
    const view = viewOf(p, [d1(FULL)], none, false);
    expect('partial' in view.phases[0]!.jobs[0]!).toBe(false);
    expect('partial' in projectLineOf(view, [d1(FULL)])).toBe(false);
  });

  it("the project's main-screen line counts its Partial jobs", () => {
    const jobs = [d1(ONE_OF_FIVE)];
    const line = projectLineOf(viewOf(project(), jobs, none, false), jobs);
    expect(line.partial).toBe(1);
    expect(line.waiting).toBe(1);
  });
});
