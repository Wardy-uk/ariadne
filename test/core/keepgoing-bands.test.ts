// Keep going starts by band, strictly: while a Must is waiting in a project it starts no Should there, and while a
// Must or a Should is waiting it starts no Could. A job waiting is one keep going could start but for a busy repo, so a
// Must on a repo another job holds still holds the lower bands back (Nick, 18 Dec 2026: a Should, C6, was started on a
// free repo while Musts waited behind a busy one).

import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type ResolvedPlanned, type ResolvedProject, skipKey, toAutoStart } from '../../src/core/project.js';

const T0 = '2026-12-18T09:00:00.000Z';
const none = new Set<string>();
const on = () => true;

const planned = (id: string, over: Partial<ResolvedPlanned> = {}): ResolvedPlanned => ({
  id,
  request: `Do ${id}`,
  repo: 'r1',
  dependsOn: [],
  doneWhen: `${id} is done`,
  repoPath: 'C:/r/r1',
  problem: null,
  ...over,
});
const projectOf = (name: string, jobs: ResolvedPlanned[]): ResolvedProject => ({ name, goal: '', file: `${name}.json`, phases: [{ name: 'One', jobs }] });
const picked = (list: { project: ResolvedProject; planned: ResolvedPlanned }[]): string[] => list.map((x) => `${x.project.name}/${x.planned.id}`);

let n = 0;
/** A job on `repoPath` for a planned job, as the runner adds it, then moved on by `over`. */
function jobFor(project: string, id: string, repoPath: string, over: Partial<Job> = {}): Job {
  n++;
  return { ...createJob({ id: `job-${n}`, request: `Do ${id}`, kind: 'build', repoPath, baseBranch: 'main', project: { project, plannedId: id } }, T0), ...over };
}
const building = (project: string, id: string, repoPath: string): Job => jobFor(project, id, repoPath, { stage: 'building', running: true });

const R1 = 'C:/r/r1';
const R2 = 'C:/r/r2';

describe('keep going starts by band, strictly', () => {
  it('starts no Should while a Must waits behind a busy repo, though the Should sits on a free repo', () => {
    const p = projectOf('p', [planned('M', { moscow: 'must', repoPath: R1 }), planned('S', { moscow: 'should', repo: 'r2', repoPath: R2 })]);
    const jobs = [building('p', 'RUNNING', R1)];
    expect(picked(toAutoStart([p], jobs, none, on, []))).toEqual([]);
  });

  it('starts the Should once no Must is waiting', () => {
    const p = projectOf('p', [planned('M', { moscow: 'must', repoPath: R1 }), planned('S', { moscow: 'should', repo: 'r2', repoPath: R2 })]);
    const jobs = [building('p', 'RUNNING', R1), jobFor('p', 'M', R1, { stage: 'done', closed: null, prUrl: 'https://x/pr/1' })];
    expect(picked(toAutoStart([p], jobs, none, on, []))).toEqual(['p/S']);
  });

  it('starts no Could while a Should or a Must waits, and starts it when neither does', () => {
    const behind = projectOf('p', [planned('S', { moscow: 'should', repoPath: R1 }), planned('C', { moscow: 'could', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([behind], [building('p', 'RUNNING', R1)], none, on, []))).toEqual([]);
    const alone = projectOf('p', [planned('C', { moscow: 'could', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([alone], [], none, on, []))).toEqual(['p/C']);
  });

  it('counts a job with no band as a Should, as the board does', () => {
    const p = projectOf('p', [planned('U', { repoPath: R1 }), planned('C', { moscow: 'could', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([p], [building('p', 'RUNNING', R1)], none, on, []))).toEqual([]);
  });

  it("is per project: another project's waiting Must holds nothing back", () => {
    const a = projectOf('a', [planned('M', { moscow: 'must', repoPath: R1 })]);
    const b = projectOf('b', [planned('S', { moscow: 'should', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([a, b], [building('a', 'RUNNING', R1)], none, on, []))).toEqual(['b/S']);
  });

  it("a Must that waits on an unmerged dependency doesn't hold a Should back: it isn't one keep going could start", () => {
    const p = projectOf('p', [planned('S', { moscow: 'should', repoPath: R1 }), planned('M', { moscow: 'must', dependsOn: ['S'], repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([p], [], none, on, []))).toEqual(['p/S']);
  });

  it("a Must keep going never starts (an Add a repo step, or one whose start failed) doesn't hold a Should back", () => {
    const step = planned('ADD', { moscow: 'must', kind: 'add-repo', repoPath: null });
    const p = projectOf('p', [step, planned('M', { moscow: 'must', repoPath: R1 }), planned('S', { moscow: 'should', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([p], [], none, on, [], new Set([skipKey('p', 'M')])))).toEqual(['p/S']);
  });

  it('a Must Nick skipped for the day holds nothing back', () => {
    const p = projectOf('p', [planned('M', { moscow: 'must', repoPath: R1 }), planned('S', { moscow: 'should', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([p], [], new Set([skipKey('p', 'M')]), on, []))).toEqual(['p/S']);
  });

  it("starts the Must itself, and still one job per repo", () => {
    const p = projectOf('p', [planned('M', { moscow: 'must', repoPath: R1 }), planned('M2', { moscow: 'must', repoPath: R1 }), planned('M3', { moscow: 'must', repo: 'r2', repoPath: R2 })]);
    expect(picked(toAutoStart([p], [], none, on, []))).toEqual(['p/M', 'p/M3']);
  });
});
