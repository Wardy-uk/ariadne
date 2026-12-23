// MR5 through the real Runner: a two-repo job's build is measured in each repo's own worktree, against that repo's own limits and
// test command, and the whole job against the primary's `jobSmall`. Real git against two scratch repos with bare origins and a
// fake `claude` (fake-claude.mjs). Nothing can start a multi-repo job through the app yet (MR10), so the job is saved with its
// extras by hand and the runner takes it from there: understand, the plan (a multi-repo job always plans, MR6, so the test approves
// it) and the build.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import type { SizeLimitWait } from '../../src/core/job.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 90_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const AT = '2026-12-23T09:00:00.000Z';

let root: string;
let alpha: string;
let beta: string;
let store: Store;
let runner: Runner | null;

function scratchRepo(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: path });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(path, 'README.md'), `${name}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, `${name}.git`)]);
  git('remote', 'add', 'origin', join(root, `${name}.git`));
  git('push', '-q', 'origin', 'main');
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-size-multi-'));
  alpha = scratchRepo('alpha');
  beta = scratchRepo('beta');
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'fake'));
  runner = null;
});

afterEach(() => {
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const repos = (entries: Record<string, object>): void => writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify(entries));

/** Saves a queued two-repo job (alpha primary, beta extra), then starts a runner whose fake build writes `files`. */
async function runBuild(files: Record<string, string>): Promise<Job> {
  store = new Store(join(root, 'jobs.sqlite'));
  const single = createJob({ id: 'job-m1', request: 'Change the contract\n\nDone when: both sides agree.', kind: 'build', repoPath: alpha, baseBranch: 'main' }, AT);
  store.saveJob({ ...single, extras: [{ name: 'beta', repoPath: beta, baseBranch: 'main', prRemote: 'origin', after: null }] });
  runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: join(root, 'fake'), FAKE_SCRIPT: JSON.stringify({ understand: [{ write: { '.work-loop/brief.md': UNDERSTOOD, '.work-loop/done-when.md': '1. both sides agree\n' } }], plan: [{ write: { '.work-loop/plan.md': '# Plan\n' } }], build: [{ write: files }], review: [{ write: { '.work-loop/findings.md': '# Findings\n\nOpen findings: 0\n' } }] }) },
  });
  await runner.start();
  const end = Date.now() + 60_000;
  for (;;) {
    const job = store.getJob('job-m1') as Job;
    if (job.waiting?.kind === 'approve-plan') runner.dispatch('job-m1', { type: 'PlanApproved' });
    if (job.waiting?.kind === 'size-limit' || job.step === 'review' || job.stopped) return job;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(job)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const UNDERSTOOD = 'Title: Change the contract\nSummary: both sides\nOutcome: change\nWhy: small\n\nVisible change: no\n';
const lines = (n: number): string => `${Array.from({ length: n }, (_, i) => `line ${i}`).join('\n')}\n`;

describe('a two-repo build through the runner', () => {
  it('a migration file in beta breaches for beta only, and each repo\'s test command is recorded for itself', async () => {
    repos({ [alpha]: { name: 'alpha', commands: { test: 'npm test' } }, [beta]: { name: 'beta' } });
    const job = await runBuild({ 'alpha/src/a.ts': lines(3), 'beta/db/migrations/0042.sql': lines(2) });
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
    const w = job.waiting as SizeLimitWait;
    expect(w.breaches).toEqual([{ limit: 'neverSmall', measure: 1, max: null, paths: ['db/migrations/0042.sql'], repo: 'beta' }]);
    expect(job.repoTests).toEqual([{ repo: 'alpha', command: 'npm test' }, { repo: 'beta', command: null }]);
  });

  it('two repos under their own limits but over the job together raise the card as the whole job, and jobSmall in the primary repo lifts it', async () => {
    const roomy = { small: { files: 8, lines: 400 } };
    const files: Record<string, string> = {};
    for (let i = 0; i < 7; i += 1) {
      files[`alpha/src/f${i}.ts`] = lines(1);
      files[`beta/src/f${i}.ts`] = lines(1);
    }
    repos({ [alpha]: { name: 'alpha', ...roomy }, [beta]: { name: 'beta', ...roomy } });
    const over = await runBuild(files);
    expect((over.waiting as SizeLimitWait).breaches).toEqual([{ limit: 'files', measure: 14, max: 12, paths: [], wholeJob: true }]);
    runner?.stop();
    store.close();
    rmSync(join(root, 'fake'), { recursive: true, force: true });
    rmSync(join(root, 'jobs.sqlite'), { force: true });
    mkdirSync(join(root, 'fake'));
    // The same work with the primary repo's own whole-job limit raised: no card, the build goes on to review.
    repos({ [alpha]: { name: 'alpha', ...roomy, jobSmall: { files: 20 } }, [beta]: { name: 'beta', ...roomy } });
    execFileSync('git', ['worktree', 'prune'], { cwd: alpha });
    const lifted = await runBuildAgain(files);
    expect(lifted.waiting).toBeNull();
    expect(lifted.step).toBe('review');
  });

  it('a jobSmall that does not read stops the step naming the repo, and never falls back to the default', async () => {
    repos({ [alpha]: { name: 'alpha', jobSmall: { files: 0 } }, [beta]: { name: 'beta' } });
    const job = await runBuild({ 'alpha/src/a.ts': lines(1) });
    expect(job.stopped).not.toBeNull();
    expect(JSON.stringify(job.stopped)).toContain('whole-job size limits for alpha');
    expect(JSON.stringify(job.stopped)).toContain('jobSmall.files');
    expect(JSON.stringify(job.stopped)).toContain('Fix it, then Resume');
  });
});

/** A second run of the same job id on fresh state (the first run's branches and worktrees are removed with its data folder). */
async function runBuildAgain(files: Record<string, string>): Promise<Job> {
  rmSync(join(root, 'data', 'work'), { recursive: true, force: true });
  for (const repo of [alpha, beta]) {
    execFileSync('git', ['worktree', 'prune'], { cwd: repo });
    try {
      execFileSync('git', ['branch', '-D', 'work-loop/job-m1'], { cwd: repo });
    } catch {
      // not there
    }
  }
  return runBuild(files);
}
