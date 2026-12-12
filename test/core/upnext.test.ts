import { describe, expect, it } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { busyKeys, type Candidate, type Dismissal, pickNext } from '../../src/core/upnext.js';

const NOW = new Date('2026-12-12T10:00:00Z');

function c(key: string, over: Partial<Candidate> = {}): Candidate {
  return { key, summary: `Summary of ${key}`, status: 'To Do', priority: 'Normal', created: '2026-12-02T10:00:00Z', tier: 'unassigned', order: 0, overdueNt: null, ...over };
}

const pick = (cs: Candidate[], ds: Dismissal[] = [], busy: string[] = []) => pickNext(cs, ds, new Set(busy), NOW)?.candidate.key ?? null;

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
    expect(pickNext([c('ND-1', { tier: 'mine' }), c('ND-1', { tier: 'chapter' })], [], new Set(), NOW)?.candidate.tier).toBe('mine');
  });

  it('counts a ticket as busy while its job is short of Done', () => {
    const job = (ticketKey: string | null, stage: string) => ({ ticketKey, stage }) as unknown as Job;
    expect([...busyKeys([job('ND-1', 'building'), job('ND-2', 'done'), job(null, 'plan')])]).toEqual(['ND-1']);
  });

  it('gives its reason', () => {
    const s = pickNext([c('ND-1', { tier: 'mine', priority: 'Major', overdueNt: 'NT-9' })], [], new Set(), NOW);
    expect(s?.reason).toBe('Yours · Major · To Do · NT-9 is overdue an update · open 10 days');
    expect(pickNext([c('ND-2', { priority: null, created: '2026-12-12T08:00:00Z' })], [], new Set(), NOW)?.reason).toBe(
      'Unassigned · no priority set · To Do · opened today',
    );
  });
});
