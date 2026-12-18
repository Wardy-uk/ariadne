// Budgets that pause (src/core/budget.ts), pure: hand-worked numbers.

import { describe, expect, it } from 'vitest';
import {
  type BudgetDefaults,
  DEFAULT_RAISE,
  LIMIT_KEYS,
  MIN_MERGED,
  budgetDefaults,
  budgetHandoff,
  budgetHit,
  budgetLine,
  budgetWords,
  continueLabel,
  effectiveBudget,
  parseBudget,
} from '../../src/core/budget.js';
import type { CostRun } from '../../src/core/cost.js';
import { type Job, createJob } from '../../src/core/job.js';

const at = (day: number, h = 12, m = 0): string => new Date(2026, 11, day, h, m).toISOString();
let nextId = 1;
function run(jobId: string, step: string, costUsd: number | null, minutes = 5, over: Partial<CostRun> = {}): CostRun {
  const id = nextId++;
  return { id, jobId, step, sessionId: `s${id}`, startedAt: at(17, 11), endedAt: at(17, 11, minutes), outcome: 'finished', durationMs: minutes * 60_000, costUsd, model: 'sonnet', effort: 'high', modelUsed: null, ...over };
}
const merged = (id: string): Job => ({ ...createJob({ id, request: id, kind: 'build', repoPath: 'C:/code/r', baseBranch: 'main' }, at(10)), stage: 'done', closed: null });
const open = (id: string): Job => createJob({ id, request: id, kind: 'build', repoPath: 'C:/code/r', baseBranch: 'main' }, at(10));

/** n merged jobs, job k (1-based) with one build of cost k and no retries (so retries' median is 0). */
function history(n: number, extra: (k: number) => CostRun[] = () => []): { jobs: Job[]; runs: CostRun[] } {
  nextId = 1;
  const jobs = Array.from({ length: n }, (_, i) => merged(`M${i + 1}`));
  const runs = jobs.flatMap((j, i) => [run(j.id, 'build', i + 1, 10), ...extra(i + 1)]);
  return { jobs, runs };
}

describe('the history defaults (check 11)', () => {
  it('give no limit below 10 merged jobs, and say how many there are', () => {
    const { jobs, runs } = history(9);
    const d = budgetDefaults(jobs, runs);
    expect(d.enough).toBe(false);
    expect(d.merged).toBe(9);
    expect(d.limits).toEqual({});
    for (const k of LIMIT_KEYS) expect(d.lines[k]).toBe('no default: needs 10 merged jobs, have 9');
  });

  it('count only merged jobs: open, closed and answered jobs are not enough', () => {
    const { jobs, runs } = history(6);
    const others = [open('O1'), { ...merged('C1'), closed: { reason: 'cancelled' } }];
    const d = budgetDefaults([...jobs, ...others], [...runs, run('O1', 'build', 1), run('C1', 'build', 1)]);
    expect(d.merged).toBe(6);
    expect(d.lines.cost).toBe('no default: needs 10 merged jobs, have 6');
  });

  it('with 10 merged jobs of costs 1 to 10: a median cost of 5.5 and a default of 16.5, with where it came from', () => {
    const { jobs, runs } = history(10);
    const d = budgetDefaults(jobs, runs);
    expect(MIN_MERGED).toBe(10);
    expect(d.enough).toBe(true);
    expect(d.merged).toBe(10);
    expect(d.medians.cost).toBe(5.5);
    expect(d.limits.cost).toBe(16.5);
    expect(d.lines.cost).toBe('3 x median $5.50 from 10 merged jobs = $16.50');
    // One build each: that is also each job's costliest step, so the step default is 3 x 5.5 too.
    expect(d.medians.stepCost).toBe(5.5);
    expect(d.limits.stepCost).toBe(16.5);
    // Running time: 10 min each: 3 x 10.
    expect(d.medians.runMinutes).toBe(10);
    expect(d.limits.runMinutes).toBe(30);
    // No retries anywhere: a median of 0 gives no default, saying so.
    expect(d.limits.retries).toBeUndefined();
    expect(d.lines.retries).toMatch(/median of 10 merged jobs is 0/);
  });

  it('takes 3 x the median of fix and recheck rounds, and of each job\'s costliest step', () => {
    // Jobs 1..10: job k has 1 build (cost k) plus, for k > 5, a fix (cost 0.5) and a recheck (0.5): retries 0 x5 and 2 x5 -> median 1.
    const { jobs, runs } = history(10, (k) => (k > 5 ? [run(`M${k}`, 'fix', 0.5, 2), run(`M${k}`, 'recheck', 0.5, 2)] : []));
    const d = budgetDefaults(jobs, runs);
    expect(d.medians.retries).toBe(1);
    expect(d.limits.retries).toBe(3);
    // The costliest step of job k is k (its build), so 3 x 5.5.
    expect(d.limits.stepCost).toBe(16.5);
    // Cost of job k: k, or k + 1 for k > 5: 1..5, 7..11 -> median (5 + 7) / 2 = 6, default 18.
    expect(d.medians.cost).toBe(6);
    expect(d.limits.cost).toBe(18);
  });

  it('leaves a job with a cost-less run out of the cost medians, not counted as 0', () => {
    const { jobs, runs } = history(10, (k) => (k === 10 ? [run('M10', 'review', null, 2)] : []));
    const d = budgetDefaults(jobs, runs);
    // Costs 1..9: median 5, not the 5.5 of 1..10, and not (counting 0) something lower.
    expect(d.medians.cost).toBe(5);
    expect(d.over.cost).toBe(9);
    expect(d.limits.cost).toBe(15);
    expect(d.lines.cost).toContain('(1 left out: a run has no figure)');
    expect(d.merged).toBe(10);
  });
});

