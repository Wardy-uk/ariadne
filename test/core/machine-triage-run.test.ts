// A bulk run's triage verdict: drafted only by Approve on the run's review list (`TriageVerdictApproved`), which is the runner's
// alone (not in ANSWERS), refused for any other job, and never a Jira write: it only drafts the card Nick approves on its own.

import { describe, expect, it } from 'vitest';
import { ANSWERS } from '../../src/app/api.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { parseVerdict } from '../../src/core/triage.js';

const T0 = '2026-12-29T09:00:00.000Z';
const T1 = '2026-12-29T09:05:00.000Z';
const T2 = '2026-12-29T09:10:00.000Z';

const md = 'Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n\n## Evidence\n\n- ND-123: the customer lists the missing row\n';
const verdict = parseVerdict(md);
const check: StepCheck = { verdict };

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

const make = (over: { bulk?: true; ticketKey?: string | null } = {}): Job =>
  createJob({ id: 'job-1', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '', bulk: true, ...over }, T0);
const finished: JobEvent = { type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check } } as JobEvent;
const ends = (job: Job): Job => drive(job, { type: 'SlotGranted' }, { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent, finished).job;

describe('a bulk triage verdict (checks 9, 10 and 13)', () => {
  it('ends Done with its verdict, and drafts no Jira read or card, and nothing waits', () => {
    const done = ends(make());
    expect(done.stage).toBe('done');
    expect(done.outcome).toMatchObject({ kind: 'verdict', verdict: { verdict: 'code-fix' } });
    expect(done.jiraWrites).toEqual([]);
    expect(waitsOnYou(done)).toBe(false);
  });

  it('Approve drafts the verdict read (and so the card); nothing is written by it', () => {
    const t = transition(ends(make()), { type: 'TriageVerdictApproved', by: 'Nick Ward' }, T2);
    expect(t.rejected).toBeNull();
    expect(t.effects.map((e) => e.type)).toEqual(['ProposeJira']);
    expect(t.effects[0]).toMatchObject({ moment: 'verdict' });
    expect(t.job.jiraWrites.map((w) => [w.id, w.kind, w.state])).toEqual([['read-verdict', 'read', 'writing']]);
    expect(t.job.triageReview).toEqual({ at: T2, by: 'Nick Ward', original: null });
    expect(t.job.outcome).toMatchObject({ verdict: { verdict: 'code-fix', nextStep: 'Hand it to the dev team.' } });
  });

  it('Correct changes the verdict the card is drafted from, and keeps the original on the job', () => {
    const t = transition(ends(make()), { type: 'TriageVerdictApproved', by: 'you', correction: { verdict: 'reply', nextStep: 'Reply with the export steps.' } }, T2);
    expect(t.rejected).toBeNull();
    expect(t.job.outcome).toMatchObject({ verdict: { verdict: 'reply', nextStep: 'Reply with the export steps.', confidence: 'high' } });
    expect(t.job.triageReview?.original).toEqual({ verdict: 'code-fix', nextStep: 'Hand it to the dev team.' });
    // A correction of the next step alone keeps the verdict word.
    const next = transition(ends(make()), { type: 'TriageVerdictApproved', by: 'you', correction: { nextStep: 'Ask the dev team.' } }, T2);
    expect(next.job.outcome).toMatchObject({ verdict: { verdict: 'code-fix', nextStep: 'Ask the dev team.' } });
  });

  it('a second approval, a single-ticket triage, a job not yet Done and a cleared job are refused', () => {
    const approved = drive(ends(make()), { type: 'TriageVerdictApproved', by: 'you' }).job;
    expect(transition(approved, { type: 'TriageVerdictApproved', by: 'you' }, T2).rejected).toMatch(/already been approved/);
    const single = ends(createJob({ id: 'job-s', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '' }, T0));
    expect(transition(single, { type: 'TriageVerdictApproved', by: 'you' }, T2).rejected).toMatch(/no bulk triage verdict/);
    expect(transition(make(), { type: 'TriageVerdictApproved', by: 'you' }, T2).rejected).toMatch(/no bulk triage verdict/);
    const cleared: Job = { ...ends(make()), cleared: { at: T2, auto: false } };
    expect(transition(cleared, { type: 'TriageVerdictApproved', by: 'you' }, T2).rejected).toMatch(/no bulk triage verdict/);
  });

  it('is the runner’s alone: the window cannot send it, so nothing is drafted while a run goes', () => {
    expect((ANSWERS as readonly string[]).includes('TriageVerdictApproved')).toBe(false);
  });

  it('a code fix still never carries on, and a single-ticket triage still drafts at once', () => {
    const t = transition({ ...ends(make()) }, { type: 'TriageVerdictApproved', by: 'you' }, T2);
    expect(t.effects.map((e) => e.type)).not.toContain('StartFromTriage');
    const single = drive(createJob({ id: 'job-s', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '' }, T0), { type: 'SlotGranted' }, { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent, finished);
    expect(single.effects.map((e) => e.type)).toEqual(['Notify', 'ProposeJira', 'StartFromTriage']);
    expect(single.job.jiraWrites.map((w) => w.id)).toEqual(['read-verdict']);
  });
});
