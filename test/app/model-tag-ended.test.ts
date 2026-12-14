// A job that has already run its steps, but on runs saved before D23 (no model recorded), must not claim a "next" step
// it will never run: a merged job in Done, or one sitting at its open PR, has no next Claude step.

import { describe, expect, it } from 'vitest';
import { modelTagOf } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { MODEL_DEFAULTS } from '../../src/core/models.js';

const AT = '2026-12-14T10:00:00.000Z';
const mk = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-1', request: 'Fix the export', kind: 'build', repoPath: 'C:/r/neuro', baseBranch: 'main' }, AT), ...over });

describe('a job with no model run that is past its Claude steps', () => {
  it('a merged job in Done shows no "next" step', () => {
    const tag = modelTagOf(mk({ stage: 'done', step: null }), null, MODEL_DEFAULTS);
    expect(tag?.next ?? false).toBe(false);
    expect(tag?.text ?? '').not.toContain('next ·');
  });

  it('a job at its open PR with nothing on it shows no "next · understand"', () => {
    const tag = modelTagOf(mk({ stage: 'pr', step: null, prUrl: 'https://github.com/o/r/pull/1' }), null, MODEL_DEFAULTS);
    expect(tag?.text ?? '').not.toContain('next · understand');
  });

  it('a queued job and one stopped on a Claude step still show their next step', () => {
    expect(modelTagOf(mk(), null, MODEL_DEFAULTS)?.text).toBe('next · understand · Sonnet, medium');
    expect(modelTagOf(mk({ stage: 'building', step: 'build' }), null, MODEL_DEFAULTS)?.text).toContain('next · build');
  });
});