describe('which limits are in force (check 12)', () => {
  const defaults: BudgetDefaults = { ...budgetDefaults(history(10).jobs, history(10).runs) };

  it('a project\'s limit overrides the repo\'s, which overrides Options\', which overrides the history default', () => {
    const e = effectiveBudget({ defaults, settings: { cost: 8, retries: 4 }, repo: { cost: 6 }, project: { cost: 5 } });
    expect(e.limits.cost).toBe(5);
    expect(e.source.cost).toBe('project');
    expect(effectiveBudget({ defaults, settings: { cost: 8 }, repo: { cost: 6 } }).limits.cost).toBe(6);
    expect(effectiveBudget({ defaults, settings: { cost: 8 } }).limits.cost).toBe(8);
    expect(effectiveBudget({ defaults }).limits.cost).toBe(16.5);
    expect(effectiveBudget({ defaults }).source.cost).toBe('history');
    // Another limit comes from another layer: they are per limit.
    expect(effectiveBudget({ defaults, settings: { retries: 4 }, project: { cost: 5 } }).limits).toMatchObject({ cost: 5, retries: 4, runMinutes: 30, stepCost: 16.5 });
  });

  it('has no limit when nothing sets one (fewer than 10 merged jobs, no settings)', () => {
    expect(effectiveBudget({ defaults: budgetDefaults([], []) }).limits).toEqual({});
    expect(effectiveBudget({}).limits).toEqual({});
  });

  it('adds what Continue raised it by, and takes the raise-by from the nearest layer, else the built-in amount', () => {
    const e = effectiveBudget({ settings: { cost: 4, raiseBy: { cost: 3 } }, project: { retries: 2, raiseBy: { retries: 1 } }, extra: { cost: 2, retries: 1 } });
    expect(e.limits).toEqual({ cost: 6, retries: 3 });
    expect(e.raise).toMatchObject({ cost: 3, retries: 1, runMinutes: DEFAULT_RAISE.runMinutes, stepCost: DEFAULT_RAISE.stepCost });
  });

  it('an invalid budget refuses, naming the field', () => {
    expect(parseBudget({ cost: -1 }, 'the project')).toEqual({ error: 'the project\'s budget\'s "cost" must be a number above 0' });
    expect(parseBudget({ cost: 'lots' }, 'the project')).toMatchObject({ error: expect.stringContaining('"cost"') });
    expect(parseBudget({ cost: 0 }, 'x')).toMatchObject({ error: expect.stringContaining('above 0') });
    expect(parseBudget({ retries: 2.5 }, 'x')).toMatchObject({ error: expect.stringContaining('a whole one') });
    expect(parseBudget({ runMinutes: Number.NaN }, 'x')).toMatchObject({ error: expect.stringContaining('"runMinutes"') });
    expect(parseBudget({ colour: 1 }, 'x')).toMatchObject({ error: expect.stringContaining('"colour"') });
    expect(parseBudget({ raiseBy: { cost: -2 } }, 'x')).toMatchObject({ error: expect.stringContaining('raiseBy') });
    expect(parseBudget([], 'x')).toMatchObject({ error: expect.stringContaining('object') });
    expect(parseBudget({ cost: 4, retries: 3, runMinutes: 45, stepCost: 2, raiseBy: { cost: 1 } }, 'x')).toEqual({ budget: { cost: 4, retries: 3, runMinutes: 45, stepCost: 2, raiseBy: { cost: 1 } } });
  });
});

