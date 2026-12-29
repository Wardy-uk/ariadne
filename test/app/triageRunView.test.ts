import { describe, expect, it } from 'vitest';
import { READ_FIRST_FROM, type SearchChoices, choicesNeedRead, countLine, readFirstNote, searchKey, searchOf, searchReady, tickedKeys, triageRunsPanelOf } from '../../src/app/triageRunView.js';
import { triageSearchJql } from '../../src/core/triagerun.js';
import { type Job, createJob } from '../../src/core/job.js';
import { parseVerdict } from '../../src/core/triage.js';
import { type RunItem, type TriageRun, newItem } from '../../src/core/triagerun.js';
import { CTL_VERBS, RULES, allowed, refusalOf, ruleOfCommand } from '../../src/core/reach.js';

const T0 = '2026-12-29T09:00:00.000Z';
const run = (over: Partial<TriageRun> = {}): TriageRun => ({ id: 'r1', createdAt: T0, maxTickets: 10, maxSpend: 5, state: 'running', endReason: null, endedAt: null, ...over });
const item = (key: string, over: Partial<RunItem> = {}): RunItem => ({ ...newItem('r1', key, 0), created: '2026-01-01T00:00:00Z', title: `Title of ${key}`, status: 'To Do', ...over });

const v = parseVerdict('Verdict: code fix\nConfidence: high\nNext step: Hand it to dev.\n\n## Evidence\n\n- a\n');
const doneJob = (): Job => ({
  ...createJob({ id: 'job-1', request: 'Triage ND-1', kind: 'triage', ticketKey: 'ND-1', repoPath: '', baseBranch: '', bulk: true }, T0),
  stage: 'done',
  outcome: { kind: 'verdict', at: T0, summary: 's', verdict: 'ok' in v ? v.ok : (undefined as never) },
});

const panel = (r: TriageRun, items: RunItem[], jobs: Job[] = [], hold: string | null = null) => triageRunsPanelOf([r], () => items, jobs, () => [], hold);

