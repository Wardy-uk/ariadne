// What a lean job (D58) shows: a Lean badge beside its model, the review's own model while it runs, and one line on the
// job screen saying what it skipped, or why it is not lean after all.

import { describe, expect, it } from 'vitest';
import { leanViewOf, modelTagOf } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { MODEL_DEFAULTS } from '../../src/core/models.js';

const job = (over: Partial<Parameters<typeof createJob>[0]> = {}, patch: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, '2026-12-19T09:00:00.000Z'),
  ...patch,
});

describe('the lean badge', () => {
  it('shows on a lean job and on no other, and a running lean review shows the lean row’s model', () => {
    const running = { stage: 'review' as const, step: 'review' as const, running: true };
    const tag = modelTagOf(job({ lean: true }, running), null, MODEL_DEFAULTS);
    expect(tag).toMatchObject({ text: 'review · Sonnet, medium', lean: true });
    const full = modelTagOf(job({}, running), null, MODEL_DEFAULTS);
    expect(full).toMatchObject({ text: 'review · Opus, high' });
    expect('lean' in (full ?? {})).toBe(false);
  });

  it('is not shown on a job marked lean that cannot be (a hard job)', () => {
    const tag = modelTagOf(job({ lean: true, hard: true }, { stage: 'review', step: 'review', running: true }), null, MODEL_DEFAULTS);
    expect('lean' in (tag ?? {})).toBe(false);
  });
});

describe('the job screen’s lean line', () => {
  it('says what a lean job skipped', () => {
    const view = leanViewOf(job({ lean: true }));
    expect(view).toMatchObject({ on: true });
    expect(view?.line).toMatch(/Lean/);
    expect(view?.line).toMatch(/understand/);
    expect(view?.line).toMatch(/plan/);
    expect(view?.line).toMatch(/recheck/);
  });

  it('says why a job marked lean is not (hard)', () => {
    const view = leanViewOf(job({ lean: true, hard: true }));
    expect(view).toMatchObject({ on: false });
    expect(view?.line).toMatch(/^Not lean: .*hard/);
  });

  it('shows nothing for a job that is not marked lean', () => {
    expect(leanViewOf(job())).toBeNull();
  });
});

describe('the next step of a lean job that has not started building', () => {
  it('is build, never understand, queued or while the app writes its brief', () => {
    expect(modelTagOf(job({ lean: true }), null, MODEL_DEFAULTS)).toMatchObject({ text: 'next · build · Sonnet, high', next: true, lean: true });
    const writing = job({ lean: true }, { stage: 'building', step: 'understand', running: true });
    expect(modelTagOf(writing, null, MODEL_DEFAULTS)).toMatchObject({ text: 'next · build · Sonnet, high' });
    expect(modelTagOf(job(), null, MODEL_DEFAULTS)).toMatchObject({ text: 'next · understand · Sonnet, medium' });
  });
});
