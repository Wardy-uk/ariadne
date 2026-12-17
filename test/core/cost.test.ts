// Cost telemetry, pure (src/core/cost.ts): every figure from a fixture of runs with hand-worked numbers.
//
// The fixture (all local noon times; "now" is 17 Dec 18:00):
//   J1 merged (project P), 15 Dec: understand 1.00 | plan 2.00 (resumed on understand's session: reports 3.00 cumulative)
//      | build 4.00 | review 2.00 | fix 1.00 | recheck 0.50                          total 10.50; rework (1.00 + 0.50) / 4.00 = 37.5%
//   J2 merged (P), 16 Dec: build 2.00 | review 1.00 | build again 1.00 (sent back)      total 4.00; rework 1.00 / 2.00 = 50%
//   J3 not delivered, 17 Dec: understand stopped (no cost) | build 3.00                  total 3.00 incomplete; rework 0%
//   J4 not delivered, 17 Dec: build 1.00 | fix stopped (no cost)                        total 1.00 incomplete; rework no figure
//   J5 answered, 17 Dec: understand 0.50
//   chat, 17 Dec: 0.25

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  API_EQUIVALENT,
  type CostJob,
  type CostRun,
  REWORK_DEFINITION,
  TOO_FEW_RUNS,
  costCsv,
  costText,
  costToDelivered,
  costView,
  effortGroups,
  jobCostText,
  jobCostTable,
  jobCostView,
  ownCostsOf,
  ownModelCostsOf,
  periodSummary,
  projection,
  reviewComparison,
  reworkOf,
  reworkSummary,
} from '../../src/core/cost.js';

const at = (day: number, h = 12): string => new Date(2026, 11, day, h).toISOString();
const NOW = new Date(2026, 11, 17, 18).getTime();
let nextId = 1;
const tok = (n: number) => ({ inputTokens: n, outputTokens: n, cacheCreationTokens: n, cacheReadTokens: n });
function run(over: Partial<CostRun> & Pick<CostRun, 'jobId' | 'step'>): CostRun {
  const id = over.id ?? nextId++;
  return {
    id,
    sessionId: `s${id}`,
    startedAt: at(17),
    endedAt: at(17, 13),
    outcome: 'finished',
    durationMs: 60_000,
    costUsd: 0,
    model: 'sonnet',
    effort: 'high',
    modelUsed: null,
    ...over,
  };
}

function fixture(): { runs: CostRun[]; jobs: CostJob[] } {
  nextId = 1;
  const runs: CostRun[] = [
    // J1
    run({ jobId: 'J1', step: 'understand', sessionId: 'A1', startedAt: at(15), costUsd: 1, effort: 'medium', ...tok(25) }),
    run({ jobId: 'J1', step: 'plan', sessionId: 'A1', startedAt: at(15), costUsd: 3, model: 'opus', ...tok(15) }),
    run({ jobId: 'J1', step: 'build', startedAt: at(15), costUsd: 4, ...tok(100) }),
    run({ jobId: 'J1', step: 'review', startedAt: at(15), costUsd: 2, model: 'opus', ...tok(50) }),
    run({ jobId: 'J1', step: 'fix', startedAt: at(15), costUsd: 1, ...tok(25) }),
    run({ jobId: 'J1', step: 'recheck', startedAt: at(15), costUsd: 0.5, effort: 'medium', ...tok(10) }),
    // J2
    run({ jobId: 'J2', step: 'build', startedAt: at(16), costUsd: 2, ...tok(25) }),
    run({ jobId: 'J2', step: 'review', startedAt: at(16), costUsd: 1, model: 'opus', ...tok(25) }),
    run({ jobId: 'J2', step: 'build', startedAt: at(16), costUsd: 1, ...tok(25) }),
    // J3
    run({ jobId: 'J3', step: 'understand', outcome: 'stopped', costUsd: null, durationMs: null }),
    run({ jobId: 'J3', step: 'build', costUsd: 3, ...tok(50) }),
    // J4
    run({ jobId: 'J4', step: 'build', costUsd: 1, ...tok(25) }),
    run({ jobId: 'J4', step: 'fix', outcome: 'stopped', costUsd: null, durationMs: null }),
    // J5 and the chat
    run({ jobId: 'J5', step: 'understand', costUsd: 0.5, ...tok(10) }),
    run({ jobId: 'chat', step: 'chat', costUsd: 0.25, ...tok(5) }),
  ];
  const jobs: CostJob[] = [
    { id: 'J1', title: 'One', project: 'P', delivered: 'merged', endedAt: at(15, 15) },
    { id: 'J2', title: 'Two', project: 'P', delivered: 'merged', endedAt: at(16, 15) },
    { id: 'J3', title: 'Three', project: null, delivered: 'not-delivered', endedAt: null },
    { id: 'J4', title: 'Four', project: null, delivered: 'not-delivered', endedAt: null },
    { id: 'J5', title: 'Five', project: null, delivered: 'answered', endedAt: at(17, 14) },
  ];
  return { runs, jobs };
}

