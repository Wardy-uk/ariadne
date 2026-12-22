// ARIADNE's goals in the report to NEURO (G3's contract, ARIADNE's half): read from the goals folder each time, sent in the
// same report as everything else, an empty list with none, a change of rank or progress in the next report, and a goal
// naming a missing job counted as not merged without failing anything. A fake NEURO that refuses a report the way the real
// one does (`checkReport` is a copy of its rules); never the real NEURO or Credential Manager.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Copy, type Report, checkReport, reportOf } from '../../src/app/report.js';
import { goalsOf } from '../../src/core/goals.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type ResolvedPlanned, type ResolvedProject, viewOf } from '../../src/core/project.js';
import { type Fetch, Reporter } from '../../src/runner/destinations.js';
import { confirmGoal, rankGoals, readGoals } from '../../src/runner/goals.js';

const COPY: Copy = { id: 'laptop', name: 'The laptop' };
const T0 = '2026-12-22T09:00:00.000Z';
const NEURO = { kind: 'neuro' as const, name: 'NEURO', url: 'https://neuro.example', credential: 'ARIADNE/NEURO', actions: false };
const BODY_MARKER = 'REQUEST-BODY-MARKER-never-sent';

const planned = (id: string, dependsOn: string[] = [], over: Partial<ResolvedPlanned> = {}): ResolvedPlanned => ({
  id,
  request: `Do ${id}\n${BODY_MARKER}`,
  repo: 'r1',
  dependsOn,
  doneWhen: `${id} is done`,
  repoPath: 'C:/r/r1',
  problem: null,
  ...over,
});
const agents: ResolvedProject = {
  name: 'agents',
  goal: 'GOAL-MARKER',
  file: 'agents.json',
  phases: [{ name: 'One', jobs: [planned('AG1'), planned('AG2', ['AG1'], { questions: ['Which way?'] }), planned('AG3', ['AG2'])] }],
};
const projects = [agents];

const jobFor = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id: `job-${id}`, request: `Do ${id}`, kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: 'agents', plannedId: id } }, T0),
  ...over,
});
const mergedJob = (id: string): Job => jobFor(id, { stage: 'done', closed: null, prUrl: 'https://example.test/pull/1' });

const note = (name: string, doneWhen: string, ...targets: string[]): string =>
  ['---', `name: ${name}`, `done-when: ${doneWhen}`, 'targets:', ...targets.map((t) => `  - ${t}`), '---', 'free text'].join('\n');

let dir = '';
let jobs: Job[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ariadne-report-goals-'));
  jobs = [];
  vi.useFakeTimers({ now: new Date(T0) });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, text: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
};

/** The report as main.ts builds it: the goals read fresh from the folder, the projects and jobs as they stand. */
const reportNow = (): Report => {
  const goals = goalsOf(readGoals(dir), projects, jobs, new Set());
  const views = projects.map((p) => viewOf(p, jobs, new Set(), false));
  return reportOf({ copy: COPY, jobs, runsOf: () => [], projects: views, goals });
};

