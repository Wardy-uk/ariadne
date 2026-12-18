// The machine's part in budgets that pause: a hit holds the run about to start (nothing killed, no failure), Continue
// starts exactly that run with the limit raised, Stop ends the job as Cancel does.

import { describe, expect, it } from 'vitest';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';

const T0 = '2026-12-13T09:00:00.000Z';
const T1 = '2026-12-13T09:05:00.000Z';
const newJob = (): Job => createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main' }, T0);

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

const built = [
  { type: 'SlotGranted' },
  started('understand', 'A'),
  finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
  started('build', 'B'),
  finished('build', { hasChanges: true }),
] as JobEvent[];
const reviewed = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 1 })] as JobEvent[];

const hit = (over: Partial<Extract<JobEvent, { type: 'BudgetHit' }>> = {}): JobEvent => ({
  type: 'BudgetHit',
  limit: 'cost',
  spent: 4.1,
  max: 4,
  raiseBy: 2,
  handoff: 'Steps run so far: understand, build.',
  held: { step: 'fix', session: { mode: 'new' }, message: 'fix it', answering: false },
  ...over,
});

describe('a budget hit (check 13)', () => {
  // After the review with open findings the machine starts fix: that RunStep is what the runner holds.
  const atFix = () => drive(newJob(), ...reviewed);

  it('holds the run about to start: the step stops, a budget card names the limit, what was spent, the raise and the handoff', () => {
    const { job } = atFix();
    expect(job.running).toBe(true);
    const t = transition(job, hit(), T1);
    expect(t.rejected).toBeNull();
    expect(t.job.running).toBe(false);
    expect(t.job.stopped).toBeNull();
    expect(t.job.waiting).toEqual({
      kind: 'budget',
      limit: 'cost',
      spent: 4.1,
      max: 4,
      raiseBy: 2,
      handoff: 'Steps run so far: understand, build.',
      held: { step: 'fix', session: { mode: 'new' }, message: 'fix it', answering: false },
    });
    expect(waitsOnYou(t.job)).toBe(true);
    expect(t.effects.some((e) => e.type === 'RunStep')).toBe(false);
    expect(t.effects.find((e) => e.type === 'Notify')).toMatchObject({ text: expect.stringContaining('paused at its budget: Job cost $4.10 reached its limit of $4.00') });
  });

  it('is no failure of the step: no stepFailures entry, and Retry on Opus is not offered', () => {
    const { job } = atFix();
    const paused = transition(job, hit(), T1).job;
    expect(paused.stepFailures ?? []).toEqual([]);
    expect(paused.step).toBe('fix');
  });

  it('counts the hit by limit, for the scorecard', () => {
    const { job } = atFix();
    const once = transition(job, hit(), T1).job;
    expect(once.budgetHits).toEqual({ cost: 1 });
    const again = drive(once, { type: 'BudgetContinue' }, hit({ limit: 'retries', spent: 3, max: 3, raiseBy: 2 })).job;
    expect(again.budgetHits).toEqual({ cost: 1, retries: 1 });
  });

  it('is refused when no step is about to start, or for another step than the one running', () => {
    expect(transition(newJob(), hit(), T1).rejected).toMatch(/no step is about to start/);
    const { job } = atFix();
    expect(transition(job, hit({ held: { step: 'build', session: { mode: 'new' }, message: null, answering: false } }), T1).rejected).toMatch(/no step is about to start/);
  });
});

describe('Continue and Stop (check 14)', () => {
  const paused = (held: Extract<JobEvent, { type: 'BudgetHit' }>['held'] = { step: 'fix', session: { mode: 'new' }, message: 'fix it', answering: false }) => {
    const base = drive(newJob(), ...reviewed).job;
    return transition(base, hit({ held }), T1).job;
  };

  it('Continue raises only that limit by the stated amount, clears the wait and starts the held run unchanged', () => {
    const job = paused();
    const t = transition(job, { type: 'BudgetContinue' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.waiting).toBeNull();
    expect(t.job.running).toBe(true);
    expect(t.job.budgetExtra).toEqual({ cost: 2 });
    expect(runStep(t.effects)).toEqual({ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: 'fix it' });
  });

  it('a held resume keeps its session id (the same session as the paused run)', () => {
    const base = drive(newJob(), ...built, started('review', 'R1')).job;
    const heldResume = { step: 'review' as const, session: { mode: 'resume' as const, sessionId: 'R1' }, message: 'carry on', answering: false };
    const t = transition(transition(base, hit({ held: heldResume }), T1).job, { type: 'BudgetContinue' }, T1);
    expect(runStep(t.effects)).toEqual({ type: 'RunStep', step: 'review', session: { mode: 'resume', sessionId: 'R1' }, message: 'carry on' });
    expect(t.job.stepSessionId).toBe('R1');
  });

  it('a question\'s answer held on the card is held with that flag, so Continue gives the run the same prompt', () => {
    const t = transition(paused({ step: 'fix', session: { mode: 'new' }, message: 'the answer', answering: true }), { type: 'BudgetContinue' }, T1);
    expect(runStep(t.effects)).toMatchObject({ message: 'the answer' });
  });

  it('raises each time by its own amount, adding up, so it pauses again only at the raised limit', () => {
    const once = drive(paused(), { type: 'BudgetContinue' }).job;
    expect(once.budgetExtra).toEqual({ cost: 2 });
    // The runner would check again at the next run start with limit + extra: here the machine keeps the sum.
    const twice = drive(once, hit({ spent: 6.2, max: 6, raiseBy: 2 }), { type: 'BudgetContinue' }).job;
    expect(twice.budgetExtra).toEqual({ cost: 4 });
    // A different limit raises its own.
    const retries = drive(twice, hit({ limit: 'retries', spent: 2, max: 2, raiseBy: 1 }), { type: 'BudgetContinue' }).job;
    expect(retries.budgetExtra).toEqual({ cost: 4, retries: 1 });
  });

  it('Stop ends the job as Cancel does, keeping its record and removing its worktrees', () => {
    const t = transition(paused(), { type: 'BudgetStop' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.stage).toBe('done');
    expect(t.job.closed?.reason).toMatch(/stopped at its budget: Job cost \$4\.10 reached its limit of \$4\.00/);
    expect(t.job.waiting).toBeNull();
    expect(waitsOnYou(t.job)).toBe(false);
    expect(t.effects.some((e) => e.type === 'CloseJob')).toBe(true);
    const cancelled = transition(paused(), { type: 'Cancel' }, T1);
    expect(t.effects.map((e) => e.type)).toEqual(cancelled.effects.map((e) => e.type));
  });

  it('both are refused when no budget wait is on the job', () => {
    const { job } = drive(newJob(), ...reviewed);
    expect(transition(job, { type: 'BudgetContinue' }, T1).rejected).toBe('no budget limit is waiting');
    expect(transition(job, { type: 'BudgetStop' }, T1).rejected).toBe('no budget limit is waiting');
    const asking = transition(drive(newJob(), { type: 'SlotGranted' }).job, { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: '?' } }, T1).job;
    expect(transition(asking, { type: 'BudgetContinue' }, T1).rejected).toBe('no budget limit is waiting');
  });

  it('a restart while paused leaves the card as it was: nothing runs and nothing resumes', () => {
    const t = transition(paused(), { type: 'AppRestarted' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.effects).toEqual([]);
    expect(t.job.waiting?.kind).toBe('budget');
  });
});
