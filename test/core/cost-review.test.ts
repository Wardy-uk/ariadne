// Review findings on cost telemetry (src/core/cost.ts).

import { describe, expect, it } from 'vitest';
import { type CostRun, costJobOf, costToDelivered, reviewComparison } from '../../src/core/cost.js';
import type { Job } from '../../src/core/job.js';

const NOW = new Date(2026, 11, 17, 18).getTime();
const at = (day: number, h = 12): string => new Date(2026, 11, day, h).toISOString();
function run(over: Partial<CostRun> & Pick<CostRun, 'id' | 'jobId' | 'step'>): CostRun {
  return {
    sessionId: `s${over.id}`,
    startedAt: at(17),
    endedAt: at(17, 13),
    outcome: 'finished',
    durationMs: 60_000,
    costUsd: 1,
    model: 'opus',
    effort: 'high',
    modelUsed: null,
    ...over,
  };
}

describe('the review comparison with older runs', () => {
  it('does not treat reviews with no model recorded as a second model to compare', () => {
    // An early review saved before the model was recorded (model null), and recent reviews all on Opus: there are no
    // Sonnet reviews, so there is nothing to compare.
    const runs: CostRun[] = [
      run({ id: 1, jobId: 'OLD', step: 'build', model: null, effort: null, startedAt: at(12) }),
      run({ id: 2, jobId: 'OLD', step: 'review', model: null, effort: null, startedAt: at(12) }),
      run({ id: 3, jobId: 'NEW', step: 'build', model: 'sonnet' }),
      run({ id: 4, jobId: 'NEW', step: 'review', model: 'opus' }),
    ];
    const c = reviewComparison(runs, 'all', NOW);
    expect(c.nothingToCompare).toBe('no Sonnet reviews to compare');
    expect(c.rows).toEqual([]);
  });
});

describe('cost to delivered and planning jobs', () => {
  it('does not count a planning job that added its phase as a merged, delivered change', () => {
    const planning = {
      id: 'P1',
      kind: 'plan-phase',
      title: null,
      project: null,
      planning: { project: 'X', brief: 'C:/brief.md' },
      stage: 'done',
      stageSince: at(16, 15),
      closed: null,
      outcome: null,
    } as unknown as Job;
    expect(costJobOf(planning).delivered).not.toBe('merged');
    const d = costToDelivered([costJobOf(planning)], [run({ id: 1, jobId: 'P1', step: 'plan-phase', costUsd: 3 })], NOW);
    expect(d.deliveredUsd).toBe(0);
    expect(d.byPeriod.all.n).toBe(0);
  });
});
