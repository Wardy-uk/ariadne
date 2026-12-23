// The method's rules for a job across repos through the machine, the lean lane and the board (D41, MR6). A single-repo job is
// pinned beside each path this part touched: the same events give the same job and steps as before.

import { describe, expect, it } from 'vitest';
import { stepsOf } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { leanOf, leanWhyNot } from '../../src/core/lean.js';
import { type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';

const T0 = '2026-12-23T09:00:00.000Z';
const T1 = '2026-12-23T09:05:00.000Z';

const base = (): Job => createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/repo/alpha', baseBranch: 'main' }, T0);
const multi = (): Job => ({ ...base(), extras: [{ name: 'beta', repoPath: 'C:/repo/beta', baseBranch: 'main', prRemote: 'origin', after: 'alpha' }] });

function drive(job: Job, ...events: JobEvent[]): Job {
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
  }
  return job;
}
const finished = (step: string, check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const claimed: JobEvent = { type: 'JiraWritesProposed', moment: 'claim', writes: [] };
const brief = (visibleChange: boolean, more: StepCheck = {}): StepCheck => ({ briefExists: true, doneWhenExists: true, visibleChange, triage: { outcome: 'change', why: 'small' }, ...more });
const toUnderstood = (job: Job, check: StepCheck): Job => drive(job, { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', check));

describe('the plan step for a job across repos', () => {
  it('runs for a change nobody sees: the plan states the order and each contract', () => {
    const job = toUnderstood(multi(), brief(false));
    expect(job.step).toBe('plan');
    expect(job.visibleChange).toBe(false);
    expect(drive(job, started('plan', 'A'), finished('plan', { planExists: true })).waiting).toMatchObject({ kind: 'approve-plan' });
  });

  it('runs for a visible change too, as every job does', () => {
    expect(toUnderstood(multi(), brief(true)).step).toBe('plan');
  });

  it('is skipped for a single-repo job with no visible change, exactly as before', () => {
    const job = toUnderstood(base(), brief(false));
    expect(job.step).toBe('build');
    expect(toUnderstood(base(), brief(true)).step).toBe('plan');
    // An empty extras list is a single-repo job too.
    expect(toUnderstood({ ...base(), extras: [] }, brief(false)).step).toBe('build');
  });

  it('is never skipped by the lean lane: a job across repos is not lean', () => {
    const lean = { ...multi(), lean: true };
    expect(leanWhyNot(lean)).toBe('a job across several repos always plans (D41)');
    expect(leanOf(lean)).toBe(false);
    expect(leanOf({ ...base(), lean: true })).toBe(true);
    expect(leanWhyNot({ ...base(), lean: true })).toBeNull();
  });

  it('shows the plan step on the board for a job across repos, even for a change nobody sees', () => {
    const names = (j: Job): string[] => stepsOf(j, []).map((s) => s.step);
    expect(names({ ...multi(), visibleChange: false })).toContain('plan');
    expect(names({ ...base(), visibleChange: false })).not.toContain('plan');
    expect(names({ ...base(), visibleChange: true })).toContain('plan');
  });
});

describe("understand's ## Repos", () => {
  it('stops the step naming a repo ARIADNE does not know, and says why for Resume', () => {
    const why = `brief.md's ## Repos names "billing", which is not a repo ARIADNE knows (it knows: alpha, beta)`;
    const job = toUnderstood(base(), brief(false, { reposError: why }));
    expect(job.stopped).not.toBeNull();
    expect(JSON.stringify(job.stopped)).toContain('names \\"billing\\", which is not a repo ARIADNE knows');
    expect(job.step).toBe('understand');
  });

  it('is ignored when it reads: a proposal is never acted on by the machine', () => {
    expect(toUnderstood(base(), brief(false)).step).toBe('build');
    expect(toUnderstood(base(), brief(false, { reposError: null })).step).toBe('build');
  });
});

describe('the review of a job across repos', () => {
  const toReview = (job: Job, check: StepCheck): Job =>
    drive(job, { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', brief(false)), ...(job.extras?.length ? [started('plan', 'A'), finished('plan', { planExists: true }), { type: 'PlanApproved' } as JobEvent] : []), started('build', 'B'), finished('build', { hasChanges: true }), started('review', 'R'), finished('review', check));
  const findings = { findingsExists: true, openFindings: 0 };

  it('stops a review with no contract check, naming it, and carries on once it has one', () => {
    const stopped = toReview(multi(), { ...findings, contract: { present: false, problem: 'findings.md has no "## Contract check" section' } });
    expect(stopped.stopped).not.toBeNull();
    expect(JSON.stringify(stopped.stopped)).toContain('review: findings.md has no');
    const clean = toReview(multi(), { ...findings, contract: { present: true, problem: null } });
    expect(clean.stopped).toBeNull();
    expect(clean.waiting).toMatchObject({ kind: 'open-pr' });
  });

  it('sends a contract mismatch with its open finding to fix, like any open finding', () => {
    const job = toReview(multi(), { findingsExists: true, openFindings: 1, contract: { present: true, problem: null } });
    expect(job.step).toBe('fix');
  });

  it('judges nothing of the contract for a single-repo job: no check, the same end', () => {
    const job = toReview(base(), findings);
    expect(job.stopped).toBeNull();
    expect(job.waiting).toMatchObject({ kind: 'open-pr' });
    expect(toReview(base(), { findingsExists: true, openFindings: 1 }).step).toBe('fix');
  });
});
