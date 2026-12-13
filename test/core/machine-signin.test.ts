// A lapsed sign-in found by a failing step or Jira call: the job is held on the tool, waits on Nick with the
// sign-in-again card, and carries on once the tool reports signed in (checks 7, 8 and 9).

import { describe, expect, it } from 'vitest';
import { waitItems } from '../../src/app/board.js';
import { type Job, createJob, holdsOf, waitsOnYou } from '../../src/core/job.js';
import type { DraftWrite } from '../../src/core/jira.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';
import type { SignInHold } from '../../src/core/signin.js';

const T0 = '2026-12-13T09:00:00.000Z';
const T1 = '2026-12-13T09:05:00.000Z';

function newJob(): Job {
  return createJob({ id: 'job-1', request: 'Read ND-123 and fix it', kind: 'ticket', ticketKey: 'ND-123', repoPath: 'C:/repo', baseBranch: 'main' }, T0);
}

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
const failed = (step: string, signIn?: SignInHold): JobEvent =>
  ({ type: 'StepEnded', step, outcome: { kind: 'failed', reason: 'claude exited 1', ...(signIn ? { signIn } : {}) } }) as JobEvent;

const atBuild = [
  { type: 'SlotGranted' },
  { type: 'JiraWritesProposed', moment: 'claim', writes: [] },
  started('understand', 'A'),
  finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
  started('build', 'B'),
] as JobEvent[];

const CLAUDE_OUT: SignInHold = { tool: 'claude', missing: false };
const TWG_OUT: SignInHold = { tool: 'twg', missing: false };