describe('the review list (check 10)', () => {
  it('shows one row per key, oldest first, with key, title, status and outcome', () => {
    const rows = panel(run(), [
      item('ND-2', { created: '2026-02-01T00:00:00Z', state: 'queued' }),
      item('ND-1', { state: 'done', jobId: 'job-1' }),
      item('NT-3', { created: null, state: 'not-started' }),
      item('ND-4', { state: 'review-chase', created: '2026-03-01T00:00:00Z' }),
      item('ND-5', { state: 'skipped', created: '2026-04-01T00:00:00Z', reason: 'Skipped: has a job (old-1)', jobId: 'old-1' }),
      item('ND-6', { state: 'parked', created: '2026-05-01T00:00:00Z', reason: 'asked: Which?', jobId: 'job-6' }),
    ], [doneJob()]).runs[0]?.rows;
    expect(rows?.map((r) => r.key)).toEqual(['ND-1', 'ND-2', 'ND-4', 'ND-5', 'ND-6', 'NT-3']);
    expect(rows?.[0]).toMatchObject({ title: 'Title of ND-1', status: 'To Do', outcome: 'code fix · high confidence · Hand it to dev.', jobId: 'job-1', canApprove: true, canSkip: true });
    expect(rows?.map((r) => r.outcome.split(':')[0])).toEqual(['code fix · high confidence · Hand it to dev.', 'Waiting its turn', 'Review chase (To Peer Review)', 'Skipped', 'Parked', 'Not started']);
    expect(rows?.[1]).toMatchObject({ canApprove: false, canSkip: false });
    // A parked or chased ticket can be skipped, never approved: there is no verdict to approve.
    expect(rows?.[2]).toMatchObject({ canApprove: false, canSkip: true });
    expect(rows?.[4]).toMatchObject({ canApprove: false, canSkip: true, jobId: 'job-6' });
  });

  it('says what Nick did, and that an approved row is drafted when the run ends', () => {
    const running = panel(run(), [item('ND-1', { state: 'done', jobId: 'job-1', review: 'approved' })], [doneJob()]).runs[0]?.rows[0];
    expect(running).toMatchObject({ decided: 'Approved', note: 'Draft follows when the run ends', canApprove: false, canSkip: false });
    const ended = panel(run({ state: 'ended', endReason: 'finished: every key worked' }), [item('ND-1', { state: 'done', jobId: 'job-1', review: 'approved', drafted: true })], [doneJob()]).runs[0]?.rows[0];
    expect(ended).toMatchObject({ decided: 'Approved', note: '' });
    const corrected = panel(run(), [item('ND-1', { state: 'done', jobId: 'job-1', review: 'approved', correction: { verdict: 'reply', nextStep: 'Reply.' } })], [doneJob()]).runs[0]?.rows[0];
    expect(corrected).toMatchObject({ decided: 'Approved with correction', outcome: 'reply · high confidence · Reply.' });
    expect(corrected?.verdict?.original).toEqual({ verdict: 'code-fix', nextStep: 'Hand it to dev.' });
    expect(panel(run(), [item('ND-1', { state: 'parked', review: 'skipped' })]).runs[0]?.rows[0]).toMatchObject({ decided: 'Skipped by you', canSkip: false });
  });

  it('puts the run in one line, shows Start only with no run going, and carries the hold', () => {
    const going = panel(run(), [item('ND-1', { state: 'running', jobId: 'job-1' })]);
    expect(going.active).toBe(true);
    expect(going.runs[0]).toMatchObject({ line: 'Running · 1 of 10 tickets · $0.00 of $5.00', active: true });
    const over = panel(run({ state: 'ended', endReason: 'stopped: by you' }), [], [], 'twg is not confirmed');
    expect(over.active).toBe(false);
    expect(over.hold).toBe('twg is not confirmed');
    expect(over.runs[0]?.line).toMatch(/^Stopped: by you/);
    expect(over.defaults).toEqual({ maxTickets: 10, maxSpend: 5 });
  });

  it('shows the newest three runs, newest first', () => {
    const many = [1, 2, 3, 4].map((n) => run({ id: `r${n}`, state: 'ended', endReason: 'finished: every key worked' }));
    expect(triageRunsPanelOf(many, () => [], [], () => [], null).runs.map((r) => r.id)).toEqual(['r4', 'r3', 'r2']);
  });
});

describe('the ctl verbs and the rule table (check 14)', () => {
  it('start, stop, approve and skip are laptop-only acts; list reads, from the laptop, the MCP server and the chat', () => {
    expect(CTL_VERBS['triage-run']).toBeDefined();
    for (const rest of [['start', '5', '2', 'ND-1'], ['stop'], ['approve', 'r1', 'ND-1'], ['skip', 'r1', 'ND-1']]) {
      const id = ruleOfCommand('triage-run', rest);
      expect(id).toBe('triage-run');
      expect(RULES['triage-run'].tier).toBe('act');
    }
    expect(RULES['read-triage-run'].tier).toBe('read');
    expect(allowed('laptop', 'triage-run')).toBe(true);
    for (const place of ['mcp', 'chat', 'phone'] as const) expect(allowed(place, 'triage-run')).toBe(false);
    for (const rest of [[], ['list']]) expect(ruleOfCommand('triage-run', rest)).toBe('read-triage-run');
    for (const place of ['laptop', 'mcp', 'chat'] as const) expect(allowed(place, 'read-triage-run')).toBe(true);
    expect(allowed('phone', 'read-triage-run')).toBe(false);
    expect(refusalOf('mcp', ruleOfCommand('triage-run', ['start']), 'triage-run')).toContain('not allowed from the MCP server');
    expect(refusalOf('chat', ruleOfCommand('triage-run', ['stop']), 'triage-run')).toContain('not allowed');
    expect(refusalOf('mcp', ruleOfCommand('triage-run', ['list']), 'triage-run', 'read')).toBeNull();
  });
});