describe('own shares on a resumed session', () => {
  it("charges a resumed run its own cost (the session total less the last one), and never subtracts tokens", () => {
    const { runs } = fixture();
    const own = ownCostsOf(runs);
    expect(own.get(1)).toBe(1);
    expect(own.get(2)).toBe(2);
    const plan = jobCostTable(runs.filter((r) => r.jobId === 'J1')).rows.find((r) => r.stage === 'plan');
    // 15 of each of four counts: 15 in, 15 out, 30 cache: as stored, not less understand's.
    expect(plan).toMatchObject({ costUsd: 2, tokensIn: 15, tokensOut: 15, tokensCache: 30 });
  });

  it("charges each model its own share on a resume, from the session's per-model totals", () => {
    const usage = (opus: number, sonnet: number) => ({
      'claude-opus-5-5': { costUsd: opus, input: 1, output: 1, cacheCreation: 1, cacheRead: 1 },
      'claude-sonnet-5-5': { costUsd: sonnet, input: 1, output: 1, cacheCreation: 1, cacheRead: 1 },
    });
    const a = run({ id: 1, jobId: 'J', step: 'understand', sessionId: 'S', costUsd: 1.5, modelUsage: usage(1, 0.5) });
    const b = run({ id: 2, jobId: 'J', step: 'plan', sessionId: 'S', costUsd: 4, modelUsage: usage(3, 1) });
    const own = ownModelCostsOf([a, b]);
    expect(own.get(1)).toEqual({ 'claude-opus-5-5': 1, 'claude-sonnet-5-5': 0.5 });
    expect(own.get(2)).toEqual({ 'claude-opus-5-5': 2, 'claude-sonnet-5-5': 0.5 });
    // A step on two models says so in its table row.
    expect(jobCostTable([a]).rows[0]?.model).toBe('claude-opus-5-5 + claude-sonnet-5-5');
  });
});

