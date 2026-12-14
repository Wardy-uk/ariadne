// The one "too big for ARIADNE?" card (a hand-off is a question, not an end): the same panel at understand, plan and
// build or fix, with the why, what is done, Hand off to proper dev and Carry on, and no model choice.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type Job, type SizeLimitWait, createJob } from '../../src/core/job.js';

const AT = '2026-12-14T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-7', request: 'Add a greeting', kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, AT), ...over });
const panel = (j: Job, wait: SizeLimitWait): string => renderToStaticMarkup(createElement(WaitPanel, { job: j, item: wait, repos: [] }));

const understand: SizeLimitWait = { kind: 'size-limit', after: 'understand', breaches: [], reason: { summary: 'A new billing module', limit: 'more than one repo' } };
const build: SizeLimitWait = { kind: 'size-limit', after: 'build', breaches: [{ limit: 'files', measure: 18, max: 5, paths: [] }] };
const plan: SizeLimitWait = { kind: 'size-limit', after: 'plan', estimated: true, breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] };

describe('the size card in the window (check 9)', () => {
  it('shows the why, what is done, and the two buttons, at understand', () => {
    const html = panel(job({ stage: 'understanding', step: 'understand' }), understand);
    expect(html).toContain('Too big for ARIADNE?');
    expect(html).toContain('The agent judged it too big: more than one repo');
    expect(html).toContain('Understand ran: its notes are in handoff.md');
    expect(html).toContain('>Hand off to proper dev</button>');
    expect(html).toContain('>Carry on</button>');
  });

  it('shows the limit and the measure at plan time and at the tripwire, with the branch once there is work', () => {
    const atPlan = panel(job({ stage: 'plan', step: 'plan', visibleChange: true }), plan);
    expect(atPlan).toContain('7 files (limit 5)');
    expect(atPlan).toContain('The plan is written (plan.md)');
    const atBuild = panel(job({ stage: 'building', step: 'build', visibleChange: true }), build);
    expect(atBuild).toContain('18 files (limit 5)');
    expect(atBuild).toContain('The work is on work-loop/job-7');
    expect(atBuild).toContain('>Hand off to proper dev</button>');
    expect(atBuild).toContain('>Carry on</button>');
  });

  it('says what each button does, and offers no model choice', () => {
    for (const [j, w] of [
      [job({ step: 'understand' }), understand],
      [job({ step: 'plan' }), plan],
      [job({ step: 'build' }), build],
    ] as const) {
      const html = panel(j, w);
      expect(html).toContain('handoff.md is kept and the job ends as handed off');
      expect(html).toContain('on the same model and effort');
      expect(html).toContain('Your choice is recorded on the job');
      expect(html).not.toMatch(/opus|sonnet|<select/i);
    }
  });
});
