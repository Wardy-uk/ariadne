// Cost telemetry in the store (done-when 1 to 4): tokens and per-model usage from a result event are kept on the
// step_runs row; a run with no result event keeps null (never 0); an older database keeps its rows.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { jobCostTable } from '../../src/core/cost.js';
import { parseEvent } from '../../src/runner/claude.js';
import { Store } from '../../src/store/store.js';

const fixture = (name: string): string => readFileSync(new URL(`../runner/fixtures/${name}`, import.meta.url), 'utf8').trim();
const resultOf = (line: string) => {
  const e = parseEvent(line);
  if (e?.type !== 'result') throw new Error('not a result event');
  return e.result;
};

describe('tokens and per-model usage on a step run', () => {
  it('keeps the four token counts and the per-model cost of a real result event, and reads them back', () => {
    const store = new Store(':memory:');
    const id = store.startRun('j', 'build', 'S', '2026-12-17T10:00:00.000Z');
    const r = resultOf(fixture('result-event.jsonl'));
    store.endRun(id, '2026-12-17T10:01:00.000Z', 'finished', { durationMs: r.durationMs, numTurns: r.numTurns, costUsd: r.costUsd, usage: r.usage, modelUsage: r.modelUsage });
    const run = store.runsFor('j')[0];
    expect(run).toMatchObject({ inputTokens: 2, outputTokens: 5, cacheCreationTokens: 1166, cacheReadTokens: 1174, costUsd: 0.0048354 });
    expect(run?.modelUsage).toEqual({ 'claude-sonnet-5-5': { costUsd: 0.0048354, input: 2, output: 5, cacheCreation: 1166, cacheRead: 1174 } });
    expect(store.allRuns()).toHaveLength(1);
  });

  it('keeps both models, each with its own cost, when a step used two', () => {
    const store = new Store(':memory:');
    const id = store.startRun('j', 'review', 'S', '2026-12-17T10:00:00.000Z');
    const modelUsage = {
      'claude-opus-5-5': { costUsd: 0.5, input: 10, output: 20, cacheCreation: 30, cacheRead: 40 },
      'claude-haiku-5-5': { costUsd: 0.05, input: 1, output: 2, cacheCreation: 3, cacheRead: 4 },
    };
    store.endRun(id, '2026-12-17T10:01:00.000Z', 'finished', { costUsd: 0.55, usage: { input: 11, output: 22, cacheCreation: 33, cacheRead: 44 }, modelUsage });
    expect(store.runsFor('j')[0]?.modelUsage).toEqual(modelUsage);
  });

  it('stores null, never 0, for a run that ended with no result event, and the table shows a dash', () => {
    const store = new Store(':memory:');
    const id = store.startRun('j', 'build', 'S', '2026-12-17T10:00:00.000Z');
    store.endRun(id, '2026-12-17T10:01:00.000Z', 'stopped');
    const run = store.runsFor('j')[0];
    expect(run).toMatchObject({ inputTokens: null, outputTokens: null, cacheCreationTokens: null, cacheReadTokens: null, modelUsage: null, costUsd: null });
    const row = jobCostTable(store.runsFor('j')).rows[0];
    expect(row).toMatchObject({ tokensIn: null, tokensOut: null, tokensCache: null, costUsd: null, incomplete: true });
  });

  it('reads a model_usage column that is not JSON as null', () => {
    const store = new Store(':memory:');
    const id = store.startRun('j', 'build', 'S', 'T0');
    (store as unknown as { db: DatabaseSync }).db.prepare('UPDATE step_runs SET model_usage = ? WHERE id = ?').run('{not json', id);
    expect(store.runsFor('j')[0]?.modelUsage).toBeNull();
  });
});

describe('the migration', () => {
  it('keeps every existing row, reads its new fields as null, and changes nothing when run twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-cost-'));
    const file = join(dir, 'jobs.sqlite');
    try {
      const old = new DatabaseSync(file);
      old.exec(`CREATE TABLE step_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
        pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT, api_key_source TEXT, outcome TEXT,
        duration_ms INTEGER, num_turns INTEGER, cost_usd REAL, claude_path TEXT, claude_version TEXT,
        model TEXT, effort TEXT, model_used TEXT)`);
      old.prepare("INSERT INTO step_runs (job_id, step, session_id, started_at, ended_at, outcome, duration_ms, num_turns, cost_usd) VALUES ('j', 'build', 'S', 'T0', 'T1', 'finished', 5000, 3, 1.25)").run();
      old.close();
      const first = new Store(file);
      const before = first.runsFor('j');
      expect(before).toEqual([
        expect.objectContaining({ step: 'build', costUsd: 1.25, numTurns: 3, durationMs: 5000, model: null, effort: null, inputTokens: null, outputTokens: null, cacheCreationTokens: null, cacheReadTokens: null, modelUsage: null }),
      ]);
      first.close();
      const second = new Store(file);
      expect(second.runsFor('j')).toEqual(before);
      second.close();
      const db = new DatabaseSync(file);
      const names = (db.prepare('PRAGMA table_info(step_runs)').all() as { name: string }[]).map((c) => c.name);
      expect(names.filter((n) => n === 'input_tokens')).toHaveLength(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
