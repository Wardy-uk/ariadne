// New project's keep going starts off, even when the name was used before by a project whose file has since gone and
// whose switch row is still in the store.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { type AddJob, Projects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;
const REPOS = [{ name: 'r1', path: 'C:/r/r1' }];
const BRIEF = 'C:/vault/Projects/Tally/brief.md';
const isFile = (path: string): boolean => path === BRIEF;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-new-project-kg-'));
  store = new Store(join(dir, 'jobs.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it("a new project's keep going is off, even with a name an old project with keep going on once had", async () => {
  // An earlier project called Tally had keep going switched on; its file was then removed.
  store.setKeepGoing('Tally', true, '2026-12-01T10:00:00.000Z');
  const add: AddJob = async (input) => {
    const job = createJob({ ...input, baseBranch: '' }, '2026-12-12T10:00:00.000Z');
    store.saveJob(job);
    return job;
  };
  const p = new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date('2026-12-12T10:00:00Z'), newId: () => 'job-plan1' });
  expect(await p.createAndPlan('Tally', 'Track the money', BRIEF, '', isFile)).toBeNull();
  expect(p.view('Tally')!.keepGoing).toBe(false);
});
