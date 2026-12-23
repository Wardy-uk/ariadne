// Merge from ARIADNE through the runner, with gh faked: Merge reads the PR fresh and merges only on that reading; a
// merge moves the job on as a merge seen on GitHub does; Merge when checks pass merges once they pass, gives up on a
// failure, and never merges once cancelled.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, type PrMerge, createJob } from '../../src/core/job.js';
import { MERGE_GAVE_UP } from '../../src/core/machine.js';
import type { Exec } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const PR = 'https://github.com/Wardy-uk/neuro/pull/7';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const AT = '2026-12-12T10:00:00.000Z';

let root: string;
let repo: string;
let stores: Store[];
let runners: Runner[];
/** Every program the runner ran, as [file, ...args]. */
let calls: string[][];
let notes: string[];

/** What the fake gh says. */
let gh: {
  view: { state: string; isDraft: boolean; mergeable: string; mergeStateStatus: string };
  checks: { name: string; bucket: string }[];
  /** gh pr merge: null merges; a string is gh's refusal. */
  refuse: string | null;
  merged: boolean;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-merge-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'wt'));
  stores = [];
  runners = [];
  calls = [];
  notes = [];
  gh = {
    view: { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
    checks: [
      { name: 'test', bucket: 'pass' },
      { name: 'typecheck', bucket: 'pass' },
      { name: 'build', bucket: 'pass' },
    ],
    refuse: null,
    merged: false,
  };
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const fakeExec: Exec = async (file, args) => {
  calls.push([file, ...args]);
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
  if (file === 'git' && args.join(' ') === 'remote get-url origin') return ok('https://github.com/Wardy-uk/neuro.git\n');
  if (file === 'gh' && args[1] === 'view' && args.includes('state,mergeCommit')) {
    return ok(JSON.stringify(gh.merged ? { state: 'MERGED', mergeCommit: { oid: SHA } } : { state: gh.view.state, mergeCommit: null }));
  }
  if (file === 'gh' && args[1] === 'view') return ok(JSON.stringify(gh.view));
  if (file === 'gh' && args[1] === 'checks') {
    const pending = gh.checks.some((c) => c.bucket === 'pending');
    return { code: pending ? 8 : 0, stdout: JSON.stringify(gh.checks), stderr: '' };
  }
  if (file === 'gh' && args[1] === 'merge') {
    if (gh.refuse !== null) return { code: 1, stdout: '', stderr: gh.refuse };
    gh.merged = true;
    return ok('');
  }
  // Jira and anything else: not faked, so it fails, and no test reaches the real thing.
  return { code: 1, stdout: '', stderr: `${file} is not faked here` };
};

const merges = (): string[][] => calls.filter((c) => c[0] === 'gh' && c[2] === 'merge');
const views = (): number => calls.filter((c) => c[0] === 'gh' && c[2] === 'view' && c.includes('state,isDraft,mergeable,mergeStateStatus')).length;

const RECIPE = { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'record', type: 'run', command: 'node record.cjs <sha>' }] };

function repoSettings(config: object): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: config }));
}

