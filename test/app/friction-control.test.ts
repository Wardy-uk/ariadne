// `ctl friction` (a read only) and the Cost screen's scorecard section (17 Dec 2026). Known numbers throughout.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { FrictionSection } from '../../src/app/renderer/CostScreen.js';
import { control } from '../../src/control.js';
import { frictionView } from '../../src/core/friction.js';
import { createJob } from '../../src/core/job.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

let store: Store;
const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

/** One job: build ran, three identical `npm run build` cards approved unchanged, one denied, then two safety checks. */
function seed(): void {
  store.saveJob({ ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: 'C:/work/neuro', baseBranch: 'main' }, ago(2)), stage: 'done', stageSince: ago(1) });
  const run = store.startRun('job-1', 'build', 'S-build', ago(1.5));
  store.endRun(run, ago(1.4), 'finished', { durationMs: 60_000, numTurns: 3, costUsd: 4 });
  const wait = [10_000, 20_000, 30_000, 40_000];
  wait.forEach((ms, i) => {
    const asked = new Date(Date.now() - DAY).toISOString();
    store.approvalAsked({ id: `a${i}`, jobId: 'job-1', step: 'build', tool: 'Bash', summary: 'Bash: npm run build 2>&1 | tail -5', askedAt: asked });
    store.approvalAnswered(`a${i}`, new Date(new Date(asked).getTime() + ms).toISOString(), i === 3 ? 'denied' : 'allowed');
  });
  const check = (savedCard: boolean, costUsd: number) =>
    store.recordSafetyCheck({
      jobId: 'job-1', step: 'build', at: ago(1.45), actionClass: 'npm run', verdict: savedCard ? 'allow-local' : 'card', savedCard,
      inputTokens: 100, outputTokens: 20, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd, modelUsage: null,
    });
  check(true, 0.004);
  check(false, 0.004);
}

describe('ctl friction', () => {
  it('prints the scorecard, a job, and a plain CSV, and writes nothing', async () => {
    seed();
    const before = JSON.stringify([store.allJobs(), store.allApprovals(), store.safetyChecks(), store.allRuns()]);
    const run = control({} as Runner, store, () => {});

    const all = await run('friction --period 7d');
    expect(all).toContain('Guardrail friction');
    expect(all).toContain('Tool approval');
    // 3 of the 4 answered cards were yes with no change.
    expect(all).toContain('75%');
    expect(all).toContain('3 of 4 answered');
    // Three unchanged approvals of one normalised command: avoidable, with a suggestion that is only a suggestion.
    expect(all).toMatch(/3 x Bash in neuro: /);
    expect(all).toContain('not applied');
    expect(all).toContain('2 checks');
    expect(all).toContain('1 saved a card');
    expect(await run('friction job-1')).toContain('job-1');
    expect(await run('friction')).toContain('Guardrail friction');
    expect(await run('friction nope')).toBe('no job nope');
    expect(await run('friction --period fortnight')).toMatch(/^usage: friction/);
    expect(await run('friction --period today')).toContain('Guardrail friction');

    const csv = (await run('friction --csv')).split('\n');
    expect(csv[0]).toMatch(/^job_id,project,tool_approval_cards,/);
    expect(csv).toHaveLength(2);
    expect(csv[1]).toMatch(/^job-1,/);
    expect(csv[1]).toContain('not recorded');

    expect(JSON.stringify([store.allJobs(), store.allApprovals(), store.safetyChecks(), store.allRuns()])).toBe(before);
  });
});

describe("the Cost screen's scorecard", () => {
  const html = (el: ReturnType<typeof createElement>): string => renderToStaticMarkup(createElement(ApiProvider, { api: {} as WorkLoopApi }, el));

  it('shows the kinds, the unchanged-yes share, the avoidable cards with their suggestion, and the safety check cost with its estimate labelled', () => {
    seed();
    const view = frictionView({ jobs: store.allJobs(), approvals: store.allApprovals(), runs: store.allRuns(), checks: store.safetyChecks() }, '7d', Date.now(), null);
    const out = html(createElement(FrictionSection, { f: view }));
    expect(out).toContain('Guardrail friction');
    expect(out).toContain('Tool approval');
    expect(out).toContain('not recorded');
    expect(out).toContain('75%');
    expect(out).toContain('Cards that could be a rule');
    expect(out).toContain('(not applied)');
    expect(out).toContain('safety check');
    expect(out).toContain('estimate');
    expect(out).toContain('API-equivalent');
  });
});
