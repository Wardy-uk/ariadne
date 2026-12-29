// A run restarted in its reading phase, as main.ts starts it: `triageRuns.resume()` runs right after `runner.start()`, before
// `setup.start()` has checked twg, so `jiraHold()` is TWG_NOT_CHECKED at that moment and lifts a few seconds later.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TWG_NOT_CHECKED } from '../../src/core/account.js';
import { type Job, createJob } from '../../src/core/job.js';
import { newItem } from '../../src/core/triagerun.js';
import type { Exec } from '../../src/runner/exec.js';
import { TriageRuns } from '../../src/runner/triagerun.js';
import { Store } from '../../src/store/store.js';

let root: string;
let store: Store;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triagerun-hold-'));
  store = new Store(join(root, 'jobs.sqlite'));
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const twg: Exec = async (_file, args) => {
  const key = args[3] as string;
  const issue = { key, summary: `Summary of ${key}`, status: { name: 'To Do' }, created: '2026-01-01T00:00:00.000Z', assignee: null, issuelinks: [] };
  return { code: 0, stdout: JSON.stringify({ data: [issue] }), stderr: '' };
};

it('a run restarted while reading carries on once the start-up hold (twg not checked yet) lifts', async () => {
  // The app quit mid-read: ND-1 read and queued, ND-2 not read yet.
  store.saveTriageRun({ id: 'run-1', createdAt: '2026-12-29T00:00:00.000Z', maxTickets: 5, maxSpend: 5, state: 'reading', endReason: null, endedAt: null });
  store.saveTriageItem({ ...newItem('run-1', 'ND-1', 0), state: 'queued', title: 'One', status: 'To Do', created: '2026-01-01T00:00:00.000Z' });
  store.saveTriageItem(newItem('run-1', 'ND-2', 1));

  let hold: string | null = TWG_NOT_CHECKED;
  const added: string[] = [];
  const runs = new TriageRuns({
    store,
    add: async (input) => {
      added.push(input.ticketKey);
      const job: Job = createJob({ ...input }, '2026-12-29T00:00:01.000Z');
      store.saveJob(job);
      return job;
    },
    dispatch: () => null,
    exec: twg,
    accountHold: () => hold,
    jobId: (key) => `job-${key.toLowerCase()}`,
  });

  // main.ts's startUp: runner.start(), then triageRuns.resume(), with Setup not yet checked.
  runs.resume();
  await runs.settled();
  // Setup's first check confirms twg a moment later.
  hold = null;
  runs.resume();
  await runs.settled();

  expect(store.triageRuns()[0]?.state).not.toBe('ended');
  expect(added).toContain('ND-1');
  runs.halt();
});