/** job-1 at its open PR, last read as `prMerge`, saved before the runner starts. */
function seed(prMerge: PrMerge | null, over: Partial<Job> = {}): void {
  const s = new Store(join(root, 'jobs.sqlite'));
  s.saveJob({
    ...createJob({ id: 'job-1', request: 'Read ND-7 and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo, baseBranch: 'main' }, AT),
    stage: 'pr',
    prUrl: PR,
    prOpenedAt: AT,
    prMerge,
    ...over,
  });
  s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc' });
  s.close();
}

const PASSED: PrMerge = { state: 'mergeable', files: [], at: AT, pr: 'open', checks: { total: 3, passed: 3, pending: [], failed: [] } };

async function start(extra: Partial<RunnerOptions> = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [resolve('test/runner/fake-claude.mjs')] },
    hookScript: resolve('hook/permission-request.mjs'),
    safeRemove: resolve('test/runner/fake-safe-remove.mjs'),
    approvalTimeoutMs: 60_000,
    exec: fakeExec,
    notify: (_id, text) => notes.push(text),
    mergeShaRetryMs: 10,
    ...extra,
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const job = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(job())}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Merge', () => {
  it('reads the PR fresh first, and merges nothing when that reading says checks are still running (check 3)', async () => {
    // The stored reading says every check passed; GitHub now says one is running again.
    seed(PASSED);
    gh.checks[2] = { name: 'build', bucket: 'pending' };
    const runner = await start();
    expect(await runner.mergeNow('job-1')).toBe('CI running (2 of 3 checks)');
    expect(views()).toBe(1);
    expect(merges()).toEqual([]);
    expect(job()).toMatchObject({ stage: 'pr', merging: null });
    expect(job().prMerge?.checks).toEqual({ total: 3, passed: 2, pending: ['build'], failed: [] });
  });

  it('runs `gh pr merge --merge -- <url>` once, then the job goes to Done with the merged Jira read and the deploy card, as a merge seen on GitHub (checks 6, 7)', async () => {
    repoSettings({ name: 'neuro', deployAfterMerge: 'card', deploy: RECIPE });
    seed(null);
    const runner = await start();
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main, then ask whether to deploy neuro?');
    expect(await runner.mergeNow('job-1')).toBeNull();
    expect(merges()).toEqual([['gh', 'pr', 'merge', '--merge', '--', PR]]);
    expect(job()).toMatchObject({ stage: 'done', closed: null, merging: null, prMerge: null });
    expect(job().jiraWrites.map((w) => w.id)).toEqual(['read-merged']);
    expect(job().deploy).toMatchObject({ state: 'asking', sha: SHA, repo: 'neuro' });
  });

  it('puts on the deploy card what in the checkout would stop it (the runner reads, never writes)', async () => {
    const fastForward = { deployedSha: RECIPE.deployedSha, steps: [{ name: 'fast-forward live', type: 'ff-trunk' }, ...RECIPE.steps] };
    repoSettings({ name: 'neuro', trunk: 'live', deployAfterMerge: 'card', deploy: fastForward });
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
    const exec: Exec = async (file, args, opts) => {
      if (file !== 'git') return fakeExec(file, args, opts);
      switch (args[0]) {
        case 'status':
          return ok(' M docs/a.md\0 M docs/b.md\0');
        case 'diff':
          return ok('docs/a.md\0src/x.js\0');
        case 'fetch':
        case 'merge-base':
          return ok('');
        case 'rev-list':
          return ok('');
        case 'symbolic-ref':
          return ok('live\n');
        case 'rev-parse':
          return ok(`${SHA}\n`);
      }
      return fakeExec(file, args, opts);
    };
    seed(null);
    const runner = await start({ exec });
    expect(await runner.mergeNow('job-1')).toBeNull();
    await until('the checkout warning', () => job().deploy?.warning != null);
    expect(job().deploy).toMatchObject({
      state: 'asking',
      warning: 'local changes in docs/a.md: commit, stash or undo them in the checkout, then Deploy now',
    });
    expect(calls.filter((c) => c[0] === 'git' && ['merge', 'checkout', 'reset', 'stash', 'clean'].includes(c[1] ?? ''))).toEqual([]);
  });

  describe('a deploy the checkout is stopping', () => {
    const fastForward = { deployedSha: RECIPE.deployedSha, steps: [{ name: 'fast-forward live', type: 'ff-trunk' }, ...RECIPE.steps] };
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
    /** A checkout whose changes (`dirty`) or one extra local commit (`ahead`) stop the fast-forward until they are cleared. */
    const checkout = (state: { dirty: boolean; ahead: boolean }): Exec => async (file, args, opts) => {
      // The deployedSha command: live already runs the merge commit, which the checkout has.
      if (file === 'cmd.exe' || file === 'sh') return ok(`${SHA}\n`);
      if (file !== 'git') return fakeExec(file, args, opts);
      switch (args[0]) {
        case 'cat-file':
          return ok('');
        case 'status':
          return ok(state.dirty ? ' M docs/a.md\0' : '');
        case 'diff':
          return ok('docs/a.md\0');
        case 'rev-list':
          return ok(state.ahead ? 'abc\n' : '');
        case 'log':
          return ok('abc1234\x1fmine\x1fNick\x1f1\n');
        case 'symbolic-ref':
          return ok('live\n');
        case 'rev-parse':
          return ok(`${SHA}\n`);
        case 'fetch':
        case 'merge-base':
        case 'merge':
          return ok('');
      }
      return fakeExec(file, args, opts);
    };

    it('the warning on the card goes by itself once the checkout is clear', async () => {
      repoSettings({ name: 'neuro', trunk: 'live', deployAfterMerge: 'card', deploy: fastForward });
      const state = { dirty: true, ahead: false };
      seed(null);
      const runner = await start({ exec: checkout(state), deployRecheckEveryMs: 20 });
      expect(await runner.mergeNow('job-1')).toBeNull();
      await until('the checkout warning', () => job().deploy?.warning != null);
      state.dirty = false;
      await until('the warning to clear', () => job().deploy?.warning == null);
      expect(job().deploy).toMatchObject({ state: 'asking', sha: SHA });
      expect(notes.some((n) => n.includes('the checkout is clear now: Deploy now runs it'))).toBe(true);
    });

    it('a deploy that failed on the checkout turns back into the plain question once it is clear, and stays failed while it is not', async () => {
      repoSettings({ name: 'neuro', trunk: 'live', deployAfterMerge: 'card', deploy: fastForward });
      const state = { dirty: false, ahead: true };
      seed(null);
      const runner = await start({ exec: checkout(state), deployRecheckEveryMs: 20 });
      expect(await runner.mergeNow('job-1')).toBeNull();
      await until('the checkout warning', () => job().deploy?.warning != null);
      expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
      await until('the deploy to fail', () => job().deploy?.state === 'failed');
      expect(job().deploy).toMatchObject({ checkoutBlocked: true });
      expect(job().deploy?.error).toContain('push or move it first (abc1234 "mine", Nick, ');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(job().deploy?.state).toBe('failed');
      state.ahead = false;
      await until('the card to turn back', () => job().deploy?.state === 'asking');
      expect(job().deploy).toMatchObject({ error: null, checkoutBlocked: false });
      expect(notes.some((n) => n.includes('the checkout is clear now: Deploy now runs it'))).toBe(true);
      expect(calls.filter((c) => c[0] === 'git' && ['checkout', 'reset', 'stash', 'clean', 'push'].includes(c[1] ?? ''))).toEqual([]);
    });
  });

  it("names what follows from the repo's settings: restart, deploy, or nothing (check 5)", async () => {
    seed(null);
    const runner = await start();
    repoSettings({ name: 'work-loop', deployAfterMerge: 'auto', deploy: { ...RECIPE, steps: [{ name: 'restart', type: 'restart-self' }] } });
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main, then restart ARIADNE?');
    repoSettings({ name: 'neuro', deployAfterMerge: 'auto', deploy: RECIPE });
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main, then deploy neuro?');
    expect(runner.mergeQuestion('job-1', true)).toBe('Merge PR #7 into main once its checks pass, then deploy neuro?');
    repoSettings({ name: 'neuro', deployAfterMerge: 'off', deploy: RECIPE });
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main? Nothing is deployed after.');
    repoSettings({ name: 'neuro', deployAfterMerge: 'card' });
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main? Nothing is deployed after.');
  });

  it("gives gh's reason when it refuses, and leaves the job at its PR (check 6)", async () => {
    seed(null);
    gh.refuse = 'X Pull request Wardy-uk/neuro#7 is not mergeable: the base branch policy prohibits the merge.';
    const runner = await start();
    expect(await runner.mergeNow('job-1')).toBe(gh.refuse);
    expect(job()).toMatchObject({ stage: 'pr', merging: null, mergeError: gh.refuse });
  });

  it('never runs gh for a PR not on GitHub (check 10)', async () => {
    seed(PASSED, { prUrl: 'https://dev.azure.com/org/proj/_git/neuro/pullrequest/7' });
    const runner = await start();
    expect(await runner.mergeNow('job-1')).toMatch(/^only GitHub PRs merge from ARIADNE/);
    expect(calls.filter((c) => c[0] === 'gh')).toEqual([]);
  });
});

