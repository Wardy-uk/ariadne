// The data card in the machine: a step that asks for live data waits, "I ran this" records who and when and resumes the
// same step with the result, and a paste with a secret in it changes nothing.

import { describe, expect, it } from 'vitest';
import { waitItems, waitLabel } from '../../src/app/board.js';
import { assessDataRequest, fixOffered } from '../../src/core/datacard.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, describeWait, transition } from '../../src/core/machine.js';

const T0 = '2026-12-14T09:00:00.000Z';
const T1 = '2026-12-14T09:05:00.000Z';
const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Count the old members', kind: 'ticket', ticketKey: 'ND-9', repoPath: 'C:/repo', baseBranch: 'main', ...over }, T0);

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[]; rejected: string | null } {
  let effects: Effect[] = [];
  let rejected: string | null = null;
  for (const event of events) {
    const t = transition(job, event, T1);
    job = t.job;
    effects = t.effects;
    rejected = t.rejected;
  }
  return { job, effects, rejected };
}

const finished = (step: string, check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

const READ_FILE = 'Database: Techservices\nKind: read\nWhy: count the old members\n```sql\nSELECT COUNT(*) FROM dbo.Members WHERE Status = \'Old\'\n```';
const FIX_FILE = `Database: Techservices
Kind: fix
Why: archive them
\`\`\`sql
-- expected: 2
SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old';
SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';
BEGIN TRAN;
UPDATE dbo.Members SET Status = 'Archived' WHERE Status = 'Old';
IF @@ROWCOUNT <> 2 ROLLBACK TRAN ELSE COMMIT TRAN;
\`\`\``;
const none = { neverQuery: [] };
const asks = (file: string, job: Job): StepCheck => ({ dataRequest: assessDataRequest(file, none, fixOffered(job)) });

/** A job whose understand step is running on session A. */
const understanding = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job => drive(newJob(over), { type: 'SlotGranted' }, started('understand', 'A')).job;

describe('a step that asks for live data (check 1)', () => {
  it('waits on you with the database, the why and the SQL, and the job counts as waiting', () => {
    const job0 = understanding();
    const { job, effects } = drive(job0, finished('understand', asks(READ_FILE, job0)));
    expect(job.running).toBe(false);
    expect(job.stopped).toBeNull();
    expect(job.waiting).toEqual({
      kind: 'data-request',
      request: 'read',
      database: 'Techservices',
      why: 'count the old members',
      sql: "SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old'",
    });
    expect(waitsOnYou(job)).toBe(true);
    expect(waitItems(job).map((i) => i.kind)).toEqual(['data-request']);
    expect(waitLabel(waitItems(job)[0]!)).toBe('Waiting on you: Run this read query on Techservices');
    expect(describeWait(job.waiting!)).toContain('Run this read query on Techservices');
    expect(effects.map((e) => e.type)).toEqual(['Notify']);
    // Nothing else the step wrote is acted on yet: no brief was needed.
    expect(job.step).toBe('understand');
    expect(job.stepSessionId).toBe('A');
  });

  it('comes first, whatever else the step wrote, for any step that may ask', () => {
    for (const step of ['understand', 'plan', 'build', 'fix'] as const) {
      const job0: Job = { ...understanding(), step, stage: step === 'understand' ? 'understanding' : 'building', running: true };
      const { job } = drive(job0, finished(step, { ...asks(READ_FILE, job0), hasChanges: true, briefExists: true, planExists: true }));
      expect(job.waiting?.kind, step).toBe('data-request');
    }
  });

  it('a request the runner refused stops the step with the reasons, and the file goes', () => {
    const { job, effects } = drive(understanding(), finished('understand', { dataRequest: { refused: ['DELETE is not allowed in a read card: it is SELECT only', 'SELECT * is unbounded'] } }));
    expect(job.waiting).toBeNull();
    expect(job.stopped?.reason).toContain('data request was refused');
    expect(job.stopped?.reason).toContain('DELETE is not allowed in a read card');
    expect(job.stopped?.reason).toContain('SELECT * is unbounded');
    expect(types(effects)).toContain('DropDataRequest');
    // Resume tells the step why, on its own session.
    const resumed = transition(job, { type: 'Resume' }, T1);
    expect(resumed.effects).toContainEqual({ type: 'RunStep', step: 'understand', session: { mode: 'resume', sessionId: 'A' }, message: expect.stringContaining('data request was refused') });
  });

  it('a step that wrote no request goes on as before', () => {
    const { job } = drive(understanding(), finished('understand', { dataRequest: null, briefExists: true, doneWhenExists: true, visibleChange: false, triage: { outcome: 'change', why: 'x' } }));
    // A ticket job's claim comes first, as it always did: no data card, no stop.
    expect(job.waiting).toEqual({ kind: 'claim-first' });
    expect(job.stopped).toBeNull();
  });
});

describe('a fix is offered only after an answered read (check 3)', () => {
  it('a fix with no read answered is refused; after "I ran this" on a read it raises the fix card', () => {
    const job0 = understanding();
    expect(asks(FIX_FILE, job0).dataRequest).toEqual({ refused: [expect.stringContaining('read card')] });
    const stopped = drive(job0, finished('understand', asks(FIX_FILE, job0))).job;
    expect(stopped.stopped?.reason).toContain('a read card');
    expect(stopped.waiting).toBeNull();

    const waiting = drive(job0, finished('understand', asks(READ_FILE, job0))).job;
    const answered = drive(waiting, { type: 'DataRan', result: 'Count\n2', by: 'Nick Ward' }).job;
    expect(fixOffered(answered)).toBe(true);
    expect(answered.step).toBe('understand');
    const fix = drive(answered, finished('understand', asks(FIX_FILE, answered))).job;
    expect(fix.waiting).toMatchObject({ kind: 'data-request', request: 'fix', database: 'Techservices' });
    expect(waitsOnYou(fix)).toBe(true);
    expect(waitLabel(waitItems(fix)[0]!)).toBe('Waiting on you: Run this FIX on Techservices');
  });
});

describe('"I ran this" (check 8)', () => {
  const waiting = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job => {
    const job0 = understanding(over);
    return drive(job0, finished('understand', asks(READ_FILE, job0))).job;
  };

  it('records who, when and the ticket key, clears the wait and resumes the same step on its session', () => {
    const { job, effects, rejected } = drive(waiting(), { type: 'DataRan', result: 'Count\n42', by: 'Nick Ward' });
    expect(rejected).toBeNull();
    expect(job.dataRuns).toEqual([{ at: T1, by: 'Nick Ward', ticketKey: 'ND-9', kind: 'read', database: 'Techservices', lines: 2, masked: 0, cut: false }]);
    expect(job.waiting).toBeNull();
    expect(job.running).toBe(true);
    expect(job.step).toBe('understand');
    expect(job.stepSessionId).toBe('A');
    const run = effects.find((e) => e.type === 'RunStep');
    expect(run).toMatchObject({ type: 'RunStep', step: 'understand', session: { mode: 'resume', sessionId: 'A' } });
    expect(types(effects)).toContain('DropDataRequest');
    // The message says it is live data, and the result is in it.
    const message = (run as Extract<Effect, { type: 'RunStep' }>).message ?? '';
    expect(message).toContain('live data, not test data');
    expect(message).toContain('emails and phone numbers masked');
    expect(message).toContain('Count\n42');
  });

  it('masks what the step is sent, and says how much', () => {
    const { job, effects } = drive(waiting(), { type: 'DataRan', result: 'Email\njo.bloggs@example.com\n+44 7700 900123', by: 'Nick' });
    const message = (effects.find((e) => e.type === 'RunStep') as Extract<Effect, { type: 'RunStep' }>).message ?? '';
    expect(message).not.toContain('jo.bloggs');
    expect(message).not.toContain('7700');
    expect(message).toContain('[email]');
    expect(message).toContain('[phone]');
    expect(job.dataRuns?.[0]).toMatchObject({ masked: 2 });
    // The result itself is never kept on the job.
    expect(JSON.stringify(job)).not.toContain('[email]');
  });

  it('records no ticket key (null) when the job has none, and "you" for a blank by', () => {
    const job = drive(waiting({ kind: 'build', ticketKey: null }), { type: 'DataRan', result: 'x', by: '  ' }).job;
    expect(job.dataRuns?.[0]).toMatchObject({ by: 'you', ticketKey: null });
  });

  it('records a cut paste as cut', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `r${i}`).join('\n');
    const job = drive(waiting(), { type: 'DataRan', result: rows, by: 'Nick' }).job;
    expect(job.dataRuns?.[0]).toMatchObject({ lines: 200, cut: true });
  });

  it.each([
    ['a connection string', 'Server=db;Database=x;User Id=sa;Password=hunter2;'],
    ['a password', 'password=hunter2'],
    ['a token', 'Bearer abcdefghijklmnop12345'],
  ])('refuses a paste holding %s: the wait stays with the reason, nothing is recorded or sent', (_n, paste) => {
    const before = waiting();
    const { job, effects, rejected } = drive(before, { type: 'DataRan', result: `Id\n1\n${paste}`, by: 'Nick' });
    expect(rejected).toBeNull();
    expect(effects).toEqual([]);
    expect(job.dataRuns ?? []).toEqual([]);
    expect(job.running).toBe(false);
    expect(job.waiting).toMatchObject({ kind: 'data-request', refused: expect.stringContaining('nothing was kept') });
    expect(waitsOnYou(job)).toBe(true);
    expect(JSON.stringify(job)).not.toContain('hunter2');
    // A clean paste afterwards goes through, and the old reason is gone.
    const again = drive(job, { type: 'DataRan', result: 'Id\n1', by: 'Nick' }).job;
    expect(again.waiting).toBeNull();
    expect(again.dataRuns).toHaveLength(1);
  });

  it('is rejected with no data-request wait', () => {
    const t = transition(understanding(), { type: 'DataRan', result: 'x', by: 'Nick' }, T1);
    expect(t.rejected).toBe('no data request is waiting');
    expect(transition(newJob(), { type: 'DataRan', result: 'x', by: 'Nick' }, T1).rejected).not.toBeNull();
    const question = drive(understanding(), { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which?' } }).job;
    expect(transition(question, { type: 'DataRan', result: 'x', by: 'Nick' }, T1).rejected).not.toBeNull();
  });

  it('can be cancelled like any wait', () => {
    expect(transition(waiting(), { type: 'Cancel' }, T1).rejected).toBeNull();
  });
});