describe('the list a search shows before a run (check 9)', () => {
  const rows = ['ND-1', 'ND-2', 'ND-3'].map((key) => ({ key }));

  it('sends the ticked keys only, in the order of the list: unticking removes a key', () => {
    expect(tickedKeys(rows, new Set())).toEqual(['ND-1', 'ND-2', 'ND-3']);
    expect(tickedKeys(rows, new Set(['ND-2']))).toEqual(['ND-1', 'ND-3']);
  });

  it('Tick all and Untick all: none unticked sends every key, all unticked sends none (Start is off at 0)', () => {
    expect(tickedKeys(rows, new Set())).toHaveLength(3);
    expect(tickedKeys(rows, new Set(rows.map((r) => r.key)))).toEqual([]);
  });

  it('the count line is the number of matches, and says when the list was cut at the cap', () => {
    expect(countLine(37, false)).toBe('37 tickets, oldest first');
    expect(countLine(1, false)).toBe('1 ticket, oldest first');
    expect(countLine(0, false)).toBe('0 tickets, oldest first');
    expect(countLine(1000, true)).toMatch(/^First 1000 tickets, oldest first: there are more/);
  });

  it('says each ticket is read first only once the list is long', () => {
    expect(readFirstNote(READ_FIRST_FROM)).toBe('');
    expect(readFirstNote(READ_FIRST_FROM + 1)).toMatch(/read once from Jira before the first one starts/);
  });

  const mine = (over: Partial<SearchChoices> = {}): SearchChoices => ({ source: 'mine', project: 'ND', value: '', ...over });

  it('Find is on when the search makes sense: By filter needs its project and value, My tickets does not', () => {
    expect(searchReady(mine())).toBe(true);
    expect(searchReady(mine({ project: 'both' }))).toBe(true);
    expect(searchReady(mine({ value: 'Chapter X' }))).toBe(true);
    expect(searchReady(mine({ source: 'filter' }))).toBe(false);
    expect(searchReady(mine({ source: 'filter', value: 'Chapter X' }))).toBe(true);
    expect(searchReady(mine({ source: 'filter', project: 'NT' }))).toBe(false);
    expect(searchReady(mine({ source: 'filter', project: 'NT', value: 'Gold' }))).toBe(true);
    expect(searchReady(mine({ source: 'filter', project: 'both', value: 'x' }))).toBe(false);
  });

  it('the dropdowns are read on opening a list form, and again after a failed read (the hold lifting), never while reading or once read', () => {
    expect(choicesNeedRead(false, null)).toBe(false);
    expect(choicesNeedRead(true, null)).toBe(true);
    expect(choicesNeedRead(true, 'reading')).toBe(false);
    expect(choicesNeedRead(true, { why: 'twg not checked yet this run' })).toBe(true);
    expect(choicesNeedRead(false, { why: 'twg not checked yet this run' })).toBe(false);
    expect(choicesNeedRead(true, { chapters: ['A'], tiers: ['T'] })).toBe(false);
  });

  it('a chapter goes with ND and a tier with NT, and both projects take neither', () => {
    expect(searchOf(mine({ value: 'A' }))).toEqual({ source: 'mine', projects: ['ND'], chapter: 'A', tier: null });
    expect(searchOf(mine({ project: 'NT', value: 'T' }))).toEqual({ source: 'mine', projects: ['NT'], chapter: null, tier: 'T' });
    expect(searchOf(mine({ project: 'both', value: 'A' }))).toEqual({ source: 'mine', projects: ['ND', 'NT'], chapter: null, tier: null });
    const q = triageSearchJql(searchOf(mine({ source: 'filter', value: 'Chapter X' })));
    expect(q).toBe('project = ND AND cf[15392] = "Chapter X" AND statusCategory != Done ORDER BY created ASC');
  });

  it('changing the source, the project or the dropdown changes the key a list is held under, so it clears', () => {
    const base = searchKey(mine({ value: 'A' }));
    expect(searchKey(mine({ value: 'A' }))).toBe(base);
    expect(searchKey(mine({ value: 'B' }))).not.toBe(base);
    expect(searchKey(mine({ project: 'NT', value: 'A' }))).not.toBe(base);
    expect(searchKey(mine({ source: 'filter', value: 'A' }))).not.toBe(base);
    // A value left behind under both projects doesn't count.
    expect(searchKey(mine({ project: 'both', value: 'A' }))).toBe(searchKey(mine({ project: 'both', value: '' })));
  });
});
