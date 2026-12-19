// Time in the store (18 Dec 2026): intervals are written and read back unchanged, the heartbeat and a run's usage reading
// are kept, an older database gains the new column, and after close() every call is quiet.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Interval } from '../../src/core/time.js';
import { Store } from '../../src/store/store.js';

const waiting: Interval = { jobId: 'j1', step: 'build', stage: 'building', clock: 'waiting', start: '2026-12-12T10:10:00.000Z', end: '2026-12-12T10:50:00.000Z', kind: 'approval', ref: 'a1' };
const machine: Interval = { jobId: 'j1', step: 'build', stage: 'building', clock: 'machine', start: '2026-12-12T10:00:00.000Z', end: '2026-12-12T10:10:00.000Z', kind: null, ref: '7' };
const attended: Interval = { jobId: 'j1', step: null, stage: 'review', clock: 'attended', start: '2026-12-12T10:20:00.000Z', end: '2026-12-12T10:30:00.000Z', kind: 'job', ref: null };
const gap: Interval = { jobId: null, step: null, stage: null, clock: 'gap', start: '2026-12-11T23:10:00.000Z', end: '2026-12-12T06:30:00.000Z', kind: 'off', ref: null };

describe('intervals', () => {
  it('are stored with their clock, start and end and read back unchanged, the three clocks of a job overlapping as written', () => {
    const store = new Store(':memory:');
    for (const i of [waiting, machine, attended, gap]) store.addInterval(i);
    const read = store.intervalsFor('j1').map(({ id: _id, ...rest }) => rest);
    expect(read).toEqual([machine, waiting, attended]);
    // A gap is no job's, and is still in the whole list.
    expect(store.allIntervals().map(({ id: _id, ...rest }) => rest)).toEqual([gap, machine, waiting, attended]);
    // They overlap (the attended stretch is inside the wait) and nothing was merged or subtracted.
    expect(store.intervalsFor('j1')).toHaveLength(3);
  });

  it('an open one has a null end until closed, and closing sets only its end', () => {
    const store = new Store(':memory:');
    const id = store.addInterval({ ...waiting, end: null });
    expect(store.openIntervals().map((i) => i.id)).toEqual([id]);
    store.closeInterval(id, '2026-12-12T11:00:00.000Z');
    expect(store.openIntervals()).toEqual([]);
    expect(store.intervalsFor('j1')[0]).toMatchObject({ ...waiting, end: '2026-12-12T11:00:00.000Z' });
  });

  it('the store has no function that totals one clock or all of them', () => {
    const names = Object.getOwnPropertyNames(Store.prototype);
    expect(names.filter((n) => /interval|heartbeat|usage/i.test(n)).sort()).toEqual(
      ['addInterval', 'allIntervals', 'closeInterval', 'intervalsFor', 'intervals', 'lastHeartbeat', 'openIntervals', 'setHeartbeat', 'setRunUsage'].sort(),
    );
  });
});

describe('the heartbeat and a run’s usage reading', () => {
  it('the heartbeat is null until one is written, and keeps only the latest', () => {
    const store = new Store(':memory:');
    expect(store.lastHeartbeat()).toBeNull();
    store.setHeartbeat('2026-12-12T10:00:00.000Z');
    store.setHeartbeat('2026-12-12T10:00:30.000Z');
    expect(store.lastHeartbeat()).toBe('2026-12-12T10:00:30.000Z');
  });

  it('the usage reading is stored with the run, and is null when none was read', () => {
    const store = new Store(':memory:');
    const a = store.startRun('j1', 'build', 'S1', '2026-12-12T10:00:00.000Z');
    const b = store.startRun('j1', 'review', 'S2', '2026-12-12T10:05:00.000Z');
    const reading = { at: '2026-12-12T10:04:00.000Z', windows: [{ key: 'five_hour', utilization: 0.42, resetsAt: 1_800_000_000 }] };
    store.endRun(a, '2026-12-12T10:04:00.000Z', 'finished');
    store.setRunUsage(a, JSON.stringify(reading));
    store.endRun(b, '2026-12-12T10:06:00.000Z', 'finished');
    store.setRunUsage(b, null);
    const [first, second] = store.runsFor('j1');
    expect(JSON.parse(first?.usage ?? 'null')).toEqual(reading);
    expect(second?.usage).toBeNull();
    expect(store.runOf(a)?.step).toBe('build');
    expect(store.runOf(999)).toBeNull();
  });

  it('a database made before time was kept gains the table and the column and keeps its runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-loop-time-store-'));
    try {
      const file = join(dir, 'old.sqlite');
      const old = new DatabaseSync(file);
      old.exec(`CREATE TABLE step_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
        pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, api_key_source TEXT, outcome TEXT, duration_ms INTEGER, num_turns INTEGER, cost_usd REAL);
        INSERT INTO step_runs (job_id, step, session_id, started_at) VALUES ('j1', 'build', 'S', '2026-12-12T10:00:00.000Z');`);
      old.close();
      const store = new Store(file);
      expect(store.runsFor('j1')[0]).toMatchObject({ step: 'build', usage: null });
      store.addInterval(machine);
      expect(store.allIntervals()).toHaveLength(1);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe('after close()', () => {
  it('every new time call is quiet: reads give nothing, writes write nothing, none throws', () => {
    const store = new Store(':memory:');
    const run = store.startRun('j1', 'build', 'S', '2026-12-12T10:00:00.000Z');
    store.close();
    expect(store.addInterval(machine)).toBe(0);
    expect(() => store.closeInterval(1, '2026-12-12T11:00:00.000Z')).not.toThrow();
    expect(() => store.setHeartbeat('2026-12-12T11:00:00.000Z')).not.toThrow();
    expect(() => store.setRunUsage(run, '{}')).not.toThrow();
    expect(store.openIntervals()).toEqual([]);
    expect(store.intervalsFor('j1')).toEqual([]);
    expect(store.allIntervals()).toEqual([]);
    expect(store.lastHeartbeat()).toBeNull();
    expect(store.runOf(run)).toBeNull();
  });
});
