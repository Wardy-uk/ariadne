// Mirrors in the machine (docs/mirrors.md): a mirror issue is a card (`waitsOnYou`), failed by the runner and answered by
// Nick with Retry or Dismiss; a merge emits the trunk follow; Retry is refused for a diverged trunk; nothing here clears
// a job behind Nick's back.

import { describe, expect, it } from 'vitest';
import { type Job, type MirrorIssue, createJob, mirrorIssuesOf, mirrorLine, mirrorRetryable, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';
import { ANSWERS } from '../../src/app/api.js';

const T0 = '2026-12-17T09:00:00.000Z';
const T1 = '2026-12-17T09:05:00.000Z';
const T8 = '2026-12-30T09:05:00.000Z';
const SHA = 'a'.repeat(40);
const PR = 'https://tfs.example.test/tfs/Coll/Proj/_git/nova/pullrequest/12';

const PUSH: MirrorIssue = { remote: 'gh', kind: 'push', why: 'fatal: unable to access', branch: 'work-loop/job-1' };
const TRUNK: MirrorIssue = { remote: 'gh', kind: 'trunk', why: 'remote: denied' };
const DIVERGED: MirrorIssue = { remote: 'gh', kind: 'diverged', why: "gh's main has diverged from azdo's: nothing was pushed" };

function atPr(over: Partial<Job> = {}): Job {
  return {
    ...createJob({ id: 'job-1', request: 'Read ND-20 and fix it', kind: 'ticket', ticketKey: 'ND-20', repoPath: 'C:/repo', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: PR,
    prOpenedAt: T0,
    ...over,
  };
}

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

describe('a mirror issue is a card', () => {
  it('a job with none behaves as before: nothing waits, and the field reads as an empty list', () => {
    const job = atPr();
    expect(mirrorIssuesOf(job)).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
    expect(waitsOnYou({ ...job, mirrorIssues: [] })).toBe(false);
  });

  it('MirrorFailed adds it, and the job waits on you with the card text', () => {
    const { job } = drive(atPr(), { type: 'MirrorFailed', issue: PUSH });
    expect(job.mirrorIssues).toEqual([PUSH]);
    expect(waitsOnYou(job)).toBe(true);
    expect(mirrorLine(PUSH)).toBe('Mirror to gh failed: fatal: unable to access');
    // The step and stage are untouched: the job goes on.
    expect(job).toMatchObject({ stage: 'pr', step: null, running: false });
  });

  it("a repeated MirrorFailed for the same remote and kind replaces it (the new why); another kind or remote is its own card", () => {
    const { job } = drive(
      atPr(),
      { type: 'MirrorFailed', issue: PUSH },
      { type: 'MirrorFailed', issue: { ...PUSH, why: 'second try' } },
      { type: 'MirrorFailed', issue: TRUNK },
      { type: 'MirrorFailed', issue: { ...PUSH, remote: 'bb' } },
    );
    expect(mirrorIssuesOf(job).map((i) => `${i.remote}:${i.kind}:${i.why}`)).toEqual(['gh:push:second try', 'gh:trunk:remote: denied', 'bb:push:fatal: unable to access']);
  });

  it('the diverged card says its trunk has diverged and nothing was pushed, and offers no Retry', () => {
    expect(mirrorLine(DIVERGED)).toBe("Mirror gh's trunk has diverged: nothing was pushed");
    expect(mirrorRetryable(DIVERGED)).toBe(false);
    expect(mirrorRetryable(PUSH)).toBe(true);
    expect(mirrorRetryable(TRUNK)).toBe(true);
  });

  it('MirrorFailed is refused on a cleared job', () => {
    const t = transition(atPr({ stage: 'done', cleared: { at: T0, auto: false } }), { type: 'MirrorFailed', issue: PUSH }, T1);
    expect(t.rejected).toBe('the job is cleared');
  });
});

describe('Retry and Dismiss', () => {
  it('MirrorRetry emits RetryMirror for that remote only, and changes nothing else', () => {
    const job = { ...atPr(), mirrorIssues: [PUSH, { ...PUSH, remote: 'bb' }] };
    const { job: after, effects } = drive(job, { type: 'MirrorRetry', remote: 'gh' });
    expect(effects).toEqual([{ type: 'RetryMirror', remote: 'gh', kind: 'push', branch: 'work-loop/job-1' }]);
    expect(after.mirrorIssues).toEqual(job.mirrorIssues);
  });

  it('MirrorRetry for a trunk issue emits a trunk retry', () => {
    const { effects } = drive({ ...atPr(), mirrorIssues: [TRUNK] }, { type: 'MirrorRetry', remote: 'gh', kind: 'trunk' });
    expect(effects).toEqual([{ type: 'RetryMirror', remote: 'gh', kind: 'trunk' }]);
  });

  it('is refused for a diverged trunk, and for a remote with no issue', () => {
    const job = { ...atPr(), mirrorIssues: [DIVERGED] };
    expect(transition(job, { type: 'MirrorRetry', remote: 'gh' }, T1).rejected).toContain('diverged');
    expect(transition(job, { type: 'MirrorRetry', remote: 'gh', kind: 'diverged' }, T1).rejected).toContain('diverged');
    expect(transition(job, { type: 'MirrorRetry', remote: 'nope' }, T1).rejected).toBe('no mirror issue for nope');
  });

  it('MirrorDone clears the issue, so nothing waits on you if nothing else does', () => {
    const { job } = drive({ ...atPr(), mirrorIssues: [PUSH] }, { type: 'MirrorDone', remote: 'gh', kind: 'push' });
    expect(job.mirrorIssues).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
  });

  it('MirrorDone with no kind clears every issue of that remote; one for another remote is left', () => {
    const job = { ...atPr(), mirrorIssues: [PUSH, TRUNK, { ...PUSH, remote: 'bb' }] };
    expect(drive(job, { type: 'MirrorDone', remote: 'gh' }).job.mirrorIssues).toEqual([{ ...PUSH, remote: 'bb' }]);
    expect(transition(job, { type: 'MirrorDone', remote: 'zz' }, T1).rejected).toBe('no mirror issue for zz');
  });

  it('MirrorDismiss removes the issue without any effect that pushes', () => {
    const { job, effects } = drive({ ...atPr(), mirrorIssues: [DIVERGED] }, { type: 'MirrorDismiss', remote: 'gh', kind: 'diverged' });
    expect(job.mirrorIssues).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
    expect(effects.map((e) => e.type)).toEqual(['Notify']);
    expect(transition(job, { type: 'MirrorDismiss', remote: 'gh' }, T1).rejected).toBe('no mirror issue for gh');
  });

  it('only Retry and Dismiss are Nick\'s answers: MirrorFailed and MirrorDone are the runner\'s', () => {
    expect(ANSWERS).toContain('MirrorRetry');
    expect(ANSWERS).toContain('MirrorDismiss');
    expect(ANSWERS).not.toContain('MirrorFailed');
    expect(ANSWERS).not.toContain('MirrorDone');
  });
});

describe('the trunk follows a merge', () => {
  it('a PR merged on the PR remote (the PR watch, marked by hand) emits MirrorTrunk beside the deploy plan', () => {
    for (const event of [{ type: 'PrMerged', sha: SHA }, { type: 'PrMerged' }] as JobEvent[]) {
      const { job, effects } = drive(atPr(), event);
      expect(job.stage).toBe('done');
      expect(effects.map((e) => e.type)).toContain('MirrorTrunk');
      expect(effects.map((e) => e.type)).toContain('PlanDeploy');
    }
  });

  it("the app's own merge (MergeEnded ok) emits it too", () => {
    const merging = { ...atPr(), merging: { at: T0 } };
    const { effects } = drive(merging, { type: 'MergeEnded', ok: true, sha: SHA });
    expect(effects.map((e) => e.type)).toContain('MirrorTrunk');
  });

  it('a failed merge does not', () => {
    const merging = { ...atPr(), merging: { at: T0 } };
    const { effects } = drive(merging, { type: 'MergeEnded', ok: false, error: 'refused' });
    expect(effects.map((e) => e.type)).not.toContain('MirrorTrunk');
  });
});

describe('clearing a job with a mirror card', () => {
  const done = (over: Partial<Job> = {}): Job => atPr({ stage: 'done', stageSince: T0, ...over });

  it('AutoClear never clears it, even after 7 days; a job without one clears as before', () => {
    const t = transition(done({ mirrorIssues: [DIVERGED] }), { type: 'AutoClear' }, T8);
    expect(t.rejected).toContain('mirror');
    expect(transition(done(), { type: 'AutoClear' }, T8).rejected).toBeNull();
  });

  it('Nick can clear it by hand, and the card goes with the job', () => {
    const t = transition(done({ mirrorIssues: [DIVERGED], closed: null }), { type: 'Clear', anyway: true }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.mirrorIssues).toEqual([]);
    expect(waitsOnYou(t.job)).toBe(false);
  });
});
