// budgetHit: a round or a step that spans more than one run (a question answered, an interruption).

import { describe, expect, it } from 'vitest';
import { budgetDefaults, budgetHit, effectiveBudget } from '../../src/core/budget.js';
import type { CostRun } from '../../src/core/cost.js';

const at = (h: number, m = 0): string => new Date(2026, 11, 17, h, m).toISOString();
let nextId = 1;
function run(step: string, sessionId: string, costUsd: number | null, minutes = 5): CostRun {
  const id = nextId++;
  return { id, jobId: 'J', step, sessionId, startedAt: at(9 + id), endedAt: at(9 + id, minutes), outcome: 'finished', durationMs: minutes * 60_000, costUsd, model: 'sonnet', effort: 'high', modelUsed: null };
}
const limits = (l: Record<string, number>) => effectiveBudget({ settings: l });

describe('retries count rounds, not runs', () => {
  it('a fix that asked a question and resumed its own session is one round, so a limit of 2 lets the recheck start', () => {
    nextId = 1;
    const runs = [run('build', 'B', 1), run('review', 'R', 1), run('fix', 'F', 0.5), run('fix', 'F', 0.8)];
    expect(budgetHit(runs, limits({ retries: 2 }), 'recheck')).toBeNull();
  });

  it('two fix rounds reach a limit of 2 before a recheck', () => {
    nextId = 1;
    const runs = [run('fix', 'F1', 0.5), run('recheck', 'C1', 0.5)];
    expect(budgetHit(runs, limits({ retries: 2 }), 'fix')).toMatchObject({ limit: 'retries', spent: 2, max: 2 });
  });

  it('resuming a round already counted is not held on the rounds limit, a new round is', () => {
    nextId = 1;
    const runs = [run('fix', 'F', 0.5)];
    expect(budgetHit(runs, limits({ retries: 1 }), 'fix', 'F')).toBeNull();
    expect(budgetHit(runs, limits({ retries: 1 }), 'recheck', null)).toMatchObject({ limit: 'retries', spent: 1, max: 1 });
  });
});

describe('the cost of one step spans its runs', () => {
  it('a build that asked a question and resumed costs the sum of its runs', () => {
    nextId = 1;
    const runs = [run('understand', 'U', 0.1), run('build', 'B', 0.6), run('build', 'B', 1.2)];
    expect(budgetHit(runs, limits({ stepCost: 1 }), 'review')).toMatchObject({ limit: 'stepCost', max: 1 });
  });
});

describe('the history defaults use rounds and whole steps', () => {
  it('counts a resumed fix once and sums a step\'s runs', () => {
    nextId = 1;
    const merged = Array.from({ length: 10 }, (_, i): [string, CostRun[]] => {
      const jobId = `M${i}`;
      const mk = (step: string, session: string, cost: number): CostRun => ({ ...run(step, session, cost), jobId });
      return [jobId, [mk('build', `${jobId}b`, 0.6), mk('build', `${jobId}b`, 1.2), mk('fix', `${jobId}f`, 0.1), mk('fix', `${jobId}f`, 0.2)]];
    });
    const jobs = merged.map(([id]) => ({ id, stage: 'done', closed: null, outcome: null }) as never);
    const d = budgetDefaults(jobs, merged.flatMap(([, r]) => r));
    // One fix round each (median 1, x3 = 3); the build step cost 1.20 in two runs, so the costliest step is 1.20 (x3 = 3.60).
    expect(d.medians.retries).toBe(1);
    expect(d.limits.retries).toBe(3);
    expect(d.limits.stepCost).toBe(3.6);
  });
});
