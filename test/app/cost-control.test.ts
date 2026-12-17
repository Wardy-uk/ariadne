// `ctl cost` (a read only) and the Cost screen / job Cost section: every text says API-equivalent.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { type CostJob, REWORK_DEFINITION, costView } from '../../src/core/cost.js';
import { type Job, createJob } from '../../src/core/job.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import type { WorkLoopApi } from '../../src/app/api.js';
import { usageOf } from '../../src/app/banner.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { CostScreen, JobCost } from '../../src/app/renderer/CostScreen.js';

let store: Store;
const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

function seed(): Job {
  const job = { ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, ago(2)), stage: 'done' as const, stageSince: ago(1) };
  store.saveJob(job);
  const add = (step: 'understand' | 'build' | 'review' | 'fix', cost: number, model: string, tokens: number | null) => {
    const id = store.startRun('job-1', step, `S-${step}`, ago(1.5));
    store.setRunModel(id, model, 'high');
    store.endRun(id, ago(1.4), 'finished', {
      durationMs: 60_000,
      numTurns: 3,
      costUsd: cost,
      ...(tokens === null ? {} : { usage: { input: tokens, output: tokens, cacheCreation: tokens, cacheRead: tokens } }),
    });
  };
  add('understand', 1, 'sonnet', 10);
  add('build', 4, 'sonnet', 100);
  add('review', 2, 'opus', 50);
  add('fix', 1, 'sonnet', null);
  return job;
}

beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

describe('ctl cost', () => {
  it("prints a job's table, the summaries and a plain CSV, all API-equivalent, and writes nothing", async () => {
    seed();
    const runs = store.allRuns();
    const jobsBefore = JSON.stringify(store.allJobs());
    const run = control({} as Runner, store, () => {});

    const job = await run('cost job-1');
    expect(job).toContain('API-equivalent');
    expect(job).toContain('Stage | Model | Effort | Tokens in / out / cache | API-equivalent cost | Duration');
    expect(job).toMatch(/understand \| sonnet \| high \| 10 \/ 10 \/ 20 \| \$1\.00 \| 1 min/);
    expect(job).toMatch(/fix \| sonnet \| high \| - \/ - \/ - \| \$1\.00/);
    expect(job).toContain('Total | - | - |');
    expect(job).toContain('Cost to delivered (API-equivalent): $8.00');
    expect(job).toContain('Rework: 25%');

    const summary = await run('cost --period 7d');
    expect(summary).toContain('API-equivalent');
    expect(summary).toContain('Cost, 7 days');
    expect(summary).toContain('1. Which stages consume most');
    expect(summary).toContain('no Sonnet reviews to compare');
    expect(summary).toContain('projected 30 days (estimate)');
    expect(await run('cost --period today')).toContain('no runs in this period');
    expect(await run('cost')).toContain('Cost, 7 days');
    expect(await run('cost --period fortnight')).toMatch(/^usage: cost/);
    expect(await run('cost nope')).toBe('no job nope');

    const csv = (await run('cost --csv')).split('\n');
    expect(csv[0]).toMatch(/^run_id,job_id,project,stage,model,effort,/);
    expect(csv[0]).toContain('api_equivalent_cost_usd');
    expect(csv).toHaveLength(5);
    expect((await run('cost job-1 --csv')).split('\n')).toHaveLength(5);

    // A read: nothing in the store changed.
    expect(store.allRuns()).toEqual(runs);
    expect(JSON.stringify(store.allJobs())).toBe(jobsBefore);
  });
});

const api = {} as WorkLoopApi;
const html = (el: ReturnType<typeof createElement>): string => renderToStaticMarkup(createElement(ApiProvider, { api }, el));

describe('the Cost screen and the job screen', () => {
  it('shows the four answers, cost to delivered and rework with its definition, the usage windows and API-equivalent', () => {
    const job = seed();
    const jobs: CostJob[] = [{ id: 'job-1', title: null, project: 'P', delivered: 'merged', endedAt: ago(1) }];
    const view = costView(jobs, store.allRuns(), '7d', Date.now());
    const usage = usageOf({ at: new Date().toISOString(), windows: [{ key: 'five_hour', utilization: 0.4, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, { key: 'seven_day', utilization: 0.1, resetsAt: Math.floor(Date.now() / 1000) + 86400 }] } as never, Date.now());
    const out = html(createElement(CostScreen, { usage, initial: view }));
    for (const h of ['Where the spend goes', 'High vs medium effort', 'Do Opus reviews pay?', 'On API pricing', 'Cost to delivered', 'Rework']) expect(out).toContain(h);
    expect(out).toContain('API-equivalent');
    expect(out).toContain('too few runs to tell');
    expect(out).toContain('no Sonnet reviews to compare');
    expect(out).toContain('Session 40%');
    expect(out).toContain('cannot convert it to tokens');
    expect(out).toContain('Projected 30 days (estimate)');
    expect(out).toContain('no prices are built in');
    expect(out.replace(/&gt;/g, '>').replace(/&amp;/g, '&')).toContain(REWORK_DEFINITION.replace('÷', '÷'));
    expect(job.id).toBe('job-1');
  });

  it("shows the job's table with a dash for what an old run lacks, and the words API-equivalent", () => {
    const job = seed();
    const out = html(createElement(JobCost, { job, runs: store.runsFor('job-1') }));
    expect(out).toContain('API-equivalent');
    for (const h of ['Stage', 'Model', 'Effort', 'Tokens in / out / cache', 'API-equivalent cost', 'Duration', 'Total']) expect(out).toContain(h);
    // The fix run has no tokens: dashes, not zeros.
    expect(out).toContain('- / - / -');
    expect(out).toContain('Cost to delivered');
    expect(out).toContain('delivered');
  });
});
