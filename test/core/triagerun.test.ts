import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { parseVerdict } from '../../src/core/triage.js';
import {
  type RunItem,
  type TriageRun,
  blockersOf,
  classify,
  itemAfterJob,
  lightCheckOf,
  limitReached,
  newItem,
  nextAction,
  orderItems,
  parseCorrection,
  RUN_LIST_MAX,
  parseLimits,
  parseRunKeyList,
  parseRunKeys,
  parseTriageSearch,
  reviewOutcomeOf,
  runLine,
  spentOf,
  startedOf,
  triageSearchJql,
} from '../../src/core/triagerun.js';

const T0 = '2026-12-29T09:00:00.000Z';
const run = (over: Partial<TriageRun> = {}): TriageRun => ({ id: 'r1', createdAt: T0, maxTickets: 10, maxSpend: 5, state: 'running', endReason: null, endedAt: null, ...over });
const item = (key: string, over: Partial<RunItem> = {}): RunItem => ({ ...newItem('r1', key, 0), state: 'queued', created: '2026-01-01T00:00:00.000Z', ...over });
const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'j1', request: 'Triage ND-1', kind: 'triage', ticketKey: 'ND-1', repoPath: '', baseBranch: '', bulk: true }, T0), ...over });

describe('which keys a run takes', () => {
  it('takes ND and NT keys, once each, in any case and with any separator', () => {
    expect(parseRunKeys('nd-12, ND-12;NT-5\n nt-6')).toEqual(['ND-12', 'NT-5', 'NT-6']);
  });
  it('refuses another project, a blank list and more than 50, by name', () => {
    expect(parseRunKeys('ND-1 ABC-2')).toMatch(/'ABC-2' isn't an ND or NT/);
    expect(parseRunKeys('  ')).toMatch(/Paste one or more/);
    expect(parseRunKeys(Array.from({ length: 51 }, (_, i) => `ND-${i + 1}`).join(' '))).toMatch(/51 keys: 50 at most/);
  });
  it('checks the limits: a whole number of tickets above 0 and a spend above 0', () => {
    expect(parseLimits('10', '$5.50')).toEqual({ maxTickets: 10, maxSpend: 5.5 });
    expect(parseLimits('0', '5')).toMatch(/whole number/);
    expect(parseLimits('2.5', '5')).toMatch(/whole number/);
    expect(parseLimits('3', '0')).toMatch(/above 0/);
    expect(parseLimits('3', 'x')).toMatch(/above 0/);
  });
});

describe('what a key becomes before any model run (check 5, 6, 7)', () => {
  it('a key with a job is never run, whatever its status', () => {
    expect(classify('ND-1', 'To Do', true)).toBe('has-job');
    expect(classify('ND-1', 'To Peer Review', true)).toBe('has-job');
  });
  it('an ND in To Peer Review is a review chase; an NT in the same status is triaged like any other', () => {
    expect(classify('ND-1', 'To Peer Review', false)).toBe('review-chase');
    expect(classify('ND-1', 'to peer review', false)).toBe('review-chase');
    expect(classify('NT-1', 'To Peer Review', false)).toBe('triage');
  });
  it('Blocked and Waiting on Customer Care get the light check, compared without case', () => {
    expect(classify('ND-1', 'Blocked', false)).toBe('light');
    expect(classify('NT-1', 'waiting on customer care', false)).toBe('light');
    expect(classify('ND-1', 'In Progress', false)).toBe('triage');
  });
});

describe('oldest first (check 1)', () => {
  it('orders by created ascending, ties by key number, a missing date last, and never changes its input', () => {
    const items = [
      { key: 'ND-30', created: '2026-03-01T00:00:00Z' },
      { key: 'ND-12', created: '2026-01-01T00:00:00Z' },
      { key: 'NT-9', created: null },
      { key: 'ND-20', created: '2026-01-01T00:00:00Z' },
      { key: 'ND-2', created: '2026-02-01T00:00:00Z' },
    ];
    const before = JSON.stringify(items);
    expect(orderItems(items).map((i) => i.key)).toEqual(['ND-12', 'ND-20', 'ND-2', 'ND-30', 'NT-9']);
    expect(JSON.stringify(items)).toBe(before);
  });
});

describe('the light check (check 7)', () => {
  it('names the blockers that are still open, with the latest comment date', () => {
    const r = lightCheckOf('Blocked', [{ key: 'ND-9', status: 'In Progress' }, { key: 'ND-10', status: 'Done' }], '2026-12-20T10:00:00Z');
    expect(r.result).toBe('still-blocked');
    expect(r.why).toContain('ND-9 is In Progress');
    expect(r.why).toContain('latest comment 2026-12-20');
  });
  it('is blocker-resolved when every blocker is done', () => {
    expect(lightCheckOf('Waiting on Customer Care', [{ key: 'ND-9', status: 'Closed' }], null)).toMatchObject({ result: 'blocker-resolved' });
  });
  it("can't tell with no blocker, an unread blocker, or a ticket no longer blocked", () => {
    expect(lightCheckOf('Blocked', [], null).result).toBe('cannot-tell');
    expect(lightCheckOf('Blocked', [{ key: 'ND-9', status: null }], null)).toMatchObject({ result: 'cannot-tell', why: expect.stringContaining("couldn't read ND-9") });
    expect(lightCheckOf('In Progress', [{ key: 'ND-9', status: 'Done' }], null).result).toBe('cannot-tell');
  });
  it('reads blockers from "is blocked by" links only', () => {
    expect(blockersOf([{ type: 'is blocked by', key: 'ND-9' }, { type: 'relates to', key: 'ND-8' }, { type: 'is blocked by', key: 'ND-9' }])).toEqual(['ND-9']);
  });
});

describe('what a triage job means for its item', () => {
  it('a verdict is done; a question, a stop or a close parks it with why; a running job stays running', () => {
    const verdict = parseVerdict('Verdict: close\nConfidence: high\nNext step: Close it.\n\n## Evidence\n\n- a\n');
    expect(itemAfterJob(job({ outcome: { kind: 'verdict', at: T0, summary: 's', verdict: 'ok' in verdict ? verdict.ok : (undefined as never) } })).state).toBe('done');
    expect(itemAfterJob(job({ waiting: { kind: 'question', text: 'Which ticket?' } }))).toEqual({ state: 'parked', reason: 'asked: Which ticket?' });
    expect(itemAfterJob(job({ stopped: { reason: 'it broke' } }))).toEqual({ state: 'parked', reason: 'stopped: it broke' });
    expect(itemAfterJob(job({ closed: { reason: 'cancelled' } }))).toEqual({ state: 'parked', reason: 'closed: cancelled' });
    expect(itemAfterJob(job({ running: true }))).toEqual({ state: 'running', reason: null });
    expect(itemAfterJob(null)).toEqual({ state: 'running', reason: null });
  });
});

describe('the limits (checks 2 and 3)', () => {
  it('names the ticket limit, then the spend limit', () => {
    expect(limitReached(run({ maxTickets: 2 }), 2, 0)).toBe('stopped: ticket limit (2)');
    expect(limitReached(run({ maxSpend: 1 }), 1, 1.2)).toBe('stopped: spend limit ($1.00)');
    expect(limitReached(run({ maxTickets: 3, maxSpend: 5 }), 2, 4.99)).toBeNull();
  });
  it('only tickets with a triage job count toward the ticket limit', () => {
    const items = [item('ND-1', { state: 'done', jobId: 'a' }), item('ND-2', { state: 'skipped', jobId: 'old' }), item('ND-3', { state: 'review-chase' }), item('ND-4', { state: 'light' })];
    expect(startedOf(items)).toBe(1);
  });
  it('waits while a job runs, starts the oldest queued key, and ends naming the limit or "every key worked"', () => {
    const queued = [item('ND-5', { created: '2026-02-01T00:00:00Z' }), item('ND-6', { created: '2026-01-01T00:00:00Z' })];
    expect(nextAction(run(), [item('ND-1', { state: 'running', jobId: 'a' }), ...queued], 0)).toEqual({ do: 'wait' });
    expect(nextAction(run(), queued, 0)).toEqual({ do: 'start', key: 'ND-6' });
    expect(nextAction(run({ maxTickets: 1 }), [item('ND-1', { state: 'done', jobId: 'a' }), ...queued], 0)).toEqual({ do: 'end', reason: 'stopped: ticket limit (1)' });
    expect(nextAction(run({ maxSpend: 1 }), queued, 1.2)).toEqual({ do: 'end', reason: 'stopped: spend limit ($1.00)' });
    expect(nextAction(run(), [item('ND-1', { state: 'done', jobId: 'a' }), item('ND-2', { state: 'parked' })], 0)).toEqual({ do: 'end', reason: 'finished: every key worked' });
    expect(nextAction(run({ state: 'ended' }), queued, 0)).toEqual({ do: 'wait' });
  });
  it('spend is each job’s own cost, a resumed session’s running total counted once, and a run with no figure counts nothing', () => {
    const items = [item('ND-1', { state: 'done', jobId: 'a' }), item('ND-2', { state: 'skipped', jobId: 'old' })];
    const runs = (id: string) =>
      id === 'a'
        ? [
            { id: 1, sessionId: 's', costUsd: 0.5 },
            { id: 2, sessionId: 's', costUsd: 0.8 },
            { id: 3, sessionId: 't', costUsd: null },
          ]
        : [{ id: 9, sessionId: 'x', costUsd: 100 }];
    expect(spentOf(items, runs)).toBeCloseTo(0.8, 5);
  });
});

describe('the words', () => {
  it('says where a run is and how it ended', () => {
    expect(runLine(run({ state: 'reading' }), 0, 0)).toBe('Reading the tickets…');
    expect(runLine(run(), 3, 1.424)).toBe('Running · 3 of 10 tickets · $1.42 of $5.00');
    expect(runLine(run({ state: 'ended', endReason: 'stopped: ticket limit (10)' }), 10, 3)).toBe('Stopped: ticket limit (10) · 10 of 10 tickets · $3.00 of $5.00');
  });
  it('shows a verdict row with its verdict, confidence and next step, and the correction beside the original', () => {
    const v = parseVerdict('Verdict: code fix\nConfidence: low\nNext step: Hand it to dev.\n\n## Evidence\n\n- a\n');
    if (!('ok' in v)) throw new Error('verdict.md');
    const j = job({ outcome: { kind: 'verdict', at: T0, summary: 's', verdict: v.ok } });
    const plain = reviewOutcomeOf(item('ND-1', { state: 'done', jobId: 'j1' }), j);
    expect(plain.text).toBe('code fix · low confidence · Hand it to dev.');
    expect(plain.verdict?.original).toBeNull();
    const corrected = reviewOutcomeOf(item('ND-1', { state: 'done', jobId: 'j1', correction: { verdict: 'reply', nextStep: 'Reply with the steps.' } }), j);
    expect(corrected.text).toBe('reply · low confidence · Reply with the steps.');
    expect(corrected.verdict?.original).toEqual({ verdict: 'code-fix', nextStep: 'Hand it to dev.' });
    expect(reviewOutcomeOf(item('ND-2', { state: 'parked', reason: 'asked: Which?' }), null).text).toBe('Parked: asked: Which?');
    expect(reviewOutcomeOf(item('ND-3', { state: 'not-started' }), null).text).toBe('Not started');
    expect(reviewOutcomeOf(item('ND-4', { state: 'light', light: { result: 'cannot-tell', why: 'no blocker is linked' } }), null).text).toBe("Can't tell: no blocker is linked");
  });
  it('checks a correction: a next step, and a verdict word only if it is one of the six', () => {
    expect(parseCorrection('  Do   it ', undefined)).toEqual({ nextStep: 'Do it' });
    expect(parseCorrection('Do it', 'reply')).toEqual({ verdict: 'reply', nextStep: 'Do it' });
    expect(parseCorrection('Do it', 'shrug')).toMatch(/isn't one of the six/);
    expect(parseCorrection('  ', 'reply')).toMatch(/Type the next step/);
  });
});

describe('the search that finds the keys of a run (checks 1, 2 and 3)', () => {
  const jql = (s: Parameters<typeof triageSearchJql>[0]): string => {
    const out = triageSearchJql(s);
    if (typeof out !== 'string') throw new Error(out.refused);
    return out;
  };
  const refused = (s: Parameters<typeof triageSearchJql>[0]): string => {
    const out = triageSearchJql(s);
    if (typeof out === 'string') throw new Error(`not refused: ${out}`);
    return out.refused;
  };

  it('My tickets: the project, my assignee, open, oldest first', () => {
    const q = jql({ source: 'mine', projects: ['ND'] });
    expect(q).toBe('project = ND AND assignee = currentUser() AND statusCategory != Done ORDER BY created ASC');
    expect(jql({ source: 'mine', projects: ['NT'] })).toContain('project = NT');
    expect(jql({ source: 'mine', projects: ['ND', 'NT'] })).toBe('project in (ND, NT) AND assignee = currentUser() AND statusCategory != Done ORDER BY created ASC');
  });

  it('My tickets narrows ND by chapter and NT by tier, and refuses the wrong field for the project', () => {
    expect(jql({ source: 'mine', projects: ['ND'], chapter: 'Chapter C (DevOps)' })).toBe(
      'project = ND AND assignee = currentUser() AND cf[15392] = "Chapter C (DevOps)" AND statusCategory != Done ORDER BY created ASC',
    );
    expect(jql({ source: 'mine', projects: ['NT'], tier: 'T2' })).toContain('cf[12981] = "T2"');
    expect(refused({ source: 'mine', projects: ['NT'], chapter: 'Chapter A' })).toMatch(/chapter/i);
    expect(refused({ source: 'mine', projects: ['ND'], tier: 'T2' })).toMatch(/tier/i);
    expect(refused({ source: 'mine', projects: ['ND', 'NT'], chapter: 'Chapter A' })).toMatch(/chapter/i);
    expect(jql({ source: 'mine', projects: ['ND'], chapter: '  ', tier: null })).not.toContain('cf[');
  });

  it('By filter: one project and its value, every open match, no assignee and no Squad', () => {
    const nd = jql({ source: 'filter', projects: ['ND'], chapter: 'Chapter B' });
    expect(nd).toBe('project = ND AND cf[15392] = "Chapter B" AND statusCategory != Done ORDER BY created ASC');
    const nt = jql({ source: 'filter', projects: ['NT'], tier: 'Tier X' });
    expect(nt).toBe('project = NT AND cf[12981] = "Tier X" AND statusCategory != Done ORDER BY created ASC');
    for (const q of [nd, nt]) expect(q).not.toMatch(/assignee|squad|currentUser|15391/i);
  });

  it('By filter refuses a missing value, both projects, neither project and the other project\'s field', () => {
    expect(refused({ source: 'filter', projects: ['ND'] })).toMatch(/chapter/i);
    expect(refused({ source: 'filter', projects: ['ND'], chapter: '' })).toMatch(/chapter/i);
    expect(refused({ source: 'filter', projects: ['NT'], tier: null })).toMatch(/tier/i);
    expect(refused({ source: 'filter', projects: ['ND', 'NT'], chapter: 'Chapter A' })).toBeTruthy();
    expect(refused({ source: 'filter', projects: [] })).toMatch(/ND, NT/);
    expect(refused({ source: 'filter', projects: ['ND'], tier: 'T2' })).toMatch(/tier/i);
  });

  it('escapes a double quote and a backslash in a value, so it cannot add a clause; refuses a line break', () => {
    expect(jql({ source: 'filter', projects: ['ND'], chapter: 'A"B' })).toContain('cf[15392] = "A\\"B"');
    expect(jql({ source: 'filter', projects: ['ND'], chapter: 'A\\B' })).toContain('cf[15392] = "A\\\\B"');
    const sneaky = jql({ source: 'filter', projects: ['ND'], chapter: 'x" OR project = ZZ OR cf[1] = "y' });
    expect(sneaky).toContain('"x\\" OR project = ZZ OR cf[1] = \\"y"');
    expect(refused({ source: 'filter', projects: ['ND'], chapter: 'A\nB' })).toMatch(/one line/);
  });

  it('checks the shape the window sends', () => {
    expect(parseTriageSearch({ source: 'mine', projects: ['ND', 'ND', 'NT'], chapter: null })).toEqual({ source: 'mine', projects: ['ND', 'NT'], chapter: null, tier: null });
    expect(parseTriageSearch({ source: 'filter', projects: ['NT'], tier: 'T1' })).toEqual({ source: 'filter', projects: ['NT'], chapter: null, tier: 'T1' });
    for (const bad of [null, 'x', {}, { source: 'all', projects: ['ND'] }, { source: 'mine', projects: [] }, { source: 'mine', projects: ['ZZ'] }, { source: 'mine', projects: ['ND'], chapter: 5 }]) {
      expect(typeof parseTriageSearch(bad)).toBe('string');
    }
  });
});

describe('the keys ticked in a list (check 8)', () => {
  it('takes each ND or NT key once, in the order given, upper-cased, with no 50 cap', () => {
    const keys = Array.from({ length: 120 }, (_, i) => `nd-${i + 1}`);
    const got = parseRunKeyList([...keys, 'ND-1']);
    expect(got).toEqual(keys.map((k) => k.toUpperCase()));
    expect(parseRunKeys(keys.join(' '))).toBe("That's 120 keys: 50 at most in a run.");
  });

  it('refuses a bad key, an empty list, a non-list and one past the list cap', () => {
    expect(parseRunKeyList(['ND-1', 'XX-2'])).toBe("'XX-2' isn't an ND or NT ticket key, like ND-123");
    expect(parseRunKeyList([7])).toMatch(/isn't an ND or NT/);
    expect(parseRunKeyList([])).toBe('Tick at least one ticket.');
    expect(parseRunKeyList('ND-1')).toBe('No ticket keys were sent.');
    expect(parseRunKeyList(Array.from({ length: RUN_LIST_MAX + 1 }, (_, i) => `ND-${i + 1}`))).toMatch(/1000 at most/);
  });
});
