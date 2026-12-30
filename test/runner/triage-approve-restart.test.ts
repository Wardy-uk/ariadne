// A bulk triage's code fix approved from the review list, when the app stops before its carry-on finishes: the restart must
// still raise the which-repo card. A run's verdicts are often reviewed a day or more after they ended, so the triage's
// stageSince (when the verdict arrived) is not when the carry-on began.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triage-approve-'));
  const repo = join(root, 'repo');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch' } }));
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function startRunner(script: Record<string, object[]>): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const options: RunnerOptions = {
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  };
  const runner = new Runner(options);
  runners.push(runner);
  await runner.start();
  return runner;
}

const jobOf = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const GOOD = [
  'Verdict: code fix',
  'Confidence: high',
  'Cheap check: none',
  'Next step: Hand it to the dev team.',
  'Summary: The export drops the last row.',
  '',
  '## Evidence',
  '',
  '- ND-7: the customer lists the missing row',
  '',
].join('\n');

it('an approved bulk code fix whose verdict ended two days ago still gets the which-repo card after a restart mid carry-on', async () => {
  const first = await startRunner({ understand: [{ write: { '.work-loop/verdict.md': GOOD } }] });
  await first.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '', bulk: true });
  await until('the triage to end', () => jobOf().stage === 'done');
  first.stop();

  // What the store holds when the app stopped right after Approve, before the carry-on added a job or raised its card: the
  // verdict arrived two days ago, Nick approved it just now.
  const store = stores[stores.length - 1] as Store;
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const job = jobOf();
  expect(job.outcome?.kind).toBe('verdict');
  store.saveJob({ ...job, stageSince: twoDaysAgo, triageReview: { at: new Date().toISOString(), by: 'Nick Ward', original: null } });

  await startRunner({ understand: [] });
  await until('the which-repo card after the restart', () => jobOf().waiting?.kind === 'triage-repo', 3_000);
});