describe("a job's cost table", () => {
  it('has one row per run, a subtotal for a stage that ran twice, and a total equal to the sum of its rows', () => {
    nextId = 1;
    const runs = [
      run({ jobId: 'T', step: 'understand', costUsd: 1, ...tok(10) }),
      run({ jobId: 'T', step: 'build', costUsd: 4, ...tok(40) }),
      run({ jobId: 'T', step: 'review', costUsd: 2, model: 'opus', ...tok(20) }),
      run({ jobId: 'T', step: 'fix', costUsd: 1, durationMs: 1000, ...tok(10) }),
      run({ jobId: 'T', step: 'fix', costUsd: 0.8, durationMs: 2000, ...tok(10) }),
      run({ jobId: 'T', step: 'recheck', costUsd: 0.5, effort: 'medium', ...tok(5) }),
      run({ jobId: 'T', step: 'open-pr', costUsd: null }),
    ];
    const t = jobCostTable(runs);
    expect(t.rows.map((r) => `${r.kind}:${r.stage}`)).toEqual([
      'run:understand', 'run:build', 'run:review', 'run:fix', 'run:fix', 'subtotal:fix', 'run:recheck',
    ]);
    const sub = t.rows.find((r) => r.kind === 'subtotal');
    expect(sub).toMatchObject({ costUsd: 1.8, durationMs: 3000, runs: 2, tokensIn: 20 });
    const run_rows = t.rows.filter((r) => r.kind === 'run');
    expect(t.total.costUsd).toBeCloseTo(run_rows.reduce((n, r) => n + (r.costUsd ?? 0), 0), 10);
    expect(t.total.costUsd).toBeCloseTo(9.3, 10);
    expect(t.total.tokensIn).toBe(95);
    expect(t.incomplete).toBe(false);
  });

  it('shows a dash for a missing model or effort, and marks a total with a cost-less run incomplete, not 0', () => {
    nextId = 1;
    const t = jobCostTable([
      run({ jobId: 'T', step: 'build', costUsd: 2, model: null, effort: null }),
      run({ jobId: 'T', step: 'fix', costUsd: null, outcome: 'stopped', durationMs: null, endedAt: null }),
    ]);
    expect(t.rows[0]).toMatchObject({ model: null, effort: null });
    expect(t.rows[1]).toMatchObject({ costUsd: null, incomplete: true, durationMs: null });
    expect(t.total).toMatchObject({ costUsd: 2, incomplete: true });
    expect(t.incomplete).toBe(true);
    const text = jobCostText('T', jobCostView({ id: 'T', title: null, project: null, delivered: 'not-delivered', endedAt: null }, [run({ id: 1, jobId: 'T', step: 'build', costUsd: null, model: null, effort: null, outcome: 'stopped', durationMs: null, endedAt: null })]));
    expect(text).toContain('build | - | - | - / - / - | - | -');
    expect(text).toContain('incomplete');
    expect(text).toContain(API_EQUIVALENT);
  });
});

