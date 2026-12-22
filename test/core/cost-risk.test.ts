// Low risk against normal (src/core/risk.ts): each merged job's recorded tier and outcome measures, side by side on the Cost
// screen and in `ctl cost`, with the jobs behind each figure and "too few jobs to tell" under ten.

import { describe, expect, it } from 'vitest';
import { type CostJob, type CostRun, costJobOf, costText, costToDelivered, costView, jobCostOf, jobCostText, jobCostView, riskJobLines } from '../../src/core/cost.js';
import { type Job, createJob } from '../../src/core/job.js';
import { README_REVIEW, type RiskMeasures, type RiskTier } from '../../src/core/risk.js';

const at = (day: number, h = 12): string => new Date(2026, 11, day, h).toISOString();
const NOW = new Date(2026, 11, 22, 18).getTime();
let nextId = 1;
const run = (jobId: string, step: string, costUsd: number, durationMs = 60_000, model = 'sonnet'): CostRun => ({
  id: nextId++,
  jobId,
  step,
  sessionId: `s${nextId}`,
  startedAt: at(22),
  endedAt: at(22, 13),
  outcome: 'finished',
  durationMs,
  costUsd,
  model,
  effort: 'medium',
  modelUsed: null,
});
const NONE: RiskMeasures = { findings: 0, fixRounds: 0, sendBacks: 0, reopened: 0 };
const merged = (id: string, risk?: RiskTier, measures: Partial<RiskMeasures> = {}): CostJob => ({
  id,
  title: null,
  project: 'P',
  delivered: 'merged',
  endedAt: at(22, 14),
  ...(risk ? { risk, riskMeasures: { ...NONE, ...measures } } : {}),
});

