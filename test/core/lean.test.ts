// The lean lane (D58): a job whose request is already written in full skips understand, plan and recheck, and keeps
// build, one cheaper review and fix. The rules are pure: who is lean, what the app writes in understand's place, and
// where the machine goes after fix.

import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { leanBrief, leanOf, leanWhyNot, plannedIsLean } from '../../src/core/lean.js';
import { type Effect, FIX_MESSAGE, type JobEvent, transition } from '../../src/core/machine.js';
import { MODEL_DEFAULTS, MODEL_STEPS, modelFor, parseModelSettings } from '../../src/core/models.js';

const T0 = '2026-12-19T09:00:00.000Z';
const T1 = '2026-12-19T09:05:00.000Z';

const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Add a greeting\n\nDone when: greet.txt says hello', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, T0);

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected: ${t.rejected}`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}

const finished = (step: string, check: object = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const runStep = (effects: Effect[]) => effects.find((e) => e.type === 'RunStep');

/** What the app reports when it writes the brief itself: nothing to size, no plan, no Claude run. */
const LEAN_UNDERSTOOD = { briefExists: true, doneWhenExists: true, visibleChange: false, title: 'Add a greeting', summary: 'Add a greeting' };
const reviewedWithOneFinding = (job: Job): Job =>
  drive(
    job,
    { type: 'SlotGranted' },
    finished('understand', LEAN_UNDERSTOOD),
    started('build', 'B'),
    finished('build', { hasChanges: true }),
    started('review', 'R'),
    finished('review', { findingsExists: true, openFindings: 1 }),
  ).job;

describe('who is lean', () => {
  it('is off unless a job says so', () => {
    expect(leanOf(newJob())).toBe(false);
    expect(leanOf(newJob({ lean: true }))).toBe(true);
  });

  it('is never a ticket job, an investigation, a planning job or a hard job, and says why', () => {
    for (const [job, why] of [
      [newJob({ lean: true, kind: 'ticket', ticketKey: 'ND-1' }), 'ticket'],
      [newJob({ lean: true, kind: 'investigate' }), 'investigation'],
      [newJob({ lean: true, kind: 'plan-phase' }), 'planning'],
      [newJob({ lean: true, hard: true }), 'hard'],
    ] as const) {
      expect(leanOf(job), why).toBe(false);
      expect(leanWhyNot(job), why).toContain(why);
    }
    expect(leanWhyNot(newJob({ lean: true }))).toBeNull();
    expect(leanWhyNot(newJob())).toBeNull();
  });

  it('is decided at launch: the planned job beats the project, and a job that cannot be lean is not marked', () => {
    expect(plannedIsLean({ lean: true }, {})).toBe(true);
    expect(plannedIsLean({ lean: false }, { lean: true })).toBe(false);
    expect(plannedIsLean({ lean: true }, { lean: false })).toBe(true);
    expect(plannedIsLean({}, { lean: true })).toBe(true);
    expect(plannedIsLean({}, {})).toBe(false);
    expect(plannedIsLean({ lean: true, hard: true }, {})).toBe(false);
    expect(plannedIsLean({ lean: true, ticket: 'ND-1' }, {})).toBe(false);
  });

  it('a job made without the setting reads back exactly as before', () => {
    expect('lean' in newJob()).toBe(false);
  });
});

describe('what the app writes in understand’s place', () => {
  it('writes brief.md from the request and done-when.md from the done-when, with a title and summary from the first line', () => {
    const b = leanBrief('Add a greeting to the home page, with a test.\nMore words.\n\nDone when: greet.txt says hello and a test proves it.');
    expect(b.doneWhen).toBe('greet.txt says hello and a test proves it.');
    expect(b.title).toBe('Add a greeting to the home page, with a test.');
    expect(b.summary).toBe('Add a greeting to the home page, with a test.');
    expect(b.brief).toContain('Title: Add a greeting to the home page, with a test.');
    expect(b.brief).toContain('Outcome: change');
    expect(b.brief).toContain('More words.');
    expect(b.brief).toMatch(/lean/i);
  });

  it('uses the whole request as the done-when when it names none, and cuts a long first line for the title only', () => {
    const long = `${'word '.repeat(40)}end`;
    const b = leanBrief(long);
    expect(b.doneWhen).toBe(long);
    expect(b.title.length).toBeLessThanOrEqual(59);
    expect(b.summary).toBe(long.trim());
  });

  it('takes the last “Done when:” as the marker, so a request quoting the phrase is not cut short', () => {
    const b = leanBrief('Fix it. (The old text said "Done when: soon".)\n\nDone when: it is fixed.');
    expect(b.doneWhen).toBe('it is fixed.');
    expect(b.brief).toContain('The old text said');
  });
});

describe('after the review a lean job goes to the PR without a recheck', () => {
  it('runs understand as one step, then goes straight to build with no plan card, whatever the plan would have said', () => {
    const { job, effects } = drive(newJob({ lean: true }), { type: 'SlotGranted' }, finished('understand', LEAN_UNDERSTOOD));
    expect(job.waiting).toBeNull();
    expect(job.step).toBe('build');
    expect(runStep(effects)).toMatchObject({ step: 'build' });
    expect(job.title).toBe('Add a greeting');
  });

  it('after fix waits for Open the PR, and runs no recheck', () => {
    const { job, effects } = drive(reviewedWithOneFinding(newJob({ lean: true })), started('fix', 'F'), finished('fix'));
    expect(runStep(effects)).toBeUndefined();
    expect(job.step).not.toBe('recheck');
    expect(job.waiting?.kind).toBe('open-pr');
    expect(job.stage).toBe('pr');
  });

  it('a review with no findings goes to Open the PR as before', () => {
    const { job } = drive(
      newJob({ lean: true }),
      { type: 'SlotGranted' },
      finished('understand', LEAN_UNDERSTOOD),
      started('build', 'B'),
      finished('build', { hasChanges: true }),
      started('review', 'R'),
      finished('review', { findingsExists: true, openFindings: 0 }),
    );
    expect(job.waiting?.kind).toBe('open-pr');
  });

  it('open findings go to fix in a fresh session, exactly as in a full job', () => {
    const { job, effects } = drive(
      newJob({ lean: true }),
      { type: 'SlotGranted' },
      finished('understand', LEAN_UNDERSTOOD),
      started('build', 'B'),
      finished('build', { hasChanges: true }),
      started('review', 'R'),
      finished('review', { findingsExists: true, openFindings: 2 }),
    );
    expect(job.step).toBe('fix');
    expect(runStep(effects)).toEqual({ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: FIX_MESSAGE });
  });

  it('a full job still rechecks after fix, with the setting off or a job that cannot be lean', () => {
    for (const job of [newJob(), newJob({ lean: true, hard: true })]) {
      const { effects } = drive(reviewedWithOneFinding(job), started('fix', 'F'), finished('fix'));
      expect(runStep(effects)).toMatchObject({ step: 'recheck' });
    }
  });

  it('a fix that stops on a failing test still stops the job', () => {
    const t = transition(
      drive(reviewedWithOneFinding(newJob({ lean: true })), started('fix', 'F')).job,
      { type: 'StepEnded', step: 'fix', outcome: { kind: 'failed', reason: 'a test failed' } },
      T1,
    );
    expect(t.job.stopped).not.toBeNull();
  });
});

describe('the lean review runs on its own Options row', () => {
  it('has a "review-lean" step, Sonnet, medium by default', () => {
    expect(MODEL_STEPS).toContain('review-lean');
    expect(MODEL_DEFAULTS['review-lean']).toEqual({ model: 'sonnet', effort: 'medium' });
  });

  it('a lean job’s review takes it; its other steps take their own rows', () => {
    const lean = newJob({ lean: true });
    expect(modelFor('review', lean, MODEL_DEFAULTS)).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(modelFor('build', lean, MODEL_DEFAULTS)).toEqual(MODEL_DEFAULTS.build);
    expect(modelFor('review', newJob(), MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
  });

  it('follows what Options saves for it, and a job that cannot be lean uses the review row', () => {
    const settings = parseModelSettings({ 'review-lean': { model: 'opus', effort: 'low' } });
    if (typeof settings === 'string') throw new Error(settings);
    expect(modelFor('review', newJob({ lean: true }), settings)).toEqual({ model: 'opus', effort: 'low' });
    expect(modelFor('review', newJob({ lean: true, hard: true }), settings)).toEqual(MODEL_DEFAULTS.review);
  });

  it('Retry on Opus still wins over the lean row', () => {
    const job = { ...newJob({ lean: true }), opusSteps: ['review' as const] };
    expect(modelFor('review', job, MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
  });
});