describe('the period summary', () => {
  it('gives each stage its share of tokens and of cost, summing to 100, as worked by hand (all time)', () => {
    const { runs } = fixture();
    const s = periodSummary(runs, 'all', NOW);
    expect(s.runs).toBe(15);
    expect(s.totalCostUsd).toBeCloseTo(19.25, 10);
    // Tokens: understand 100 + 40 (J3's has none), plan 60, build 400+100+100+200+100, review 200+100, fix 100, recheck 40, chat 20.
    expect(s.totalTokens).toBe(1560);
    const of = (stage: string) => s.stages.find((x) => x.stage === stage);
    expect(of('build')).toMatchObject({ runs: 5, tokens: 900, costUsd: 11 });
    expect(of('build')?.tokenShare).toBeCloseTo((900 / 1560) * 100, 8);
    expect(of('build')?.costShare).toBeCloseTo((11 / 19.25) * 100, 8);
    expect(of('understand')).toMatchObject({ tokens: 140, costUsd: 1.5 });
    expect(of('plan')?.costUsd).toBe(2);
    expect(of('chat')).toMatchObject({ runs: 1, costUsd: 0.25 });
    expect(s.stages.reduce((n, x) => n + (x.tokenShare ?? 0), 0)).toBeCloseTo(100, 8);
    expect(s.stages.reduce((n, x) => n + (x.costShare ?? 0), 0)).toBeCloseTo(100, 8);
    // Runs with no cost or tokens are left out of the totals, and counted.
    expect(s.noCostRuns).toBe(2);
    expect(s.noTokenRuns).toBe(2);
  });

  it("narrows to today, 7 days and 30 days by when the run started", () => {
    const { runs } = fixture();
    expect(periodSummary(runs, 'today', NOW).totalCostUsd).toBeCloseTo(4.75, 10);
    expect(periodSummary(runs, '7d', NOW).totalCostUsd).toBeCloseTo(19.25, 10);
    expect(periodSummary(runs, '30d', NOW).runs).toBe(15);
    const early = periodSummary(runs, '30d', new Date(2026, 11, 15, 13).getTime());
    expect(early.totalCostUsd).toBeCloseTo(10.5, 10);
  });

  it('gives the cost per day and per week, and a 30-day projection labelled an estimate', () => {
    const { runs } = fixture();
    const s = periodSummary(runs, 'all', NOW);
    expect(s.perDay.map((d) => d.costUsd)).toEqual([10.5, 4, 4.75]);
    expect(s.perDay.map((d) => d.day)).toEqual(['2026-12-15', '2026-12-16', '2026-12-17']);
    // 15 to 17 Dec 2026 is Tuesday to Thursday: one week, from Monday the 14th.
    expect(s.perWeek).toEqual([{ week: '2026-12-14', costUsd: 19.25 }]);
    // The first costed run is 2.25 days back, so 3 days: 19.25 / 3 a day, times 30.
    const p = projection(runs, NOW);
    expect(p).toMatchObject({ estimate: true, daysUsed: 3 });
    expect(p.dailyAverageUsd).toBeCloseTo(19.25 / 3, 10);
    expect(p.projected30Usd).toBeCloseTo(192.5, 8);
    expect(projection([], NOW)).toMatchObject({ projected30Usd: null });
  });

  it('uses the cost Claude reported and no price table: the source names no price', () => {
    const src = readFileSync(new URL('../../src/core/cost.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/per[ _]million|pricePer|PRICE_TABLE|inputPrice|\$\s*\d+(\.\d+)?\s*\/\s*M/i);
  });
});

describe('model and effort groups', () => {
  const many = (n: number, overrides: Partial<CostRun> = {}): CostRun[] =>
    Array.from({ length: n }, (_, i) => run({ jobId: `G${i}`, step: 'build', costUsd: 1 + i, durationMs: 1000 * (i + 1), ...tok(10), ...overrides }));

  it('gives runs, averages with their run counts, and the outcome rates for a group, as worked by hand', () => {
    const { runs } = fixture();
    const g = effortGroups(runs, 'all', NOW).find((x) => x.stage === 'build' && x.model === 'sonnet' && x.effort === 'high');
    // Builds: J1 4.00, J2 2.00 + 1.00, J3 3.00, J4 1.00: five runs; tokens 400, 100, 100, 200, 100.
    expect(g).toMatchObject({ runs: 5, costRuns: 5, tokenRuns: 5 });
    expect(g?.avgCostUsd).toBeCloseTo(11 / 5, 10);
    expect(g?.avgTokens).toBeCloseTo(900 / 5, 10);
    // A fix came after J1's and J4's build; J2's first build was run again.
    expect(g?.fixFollowed).toMatchObject({ count: 2, of: 5 });
    expect(g?.rerun).toMatchObject({ count: 1, of: 5 });
    expect(g?.failed).toMatchObject({ count: 0, of: 5 });
    const review = effortGroups(runs, 'all', NOW).find((x) => x.stage === 'review');
    expect(review?.findings).toMatchObject({ count: 1, of: 2 });
    expect(review?.fixFollowed).toBeNull();
  });

  it('says too few runs to tell under 10 runs, and gives its rates at 10', () => {
    const nine = effortGroups(many(TOO_FEW_RUNS - 1), 'all', NOW)[0];
    expect(nine).toMatchObject({ runs: 9, tooFew: true, note: 'too few runs to tell' });
    const ten = effortGroups(many(TOO_FEW_RUNS), 'all', NOW)[0];
    expect(ten).toMatchObject({ runs: 10, tooFew: false, note: null });
    expect(ten?.avgCostUsd).toBeCloseTo(5.5, 10);
    expect(ten?.failed.pct).toBe(0);
  });

  it('counts a failed run, and keeps medium and high effort in separate groups', () => {
    const runs = [...many(3), ...many(2, { effort: 'medium', outcome: 'failed' }).map((r, i) => ({ ...r, id: 100 + i, jobId: `M${i}` }))];
    const groups = effortGroups(runs, 'all', NOW);
    expect(groups.map((g) => `${g.effort}:${g.runs}`).sort()).toEqual(['high:3', 'medium:2']);
    expect(groups.find((g) => g.effort === 'medium')?.failed).toMatchObject({ count: 2, of: 2 });
  });
});

describe('the review comparison', () => {
  it('says there is nothing to compare when every review ran on one model, and lists no rows', () => {
    const { runs } = fixture();
    const c = reviewComparison(runs, 'all', NOW);
    expect(c.nothingToCompare).toBe('no Sonnet reviews to compare');
    expect(c.rows).toEqual([]);
    expect(c.byModel).toEqual([]);
    expect(reviewComparison([], 'all', NOW).nothingToCompare).toBe('no reviews to compare yet');
  });

  it('with reviews on two models, lists per job the review, the fix rounds and cost after it, send-back and build size', () => {
    const { runs } = fixture();
    const extra: CostRun[] = [
      run({ jobId: 'J6', step: 'build', costUsd: 2, ...tok(50) }),
      run({ jobId: 'J6', step: 'review', costUsd: 0.5, model: 'sonnet', ...tok(10) }),
      run({ jobId: 'J6', step: 'fix', costUsd: 0.4, ...tok(10) }),
      run({ jobId: 'J6', step: 'fix', costUsd: 0.3, ...tok(10) }),
    ];
    const c = reviewComparison([...runs, ...extra], 'all', NOW);
    expect(c.nothingToCompare).toBeNull();
    const j1 = c.rows.find((r) => r.jobId === 'J1');
    expect(j1).toMatchObject({ reviewModel: 'Opus', reviewUsd: 2, fixRounds: 1, fixUsd: 1, sentBack: false, buildTokens: 400 });
    expect(c.rows.find((r) => r.jobId === 'J2')).toMatchObject({ reviewModel: 'Opus', fixRounds: 0, fixUsd: 0, sentBack: true });
    const j6 = c.rows.find((r) => r.jobId === 'J6');
    expect(j6).toMatchObject({ reviewModel: 'Sonnet', reviewUsd: 0.5, fixRounds: 2, buildTokens: 200 });
    expect(j6?.fixUsd).toBeCloseTo(0.7, 10);
    expect(c.byModel.map((m) => `${m.model}:${m.jobs}`)).toEqual(['Opus:2', 'Sonnet:1']);
  });
});

describe('cost to delivered', () => {
  it('is the sum of all the job\'s runs, send-back re-runs included, and marks an unmerged job not delivered', () => {
    const { runs, jobs } = fixture();
    const d = costToDelivered(jobs, runs, NOW);
    const byId = Object.fromEntries(d.jobs.map((j) => [j.id, j]));
    expect(byId.J1).toMatchObject({ costUsd: 10.5, delivered: 'merged', incomplete: false, sendBacks: 0 });
    expect(byId.J2).toMatchObject({ costUsd: 4, delivered: 'merged', sendBacks: 1 });
    expect(byId.J3).toMatchObject({ costUsd: 3, delivered: 'not-delivered', incomplete: true });
    expect(byId.J4).toMatchObject({ costUsd: 1, delivered: 'not-delivered', incomplete: true });
    expect(byId.J5).toMatchObject({ costUsd: 0.5, delivered: 'answered' });
    expect(d.jobs.some((j) => j.id === 'chat')).toBe(false);
    expect(d.totalUsd).toBeCloseTo(19, 10);
    expect(d.undeliveredUsd).toBeCloseTo(4, 10);
    expect(d.deliveredUsd).toBeCloseTo(14.5, 10);
    expect(d.answeredUsd).toBeCloseTo(0.5, 10);
    expect(d.undeliveredShare).toBeCloseTo((4 / 19) * 100, 8);
    expect(d.incomplete).toBe(true);
  });

  it('averages and takes the median by project and by period, from complete jobs only', () => {
    const { runs, jobs } = fixture();
    const d = costToDelivered(jobs, runs, NOW);
    expect(d.byProject).toEqual([{ project: 'P', stat: { n: 2, average: 7.25, median: 7.25, excluded: 0 } }]);
    expect(d.byPeriod.all).toMatchObject({ n: 2, average: 7.25, median: 7.25 });
    expect(d.byPeriod['7d']).toMatchObject({ n: 2 });
    expect(d.byPeriod.today).toMatchObject({ n: 0, average: null });
    // Only J2 ended within a day of the first period's end.
    const later = costToDelivered(jobs, runs, new Date(2026, 11, 16, 20).getTime());
    expect(later.byPeriod.today).toMatchObject({ n: 1, average: 4, median: 4 });
    // An odd count: the middle one.
    const three = [...jobs, { id: 'J7', title: null, project: 'P', delivered: 'merged' as const, endedAt: at(17, 15) }];
    const r7 = [...runs, run({ jobId: 'J7', step: 'build', costUsd: 5 })];
    expect(costToDelivered(three, r7, NOW).byProject[0]?.stat).toMatchObject({ n: 3, median: 5, average: 19.5 / 3 });
  });

  it('has no share with no spend', () => {
    expect(costToDelivered([], [], NOW)).toMatchObject({ totalUsd: 0, undeliveredShare: null });
  });
});

describe('rework as a percentage of build cost', () => {
  it('is (fix runs + build re-runs + reviews after a fix) / the first build, as worked by hand', () => {
    const { runs } = fixture();
    // J1: fix 1.00 + recheck 0.50 over a first build of 4.00. The review came before the fix: not counted.
    expect(reworkOf('J1', runs)).toMatchObject({ percent: 37.5, fixRuns: 1, buildReruns: 0, reviewsAfterFix: 1, reworkUsd: 1.5, firstBuildUsd: 4 });
    // J2: the build run again after a send-back, 1.00 over 2.00.
    expect(reworkOf('J2', runs)).toMatchObject({ percent: 50, fixRuns: 0, buildReruns: 1, reviewsAfterFix: 0 });
  });

  it('gives a job with no fix and no send-back 0', () => {
    const { runs } = fixture();
    expect(reworkOf('J3', runs)).toMatchObject({ percent: 0, incomplete: false, reworkUsd: 0 });
  });

  it('gives no figure, marked incomplete, when a counted run has no cost; and none with no build', () => {
    const { runs } = fixture();
    expect(reworkOf('J4', runs)).toMatchObject({ percent: null, incomplete: true });
    expect(reworkOf('J5', runs)).toMatchObject({ percent: null, incomplete: false, why: 'no build run' });
  });

  it('counts a resume after a stop as no send-back, but a build after a finished one is', () => {
    nextId = 1;
    const stopped = [
      run({ jobId: 'R', step: 'build', outcome: 'stopped', costUsd: 1, sessionId: 'S' }),
      run({ jobId: 'R', step: 'build', costUsd: 3, sessionId: 'S' }),
    ];
    expect(reworkOf('R', stopped)).toMatchObject({ buildReruns: 0, percent: 0 });
  });

  it('takes the median and average across jobs, by build model and effort and by review model', () => {
    const { runs } = fixture();
    const s = reworkSummary(runs);
    // J1 37.5, J2 50, J3 0 have a figure; J4 (incomplete) and J5 (no build) don't.
    expect(s.overall).toMatchObject({ n: 3, median: 37.5, excluded: 2 });
    expect(s.overall.average).toBeCloseTo(87.5 / 3, 10);
    expect(s.byBuild).toEqual([{ key: 'sonnet, high', stat: { n: 3, average: 87.5 / 3, median: 37.5, excluded: 1 } }]);
    expect(s.byReview).toEqual([{ key: 'opus', stat: { n: 2, average: 43.75, median: 43.75, excluded: 0 } }]);
  });
});

describe('the view, the text and the export', () => {
  it('puts API-equivalent in every text output, and the four answers, cost to delivered and rework in `ctl cost`', () => {
    const { runs, jobs } = fixture();
    const text = costText(costView(jobs, runs, 'all', NOW));
    expect(text).toContain(API_EQUIVALENT);
    for (const h of ['1. Which stages consume most', '2. High vs medium effort', '3. Do Opus reviews pay', '4. On API pricing', 'Cost to delivered', 'Rework:']) {
      expect(text).toContain(h);
    }
    expect(text).toContain('no Sonnet reviews to compare');
    expect(text).toContain('too few runs to tell');
    expect(text).toContain('projected 30 days (estimate): $192.50');
    expect(text).toContain(REWORK_DEFINITION);
    expect(text).toContain('cannot convert it to tokens');
    expect(text).toContain('21%');
  });

  it("gives a job's table, cost to delivered and rework as text", () => {
    const { runs, jobs } = fixture();
    const text = jobCostText('J3', jobCostView(jobs[2] as CostJob, runs));
    expect(text).toContain('not delivered (cost so far)');
    expect(text).toContain('incomplete');
    expect(text).toContain(API_EQUIVALENT);
    expect(jobCostText('J1', jobCostView(jobs[0] as CostJob, runs))).toContain('Rework: 38%');
  });

  it('exports one plain line per run under a header, with an empty cell for a missing figure', () => {
    const { runs, jobs } = fixture();
    const lines = costCsv(runs, jobs).split('\n');
    expect(lines[0]).toBe(
      'run_id,job_id,project,stage,model,effort,started_at,ended_at,outcome,duration_ms,num_turns,input_tokens,output_tokens,cache_creation_tokens,cache_read_tokens,api_equivalent_cost_usd,model_costs_usd',
    );
    expect(lines).toHaveLength(1 + runs.length);
    const plan = (lines[2] ?? '').split(',');
    expect(plan.slice(0, 6)).toEqual(['2', 'J1', 'P', 'plan', 'opus', 'high']);
    expect(plan[15]).toBe('2');
    const stopped = (lines[10] ?? '').split(',');
    expect(stopped.slice(0, 4)).toEqual(['10', 'J3', '', 'understand']);
    expect(stopped.slice(11, 16)).toEqual(['', '', '', '', '']);
  });
});

describe('what the new code does not do', () => {
  it('adds no setting and never starts claude to get a figure', () => {
    const read = (p: string): string => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
    for (const file of ['src/core/cost.ts', 'src/app/renderer/CostScreen.tsx']) {
      expect(read(file)).not.toMatch(/startClaude|claude -p|spawn\(|checkModel|settings\.json|models\.json/);
    }
    const control = read('src/control.ts');
    const cost = control.slice(control.indexOf("case 'cost'"), control.indexOf("case 'approve'"));
    expect(cost).not.toMatch(/startClaude|spawn|runner\./);
  });

  it('has a docs page that names each number and says it is an API-equivalent estimate on a seat', () => {
    const docs = readFileSync(new URL('../../docs/cost-telemetry.md', import.meta.url), 'utf8');
    expect(docs).toMatch(/API-equivalent estimate/);
    expect(docs).toMatch(/seat/);
    for (const word of ['usage', 'modelUsage', 'total_cost_usd', 'Cost to delivered', 'Rework', 'too few runs to tell', 'cannot convert it to tokens', 'ctl cost']) {
      expect(docs).toContain(word);
    }
  });
});
