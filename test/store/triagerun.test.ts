import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunItem, type TriageRun, newItem } from '../../src/core/triagerun.js';
import { Store } from '../../src/store/store.js';

const run = (id: string, createdAt: string): TriageRun => ({ id, createdAt, maxTickets: 5, maxSpend: 2.5, state: 'running', endReason: null, endedAt: null });

let folder: string | null = null;
afterEach(() => {
  if (folder !== null) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  folder = null;
});

describe('the triage run tables (check 12)', () => {
  it('keeps runs oldest first and a run’s items in the order the keys were given, replacing a row by its key', () => {
    const store = new Store(':memory:');
    store.saveTriageRun(run('b', '2026-12-29T10:00:00Z'));
    store.saveTriageRun(run('a', '2026-12-29T09:00:00Z'));
    expect(store.triageRuns().map((r) => r.id)).toEqual(['a', 'b']);

    store.saveTriageItem(newItem('a', 'ND-2', 1));
    store.saveTriageItem(newItem('a', 'ND-1', 0));
    store.saveTriageItem(newItem('b', 'ND-9', 0));
    expect(store.triageItems('a').map((i) => i.key)).toEqual(['ND-1', 'ND-2']);

    const changed: RunItem = { ...newItem('a', 'ND-1', 0), state: 'done', jobId: 'job-1', correction: { verdict: 'reply', nextStep: 'x' }, light: { result: 'cannot-tell', why: 'y' } };
    store.saveTriageItem(changed);
    expect(store.triageItems('a')).toHaveLength(2);
    expect(store.triageItems('a')[0]).toEqual(changed);
    store.saveTriageRun({ ...run('a', '2026-12-29T09:00:00Z'), state: 'ended', endReason: 'stopped: by you', endedAt: '2026-12-29T09:30:00Z' });
    expect(store.triageRuns()).toHaveLength(2);
    expect(store.triageRuns()[0]).toMatchObject({ state: 'ended', endReason: 'stopped: by you' });
    store.close();
  });

  it('reads back identically from a new Store over the same file', () => {
    folder = mkdtempSync(join(tmpdir(), 'work-loop-triagerun-store-'));
    const file = join(folder, 'jobs.sqlite');
    const first = new Store(file);
    first.saveTriageRun(run('a', '2026-12-29T09:00:00Z'));
    const item: RunItem = { ...newItem('a', 'ND-1', 0), state: 'queued', title: 'Export drops a row', status: 'To Do', created: '2026-01-01T00:00:00Z', blockers: ['ND-7'] };
    first.saveTriageItem(item);
    first.close();
    const second = new Store(file);
    expect(second.triageRuns()).toEqual([run('a', '2026-12-29T09:00:00Z')]);
    expect(second.triageItems('a')).toEqual([item]);
    second.close();
  });

  it('answers quietly once closed, as every other call does', () => {
    const store = new Store(':memory:');
    store.close();
    expect(() => store.saveTriageRun(run('a', 'x'))).not.toThrow();
    expect(() => store.saveTriageItem(newItem('a', 'ND-1', 0))).not.toThrow();
    expect(store.triageRuns()).toEqual([]);
    expect(store.triageItems('a')).toEqual([]);
  });
});
