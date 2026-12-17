// A follow-up on a drafted Jira note or comment, in the machine: Nick's instruction starts one revision of the next
// write's text, the result replaces the draft and the card waits again, and nothing here ever posts, skips or approves.

import { describe, expect, it } from 'vitest';
import { ANSWERS } from '../../src/app/api.js';
import { type JiraWrite, type Job, createJob, draftsOf, nextJiraWrite, reviseErrorOf, revisingOf, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, REVISE_INTERRUPTED, transition } from '../../src/core/machine.js';

const T0 = '2026-12-15T09:00:00.000Z';
const T1 = '2026-12-15T09:05:00.000Z';

const write = (over: Partial<JiraWrite> = {}): JiraWrite => ({
  id: 'finding-1',
  ticket: 'ND-7',
  kind: 'comment',
  value: 'ORIGINAL draft',
  comment: null,
  title: 'Post as comment on ND-7',
  state: 'proposed',
  result: null,
  ...over,
});
const jobWith = (writes: JiraWrite[], over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Read ND-7', kind: 'ticket', ticketKey: 'ND-7', repoPath: 'C:/repo', baseBranch: 'main' }, T0),
  stage: 'done',
  jiraWrites: writes,
  ...over,
});
const revise = (over: Partial<Extract<JobEvent, { type: 'JiraWriteRevise' }>> = {}): JobEvent => ({ type: 'JiraWriteRevise', id: 'finding-1', text: 'EDITED draft', instruction: 'shorter', ...over });
const revised = (text = 'NEW draft'): JobEvent => ({ type: 'JiraWriteRevised', id: 'finding-1', ok: true, text });
const failed = (reason = 'claude stopped'): JobEvent => ({ type: 'JiraWriteRevised', id: 'finding-1', ok: false, reason });
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);
const go = (job: Job, ...events: JobEvent[]) => {
  let t = { job, effects: [] as Effect[], rejected: null as string | null };
  for (const e of events) t = transition(t.job, e, T1);
  return t;
};

describe('JiraWriteRevise (check 3)', () => {
  it('on the next proposed note sets revising and emits one ReviseJira with the text as Nick has it, and no WriteJira', () => {
    const t = go(jobWith([write()]), revise());
    expect(t.rejected).toBeNull();
    expect(revisingOf(t.job.jiraWrites[0]!)).toBe(true);
    expect(reviseErrorOf(t.job.jiraWrites[0]!)).toBeNull();
    expect(t.effects.filter((e) => e.type === 'ReviseJira')).toEqual([{ type: 'ReviseJira', id: 'finding-1', text: 'EDITED draft', instruction: 'shorter' }]);
    expect(types(t.effects)).not.toContain('WriteJira');
    expect(types(t.effects)).not.toContain('ProposeJira');
    // The job's activity names the instruction (cut at 80 characters).
    const said = t.effects.find((e) => e.type === 'Notify');
    expect(said).toMatchObject({ type: 'Notify' });
    const long = go(jobWith([write()]), revise({ instruction: 'x'.repeat(200) })).effects.find((e) => e.type === 'Notify');
    expect((long as { text: string }).text).toContain(`${'x'.repeat(80)}`);
    expect((long as { text: string }).text).not.toContain('x'.repeat(81));
  });

  it('works on an internal note, and on a write that failed to post', () => {
    expect(go(jobWith([write({ kind: 'internal-note', ticket: 'NT-9' })]), revise()).rejected).toBeNull();
    expect(go(jobWith([write({ state: 'failed', result: 'twg said no' })]), revise()).rejected).toBeNull();
  });

  it('still counts as waiting on Nick while revising', () => {
    expect(waitsOnYou(go(jobWith([write()]), revise()).job)).toBe(true);
  });

  it('is refused for a write that is not next, writing, done or skipped, another kind, a blank instruction, a running step, or one already revising', () => {
    const next = write({ id: 'finding-1', state: 'proposed' });
    const other = write({ id: 'finding-2', title: 'Second' });
    expect(go(jobWith([next, other]), revise({ id: 'finding-2' })).rejected).toContain('comes first');
    expect(go(jobWith([]), revise()).rejected).toBe('no Jira write is waiting');
    for (const kind of ['labs', 'transition', 'assign', 'read'] as const) {
      expect(go(jobWith([write({ kind })]), revise()).rejected).toContain('has no text to revise');
    }
    expect(go(jobWith([write({ state: 'writing' })]), revise()).rejected).toContain('already being written');
    // A done or skipped write isn't next: the next one is asked about instead, so its id is refused.
    expect(go(jobWith([write({ state: 'done' }), other]), revise({ id: 'finding-1' })).rejected).toContain('comes first');
    expect(go(jobWith([write({ state: 'skipped' })]), revise()).rejected).toBe('no Jira write is waiting');
    expect(go(jobWith([write()]), revise({ instruction: '   ' })).rejected).toBe('say what to change first');
    expect(go(jobWith([write()], { running: true, step: 'build' }), revise()).rejected).toContain('a step is running');
    const once = go(jobWith([write()]), revise());
    expect(transition(once.job, revise({ instruction: 'again' }), T1).rejected).toContain('already revising');
    // A refusal changes nothing and emits nothing.
    const refused = transition(jobWith([write()], { running: true, step: 'build' }), revise(), T1);
    expect(refused.effects).toEqual([]);
    expect(refused.job.jiraWrites[0]).toEqual(write());
  });

  it('refuses Approve and Skip while revising, so nothing is posted or skipped over the revision', () => {
    const job = go(jobWith([write()]), revise()).job;
    const approve = transition(job, { type: 'JiraWriteApproved', id: 'finding-1' }, T1);
    expect(approve.rejected).toContain('still revising');
    expect(types(approve.effects)).not.toContain('WriteJira');
    expect(transition(job, { type: 'JiraWriteSkipped', id: 'finding-1' }, T1).rejected).toContain('still revising');
  });
});