describe('Merge when checks pass (check 8)', () => {
  const running = (): void => {
    gh.checks[2] = { name: 'build', bucket: 'pending' };
  };

  it('armed while checks run, it merges by itself once a later read has them passed', async () => {
    seed(null);
    running();
    const runner = await start({ mergeWatchEveryMs: 50 });
    expect(await runner.mergeWhenReady('job-1', true)).toBeNull();
    expect(job().mergeWhenReady).not.toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    expect(merges()).toEqual([]);
    gh.checks[2] = { name: 'build', bucket: 'pass' };
    await until('merged', () => job().stage === 'done');
    expect(merges()).toHaveLength(1);
  });

  it('gives up with a note when a check fails, and merges nothing', async () => {
    seed(null);
    running();
    const runner = await start({ mergeWatchEveryMs: 50 });
    expect(await runner.mergeWhenReady('job-1', true)).toBeNull();
    gh.checks[2] = { name: 'build', bucket: 'fail' };
    await until('given up', () => job().mergeWhenReady === null);
    expect(notes.some((n) => n.includes(`${MERGE_GAVE_UP}: CI failed: build`))).toBe(true);
    gh.checks[2] = { name: 'build', bucket: 'pass' };
    await new Promise((r) => setTimeout(r, 200));
    expect(merges()).toEqual([]);
    expect(job().stage).toBe('pr');
  });

  it('gives up when a conflict appears', async () => {
    seed(null);
    running();
    const runner = await start({ mergeWatchEveryMs: 50 });
    expect(await runner.mergeWhenReady('job-1', true)).toBeNull();
    gh.view = { ...gh.view, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    await until('given up', () => job().mergeWhenReady === null);
    expect(notes.some((n) => n.includes(`${MERGE_GAVE_UP}: Conflicts with main`))).toBe(true);
    expect(merges()).toEqual([]);
  });

  it('cancelled, it never merges, though the checks then pass', async () => {
    seed(null);
    running();
    const runner = await start({ mergeWatchEveryMs: 50 });
    expect(await runner.mergeWhenReady('job-1', true)).toBeNull();
    expect(await runner.mergeWhenReady('job-1', false)).toBeNull();
    gh.checks[2] = { name: 'build', bucket: 'pass' };
    await new Promise((r) => setTimeout(r, 300));
    expect(merges()).toEqual([]);
    expect(job()).toMatchObject({ stage: 'pr', mergeWhenReady: null });
  });

  it('the app never merges a job that was not armed, however long its checks have passed (check 9)', async () => {
    seed(PASSED);
    const runner = await start({ mergeWatchEveryMs: 20, prWatchEveryMs: 20, prMergeEveryMs: 0 });
    for (let i = 0; i < 5; i++) {
      runner.readPrMerges();
      await runner.watchPrs();
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(merges()).toEqual([]);
    expect(job().stage).toBe('pr');
  });
});
