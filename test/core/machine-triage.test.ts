import { describe, expect, it } from 'vitest';
import { cardState, nowLine, outcomeLine, stepsOf, waitItems } from '../../src/app/board.js';
import { costJobOf } from '../../src/core/cost.js';
import { type Job, createJob, isAnswered, isHandedOff, isPlainKind, isTriaged, waitsOnYou } from '../../src/core/job.js';
import { leanOf, leanWhyNot } from '../../src/core/lean.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { type TriageVerdict, parseVerdict } from '../../src/core/triage.js';

const T0 = '2026-12-29T09:00:00.000Z';
const T1 = '2026-12-29T09:05:00.000Z';

const newJob = (): Job => createJob({ id: 'job-1', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '' }, T0);

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}
const finished = (check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check } }) as JobEvent;
const started: JobEvent = { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent;
const running = [{ type: 'SlotGranted' } as JobEvent, started];
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

const EVIDENCE = '\n## Evidence\n\n- ND-123: the customer lists the missing row\n';
const md = (verdict: string, extra = ''): string => `Verdict: ${verdict}\nConfidence: high\nCheap check: duplicate\nNext step: Close it as a duplicate of ND-100.\nSummary: Same as ND-100.\n${EVIDENCE}${extra}`;
const verdictOf = (text: string): NonNullable<StepCheck['verdict']> => parseVerdict(text);
const closeVerdict: StepCheck = { verdict: verdictOf(md('close')) };

describe('a triage job runs understand only (check 2)', () => {
  it('SlotGranted runs understand with no Jira read and no claim', () => {
    const t = transition(newJob(), { type: 'SlotGranted' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.step).toBe('understand');
    expect(t.job.running).toBe(true);
    expect(t.job.jiraWrites).toEqual([]);
    expect(types(t.effects)).toEqual(['RunStep']);
  });

  it('is a plain job: no repo, no build or fix, never lean', () => {
    const job = newJob();
    expect(isPlainKind(job)).toBe(true);
    expect(leanWhyNot(job)).toBe('a triage is understand');
    expect(leanOf({ ...job, lean: true })).toBe(false);
    expect(stepsOf(job, []).map((s) => s.step)).toEqual(['understand']);
  });

  it('refuses Hard and build or fix events, as for an investigation', () => {
    const job = drive(newJob(), ...running).job;
    expect(transition({ ...job, running: false, step: null }, { type: 'SetHard', hard: true }, T1).rejected).toMatch(/triage job has no build or fix/);
    expect(transition(drive(newJob(), { type: 'SlotGranted' }).job, { type: 'SetHard', hard: true }, T1).rejected).toMatch(/running/);
    // Nothing a triage's understand reports can start plan or build.
    const { job: after } = drive(newJob(), ...running, finished({ ...closeVerdict, briefExists: true, doneWhenExists: true, visibleChange: true }));
    expect(after.stage).toBe('done');
    expect(after.step).toBeNull();
  });
});

describe('a valid verdict ends the job (checks 5 and 7)', () => {
  const code = drive(newJob(), ...running, finished({ verdict: verdictOf(md('code fix')) }));

  it('ends in Done with the whole verdict on its outcome, not closed, not merged, not answered or handed off', () => {
    const { job } = code;
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.running).toBe(false);
    expect(job.stopped).toBeNull();
    expect(job.outcome).toMatchObject({ kind: 'verdict', summary: 'Same as ND-100.' });
    const verdict = (job.outcome as { verdict: TriageVerdict }).verdict;
    expect(verdict).toMatchObject({ verdict: 'code-fix', confidence: 'high', cheapCheck: 'duplicate', nextStep: 'Close it as a duplicate of ND-100.', evidence: ['ND-123: the customer lists the missing row'] });
    expect(isTriaged(job)).toBe(true);
    expect(isAnswered(job)).toBe(false);
    expect(isHandedOff(job)).toBe(false);
  });

  it('keeps a support fix\'s steps, check and draft reply, and a need-information question and who it is for', () => {
    const support = drive(
      newJob(),
      ...running,
      finished({ verdict: verdictOf(md('support fix', '\n## Steps\n\n1. Re-run it.\n\n## Check it worked\n\nThe row is back.\n\n## Draft reply\n\nHello.\n')) }),
    ).job;
    expect((support.outcome as { verdict: TriageVerdict }).verdict).toMatchObject({ steps: ['Re-run it.'], check: 'The row is back.', draftReply: 'Hello.' });
    const need = drive(newJob(), ...running, finished({ verdict: verdictOf(md('need information', '\n## Question\n\nWhich branch?\n\nAsk: the customer\n')) })).job;
    expect((need.outcome as { verdict: TriageVerdict }).verdict).toMatchObject({ question: 'Which branch?', askWho: 'the customer' });
  });

  it('is costed as ended, never delivered', () => {
    const cost = costJobOf(code.job);
    expect(cost.delivered).toBe('not-delivered');
  });

  it('drafts no Jira write, raises no card and emits only the notification', () => {
    const { job, effects } = code;
    expect(job.jiraWrites).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
    expect(waitItems(job)).toEqual([]);
    expect(job.waiting).toBeNull();
    expect(types(effects)).toEqual(['Notify']);
    expect(effects[0]).toMatchObject({ text: expect.stringContaining('triaged: code fix (high)') });
  });

  it('shows on the card as the verdict line', () => {
    expect(nowLine(code.job)).toBe('Triage: code fix (high confidence): Close it as a duplicate of ND-100.');
    expect(outcomeLine(code.job)).toBe('Triage: code fix (high confidence): Close it as a duplicate of ND-100.');
    expect(cardState(code.job)).toBe('done');
  });
});

describe('what stops a triage (checks 4 and 6)', () => {
  it('an unusable verdict stops with its reason, and Resume reruns understand', () => {
    const bad = verdictOf(md('maybe'));
    const { job } = drive(newJob(), ...running, finished({ verdict: bad }));
    expect(job.stage).not.toBe('done');
    expect(job.stopped).toBeTruthy();
    expect(job.stopped?.reason).toBe('verdict.md: "maybe" is not a verdict (close, reply, support fix, code fix, escalate, need information)');
    expect(job.outcome ?? null).toBeNull();
    const resumed = transition(job, { type: 'Resume' }, T1);
    expect(resumed.rejected).toBeNull();
    expect(resumed.job.running).toBe(true);
    expect(resumed.job.step).toBe('understand');
  });

  it('a verdict beside finding.md, handoff.md or found.md stops "exactly one"', () => {
    for (const extra of [{ finding: { summary: 's' } }, { handoff: { summary: 's', limit: 'l' } }, { foundRepo: { repo: 'hub', why: 'w' } }] satisfies StepCheck[]) {
      const { job } = drive(newJob(), ...running, finished({ ...closeVerdict, ...extra }));
      expect(job.stopped?.reason).toMatch(/exactly one verdict\.md \(it also wrote (finding|handoff|found)\.md\)/);
      expect(job.stage).not.toBe('done');
    }
  });

  it('none of them stops "ended without verdict.md"', () => {
    const { job } = drive(newJob(), ...running, finished({ briefExists: true, doneWhenExists: true, visibleChange: false }));
    expect(job.stopped?.reason).toBe('the triage ended without verdict.md');
  });

  it('a finding with no verdict stops: a triage never ends as an answer', () => {
    const { job } = drive(newJob(), ...running, finished({ finding: { summary: 'an answer' } }));
    expect(job.stopped?.reason).toMatch(/instead of verdict\.md/);
    expect(job.outcome ?? null).toBeNull();
  });

  it('stop.md still closes it with its reason, and question.md still raises the question', () => {
    const closed = drive(newJob(), ...running, finished({ stopReason: 'the engineer said stop', ...closeVerdict })).job;
    expect(closed.closed?.reason).toBe('understand stopped it: the engineer said stop');
    const asked = drive(newJob(), ...running, { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which ticket?' } } as JobEvent).job;
    expect(asked.waiting).toMatchObject({ kind: 'question', text: 'Which ticket?' });
    expect(waitsOnYou(asked)).toBe(true);
  });
});

describe('every other job reads as before', () => {
  it('a ticket job with a verdict in its check is untouched by it (only a triage reads verdict)', () => {
    const ticket = createJob({ id: 'job-2', request: 'Read ND-1', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/repo', baseBranch: 'main' }, T0);
    const { job } = drive(ticket, { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: [] }, started, finished({ ...closeVerdict, finding: { summary: 'an answer' } }));
    expect(job.outcome).toMatchObject({ kind: 'answer' });
  });
});