describe('the first limit reached (check 12)', () => {
  const runs = (): CostRun[] => {
    nextId = 1;
    // Cost 1.00 + 2.00 + 0.50 = 3.50; a fix and a recheck (2 rounds); 5 + 10 + 3 = 18 min; the last run cost 0.50.
    return [run('J', 'build', 1, 5), run('J', 'review', 2, 10), run('J', 'fix', 0.5, 3)];
  };
  const limits = (l: Record<string, number>) => effectiveBudget({ settings: l });

  it('returns null just under every limit, and when no limit is set', () => {
    const r = runs();
    expect(budgetHit(r, limits({ cost: 3.51, retries: 2, runMinutes: 18.1, stepCost: 0.51 }), 'fix')).toBeNull();
    expect(budgetHit(r, limits({}), 'fix')).toBeNull();
  });

  it('names the job cost when it is reached (at the limit counts)', () => {
    const hit = budgetHit(runs(), limits({ cost: 3.5 }), 'recheck');
    expect(hit).toMatchObject({ limit: 'cost', spent: 3.5, max: 3.5, raiseBy: DEFAULT_RAISE.cost });
    expect(budgetLine(hit as never)).toBe('Job cost $3.50 reached its limit of $3.50');
    expect(continueLabel(hit as never)).toBe('Continue (+$2.00)');
  });

  it('names the rounds (fix plus recheck) only when the next step is a fix or a recheck', () => {
    const r = [...runs(), run('J', 'recheck', 0.1, 1)];
    expect(budgetHit(r, limits({ retries: 2 }), 'fix')).toMatchObject({ limit: 'retries', spent: 2, max: 2 });
    expect(budgetHit(r, limits({ retries: 2 }), 'recheck')).toMatchObject({ limit: 'retries' });
    expect(budgetHit(r, limits({ retries: 2 }), 'review')).toBeNull();
    expect(budgetHit(r, limits({ retries: 3 }), 'fix')).toBeNull();
  });

  it('counts the running time as the sum of the runs\' durations, not the time spent waiting', () => {
    // Runs 18 min long, ended hours apart: the waiting between them does not count.
    const r = [run('J', 'build', 1, 5, { startedAt: at(15, 9), endedAt: at(15, 9, 5) }), run('J', 'review', 1, 10, { startedAt: at(17, 9), endedAt: at(17, 9, 10) }), run('J', 'fix', 1, 3, { startedAt: at(17, 16), endedAt: at(17, 16, 3) })];
    expect(budgetHit(r, limits({ runMinutes: 18 }), 'recheck')).toMatchObject({ limit: 'runMinutes', spent: 18, max: 18 });
    expect(budgetHit(r, limits({ runMinutes: 18.5 }), 'recheck')).toBeNull();
    // A run still going (no end) is not counted.
    expect(budgetHit([...r, run('J', 'recheck', null, 1, { endedAt: null, durationMs: null })], limits({ runMinutes: 18.5 }), 'recheck')).toBeNull();
  });

  it('names the cost of one step: the last run that ended', () => {
    expect(budgetHit(runs(), limits({ stepCost: 0.5 }), 'recheck')).toMatchObject({ limit: 'stepCost', spent: 0.5, max: 0.5 });
    // An earlier step that cost 2.00 does not hold up a later one under the limit.
    const r = [run('J', 'build', 2, 5), run('J', 'review', 0.2, 5)];
    expect(budgetHit(r, limits({ stepCost: 1 }), 'fix')).toBeNull();
  });

  it('uses a resumed session\'s own cost, not its running total', () => {
    nextId = 1;
    const r = [run('J', 'plan', 2, 5, { sessionId: 's' }), run('J', 'plan', 5, 5, { sessionId: 's' })];
    // Own costs 2 + 3 = 5 (not 2 + 5 = 7).
    expect(budgetHit(r, limits({ cost: 6 }), 'build')).toBeNull();
    expect(budgetHit(r, limits({ cost: 5 }), 'build')).toMatchObject({ limit: 'cost', spent: 5 });
  });

  it('names the first of several in order: cost, rounds, running time, then one step', () => {
    const r = runs();
    expect(budgetHit(r, limits({ cost: 3, runMinutes: 10, stepCost: 0.1 }), 'recheck')?.limit).toBe('cost');
    expect(budgetHit(r, limits({ runMinutes: 10, stepCost: 0.1 }), 'recheck')?.limit).toBe('runMinutes');
    expect(budgetHit(r, limits({ stepCost: 0.1 }), 'recheck')?.limit).toBe('stepCost');
  });

  it('a run that went well past its limit raises by enough that Continue does not pause again at once', () => {
    nextId = 1;
    const r = [run('J', 'build', 9, 5)];
    const hit = budgetHit(r, limits({ stepCost: 4 }), 'review');
    // Limit 4, spent 9, the stated raise 1: the card says +6 (limit 10), not +1.
    expect(hit).toMatchObject({ limit: 'stepCost', spent: 9, max: 4, raiseBy: 6 });
    const after = effectiveBudget({ settings: { stepCost: 4 }, extra: { stepCost: hit?.raiseBy ?? 0 } });
    expect(budgetHit(r, after, 'review')).toBeNull();
  });
});