describe('a job’s tier, read for the figures', () => {
  const make = (over: Partial<Job>): Job => ({ ...createJob({ id: 'j', request: 'x', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, at(22)), ...over });

  it('is the decided tier with its measures; absent on a job with none, so nothing changes for one', () => {
    const measures = { findings: 2, fixRounds: 1, sendBacks: 0, reopened: 0 };
    const low = costJobOf(make({ risk: { proposed: null, decided: { tier: 'low', why: 'x', file: null, after: 'build', at: at(22) }, measures } }));
    expect(low).toMatchObject({ risk: 'low', riskMeasures: measures });
    expect('risk' in costJobOf(make({}))).toBe(false);
    expect('risk' in costJobOf(make({ risk: { proposed: { tier: 'low', why: 'x' }, decided: null, measures: NONE } }))).toBe(false);
  });

  it('a Hard job is normal in the figures even if it was decided low before it was marked', () => {
    const decided = { tier: 'low' as const, why: 'x', file: null, after: 'build' as const, at: at(22) };
    expect(costJobOf(make({ hard: true, risk: { proposed: null, decided, measures: NONE } })).risk).toBe('normal');
  });
});

describe('low risk against normal over merged jobs', () => {
  const runs = [
    run('L1', 'build', 1),
    run('L1', 'review', 0.1, 120_000),
    run('L2', 'build', 1),
    run('L2', 'review', 0.3, 240_000),
    run('N1', 'build', 2),
    run('N1', 'review', 0.8, 780_000, 'opus'),
    run('N1', 'fix', 1),
    // A job from before the tier: it has runs, but no tier.
    run('OLD', 'build', 1),
    run('OLD', 'review', 1),
  ];
  const jobs = [merged('L1', 'low', { findings: 1, fixRounds: 1 }), merged('L2', 'low', { sendBacks: 1 }), merged('N1', 'normal', { findings: 2, fixRounds: 2, reopened: 1 }), merged('OLD')];

  it('gives each tier its jobs, review cost and time, and per-job findings, fix rounds, send-backs and reopened', () => {
    const { tiers, untiered } = costToDelivered(jobs, runs, NOW).byRisk;
    expect(tiers.map((t) => [t.tier, t.jobs])).toEqual([['low', 2], ['normal', 1]]);
    const [low, normal] = tiers;
    expect(low?.reviewCost).toMatchObject({ n: 2, average: 0.2, excluded: 0 });
    expect(low?.reviewCost.median).toBeCloseTo(0.2);
    expect(low?.avgReviewMs).toBe(180_000);
    expect(low).toMatchObject({ findingsPerJob: 0.5, fixRoundsPerJob: 0.5, sendBacksPerJob: 0.5, reopenedPerJob: 0 });
    expect(normal?.reviewCost.average).toBeCloseTo(0.8);
    expect(normal?.avgReviewMs).toBe(780_000);
    expect(normal).toMatchObject({ findingsPerJob: 2, fixRoundsPerJob: 2, sendBacksPerJob: 0, reopenedPerJob: 1 });
    // A job from before the tier is in neither column, and counted apart.
    expect(untiered).toBe(1);
  });

  it('says too few jobs to tell under ten, and not at ten; the counts are the merged jobs behind each tier', () => {
    const many = Array.from({ length: 10 }, (_, i) => `M${i}`);
    const d = costToDelivered([...jobs, ...many.map((id) => merged(id, 'low'))], [...runs, ...many.map((id) => run(id, 'review', 0.1))], NOW);
    expect(d.byRisk.tiers.find((t) => t.tier === 'low')).toMatchObject({ jobs: 12, tooFew: false });
    expect(d.byRisk.tiers.find((t) => t.tier === 'normal')).toMatchObject({ jobs: 1, tooFew: true });
    const nine = costToDelivered(many.slice(0, 9).map((id) => merged(id, 'low')), many.slice(0, 9).map((id) => run(id, 'review', 0.1)), NOW);
    expect(nine.byRisk.tiers[0]).toMatchObject({ jobs: 9, tooFew: true });
  });

  it('shows both tiers always, a tier with no merged job saying so; and counts only merged jobs', () => {
    const d = costToDelivered([merged('L1', 'low'), { ...merged('N1', 'normal'), delivered: 'not-delivered' }], runs, NOW);
    expect(d.byRisk.tiers.map((t) => [t.tier, t.jobs])).toEqual([['low', 1], ['normal', 0]]);
    expect(d.byRisk.tiers[1]).toMatchObject({ tooFew: true, findingsPerJob: null, avgReviewMs: null });
  });

  it('a review with no reported cost is left out of the cost figure, not counted as 0', () => {
    const noCost = { ...run('L1', 'review', 0), costUsd: null };
    const d = costToDelivered([merged('L1', 'low')], [run('L1', 'build', 1), noCost], NOW);
    expect(d.byRisk.tiers[0]?.reviewCost).toMatchObject({ n: 0, excluded: 1 });
  });

  it('is in ctl cost’s text: both tiers, the job counts, the too-few note, the reference, and that size is not the rule', () => {
    const text = costText(costView(jobs, runs, 'all', NOW));
    expect(text).toContain('Low risk against normal');
    expect(text).toMatch(/low risk: 2 jobs \(too few jobs to tell\); review average \$0\.20/);
    expect(text).toMatch(/normal risk: 1 job \(too few jobs to tell\); review average \$0\.80/);
    expect(text).toContain('0.5 findings, 0.5 fix rounds, 0.5 send-backs, 0.0 reopened');
    expect(text).toContain('1 merged job with no tier');
    expect(text).toContain('never from the size of the diff');
    expect(text).toContain(`${README_REVIEW.minutes} min`);
  });

  it('with ten jobs a tier’s line no longer says too few', () => {
    const many = Array.from({ length: 10 }, (_, i) => `M${i}`);
    const text = costText(costView(many.map((id) => merged(id, 'normal')), many.map((id) => run(id, 'review', 0.5)), 'all', NOW));
    expect(text).toMatch(/normal risk: 10 jobs; review/);
    expect(text).not.toMatch(/normal risk: 10 jobs \(too few/);
  });
});

describe('a job’s own report', () => {
  const cost = (tier: RiskTier | undefined, runs: CostRun[]) => jobCostOf(merged('L1', tier), runs);

  it('a low-risk job’s review cost and time are set beside the README job’s', () => {
    const c = cost('low', [run('L1', 'build', 1), run('L1', 'review', 0.12, 180_000)]);
    expect(c.review).toMatchObject({ runs: 1, costUsd: 0.12, ms: 180_000, model: 'sonnet' });
    const lines = riskJobLines(c);
    expect(lines[0]).toBe('Risk tier: low. Low-risk review: Sonnet review $0.12, 3 min.');
    expect(lines[1]).toContain(`README job (${README_REVIEW.job})`);
    expect(lines[1]).toContain('Opus review cost $0.81, 13 min');
  });

  it('is in ctl cost <job>; a normal job shows its tier and review, and no README comparison; a job with no tier shows nothing', () => {
    const view = (tier: RiskTier | undefined) => jobCostView(merged('L1', tier), [run('L1', 'build', 1), run('L1', 'review', 0.12, 180_000)]);
    expect(jobCostText('L1', view('low'))).toContain('Beside the README job');
    expect(jobCostText('L1', view('normal'))).toContain('Risk tier: normal. Review: Sonnet review $0.12, 3 min.');
    expect(jobCostText('L1', view('normal'))).not.toContain('README');
    expect(jobCostText('L1', view(undefined))).not.toContain('Risk tier');
  });

  it('a review with no cost shows a dash, never a made-up figure', () => {
    const c = cost('low', [{ ...run('L1', 'review', 0), costUsd: null }]);
    expect(riskJobLines(c)[0]).toContain('review -,');
  });
});
