import { describe, expect, it } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { busyKeys, type Candidate, type Dismissal, pickNext } from '../../src/core/upnext.js';

const NOW = new Date('2026-12-12T10:00:00Z');

function c(key: string, over: Partial<Candidate> = {}): Candidate {
  return { key, summary: `Summary of ${key}`, status: 'To Do', priority: 'Normal', created: '2026-12-02T10:00:00Z', tier: 'unassigned', order: 0, overdueNt: null, ...over };
}

/** The ranking tests give the yes to others, so every tier can be suggested. */
const pick = (cs: Candidate[], ds: Dismissal[] = [], busy: string[] = []) => pickNext(cs, ds, new Set(busy), NOW, true).suggestion?.candidate.key ?? null;

describe('Up next asks before suggesting tickets not assigned to Nick', () => {
  it('suggests his own over a higher-priority unassigned or chapter ticket, and asks nothing', () => {
    const cs = [c('ND-3', { tier: 'chapter', priority: 'Blocker' }), c('ND-2', { priority: 'Blocker' }), c('ND-1', { tier: 'mine', priority: 'Normal' })];
    for (const allowed of [false, true]) {
      const p = pickNext(cs, [], new Set(), NOW, allowed);
      expect(p.suggestion?.candidate.key).toBe('ND-1');
      expect(p.othersWaiting).toBe(0);
    }
  });

  it('with none of his open and no yes, suggests nothing and says how many others wait', () => {
    const cs = [c('ND-1', { tier: 'mine' }), c('ND-2'), c('ND-3', { tier: 'chapter' })];
    expect(pickNext(cs.slice(1), [], new Set(), NOW, false)).toEqual({ suggestion: null, othersWaiting: 2 });
    expect(pickNext(cs, [{ key: 'ND-1', kind: 'skip', until: '2026-12-13T09:00:00Z' }], new Set(), NOW, false)).toEqual({ suggestion: null, othersWaiting: 2 });
    expect(pickNext(cs, [{ key: 'ND-1', kind: 'not-mine', until: null }], new Set(), NOW, false)).toEqual({ suggestion: null, othersWaiting: 2 });
    expect(pickNext(cs, [], new Set(['ND-1']), NOW, false)).toEqual({ suggestion: null, othersWaiting: 2 });
  });

  it('after the yes, suggests the best other, unassigned before chapter', () => {
    const p = pickNext([c('ND-3', { tier: 'chapter', priority: 'Blocker' }), c('ND-2', { priority: 'Minor' })], [], new Set(), NOW, true);
    expect(p.suggestion?.candidate.key).toBe('ND-2');
    expect(p.othersWaiting).toBe(0);
  });

  it('with nothing open in any tier, suggests nothing and asks nothing, with or without the yes', () => {
    for (const allowed of [false, true]) {
      expect(pickNext([], [], new Set(), NOW, allowed)).toEqual({ suggestion: null, othersWaiting: 0 });
      expect(pickNext([c('ND-1')], [{ key: 'ND-1', kind: 'not-mine', until: null }], new Set(), NOW, allowed)).toEqual({ suggestion: null, othersWaiting: 0 });
    }
  });
});

