import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import {
  EFFORTS,
  MODEL_DEFAULTS,
  MODEL_STEPS,
  type ModelSettings,
  isOpus,
  modelFor,
  modelLine,
  parseModelSettings,
  retryOnOpusOffered,
} from '../../src/core/models.js';

const AT = '2026-12-13T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'j', request: 'Add a greeting', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, AT),
  ...over,
});

/** Nick's table, as the request gives it. */
const TABLE: Record<string, [string, string]> = {
  understand: ['sonnet', 'medium'],
  plan: ['opus', 'high'],
  build: ['sonnet', 'high'],
  review: ['opus', 'high'],
  fix: ['sonnet', 'high'],
  recheck: ['sonnet', 'medium'],
  update: ['sonnet', 'medium'],
  'plan-phase': ['sonnet', 'medium'],
  // The window's chat: a step of its own, never run by a job (done-when 10).
  chat: ['sonnet', 'medium'],
  // A lean job's review (D58).
  'review-lean': ['sonnet', 'medium'],
  // A low-risk job's review (src/core/risk.ts): the same review, on the cheaper row.
  'review-low-risk': ['sonnet', 'medium'],
};

describe('the defaults (check 1)', () => {
  it('with no saved settings, each step resolves to the table exactly', () => {
    expect([...MODEL_STEPS].sort()).toEqual(Object.keys(TABLE).sort());
    for (const step of MODEL_STEPS) {
      const m = modelFor(step, job(), MODEL_DEFAULTS);
      expect([m.model, m.effort], step).toEqual(TABLE[step]);
    }
  });

  it('are names `claude --model` takes as aliases, with no 1M context, and efforts `claude --effort` lists', () => {
    for (const step of MODEL_STEPS) {
      expect(['sonnet', 'opus']).toContain(MODEL_DEFAULTS[step].model);
      expect(MODEL_DEFAULTS[step].model).not.toMatch(/\[1m\]/i);
    }
    // As `claude --help` lists them (2.1.341).
    expect(EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('saved settings (check 3)', () => {
  it('one step changed changes only that step; a step left out keeps its default', () => {
    const settings = parseModelSettings({ review: { model: 'sonnet', effort: 'low' } }) as ModelSettings;
    expect(typeof settings).toBe('object');
    for (const step of MODEL_STEPS) {
      const m = modelFor(step, job(), settings);
      expect([m.model, m.effort], step).toEqual(step === 'review' ? ['sonnet', 'low'] : TABLE[step]);
    }
  });

  it('refuses a step that is not one, a blank or flag-like model, or an effort claude does not take', () => {
    expect(parseModelSettings({ deploy: { model: 'sonnet', effort: 'low' } })).toContain('deploy');
    expect(parseModelSettings({ build: { model: ' ', effort: 'low' } })).toContain('blank');
    expect(parseModelSettings({ build: { model: '--dangerously-skip-permissions', effort: 'low' } })).toContain("isn't a model name");
    expect(parseModelSettings({ build: { model: 'sonnet', effort: 'ultra' } })).toContain('effort');
    expect(parseModelSettings([])).toContain('object');
    // A full name, or the 1M variant typed on purpose, is a name claude may take: Save asks claude.
    expect(parseModelSettings({ build: { model: 'claude-sonnet-5-5', effort: 'max' } })).toMatchObject({ build: { model: 'claude-sonnet-5-5', effort: 'max' } });
    expect(parseModelSettings({ plan: { model: 'opus[1m]', effort: 'high' } })).toMatchObject({ plan: { model: 'opus[1m]' } });
  });
});

describe('a hard job (check 9)', () => {
  const cheap = parseModelSettings({ build: { model: 'sonnet', effort: 'low' }, fix: { model: 'sonnet', effort: 'low' }, review: { model: 'sonnet', effort: 'medium' } }) as ModelSettings;

  it('runs build and fix on Opus, high, whatever the settings say; other steps as the settings', () => {
    const hard = job({ hard: true });
    expect(modelFor('build', hard, cheap)).toEqual({ model: 'opus', effort: 'high' });
    expect(modelFor('fix', hard, cheap)).toEqual({ model: 'opus', effort: 'high' });
    expect(modelFor('review', hard, cheap)).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(modelFor('understand', hard, cheap)).toEqual(MODEL_DEFAULTS.understand);
  });

  it('a job not hard, and one saved before the field, run build and fix as the settings say', () => {
    expect(modelFor('build', job(), cheap)).toEqual({ model: 'sonnet', effort: 'low' });
    const { hard: _h, opusSteps: _o, ...old } = job();
    expect(modelFor('fix', old as Job, cheap)).toEqual({ model: 'sonnet', effort: 'low' });
  });

  it('a step retried on Opus runs on Opus, high, on that job only', () => {
    expect(modelFor('review', job({ opusSteps: ['review'] }), cheap)).toEqual({ model: 'opus', effort: 'high' });
    expect(modelFor('build', job({ opusSteps: ['review'] }), cheap)).toEqual({ model: 'sonnet', effort: 'low' });
  });
});

describe('Retry on Opus (check 12)', () => {
  const stopped = (over: Partial<Job>): Job => job({ stage: 'building', step: 'build', running: false, stopped: { reason: 'build failed: x' }, ...over });

  it('is offered after two failures of the stopped step on a model other than Opus', () => {
    expect(retryOnOpusOffered(stopped({ stepFailures: [{ step: 'build', model: 'sonnet' }, { step: 'build', model: 'sonnet' }] }))).toBe(true);
  });

  it('is not offered after one failure, after failures on Opus, or for another step', () => {
    expect(retryOnOpusOffered(stopped({ stepFailures: [{ step: 'build', model: 'sonnet' }] }))).toBe(false);
    expect(retryOnOpusOffered(stopped({ stepFailures: [{ step: 'build', model: 'opus' }, { step: 'build', model: 'claude-opus-5-5' }] }))).toBe(false);
    expect(retryOnOpusOffered(stopped({ stepFailures: [{ step: 'understand', model: 'sonnet' }, { step: 'understand', model: 'sonnet' }] }))).toBe(false);
  });

  it('is not offered while running, once it is on Opus already, or on a hard job', () => {
    const twice = { stepFailures: [{ step: 'build' as const, model: 'sonnet' }, { step: 'build' as const, model: 'sonnet' }] };
    expect(retryOnOpusOffered(stopped({ ...twice, running: true }))).toBe(false);
    expect(retryOnOpusOffered(stopped({ ...twice, opusSteps: ['build'] }))).toBe(false);
    expect(retryOnOpusOffered(stopped({ ...twice, hard: true }))).toBe(false);
    expect(retryOnOpusOffered(stopped({ ...twice, stopped: null }))).toBe(false);
  });

  it('knows Opus by alias or full name', () => {
    expect(isOpus('opus')).toBe(true);
    expect(isOpus('claude-opus-5-5')).toBe(true);
    expect(isOpus('sonnet')).toBe(false);
  });
});

describe('modelLine', () => {
  it('says "sonnet, high", the model alone, or nothing', () => {
    expect(modelLine({ model: 'sonnet', effort: 'high' })).toBe('sonnet, high');
    expect(modelLine({ model: 'sonnet', effort: null })).toBe('sonnet');
    expect(modelLine({ model: null, effort: 'high' })).toBeNull();
  });
});
