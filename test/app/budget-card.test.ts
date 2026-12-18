// The budget card in the window (checks 13, 14 and 15): which limit, what was spent, what is done so far, and Continue
// with its stated raise or Stop. Plus the read-only budget lines on a repo and a project.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type BudgetWait, type Job, createJob } from '../../src/core/job.js';
import { budgetWords } from '../../src/core/budget.js';

const AT = '2026-12-17T10:00:00.000Z';
const job = (): Job => ({ ...createJob({ id: 'job-9', request: 'Add a greeting', kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, AT), stage: 'building', step: 'build' });
const panel = (w: BudgetWait): string => renderToStaticMarkup(createElement(WaitPanel, { job: job(), item: w, repos: [] }));
const wait = (over: Partial<BudgetWait> = {}): BudgetWait => ({
  kind: 'budget',
  limit: 'cost',
  spent: 4.1,
  max: 4,
  raiseBy: 2,
  handoff: 'Steps run so far: understand, build.\nSummary: adds greet.txt.',
  held: { step: 'review', session: { mode: 'new' }, message: null, answering: false },
  ...over,
});

describe('the budget card', () => {
  it('names the limit and what was spent, shows the handoff, and offers Continue with its raise, and Stop', () => {
    const html = panel(wait());
    expect(html).toContain('Job cost $4.10 reached its limit of $4.00');
    expect(html).toContain('has not started, and nothing is lost');
    expect(html).toContain('API-equivalent');
    expect(html).toContain('Done so far');
    expect(html).toContain('adds greet.txt');
    expect(html).toContain('>Continue (+$2.00)</button>');
    expect(html).toContain('>Stop</button>');
    expect(html).toContain('raises this limit by $2.00');
    expect(html).toContain('review starts as it would have');
  });

  it('says a held resume resumes its own session, and words each limit in its own unit', () => {
    expect(panel(wait({ held: { step: 'fix', session: { mode: 'resume', sessionId: 'S1' }, message: null, answering: false } }))).toContain('fix resumes its own session');
    const retries = panel(wait({ limit: 'retries', spent: 3, max: 3, raiseBy: 2 }));
    expect(retries).toContain('Fix and recheck rounds (3) reached their limit of 3');
    expect(retries).not.toContain('API-equivalent');
    const minutes = panel(wait({ limit: 'runMinutes', spent: 95, max: 90, raiseBy: 30 }));
    expect(minutes).toContain('Running time (95 min) reached its limit of 90 min');
    const step = panel(wait({ limit: 'stepCost', spent: 1.6, max: 1.5, raiseBy: 1 }));
    expect(step).toContain('Cost of one step ($1.60) reached its limit of $1.50');
  });

  it("words a budget as the window shows it for a project or repo", () => {
    const words = budgetWords({ cost: 8, retries: 4, runMinutes: 90, stepCost: 2, raiseBy: { cost: 4 } });
    expect(words).toContain('$8.00');
    expect(words).toContain('4');
    expect(words).toContain('90');
  });
});
