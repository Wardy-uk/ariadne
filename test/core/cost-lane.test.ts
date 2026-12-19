// Lean against full (D58): cost to delivered by lane, with the counts behind each figure and "too few jobs" under ten.

import { describe, expect, it } from 'vitest';
import { type CostJob, type CostRun, costJobOf, costText, costToDelivered, costView } from '../../src/core/cost.js';
import { createJob } from '../../src/core/job.js';

const at = (day: number, h = 12): string => new Date(2026, 11, day, h).toISOString();
const NOW = new Date(2026, 11, 19, 18).getTime();
let nextId = 1;
const run = (jobId: string, step: string, costUsd: number, startedAt = at(18)): CostRun => ({
  id: nextId++,
  jobId,
  step,
  sessionId: `s${nextId}`,
  startedAt,
  endedAt: at(18, 13),
  outcome: 'finished',
  durationMs: 60_000,
  costUsd,
  model: 'sonnet',
  effort: 'medium',
  modelUsed: null,
});
const merged = (id: string, lean: boolean): CostJob => ({ id, title: null, project: 'P', delivered: 'merged', endedAt: at(18, 14), ...(lean ? { lean: true } : {}) });

describe('a job’s lane', () => {
  it('is read from the job: lean only where the job is marked and can be', () => {
    const make = (over: Partial<Parameters<typeof createJob>[0]>) =>
      costJobOf(createJob({ id: 'j', request: 'x', kind: 'build', repoPath: 'C:/r', baseBranch: 'main', ...over }, at(18)));
    expect(make({ lean: true }).lean).toBe(true);
    expect('lean' in make({})).toBe(false);
    expect('lean' in make({ lean: true, hard: true })).toBe(false);
  });
});

describe('cost to delivered, lean against full', () => {
  const runs = [
    run('L1', 'build', 2),
    run('L1', 'review', 1),
    run('L2', 'build', 3),
    run('L2', 'review', 1),
    run('L2', 'fix', 1),
    run('F1', 'understand', 1),
    run('F1', 'build', 2),
    run('F1', 'review', 2),
    run('F1', 'fix', 1),
    run('F1', 'recheck', 1),
  ];
  const jobs = [merged('L1', true), merged('L2', true), merged('F1', false)];

  it('gives each lane its average and median, its job count and its fix runs per job', () => {
    const d = costToDelivered(jobs, runs, NOW);
    expect(d.byLane).toEqual([
      { lane: 'lean', stat: { n: 2, average: 4, median: 4, excluded: 0 }, jobs: 2, fixRunsPerJob: 0.5, sendBacksPerJob: 0, tooFew: true },
      { lane: 'full', stat: { n: 1, average: 7, median: 7, excluded: 0 }, jobs: 1, fixRunsPerJob: 1, sendBacksPerJob: 0, tooFew: true },
    ]);
  });

  it('says too few jobs to tell under ten, and not at ten', () => {
    const many = Array.from({ length: 10 }, (_, i) => `M${i}`);
    const d = costToDelivered(
      [...jobs, ...many.map((id) => merged(id, true))],
      [...runs, ...many.map((id) => run(id, 'build', 2))],
      NOW,
    );
    expect(d.byLane.find((l) => l.lane === 'lean')).toMatchObject({ jobs: 12, tooFew: false });
    expect(d.byLane.find((l) => l.lane === 'full')).toMatchObject({ jobs: 1, tooFew: true });
  });

  it('leaves a lane out when it has no merged job, and counts only merged jobs', () => {
    const d = costToDelivered([merged('F1', false), { ...merged('L1', true), delivered: 'not-delivered' }], runs, NOW);
    expect(d.byLane.map((l) => l.lane)).toEqual(['full']);
  });

  it('shows in ctl cost’s text, with the counts and the too-few note', () => {
    const text = costText(costView(jobs, runs, 'all', NOW));
    expect(text).toMatch(/lean jobs: .*median \$4\.00.*2 jobs/);
    expect(text).toMatch(/full jobs: .*median \$7\.00.*1 job/);
    expect(text).toContain('too few jobs to tell');
  });
});
