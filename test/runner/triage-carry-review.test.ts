// A single-ticket triage's code fix: the edges of carrying on (the which-repo card pressed twice at once, a quit mid-read).

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 90_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triage-carry-'));
  repo = join(root, 'repo');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  mkdirSync(join(root, 'data'), { recursive: true });
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function startRunner(script: Record<string, object[]>, extra: Partial<RunnerOptions> = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    ...extra,
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const store = (): Store => stores[stores.length - 1] as Store;
const jobOf = (): Job => store().getJob('job-1') as Job;
async function until(what: string, ok: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const GOOD = 'Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n\n## Evidence\n\n- ND-7: the customer lists the missing row\n';
const verdict = { write: { '.work-loop/verdict.md': GOOD } };
const addTriage = (r: Runner) => r.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });
const twgExec: Exec = async (file, args, opts) => (file === 'twg' ? { code: 0, stdout: JSON.stringify({ data: {} }), stderr: '' } : realExec(file, args, opts));
const writeRepos = (products: string[]) => writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch', trunk: 'main', products } }));

describe('carrying a code fix on: edges', () => {
  it('two Start there presses at once add one ticket job, not two', async () => {
    writeRepos([]);
    const runner = await startRunner({ understand: [verdict] }, { exec: twgExec });
    await addTriage(runner);
    await until('the which-repo card', () => jobOf().waiting?.kind === 'triage-repo');

    const said = await Promise.all([runner.startTriageIn('job-1', repo), runner.startTriageIn('job-1', repo)]);

    expect(store().allJobs().filter((j) => j.kind === 'ticket')).toHaveLength(1);
    expect(said.filter((s) => s === null)).toHaveLength(1);
  });

  it('a quit while the product is being read still leaves the triage carrying on or asking after a restart', async () => {
    writeRepos(['Prod']);
    let asked = false;
    const runner = await startRunner(
      { understand: [verdict] },
      { exec: twgExec, ticketProduct: () => { asked = true; return new Promise<string | null>(() => {}); } },
    );
    await addTriage(runner);
    await until('the product read', () => asked);
    // The app quits (restart-self, the tray's Quit) before twg answers.
    runner.stop();
    store().close();

    await startRunner({ understand: [verdict] }, { exec: twgExec, ticketProduct: async () => 'Prod' });
    await sleep(1000);

    const job = jobOf();
    const carried = (job.handedOn ?? null) !== null || job.waiting?.kind === 'triage-repo';
    expect(carried).toBe(true);
  });

  it('a Not now on the which-repo card is not raised again at the next start', async () => {
    writeRepos([]);
    const runner = await startRunner({ understand: [verdict] }, { exec: twgExec });
    await addTriage(runner);
    await until('the which-repo card', () => jobOf().waiting?.kind === 'triage-repo');
    expect(runner.dispatch('job-1', { type: 'TriageRepoLater' })).toBeNull();
    runner.stop();
    store().close();

    await startRunner({ understand: [verdict] }, { exec: twgExec });
    await sleep(500);

    expect(jobOf().waiting).toBeNull();
    expect(store().allJobs().filter((j) => j.kind === 'ticket')).toHaveLength(0);
  });
});
