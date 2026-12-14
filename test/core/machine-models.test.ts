// The machine's part in choosing models: fix in a fresh session, Hard, and Retry on Opus.

import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type Effect, FIX_MESSAGE, type JobEvent, transition } from '../../src/core/machine.js';

const T0 = '2026-12-13T09:00:00.000Z';
const T1 = '2026-12-13T09:05:00.000Z';

const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, T0);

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
const failed = (step: string, model?: string): JobEvent =>
  ({ type: 'StepEnded', step, outcome: { kind: 'failed', reason: 'crashed' }, ...(model ? { model } : {}) }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;

const understood = [{ type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false })] as JobEvent[];
const built = [...understood, started('build', 'B'), finished('build', { hasChanges: true })];
const reviewed = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 1 })];
const runStep = (effects: Effect[]) => effects.find((e) => e.type === 'RunStep');

describe('fix starts fresh (checks 14 to 16)', () => {
  it('after a review with open findings, fix is a new session, never the builder session', () => {
    const { job, effects } = drive(newJob(), ...reviewed);
    expect(job.step).toBe('fix');
    expect(job.stepSessionId).toBeNull();
    expect(runStep(effects)).toEqual({ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: FIX_MESSAGE });
  });

  it('fix again after the recheck is a new session too', () => {
    const { effects } = drive(
      newJob(),
      ...reviewed,
      started('fix', 'F1'),
      finished('fix'),
      started('recheck', 'D'),
      finished('recheck', { findingsExists: true, openFindings: 1 }),
      { type: 'FindingsDecision', choice: 'fix-again' },
    );
    expect(runStep(effects)).toEqual({ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: FIX_MESSAGE });
  });

  it("a fix session's start leaves sessions.builder as the build's", () => {
    const { job } = drive(newJob(), ...reviewed, started('fix', 'F1'));
    expect(job.stepSessionId).toBe('F1');
    expect(job.sessions).toEqual({ author: 'A', builder: 'B' });
  });

  it('a fix stopped and resumed resumes its own session', () => {
    const { effects } = drive(newJob(), ...reviewed, started('fix', 'F1'), failed('fix'), { type: 'Resume' });
    expect(runStep(effects)).toMatchObject({ step: 'fix', session: { mode: 'resume', sessionId: 'F1' } });
  });

  it('a fix interrupted by a restart resumes its own session', () => {
    const { effects } = drive(newJob(), ...reviewed, started('fix', 'F1'), { type: 'AppRestarted' });
    expect(runStep(effects)).toMatchObject({ step: 'fix', session: { mode: 'resume', sessionId: 'F1' } });
  });

  it("a fix's own question, answered, resumes its own session", () => {
    const { effects } = drive(
      newJob(),
      ...reviewed,
      started('fix', 'F1'),
      { type: 'StepEnded', step: 'fix', outcome: { kind: 'question', text: 'Keep the old name?' } },
      { type: 'QuestionAnswered', answer: 'yes' },
    );
    expect(runStep(effects)).toMatchObject({ step: 'fix', session: { mode: 'resume', sessionId: 'F1' }, message: 'yes' });
  });

  it('tells fix it starts fresh and what to read', () => {
    for (const part of ['fresh session', 'findings.md', 'done-when.md', 'plan.md', 'diff against the base commit']) expect(FIX_MESSAGE).toContain(part);
  });
});

describe('Hard (check 11)', () => {
  it('a new job is not hard unless asked, and one from the box marked hard is', () => {
    expect(newJob().hard).toBe(false);
    expect(newJob({ hard: true }).hard).toBe(true);
  });

  it('can be set while queued or stopped, and is refused while a step runs', () => {
    expect(drive(newJob(), { type: 'SetHard', hard: true }).job.hard).toBe(true);
    const running = drive(newJob(), { type: 'SlotGranted' }).job;
    const refused = transition(running, { type: 'SetHard', hard: true }, T1);
    expect(refused.rejected).toBe('understand is running: set it once this step ends');
    expect(refused.job.hard).toBe(false);
    const stopped = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'), failed('understand', 'sonnet')).job;
    expect(drive(stopped, { type: 'SetHard', hard: true }).job.hard).toBe(true);
  });

  it('is refused once the job has ended, and for a job with no build', () => {
    const done = drive(newJob(), { type: 'Cancel' }).job;
    expect(transition(done, { type: 'SetHard', hard: true }, T1).rejected).toBe('the job has already ended');
    const investigation = newJob({ kind: 'investigate', repoPath: '', baseBranch: '' });
    expect(transition(investigation, { type: 'SetHard', hard: true }, T1).rejected).toContain('no build or fix');
  });
});

describe('failures and Retry on Opus (checks 12 and 13)', () => {
  const twiceOnSonnet = [...understood, started('build', 'B'), failed('build', 'sonnet'), { type: 'Resume' }, failed('build', 'sonnet')] as JobEvent[];

  it('a run that stops the job is recorded with its model', () => {
    const { job } = drive(newJob(), ...understood, started('build', 'B'), failed('build', 'sonnet'));
    expect(job.stepFailures).toEqual([{ step: 'build', model: 'sonnet' }]);
  });

  it("the step's check stopping it counts too", () => {
    const { job } = drive(newJob(), ...understood, started('build', 'B'), {
      type: 'StepEnded',
      step: 'build',
      outcome: { kind: 'finished', check: { hasChanges: false } },
      model: 'sonnet',
    });
    expect(job.stopped?.reason).toBe('build ended with no change to the code');
    expect(job.stepFailures).toEqual([{ step: 'build', model: 'sonnet' }]);
  });

  it('a sign-in hold, a question and a finished step are not failures', () => {
    const held = drive(newJob(), ...understood, started('build', 'B'), {
      type: 'StepEnded',
      step: 'build',
      outcome: { kind: 'failed', reason: 'signed out', signIn: { tool: 'claude', missing: false } },
      model: 'sonnet',
    }).job;
    expect(held.stepFailures).toEqual([]);
    const asked = drive(newJob(), ...understood, started('build', 'B'), {
      type: 'StepEnded',
      step: 'build',
      outcome: { kind: 'question', text: '?' },
      model: 'sonnet',
    }).job;
    expect(asked.stepFailures).toEqual([]);
  });

  it('an interruption is not a failure', () => {
    const { job } = drive(newJob(), ...understood, started('build', 'B'), { type: 'Interrupted' });
    expect(job.stopped?.reason).toContain('Interrupted');
    expect(job.stepFailures).toEqual([]);
  });

  it('is refused after one failure, and offered after two on Sonnet', () => {
    const once = drive(newJob(), ...understood, started('build', 'B'), failed('build', 'sonnet')).job;
    expect(transition(once, { type: 'RetryOnOpus' }, T1).rejected).toContain('failed twice');
    const twice = drive(newJob(), ...twiceOnSonnet).job;
    expect(twice.stepFailures).toHaveLength(2);
    expect(transition(twice, { type: 'RetryOnOpus' }, T1).rejected).toBeNull();
  });

  it('runs the step again in its own session, on Opus from then on', () => {
    const { job, effects } = drive(newJob(), ...twiceOnSonnet, { type: 'RetryOnOpus' });
    expect(job.opusSteps).toEqual(['build']);
    expect(job.running).toBe(true);
    expect(runStep(effects)).toMatchObject({ step: 'build', session: { mode: 'resume', sessionId: 'B' } });
    // Not offered again: the step is on Opus now.
    const again = drive(job, failed('build', 'opus')).job;
    expect(transition(again, { type: 'RetryOnOpus' }, T1).rejected).not.toBeNull();
  });
});