function fakeNeuro() {
  const reports: Report[] = [];
  const refused: string[] = [];
  const fetch: Fetch = async (_url, init) => {
    const body = JSON.parse(init.body) as unknown;
    const why = checkReport(body);
    if (why !== null) {
      refused.push(why);
      return { status: 400, text: async () => JSON.stringify({ error: why }) };
    }
    reports.push(body as Report);
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  return { fetch, reports, refused };
}

function reporterTo(neuro: ReturnType<typeof fakeNeuro>): Reporter {
  return new Reporter({
    settings: () => ({ copy: COPY, destinations: [NEURO] }),
    report: () => reportNow(),
    waiting: () => false,
    apply: async () => ({ result: 'refused', reason: 'not used' }),
    fetch: neuro.fetch,
    readCredential: async () => 'k',
  });
}

const GOALS = (): void => {
  write('agent-report.md', note('Agent report', 'I can see how many agents the team runs', 'agents/AG3'));
  write('_index.md', ['---', 'order:', '  - agent-report', '---'].join('\n'));
};

describe('the goals list in the report', () => {
  it('carries each goal in the agreed shape, and is accepted by the contract check', () => {
    GOALS();
    jobs = [mergedJob('AG1')];
    const report = reportNow();
    expect(checkReport(report)).toBeNull();
    expect(report.goals).toEqual([
      {
        name: 'Agent report',
        doneWhen: 'I can see how many agents the team runs',
        rank: 1,
        merged: 1,
        total: 3,
        next: { id: 'agents/AG2', title: 'Do AG2' },
        waiting: 1, // AG2 is offered and asks first
        awaitingConfirmation: false,
      },
    ]);
    // The next job's title is the one the project line already sends.
    expect(report.projects[0]?.nextOffered).toBe(report.goals[0]?.next?.title);
    // Only ids and that title: no request body, no project goal, no note body, no path.
    const text = JSON.stringify(report.goals);
    expect(text).not.toContain(BODY_MARKER);
    expect(text).not.toContain('GOAL-MARKER');
    expect(text).not.toContain('free text');
    expect(text).not.toContain('C:/r/r1');
  });

  it('sends an empty list with no goals folder, an empty folder, or no goals input', () => {
    expect(reportNow().goals).toEqual([]); // the folder was never made
    mkdirSync(dir, { recursive: true });
    expect(reportNow().goals).toEqual([]);
    const bare = reportOf({ copy: COPY, jobs: [], runsOf: () => [], projects: [] });
    expect(bare.goals).toEqual([]);
    expect(checkReport(bare)).toBeNull();
    // A note that doesn't read is not a goal, and not a failure.
    write('broken.md', 'no frontmatter at all');
    expect(reportNow().goals).toEqual([]);
  });

  it('puts a missing job in the total and never in merged, so the goal cannot look finished, and still passes', () => {
    write('ghost.md', note('Ghost goal', 'both exist', 'agents/AG1', 'agents/GONE', 'nowhere/X'));
    jobs = [mergedJob('AG1')];
    const report = reportNow();
    expect(checkReport(report)).toBeNull();
    expect(report.goals).toEqual([expect.objectContaining({ name: 'Ghost goal', merged: 1, total: 3, next: null, awaitingConfirmation: false })]);
    // Even with every real job merged, the missing one keeps it from "all merged".
    jobs = [mergedJob('AG1'), mergedJob('AG2'), mergedJob('AG3')];
    write('ghost.md', note('Ghost goal', 'both exist', 'agents/AG3', 'agents/GONE'));
    expect(reportNow().goals[0]).toMatchObject({ merged: 3, total: 4, awaitingConfirmation: false });
  });

  it('says all merged and awaiting confirmation, and leaves a confirmed goal out', () => {
    GOALS();
    jobs = [mergedJob('AG1'), mergedJob('AG2'), mergedJob('AG3')];
    expect(reportNow().goals[0]).toMatchObject({ merged: 3, total: 3, next: null, waiting: 0, awaitingConfirmation: true });
    expect(confirmGoal(dir, 'agent-report')).toBeNull();
    expect(reportNow().goals).toEqual([]);
  });

  it('keeps names unique and ids a contract id, so one odd goal never refuses the report', () => {
    write('a.md', note('Same name', 'one', 'agents/AG1'));
    write('b.md', note('Same name', 'two', 'agents/AG1'));
    write('c.md', ['---', 'name: Odd', 'targets: [agents/AG1]', '---'].join('\n'));
    const report = reportNow();
    expect(checkReport(report)).toBeNull();
    expect(report.goals.map((g) => g.name)).toEqual(['Same name', 'Same name (b)', 'Odd']); // unranked goals follow by id: a, b, c
    expect(report.goals.find((g) => g.name === 'Odd')?.doneWhen).toBe('No done-when written yet');
    // A project name with a space is not a contract id half: it is made one, never sent as it is.
    write('d.md', note('Spaced', 'a project with a space in its name', 'My project/AG1'));
    const spaced: ResolvedProject = { ...agents, name: 'My project' };
    const goals = goalsOf(readGoals(dir), [spaced], [], new Set());
    const views = [viewOf(spaced, [], new Set(), false)];
    const r = reportOf({ copy: COPY, jobs: [], runsOf: () => [], projects: views, goals });
    expect(checkReport(r)).toBeNull();
    expect(r.goals.find((g) => g.name === 'Spaced')?.next?.id).toBe('My-project/AG1');
  });
});

describe('sent to a fake NEURO', () => {
  it('the first report carries the goals, and a change of rank or progress shows in the next', async () => {
    GOALS();
    write('second.md', note('Second goal', 'the second is done', 'agents/AG1'));
    const neuro = fakeNeuro();
    const reporter = reporterTo(neuro);
    reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(neuro.refused).toEqual([]);
    expect(neuro.reports).toHaveLength(1);
    expect(neuro.reports[0]?.goals.map((g) => [g.rank, g.name, g.merged, g.total])).toEqual([
      [1, 'Agent report', 0, 3],
      [2, 'Second goal', 0, 1],
    ]);

    // Nick drags the second goal to the top: the next report has the new order.
    expect(rankGoals(dir, ['second', 'agent-report'])).toBeNull();
    reporter.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(neuro.reports).toHaveLength(2);
    expect(neuro.reports[1]?.goals.map((g) => [g.rank, g.name])).toEqual([
      [1, 'Second goal'],
      [2, 'Agent report'],
    ]);

    // A job merges: the next report has the new progress and the new next job.
    jobs = [mergedJob('AG1')];
    reporter.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(neuro.reports).toHaveLength(3);
    const last = neuro.reports[2]?.goals ?? [];
    expect(last.find((g) => g.name === 'Agent report')).toMatchObject({ merged: 1, total: 3, next: { id: 'agents/AG2', title: 'Do AG2' } });
    expect(last.find((g) => g.name === 'Second goal')).toMatchObject({ merged: 1, total: 1, next: null, awaitingConfirmation: true });
    expect(neuro.refused).toEqual([]);
    reporter.stop();
  });

  it('with no goals sends goals: [] in the report, and a goal naming a missing job still gets the report through', async () => {
    const neuro = fakeNeuro();
    const reporter = reporterTo(neuro);
    reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(neuro.reports[0]).toHaveProperty('goals', []);

    write('ghost.md', note('Ghost goal', 'it exists', 'agents/GONE'));
    reporter.changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(neuro.refused).toEqual([]);
    expect(neuro.reports).toHaveLength(2);
    expect(neuro.reports[1]?.goals).toEqual([expect.objectContaining({ name: 'Ghost goal', merged: 0, total: 1, next: null, awaitingConfirmation: false })]);
    expect(neuro.reports[1]?.jobs).toEqual([]);
    reporter.stop();
  });
});
