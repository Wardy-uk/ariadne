// What the risk tier shows: a badge on the job card with why, one line on the job screen (the file that made it normal), the
// plan card's expectation, and the "Review (low risk)" row in Options. The tier is a display and a model row: no card or
// button depends on it.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { boardOf, modelTagOf, planCardLines, riskViewOf, waitItems } from '../../src/app/board.js';
import { optionsRowsOf, settingsOfRows } from '../../src/app/options.js';
import { type Job, createJob } from '../../src/core/job.js';
import { MODEL_DEFAULTS, MODEL_STEPS, parseModelSettings } from '../../src/core/models.js';
import type { RiskRecord } from '../../src/core/risk.js';

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const AT = '2026-12-22T09:00:00.000Z';
const record = (over: Partial<RiskRecord>): RiskRecord => ({ proposed: null, decided: null, measures: { findings: 0, fixRounds: 0, sendBacks: 0, reopened: 0 }, ...over });
const job = (patch: Partial<Job> = {}, over: Partial<Parameters<typeof createJob>[0]> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Fix the README', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, AT),
  ...patch,
});
const low = record({ decided: { tier: 'low', why: 'every changed file (2) is a low-risk path', file: null, after: 'build', at: AT } });
const normal = record({
  proposed: { tier: 'low', why: 'docs only' },
  decided: { tier: 'normal', why: 'src/a.ts is not a low-risk path', file: 'src/a.ts', after: 'build', at: AT },
});
const cardOf = (j: Job) => boardOf([j], NOW).columns.flatMap((c) => c.cards)[0];

describe('the job card', () => {
  it('carries the tier and its why once decided: Low risk, or Normal risk with the file', () => {
    expect(cardOf(job({ stage: 'review', risk: low }))?.risk).toMatchObject({ tier: 'low', text: 'Low risk' });
    expect(cardOf(job({ stage: 'review', risk: low }))?.risk?.title).toContain('every changed file (2) is a low-risk path');
    const n = cardOf(job({ stage: 'review', risk: normal }))?.risk;
    expect(n).toMatchObject({ tier: 'normal', text: 'Normal risk' });
    expect(n?.title).toContain('src/a.ts is not a low-risk path');
  });

  it('has none before a tier is decided, even when the plan has proposed one', () => {
    expect(cardOf(job({ stage: 'plan' }))).not.toHaveProperty('risk');
    expect(cardOf(job({ stage: 'plan', risk: record({ proposed: { tier: 'low', why: 'docs' } }) }))).not.toHaveProperty('risk');
  });

  it('a Hard job’s card says normal, even if it was low before it was marked hard', () => {
    expect(cardOf(job({ stage: 'review', risk: low, hard: true }))?.risk).toMatchObject({ tier: 'normal' });
  });

  it('the card renders the badge from its view (the window draws only what boardOf gives)', () => {
    const board = readFileSync('src/app/renderer/Board.tsx', 'utf8');
    expect(board).toContain('risk={k.risk');
    expect(readFileSync('src/app/renderer/ModelTagLine.tsx', 'utf8')).toContain('title={risk.title}');
  });

  it('a card with a risk and no wait has the same waits and state as one without: the tier raises no card', () => {
    const plain = job({ stage: 'review', step: 'review', running: true });
    const tiered = { ...plain, risk: low };
    expect(waitItems(tiered)).toEqual(waitItems(plain));
    expect({ ...cardOf(tiered), risk: undefined }).toEqual({ ...cardOf(plain), risk: undefined });
  });
});

describe('the job screen’s line', () => {
  it('says low, with why, and that the review still runs and Merge is Nick’s', () => {
    const v = riskViewOf(job({ risk: low }));
    expect(v?.tier).toBe('low');
    expect(v?.line).toMatch(/^Low risk: every changed file \(2\) is a low-risk path/);
    expect(v?.line).toContain('still runs');
    expect(v?.line).toContain('Merge is yours');
  });

  it('says which file made a job normal, and that the plan expected low', () => {
    const v = riskViewOf(job({ risk: normal }));
    expect(v?.tier).toBe('normal');
    expect(v?.line).toContain('src/a.ts is not a low-risk path');
    expect(v?.line).toContain('The plan expected low');
  });

  it('before the build it shows only what the plan expects, and says the files decide', () => {
    const v = riskViewOf(job({ risk: record({ proposed: { tier: 'normal', why: 'touches the runner' } }) }));
    expect(v?.tier).toBeNull();
    expect(v?.line).toBe('Expected risk: normal, touches the runner. ARIADNE decides from the changed files after the build, not from this.');
  });

  it('shows nothing for a job with no tier and no proposal', () => {
    expect(riskViewOf(job())).toBeNull();
    expect(riskViewOf(job({ risk: record({}) }))).toBeNull();
  });
});

describe('the plan card', () => {
  it('lists the proposed tier with the rest of the plan’s lines', () => {
    const lines = planCardLines(job({ stage: 'plan', risk: record({ proposed: { tier: 'low', why: 'only the README' } }) }));
    expect(lines).toContain('Expected risk: low, only the README. ARIADNE decides from the changed files after the build, not from this.');
  });
});

describe('Options', () => {
  it('has a "Review (low risk)" row, after the lean one, defaulting to Sonnet, medium', () => {
    const rows = optionsRowsOf(null);
    expect(rows.map((r) => r.step)).toEqual([...MODEL_STEPS]);
    expect(rows.find((r) => r.step === 'review-low-risk')).toEqual({ step: 'review-low-risk', name: 'Review (low risk)', model: 'sonnet', effort: 'medium', changed: false });
  });

  it('shows the row as changed once saved differently, and the saved row is what a low job’s review runs on', () => {
    const saved = parseModelSettings(settingsOfRows(optionsRowsOf({ ...MODEL_DEFAULTS, 'review-low-risk': { model: 'haiku', effort: 'low' } }))) as typeof MODEL_DEFAULTS;
    expect(optionsRowsOf(saved).find((r) => r.step === 'review-low-risk')).toMatchObject({ model: 'haiku', effort: 'low', changed: true });
    const tag = modelTagOf(job({ stage: 'review', step: 'review', running: true, risk: low }), null, saved);
    expect(tag?.text).toBe('review · haiku, low');
  });

  it('a running low-risk review shows the low-risk row’s model on the card, a normal one Opus', () => {
    const running = { stage: 'review' as const, step: 'review' as const, running: true };
    expect(modelTagOf(job({ ...running, risk: low }), null, MODEL_DEFAULTS)?.text).toBe('review · Sonnet, medium');
    expect(modelTagOf(job({ ...running, risk: normal }), null, MODEL_DEFAULTS)?.text).toBe('review · Opus, high');
  });
});