describe('JiraWriteRevised (checks 4, 5 and 9)', () => {
  it('ok replaces the draft, keeps the state, clears revising and keeps what it started from in the log', () => {
    const t = go(jobWith([write()]), revise(), revised());
    expect(t.rejected).toBeNull();
    const w = t.job.jiraWrites[0]!;
    expect(w.value).toBe('NEW draft');
    expect(w.state).toBe('proposed');
    expect(revisingOf(w)).toBe(false);
    expect(reviseErrorOf(w)).toBeNull();
    // Nick's edited text and the draft before it are both kept, oldest first.
    expect(draftsOf(w)).toEqual(['ORIGINAL draft', 'EDITED draft']);
    // The card waits again, on the same write, with nothing posted.
    expect(waitsOnYou(t.job)).toBe(true);
    expect(nextJiraWrite(t.job)?.id).toBe('finding-1');
    expect(types(t.effects)).toEqual(['Notify']);
  });

  it('keeps one copy when his text is the draft, and every earlier text over several revisions', () => {
    const once = go(jobWith([write()]), revise({ text: 'ORIGINAL draft' }), revised('SECOND'));
    expect(draftsOf(once.job.jiraWrites[0]!)).toEqual(['ORIGINAL draft']);
    const twice = go(once.job, revise({ text: 'SECOND' }), revised('THIRD'));
    expect(draftsOf(twice.job.jiraWrites[0]!)).toEqual(['ORIGINAL draft', 'SECOND']);
    expect(twice.job.jiraWrites[0]!.value).toBe('THIRD');
  });

  it('a failed write that is revised stays failed, for Retry', () => {
    const t = go(jobWith([write({ state: 'failed', result: 'twg said no' })]), revise(), revised());
    expect(t.job.jiraWrites[0]).toMatchObject({ state: 'failed', result: 'twg said no', value: 'NEW draft' });
  });

  it('not ok keeps the draft, records why and clears revising; the card still waits', () => {
    const t = go(jobWith([write()]), revise(), failed('claude stopped'));
    const w = t.job.jiraWrites[0]!;
    expect(w.value).toBe('ORIGINAL draft');
    expect(reviseErrorOf(w)).toBe('claude stopped');
    expect(revisingOf(w)).toBe(false);
    expect(draftsOf(w)).toEqual([]);
    expect(w.state).toBe('proposed');
    expect(waitsOnYou(t.job)).toBe(true);
    expect(types(t.effects)).toEqual(['Notify']);
    // Ask again: the error clears, and a success then replaces the text.
    const again = go(t.job, revise({ text: 'ORIGINAL draft' }), revised('GOOD'));
    expect(again.job.jiraWrites[0]).toMatchObject({ value: 'GOOD', reviseError: null, revising: false });
  });

  it('is rejected when the write is not revising', () => {
    expect(go(jobWith([write()]), revised()).rejected).toContain('not revising');
    expect(go(jobWith([write()]), failed()).rejected).toContain('not revising');
    expect(go(jobWith([]), revised()).rejected).toContain('not revising');
    // A second result after the first has been taken in is rejected too.
    expect(go(jobWith([write()]), revise(), revised(), revised('LATE')).rejected).toContain('not revising');
  });

  it('only the window-sendable list has Revise, never Revised', () => {
    expect(ANSWERS).toContain('JiraWriteRevise');
    expect(ANSWERS as readonly string[]).not.toContain('JiraWriteRevised');
  });
});

describe('a revision changes only its own write (check 5)', () => {
  it('emits no WriteJira or ProposeJira and leaves every other write alone', () => {
    const other = write({ id: 'finding-2', title: 'Second', kind: 'internal-note', ticket: 'NT-9', value: 'NT note' });
    const start = jobWith([write(), other]);
    for (const events of [[revise()], [revise(), revised()], [revise(), failed()]] as JobEvent[][]) {
      const t = go(start, ...events);
      expect(types(t.effects)).not.toContain('WriteJira');
      expect(types(t.effects)).not.toContain('ProposeJira');
      expect(t.job.jiraWrites[1]).toEqual(other);
    }
  });

  it('a job saved without the new fields behaves as before', () => {
    const old = write();
    expect('revising' in old || 'drafts' in old || 'reviseError' in old).toBe(false);
    const t = go(jobWith([old]), { type: 'JiraWriteApproved', id: 'finding-1', value: 'as is' });
    expect(t.rejected).toBeNull();
    expect(t.effects).toEqual([{ type: 'WriteJira', write: expect.objectContaining({ value: 'as is', state: 'writing' }) }]);
    expect(go(jobWith([old]), { type: 'JiraWriteSkipped', id: 'finding-1' }).job.jiraWrites[0]?.state).toBe('skipped');
  });

  it('a restart while revising leaves the draft with an error and revising off', () => {
    const revising = go(jobWith([write()]), revise()).job;
    for (const type of ['AppRestarted', 'Interrupted'] as const) {
      const t = transition(revising, { type }, T1);
      const w = t.job.jiraWrites[0]!;
      expect(revisingOf(w)).toBe(false);
      expect(w.reviseError).toBe(REVISE_INTERRUPTED);
      expect(w.value).toBe('ORIGINAL draft');
      expect(w.state).toBe('proposed');
    }
  });
});