describe('a step stopped by a lapsed claude sign-in', () => {
  const held = (): Job => drive(newJob(), ...atBuild, failed('build', CLAUDE_OUT)).job;

  it('stops, holds the job on claude, and waits on Nick', () => {
    const t = transition(drive(newJob(), ...atBuild).job, failed('build', CLAUDE_OUT), T1);
    expect(t.job.stopped).not.toBeNull();
    expect(t.job.signIn).toEqual([CLAUDE_OUT]);
    expect(waitsOnYou(t.job)).toBe(true);
    expect(t.effects).toContainEqual(expect.objectContaining({ text: expect.stringContaining('build stopped: claude is signed out: sign in again') }));
  });

  it('carries on by itself once claude reports signed in: the hold goes and the step runs again', () => {
    const t = drive(held(), { type: 'SignedIn', tool: 'claude' });
    expect(t.job.signIn).toEqual([]);
    expect(t.job.stopped).toBeNull();
    expect(t.effects).toContainEqual(expect.objectContaining({ type: 'RunStep', step: 'build' }));
    expect(t.effects[0]).toMatchObject({ text: expect.stringContaining('claude is signed in again: carrying on') });
  });

  it("another tool's sign-in, or a job not held, changes nothing", () => {
    expect(transition(held(), { type: 'SignedIn', tool: 'twg' }, T1).rejected).toMatch(/isn't held on twg/);
    expect(transition(newJob(), { type: 'SignedIn', tool: 'claude' }, T1).rejected).not.toBeNull();
  });

  it('Resume by hand clears the hold too, and an ordinary failure sets none', () => {
    const resumed = drive(held(), { type: 'Resume' }).job;
    expect(resumed.signIn).toEqual([]);
    const plain = drive(newJob(), ...atBuild, failed('build')).job;
    expect(plain.signIn).toEqual([]);
    expect(plain.stopped).not.toBeNull();
  });

  it('a missing claude holds it as not installed', () => {
    const job = drive(newJob(), ...atBuild, failed('build', { tool: 'claude', missing: true })).job;
    expect(job.signIn).toEqual([{ tool: 'claude', missing: true }]);
    expect(waitsOnYou(job)).toBe(true);
  });

  it('Cancel takes the hold off', () => {
    expect(drive(held(), { type: 'Cancel' }).job.signIn).toEqual([]);
  });
});

describe('a gh sign-in lapsed on open-pr', () => {
  it('holds the job on gh, and SignedIn runs the step again', () => {
    // Any stopped step behaves the same; build stands in for the app step here.
    const job = drive(newJob(), ...atBuild, failed('build', { tool: 'gh', missing: false })).job;
    expect(job.signIn).toEqual([{ tool: 'gh', missing: false }]);
    expect(waitsOnYou(job)).toBe(true);
    const t = drive(job, { type: 'SignedIn', tool: 'gh' });
    expect(t.job.signIn).toEqual([]);
    expect(t.job.stopped).toBeNull();
  });

  it('open-pr stopped on it opens the PR again at once, pushing the branch (no earlier PR to look for)', () => {
    const stoppedAtBuild = drive(newJob(), ...atBuild, failed('build')).job;
    const job: Job = { ...stoppedAtBuild, stage: 'pr', step: 'open-pr', signIn: [{ tool: 'gh', missing: false }] };
    expect(waitsOnYou(job)).toBe(true);
    const t = drive(job, { type: 'SignedIn', tool: 'gh' });
    expect(t.job).toMatchObject({ step: 'open-pr', running: true, stopped: null, signIn: [] });
    expect(t.effects).toContainEqual({ type: 'OpenPr', pushBranch: true, openFindings: 0 });
    expect(t.effects.some((e) => e.type === 'CheckPr')).toBe(false);
  });
});

describe('Jira with twg signed out', () => {
  const drafts: DraftWrite[] = [{ id: 'claim-1', ticket: 'ND-123', kind: 'transition', value: 'In Progress', comment: null, title: 'Move ND-123 to In Progress' }];

  it('a failed read holds the job, waits on Nick, and reads again by itself after sign-in', () => {
    const job = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraReadFailed', moment: 'claim', reason: 'twg exited 1', signIn: TWG_OUT }).job;
    expect(job.signIn).toEqual([TWG_OUT]);
    expect(job.jiraWrites[0]).toMatchObject({ kind: 'read', state: 'failed' });
    expect(waitsOnYou(job)).toBe(true);
    const t = drive(job, { type: 'SignedIn', tool: 'twg' });
    expect(t.job.signIn).toEqual([]);
    expect(t.job.jiraWrites[0]?.state).toBe('writing');
    expect(t.effects).toContainEqual({ type: 'ProposeJira', moment: 'claim' });
  });

  it('a failed write holds the job, and after sign-in goes back to its approval card: never written again by itself', () => {
    const proposed = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: drafts }).job;
    const job = drive(proposed, { type: 'JiraWriteApproved', id: 'claim-1' }, { type: 'JiraWriteEnded', id: 'claim-1', ok: false, result: 'twg exited 1', signIn: TWG_OUT }).job;
    expect(job.signIn).toEqual([TWG_OUT]);
    expect(waitsOnYou(job)).toBe(true);
    const t = drive(job, { type: 'SignedIn', tool: 'twg' });
    expect(t.job.signIn).toEqual([]);
    expect(t.job.jiraWrites[0]?.state).toBe('failed');
    expect(t.effects.some((e) => e.type === 'WriteJira')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(true);
    // Nick's approval makes it.
    expect(drive(t.job, { type: 'JiraWriteApproved', id: 'claim-1' }).effects).toContainEqual(expect.objectContaining({ type: 'WriteJira' }));
  });

  it('approving or skipping the write by hand clears the twg hold', () => {
    const proposed = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: drafts }).job;
    const job = drive(proposed, { type: 'JiraWriteApproved', id: 'claim-1' }, { type: 'JiraWriteEnded', id: 'claim-1', ok: false, result: 'x', signIn: TWG_OUT }).job;
    expect(drive(job, { type: 'JiraWriteApproved', id: 'claim-1' }).job.signIn).toEqual([]);
    expect(drive(job, { type: 'JiraWriteSkipped', id: 'claim-1' }).job.signIn).toEqual([]);
  });

  it('a failure while twg still says signed in stays an ordinary failure, with no hold', () => {
    const job = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraReadFailed', moment: 'claim', reason: 'Jira said no' }).job;
    expect(job.signIn).toEqual([]);
    expect(job.jiraWrites[0]).toMatchObject({ state: 'failed', result: 'Jira said no' });
  });

  it('a claude stop and a twg write failure on the same job: each carries on once its own tool signs in', () => {
    // A new engineer with neither claude nor twg signed in: understand stops on claude, then the claim write fails on twg.
    const proposed = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: drafts }, started('understand', 'A')).job;
    const both = drive(
      proposed,
      failed('understand', CLAUDE_OUT),
      { type: 'JiraWriteApproved', id: 'claim-1' },
      { type: 'JiraWriteEnded', id: 'claim-1', ok: false, result: 'twg exited 1', signIn: TWG_OUT },
    ).job;
    expect(both.stopped).not.toBeNull();
    // claude signs in: the stopped understand must carry on by itself (check 7).
    const t = transition(both, { type: 'SignedIn', tool: 'claude' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.effects).toContainEqual(expect.objectContaining({ type: 'RunStep', step: 'understand' }));
  });

  it('both holds show their own sign-in card, and each goes only when its own tool signs in', () => {
    const proposed = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: drafts }, started('understand', 'A')).job;
    const both = drive(
      proposed,
      failed('understand', CLAUDE_OUT),
      { type: 'JiraWriteApproved', id: 'claim-1' },
      { type: 'JiraWriteEnded', id: 'claim-1', ok: false, result: 'twg exited 1', signIn: TWG_OUT },
    ).job;
    expect(both.signIn).toEqual([CLAUDE_OUT, TWG_OUT]);
    expect(waitItems(both).map((i) => (i.kind === 'sign-in' ? `${i.hold.tool} on ${i.on.kind}` : i.kind))).toEqual(['claude on stopped', 'twg on jira-write']);
    expect(new Set(holdsLeft(both, 'twg'))).toEqual(new Set(['claude']));
    const afterClaude = drive(both, { type: 'SignedIn', tool: 'claude' }).job;
    expect(afterClaude.signIn).toEqual([TWG_OUT]);
    expect(drive(afterClaude, { type: 'SignedIn', tool: 'twg' }).job.signIn).toEqual([]);
  });

  it('a twg read failure, then a claude stop: the read is still read again once twg signs in', () => {
    const job = drive(
      newJob(),
      { type: 'SlotGranted' },
      { type: 'JiraReadFailed', moment: 'claim', reason: 'twg exited 1', signIn: TWG_OUT },
      started('understand', 'A'),
      failed('understand', CLAUDE_OUT),
    ).job;
    expect(job.signIn).toEqual([TWG_OUT, CLAUDE_OUT]);
    const t = drive(job, { type: 'SignedIn', tool: 'twg' });
    expect(t.effects).toContainEqual({ type: 'ProposeJira', moment: 'claim' });
    expect(t.job.signIn).toEqual([CLAUDE_OUT]);
    expect(t.job.stopped).not.toBeNull();
  });

  it('a second hold on the same tool replaces the first, not adds to it', () => {
    const job = drive(newJob(), ...atBuild, failed('build', CLAUDE_OUT)).job;
    const again = drive(job, { type: 'Resume' }, failed('build', { tool: 'claude', missing: true })).job;
    expect(again.signIn).toEqual([{ tool: 'claude', missing: true }]);
  });
});

/** The tools a job is still held on once `tool` signs in. */
function holdsLeft(job: Job, tool: SignInHold['tool']): string[] {
  return drive(job, { type: 'SignedIn', tool }).job.signIn?.map((h) => h.tool) ?? [];
}

describe('a job saved with one hold, before holds were a list', () => {
  it('reads as a list of that one hold', () => {
    const legacy = { ...newJob(), signIn: CLAUDE_OUT } as unknown as Job;
    expect(holdsOf(legacy)).toEqual([CLAUDE_OUT]);
    expect(holdsOf({ ...newJob(), signIn: undefined } as unknown as Job)).toEqual([]);
    expect(holdsOf({ ...newJob(), signIn: null } as unknown as Job)).toEqual([]);
  });
});