describe('Up next picks', () => {
  it('Nick\'s own first, then unassigned, then his Chapter\'s, whatever their priority', () => {
    expect(pick([c('ND-3', { tier: 'chapter', priority: 'Blocker' }), c('ND-2', { priority: 'Critical' }), c('ND-1', { tier: 'mine', priority: 'Minor' })])).toBe('ND-1');
    expect(pick([c('ND-3', { tier: 'chapter', priority: 'Blocker' }), c('ND-2', { priority: 'Minor' })])).toBe('ND-2');
  });

  it('within a tier: priority, then a linked NT overdue an update, then ND\'s own order', () => {
    expect(pick([c('ND-1', { priority: 'Major', order: 0 }), c('ND-2', { priority: 'Critical', order: 1 })])).toBe('ND-2');
    expect(pick([c('ND-1', { order: 0 }), c('ND-2', { order: 1, overdueNt: 'NT-9' })])).toBe('ND-2');
    expect(pick([c('ND-1', { order: 1 }), c('ND-2', { order: 0 })])).toBe('ND-2');
  });

  it('counts an unset priority as Normal', () => {
    expect(pick([c('ND-1', { priority: null, order: 0 }), c('ND-2', { priority: 'Major', order: 1 })])).toBe('ND-2');
    expect(pick([c('ND-1', { priority: 'Minor', order: 0 }), c('ND-2', { priority: null, order: 1 })])).toBe('ND-2');
  });

  it('leaves out a skip for 24 hours, a Not mine for good, and a ticket a job is on', () => {
    const cs = [c('ND-1', { order: 0 }), c('ND-2', { order: 1 })];
    expect(pick(cs, [{ key: 'ND-1', kind: 'skip', until: '2026-12-13T09:00:00Z' }])).toBe('ND-2');
    expect(pick(cs, [{ key: 'ND-1', kind: 'skip', until: '2026-12-12T09:59:00Z' }])).toBe('ND-1');
    expect(pick(cs, [{ key: 'ND-1', kind: 'not-mine', until: null }])).toBe('ND-2');
    expect(pick(cs, [], ['ND-1'])).toBe('ND-2');
    expect(pick([c('ND-1')], [{ key: 'ND-1', kind: 'not-mine', until: null }])).toBeNull();
  });

  it('takes a ticket found in two tiers at its better one', () => {
    expect(pickNext([c('ND-1', { tier: 'mine' }), c('ND-1', { tier: 'chapter' })], [], new Set(), NOW, false).suggestion?.candidate.tier).toBe('mine');
  });

  it('counts a ticket as busy while its job is short of Done', () => {
    const job = (ticketKey: string | null, stage: string) => ({ ticketKey, stage }) as unknown as Job;
    expect([...busyKeys([job('ND-1', 'building'), job('ND-2', 'done'), job(null, 'plan')])]).toEqual(['ND-1']);
  });

  it('gives its reason', () => {
    const s = pickNext([c('ND-1', { tier: 'mine', priority: 'Major', overdueNt: 'NT-9' })], [], new Set(), NOW, false).suggestion;
    expect(s?.reason).toBe('Yours · Major · To Do · NT-9 is overdue an update · open 10 days');
    expect(pickNext([c('ND-2', { priority: null, created: '2026-12-12T08:00:00Z' })], [], new Set(), NOW, true).suggestion?.reason).toBe(
      'Unassigned · no priority set · To Do · opened today',
    );
  });
});

describe('a ticket split into parts in a project', () => {
  const holder = (tickets: (string | undefined)[]) => ({ name: 'Ariadne', phases: [{ jobs: tickets.map((ticket, i) => ({ id: `D${i + 1}`, ticket })) }] });

  it('is not suggested once any part is on a project, whichever part it is, while a ticket in no project still is', () => {
    const projects = [holder(['ND-1', 'ND-1', undefined])];
    const busy = busyKeys([], projects);
    expect([...busy]).toContain('ND-1');
    const cs = [c('ND-1', { tier: 'mine', order: 0 }), c('ND-2', { tier: 'mine', order: 1 })];
    expect(pickNext(cs, [], busy, NOW, true).suggestion?.candidate.key).toBe('ND-2');
    // Even one part makes it busy, and a lower-case key in the file matches Jira's.
    expect(pickNext([c('ND-1', { tier: 'mine' })], [], busyKeys([], [holder(['nd-1'])]), NOW, true).suggestion).toBeNull();
    expect(pickNext([c('ND-3', { tier: 'mine' })], [], busyKeys([], projects), NOW, true).suggestion?.candidate.key).toBe('ND-3');
  });
});