describe('the handoff from the work files', () => {
  it('is short, from the files that exist, and hides a secret in them (a token is [hidden])', () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const text = budgetHandoff(['understand', 'build'], {
      summary: `# Add the thing\nIt adds the thing, using ${token}.\nMore.`,
      doneWhen: '# Done when\n1. a\n2. b',
      plan: null,
      findings: '# Findings\n## F1 wrong\nbody body\n## F2 other',
    });
    expect(text).toContain('Steps run so far: understand, build.');
    expect(text).toContain('summary.md: # Add the thing');
    expect(text).toContain('done-when.md:');
    expect(text).toContain('findings.md: # Findings / ## F1 wrong / ## F2 other');
    expect(text).not.toContain('plan.md');
    expect(text).not.toContain(token);
    expect(text).toContain('[hidden]');
    expect(text.length).toBeLessThan(1600);
  });

  it('says so when nothing has been written, and cuts a long file', () => {
    expect(budgetHandoff([], {})).toBe('Nothing has been written to the work files yet.');
    expect(budgetHandoff(['build'], { summary: `${'word '.repeat(2000)}` }).length).toBeLessThan(1700);
  });
});

describe('a budget in words (the project screen and the repo list)', () => {
  it('names each limit and what Continue raises', () => {
    expect(budgetWords({ cost: 5, runMinutes: 45, raiseBy: { cost: 2 } })).toBe('Job cost $5.00 · Running time 45 min (Continue raises: Job cost +$2.00)');
    expect(budgetWords({})).toBe('no limits');
  });
});
